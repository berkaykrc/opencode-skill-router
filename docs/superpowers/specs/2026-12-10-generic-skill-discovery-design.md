# Generic skill discovery + visible picks — design

Date: 2026-12-10. Status: awaiting approval.

## Intent and why

The router finds skills by scanning two hard-coded filesystem roots
(`~/.agents/skills`, npm-cache superpowers) and ships hard-coded
description overrides for the author's own installed skills.
Users without those exact skills get dead code; users with other
skill sources (built-ins, project `.opencode/skills`, `.claude/skills`,
config `skills` arrays, HTTP catalogs, plugin-registered skills)
get missing labels. Verified locally: `opencode api get /api/skill`
returns 38 skills resolved by OpenCode, while the file scan sees
fewer and scans two cache versions of the same 15.

Also: when the router loads a skill, the user cannot see which
skill changed the model's behavior. The pick is only in a
model-facing instruction entry and an opt-in debug log.

## Goals

1. Router labels come from OpenCode itself: `ctx.skill.list()`.
   Every source OpenCode resolves is included, with OpenCode's
   precedence. No filesystem scanning, no cache paths, no built-in
   skill copies.
2. No hard-coded per-skill text in the plugin. Sharpening survives
   only as an opt-in file the user writes themselves.
3. The user sees each router pick: a toast at pick time and a
   persistent status showing the last picked skill.

## Non-goals

- Changing the Gemini decision call, margins, or fail-open rules.
- Detecting duplicate/overlapping skill descriptions automatically.
- Showing picks in non-TUI clients (web/desktop grading is out of scope).

## Approaches considered

- **A. `ctx.skill.list()` (chosen).** Canonical OpenCode registry;
  includes built-ins, all config/directory/catalog/plugin sources.
  Cost: list is location-scoped and returns full content bodies, so
  criteria must be rebuilt on change events, not per prompt.
- **B. Scan all documented skill directories.** Reimplements
  OpenCode discovery (precedence, nested grouping, flat `.md`,
  catalogs, plugin transforms). Rejected: it already failed once
  (missed superpowers entirely) and catalog/plugin skills can never
  be found this way.
- **C. Parse `opencode.json` + plugin packages.** Same reimplementation
  problem as B, plus npm layout assumptions. Rejected.

## Design

### 1. Discovery (`skill-router/index.ts`)

- At setup, call `ctx.skill.list()`. It returns
  `{location, data: [{id, name, description?, autoinvoke?, path, content}]}`.
- Build criteria: `id -> description` truncated to 300 chars;
  fall back to `name`, then `id`. Skip skills with
  `autoinvoke === false` (they opted out of model invocation).
  Skip a real skill with id `none`; the synthetic `none` label
  ("No skill fits...") is always added last.
- Rebuild criteria when a `skill.updated` event arrives
  (`ctx.event.subscribe({types: ["skill.updated"]})`). Keep the
  last good criteria if a rebuild fails.
- Fail open everywhere: if `ctx.skill.list` is missing or throws
  (old host, test stub), criteria = `{none}` only and routing is a
  no-op. Existing tests mock a ctx without `skill`/`event`; they
  must keep passing unchanged.
- Delete: `OVERRIDES`, `ALIAS_OUT`, `BUILTINS`, `scanSkills`,
  `parseDescription`, the cache scan, and the `opencode` fallback.

Builder check during implementation: confirm `list()` location
semantics for a global plugin serving a project session. If the
list is scoped to the plugin's location, pass the session/location
input the API accepts; verify with a project-local skill test
against the real server.

### 2. User overrides file (opt-in)

- Optional `overrides.json` beside `index.ts` (same folder as `.env`):
  ```json
  {
    "descriptions": { "my-skill": "Sharper text Gemini should read" },
    "exclude": ["some-skill"]
  }
  ```
- `descriptions[id]` replaces that label's text (user text, not
  truncated below 1000 chars). `exclude` removes labels — the
  user-owned replacement for the old hard-coded merge.
- Unknown IDs are ignored. Invalid/missing file is ignored
  (fail open; one generic debug line, never file contents).
- Read once at setup, beside the `.env` load. Editing it needs a
  plugin reload (same as `.env` today).
- Ship `overrides.example.json` with the two historical pairs as a
  commented example only — as data a user may copy, not as defaults.

### 3. Visibility (`skill-router/tui.tsx`, new TUI part)

- On `session.skill.activated`: show toast
  `skill-router: <skill id>` (title/message via `context.ui.toast.show`).
- Persistent status: slot append on `prompt.footer.status` renders
  `skill: <id>` for the current session, from a memory store keyed
  by sessionID, updated by the same event.
- Builder check: confirm the `session.skill.activated` payload
  field names in `@opencode/schema` before coding the handler.
  The event fires for manual `@skill` loads too; status text says
  "skill:", not "router:", for that reason. (Call: showing all
  activations matches the user's stated need — see which skill is
  loaded — and is simpler and more truthful than router-only.)
- The server instruction entry and debug log stay as they are.

### 4. Docs

- README: remove the sharpening paragraph's hard-coded claim;
  document `ctx.skill.list()` discovery, `overrides.json`, and the
  toast/status. Update the configuration table.
- Install: `tui.tsx` sits beside `index.ts` in the copied folder;
  local-plugin file-name loading picks up both parts.

## Tests

- Existing suite (`node --test tests/env.test.mjs`) passes unchanged
  (ctx stubs without `skill`/`event` prove fail-open).
- New tests, same child-process pattern: fake `ctx.skill.list`
  returning built-in + `.agents` + plugin-style IDs, one
  `autoinvoke:false`, one without description. Assert criteria sent
  to a stubbed decision API contain all expected labels, exclude
  the opted-out skill, fall back correctly, and always end with
  `none`.
- Overrides tests: replace text, exclude label, unknown ID ignored,
  malformed JSON ignored.
- Refresh test: fake event subscription fires `skill.updated`;
  rebuilt criteria include a newly listed skill.
- Manual verification against the real server: install the updated
  copy, send a prompt that routes, see toast + status; confirm
  `/api/skill` count equals label count minus `none`, plus any
  excluded/opted-out skills.

## Size

Small change: one server file rewritten in its discovery section,
one new TUI file, one example JSON, README edits, tests.
