# opencode-skill-router

An OpenCode V2 plugin that picks the right skill for each user message
automatically, using a decision model instead of asking the main model
to choose.

## Why

OpenCode shows the skill list to the model on every step, but nothing
forces the model to load a skill before it starts working. In measured
local history, the first tool call was a skill load in only 43% of
sessions. Weak models skipped the gate most of the time (21% for one
free model used heavily); stronger models obeyed more often (up to
69%). Compliance is a property of the deciding model.

This plugin removes the decision from the main model:

1. A `prompt` hook intercepts each user message before skill resolution.
2. The message text is sent to **Gemini Decision 1** (direct Google API)
   as the `state`, with one `choice` question whose criteria are your
   skill IDs and descriptions.
3. The chosen skill is added to the prompt draft (`prompt.skills`), so
   normal OpenCode resolution preloads it before the main model runs.
4. On a close call (top-1/top-2 margin under 0.2), the top two skills
   are added and the main model picks between two, not thirty-five.
5. `none`, low confidence, API errors, and timeouts fail open: nothing
   is added and the session continues normally.

Two label groups are sharpened on purpose because their descriptions
overlap: `investigate-first` vs `systematic-debugging` (investigation
only vs fix-intended), and `caveman-review` vs
`requesting-code-review` (one-line comments vs full review). The
`verify-and-stop` skill is aliased into `verification-before-completion`
as a single router label; both skills remain installed and usable.

## Requirements

- OpenCode V2 (tested on 2.5.0)
- A Gemini API key, in a `.env` file beside the plugin or in the server
  process environment

## Install

```bash
git clone https://github.com/<you>/opencode-skill-router.git
cp -r opencode-skill-router/skill-router ~/.config/opencode/plugins/skill-router
```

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
one (`<project>/.opencode/plugins/skill-router/.env`). A variable
already set in the real server process environment takes precedence
over the file, so an exported `GEMINI_API_KEY` still wins. Never commit
a real `.env` file; `.env.example` is the template.

For a project-local install, copy `skill-router/` into
`<project>/.opencode/plugins/` instead, and put `.env` in that copied
folder.

## Configuration

All configuration is by environment variable, read by the plugin inside
the OpenCode server process. Each variable can come from the server
process environment or from a `.env` file beside the plugin file; the
process environment wins when both are set:

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | — | Google AI Studio key for Gemini Decision 1 |
| `SKILL_ROUTER_API_KEY_ENV` | — | Name of a different env var holding the key |
| `SKILL_ROUTER_DEBUG` | off | Set to `1` to enable the debug log file |
| `SKILL_ROUTER_LOG` | `~/.local/state/opencode/skill-router.log` | Debug log path |

The plugin also accepts an `apiKeyEnv` plugin option (object form in
`opencode.json`), which takes precedence over `SKILL_ROUTER_API_KEY_ENV`.

Privacy note: decision calls send your message text to Google. The
Gemini free tier may use data to improve Google products; the paid tier
($0.10 per 1M input tokens) does not. Each routing call is a fraction
of a cent and produces zero output tokens.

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
   - `ready` = the plugin started.
   - `pick <skill> conf=<n>` = the plugin picked that skill, with that
     confidence score.
   - `pick none` = no skill fits.
   - `skip` = no API key, so no routing call was made.
   - `hook error fail-open` = an error happened, and the session
     continued normally without routing.
7. To use a **different file**, add this line to the `.env` file
   instead of the default. Then restart the service again:

   ```text
   SKILL_ROUTER_LOG=/your/path/your.log
   ```

8. To turn debug **off** again, delete the `SKILL_ROUTER_DEBUG=1` line
   from the `.env` file (or change `1` to `0`). Then restart the
   service again.
9. Note: `/tmp` is cleared when the computer restarts. If you need the
   old lines later, copy the file before you restart the computer.

## Tests

```bash
node --test tests/env.test.mjs
```

This needs a Node with TypeScript stripping (tested on Node 26). The
tests cover the `.env` loader: happy path, empty and zero values,
single variable, boundary values, duplicates, invalid/malformed input,
and scale (10,000 lines, 100,000-char value).

For editor support only (VSCode showing errors for `@opencode/plugin`,
`fs`, `os`, `path`, `url`, `process`), run `npm install` once at the
repo root. The root `package.json` devDependencies (`@opencode/plugin`,
`@types/node`, `typescript`) and `tsconfig.json` exist only for type
checking; `npm run typecheck` verifies them. They are not part of the
plugin install: copying `skill-router/` alone is still the full
runtime install, because the OpenCode server provides `@opencode/plugin`
at load time.

## Test it

In a new session, send:

```text
review this PR diff, one line per finding
```

Expected pick: `caveman-review`. The skill is preloaded into the prompt,
so no visible `skill` tool call appears. Verify via the debug log or
the session record (`instruction_entry` key `skill-router`).

## Design notes

- Fail-open everywhere: routing must never break a session.
- Close calls inject the top two skills; the main model chooses between
  two instead of the full catalog.
- Confidence alone is not trusted. A keyword trap once produced a 0.88
  confident wrong pick, which is why close calls keep two options.
- Backend is Gemini Decision 1 today because it was tested first
  (11/12 on a synthetic prompt set). The routing logic is
  backend-neutral; additional decision backends can be added later
  without behavior changes.

## License

MIT. See [LICENSE](LICENSE).
