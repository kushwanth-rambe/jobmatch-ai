/**
 * Golden-set run: sends every fictional case in tests/fixtures/golden/cases.json to a
 * running JobMatch app (/api/analyze → real Gemini) and saves the raw results.
 * Scoring is done separately by scripts/golden-evaluate.mts, so two versions can be
 * compared with exactly the same rules.
 *
 *   GOLDEN_BASE_URL  default http://localhost:3000
 *   GOLDEN_RUNS      runs per case (default 1)
 *   GOLDEN_OUT       output file (default golden-results.json, not committed)
 *   GOLDEN_DELAY_MS  pause between requests (default 6000) to stay inside the API key's per-minute limit
 *   GOLDEN_RETRY     path of an earlier results file: re-run only the analyses that Google
 *                    failed (429/502/503/504) and merge them into GOLDEN_OUT
 *
 * Small real API cost (about $0.002 per analysis). The API key stays in the app's server.
 */
import { readFileSync, writeFileSync } from "node:fs";

const BASE = process.env.GOLDEN_BASE_URL ?? "http://localhost:3000";
const RUNS = Number(process.env.GOLDEN_RUNS ?? 1);
const OUT = process.env.GOLDEN_OUT ?? "golden-results.json";
const DELAY_MS = Number(process.env.GOLDEN_DELAY_MS ?? 6000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FIX = new URL("../tests/fixtures/", import.meta.url);

type Case = { id: string; profile: string; jd: string };
const cases: Case[] = JSON.parse(readFileSync(new URL("golden/cases.json", FIX), "utf8"));
const profiles: Record<string, Record<string, unknown>> = JSON.parse(readFileSync(new URL("golden/profiles.json", FIX), "utf8"));

type Saved = { case: string; run: number; httpStatus: number };
const GOOGLE_FAILURE = [429, 502, 503, 504];
const previous: Saved[] = process.env.GOLDEN_RETRY ? JSON.parse(readFileSync(process.env.GOLDEN_RETRY, "utf8")).results : [];
const kept = previous.filter((r) => !GOOGLE_FAILURE.includes(r.httpStatus));
const allJobs = cases.flatMap((c) => Array.from({ length: RUNS }, (_, run) => ({ c, run: run + 1 })));
const jobs = process.env.GOLDEN_RETRY ? allJobs.filter((j) => !kept.some((r) => r.case === j.c.id && r.run === j.run)) : allJobs;
const results: unknown[] = [...kept];
if (process.env.GOLDEN_RETRY) console.log(`Re-running ${jobs.length} failed analyses; keeping ${kept.length}.`);

async function analyse({ c, run }: { c: Case; run: number }) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { note, ...profile } = profiles[c.profile];
  const description = readFileSync(new URL(c.jd, FIX), "utf8");
  let attempt = 0;
  while (true) {
    attempt += 1;
    const started = Date.now();
    const res = await fetch(`${BASE}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile, job: { description, title: "", company: "", link: "" } }),
    });
    const data = await res.json().catch(() => null);
    // Google overloaded (502/503/504) or per-minute limit reached (429): wait and retry, max 3 attempts.
    if ([429, 502, 503, 504].includes(res.status) && attempt < 3) {
      await sleep(res.status === 429 ? 60_000 : 10_000);
      continue;
    }
    results.push({ case: c.id, run, attempt, httpStatus: res.status, ms: Date.now() - started, error: data?.error ?? null, analysis: data?.analysis ?? null, meta: data?.meta ?? null });
    process.stdout.write(`${c.id} run ${run}: HTTP ${res.status}${data?.error ? " " + data.error : ""}${attempt > 1 ? ` (attempt ${attempt})` : ""}\n`);
    return;
  }
}

// One request at a time, with a pause, so a free-tier key isn't rate-limited.
for (const [i, job] of jobs.entries()) {
  if (i > 0) await sleep(DELAY_MS);
  await analyse(job);
}
writeFileSync(OUT, JSON.stringify({ base: BASE, runs: RUNS, ranAt: new Date().toISOString(), results }, null, 2));
console.log(`\nSaved ${results.length} results to ${OUT}`);
