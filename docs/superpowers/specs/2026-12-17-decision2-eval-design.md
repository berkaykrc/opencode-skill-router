# Gemini Decision 2 Skill Routing Eval Design

## Intent

Build a reusable, offline-testable evaluation runner for the skill router's
Gemini Decisions API backend. The runner must measure Decision 2 behavior
against Decision 1 on the existing 12-prompt set, test determinism and
`reverseCriteria()`, separate option-position bias from key-name effects, and
compare two abstention designs (`none` inside `choice` vs a parallel `noul`
scope gate). Production routing constants, skill IDs, and
`reverseCriteria()` stay unchanged.

## Why

- The API sorts `choice` option keys in UTF-8 byte order before evaluation.
  Request key order never reaches the model. `reverseCriteria()` therefore
  sends the same sorted criteria on both production calls.
- Option IDs are model-visible semantic text. Rotated neutral aliases mix
  position and text effects unless tested separately.
- Decision 2 changed `noul` range to `[0, 1]` and changed calibration. The
  existing `0.35` confidence and `0.2` margin thresholds came from a 12-prompt
  set with one `none` prompt.
- The API supports up to 1,000 isolated questions per request over shared
  input, so one prompt can carry many rotations and arms in one request.

## Goals

- Replay the 12 legacy prompts on `gemini-decision-1` and `gemini-decision-2`
  with the same labels.
- Measure Decision 2 repeat determinism and `reverseCriteria()` equality.
- Run two separate probes: (3a) pure position with fixed neutral keys and
  rotated content, (3b) key channel with fixed slot order comparing real IDs,
  alias + ID in description, and alias + description only.
- Compare Arm A (`none` option in `choice`) with Arm B (`choice` without
  `none` plus isolated `noul` scope question in the same API call).
- Sweep confidence, margin, and `noul` cutoffs on `dev` only; report held-out
  `test` metrics only for configs chosen on `dev`.
- Write raw JSONL responses and a Markdown report with every required metric
  and a human-review follow-up section.

## Non-Goals

- No edits to `skill-router/index.ts`, production thresholds, skill IDs, TUI,
  or existing tests.
- No automatic application of recommendations.
- No live API call in tests; tests use fake responses.

## Constraints

- Plain Node ESM (no new npm dependencies). Node 22+.
- Model, dataset paths, env file, output directory, phases, concurrency, and
  timeout are CLI options for reuse on future model upgrades.
- The API key is loaded in-process from env or an env file. The runner must
  never print, log, or include the key in error output.
- All skill criteria use the current 36 active skills (overrides applied;
  `verify-and-stop` excluded) plus synthetic `none`.
- `none` is always synthetic with the production `NONE_LABEL`.
- Output layout:
  - `evals/data/skills.json`
  - `evals/data/baseline.json`
  - `evals/data/expanded.json`
  - `evals/runs/<run-id>/responses.jsonl`
  - `evals/runs/<run-id>/manifest.json`
  - `evals/runs/<run-id>/summary.json`
  - `evals/runs/<run-id>/report.md`

## Approaches Considered

1. **One request per question, one model per set.** Simple, but ~4,000 HTTP
   requests and no shared-input benefit. Weak for latency measurement.
2. **One request per prompt with packed questions per arm.** Chosen. Each
   prompt input is sent once per arm/phase and carries the rotations (or key
   variants or parallel `noul`) as isolated questions. Billing shares input
   tokens and latency stays flat. Arm A and Arm B baseline stay in separate
   requests so latency/usage compare directly. Sampled cyclic rotations (4 per
   arm) keep each request near 10k input tokens, under the 50k/min Free Tier
   limit.
3. **Local mock generator only.** Rejected: it cannot answer the live model
   questions.

## Data

### `evals/data/skills.json`

Array of `{ "id": string, "description": string }` with 36 active skills.
Descriptions match the current OpenCode skill catalog after applying the
plugin's `overrides.json` (7 replaced descriptions) and excluding
`verify-and-stop`. `none` is not stored in this file.

### `evals/data/baseline.json`

12 entries `{ "id": "B01".."B12", "prompt": string, "expected": string }`.
Labels match the legacy 12-prompt run:

| id | expected |
|---|---|
| B01 | systematic-debugging |
| B02 | test-driven-development |
| B03 | fedora-linux-expert |
| B04 | caveman-commit |
| B05 | caveman-review |
| B06 | none |
| B07 | brainstorming |
| B08 | writing-plans |
| B09 | verification-before-completion |
| B10 | safe-refactor |
| B11 | surgical-patch |
| B12 | opencode |

### `evals/data/expanded.json`

80 entries `{ "id": "E001".."E080", "prompt": string, "expected": string,
"split": "dev"|"test", "category": "clear"|"near-tie"|"none" }`.

- 30 `dev`, 50 `test`.
- 28 `none` (dev 11, test 17), 20 `near-tie` (dev 7, test 13), 32 `clear`
  (dev 12, test 20).
- Labels are a valid skill ID or `none`.
- Clear prompts cover at least 28 distinct skill IDs.
- Near-tie prompts expect one primary skill while close to a neighboring
  skill (for example `investigate-first` vs `systematic-debugging`).
- None prompts are out-of-scope tasks, simple questions, trivial tasks, or
  general chat.

## Request Shapes

- **Baseline replay:** per legacy prompt, one `choice` question with real IDs
  plus `none`; one request on `gemini-decision-1`, one on candidate model.
- **Determinism:** per legacy prompt on candidate model, three separate
  requests: original criteria, identical repeat, `reverseCriteria()` criteria.
- **Key channel (3b):** per expanded prompt, one request with three `choice`
  questions in fixed sorted slot order:
  - `real`: real skill ID key -> description;
  - `alias_id`: neutral `o01..o37` key -> `"<real_id>: <description>"`;
  - `alias_desc`: same neutral key -> description only.
- **Pure position (3a):** per expanded prompt:
  - Arm A request: sampled cyclic rotations (indices `0, 1, 18, 36` of 37, i.e.
    original, +1, middle, reverse) of the 37 labels (36 skills + `none`) under
    fixed keys `o01..o37`, one `choice` question per rotation;
  - Arm B request: sampled cyclic rotations (indices `0, 1, 18, 35` of 36) of
    36 skills under fixed keys `o01..o36`, one `choice` question per rotation,
    plus one isolated `noul` scope question in the same request.
  - Sampling: a full cycle repeats the whole catalog in every question, so one
    request is ~89k input tokens. That is above the 50k/min Free Tier limit and
    can never succeed there. Four rotations keep order-sensitivity evidence at
    ~10k tokens per request.
  - Alias description text is `"<real_id>: <description>"` for both arms so
    content stays constant across rotations.
- **Arms baseline:** per expanded prompt:
  - Arm A: one `choice` question with real IDs + `none`;
  - Arm B: one `choice` question with real IDs only + one isolated `noul`
    scope question in the same request.
- **`noul` scope question:** instructions include the instruction text and a
  compact catalog of all 36 active skills (`id: description`); criteria have
  `true_description` (request matches at least one catalog skill) and
  `false_description` (no match). `noul` is P(match); out-of-scope mass is
  `1 - noul`.

Questions are isolated and share the prompt text as `input`. Rotations use
fixed alias keys so key set never changes. Rotation `r` assigns sorted label
`j` to alias slot `(j + r) mod N` (equivalently alias `k` receives sorted
label `(k + r) mod N`). This covers every label in first, middle, and last
slot across full cyclic shifts.

## Metrics and Report

The report has these sections:

1. **Manifest:** models, phases, counts, data paths, timestamp.
2. **Baseline replay:** per model top-1 exact match, post-gate accuracy
   (`invoke` top matches expected; abstain on `none` counts correct), abstain
   rate; per-prompt Decision 1 vs Decision 2 probability diffs (max `|Δp|`,
   label, choice, confidence, expected).
3. **Determinism:** bit-identical rate and max/mean `|Δp|` for repeat and
   reverse; conclusion gate on removing the redundant second call.
4. **Key-channel probe:** top-1 change rate and mean/max `|Δp|` for real vs
   alias+id, alias+id vs alias+desc, real vs alias+desc.
5. **Position probe:** top-1 flip rate across rotations (prompt any-flip and
   pairwise) with repeat noise floor alongside; mean/max `|Δp|` for baseline
   top-1 skill, runner-up, and `none` over all prompts (including non-flips),
   measured against each prompt's rotation mean; post-gate flip rate; flip
   type split `skill A ↔ skill B` vs `skill ↔ none`; confidence and margin on
   flipped vs stable prompts.
6. **Arm A vs Arm B:** `none` probability mass across rotations; flip
   breakdown; abstention precision/recall/F1 on out-of-scope prompts by split;
   latency and token usage comparison (mean/median/p95 latency, mean/median
   input tokens, per-prompt delta).
7. **Threshold audit:** dataset summary; dev-only grid sweep for Arm A
   (`minConfidence`, `margin`) and Arm B (`minConfidence`, `margin`,
   `noulCutoff`); recommendation chosen on dev by balanced accuracy =
   `0.5 * (skill prompts routed to expected skill + none prompts abstained)`;
   held-out test metrics for default config and dev-chosen config.
8. **Follow-up decision rules (human review, not auto-applied):**
   - remove redundant reverse call if reverse outputs are bit-identical;
   - outline two-stage routing if position flip rate exceeds the repeat noise
     floor and 5%;
   - include Arm B dev `noul` cutoff and test results if Arm B reduces
     `skill ↔ none` instability or improves out-of-scope recall at flat
     latency (p95 delta <= 10%);
   - state that production constants, skill IDs, and `reverseCriteria()`
     were not changed.

Gate semantics match production:

- low confidence (`confidence < minConfidence`) -> abstain;
- top label `none` -> abstain;
- otherwise invoke top; if runner-up exists, margin `< margin`, and
  runner-up is not `none`, picks are `[top, runnerUp]`.

Routed outcome key is `abstain` for abstain and sorted `invoke:<picks joined
by +>` for invoke. Arm B additionally abstains when `noul < noulCutoff`.
Post-gate accuracy on prompts with expected skill requires action `invoke`
with expected label in picks; on `none` prompts it requires `abstain`.

## Review Focus

- Missing or wrong API key must fail with a message that does not leak the
  key value.
- HTTP 429/5xx and network errors retry with backoff; a final failure is
  recorded as a JSONL line and does not crash the whole run.
- Empty/malformed responses or missing probability keys must not crash the
  analyzer.
- Test split data must never influence threshold choice; a test asserts the
  tuning helper reads only `dev` entries.
- `evals/data/skills.json` must have 36 active skills, exclude
  `verify-and-stop`, and contain the 7 override descriptions.
