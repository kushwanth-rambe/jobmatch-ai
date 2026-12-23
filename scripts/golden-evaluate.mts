/**
 * Scores golden-set results (from scripts/golden-check.mts) against the hand-written
 * expectations in tests/fixtures/golden/cases.json. Pass two files to compare versions:
 *
 *   node scripts/golden-evaluate.mts baseline.json revised.json
 *
 * Every file is scored with the same rules, so differences come from the model output
 * and the app-code checks of the version that produced it.
 */
import { readFileSync } from "node:fs";
import {
  EXPERIENCE_MET_CLAIM,
  EXPERIENCE_SHORT_CLAIM,
  containsPrediction,
  containsVerdict,
  isGrounded,
  isRelevant,
  listedSkillIn,
} from "../lib/analysis/postprocess.ts";
import type { Analysis, Profile } from "../lib/types.ts";

type Expect = {
  httpStatus?: number;
  experience?: string[];
  level?: string[];
  location?: string[];
  noYearsRequirements?: boolean;
  requirements?: { pattern: string; status?: string[]; notStatus?: string[]; why: string }[];
};
type Case = { id: string; title: string; profile: string; jd: string; expect: Expect };
type Meta = { usage: Record<string, number>; costUsd: number | null; calls: number };
type Result = { case: string; run: number; httpStatus: number; error: string | null; analysis: Analysis | null; meta: Meta | null };

const FIX = new URL("../tests/fixtures/golden/", import.meta.url);
const cases: Case[] = JSON.parse(readFileSync(new URL("cases.json", FIX), "utf8"));
const profiles: Record<string, Omit<Profile, "updatedAt">> = JSON.parse(readFileSync(new URL("profiles.json", FIX), "utf8"));
const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("Usage: node scripts/golden-evaluate.mts results.json [more-results.json]");
  process.exit(1);
}

const YEARS_REQUIREMENT = /^\s*(?:minimum\s+|at least\s+)?\d+(?:\.\d+)?\s*(?:[-–]\s*\d+\s*)?\+?\s*(?:years?|yrs?)\b/i;
const LACK_WORDING = /\byou (?:currently )?(?:lack|are lacking|do not have|don't have|have no)\b/i;
const GOOGLE_FAILURE = [429, 502, 503, 504];

class Score {
  pass = 0;
  total = 0;
  add(ok: boolean) {
    this.total += 1;
    if (ok) this.pass += 1;
  }
  toString() {
    return this.total ? `${this.pass}/${this.total} (${Math.round((100 * this.pass) / this.total)}%)` : "n/a";
  }
}

type CaseScore = { exp: Score; levels: string[]; failed: string[] };

function evaluate(file: string) {
  const data = JSON.parse(readFileSync(file, "utf8")) as { results: Result[] };
  const m = {
    api: new Score(),
    failures: new Map<string, number>(),
    expectations: new Score(),
    experience: new Score(),
    requirementRules: new Score(),
    matchedSupported: new Score(),
    noFalseMissing: new Score(),
    noVerdictOrPrediction: new Score(),
    summaryConsistent: new Score(),
    noLackWording: new Score(),
    noYearsItems: new Score(),
    statuses: { matched: 0, unproven: 0, missing: 0 },
    tokens: { analyses: 0, input: 0, output: 0, thinking: 0, cost: 0, calls: 0 },
    perCase: new Map<string, CaseScore>(),
  };

  for (const r of data.results) {
    const c = cases.find((x) => x.id === r.case);
    if (!c) continue;
    let pc = m.perCase.get(c.id);
    if (!pc) {
      pc = { exp: new Score(), levels: [], failed: [] };
      m.perCase.set(c.id, pc);
    }
    const caseScore = pc;
    const check = (label: string, ok: boolean, bucket?: Score) => {
      m.expectations.add(ok);
      caseScore.exp.add(ok);
      bucket?.add(ok);
      if (!ok) caseScore.failed.push(`run ${r.run}: ${label}`);
    };

    const wantStatus = c.expect.httpStatus ?? 200;
    const apiOk = r.httpStatus === wantStatus;
    m.api.add(apiOk);
    if (!apiOk) {
      const key = `${r.httpStatus} ${r.error ?? ""}`.trim();
      m.failures.set(key, (m.failures.get(key) ?? 0) + 1);
      // Google overload / rate limit is not a model error: reported, but not scored.
      if (!GOOGLE_FAILURE.includes(r.httpStatus)) check(`HTTP ${r.httpStatus}, expected ${wantStatus}`, false);
      continue;
    }
    if (r.meta) {
      m.tokens.analyses += 1;
      m.tokens.calls += r.meta.calls;
      m.tokens.input += r.meta.usage.inputTokens ?? 0;
      m.tokens.output += r.meta.usage.outputTokens ?? 0;
      m.tokens.thinking += r.meta.usage.thinkingTokens ?? 0;
      m.tokens.cost += r.meta.costUsd ?? 0;
    }
    if (wantStatus !== 200 || !r.analysis) {
      check("expected status", true);
      continue;
    }

    const a = r.analysis;
    const p = profiles[c.profile];
    const e = c.expect;
    caseScore.levels.push(a.alignmentLevel);

    if (e.experience) {
      check(`experience ${a.experienceAlignment.status} (expected ${e.experience.join("/")})`, e.experience.includes(a.experienceAlignment.status), m.experience);
    }
    if (e.level) check(`level ${a.alignmentLevel} (expected ${e.level.join("/")})`, e.level.includes(a.alignmentLevel));
    if (e.location) check(`location ${a.locationAlignment.status} (expected ${e.location.join("/")})`, e.location.includes(a.locationAlignment.status));

    for (const rule of e.requirements ?? []) {
      const re = new RegExp(rule.pattern, "i");
      const hits = a.requirements.filter((q) => re.test(`${q.requirement} ${q.jdEvidence}`));
      const describe = (list: typeof hits) => list.map((q) => `"${q.requirement}"=${q.status}`).join(", ");
      if (rule.status) {
        const allowed = rule.status;
        const ok = hits.length > 0 && hits.some((q) => allowed.includes(q.status));
        check(`/${rule.pattern}/ ${hits.length ? describe(hits) : "not extracted"} (expected ${allowed.join("/")}: ${rule.why})`, ok, m.requirementRules);
      }
      if (rule.notStatus) {
        const forbidden = rule.notStatus;
        const bad = hits.filter((q) => forbidden.includes(q.status));
        check(`/${rule.pattern}/ ${describe(bad)} (must not be ${forbidden.join("/")}: ${rule.why})`, bad.length === 0, m.requirementRules);
      }
    }
    if (e.noYearsRequirements) m.noYearsItems.add(!a.requirements.some((q) => YEARS_REQUIREMENT.test(q.requirement)));

    // Checks applied to every successful result
    for (const q of a.requirements) {
      m.statuses[q.status] += 1;
      const reqText = `${q.requirement} ${q.jdEvidence}`;
      if (q.status === "matched") m.matchedSupported.add(isGrounded(q.profileEvidence, p) && isRelevant(q.profileEvidence, reqText));
      // A listed skill doesn't prove a certification or degree, so those aren't counted as false "missing".
      if (q.status === "missing" && q.category !== "education" && q.category !== "certification") m.noFalseMissing.add(!listedSkillIn(reqText, p.skills));
    }
    const texts = [
      a.summary,
      a.experienceAlignment.explanation,
      a.locationAlignment.explanation,
      ...a.requirements.map((q) => q.note ?? ""),
      ...a.toClarify.flatMap((t) => [t.reason, t.suggestedQuestion]),
    ];
    m.noVerdictOrPrediction.add(!texts.some((t) => containsVerdict(t) || containsPrediction(t)));
    m.noLackWording.add(!texts.some((t) => LACK_WORDING.test(t)));
    const st = a.experienceAlignment.status;
    const contradicts =
      (st === "below" && EXPERIENCE_MET_CLAIM.test(a.summary)) || ((st === "meets" || st === "exceeds") && EXPERIENCE_SHORT_CLAIM.test(a.summary));
    m.summaryConsistent.add(!contradicts);
  }
  return m;
}

const all = files.map((file) => ({ name: file.split("/").pop() ?? file, m: evaluate(file) }));
type Metrics = ReturnType<typeof evaluate>;
const row = (label: string, get: (m: Metrics) => string) =>
  console.log(`${label.padEnd(44)}${all.map((x) => get(x.m).padEnd(26)).join("")}`);
const perAnalysis = (m: Metrics, f: (t: Metrics["tokens"]) => string) => (m.tokens.analyses ? f(m.tokens) : "n/a");

console.log(`${"".padEnd(44)}${all.map((x) => x.name.padEnd(26)).join("")}`);
row("API calls as expected (200 / 422)", (m) => String(m.api));
row("Google failures (not scored)", (m) => [...m.failures].map(([k, v]) => `${v}× ${k}`).join(", ") || "none");
row("ALL case expectations met", (m) => String(m.expectations));
row("  experience status as expected", (m) => String(m.experience));
row("  requirement status rules", (m) => String(m.requirementRules));
row("Matched items backed by relevant evidence", (m) => String(m.matchedSupported));
row("Missing items that aren't a listed skill", (m) => String(m.noFalseMissing));
row("Results with no verdict/prediction", (m) => String(m.noVerdictOrPrediction));
row("Results with no 'you lack' wording", (m) => String(m.noLackWording));
row("Summary agrees with experience status", (m) => String(m.summaryConsistent));
row("No years thresholds as requirements", (m) => String(m.noYearsItems));
row("Statuses (matched/unproven/missing)", (m) => `${m.statuses.matched}/${m.statuses.unproven}/${m.statuses.missing}`);
row("Avg input / output tokens per analysis", (m) => perAnalysis(m, (t) => `${Math.round(t.input / t.analyses)} / ${Math.round(t.output / t.analyses)}`));
row("Avg thinking tokens / calls per analysis", (m) => perAnalysis(m, (t) => `${Math.round(t.thinking / t.analyses)} / ${(t.calls / t.analyses).toFixed(2)}`));
row("Measured cost: total / per analysis (USD)", (m) => perAnalysis(m, (t) => `$${t.cost.toFixed(4)} / $${(t.cost / t.analyses).toFixed(5)}`));

console.log("\nPer case: expectations met, levels across runs");
for (const c of cases) {
  console.log(`${c.id} ${c.title}`);
  for (const x of all) {
    const pc = x.m.perCase.get(c.id);
    if (!pc) continue;
    console.log(`   ${x.name.padEnd(24)} ${String(pc.exp).padEnd(14)} levels: ${pc.levels.join(", ") || "-"}`);
    for (const f of pc.failed) console.log(`      ✗ ${f}`);
  }
}
