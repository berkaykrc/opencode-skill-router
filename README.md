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
- A Gemini API key in the server process environment

## Install

```bash
git clone https://github.com/<you>/opencode-skill-router.git
cp -r opencode-skill-router/skill-router ~/.config/opencode/plugins/skill-router
```

Set your key and restart the background service so the server process
sees it:

```bash
export GEMINI_API_KEY=your_key
opencode service restart
```

For a project-local install, copy `skill-router/` into
`<project>/.opencode/plugins/` instead.

## Configuration

All configuration is by environment variable, read by the plugin inside
the OpenCode server process:

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | — | Google AI Studio key for Gemini Decision 1 |
| `SKILL_ROUTER_API_KEY_ENV` | — | Name of a different env var holding the key |
| `SKILL_ROUTER_DEBUG` | off | Set to `1` to enable the debug log file |
| `SKILL_ROUTER_LOG` | `/tmp/opencode-skill-router.log` | Debug log path |

The plugin also accepts an `apiKeyEnv` plugin option (object form in
`opencode.json`), which takes precedence over `SKILL_ROUTER_API_KEY_ENV`.

Privacy note: decision calls send your message text to Google. The
Gemini free tier may use data to improve Google products; the paid tier
($0.10 per 1M input tokens) does not. Each routing call is a fraction
of a cent and produces zero output tokens.

Debug logging is off by default. With `SKILL_ROUTER_DEBUG=1`, the plugin
appends one line per prompt to the log file: `ready` at setup, then
`pick <skill> conf=<n>`, `pick none`, `skip`, or `hook error fail-open`.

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
