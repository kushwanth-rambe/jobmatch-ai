/**
 * Runs one JobMatch analysis: one Gemini call, check the reply, retry once
 * only if the reply is unusable, then apply the app-code checks.
 * Gemini is passed in as `generate`, so tests can use a stand-in and the real
 * client (lib/server/gemini.ts) stays server-only.
 */
import { analysisProfile, normaliseForAnalysis, type JobInput } from "../job.ts";
import type { Analysis, Profile } from "../types.ts";
import { postProcess } from "./postprocess.ts";
import { PROMPT_VERSION, SYSTEM_INSTRUCTION, buildUserContent } from "./prompt.ts";
import { aiAnalysisSchema, geminiResponseSchema } from "./schema.ts";

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
};

export type GenerateRequest = {
  systemInstruction: string;
  userContent: string;
  responseSchema: Record<string, unknown>;
  /** How long this call may take before it is abandoned (set per attempt by runAnalysis). */
  timeoutMs: number;
};

export type GenerateResult = { text: string | undefined; usage: TokenUsage };

export type GenerateFn = (req: GenerateRequest) => Promise<GenerateResult>;

export type AnalysisErrorCode =
  | "not_configured"
  | "not_job_description"
  | "invalid_ai_response"
  | "ai_timeout"
  | "ai_rate_limited"
  | "ai_unavailable";

export class AnalysisError extends Error {
  readonly code: AnalysisErrorCode;
  /** True when trying again may work (Google overloaded, timeout, network). */
  readonly retryable: boolean;
  constructor(code: AnalysisErrorCode, message?: string, options: { retryable?: boolean } = {}) {
    super(message ?? code);
    this.code = code;
    this.name = "AnalysisError";
    this.retryable = options.retryable ?? (code === "ai_unavailable" || code === "ai_timeout");
  }
}

/*
 * Retry policy for Google overload (HTTP 503/504), timeouts and network errors.
 * Everything fits inside the API route's 60 s limit (maxDuration):
 *   first call ≤ 12 s → pause 1.5 s → retry ≤ 25 s → pause 3 s → last retry with the time left.
 * Most successful calls take about 3–5 s, so a short first attempt rarely cuts off a good reply,
 * while a stuck call (Google's 504 arrives after ~25 s) no longer uses up the whole time budget.
 * Not retried: rate limits (429), a rejected key or model, bad requests (400).
 */
export const TOTAL_BUDGET_MS = 50_000;
export const FIRST_ATTEMPT_TIMEOUT_MS = 12_000;
export const RETRY_TIMEOUT_MS = 25_000;
/** Don't start another attempt with less time than this left. */
export const MIN_ATTEMPT_MS = 8_000;
export const RETRY_DELAYS_MS = [1_500, 3_000] as const;
export const MAX_TRANSIENT_RETRIES = 2;
/** An unusable (non-JSON or wrong-shape) reply is retried once. */
export const MAX_INVALID_RETRIES = 1;
/** Most Gemini calls one analysis can make: 1 + up to 2 retries. */
export const MAX_ATTEMPTS = 1 + MAX_TRANSIENT_RETRIES;

export const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0 };

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

/** Parse and check one reply. Returns null if it is not usable JSON in the agreed shape. */
export function parseAiReply(text: string | undefined) {
  if (!text) return null;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const result = aiAnalysisSchema.safeParse(data);
  return result.success ? result.data : null;
}

export type RunResult = { analysis: Analysis; usage: TokenUsage; calls: number };

export async function runAnalysis(input: {
  profile: Omit<Profile, "updatedAt">;
  job: JobInput;
  model: string;
  generate: GenerateFn;
  /** For tests: replace the clock and the pause. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<RunResult> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const profile = analysisProfile(input.profile);
  const description = normaliseForAnalysis(input.job.description);
  const request: Omit<GenerateRequest, "timeoutMs"> = {
    systemInstruction: SYSTEM_INSTRUCTION,
    userContent: buildUserContent(profile, {
      description,
      titleHint: input.job.title,
      companyHint: input.job.company,
    }),
    responseSchema: geminiResponseSchema(),
  };

  const started = now();
  const timeLeft = () => TOTAL_BUDGET_MS - (now() - started);
  let usage = ZERO_USAGE;
  let calls = 0;
  let transientRetries = 0;
  let invalidRetries = 0;

  while (calls < MAX_ATTEMPTS) {
    const timeoutMs = calls === 0 ? FIRST_ATTEMPT_TIMEOUT_MS : Math.max(1_000, Math.min(RETRY_TIMEOUT_MS, timeLeft()));
    calls += 1;
    let reply: GenerateResult;
    try {
      reply = await input.generate({ ...request, timeoutMs });
    } catch (error) {
      const failure = error instanceof AnalysisError ? error : new AnalysisError("ai_unavailable");
      const pause = RETRY_DELAYS_MS[Math.min(transientRetries, RETRY_DELAYS_MS.length - 1)];
      // Google overloaded / timed out: no tokens were used, so try again if there is time.
      if (failure.retryable && transientRetries < MAX_TRANSIENT_RETRIES && timeLeft() - pause >= MIN_ATTEMPT_MS) {
        transientRetries += 1;
        await sleep(pause);
        continue;
      }
      throw Object.assign(failure, { usage, calls });
    }
    usage = addUsage(usage, reply.usage);
    const ai = parseAiReply(reply.text);
    if (!ai) {
      if (invalidRetries < MAX_INVALID_RETRIES && timeLeft() >= MIN_ATTEMPT_MS) {
        invalidRetries += 1;
        continue; // unusable reply → one retry
      }
      break;
    }
    const result = postProcess(ai, { profile, jobDescription: description, model: input.model, promptVersion: PROMPT_VERSION });
    if (!result.ok) throw Object.assign(new AnalysisError("not_job_description"), { usage, calls });
    return { analysis: result.analysis, usage, calls };
  }
  throw Object.assign(new AnalysisError("invalid_ai_response"), { usage, calls });
}
