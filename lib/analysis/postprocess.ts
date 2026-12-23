/**
 * App-code checks applied to every AI reply before it is shown (spec §6.5).
 * The AI classifies; this code verifies and decides the headline:
 *   - drops requirements that don't come from the job description,
 *   - evidence checks: a "matched" item must cite words found in the profile that
 *     relate to the requirement (else "unproven"); an "unproven" item must cite words
 *     found in the profile (else "missing"); a "missing" item that names a listed
 *     skill becomes "unproven" (never "matched"),
 *   - experience: total years are compared in code, and years asked in a specific role
 *     only count when the profile shows that role (total years are never role experience),
 *   - removes hiring-prediction wording and suitability verdicts ("You are a strong fit"),
 *   - calculates Strong / Partial / Limited alignment from the counts.
 */
import type { AlignmentLevel, Analysis, ExperienceStatus, Profile, Requirement } from "../types.ts";
import type { AiAnalysis } from "./schema.ts";

export const MAX_REQUIREMENTS = 15;
export const MAX_TO_CLARIFY = 5;

const LIMITS = {
  requirement: 80,
  jdEvidence: 150,
  profileEvidence: 120,
  note: 160,
  explanation: 240,
  summary: 400,
  clarify: 200,
  short: 80,
};

const STOPWORDS = new Set(
  `a an and are as at be been being by can could do does for from has have having in into is it its of on or our
  such than that the their them then there these this those to was were will with within without you your we us
  experience experienced years year skills skill knowledge ability abilities strong proven good great excellent solid
  work working worked team teams related relevant including include includes using use used etc plus preferred
  required requirement requirements must nice ideally least more other similar across level levels deep hands
  understanding familiarity familiar demonstrated track record background role roles candidate ideal
  methodology methodologies framework frameworks`
    .split(/\s+/)
    .filter(Boolean),
);

/** Lower-case meaningful words ("A/B testing" → ["testing"], "C++" stays "c++"). */
export function meaningfulTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9+#]+/)) {
    const t = raw.replace(/^[+#]+/, ""); // keep "c++" / "c#", drop stray leading symbols
    if (t.length < 2 || STOPWORDS.has(t)) continue;
    out.add(t);
    if (t.length > 4 && t.endsWith("s")) out.add(t.slice(0, -1)); // "dashboards" ~ "dashboard"
  }
  return out;
}

function overlaps(a: Set<string>, b: Set<string>): boolean {
  for (const t of a) if (b.has(t)) return true;
  return false;
}

/** Words that can count as evidence: skills, highlights and current role (not the target role). */
export function profileEvidenceTokens(profile: Omit<Profile, "updatedAt">): Set<string> {
  return meaningfulTokens([profile.skills.join(" , "), profile.experienceHighlights ?? "", profile.currentRole].join(" \n "));
}

/** Share of the evidence's meaningful words needed in the profile for it to count as "from the profile". */
export const GROUNDING_THRESHOLD = 0.6;

/**
 * True when the cited evidence really comes from the profile: most of its
 * meaningful words (≥ 60%) must appear in the profile's skills, highlights or current role.
 * A bare number of years ("6 years") is never evidence on its own: total years say
 * nothing about a specific skill or role (experience is checked separately).
 */
export function isGrounded(evidence: string | null, profile: Omit<Profile, "updatedAt">, profileTokens = profileEvidenceTokens(profile)): boolean {
  if (!evidence || !evidence.trim()) return false;
  const tokens = meaningfulTokens(evidence);
  if (tokens.size === 0) return false;
  let found = 0;
  for (const t of tokens) if (profileTokens.has(t) || inSameWordFamily(t, profileTokens)) found += 1;
  return found / tokens.size >= GROUNDING_THRESHOLD;
}

/**
 * Word families that name the same skill or role. Kept deliberately small and explicit:
 * only forms that mean the same thing in a profile or job description.
 * Related-but-different words stay distinct (analytics ≠ analysis, production ≠ product,
 * marketing ≠ market, Jira ≠ Confluence).
 */
const WORD_FAMILIES: Record<string, string> = {
  analyst: "analysis",
  analysts: "analysis",
  analyses: "analysis",
  manager: "management",
  managers: "management",
  managing: "management",
  developer: "development",
  developers: "development",
};

const FAMILY_NAMES = new Set(Object.values(WORD_FAMILIES));

/**
 * Normal form of a word for skill matching: an explicit family (analyst → analysis), "-ship"
 * removed (ownership → owner, leadership → leader), or a plural "s" removed (owners → owner).
 */
export function skillStem(word: string): string {
  const w = word.toLowerCase();
  if (WORD_FAMILIES[w]) return WORD_FAMILIES[w];
  if (FAMILY_NAMES.has(w)) return w; // "analysis" itself, not a plural
  if (w.endsWith("ships") && w.length > 8) return w.slice(0, -5);
  if (w.endsWith("ship") && w.length > 7) return w.slice(0, -4);
  if (w.endsWith("s") && !w.endsWith("ss") && w.length > 4) return w.slice(0, -1);
  return w;
}

/** True when two words name the same skill: identical, or the same normal form (owner ~ ownership). */
export function sameSkillWord(a: string, b: string): boolean {
  if (a === b) return true;
  return a.length >= 3 && b.length >= 3 && skillStem(a) === skillStem(b);
}

function inSameWordFamily(word: string, profileTokens: Set<string>): boolean {
  for (const p of profileTokens) if (sameSkillWord(word, p)) return true;
  return false;
}

/** Small groups of tools/terms that count as the same thing for the relevance check. */
const EQUIVALENT_GROUPS = [
  ["dashboard", "dashboards", "tableau", "power", "looker", "visualisation", "visualization", "bi"],
  ["backlog", "jira"],
  ["experiment", "experiments", "experimentation", "testing", "tests"],
  ["spreadsheet", "spreadsheets", "excel", "sheets"],
];

function wordsRelate(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a))) return true; // "postgresql" ~ "sql"
  if (a.length >= 4 && b.length >= 4 && a.slice(0, 4) === b.slice(0, 4)) return true; // "analyst" ~ "analysis"
  return EQUIVALENT_GROUPS.some((g) => g.includes(a) && g.includes(b));
}

/**
 * True when the evidence is about the requirement: at least one meaningful word of the
 * evidence relates to a word of the requirement (or its quote from the JD).
 * Catches "matched" items backed by a general background line instead of the skill itself.
 */
export function isRelevant(evidence: string | null, requirementText: string): boolean {
  if (!evidence) return false;
  const ev = meaningfulTokens(evidence);
  const rq = meaningfulTokens(requirementText);
  for (const a of ev) for (const b of rq) if (wordsRelate(a, b)) return true;
  return false;
}

const escapeRegExp = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const words = (text: string) => text.toLowerCase().split(/[^a-z0-9+#]+/).filter(Boolean);

/** True when the words of `phrase` appear in `text`, in order and next to each other, allowing word families. */
function containsPhrase(text: string[], phrase: string[]): boolean {
  if (phrase.length === 0) return false;
  for (let i = 0; i + phrase.length <= text.length; i++) {
    if (phrase.every((w, j) => sameSkillWord(w, text[i + j]))) return true;
  }
  return false;
}

/**
 * A profile skill named in the requirement or its JD quote, if any (case-insensitive, whole words).
 * Accepts the same word family ("Product Owner" in "product ownership", "Business Analyst" in
 * "business analysis"), and either side of a combined skill written with a spaced slash
 * ("Agile / Scrum" covers "Agile methodology" and "Scrum framework"; "A/B testing" stays one skill).
 */
export function listedSkillIn(text: string, skills: string[]): string | null {
  const hay = text.toLowerCase();
  const hayWords = words(text);
  for (const skill of skills) {
    const s = skill.trim().toLowerCase();
    if (s.length < 2) continue;
    const pattern = escapeRegExp(s).replace(/\s*\/\s*/g, "\\s*/\\s*").replace(/\s+/g, "\\s+");
    if (new RegExp(`(?<![a-z0-9])${pattern}(?![a-z0-9])`, "i").test(hay)) return skill.trim();
    for (const part of s.split(/\s+\/\s+/)) {
      if (containsPhrase(hayWords, words(part))) return skill.trim();
    }
  }
  return null;
}

const PREDICTION_PATTERN =
  /\b(chances?|odds|likelihood|probabilit(?:y|ies)|probable|guarantee[ds]?|candidacy|likely to (?:be|get) (?:hired|selected|shortlisted|an? (?:offer|interview))|(?:get|be|being|getting) (?:hired|shortlisted|selected)|you (?:will|would) (?:get (?:the|this) (?:job|role|offer))|willing(?:ness)? to (?:hire|consider|train|accept)|hiring success rate)\b|\d{1,3}(?:\.\d+)?\s?%/i;

/** True when text sounds like a hiring prediction or a percentage score (AC-A4). */
export function containsPrediction(text: string): boolean {
  return PREDICTION_PATTERN.test(text);
}

const lowerFirst = (t: string) => (/^[A-Z][a-z]/.test(t) ? t[0].toLowerCase() + t.slice(1) : t);

export function truncate(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  // Prefer ending at a full sentence so text is never cut mid-thought.
  const sentences = t.match(/[^.!?]+[.!?]+(?:\s|$)/g) ?? [];
  let kept = "";
  for (const sentence of sentences) {
    if ((kept + sentence).trim().length > max) break;
    kept += sentence;
  }
  if (kept.trim().length >= max * 0.5) return kept.trim();
  const cut = t.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd() + "…";
}

const FIT_ADJECTIVE = "(?:strong|good|great|excellent|perfect|ideal|solid|natural|top|close|decent|reasonable|suitable|poor|weak|bad)";

/**
 * Suitability verdicts ("You are a strong fit", "ideal candidate", "you should apply").
 * JobMatch shows what the profile does and doesn't show; it never judges the person (spec §6.5).
 * The level badge is calculated by app code, so verdict wording from the AI is never needed.
 */
const VERDICT_PATTERN = new RegExp(
  [
    `\\b(?:you are|you're|you'd be|you would be|you seem|you look like|this makes you|makes you)\\s+(?:an?\\s+)?(?:very\\s+|really\\s+|overall\\s+)?${FIT_ADJECTIVE}\\s+(?:fit|match|candidate)\\b`,
    `\\b(?:an?|the)\\s+(?:very\\s+)?${FIT_ADJECTIVE}\\s+(?:fit|match)\\s+for\\b`,
    `\\b${FIT_ADJECTIVE}\\s+candidate\\b`,
    `\\b(?:not|isn't|is not|aren't|are not)\\s+(?:an?\\s+)?(?:good\\s+|strong\\s+|great\\s+)?(?:fit|match)\\b`,
    `\\b(?:well|highly|ideally|perfectly|uniquely|very)[\\s-]+(?:suited|qualified|positioned)\\b`,
    `\\b(?:you are|you're)\\s+(?:not\\s+|over-?|under-?|un)?qualified\\b`,
    `\\b(?:you\\s+)?should\\s+(?:definitely\\s+|probably\\s+|not\\s+)?apply\\b`,
    `\\b(?:don't|do not)\\s+apply\\b`,
    `\\b(?:highly\\s+)?recommend(?:ed)?\\s+(?:that you\\s+)?(?:apply|applying)\\b`,
    `\\bworth applying\\b`,
  ].join("|"),
  "i",
);

/** True when text gives a verdict on the person's suitability instead of describing the comparison. */
export function containsVerdict(text: string): boolean {
  return VERDICT_PATTERN.test(text);
}

/** Splits text into sentences, keeping the closing punctuation. */
function sentences(text: string): string[] {
  return text.match(/[^.!?]+(?:[.!?]+|$)/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
}

/**
 * Removes sentences that contain a suitability verdict, keeping the rest of the text
 * (e.g. the strengths and gaps in a summary). Returns "" if nothing useful is left.
 */
export function removeVerdicts(text: string): string {
  if (!containsVerdict(text)) return text;
  return sentences(text)
    .filter((s) => !containsVerdict(s))
    .join(" ")
    .trim();
}

/**
 * Generated commentary: verdict sentences removed, shortened, and replaced by
 * the fallback if it contains prediction language or nothing useful is left.
 */
function safeCommentary(text: string | null | undefined, max: number, fallback: string): string {
  const t = truncate(softenGapWording(removeVerdicts((text ?? "").replace(/\s+/g, " ").trim())), max);
  if (!t || containsPrediction(t) || containsVerdict(t)) return fallback;
  return t;
}

/**
 * "You lack X" / "you don't have X" → "your profile doesn't show X".
 * The app only knows what the profile shows, not what the person can do.
 */
export function softenGapWording(text: string): string {
  return text
    .replace(/\byou (?:currently )?(?:lack|are lacking)\b/gi, (m) => (m[0] === "Y" ? "Your profile doesn't show" : "your profile doesn't show"))
    .replace(/\byou (?:do not|don't) (?:have|possess)\b/gi, (m) => (m[0] === "Y" ? "Your profile doesn't show" : "your profile doesn't show"));
}

/** Sentences that say the experience requirement is met. */
export const EXPERIENCE_MET_CLAIM =
  /\b(?:meet|meets|exceed|exceeds|exceeding|fall|falls|fit|fits|within|satisf\w*|possess)\b[^.!?]*\b(?:years?|experience requirement|level of experience|experience level)\b|\byears?\b[^.!?]*\b(?:meet|meets|exceed|exceeds|exceeding|within)\b/i;
/** Sentences that say the experience requirement is not met. */
export const EXPERIENCE_SHORT_CLAIM = /\b(?:fewer|less|short of|falls? short|below|not enough|lack\w*)\b[^.!?]*\byears?\b|\byears?\b[^.!?]*\b(?:fewer|short|below)\b/i;

/** Removes sentences matching a pattern; returns "" if nothing is left. */
function removeSentencesMatching(text: string, pattern: RegExp): string {
  const parts = text.match(/[^.!?]+(?:[.!?]+|$)/g)?.map((x) => x.trim()).filter(Boolean) ?? [];
  return parts.filter((x) => !pattern.test(x)).join(" ").trim();
}

export type ExperienceDecision = {
  status: ExperienceStatus;
  explanation: string | null;
  corrected: boolean;
  basis?: "role_not_demonstrated";
};

const fmtYears = (n: number) => `${n} ${n === 1 ? "year" : "years"}`;
const withArticle = (role: string) => `${/^[aeiou]/i.test(role.trim()) ? "an" : "a"} ${role.trim()}`;

/**
 * Wording when the job asks for years in a specific role that the profile doesn't clearly show.
 * Separates total experience from relevant experience, and doesn't treat the current role as
 * irrelevant: whether it counts depends on responsibilities the profile may not describe.
 */
export function roleNotDemonstratedExplanation(asked: string, role: string, years: number, currentRole: string): string {
  return (
    `Your profile shows ${fmtYears(years)} of total professional experience, but it doesn't clearly show ${asked} of relevant experience (${role.trim()}). ` +
    `Your experience as ${withArticle(currentRole)} may be relevant, depending on your responsibilities — if it included this kind of work, describe it in your experience highlights and analyse again.`
  );
}

/**
 * Experience status decided by app code (P1 of the matching audit):
 *  - total years: compared with the profile's total years;
 *  - years in a specific role: only met when the profile shows that role (a quote from the
 *    profile, or the current role, that relates to the role asked). Total years alone never count.
 * `explanation` is null when the AI's own explanation can be kept.
 */
export function decideExperience(ai: AiAnalysis, profile: Omit<Profile, "updatedAt">, profileTokens = profileEvidenceTokens(profile)): ExperienceDecision {
  const aiStatus = ai.experience_alignment.status;
  const { required_years_min: min, required_years_max: max, required_years_scope: scope, required_role: role } = ai.job;
  const years = profile.yearsExperience;
  if (min === null && max === null) return { status: aiStatus, explanation: null, corrected: false };
  const asked = min !== null && max !== null && max !== min ? `${min}–${max} years` : min !== null ? `${min}+ years` : `up to ${fmtYears(max!)}`;
  const decide = (status: ExperienceStatus, explanation: string): ExperienceDecision =>
    status === aiStatus ? { status, explanation: null, corrected: false } : { status, explanation, corrected: true };

  if (scope === "role_specific" && role && role.trim()) {
    const quote = ai.experience_alignment.role_evidence;
    const roleShown =
      (isGrounded(quote, profile, profileTokens) && isRelevant(quote, role)) || isRelevant(profile.currentRole, role);
    if (!roleShown) {
      // Always the app's own wording here (also when the AI agreed), so total and relevant experience aren't confused.
      return {
        status: "below",
        explanation: roleNotDemonstratedExplanation(asked, role, years, profile.currentRole),
        corrected: aiStatus !== "below",
        basis: "role_not_demonstrated",
      };
    }
    if (min !== null && years < min) {
      return decide("below", `The job asks for ${asked} of ${role.trim()} experience; your profile shows ${fmtYears(years)} of experience in total.`);
    }
    // Role shown and no minimum (e.g. "0–2 years"): "below" is impossible.
    if ((min ?? 0) === 0 && aiStatus === "below") {
      const status = max !== null && years > max ? "exceeds" : "meets";
      return decide(status, `The job asks for ${asked} of ${role.trim()} experience; your profile shows ${role.trim()} experience and ${fmtYears(years)} in total.`);
    }
    // Role shown and enough years in total: the AI's reading of the role years is kept.
    if (aiStatus === "not_specified") return decide("meets", `The job asks for ${asked} of ${role.trim()} experience; your profile shows ${role.trim()} experience and ${fmtYears(years)} in total.`);
    return { status: aiStatus, explanation: null, corrected: false };
  }

  // Total (or unspecified scope with a number): a plain comparison.
  if (min !== null && years < min) return decide("below", `The job asks for ${asked} of experience; your profile shows ${fmtYears(years)}.`);
  if (max !== null && years > max) return decide("exceeds", `The job asks for ${asked} of experience; your profile shows ${fmtYears(years)}.`);
  if (aiStatus === "meets" || aiStatus === "exceeds") return { status: aiStatus, explanation: null, corrected: false };
  return decide("meets", `The job asks for ${asked} of experience; your profile shows ${fmtYears(years)}.`);
}

/* ---------- Product Owner / Product Management requirements ---------- */

/** Requirements about product ownership or product management (the role or function itself). */
const PRODUCT_ROLE_REQUIREMENT = /\bproduct\s*(?:owner(?:ship)?s?|manag(?:er|ers|ement))\b|\b(?:po|pm)\s+experience\b/i;

/**
 * Evidence that shows product ownership/management work itself: a product owner/manager role,
 * owning or prioritising a roadmap or backlog, or product strategy / vision / discovery.
 * Supporting someone else's backlog ("supported backlog refinement") is not ownership.
 */
const PRODUCT_ROLE_EVIDENCE = new RegExp(
  [
    String.raw`\bproduct\s*(?:owner(?:ship)?|manag(?:er|ement)|lead|strategy|vision|discovery)\b`,
    String.raw`\bproduct\s+roadmaps?\b`,
    String.raw`\b(?:own(?:ed|s|ing|ership(?:\s+of)?)?|prioriti[sz](?:e|ed|es|ing|ation(?:\s+of)?)|defin(?:e|ed|ing)|set|led|drove)\b[^.;]{0,40}\b(?:roadmaps?|backlogs?)\b`,
    String.raw`\b(?:roadmap|backlog)\s+(?:owner(?:ship)?|prioriti[sz]ation)\b`,
  ].join("|"),
  "i",
);

export function isProductRoleRequirement(requirement: string): boolean {
  return PRODUCT_ROLE_REQUIREMENT.test(requirement);
}

export function showsProductRoleWork(evidence: string | null): boolean {
  return !!evidence && PRODUCT_ROLE_EVIDENCE.test(evidence);
}

const SENIORITY_WORDS = new Set(["senior", "sr", "junior", "jr", "lead", "principal", "associate", "staff", "head", "chief"]);
/** Nouns that end a role name ("business analyst", "scrum master", "project manager"). */
const ROLE_NOUNS = new Set(["analyst", "analysts", "analysis", "owner", "owners", "manager", "managers", "management", "master", "consultant", "coordinator", "specialist"]);
const NOT_A_ROLE_MODIFIER = /^(?:\d+(?:\.\d+)?|a|an|as|the|of|in|for|with|and|or|year|years|yrs|my|our|his|her|their)$/;

/**
 * The role named in the evidence (e.g. "Senior Business Analyst" or "6 years as a business analyst"
 * → "business analyst"), when the job's own quote explicitly accepts that role as an alternative
 * ("…or an Agile Business Analyst", "…or a closely related role such as business analysis").
 * Only two-word role names count ("business analyst", not just "analyst"). Returns null otherwise.
 */
export function acceptedAlternativeRole(evidence: string | null, jdQuote: string): string | null {
  if (!evidence) return null;
  const ev = words(evidence);
  const jd = words(jdQuote);
  for (let i = 1; i < ev.length; i++) {
    const modifier = ev[i - 1];
    if (!ROLE_NOUNS.has(ev[i]) || SENIORITY_WORDS.has(modifier) || NOT_A_ROLE_MODIFIER.test(modifier)) continue;
    const role = [modifier, ev[i]];
    if (containsPhrase(jd, role)) return role.join(" ");
  }
  return null;
}

/* ---------- Location placeholders ---------- */

/**
 * True for template text left in a job description, e.g. "[City, State / Hybrid / Remote]",
 * "{Location}", "<city>", "Location: TBD". "[Remote]" alone is treated as a real value.
 */
export function isLocationPlaceholder(text: string | null): boolean {
  if (!text || !text.trim()) return false;
  const bracketed = text.match(/[[{<]([^\]}>]*)[\]}>]/g) ?? [];
  if (bracketed.some((b) => /\/|\b(?:city|state|country|location|region|tbd|tbc|insert)\b/i.test(b))) return true;
  return /\b(?:city,\s*state|location\s*:?\s*(?:tbd|tbc)|tbd|tbc)\b/i.test(text);
}

const WORK_MODE_WORDS: Record<"onsite" | "hybrid" | "remote", RegExp> = {
  onsite: /\b(?:on-?site|in[- ]office|office-based)\b/i,
  hybrid: /\bhybrid\b/i,
  remote: /\bremote\b/i,
};

/** The job description with template placeholders removed (so they aren't read as requirements). */
function withoutPlaceholders(text: string): string {
  return text.replace(/[[{<][^\]}>]*[\]}>]/g, (b) => (isLocationPlaceholder(b) ? " " : b));
}

/** The documented alignment rule (spec §6.5). Same counts → same level, always. */
export function alignmentLevel(matched: number, total: number, experience: ExperienceStatus): AlignmentLevel {
  const ratio = total === 0 ? 0 : matched / total;
  if (ratio >= 0.75) return experience === "below" ? "partial" : "strong";
  if (ratio >= 0.4) return "partial";
  return "limited";
}

export type PostProcessResult =
  | { ok: true; analysis: Analysis }
  | { ok: false; reason: "not_job_description" };

export function postProcess(
  ai: AiAnalysis,
  ctx: { profile: Omit<Profile, "updatedAt">; jobDescription: string; model: string; promptVersion: string; now?: Date },
): PostProcessResult {
  if (!ai.is_job_description) return { ok: false, reason: "not_job_description" };

  const jdTokens = meaningfulTokens(ctx.jobDescription);
  const profileTokens = profileEvidenceTokens(ctx.profile);
  const seen = new Set<string>();
  let groundingDowngrades = 0;
  const checks = { matchedToUnproven: 0, unprovenToMissing: 0, missingToUnproven: 0, experienceCorrected: 0 };
  const requirements: Requirement[] = [];

  for (const r of ai.requirements) {
    const name = truncate(r.requirement, LIMITS.requirement);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    // Traceability (AC-A3): the quoted evidence must share words with the real JD.
    if (!overlaps(meaningfulTokens(`${r.jd_evidence} ${r.requirement}`), jdTokens)) continue;
    seen.add(key);

    let status = r.status;
    let profileEvidence = r.profile_evidence ? truncate(r.profile_evidence, LIMITS.profileEvidence) : null;
    let note = r.note;
    const grounded = isGrounded(profileEvidence, ctx.profile, profileTokens);
    const requirementText = `${r.requirement} ${r.jd_evidence}`;

    if (status === "matched" && !grounded) {
      // Anti-hallucination rule (AC-A2): the evidence isn't in the profile.
      status = "unproven";
      groundingDowngrades += 1;
      checks.matchedToUnproven += 1;
      note = "Not clearly shown in your profile. If you have this experience, add it to your profile and analyse again.";
      profileEvidence = null;
    } else if (status === "matched" && !isRelevant(profileEvidence, requirementText)) {
      // The evidence is in the profile but isn't about this requirement (e.g. a general background line).
      status = "unproven";
      groundingDowngrades += 1;
      checks.matchedToUnproven += 1;
      note = `Your profile shows related experience, but doesn't clearly show ${lowerFirst(truncate(r.requirement, LIMITS.requirement))}.`;
    } else if (
      status === "matched" &&
      r.category !== "certification" &&
      r.category !== "education" &&
      isProductRoleRequirement(r.requirement) &&
      !showsProductRoleWork(profileEvidence)
    ) {
      // A job title alone (e.g. "Senior Business Analyst") doesn't show product ownership work.
      const alternative = acceptedAlternativeRole(profileEvidence, r.jd_evidence);
      if (alternative) {
        // Kept as matched because the job explicitly accepts this role, with a note saying so.
        note = `Matched through your ${alternative} experience, which the job description accepts as an alternative. Your profile doesn't show product ownership responsibilities such as owning a roadmap or backlog.`;
      } else {
        status = "unproven";
        groundingDowngrades += 1;
        checks.matchedToUnproven += 1;
        note = `Your profile shows “${profileEvidence}”, but doesn't show product ownership or product management work such as owning a roadmap or backlog.`;
      }
    } else if (status === "unproven" && !grounded) {
      // "Unproven" means related experience IS shown — without evidence from the profile it is missing.
      status = "missing";
      checks.unprovenToMissing += 1;
      profileEvidence = null;
      note = null;
    }
    if (status === "missing") {
      profileEvidence = null;
      // A listed skill doesn't prove a certification or degree ("Scrum" ≠ "Certified Scrum Product Owner").
      const credential = r.category === "education" || r.category === "certification";
      const skill = credential ? null : listedSkillIn(requirementText, ctx.profile.skills);
      if (skill) {
        // A skill on the profile is never "missing"; the app doesn't upgrade it to "matched" on its own.
        status = "unproven";
        checks.missingToUnproven += 1;
        profileEvidence = skill;
        note = `Your profile lists “${skill}”, but doesn't show the specifics asked for here. Add details to your highlights if you have them.`;
      } else if (r.category === "education" || r.category === "certification") {
        note = "Your profile doesn't include education or certifications — check this yourself.";
      }
    }

    requirements.push({
      id: `r${requirements.length + 1}`,
      requirement: name,
      category: r.category,
      importance: r.importance,
      jdEvidence: truncate(r.jd_evidence, LIMITS.jdEvidence),
      status,
      profileEvidence,
      note:
        status === "matched"
          ? note && note.startsWith("Matched through your ")
            ? note
            : null
          : safeCommentary(
              note,
              LIMITS.note,
              status === "missing"
                ? "Not mentioned in your profile. If you have this, add it to your profile and analyse again."
                : "Your profile shows related experience, but not this exactly.",
            ),
    });
    if (requirements.length >= MAX_REQUIREMENTS) break;
  }

  if (requirements.length === 0) return { ok: false, reason: "not_job_description" };

  const experience = decideExperience(ai, ctx.profile, profileTokens);
  if (experience.corrected) checks.experienceCorrected += 1;

  const must = requirements.filter((r) => r.importance === "must_have");
  const nice = requirements.filter((r) => r.importance === "nice_to_have");
  const countMatched = (list: Requirement[]) => list.filter((r) => r.status === "matched").length;
  const mustHaveMatched = countMatched(must);
  const niceToHaveMatched = countMatched(nice);
  const basis = must.length > 0 ? must : requirements;
  const level = alignmentLevel(countMatched(basis), basis.length, experience.status);

  // The summary must agree with the experience status decided above.
  let aiSummary = ai.summary;
  if (experience.status === "below") aiSummary = removeSentencesMatching(aiSummary, EXPERIENCE_MET_CLAIM);
  else if (experience.status === "meets" || experience.status === "exceeds") aiSummary = removeSentencesMatching(aiSummary, EXPERIENCE_SHORT_CLAIM);
  // Relevant experience not shown, but enough years in total: don't say there are too few years.
  if (experience.basis === "role_not_demonstrated" && (ai.job.required_years_min ?? 0) <= ctx.profile.yearsExperience) {
    aiSummary = removeSentencesMatching(aiSummary, EXPERIENCE_SHORT_CLAIM);
  }

  const fallbackSummary =
    must.length > 0
      ? `Your profile shows ${mustHaveMatched} of ${must.length} must-have requirements for this job. See the matching and missing skills below for the details.`
      : `Your profile shows ${countMatched(requirements)} of ${requirements.length} listed requirements for this job. See the details below.`;

  const nullIfBlank = (s: string | null) => (s && s.trim() ? truncate(s, LIMITS.short) : null);

  // Template text such as "[City, State / Hybrid / Remote]" is missing information, not a requirement.
  const locationPlaceholder = isLocationPlaceholder(ai.job.location);
  const textWithoutPlaceholders = withoutPlaceholders(ctx.jobDescription);
  const workMode =
    ai.job.work_mode === "unspecified" || (locationPlaceholder && !WORK_MODE_WORDS[ai.job.work_mode].test(textWithoutPlaceholders))
      ? null
      : ai.job.work_mode;

  return {
    ok: true,
    analysis: {
      job: {
        title: nullIfBlank(ai.job.title),
        company: nullIfBlank(ai.job.company),
        location: locationPlaceholder ? null : nullIfBlank(ai.job.location),
        workMode,
        seniority: nullIfBlank(ai.job.seniority),
        requiredYearsMin: ai.job.required_years_min,
        requiredYearsMax: ai.job.required_years_max,
      },
      requirements,
      experienceAlignment: {
        status: experience.status,
        explanation:
          experience.explanation ?? safeCommentary(ai.experience_alignment.explanation, LIMITS.explanation, "Compare the experience asked for with your profile."),
        ...(experience.basis ? { basis: experience.basis } : {}),
      },
      locationAlignment: locationPlaceholder
        ? {
            status: "unclear",
            explanation: workMode
              ? `The job description doesn't state a location (it contains a placeholder, “${truncate(ai.job.location ?? "", LIMITS.short)}”). Check the location with the employer.`
              : `The job description doesn't state a location or work mode (it contains a placeholder, “${truncate(ai.job.location ?? "", LIMITS.short)}”). Check these with the employer.`,
          }
        : {
            status: ai.location_alignment.status,
            explanation: safeCommentary(ai.location_alignment.explanation, LIMITS.explanation, "Check the job's location and work mode against your preferences."),
          },
      toClarify: ai.to_clarify
        .filter((c) => c.requirement.trim() && c.suggested_question.trim())
        .slice(0, MAX_TO_CLARIFY)
        .map((c) => ({
          requirement: truncate(c.requirement, LIMITS.requirement),
          reason: safeCommentary(c.reason, LIMITS.clarify, "Not explained in the job description."),
          suggestedQuestion: safeCommentary(c.suggested_question, LIMITS.clarify, "Could you tell me more about this requirement?"),
        })),
      summary: safeCommentary(aiSummary, LIMITS.summary, fallbackSummary),
      alignmentLevel: level,
      mustHaveMatched,
      mustHaveTotal: must.length,
      niceToHaveMatched,
      niceToHaveTotal: nice.length,
      groundingDowngrades,
      checks,
      model: ctx.model,
      promptVersion: ctx.promptVersion,
      analysedAt: (ctx.now ?? new Date()).toISOString(),
    },
  };
}
