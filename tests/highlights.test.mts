/**
 * Experience highlights are optional and start empty. Only text the user typed is
 * saved and sent to Gemini; the form's grey placeholder is never part of the profile.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { analysisProfile } from "../lib/job.ts";
import { buildUserContent } from "../lib/analysis/prompt.ts";
import { EMPTY_DRAFT, parseStoredProfile, profileToDraft, validateDraft } from "../lib/profile.ts";

const PLACEHOLDER =
  "e.g. Improved a mobile app experience, supported a product launch, or ran A/B tests with the growth team. Include only achievements that are true for you.";
const base = {
  ...EMPTY_DRAFT,
  currentRole: "Senior Business Analyst",
  targetRole: "Product Manager",
  yearsExperience: "6",
  skills: ["SQL", "Jira", "Stakeholder management"],
  location: "Bengaluru",
  workModes: ["hybrid" as const],
};
const sent = (draft: typeof base) => {
  const { profile } = validateDraft(draft);
  assert.ok(profile);
  return JSON.parse(buildUserContent(analysisProfile(profile), { description: "x", titleHint: null, companyHint: null }).split("\n")[1]);
};

describe("experience highlights", () => {
  it("a new profile starts with an empty field", () => {
    assert.equal(EMPTY_DRAFT.experienceHighlights, "");
  });
  it("the field stays optional", () => {
    assert.equal(validateDraft(base).errors.experienceHighlights, undefined);
    assert.ok(validateDraft(base).profile);
  });
  it("left empty: nothing is saved and Gemini receives null", () => {
    const { profile } = validateDraft(base);
    assert.equal(profile && "experienceHighlights" in profile, false);
    assert.equal(sent(base).experience_highlights, null);
  });
  it("whitespace only counts as empty", () => {
    assert.equal(sent({ ...base, experienceHighlights: "   \n  " }).experience_highlights, null);
  });
  it("typed text is saved and sent exactly as the user wrote it", () => {
    assert.equal(sent({ ...base, experienceHighlights: "Ran A/B tests on checkout." }).experience_highlights, "Ran A/B tests on checkout.");
  });
  it("the placeholder text is not part of the form's data, the saved profile or the request", () => {
    const fromStorage = parseStoredProfile(JSON.stringify({ ...validateDraft(base).profile, updatedAt: "2026-12-01T00:00:00Z" }));
    assert.ok(fromStorage);
    assert.equal(profileToDraft(fromStorage).experienceHighlights, "");
    const request = buildUserContent(analysisProfile(fromStorage), { description: "x", titleHint: null, companyHint: null });
    assert.equal(request.includes("Include only achievements"), false);
    assert.equal(request.includes("Improved a mobile app experience"), false);
  });
  it("the form shows the agreed grey placeholder, not a pre-filled value", () => {
    const form = readFileSync(new URL("../components/profile/ProfileForm.tsx", import.meta.url), "utf8");
    assert.ok(form.includes(`placeholder="${PLACEHOLDER}"`));
    assert.match(form, /value=\{draft\.experienceHighlights\}/);
    assert.doesNotMatch(form, /Key Tools:|Miro|Google Analytics|0-to-1 products|churn/i, "no sample content in the form");
  });
});
