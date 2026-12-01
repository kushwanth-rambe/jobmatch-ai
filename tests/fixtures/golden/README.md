# Golden test set (fictional data only)

Used to measure matching accuracy against real Gemini output. Every profile, company and job description here is **fictional**.

- `profiles.json`: six fictional profiles (career switcher, experienced PM, data analyst, "target role only", minimal, very senior).
- `jds/`: extra fictional job descriptions. The cases also reuse `../sample-jds/`.
- `cases.json`: 16 profile × job cases with the expected results, written by hand before running the model:
  - `experience`: allowed experience statuses.
  - `level`: allowed alignment levels.
  - `location`: allowed location statuses.
  - `requirements`: for requirements whose name or quoted JD text matches `pattern` (case-insensitive), the allowed `status` or forbidden `notStatus`.
  - `noYearsRequirements`: years thresholds should be judged in experience alignment, not listed as separate requirements.
  - `httpStatus`: expected HTTP status (e.g. 422 for non-job text).

Checks applied to every result: matched items are backed by relevant profile evidence, no "missing" item names a skill the profile lists, no hiring-prediction or verdict wording, and the summary doesn't claim the experience requirement is met when experience is "below".

Run against a running app (small real API cost, about $0.002 per analysis):

```bash
GOLDEN_RUNS=3 GOLDEN_OUT=golden-results.json npm run check:golden
```

```bash
node scripts/golden-evaluate.mts golden-results.json [other-results.json]
```
