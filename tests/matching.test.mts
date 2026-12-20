/**
 * Matching accuracy rules (audit P1–P3, prompt m2-v3). The AI replies here are TEST
 * DOUBLES used only to check the app's own rules; they are never shown in the product.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decideExperience,
  isGrounded,
  isRelevant,
  listedSkillIn,
  postProcess,
  softenGapWording,
} from "../lib/analysis/postprocess.ts";
import { PROMPT_VERSION, SYSTEM_INSTRUCTION, buildUserContent } from "../lib/analysis/prompt.ts";
import type { AiAnalysis } from "../lib/analysis/schema.ts";
import type { Profile } from "../lib/types.ts";
import { JD, PROFILE, aiReply } from "./helpers.mts";

type P = Omit<Profile, "updatedAt">;
const PM: P = {
  currentRole: "Product Manager",
  targetRole: "Senior Product Manager",
  yearsExperience: 6,
  skills: ["Product roadmap", "SQL", "A/B testing"],
  preferredLocations: ["Bengaluru"],
  workModes: ["hybrid"],
  experienceHighlights: "6 years as a product manager at a consumer fintech app.",
};

const withExperience = (
  job: Partial<AiAnalysis["job"]>,
  experience: Partial<AiAnalysis["experience_alignment"]>,
  extra: Partial<AiAnalysis> = {},
) => {
  const base = aiReply(extra);
  return aiReply({
    ...extra,
    job: { ...base.job, ...job },
    experience_alignment: { ...base.experience_alignment, ...experience },
  });
};

// The job description always contains each requirement's quote (the app drops requirements that don't come from the JD).
const run = (ai: AiAnalysis, profile: P = PROFILE, jobDescription = `${JD}\n${ai.requirements.map((r) => r.jd_evidence).join("\n")}`) => {
  const r = postProcess(ai, { profile, jobDescription, model: "m", promptVersion: PROMPT_VERSION });
  assert.ok(r.ok);
  return r.analysis;
};

describe("P1 — total experience is never role-specific experience", () => {
  it("role-specific years, profile doesn't show the role → below, even if the AI said meets", () => {
    const ai = withExperience(
      { required_years_min: 5, required_years_max: null, required_years_scope: "role_specific", required_role: "product management" },
      { status: "meets", role_evidence: "6 years as a business analyst", explanation: "You have 6 years of experience, which meets the 5+ years." },
    );
    const d = decideExperience(ai, PROFILE);
    assert.equal(d.status, "below");
    assert.equal(d.corrected, true);
    assert.match(d.explanation!, /6 years of total professional experience, but it doesn't clearly show 5\+ years of relevant experience \(product management\)/);
    assert.equal(d.basis, "role_not_demonstrated");
  });
  it("role-specific years, profile shows the role → the AI's 'meets' is kept", () => {
    const ai = withExperience(
      { required_years_min: 5, required_years_max: null, required_years_scope: "role_specific", required_role: "product management" },
      { status: "meets", role_evidence: "6 years as a product manager at a consumer fintech app", explanation: "Your 6 years as a product manager meet the 5+ years asked." },
    );
    assert.deepEqual(decideExperience(ai, PM), { status: "meets", explanation: null, corrected: false });
  });
  it("the current role counts as evidence of the role when the AI gave no quote", () => {
    const ai = withExperience(
      { required_years_min: 5, required_years_max: null, required_years_scope: "role_specific", required_role: "product management" },
      { status: "meets", role_evidence: null },
    );
    assert.equal(decideExperience(ai, PM).status, "meets");
  });
  it("alternatives the job accepts are honoured (BA for 'product management or business analysis')", () => {
    const ai = withExperience(
      { required_years_min: 3, required_years_max: 5, required_years_scope: "role_specific", required_role: "product management or business analysis" },
      { status: "exceeds", role_evidence: "Senior Business Analyst" },
    );
    assert.equal(decideExperience(ai, PROFILE).status, "exceeds");
  });
  it("a quote that isn't in the profile doesn't count as evidence of the role", () => {
    const ai = withExperience(
      { required_years_min: 5, required_years_max: null, required_years_scope: "role_specific", required_role: "product management" },
      { status: "meets", role_evidence: "Product manager at Acme for 6 years" },
    );
    assert.equal(decideExperience(ai, PROFILE).status, "below");
  });
  it("role shown but fewer years in total than asked → below", () => {
    const ai = withExperience(
      { required_years_min: 8, required_years_max: null, required_years_scope: "role_specific", required_role: "product management" },
      { status: "meets", role_evidence: "Product Manager" },
    );
    assert.equal(decideExperience(ai, PM).status, "below");
  });
  it("total years: 6 vs 5+ meets; 6 vs 7+ below; 15 vs 0–2 exceeds", () => {
    const total = (min: number | null, max: number | null, status: AiAnalysis["experience_alignment"]["status"]) =>
      decideExperience(withExperience({ required_years_min: min, required_years_max: max, required_years_scope: "total", required_role: null }, { status }), PROFILE).status;
    assert.equal(total(5, null, "meets"), "meets");
    assert.equal(total(5, null, "below"), "meets", "code corrects an AI 'below' when the total years are enough");
    assert.equal(total(7, null, "meets"), "below");
    assert.equal(total(0, 2, "meets"), "exceeds");
  });
  it("no years asked → the AI status is kept", () => {
    const ai = withExperience({ required_years_min: null, required_years_max: null, required_years_scope: "not_specified" }, { status: "not_specified" });
    assert.equal(decideExperience(ai, PROFILE).status, "not_specified");
  });
  it("correcting experience to 'below' lowers the level and removes a summary sentence that claims it is met", () => {
    const ai = withExperience(
      { required_years_min: 5, required_years_max: null, required_years_scope: "role_specific", required_role: "product management" },
      { status: "meets", role_evidence: null },
      { summary: "Your SQL and A/B testing line up well. You meet the 5+ years of experience asked. The main gap is roadmap ownership." },
    );
    const plain = run(aiReply());
    const a = run(ai);
    assert.equal(plain.alignmentLevel, "strong");
    assert.equal(a.experienceAlignment.status, "below");
    assert.equal(a.alignmentLevel, "partial");
    assert.equal(a.summary, "Your SQL and A/B testing line up well. The main gap is roadmap ownership.");
    assert.equal(a.checks?.experienceCorrected, 1);
  });
  it("'6 years' no longer grounds a matched role-specific requirement", () => {
    const base = aiReply();
    const a = run(
      aiReply({
        requirements: [
          ...base.requirements,
          { requirement: "Product management experience", category: "experience", importance: "must_have", jd_evidence: "4+ years of experience in product management or a related role", status: "matched", profile_evidence: "6 years", note: null },
        ],
      }),
    );
    const pm = a.requirements.find((r) => r.requirement === "Product management experience")!;
    assert.notEqual(pm.status, "matched");
    assert.equal(isGrounded("6 years", PROFILE), false);
  });
  it("the prompt sends total_professional_years and says it is not role experience", () => {
    const content = buildUserContent(PROFILE, { description: JD, titleHint: null, companyHint: null });
    assert.match(content, /"total_professional_years":6/);
    assert.doesNotMatch(content, /"years_experience"/);
    assert.match(SYSTEM_INSTRUCTION, /TOTAL experience across all roles\. It is NOT experience in any specific role/);
    assert.match(SYSTEM_INSTRUCTION, /Years thresholds .* go in experience_alignment only/);
    assert.equal(PROMPT_VERSION, "m2-v3");
  });
});

describe("P2 — every status is backed by the profile", () => {
  const req = (over: Partial<AiAnalysis["requirements"][number]>) => ({
    requirement: "Roadmap ownership",
    category: "experience" as const,
    importance: "must_have" as const,
    jd_evidence: "Experience owning a product roadmap",
    status: "matched" as const,
    profile_evidence: "Requirements gathering",
    note: null,
    ...over,
  });
  const only = (r: AiAnalysis["requirements"][number], profile: P = PROFILE) => run(aiReply({ requirements: [r] }), profile).requirements[0];

  it("matched with evidence from the profile that isn't about the requirement → unproven", () => {
    const r = only(req({ requirement: "Agile team experience", jd_evidence: "Experience in an Agile team", profile_evidence: "Led requirements for a payments app" }));
    assert.equal(r.status, "unproven");
    assert.match(r.note!, /doesn't clearly show agile team experience/);
    assert.equal(r.profileEvidence, "Led requirements for a payments app");
  });
  it("matched with relevant evidence or an equivalent stays matched", () => {
    assert.equal(only(req({ requirement: "SQL", jd_evidence: "Strong SQL skills", profile_evidence: "SQL" })).status, "matched");
    const data: P = { ...PROFILE, skills: ["PostgreSQL", "Tableau"] };
    assert.equal(only(req({ requirement: "SQL", jd_evidence: "Advanced SQL skills", profile_evidence: "PostgreSQL" }), data).status, "matched");
    assert.equal(only(req({ requirement: "Dashboards", jd_evidence: "Building dashboards in Tableau or Power BI", profile_evidence: "Tableau" }), data).status, "matched");
    assert.equal(only(req({ requirement: "A/B tests", jd_evidence: "Running experiments (A/B tests)", profile_evidence: "A/B testing" })).status, "matched");
  });
  it("matched with evidence that isn't in the profile → unproven (existing rule)", () => {
    const r = only(req({ requirement: "Python", jd_evidence: "Python for analysis", profile_evidence: "Python and pandas" }));
    assert.equal(r.status, "unproven");
    assert.equal(r.profileEvidence, null);
  });
  it("unproven without evidence from the profile → missing", () => {
    const r = only(req({ requirement: "Kubernetes", jd_evidence: "Kubernetes-based platform", status: "unproven", profile_evidence: "Kubernetes clusters", note: "Some exposure." }));
    assert.equal(r.status, "missing");
    assert.equal(r.profileEvidence, null);
    const r2 = only(req({ requirement: "Kubernetes", jd_evidence: "Kubernetes-based platform", status: "unproven", profile_evidence: null }));
    assert.equal(r2.status, "missing");
  });
  it("unproven with related evidence from the profile stays unproven (BA → PM)", () => {
    const r = only(req({ requirement: "Product management experience", jd_evidence: "product management experience", status: "unproven", profile_evidence: "Senior Business Analyst", note: "Your profile shows business analysis, not product management." }));
    assert.equal(r.status, "unproven");
    assert.equal(r.profileEvidence, "Senior Business Analyst");
  });
  it("missing but the requirement names a listed skill → unproven citing that skill (never matched)", () => {
    const r = only(req({ requirement: "Process mapping (BPMN)", jd_evidence: "Process mapping using BPMN", status: "missing", profile_evidence: null }), { ...PROFILE, skills: [...PROFILE.skills, "Process mapping"] });
    assert.equal(r.status, "unproven");
    assert.equal(r.profileEvidence, "Process mapping");
    assert.match(r.note!, /Your profile lists “Process mapping”/);
    const a = run(aiReply({ requirements: [req({ requirement: "SQL", jd_evidence: "Strong SQL", status: "missing", profile_evidence: null })] }));
    assert.equal(a.requirements[0].status, "unproven");
    assert.equal(a.checks?.missingToUnproven, 1);
  });
  it("listed-skill matching uses whole words and handles 'Agile / Scrum'", () => {
    assert.equal(listedSkillIn("Experience in Agile/Scrum teams", ["Agile / Scrum"]), "Agile / Scrum");
    assert.equal(listedSkillIn("Strong SQL skills", ["SQL"]), "SQL");
    assert.equal(listedSkillIn("NoSQL databases", ["SQL"]), null);
    assert.equal(listedSkillIn("Kubernetes", ["SQL", "Jira"]), null);
  });
  it("relevance check", () => {
    assert.ok(isRelevant("Senior Business Analyst", "product management or business analysis"));
    assert.equal(isRelevant("Senior Business Analyst", "product management"), false);
    assert.equal(isRelevant("6 years as a business analyst in fintech and e-commerce", "Agile team experience"), false);
    assert.ok(isRelevant("Wrote user stories and acceptance criteria", "Writing user stories"));
  });
  it("counts each correction", () => {
    const a = run(
      aiReply({
        requirements: [
          req({ requirement: "Agile", jd_evidence: "Agile teams", profile_evidence: "Led requirements for a payments app" }),
          req({ requirement: "Kubernetes", jd_evidence: "Kubernetes", status: "unproven", profile_evidence: null }),
        ],
      }),
    );
    assert.deepEqual(a.checks, { matchedToUnproven: 1, unprovenToMissing: 1, missingToUnproven: 0, experienceCorrected: 0 });
  });
});

describe("P3 — explanations say what the profile does and doesn't show", () => {
  const one = (over: Partial<AiAnalysis["requirements"][number]>) =>
    run(aiReply({ requirements: [{ requirement: "Figma", category: "tool", importance: "nice_to_have", jd_evidence: "Design tools like Figma", status: "missing", profile_evidence: null, note: null, ...over }] })).requirements[0];

  it("'you lack' / 'you don't have' become 'your profile doesn't show'", () => {
    assert.equal(softenGapWording("You lack Figma experience."), "Your profile doesn't show Figma experience.");
    assert.equal(softenGapWording("However, you lack the required AI experience."), "However, your profile doesn't show the required AI experience.");
    assert.equal(softenGapWording("You do not have REST API experience."), "Your profile doesn't show REST API experience.");
    assert.equal(one({ note: "You lack design tool experience." }).note, "Your profile doesn't show design tool experience.");
  });
  it("missing without a note gets a clear default", () => {
    assert.equal(one({}).note, "Not mentioned in your profile. If you have this, add it to your profile and analyse again.");
  });
  it("education and certifications get a neutral note", () => {
    const r = one({ requirement: "Bachelor's degree", category: "education", jd_evidence: "Bachelor's degree in business", note: "You do not have a degree." });
    assert.equal(r.status, "missing");
    assert.equal(r.note, "Your profile doesn't include education or certifications — check this yourself.");
  });
  it("summary sentences claiming too few years are removed when experience meets", () => {
    const ai = withExperience(
      { required_years_min: 4, required_years_max: null, required_years_scope: "total", required_role: null },
      { status: "below" },
      { summary: "Your SQL lines up. You have fewer years than the 4 years asked. The main gap is Amplitude." },
    );
    const a = run(ai);
    assert.equal(a.experienceAlignment.status, "meets");
    assert.equal(a.summary, "Your SQL lines up. The main gap is Amplitude.");
  });
  it("the prompt asks for gap notes that describe the profile, not the person", () => {
    assert.match(SYSTEM_INSTRUCTION, /Never write "you lack", "you don't have" or "you have no"/);
    assert.match(SYSTEM_INSTRUCTION, /a listed skill is never "missing"/);
    assert.match(SYSTEM_INSTRUCTION, /never say the experience requirement is met when experience_alignment is "below"/);
  });
});

describe("fixes from the first golden comparison", () => {
  it("grounding accepts the same word family (paraphrase 'business analysis' of 'business analyst')", () => {
    assert.ok(isGrounded("Business analysis", PROFILE));
    assert.ok(isGrounded("Business analysis experience", PROFILE));
    assert.equal(isGrounded("Machine learning models", PROFILE), false, "unrelated words still fail");
    assert.equal(isGrounded("6 years of experience", PROFILE), false, "years alone still fail");
  });
  it("BA → PM: unproven with a paraphrased related role stays unproven (golden c01/c16)", () => {
    const a = run(
      aiReply({
        requirements: [
          { requirement: "Product management experience", category: "experience", importance: "must_have", jd_evidence: "5+ years of product management experience", status: "unproven", profile_evidence: "Business analysis experience", note: "Your profile shows business analysis, not product management." },
        ],
      }),
    );
    assert.equal(a.requirements[0].status, "unproven");
    assert.equal(a.checks?.unprovenToMissing, 0);
  });
  it("role shown and minimum 0 years: an AI 'below' is corrected (golden c10)", () => {
    const senior: P = { ...PM, currentRole: "Director of Product", yearsExperience: 15 };
    const ai = withExperience(
      { required_years_min: 0, required_years_max: 2, required_years_scope: "role_specific", required_role: "product, analysis or consulting" },
      { status: "below", role_evidence: "Director of Product", explanation: "You have 15 years, which exceeds the limit of 2 years." },
    );
    const d = decideExperience(ai, senior);
    assert.equal(d.status, "exceeds");
    assert.equal(d.corrected, true);
  });
  it("the prompt requires exact, non-years evidence and 'unproven' for a related role", () => {
    assert.match(SYSTEM_INSTRUCTION, /copied EXACTLY from the PROFILE .* never paraphrased, never a number of years/);
    assert.match(SYSTEM_INSTRUCTION, /a related current role .* makes it "unproven", not "missing"/);
  });
});
