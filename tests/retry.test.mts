/**
 * Retry policy for Google overload and timeouts (Preview fix, Dec 2026).
 * Gemini is replaced by a stand-in function with a fake clock: no API calls, no waiting.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AnalysisError,
  FIRST_ATTEMPT_TIMEOUT_MS,
  MAX_ATTEMPTS,
  RETRY_DELAYS_MS,
  RETRY_TIMEOUT_MS,
  TOTAL_BUDGET_MS,
  runAnalysis,
  type GenerateFn,
} from "../lib/analysis/run.ts";
import { readFileSync } from "node:fs";
import { JD, PROFILE, USAGE, aiReply } from "./helpers.mts";

// The route can't be imported in plain Node (it uses the app's "@/" paths), so read its limit from the source.
const maxDuration = Number(readFileSync(new URL("../app/api/analyze/route.ts", import.meta.url), "utf8").match(/export const maxDuration = (\d+)/)![1]);

const job = { description: JD, title: null, company: null, link: null };
const OK = JSON.stringify(aiReply());

/**
 * Scripted Gemini: each step either succeeds after `ms`, or fails after `ms` with `error`.
 * A step that takes longer than the call's timeout fails as a timeout at the timeout.
 */
function scripted(steps: { ms: number; error?: AnalysisError }[]) {
  let t = 0;
  const timeouts: number[] = [];
  const pauses: number[] = [];
  let i = 0;
  const generate: GenerateFn = async (req) => {
    const step = steps[i++];
    timeouts.push(req.timeoutMs);
    if (step.ms > req.timeoutMs) {
      t += req.timeoutMs;
      throw new AnalysisError("ai_timeout", "Gemini call timed out");
    }
    t += step.ms;
    if (step.error) throw step.error;
    return { text: OK, usage: USAGE };
  };
  const sleep = async (ms: number) => {
    pauses.push(ms);
    t += ms;
  };
  return { generate, sleep, now: () => t, timeouts, pauses, calls: () => i, elapsed: () => t };
}
const run = (s: ReturnType<typeof scripted>) => runAnalysis({ profile: PROFILE, job, model: "m", generate: s.generate, now: s.now, sleep: s.sleep });
const e503 = () => new AnalysisError("ai_unavailable", "Gemini HTTP 503");
const e504 = () => new AnalysisError("ai_unavailable", "Gemini HTTP 504");

describe("retry policy for Google overload and timeouts", () => {
  it("a normal call: one attempt with the short first timeout", async () => {
    const s = scripted([{ ms: 4_000 }]);
    const r = await run(s);
    assert.equal(r.calls, 1);
    assert.deepEqual(s.timeouts, [FIRST_ATTEMPT_TIMEOUT_MS]);
    assert.deepEqual(s.pauses, []);
  });
  it("the Preview failure: a call stuck until Google's 504 is cut off at 12 s and retried", async () => {
    const s = scripted([{ ms: 24_600, error: e504() }, { ms: 3_000 }]);
    const r = await run(s);
    assert.equal(r.calls, 2);
    assert.deepEqual(s.timeouts, [12_000, RETRY_TIMEOUT_MS]);
    assert.deepEqual(s.pauses, [RETRY_DELAYS_MS[0]]);
    assert.equal(s.elapsed(), 12_000 + 1_500 + 3_000);
    assert.deepEqual(r.usage, USAGE, "only the successful call used tokens");
  });
  it("a quick 503 is retried after 1.5 s, a second 503 after 3 s", async () => {
    const s = scripted([{ ms: 800, error: e503() }, { ms: 900, error: e503() }, { ms: 3_000 }]);
    const r = await run(s);
    assert.equal(r.calls, 3);
    assert.deepEqual(s.pauses, [1_500, 3_000]);
  });
  it("a 504 that arrives within the first timeout is retried too", async () => {
    const s = scripted([{ ms: 9_000, error: e504() }, { ms: 4_000 }]);
    assert.equal((await run(s)).calls, 2);
  });
  it("worst case: every attempt hangs → gives up within the time budget, well inside the route limit", async () => {
    const s = scripted([{ ms: 99_000 }, { ms: 99_000 }, { ms: 99_000 }]);
    await assert.rejects(run(s), (e: AnalysisError & { calls: number }) => e.code === "ai_timeout" && e.calls === 3);
    assert.ok(s.elapsed() <= TOTAL_BUDGET_MS, `elapsed ${s.elapsed()} ms`);
    assert.ok(TOTAL_BUDGET_MS <= maxDuration * 1000 - 5_000, "at least 5 s spare for the route itself");
    assert.deepEqual(s.timeouts.slice(0, 2), [12_000, 25_000]);
    assert.ok(s.timeouts[2] >= 8_000, "the last attempt still gets a useful amount of time");
  });
  it("never makes more than 3 calls", async () => {
    const s = scripted([{ ms: 500, error: e503() }, { ms: 500, error: e503() }, { ms: 500, error: e503() }, { ms: 500 }]);
    await assert.rejects(run(s), (e: AnalysisError) => e.code === "ai_unavailable");
    assert.equal(s.calls(), 3);
    assert.equal(MAX_ATTEMPTS, 3);
  });
  it("does not retry a rate limit (429): retrying would make it worse", async () => {
    const s = scripted([{ ms: 300, error: new AnalysisError("ai_rate_limited", "Gemini HTTP 429") }, { ms: 3_000 }]);
    await assert.rejects(run(s), (e: AnalysisError) => e.code === "ai_rate_limited");
    assert.equal(s.calls(), 1);
  });
  it("does not retry a rejected key or missing model", async () => {
    const s = scripted([{ ms: 300, error: new AnalysisError("not_configured", "Gemini HTTP 403") }, { ms: 3_000 }]);
    await assert.rejects(run(s), (e: AnalysisError) => e.code === "not_configured");
    assert.equal(s.calls(), 1);
  });
  it("does not retry a bad request (400): it would fail the same way", async () => {
    const s = scripted([{ ms: 300, error: new AnalysisError("ai_unavailable", "Gemini HTTP 400", { retryable: false }) }, { ms: 3_000 }]);
    await assert.rejects(run(s), (e: AnalysisError) => e.code === "ai_unavailable");
    assert.equal(s.calls(), 1);
  });
  it("still retries an unusable reply only once", async () => {
    let calls = 0;
    const generate: GenerateFn = async () => {
      calls += 1;
      return { text: "{broken", usage: USAGE };
    };
    await assert.rejects(runAnalysis({ profile: PROFILE, job, model: "m", generate }), (e: AnalysisError) => e.code === "invalid_ai_response");
    assert.equal(calls, 2);
  });
  it("error codes: 5xx and timeouts are retryable; 400 and others are marked by the caller", () => {
    assert.equal(new AnalysisError("ai_unavailable").retryable, true);
    assert.equal(new AnalysisError("ai_timeout").retryable, true);
    assert.equal(new AnalysisError("ai_rate_limited").retryable, false);
    assert.equal(new AnalysisError("not_configured").retryable, false);
    assert.equal(new AnalysisError("ai_unavailable", "Gemini HTTP 400", { retryable: false }).retryable, false);
  });
});
