# Skill-router Custom Dialog Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the controlled-mode session-panel spike with a centered custom dialog that shows the full selected skill description and settles the same server form.

**Architecture:** Server `index.ts` is unchanged. TUI `showForm` sets the pending pick, shows a custom dialog (`dialog.show` + `dialog.set({size:"large", centered:true})`), and a keymap layer in the dialog render moves/replies/cancels. Settlement clears pending first, then replies or cancels, then clears the dialog. `onClose` cancels if pending still exists. Missing/throwing `dialog.show` falls back to the existing select dialog.

**Tech Stack:** TypeScript/TSX (OpenTUI Solid JSX in host), `@opencode/plugin/tui` types, Node test runner with stubbed host.

**Spec:** `docs/superpowers/specs/2026-12-11-skill-router-custom-dialog-design.md`

## Global Constraints

- Server form title `Skill router`, field key `skill`: unchanged.
- Hint line verbatim: `up/down select, enter confirm, esc cancel`.
- Dialog size `large`, centered: set after `dialog.show`.
- Fail-open: any dialog error loads no skill and never blocks the prompt beyond server timeout.
- Backup of panel spike stays at `/tmp/opencode-scratch/panel-spike-backup/` until user accepts or rejects.

## Review Focus

- Host closes dialog externally: pending pick cancels, no stale dialog state.
- Enter pressed twice in a row: exactly one form reply.
- `dialog.show` missing or throws: select-dialog fallback still settles the form.
- Duplicate `form.created` for same form ID: exactly one dialog opens.
- Long server description (240 chars): wraps under selected option only; other options stay one line each.

---

### Task 1: Custom dialog replaces panel in TUI part

**Files:**
- Modify: `skill-router/tui.tsx`
- Test: `tests/tui.test.mjs`
- Modify (docs): `README.md` Modes + Tests sections

**Interfaces:**
- Consumes: `context.ui.dialog.show(render, onClose?)`, `context.ui.dialog.set({size,centered})`, `context.ui.dialog.clear()`, `context.keymap.layer(factory)`, `context.data.session.form.reply/cancel`.
- Produces: `pendingLines(pending: PendingPick): string` (unchanged), `settlePending(value: string | undefined, closeDialog?: () => void): Promise<void>`, `showPickDialog(pending: PendingPick): boolean`, `clearPickDialog(): void`.

- [ ] **Step 1: Write the failing tests**

In `tests/tui.test.mjs` runner stub: capture `dialogShowCalls`, `dialogSetCalls`, `dialogClearCalls`; `dialog.clear()` records and invokes the last `onClose`; `dialog.show` throws when the queued result flag is `false`. Capture the dialog render and expose `renderDialog()` and `pressKey()` over the last keymap layer. Assert:

- Malformed forms: no show, no select.
- Valid form: one show, `set` called with `{size:"large", centered:true}`, render text equals title/`>` lines/selected description/hints.
- `down` then `return`: one reply `{skill:"run:opencode"}`, one clear.
- Next form + `escape`: one cancel `No selection`, one clear.
- Next form, host-side `onClose` with no key: cancel, pending cleared.
- Show-throws form: select dialog called once, dismiss cancels.
- Duplicate form event while pending: show count unchanged.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/tui.test.mjs`
Expected: FAIL — panel assertions/show stub missing, dialog never shown.

- [ ] **Step 3: Implement in `skill-router/tui.tsx`**

- Remove `PANEL_NAME`, panel slot registration, `panelLayerFormID`, panel open attempt, and panel close in cleanup/settle.
- Rename settle close param to `closeDialog`; default close is `clearPickDialog()` guarded by `typeof context.ui.dialog.clear === "function"`.
- Add `clearPickDialog()` and `showPickDialog(pending)`:
  - Return `false` if `dialog.show` is not a function.
  - Dialog render registers the keymap layer once per form (local guard): `up`/`down` move, `return` settles selected value, `escape` settles `undefined`. Priority 10.
  - Render returns `<text>{(() => current ? pendingLines(current) : FORM_TITLE)()}</text>` (store read inside JSX child).
  - `onClose`: if `currentPending()` exists, settle `undefined`.
  - After `show`, call `dialog.set({size:"large", centered:true})` in its own try/catch. Return `true`; on throw return `false`.
- In `showForm`: `setPending(...)`, then `if (showPickDialog(...)) return`, else `setPending(null)` and existing select path unchanged.
- Cleanup: `setPending(null)` + `clearPickDialog()` guarded.
- Update header comment: spike is now custom dialog; revert path unchanged.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test` and `npm run typecheck`
Expected: all pass, typecheck exit 0.

- [ ] **Step 5: Docs and install copy**

- README: Modes paragraph describes custom dialog + select fallback (no panel). Tests countupdated to actual count.
- `cp skill-router/tui.tsx ~/.config/opencode/plugins/skill-router/tui.tsx` (file copy only; never folder copy into existing destination).
- No commit (working tree has unrelated user changes; commit only on user request).

---

## Phase 2: Theme-colored lines (restyle follow-up)

**Goal:** Give the custom dialog native-like theme colors per line, keeping the full selected description. Server unchanged.

**Interfaces:**
- Consumes: `context.theme.text.base`, `context.theme.text.muted`, `context.theme.text.selection` (all optional-chained), `pendingLines(pending: PendingPick): string` (unchanged).
- Produces: `pickLineColor(line: string, index: number, count: number): string | undefined` inside `setup`, used by the dialog render only.

- [ ] **Step 1: Write the failing tests**

In `tests/tui.test.mjs`:
- Stub context gains `theme: { text: { base: "#base", muted: "#muted", selection: "#selection" } }`.
- `renderDialog()` flattens array results and joins with `"\n"`.
- Lowering regexes become attributed-text and attributed-box aware:
  - `/<text(?:\s[^>]*)?>\{([\s\S]*?)\}<\/text>/g` → `"($1)"`
  - `/<box(?:\s[^>]*)?>/g` → `"["`, `/<\/box>/g` → `"]"`, plus unwrap of the dialog IIFE child braces (`\{(() =>` → `(() =>`, `})()}` → `})()`) so the lowered array parses
- Parent source assertions: `fg=\{`, `theme.text.selection`, `theme.text.muted`, guarded `theme?.text` present.
- Existing text assertions unchanged (flattened stub output must still equal the `pendingLines` strings).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/tui.test.mjs`
Expected: FAIL — theme token source assertions fail (no `fg=` colors yet).

- [ ] **Step 3: Implement in `skill-router/tui.tsx`**

- Add `pickLineColor` inside `setup`, before `showPickDialog`: line 0 → `text.base`; last line → `text.muted`; line starts `"  "` → `text.muted`; line starts `">"` → `text.selection`; otherwise `text.base`. All accesses optional-chained (`context.theme?.text?.…`). Host theme tokens are RGBA objects (`{buffer:[r,g,b,a]}` bytes, verified by diagnostic dump on host 2.5.0), so values pass through a `toColor` helper that converts buffer/rgb/string token shapes to a hex string for `fg`.
- Dialog render return: `<box padding={1}>` with one `<text fg={pickLineColor(line, index, lines.length)}>{line}</text>` per line of `pendingLines(current).split("\n")`, computed inside the JSX child expression. The selected (`">"`-prefixed) line carries `bg={toColor(context.theme?.background?.selection)}` on its `<text>` element (a wrapper box `backgroundColor` had no effect in the host Solid binding; diagnostic dump proved the token value correct). No-pending fallback: one `<text fg={toColor(context.theme?.text?.base)}>{FORM_TITLE}</text>`.
- Keymap layer, `onClose`, `dialog.set`, fallback, cleanup: unchanged.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test` and `npm run typecheck`
Expected: all pass (57 tests), typecheck exit 0.

- [ ] **Step 5: Install copy**

- `cp skill-router/tui.tsx ~/.config/opencode/plugins/skill-router/tui.tsx` (file copy only).
- No commit (working tree has unrelated user changes; commit only on user request).

Review focus for Phase 2: old host without theme tokens still shows plain text with working keys (optional chaining); selected-line color follows the `>` marker after a move (source assertion + unchanged text assertions); long description stays one line element; no-pending title fallback unchanged.

## Phase 3: Doc-based native select (completed)

Custom-dialog styling props (`padding`, box `backgroundColor`, text `bg`) had no visible effect on host 2.5.0 spike tests, even with diagnostic-proven token values. The CLI plugin doc documents selection as promise-based `dialog.select` and custom JSX dialogs only as a bare `<box><text>` example. Per user instruction to use only what that doc has, the custom dialog path (pending store, keymap layer, theme conversion, `dialog.show`) is removed from `skill-router/tui.tsx`. `showForm` now awaits `dialog.select({title, options})` (options keep host descriptions), replies on a valid choice, cancels on undefined (Escape/clear), and keeps the duplicate-form guard, attention notify, malformed-form handling, and footer/toast/inbox behavior. Tests rewritten to the native select contract (choice replies, duplicate opens once, dismiss cancels); `npm test` 57/57 and typecheck pass; install copies updated; no commit per plan.

## Self-review

- Spec coverage: dialog show/set/keys, onClose cancel, fallback, no server change, tests — all in Task 1.
- Step scan: each step is one checkable action; code step names exact functions/values from spec.
- Type consistency: `PendingPick`, `pendingLines`, `settlePending`, `showPickDialog`, `clearPickDialog` used consistently.
- Review Focus: each line maps to a Step 1 assertion.
- Proportion: plan is short like the spec; no full code transcript.
- Phase 2 coverage: theme tokens per line, full description kept, no server change — in Phase 2 Task 1.
