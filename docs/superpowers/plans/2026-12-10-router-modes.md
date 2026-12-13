# Router Modes (auto / controlled) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Add `SKILL_ROUTER_MODE=auto|controlled`. Auto (default) is current behaviour. Controlled asks the user via a server form before preloading: high confidence → [Run X, Skip]; lower → [A, B?, None].

**Architecture:** In the prompt hook, after the decision call, branch on mode. Controlled builds form options from the ranked picks, creates a session form, polls for the answer (500 ms, 120 s timeout), then loads the chosen skill exactly as auto mode does. All form failures fail open.

**Spec:** user-approved design in conversation 2026-12-10 (no separate spec doc).

## Global Constraints

- Default mode is `auto`; existing users see zero behaviour change.
- Never throw from the hook. Form API missing/creation throws → fall back to auto behaviour for that message. Timeout/ignore → load nothing, prompt proceeds.
- Never log form contents beyond chosen option value and counts; never log secrets.
- Existing tests must keep passing; `npm test` covers all test files.
- No commits (user ruling); work on current main working tree. Never touch installed `.env` contents.

## Review Focus

- Poll loop must terminate: answered, cancelled, timeout, or form gone.
- Answer value not in offered options → treat as skip (fail-open), never load arbitrary id.
- Concurrent prompts: each creates its own form keyed by formID; polling by formID only.
- Magic slash/skill-already-set/no-key early returns stay before any form.

---

### Task 1: Mode setting + controlled ask in server part

**Files:**
- Modify: `skill-router/index.ts`
- Modify: `tests/criteria.test.mjs` (mock `ctx.session.form`, new mode cases)
- Test: `node --test tests/criteria.test.mjs tests/env.test.mjs tests/tui.test.mjs`

**Interfaces:**
- Produces: `SKILL_ROUTER_MODE` read at setup (env or plugin `.env` via existing loader); values `auto` (default, any other value → auto) and `controlled`.
- Produces: `HIGH_CONFIDENCE = 0.8` constant; existing `MIN_CONFIDENCE = 0.35`, `MARGIN_TOP2 = 0.2` unchanged.
- Consumes: `ctx.session.form.create({sessionID, title, fields})` → `{id}`; `ctx.session.form.get({sessionID, formID})` → detail with answer when settled (verify exact shapes in `@opencode/client` types: `FormInfo{id,sessionID,title,fields}`, `FormDetail` adds answer; cancelled = get throws or answer absent after cancel — probe types, guard all).
- Options: high tier `[{value:"run:"+topId,label:"Run "+topId},{value:"none",label:"Skip"}]`; low tier top1, top2 if within margin, then `{value:"none",label:"None"}`.
- Log lines (count/value only): `ask <optionValues> conf=<n>`, `ask-pick <id>`, `ask-skip`, `ask-timeout`, `ask-fallback-auto`.

- [ ] **Step 1: Failing tests.** Controlled high-conf answer run → decision body prefetches only after answer, prompt.skills gets top id. Controlled low-conf answer second skill → that id loaded. Answer none/skip → no skills added, prompt proceeds. Timeout (mock never answers; use injected short timeout in test via env override if plan adds one — otherwise fake timers not available, so poll interval/timeout must be constants the test can shorten via scenario param like existing runners) → no skills, proceeds. Form API missing → auto fallback loads top pick. Auto mode → regression unchanged.
- [ ] **Step 2: RED.** Run criteria tests, confirm new cases fail for expected reason (no form call).
- [ ] **Step 3: Implement.** Branch after picks computed: auto → current code path untouched. Controlled → tier options, create form, poll `get` every 500 ms up to 120 s (constants `FORM_POLL_MS`, `FORM_TIMEOUT_MS`; tests may override via `SKILL_ROUTER_FORM_TIMEOUT_MS` env for testability — read once, invalid → default). Validate answer ∈ offered values else skip. Timeout → log + proceed no-load. Create/get throw → log `ask-fallback-auto` + current auto load.
- [ ] **Step 4: GREEN.** Full suite + typecheck.
- [ ] **Step 5: Self-review diff.** No commit.

### Task 2: Docs + install sync

**Files:**
- Modify: `README.md` (config table row `SKILL_ROUTER_MODE`, short "Modes" section: auto vs controlled tiers, timeout/fallback, restart-to-apply)
- Verify: `~/.config/opencode/plugins/skill-router/`

- [ ] **Step 1:** README edits in existing simple style; keep STE, keep counts true (test count may change after Task 1 — recount).
- [ ] **Step 2:** Copy `skill-router/index.ts` to installed dir (preserve `.env`); `opencode api post /api/location/reload`; confirm log `refresh labels=39` (auto default unchanged live).
- [ ] **Step 3:** Full suite + typecheck. Report controlled-mode form rendering as user-eyeball pending (shell cannot render TUI form); give exact steps for user to test: set `SKILL_ROUTER_MODE=controlled` in installed `.env`, restart service, send a routing prompt, expect form.
- [ ] **Step 4:** No commit.
