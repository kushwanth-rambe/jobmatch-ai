/**
 * Product Ownership / Product Management requirements, and location placeholders.
 * A job title alone (e.g. "Senior Business Analyst") is not proof of product ownership work.
 * AI replies here are TEST DOUBLES.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isLocationPlaceholder, postProcess, showsProductRoleWork } from "../lib/analysis/postprocess.ts";
import type { AiAnalysis } from "../lib/analysis/schema.ts";
import type { Profile } from "../lib/types.ts";
import { JD, aiReply } from "./helpers.mts";

type P = Omit<Profile, "updatedAt">;
type Req = AiAnalysis["requirements"][number];
const BA: P = {
  currentRole: "Senior Business Analyst",
  targetRole: "Product Manager",
  yearsExperience: 6,
  skills: ["Agile / Scrum", "Jira", "Stakeholder management"],
  preferredLocations: ["Bengaluru", "Pune"],
  workModes: ["hybrid", "remote"],
  experienceHighlights: "Supported backlog refinement for two Scrum teams; wrote user stories and acceptance criteria.",
};
const PO: P = {
  ...BA,
  currentRole: "Product Owner",
  experienceHighlights: "Owned the checkout roadmap and prioritised the product backlog for two squads.",
};
const PO_REQ = (over: Partial<Req> = {}): Req => ({
  requirement: "Product Ownership/Product Management",
  category: "experience",
  importance: "must_have",
  jd_evidence: "3+ years of experience in Product Ownership, Product Management, or a related role",
  status: "matched",
  profile_evidence: "Senior Business Analyst",
  note: null,
  ...over,
});
// The shared sample JD states "Location: Bengaluru, hybrid"; location tests use it without that line.
const JD_NO_LOCATION = JD.replace(/^Location:.*$/m, "");
const run = (requirements: Req[], profile: P = BA, extra: Partial<AiAnalysis> = {}, jdExtra = "", baseJd = JD) => {
  const r = postProcess(aiReply({ requirements, ...extra }), {
    profile,
    jobDescription: `${baseJd}\n${requirements.map((q) => q.jd_evidence).join("\n")}\n${jdExtra}`,
    model: "m",
    promptVersion: "v",
  });
  assert.ok(r.ok);
  return r.analysis;
};

describe("Product Ownership / Product Management needs product work as evidence", () => {
  it("the title 'Senior Business Analyst' alone → unproven, saying what isn't shown", () => {
    const [r] = run([PO_REQ({ jd_evidence: "Experience in Product Ownership or Product Management" })]).requirements;
    assert.equal(r.status, "unproven");
    assert.equal(r.profileEvidence, "Senior Business Analyst");
    // Either the existing relevance check or the new product-work check catches it; both say what isn't shown.
    assert.match(r.note!, /doesn't (?:clearly )?show product (?:ownership|management)/i);
  });
  it("supporting someone else's backlog is not ownership", () => {
    assert.equal(showsProductRoleWork("Supported backlog refinement for two Scrum teams"), false);
    const [r] = run([PO_REQ({ jd_evidence: "Experience in Product Ownership or Product Management", profile_evidence: "Supported backlog refinement for two Scrum teams" })]).requirements;
    assert.notEqual(r.status, "matched");
  });
  for (const [label, profile, evidence] of [
    ["a Product Owner title", PO, "Product Owner"],
    ["roadmap ownership", PO, "Owned the checkout roadmap"],
    ["backlog prioritisation", PO, "prioritised the product backlog for two squads"],
  ] as const) {
    it(`stays matched with ${label} as evidence`, () => {
      const [r] = run([PO_REQ({ jd_evidence: "Experience in Product Ownership or Product Management", profile_evidence: evidence })], profile).requirements;
      assert.equal(r.status, "matched");
      assert.equal(r.note, null);
    });
  }
  it("evidence words not in the profile are still rejected (no inferred responsibilities)", () => {
    const [r] = run([PO_REQ({ jd_evidence: "Experience in Product Ownership or Product Management", profile_evidence: "Owned the product roadmap for a fintech app" })]).requirements;
    assert.equal(r.status, "unproven");
    assert.equal(r.profileEvidence, null, "the invented quote is removed");
  });
});

describe("the job explicitly accepts an Agile Business Analyst", () => {
  it("stays matched, with a note that it's matched through the accepted role", () => {
    const [r] = run([PO_REQ({ jd_evidence: "Product Ownership or Product Management experience (Agile Business Analysts also considered)" })]).requirements;
    assert.equal(r.status, "matched");
    assert.equal(r.profileEvidence, "Senior Business Analyst");
    assert.equal(
      r.note,
      "Matched through your business analyst experience, which the job description accepts as an alternative. Your profile doesn't show product ownership responsibilities such as owning a roadmap or backlog.",
    );
  });
  it("evidence written as a sentence (\"6 years as a business analyst\") also counts when the job accepts BA (golden c03/c09)", () => {
    const profile = { ...BA, experienceHighlights: "6 years as a business analyst in fintech and e-commerce." };
    for (const jd of [
      "3–5 years of experience in product management, or in a closely related role such as business analysis with strong product exposure.",
      "At least 2 years of experience as a Product Owner, Business Analyst or similar in an Agile team.",
    ]) {
      const [r] = run([PO_REQ({ requirement: "Product Ownership/Product Management", jd_evidence: jd, profile_evidence: "6 years as a business analyst" })], profile).requirements;
      assert.equal(r.status, "matched", jd);
      assert.match(r.note!, /^Matched through your business analyst experience, which the job description accepts as an alternative\./);
    }
  });
  it("a bare noun is not enough: 'analyst' alone doesn't match 'data analyst' accepted by the job", () => {
    const [r] = run([PO_REQ({ jd_evidence: "Product Ownership or Product Management (data analysts considered)", profile_evidence: "Senior Business Analyst" })]).requirements;
    assert.notEqual(r.status, "matched");
  });
  it("a generic 'or a related role' is not an explicit acceptance of BA", () => {
    const [r] = run([PO_REQ()]).requirements;
    assert.notEqual(r.status, "matched");
  });
});

describe("other matches are not affected", () => {
  it("Jira and Agile / Scrum stay matched; a CSPO certification stays missing", () => {
    const reqs: Req[] = [
      { requirement: "Jira", category: "tool", importance: "must_have", jd_evidence: "Experience with Jira", status: "matched", profile_evidence: "Jira", note: null },
      { requirement: "Agile/Scrum", category: "skill", importance: "must_have", jd_evidence: "Working in Agile/Scrum teams", status: "matched", profile_evidence: "Agile / Scrum", note: null },
      { requirement: "CSPO certification", category: "certification", importance: "nice_to_have", jd_evidence: "Certified Scrum Product Owner (CSPO)", status: "missing", profile_evidence: null, note: null },
    ];
    const a = run(reqs);
    assert.deepEqual(a.requirements.map((r) => [r.requirement, r.status]), [["Jira", "matched"], ["Agile/Scrum", "matched"], ["CSPO certification", "missing"]]);
  });
  it("unproven BA → PM keeps citing the related role (unchanged)", () => {
    const [r] = run([PO_REQ({ status: "unproven", note: "Your profile shows business analysis, not product ownership." })]).requirements;
    assert.equal(r.status, "unproven");
    assert.equal(r.profileEvidence, "Senior Business Analyst");
  });
  it("'Production support' or 'Product analytics' requirements are not treated as product-role requirements", () => {
    const [r] = run([
      { requirement: "Product analytics tools", category: "tool", importance: "nice_to_have", jd_evidence: "Experience with product analytics tools such as Jira dashboards", status: "matched", profile_evidence: "Jira", note: null },
    ]).requirements;
    assert.equal(r.status, "matched");
  });
});

describe("location placeholders are missing information", () => {
  const withLocation = (location: string, work_mode: AiAnalysis["job"]["work_mode"], jdExtra = "") =>
    run(
      [PO_REQ({ profile_evidence: "Product Owner" })],
      PO,
      { job: { ...aiReply().job, location, work_mode }, location_alignment: { status: "not_aligned", explanation: "The job is in [City, State], which isn't in your preferences." } },
      `Location: ${location}\n${jdExtra}`,
      JD_NO_LOCATION,
    );
  it("recognises template placeholders, not real locations", () => {
    for (const t of ["[City, State / Hybrid / Remote]", "{Location}", "<City>", "Location: TBD"]) assert.ok(isLocationPlaceholder(t), t);
    for (const t of ["Bengaluru, India", "Pune (hybrid)", "[Remote]", "Remote - India", "London, UK"]) assert.equal(isLocationPlaceholder(t), false, t);
  });
  it("'[City, State / Hybrid / Remote]' → no location, no work mode, status unclear", () => {
    const a = withLocation("[City, State / Hybrid / Remote]", "hybrid");
    assert.equal(a.job.location, null);
    assert.equal(a.job.workMode, null);
    assert.equal(a.locationAlignment.status, "unclear");
    assert.match(a.locationAlignment.explanation, /doesn't state a location or work mode \(it contains a placeholder, “\[City, State \/ Hybrid \/ Remote\]”\)/);
  });
  it("keeps the work mode when the rest of the job description states it", () => {
    const a = withLocation("[City, State]", "remote", "This is a fully remote role.");
    assert.equal(a.job.location, null);
    assert.equal(a.job.workMode, "remote");
    assert.equal(a.locationAlignment.status, "unclear");
    assert.match(a.locationAlignment.explanation, /doesn't state a location \(it contains a placeholder/);
  });
  it("a real location is unchanged", () => {
    const a = run([PO_REQ({ profile_evidence: "Product Owner" })], PO, { job: { ...aiReply().job, location: "Bengaluru", work_mode: "hybrid" }, location_alignment: { status: "aligned", explanation: "Hybrid in Bengaluru matches your preferences." } });
    assert.equal(a.job.location, "Bengaluru");
    assert.equal(a.job.workMode, "hybrid");
    assert.equal(a.locationAlignment.status, "aligned");
  });
});
