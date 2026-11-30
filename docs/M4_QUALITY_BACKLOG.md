# M4 quality backlog — found in the live Gemini validation (30 Nov 2026)

Found while validating the real Gemini integration (`gemini-3.1-flash-lite`, prompt `m2-v2`, minimal thinking) with the five fictional sample job descriptions in `tests/fixtures/sample-jds/`. None of these block the journey; all are planned for **M4 — Quality, Cost & Demo Ready** (spec §15).

Already fixed before M4: suitability verdicts such as "You are a strong fit" are now removed by app code (`containsVerdict` / `removeVerdicts` in `lib/analysis/postprocess.ts`).

| # | Issue | Seen in | Why it matters | Possible M4 approach (to be agreed) |
|---|---|---|---|---|
| 1 | **Years requirement marked "unproven" instead of "missing".** "7+ years" was marked unproven although the profile shows 6 years. | 05 Technical PM | A requirement the profile clearly does not meet should read as missing. Experience alignment already says "below", so the level is not affected. | Prompt rule, or app code that compares required years with the profile's years. |
| 2 | **Weak evidence for a match.** "Agile team experience" cited "6 years as a business analyst in fintech and e-commerce" instead of the profile's "Agile / Scrum" skill. | 04 Product Owner | Passed the grounding check because all words exist in the profile, but the evidence does not show the requirement. | Require evidence to overlap with the requirement's own words, or ask the prompt to quote the closest skill. |
| 3 | **Requirement extraction varies between runs.** The same job gave 9 requirements (3 nice-to-haves) in one run and 6 (no nice-to-haves) in another; Senior BA gave Strong 7/8 in one run and Partial 4/6 in the next. | 02 Senior BA, 03 AI PM | Counts and the level can change between runs for the same job. The browser cache keeps a result stable for the same profile + job, but a new analysis may differ. | Golden test set (15–20 JDs) with expected requirement lists; prompt tuning; check whether low thinking or a fixed requirement list reduces variance. |
| 4 | **No education field in the profile.** Degree requirements always show as missing. | 02 Senior BA | Users with a degree see a false gap. | Either an optional education field (spec change) or classify education requirements as "to clarify / not in profile" rather than missing. |
| 5 | **Location does not affect the alignment level.** Product Owner was Strong although the job is in Chennai and the profile prefers Bengaluru/Pune. | 04 Product Owner | Matches the documented rule (level uses requirements and experience only), and the summary mentions the location, but a user may expect location to count. | Decide whether to keep the rule and make the location result more visible, or add location to the rule (spec change). |

Also worth adding in M4: count how often the verdict and prediction filters remove text (a number in the server log, no AI text logged), so prompt tuning can show whether the model still produces such wording.
