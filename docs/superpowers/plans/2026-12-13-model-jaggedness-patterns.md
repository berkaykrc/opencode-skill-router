# Model Jaggedness Patterns Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Apply backend-neutral jaggedness mitigations from https://docs.typesafe.ai/model-jaggedness to the skill router for both Jev and Gemini Decision.

**Architecture:** Two decision calls per prompt with reversed criteria order on the second call. Combine answers in code: average probabilities, use minimum confidence, keep both top picks on disagreement. Send compacted input (head + tail). Use literal, adversarial-aware instructions aligned with the `none` label.

**Tech Stack:** TypeScript OpenCode V2 plugin, `node --test` child-process harness in `tests/criteria.test.mjs`.

**Spec:** User-approved full scope (2026-12-13): literal instructions, adversarial guard, smaller state, reversed-order consistency check. Execution: native, inline, per user instruction to apply patterns in the codebase.

## Global Constraints

- Fail-open stays: errors, `none`, and low confidence load no skill.
- All score arithmetic stays in code (thresholds, margin, averaging, min-conf).
- No generation asks; answer space stays bounded skill IDs.
- No date arithmetic is added.
- Criteria length caps stay: 300 chars registry text, 1000 chars override text.

## Review Focus

- Second call fails (HTTP error/timeout): expect no load, prompt continues.
- Order disagreement skill-vs-skill: expect both IDs as picks for main model/user to choose.
- Order disagreement skill-vs-none: expect only the skill ID as a candidate, still gated by min confidence.
- Long pasted input: expect head+tail compaction, tail marker preserved, length near 2000.
- Same top, second confidence low: expect no load (min confidence < 0.35).

---

### Task 1: Failing tests for jaggedness patterns

**Files:**
- Modify: `tests/criteria.test.mjs`

**Interfaces:**
- Consumes: existing `runCase(scenario, {overrides, envLines})` harness and stubbed `fetch`.
- Produces: scenario fields `decisionSequence` (per call: `{probabilities, confidence}` or `{httpStatus}`), `promptText`; output field `fetchBodies`.

- [ ] Step 1: Extend runner stub: per-call sequence, HTTP-error entry, custom prompt text, first-fetch criteria capture, expose `fetchBodies`.
- [ ] Step 2: Update `NONE_TEXT`, fetch-count expectations (2 calls per prompt).
- [ ] Step 3: Add tests: literal/adversarial instructions; reversed second criteria; disagreement keeps both picks; skill-vs-none disagreement; second-call HTTP failure loads nothing; min-confidence gate; input compaction preserves tail.

### Task 2: Run RED

Run: `node --test tests/criteria.test.mjs`
Expected: new/changed tests fail because production still makes one call with old instructions, old `none` text, and 8000-char input slice.

### Task 3: Implement in `skill-router/index.ts`

**Interfaces:**
- Produces: `ROUTER_INSTRUCTIONS`, `INPUT_MAX_CHARS = 2000`, head/tail compaction, `reverseCriteria`, two-call combine logic (average probabilities, min confidence, disagreement picks).

- [ ] Step 1: Replace generic instructions with literal + adversarial wording; expand `NONE_LABEL` to match.
- [ ] Step 2: Add input compaction helper; use it for decision `input`.
- [ ] Step 3: Extract one decision call into a helper; call it twice (normal, reversed criteria); on any failure log and return (fail-open).
- [ ] Step 4: Combine: averaged probabilities for ranking/margin, `conf = min(conf1, conf2)`; if top picks differ, picks are both non-`none` tops.

### Task 4: Verify GREEN and docs

- [ ] Step 1: Run `node --test tests/criteria.test.mjs`; expect all pass.
- [ ] Step 2: Run `npm test`; expect all suites pass.
- [ ] Step 3: Run `npm run typecheck`; expect clean.
- [ ] Step 4: Update `README.md` Why steps and Design notes: two calls, reversed order, cost/latency note, input compaction.
