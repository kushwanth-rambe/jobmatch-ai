/**
 * Step 1 — skill synonym matching. Equivalent wording of the same skill is recognised;
 * related-but-different skills stay distinct; a match still needs evidence from the profile.
 * AI replies here are TEST DOUBLES.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isGrounded, listedSkillIn, postProcess, sameSkillWord } from "../lib/analysis/postprocess.ts";
import type { AiAnalysis } from "../lib/analysis/schema.ts";
import type { Profile } from "../lib/types.ts";
import { JD, aiReply } from "./helpers.mts";

type P = Omit<Profile, "updatedAt">;
const PROFILE: P = {
  currentRole: "Senior Business Analyst",
  targetRole: "Product Manager",
  yearsExperience: 6,
  skills: ["Product Owner", "Business Analyst", "Agile", "Scrum", "Jira", "SQL", "Project Manager"],
  preferredLocations: ["Bengaluru"],
  workModes: ["hybrid"],
};
const COMBINED: P = { ...PROFILE, skills: ["Agile / Scrum", "Jira", "A/B testing"] };

type Req = AiAnalysis["requirements"][number];
const req = (over: Partial<Req>): Req => ({
  requirement: "X",
  category: "skill",
  importance: "must_have",
  jd_evidence: "X",
  status: "matched",
  profile_evidence: null,
  note: null,
  ...over,
});
const one = (r: Req, profile: P = PROFILE) => {
  const out = postProcess(aiReply({ requirements: [r] }), { profile, jobDescription: `${JD}\n${r.jd_evidence}`, model: "m", promptVersion: "v" });
  assert.ok(out.ok);
  return out.analysis.requirements[0];
};

describe("equivalent wording of the same skill", () => {
  it("word families: owner ~ ownership, analyst ~ analysis, manager ~ management, plurals", () => {
    for (const [a, b] of [["owner", "ownership"], ["analyst", "analysis"], ["analysts", "analysis"], ["manager", "management"], ["developer", "development"], ["leader", "leadership"], ["owners", "owner"]]) {
      assert.ok(sameSkillWord(a, b), `${a} ~ ${b}`);
    }
  });
  it("a listed skill is recognised in equivalent JD wording", () => {
    assert.equal(listedSkillIn("Product ownership experience", PROFILE.skills), "Product Owner");
    assert.equal(listedSkillIn("Strong business analysis skills", PROFILE.skills), "Business Analyst");
    assert.equal(listedSkillIn("Experience with Agile methodology", PROFILE.skills), "Agile");
    assert.equal(listedSkillIn("Working within the Scrum framework", PROFILE.skills), "Scrum");
    assert.equal(listedSkillIn("Project management of delivery teams", PROFILE.skills), "Project Manager");
  });
  it("a combined skill 'Agile / Scrum' covers either side; 'A/B testing' stays one skill", () => {
    assert.equal(listedSkillIn("Agile methodology", COMBINED.skills), "Agile / Scrum");
    assert.equal(listedSkillIn("Scrum framework", COMBINED.skills), "Agile / Scrum");
    assert.equal(listedSkillIn("Running A/B testing programmes", COMBINED.skills), "A/B testing");
    assert.equal(listedSkillIn("Testing frameworks", COMBINED.skills), null, "'A/B testing' must not match plain 'testing'");
  });
  it("evidence in equivalent wording is accepted as coming from the profile", () => {
    assert.ok(isGrounded("Product ownership", PROFILE));
    assert.ok(isGrounded("Business analysis", PROFILE));
    assert.ok(isGrounded("Agile methodology", PROFILE));
    assert.ok(isGrounded("Scrum framework", PROFILE));
  });
  it("matched 'Agile methodology' with evidence 'Agile methodology' stays matched (was downgraded before)", () => {
    const r = one(req({ requirement: "Agile methodology", jd_evidence: "Experience with Agile methodology", profile_evidence: "Agile methodology" }));
    assert.equal(r.status, "matched");
  });
  it("matched 'Product ownership' with evidence 'Product Owner' stays matched", () => {
    const r = one(req({ requirement: "Product ownership", jd_evidence: "Product ownership experience", profile_evidence: "Product Owner" }));
    assert.equal(r.status, "matched");
  });
  it("AI says missing but the profile lists the skill in other words → unproven citing it (never upgraded to matched)", () => {
    const r = one(req({ requirement: "Product ownership", jd_evidence: "Product ownership experience", status: "missing" }));
    assert.equal(r.status, "unproven");
    assert.equal(r.profileEvidence, "Product Owner");
    const r2 = one(req({ requirement: "Business analysis", jd_evidence: "Strong business analysis skills", status: "missing" }));
    assert.equal(r2.status, "unproven");
    assert.equal(r2.profileEvidence, "Business Analyst");
  });
});

describe("related but different skills stay distinct", () => {
  it("word pairs that are related, not equivalent", () => {
    for (const [a, b] of [["analytics", "analyst"], ["analytics", "analysis"], ["product", "production"], ["market", "marketing"], ["jira", "confluence"], ["sql", "nosql"]]) {
      assert.equal(sameSkillWord(a, b), false, `${a} ≁ ${b}`);
    }
  });
  it("Jira and Confluence remain distinct", () => {
    assert.equal(listedSkillIn("Experience with Confluence", PROFILE.skills), null);
    const r = one(req({ requirement: "Confluence", category: "tool", jd_evidence: "Experience with Confluence", status: "missing" }));
    assert.equal(r.status, "missing", "Jira on the profile must not turn a Confluence gap into unproven");
    const jira = one(req({ requirement: "Jira", category: "tool", jd_evidence: "Experience with Jira", profile_evidence: "Jira" }));
    assert.equal(jira.status, "matched");
  });
  it("Business Analyst doesn't cover business analytics; SQL doesn't cover NoSQL", () => {
    assert.equal(listedSkillIn("Business analytics and BI", PROFILE.skills), null);
    assert.equal(listedSkillIn("NoSQL databases", PROFILE.skills), null);
  });
});

describe("credentials are not proven by a listed skill", () => {
  it("'Agile / Scrum' does not turn a missing CSPO/PSPO certification into unproven (golden c09)", () => {
    const r = one(
      req({ requirement: "CSPO or PSPO certification", category: "certification", jd_evidence: "Certified Scrum Product Owner (CSPO) or PSPO certification.", status: "missing" }),
      COMBINED,
    );
    assert.equal(r.status, "missing");
    assert.equal(r.note, "Your profile doesn't include education or certifications — check this yourself.");
  });
  it("a listed 'Scrum' skill does not cover a Scrum certification either", () => {
    const r = one(req({ requirement: "Scrum certification", category: "certification", jd_evidence: "Certified ScrumMaster or Scrum certification", status: "missing" }));
    assert.equal(r.status, "missing");
  });
  it("the same skill wording as a skill requirement is still recognised", () => {
    const r = one(req({ requirement: "Scrum", category: "skill", jd_evidence: "Experience working in Scrum", status: "missing" }), COMBINED);
    assert.equal(r.status, "unproven");
    assert.equal(r.profileEvidence, "Agile / Scrum");
  });
});

describe("unsupported claims are still not matched", () => {
  it("evidence that isn't in the profile → unproven, evidence removed", () => {
    const r = one(req({ requirement: "Confluence", category: "tool", jd_evidence: "Experience with Confluence", profile_evidence: "Confluence" }));
    assert.equal(r.status, "unproven");
    assert.equal(r.profileEvidence, null);
  });
  it("'Business analytics' is not grounded by a Business Analyst profile (previously accepted by the 5-letter rule)", () => {
    assert.equal(isGrounded("Business analytics", PROFILE), false);
    const r = one(req({ requirement: "Business analytics", jd_evidence: "Business analytics and BI", profile_evidence: "Business analytics" }));
    assert.equal(r.status, "unproven");
  });
  it("a filler word alone is never evidence", () => {
    assert.equal(isGrounded("Methodology", PROFILE), false);
    assert.equal(isGrounded("frameworks", PROFILE), false);
  });
});
