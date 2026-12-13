# Skill-router custom dialog — short design

Date: 2026-12-11
Status: approved by user (chat, 2026-12-11)

## Intent and why

Controlled mode asks before preload. The old select dialog cuts
skill description text. A session-panel spike showed the full text
but takes too much side space, and the sidebar is closed by
default for many users. A centered custom dialog keeps the full
text visible to every user with no sidebar.

## Goals

- Show title, options with percent, selected option description,
  and key hints in one centered dialog.
- Keys: up/down move (wrap), Enter reply, Esc cancel.
- Settle the existing server form. No server change.
- Fall back to the old select dialog if custom dialog is missing.

## Non-goals

- No panel code, no full-screen test, no width setting.
- No change to picks, confidence, timeout, or auto mode.

## Constraints

- Host owns dialog frame, size, and focus. Plugin owns text and keys.
- `presentation` and panel width are host-owned; not used here.
- Dialog show has no success return value. Missing/throwing
  `dialog.show` is the fallback signal.

## Approaches considered

1. Full-screen panel (rejected): full text fits, but covers the
   session and is still panel-based.
2. Compact side panel (rejected): host owns width, so side space
   stays large; only text gets shorter.
3. Old select dialog (rejected): compact and default-visible,
   but description text is cut.
4. Custom dialog (chosen): centered, large (88 columns), full
   selected description, same form settlement, no sidebar needed.

## Design

- TUI `showForm` parses the form as today (title, field key,
  options with label/value/description).
- Set pending pick (formID, sessionID, options, index 0), then
  call `dialog.show(render, onClose)` and `dialog.set({size:
  "large", centered: true})` after show.
- Render returns one `<text>` with `pendingLines(pending)`:
  `Skill router`, one line per option (`>` selected), selected
  description indented under it, hint line last. Store is read
  inside the JSX child, as with the footer slot.
- A keymap layer (priority 10) is registered once per form from
  the dialog render, guarded by form ID. It is removed by the
  host when the dialog is disposed.
- Enter: settle with selected value (reply), then clear dialog.
- Esc: settle with no value (cancel `No selection`), then clear.
- Settlement clears pending first, so Enter/Esc/onClose cannot
  settle twice.
- `onClose`: if a pending pick still exists (host closed the
  dialog by other means), cancel the form. If settlement already
  cleared it, do nothing.
- If `dialog.show` is not a function or throws, clear pending
  and run the existing select-dialog path unchanged.
- Cleanup: clear pending and dialog if present.

## Tests

Stub host captures dialog render/onClose, `set` calls, `clear`
calls, and keymap layers.

- Enter replies with selected value and clears dialog.
- Esc cancels and clears dialog.
- External close (onClose with pending) cancels.
- Show failure falls back to select dialog; dismiss cancels.
- Up/down move and wrap; duplicate form event opens once.
- Footer, toast, and inbox behavior unchanged.

## Builder calls (mine)

- Dialog size `large`, centered. Not `xlarge`: 88 columns fit
  the longest description (240 chars) in about three lines.
- Key hints text stays: `up/down select, enter confirm, esc cancel`.
- Panel spike code and backup revert path stay in place until
  the user accepts or rejects this test.

## Follow-up: native-like restyle (2026-12-11)

Found in the real-TUI spike test: the custom dialog renders plain
text with no theme colors, so it looks dull next to host dialogs.
Approved by user (chat, 2026-12-11): restyle the custom dialog with
theme tokens; keep the full description. Native select remains
rejected (cuts long descriptions).

- Render returns one `<box>` with one `<text>` element per line of
  the existing `pendingLines` text.
- Title and unselected options: `fg` = `theme.text.base`.
- Selected option line: `fg` = `theme.text.selection`.
- Selected description and hint line: `fg` = `theme.text.muted`.
- No guessed tokens. No box padding props (not documented).
- Keys, size, settlement, fallback, and server code: unchanged.
- Pixel-identical host select is not a goal; search and mouse
  handling stay host-only features of the native select dialog.

Stronger restyle (approved 2026-12-11 after spike test showed
foreground-only colors are too subtle): the dialog `<box>` gets
`padding={1}`, and the selected option text gets `bg` from
`theme.background.selection`. A wrapper box `backgroundColor`
had no visible effect in the host (diagnostic proved the token
value `#23344b` correct), so the highlight carrier is the text
element itself. Theme tokens are RGBA objects
(`{buffer:[r,g,b,a]}`) on host 2.5.0, so all token values convert
to hex through `toColor` before use.

## Phase 3: doc-based native select (2026-12-11)

Spike tests showed the custom dialog props (padding, box
background, text background) have no visible effect on host 2.5.0.
The TUI plugin doc (`/build/plugins/cli/`) documents selection as
the promise-based `dialog.select` and custom JSX dialogs only as a
bare `<box><text>` example with `set` after `show`. Per user
instruction ("use whatever this doc have"), the custom dialog path
is removed. The pick uses `dialog.select` with option descriptions;
Enter/click replies, Escape/clear resolves undefined and cancels.
Native look and keys are host-owned again.
