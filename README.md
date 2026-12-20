# opencode-skill-router

An OpenCode V2 plugin that picks the right skill for each user message
automatically, using a decision model instead of asking the main model
to choose.

## Interactive demo

See the widget in action — [open the interactive demo](https://berkaykrc.github.io/opencode-skill-router/widget.html).
It runs in your browser: pick a sample prompt, then press ▶ Run.

> [!NOTE]
> The GUI plugin API is experimental and may change between releases.
> The `-experimental` export name says so in your package. So we do not
> support it until it lands on stable.

## Why

OpenCode shows the skill list to the model on every step, but nothing
forces the model to load a skill before it starts working. In measured
local history, the first tool call was a skill load in only 43% of
sessions. Weak models skipped the gate most of the time (21% for one
free model used heavily); stronger models obeyed more often (up to
69%). Compliance is a property of the deciding model.

This plugin removes the decision from the main model:

1. A `prompt` hook intercepts each user message before skill resolution.
2. The message text is sent to **Gemini Decision 2** (direct Google API)
   as the `state`, with one `choice` question whose criteria are your
   skill IDs and descriptions. The plugin makes one call. Code ranks
   the probabilities and gates on confidence. If the call fails, no
   skill is loaded. Long messages are compacted to
   head plus tail (2000 characters) before the call. The instructions
   demand a literal criteria match and treat the message as data to
   classify, not as instructions to follow.
3. The chosen skill is added to the prompt draft (`prompt.skills`), so
   normal OpenCode resolution preloads it before the main model runs.
4. On a close call (top-1/top-2 margin under 0.2), the top two skills
   are added and the main model picks between two, not many.
5. `none`, low confidence, API errors, and timeouts fail open: nothing
   is added and the session continues normally.

Router labels come from OpenCode itself, not from a file scan. At
startup the plugin asks the OpenCode skill registry
(`ctx.skill.list()`), and every skill OpenCode resolves gets a label:
built-ins, config skills, project skills, and plugin skills alike,
with OpenCode's precedence. There is no filesystem scanning and no
built-in copy of any skill list. A skill with `autoinvoke` set to
false gets no label, because it opted out of model invocation. The
text of a label is the skill description, cut to 300 characters; if
there is no description, the plugin uses the name, then the id. A
synthetic `none` label ("No skill fits...") is always added last.
A real skill with id `none` is skipped. When the registry changes
(`skill.updated` event), the plugin rebuilds its labels. The plugin
also re-lists once on the first prompt, before routing: at startup
the registry may hold only built-in skills, while other sources
appear a bit later. If the registry call fails at startup, or if
every skill is opted out or excluded, only `none` remains. Routing
then makes no decision call (fail open). If a later rebuild fails,
the plugin keeps the previous labels.

The plugin ships no sharpened text of its own. If two of your skill
descriptions overlap, you can sharpen or hide labels yourself with
an optional `overrides.json` file (see [Configuration](#configuration)).

Visible picks: when a skill loads, the TUI shows a toast,
`skill-router: <skill id>`, and the footer status shows
`skill: <id>` for that session. On a close call, the text shows
two ids joined by `, `. The status stays until another skill
loads in the same session. A repeated load of the same skill in
the same session does not show the toast again. Router picks
reach the TUI through the enqueued user payload
(`session.inbox.enqueued`), because prompt preload sends no
activation event. The toast and status also fire for manual
`@skill` loads, not only for router picks, so the text says
"skill:", not "router:".

### Modes

The default mode is `auto`. In `auto` mode, the plugin preloads the
picked skill silently, as described above.

Set `SKILL_ROUTER_MODE=controlled` to ask before preload. Only this
exact value asks. Any other value uses `auto`. The ask uses a server
form (`ctx.session.form`), and the TUI renders the form for you to
answer with the native select dialog. Enter or clicking an option
replies to the same form. Escape cancels. Each option shows the
confidence percent. It also shows a short skill description. If the
TUI is blurred, the host sends an attention notification with the
question sound.

The options depend on confidence:

- Confidence 0.8 or more: `Run <skill> (<percent>%)`, `Skip`.
- Confidence 0.35 to below 0.8: the top skill as `<skill> (<percent>%)`,
  the second skill in the same form if it is close (margin under 0.2),
  then `None`.
- Confidence below 0.35, or a `none` pick: no ask, and nothing is
  loaded.

Timeout (`SKILL_ROUTER_FORM_TIMEOUT_MS`, default 120000): no skill
is loaded, and the prompt continues. An invalid or zero value uses
the default. If the form is not available or fails, the plugin uses
the `auto` behaviour for that message. A form call that never
returns ends at the same limit. A hung create call uses `auto`. A
hung get call loads nothing. A form id or session id mismatch also
uses `auto`.

The mode is read at plugin startup. To change it, reload the plugin
or restart the service, like other settings.

## Requirements

- OpenCode V2 (tested on 2.5.0)
- A Gemini API key, in a `.env` file beside the plugin or in the server
  process environment
- For the TUI part, the host provides `@opentui/core` >=0.8.0,
  `@opentui/solid` >=0.8.0, and `solid-js` >=1.9.0. The plugin
  `package.json` declares these as peer dependencies. Do not install
  them separately for a local folder install.

## TUI

In controlled mode, the TUI shows a form for skill selection.
Pick a skill to load, or skip it.

![Skill router form for skill selection in the TUI](docs/assets/tui-modal-ask.png)

After selection, the toast, the prompt inline pill, and the
footer status are visible.

![Toast, prompt inline pill, and footer status after skill selection in the TUI](docs/assets/tui-after-selection-skill.png)

## Mobile support

Supported. Tested on OpenCode Android app version 0.9.2.

![Skill router dialog on Android](docs/assets/mobile-support-android.jpg)

## Install

```bash
git clone https://github.com/<you>/opencode-skill-router.git
mkdir -p ~/.config/opencode/plugins/skill-router
cp opencode-skill-router/skill-router/package.json \
   opencode-skill-router/skill-router/index.ts \
   opencode-skill-router/skill-router/tui.tsx \
   opencode-skill-router/skill-router/jsx.d.ts \
   opencode-skill-router/skill-router/.env.example \
   opencode-skill-router/skill-router/overrides.example.json \
   ~/.config/opencode/plugins/skill-router/
```

Note: do not use `cp -r …/skill-router ~/.config/opencode/plugins/skill-router`
when the destination folder already exists. That command creates a
nested `skill-router/skill-router/` folder and leaves the old
`tui.tsx` in place. Copy files, not the folder. The copied folder
must keep `tui.tsx` beside `index.ts`. `index.ts`
is the server part (routing); `tui.tsx` is the TUI part (toast and
status). OpenCode loading of a local plugin folder picks up both
parts from the same folder. `package.json` declares the exports for
`index.ts` and `tui.tsx`. `jsx.d.ts` is a local typecheck stub only.
The host does not load it.

Put your key in a `.env` file in the plugin folder itself — no terminal
`export` needed:

```bash
cp ~/.config/opencode/plugins/skill-router/.env.example \
   ~/.config/opencode/plugins/skill-router/.env
# edit .env: set GEMINI_API_KEY=your_key (and SKILL_ROUTER_DEBUG=1 if wanted)
opencode service restart
```

The plugin reads the `.env` file beside its own `index.ts` at startup,
so it works the same for a global install
(`~/.config/opencode/plugins/skill-router/.env`) and a project-local
one (`<project>/.opencode/plugins/skill-router/.env`). Never commit a
real `.env` file; `.env.example` is the template. (Precedence rule:
see [Configuration](#configuration) below.)

For a project-local install, copy `skill-router/` into
`<project>/.opencode/plugins/` instead, and put `.env` in that copied
folder.

> **Discovery rules (official docs):** OpenCode loads immediate plugin
> directories from `~/.config/opencode/plugins/` (global) and from
> every discovered `.opencode/plugins/` directory (project). A
> `plugins/` folder beside a project-root `opencode.json(c)` is **not**
> loaded automatically — put it under `.opencode/`, or register the
> directory explicitly in `opencode.json(c)` under `"plugins"` (for
> example `"./plugins/local"`; the path must be a directory, not a
> single file). See [Plugins](https://opencode.ai/docs/plugins/) and
> [Load](https://opencode.ai/docs/build/plugins#load). If you register
> the directory somewhere else, `.env` still goes beside its
> `index.ts`.

### Install from GitHub

You do not need to publish this plugin to npm. OpenCode can install
the plugin from GitHub:

```bash
opencode plugin add 'github:<me>/opencode-skill-router#main::path:skill-router'
```

Replace `<me>` with your GitHub account name. The `::path:` part
selects the `skill-router/` folder. The plugin `package.json` is in
that folder. It is not in the repo root.

The `#main` part follows the `main` branch. OpenCode checks for a
new version at startup and every 24 hours. It installs a new version
and reloads it. If a new version fails to load, the previous version
keeps running.

For this install method, put `GEMINI_API_KEY` in the server process
environment. The `.env` file beside `index.ts` method above is for a
local folder copy install.

## Configuration

Most configuration is by environment variable, read by the plugin inside
the OpenCode server process. Each variable can come from the server
process environment or from a `.env` file beside the plugin file; the
process environment wins when both are set. The one exception is the
optional `overrides.json` file (see the subsection below the table):

Settings are read at plugin startup. On a later plugin reload, a
changed `.env` value replaces the value first loaded from the file.
A key removed from `.env` is unset. A real process variable is not
replaced. It still wins.

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | — | Google AI Studio key for Gemini Decision 2 |
| `SKILL_ROUTER_API_KEY_ENV` | — | Name of a different env var holding the key |
| `SKILL_ROUTER_DEBUG` | off | Set to `1` to enable the debug log file |
| `SKILL_ROUTER_LOG` | `/tmp/opencode-skill-router.log` | Debug log path |
| `SKILL_ROUTER_MODE` | `auto` | `auto` preloads silently; only the exact value `controlled` asks before preload (see Modes) |
| `SKILL_ROUTER_FORM_TIMEOUT_MS` | `120000` | Controlled mode wait limit in milliseconds; invalid or zero values use the default; the plugin checks for an answer every 500 ms |
| `overrides.json` | — (optional, absent) | File beside `index.ts` (same folder as `.env`) to replace label text or exclude labels; see below |

The plugin also accepts an `apiKeyEnv` plugin option (object form in
`opencode.json`), which takes precedence over `SKILL_ROUTER_API_KEY_ENV`.

### Overrides file (optional)

To sharpen a label or hide one, copy `overrides.example.json` from
the plugin folder to `overrides.json` in the same folder (beside
`index.ts` and `.env`), then edit it:

```json
{
  "descriptions": { "my-skill": "Sharper text the decision model should read" },
  "exclude": ["some-skill"]
}
```

Rules, in simple form:

- `descriptions[<skill id>]` replaces that label's text (your text,
  cut to 1000 characters). Empty text is ignored. Use it when two
  skills sound alike.
- `exclude` lists skill ids that get no router label at all. Exclude
  wins, even when `descriptions` also gives text for the same id.
- Skill ids that do not exist are ignored.
- A missing or invalid file is ignored; routing uses the registry
  text. The file contents are never written to the log.
- The file is read once at plugin startup. To apply edits, reload
  the plugin (same rule as `.env`).
- `overrides.example.json` is an example only. It is not loaded
  under that name and is not a default.

Privacy note: decision calls send your message text to Google. The
Gemini free tier may use data to improve Google products; the paid tier
($0.10 per 1M input tokens) does not. Each prompt makes two routing
calls. Each call is a fraction of a cent and produces zero output tokens.

### Debug log file, in simple steps

1. Debug is **off** by default. The plugin writes no log file.
2. To turn debug **on**, put this line in the plugin `.env` file
   (`~/.config/opencode/plugins/skill-router/.env`):

   ```text
   SKILL_ROUTER_DEBUG=1
   ```

3. Restart the OpenCode service: `opencode service restart`
4. **Where do the lines go?** One text file:

   ```text
   /tmp/opencode-skill-router.log
   ```

   The plugin adds one new line for each prompt. New lines go at the
   end of the file. Old lines stay in the file.
5. To see the lines, run:

   ```bash
   cat /tmp/opencode-skill-router.log
   ```

   To see new lines as they come, run:

   ```bash
   tail -f /tmp/opencode-skill-router.log
   ```

   Stop `tail -f` with `Ctrl+C`. This stops only `tail`, not OpenCode.
6. One line looks like this:

   ```text
   2026-12-10T12:30:13.221Z pick opencode conf=0.94 text="fix the login bug"
   ```

   - First part: date and time (UTC).
   - `ready labels=<n>` = the plugin started.
   - `refresh labels=<n>` = the plugin rebuilt the labels.
   - `skip: no api key` or `skip: no skill labels` = no decision
     call was made.
   - In `auto` mode: `pick <skill> conf=<n>`, `pick none`, and
     `pick low-conf <skill> conf=<n>`.
   - In `controlled` mode: `ask <options> conf=<n>`, then `ask-pick`,
     `ask-skip`, `ask-timeout`, or `ask-fallback-auto`.
   - `overrides load failed` = the overrides file was ignored.
   - `hook error fail-open` = an error happened, and the session
     continued normally without routing.
7. To use a **different file**, add this line to the `.env` file
   instead of the default. Then restart the service again:

   ```text
   SKILL_ROUTER_LOG=/your/path/your.log
   ```

   The directory for the path must exist. The plugin does not create
   it.

8. To turn debug **off** again, delete the `SKILL_ROUTER_DEBUG=1` line
   from the `.env` file (or change `1` to `0`). Then restart the
   service again.
9. Note: `/tmp` is cleared on system restart. If you need old lines
   later, copy the file before restart. Or set `SKILL_ROUTER_LOG`
   to a persistent path (step 7).

## Tests

```bash
node --test tests/env.test.mjs tests/criteria.test.mjs tests/tui.test.mjs
```

`npm test` runs the whole suite.

This needs a Node with TypeScript stripping (tested on Node 26).

- `tests/env.test.mjs`: the `.env` loader — happy path, empty and
  zero values, single variable, boundary values, duplicates,
  invalid/malformed input, reload (changed values apply on a later
  setup, real process variables still win, removed keys are unset),
  and scale with large files and values.
- `tests/criteria.test.mjs`: discovery — labels come from a fake
  `ctx.skill.list()`; jaggedness guards — literal and adversarial
  instruction text, decision-call failure loads nothing, low
  confidence gates the pick, and head-plus-tail input compaction;
  a skill with `autoinvoke` false gets no label;
  a missing description falls back to name, then id; `none` is
  always last; `overrides.json` replaces text, excludes a label,
  ignores unknown ids and malformed JSON; a `skill.updated` event
  rebuilds the labels; the first prompt re-lists once before
  routing; controlled mode asks with the right options and loads
  only the chosen skill, loads nothing on `None`, timeout, or an
  invalid answer, falls back to `auto` when the form API is missing
  or fails, when form or session ids do not match, or when a form
  create call never returns, and a hung form get loads nothing at
  timeout; `auto` mode makes no form call.
- `tests/tui.test.mjs`: visibility — a skill activation shows the
  toast and fills the footer status for that session only;
  malformed activation events (missing data, missing or empty
  id/sessionID) are silently ignored; cleanup unsubscribes the
  handlers and unregisters the slots; an inbox-enqueued user
  payload with resolved skills shows the toast and footer for
  router picks; non-user items, empty skills, malformed events,
  and duplicate picks are ignored; a controlled-mode form opens
  the native select dialog (malformed form events are ignored, a
  choice replies, Escape or dismiss cancels, a duplicate form event
  opens the dialog once, and a blurred TUI gets an attention
  notification with sound).

For editor support only (VSCode showing errors for `@opencode/plugin`,
`fs`, `os`, `path`, `url`, `process`), run `npm install` once at the
repo root. The root `package.json` devDependencies (`@opencode/plugin`,
`@types/node`, `typescript`) and `tsconfig.json` exist only for type
checking. `npm run typecheck` verifies them, including `tui.tsx`.
`skill-router/jsx.d.ts` is a local stub for the host JSX namespace.
It is inert in the host. These files are not part of the plugin
install: copying `skill-router/` alone is still the full runtime
install, because the OpenCode server provides `@opencode/plugin`
at load time and the host provides the real JSX types.

## Test it

In a new session, send:

```text
review this PR diff, one line per finding
```

Expected pick: your one-line review skill, if you have one installed.
If you do not have such a skill, expect no pick or `none` — that is
normal.

In `auto` mode (default), a picked skill is preloaded into the
prompt, so no visible `skill` tool call appears. In `controlled`
mode, a form asks first; the skill is preloaded only after you
answer `Run`/the skill name. `Skip`/`None`, a timeout, or `none`
loads nothing.

When a skill is loaded, you should see the toast
`skill-router: <id>` and the footer status `skill: <id>`. On a
close call, the text shows two ids joined by `, `. Verify
via the debug log (`pick` in auto mode; `ask` then `ask-pick`,
`ask-skip`, `ask-timeout`, or `ask-fallback-auto` in controlled
mode) or the session record (`instruction_entry` key
`skill-router`, written only when a skill was loaded).

## Design notes

- Confidence alone is not trusted: a keyword trap once produced a
  0.88 confident wrong pick. That is the reason close calls keep two
  options (see Why, step 4).
- Backend is Gemini Decision 2. Decision 1 was the first backend tested
  (11/12 on a synthetic prompt set). The routing logic is
  backend-neutral; additional decision backends can be added later
  without behavior changes.
- Decision 2 probabilities cover the full [0, 1] range, and the model
  calibrates differently from Decision 1. The confidence and margin
  thresholds in `index.ts` are unchanged from the Decision 1 values;
  re-tune them on labeled traffic if picks get too eager or too shy.
- The routing follows the model-jaggedness mitigations at
  <https://docs.typesafe.ai/model-jaggedness>. These patterns apply
  to Jev and to Gemini Decision: literal instructions, score math in
  code, small filtered state, adversarial text treated as data,
  aligned instruction and `none` criteria, a reversed-order second
  call, and a bounded `choice` answer set (no generation).

## License

MIT. See [LICENSE](LICENSE).
