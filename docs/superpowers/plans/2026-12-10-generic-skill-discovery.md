# Generic Skill Discovery + Visible Picks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Router labels come from `ctx.skill.list()` (all OpenCode sources), hard-coded overrides are deleted, an opt-in user `overrides.json` replaces them, and a TUI part shows each activated skill (toast + persistent status).

**Architecture:** Server part builds criteria from the OpenCode skill registry at setup and rebuilds on `skill.updated`; a user-written `overrides.json` beside `index.ts` replaces/excludes labels. A new `tui.tsx` part listens to `session.skill.activated` for toast + status slot. Fail-open everywhere, as today.

**Tech Stack:** TypeScript (Node type-stripping tests), `@opencode/plugin` V2 promise API, `@opencode/plugin/tui`.

**Spec:** `docs/superpowers/specs/2026-12-10-generic-skill-discovery-design.md`

## Global Constraints

- No filesystem skill scanning. No npm-cache paths. No hard-coded skill IDs or texts in plugin code.
- `ctx` may lack `skill`/`event` (test stubs, older hosts): never throw; criteria fall back to `{none}` only.
- Existing env tests (`tests/env.test.mjs`, 28 cases) must pass unchanged.
- Never log `.env` values or `overrides.json` contents.
- Working tree already has unrelated uncommitted log-path changes in `README.md` and `skill-router/index.ts` — do not revert or claim them.

## Review Focus

- Host returns a skill with no `description` → label falls back to `name`, then `id`; never an empty criterion.
- Skill registry empty or `list()` throws at setup → routing is a no-op (`none` only), session continues.
- `overrides.json` malformed, a directory, or contains unknown IDs → ignored, routing uses registry text.
- `skill.updated` arrives with a new skill → next prompt can route to it without restart.
- TUI event payload field names differ from docs → status/toast degrade to silent no-op, server routing unaffected.

---

### Task 1: Server discovery via `ctx.skill.list()` + user overrides

**Files:**
- Modify: `skill-router/index.ts` (delete lines 30-53 constants, `parseDescription`, `scanSkills`, cache scan in `buildCriteria`; rewrite `buildCriteria`; add overrides loader)
- Create: `skill-router/overrides.example.json`
- Test: `tests/criteria.test.mjs` (new, same child-process + stub pattern as `tests/env.test.mjs`)

**Interfaces:**
- Produces: `buildCriteria(skillList, overrides): Criteria` where `skillList` is `SkillInfo[] | null`, `overrides` is `{descriptions: Record<string,string>, exclude: Set<string>}`; criteria always ends with `none` label `"No skill fits. Simple question, trivial task, or general chat."`.
- Produces: `loadOverrides(dir): Promise<{descriptions, exclude}>` reading `overrides.json` beside `index.ts`; any error → empty overrides.
- Consumes: `ctx.skill.list({location:{directory: ctx.location?.directory}})` → `{data: SkillInfo[]}`; `ctx.event.subscribe({types:["skill.updated"]})` if present.

- [ ] **Step 1: Failing tests.** Runner mocks `ctx.skill.list` returning: built-in, `.agents`-style, plugin-style skills; one `autoinvoke:false`; one with no description; one with id `none`. Stub `fetch` decision API to capture request body. Assert captured `criteria`: contains all non-opted-out IDs, excludes `autoinvoke:false`, description fallback name→id, ends with synthetic `none`, no `OVERRIDES` text anywhere. Second runner: writes `overrides.json` (replace one text, exclude one, unknown ID) → assert replaced/excluded. Third: malformed JSON → assert registry text used. Fourth: ctx without `skill`/`event` → setup succeeds, no decision call.
- [ ] **Step 2: Run, verify RED.** `node --test tests/criteria.test.mjs` → FAIL (current scan-based code ignores mock).
- [ ] **Step 3: Implement.** Rewrite discovery per spec §1–2: list at setup, rebuild on `skill.updated` (keep last good on failure), truncate descriptions to 300, override texts capped at 1000, exclude set applied after overrides, `none` skill skipped then synthetic added. Guard all `ctx.skill`/`ctx.event` access with typeof checks.
- [ ] **Step 4: Run GREEN + regression.** `node --test tests/criteria.test.mjs tests/env.test.mjs` → all PASS. `npm run typecheck` clean.
- [ ] **Step 5: Commit.** `git add skill-router/index.ts skill-router/overrides.example.json tests/criteria.test.mjs` — wait for user? No: commit only if tree state allows; stage only these files, never the pre-existing README/log changes. Message: `feat: generic skill discovery via ctx.skill.list, opt-in overrides`

### Task 2: TUI toast + persistent status

**Files:**
- Create: `skill-router/tui.tsx`
- Test: `tests/tui.test.mjs` (child-process stub of `@opencode/plugin/tui`)

**Interfaces:**
- Consumes: TUI `context.data.on("session.skill.activated", handler)`; event `data: {sessionID, id, name, text}` (verified in `@opencode/schema/dist/session-event.d.ts`). `context.ui.toast.show({title?, message, variant?, duration?})`. `context.ui.slot({append:"prompt.footer.status", render})`. `context.storage.memory("last-skill", {})` keyed by sessionID.
- Produces: toast text `skill-router: <id>`; status slot text `skill: <id>` for current session, empty when none.

- [ ] **Step 1: Failing test.** Stub TUI context capturing `data.on`, `toast.show`, `slot`. Fire fake activated event `{sessionID:"s1", id:"systematic-debugging", name:"...", text:"..."}`. Assert toast message contains the id and slot render for `s1` contains it; other session renders empty.
- [ ] **Step 2: Run, verify RED.**
- [ ] **Step 3: Implement `tui.tsx`.** Plain `.tsx` using JSX `<text>` only in slot render; register handler + slot in setup; return cleanup disposing both. No Solid state beyond storage memory. Keep ids/brands as plain strings.
- [ ] **Step 4: Run GREEN.** `node --test tests/tui.test.mjs`, `npm run typecheck` clean (tsconfig includes `skill-router/*` — confirm `tui.tsx` typechecks against `@opencode/plugin/tui`).
- [ ] **Step 5: Commit** (same rule as Task 1). Message: `feat: TUI toast and status for activated skills`

### Task 3: Docs, install sync, live verification

**Files:**
- Modify: `README.md` (discovery paragraph, configuration table add `overrides.json`, visibility section, tests list)
- Verify: `~/.config/opencode/plugins/skill-router/` (user's installed copy)

- [ ] **Step 1:** Update README per spec §4. Remove "author's setup" framing; state labels are whatever OpenCode resolves.
- [ ] **Step 2:** Copy updated `skill-router/` (`index.ts`, `tui.tsx`, `*.example`) into `~/.config/opencode/plugins/skill-router/`, preserving the user's real `.env`. Run `/reload` or restart service per current host guidance (config/plugin reload, not blind restart).
- [ ] **Step 3:** Live check: `opencode api get /api/skill` count vs debug log `ready labels=N` (minus `none`, minus excluded/opted-out). Send one routing prompt in a fresh session; confirm toast + status text, and `pick` line in debug log when enabled.
- [ ] **Step 4:** Full suite once more: `npm test && npm run typecheck`. Commit README only. Message: `docs: generic discovery, overrides file, visible picks`

---

### Self-review (done by plan author)

- Spec coverage: discovery (§1) → Task 1; overrides (§2) → Task 1; visibility (§3) → Task 2; docs/install (§4) → Task 3. Location-scope builder check is in Task 1 Step 3 + Task 3 Step 3 live count comparison.
- No step carries a full code body; signatures and payloads are pinned where later tasks depend on them.
