/**
 * Experience alignment wording (Dec 2026 Production finding): a Senior Business Analyst with
 * 6 years in total, against "3+ years in Product Management, Product Ownership or a related role".
 * Total experience must not be confused with demonstrated relevant experience, and BA experience
 * must not be called irrelevant. AI replies here are TEST DOUBLES.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideExperience, postProcess } from "../lib/analysis/postprocess.ts";
import type { AiAnalysis } from "../lib/analysis/schema.ts";
import type { Profile } from "../lib/types.ts";
import { JD, PROFILE, aiReply } from "./helpers.mts";

type P = Omit<Profile, "updatedAt">;
const ROLE = "Product Management, Product Ownership, or a related role in a software or technology environment";
const JOB_LINE = "3+ years of experience in Product Management, Product Ownership, or a related role in a software or technology environment.";
const BA: P = {
  currentRole: "Senior Business Analyst",
  targetRole: "Product Manager",
  yearsExperience: 6,
  skills: ["Jira", "SQL", "Stakeholder management", "Requirements gathering", "A/B testing"],
  preferredLocations: ["Bengaluru"],
  workModes: ["hybrid"],
  experienceHighlights: "Led requirements for a payments app; ran A/B tests with the growth team.",
};

const reply = (experience: Partial<AiAnalysis["experience_alignment"]>, overrides: Partial<AiAnalysis> = {}) => {
  const base = aiReply(overrides);
  return aiReply({
    ...overrides,
    job: { ...base.job, required_years_min: 3, required_years_max: null, required_years_scope: "role_specific", required_role: ROLE },
    experience_alignment: { status: "meets", role_evidence: null, explanation: "AI explanation.", ...experience },
  });
};
const analyse = (ai: AiAnalysis, profile: P = BA) => {
  const r = postProcess(ai, { profile, jobDescription: `${JD}\n${JOB_LINE}\nExperience with Jira.`, model: "m", promptVersion: "v" });
  assert.ok(r.ok);
  return r.analysis;
};

function assertClearWording(text: string) {
  assert.match(text, /6 years of total professional experience/);
  assert.match(text, /doesn't clearly show 3\+ years of relevant experience/);
  assert.match(text, /Product Management, Product Ownership, or a related role/);
  assert.match(text, /experience as a Senior Business Analyst may be relevant, depending on your responsibilities/);
  assert.doesNotMatch(text, /below the level|too few years|fewer years|not enough years/i, "must not imply total experience is insufficient");
  assert.doesNotMatch(text, /rather than|not relevant|irrelevant/i, "must not call BA experience irrelevant");
}

describe("experience wording: relevant role not demonstrated (BA, 6 yrs, '3+ yrs PM/PO or related')", () => {
  for (const [label, experience] of [
    ["the AI said meets and quoted the BA role as 'related'", { status: "meets" as const, role_evidence: "Senior Business Analyst" }],
    ["the AI said meets without a quote", { status: "meets" as const, role_evidence: null }],
    ["the AI said below with its own wording", { status: "below" as const, explanation: "You have 6 years as a Business Analyst rather than in product management." }],
  ] as const) {
    it(`${label} → 'not clearly demonstrated' wording, marked role_not_demonstrated`, () => {
      const a = analyse(reply(experience));
      assert.equal(a.experienceAlignment.status, "below");
      assert.equal(a.experienceAlignment.basis, "role_not_demonstrated");
      assertClearWording(a.experienceAlignment.explanation);
    });
  }
  it("the summary no longer claims too few years when total years are enough", () => {
    const a = analyse(reply({ status: "below" }, { summary: "Your Jira and SQL skills line up well. You have fewer years than the 3 years asked. Product ownership is not clearly shown." }));
    assert.doesNotMatch(a.summary, /fewer years/);
    assert.match(a.summary, /Jira and SQL/);
  });
  it("the level rule is unchanged: experience not demonstrated still prevents 'Strong'", () => {
    const strongWithoutRoleYears = analyse(aiReply());
    const a = analyse(reply({ status: "meets" }));
    assert.equal(strongWithoutRoleYears.alignmentLevel, "strong");
    assert.equal(a.alignmentLevel, "partial");
  });
  it("skill matching is unchanged: Jira and the other listed skills keep their statuses", () => {
    const withJira = (base: AiAnalysis) => ({
      ...base,
      requirements: [
        ...base.requirements,
        { requirement: "Jira", category: "tool" as const, importance: "must_have" as const, jd_evidence: "Experience with Jira", status: "matched" as const, profile_evidence: "Jira", note: null },
      ],
    });
    const before = analyse(withJira(aiReply()));
    const after = analyse(withJira(reply({ status: "meets" })));
    assert.deepEqual(after.requirements, before.requirements);
    assert.equal(after.requirements.find((r) => r.requirement === "Jira")?.status, "matched");
  });
});

describe("experience wording: sufficient relevant experience shown", () => {
  it("a Product Owner with 6 years → meets, AI wording kept, no role_not_demonstrated", () => {
    const po: P = { ...BA, currentRole: "Product Owner", experienceHighlights: "6 years as a product owner for a fintech app." };
    const a = analyse(reply({ status: "meets", role_evidence: "6 years as a product owner for a fintech app", explanation: "Your 6 years as a product owner meet the 3+ years asked." }), po);
    assert.equal(a.experienceAlignment.status, "meets");
    assert.equal(a.experienceAlignment.basis, undefined);
    assert.equal(a.experienceAlignment.explanation, "Your 6 years as a product owner meet the 3+ years asked.");
  });
  it("a BA whose highlights show product ownership → meets (BA experience counts when the profile shows the work)", () => {
    const baPo: P = { ...BA, experienceHighlights: "3 years as product owner for a mobile app while working as a business analyst." };
    const d = decideExperience(reply({ status: "meets", role_evidence: "3 years as product owner for a mobile app" }), baPo);
    assert.equal(d.status, "meets");
    assert.equal(d.basis, undefined);
  });
});

describe("experience wording: a genuine shortfall in total years keeps the numeric wording", () => {
  it("7+ years of experience in general, 6 in the profile → below with years compared", () => {
    const base = aiReply();
    const d = decideExperience(
      aiReply({ job: { ...base.job, required_years_min: 7, required_years_max: null, required_years_scope: "total", required_role: null }, experience_alignment: { status: "meets", role_evidence: null, explanation: "x" } }),
      PROFILE,
    );
    assert.equal(d.status, "below");
    assert.equal(d.basis, undefined);
    assert.equal(d.explanation, "The job asks for 7+ years of experience; your profile shows 6 years.");
  });
  it("role shown but too few years in total → below, says total years", () => {
    const po: P = { ...BA, currentRole: "Product Owner", yearsExperience: 2 };
    const d = decideExperience(reply({ status: "meets", role_evidence: "Product Owner" }), po);
    assert.equal(d.status, "below");
    assert.equal(d.basis, undefined);
    assert.match(d.explanation!, /your profile shows 2 years of experience in total/);
  });
});
