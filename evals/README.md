# Decision 2 Skill Routing Eval

## Purpose

This directory contains a reusable Node ESM evaluation runner for the skill
router's Gemini Decisions API backend. A live run needs network access and an
API key. Only our own code runs offline: the test suite (with fake
fetch/responses), `--dry-run` mode, and report regeneration from a saved
`responses.jsonl`. Offline tests do not contact the API and do not test live
API or model behavior; they test only request building, response parsing,
metrics, pacing, redaction, and report rendering. It implements the
design in
[`docs/superpowers/specs/2026-12-17-decision2-eval-design.md`](../docs/superpowers/specs/2026-12-17-decision2-eval-design.md):
baseline replay against `gemini-decision-1` and `gemini-decision-2`,
determinism and reversed-criteria equality probes (eval-only copies in
`evals/lib/criteria.mjs`; production no longer sends a second reversed call —
see Decisions below), key-channel and position probes,
Arm A (`none` in `choice`) vs Arm B (`choice` plus parallel `noul` scope
question), and a dev-only threshold audit with held-out test reporting.

Running this evaluation does not modify production files by itself. Report
recommendations require human review; no automatic production changes are
made. Decisions taken from the report are recorded below. Threshold tuning
reads the `dev` split only; held-out `test` entries are evaluation only.

## Decisions (2026-12-20, from `runs/decision2-2026-12-17`)

- Arm A (`none` inside `choice`) is kept with the production defaults
  (minConfidence 0.35, margin 0.20). The dev-best sweep config was not adopted:
  it scored worse on the held-out test than the default.
- Arm B (skills-only `choice` plus parallel `noul` scope question) is
  rejected for production: default recall on `none` prompts was 0.107
  (held-out test 0.176), the dev-best `noul` cutoff abstains on every prompt,
  and it doubles input tokens with +12.2% p95 latency. The Arm B code stays
  in this eval harness, frozen, only to reproduce the comparison evidence.
- The production second call with `reverseCriteria()` is removed. The
  Decisions API sorts choice keys in UTF-8 byte order, so the reversed call
  reached the model identical to the first (bit-identical, Δp 0.000).
- The `test` split (50 prompts) is frozen as a regression gate. Never tune
  thresholds or prompts on it; tuning uses `dev` only.

## Data files and provenance

All data files are static snapshots committed under `evals/data/`:

- `evals/data/skills.json` — 36 active skills after applying the 7 override
  descriptions from `~/.config/opencode/plugins/skill-router/overrides.json`
  verbatim to the OpenCode skill catalog. `verify-and-stop` is excluded.
  `none` is synthetic, uses the production `NONE_LABEL`, and is not stored in
  this file.
- `evals/data/baseline.json` — 12 legacy prompts (`B01`..`B12`) with their
  original expected labels.
- `evals/data/expanded.json` — 80 prompts (`E001`..`E080`) with expected
  labels, a `dev`/`test` split (30 dev, 50 test), and categories
  (`clear` 32, `near-tie` 20, `none` 28). Labels are a valid skill ID or
  `none`.

Tests use only these checked-in snapshots and fake responses/fetch; they make
no live API calls. They test our code only, not the live API or model.

## Commands

From the repository root:

```bash
# Show request and question counts without calling the API.
node evals/run.mjs --dry-run

# Run all phases with the default candidate model (gemini-decision-2) and
# reference model (gemini-decision-1), then write summary and report.
node evals/run.mjs --out evals/runs/decision2-2026-12-17

# Re-render the Markdown report from an existing responses.jsonl offline.
node evals/analyze.mjs evals/runs/decision2-2026-12-17/responses.jsonl --out evals/runs/decision2-2026-12-17/report.md
```

A live run writes `responses.jsonl`, `manifest.json`, `summary.json`, and
`report.md` under the output directory (use `--no-analyze` to skip the last
two). Run outputs are under `evals/runs/<run-id>/`.

Run the offline eval test suite with:

```bash
node --test evals/test/*.test.mjs
```

### Dry-run counts

`node evals/run.mjs --dry-run` prints one JSON object:

```json
{"phases":{"baseline":24,"determinism":36,"keychannel":80,"arms":160,"rotation":160},"total":460,"questions":1260}
```

The meaning of the fields is exact:

- `phases` — the request-spec count for each selected phase.
- `total` — the request-spec count (460 for all phases). One request spec is
  one API request sent to the model.
- `questions` — the total count of question objects across all built request
  specs (1260 for all phases). A single request spec can contain multiple
  isolated questions (for example, key-channel variants or rotation questions).

Rotation questions are **sampled**: 4 rotations per arm (Arm A indices
`0, 1, 18, 36`; Arm B indices `0, 1, 18, 35`), not the full 37/36-rotation
cycle. A full cycle repeats the whole catalog in every question (~89k input
tokens per request), above the 50,000 tokens/min Free Tier limit. Position
flip rates therefore cover the sampled rotations only.

## API key loading

The runner loads the API key in-process, in this order:

1. Process environment variable `GEMINI_API_KEY`, then
   `SKILL_ROUTER_GEMINI_API_KEY`.
2. An env file: the path from `--env-file` (or `SKILL_ROUTER_ENV_FILE`), or
   the default `~/.config/opencode/plugins/skill-router/.env`. The key name
   inside the file comes from `--api-key-env` (or `SKILL_ROUTER_API_KEY_ENV`),
   then the file's `SKILL_ROUTER_API_KEY_ENV`, then `GEMINI_API_KEY`; the
   file's `GEMINI_API_KEY` is also used as a fallback.

The key is never printed, logged, or included in error output. Missing or
malformed key errors name only paths and use a fixed phrase for the
configured key name; the configured name itself is never echoed.

## CLI options

### `evals/run.mjs`

| Option | Description |
|---|---|
| `--model <name>` | Candidate model (default: `gemini-decision-2`). Use this and `--baseline-reference-model` for future model upgrades. |
| `--baseline-reference-model <name>` | Reference model (default: `gemini-decision-1`). |
| `--phases <list>` | Comma-separated phase subset (default: all phases). |
| `--data-dir <path>` | Data directory (default: `evals/data`). |
| `--out <path>` | Output directory (default: `evals/runs/<run-id>`). |
| `--run-id <id>` | Run id (default: UTC `YYYYMMDD-HHmmss`). |
| `--concurrency <n>` | Worker pool size (default: 3). |
| `--env-file <path>` | API key env file. |
| `--api-key-env <name>` | Key name inside the env file. |
| `--timeout-ms <ms>` | Per-attempt HTTP timeout. |
| `--max-attempts <n>` | Maximum HTTP attempts. |
| `--tokens-per-minute <n>` | Input token budget per model per minute (default: 50000, the Free Tier limit). Workers pace requests with a sliding 60s window at 90% of this budget. |
| `--resume` | Keep the finished responses already in `responses.jsonl`, drop stale error lines, and retry only the missing requests. |
| `--no-analyze` | Skip `summary.json` and `report.md` generation. |
| `--dry-run` | Print request/question counts and exit. |
| `--help` | Show usage. |

Phases are `baseline`, `determinism`, `keychannel`, `arms`, and `rotation`.
Use `--phases` for partial runs, for example:

```bash
node evals/run.mjs --phases baseline,arms --out evals/runs/partial
```

### `evals/analyze.mjs`

```text
node evals/analyze.mjs <responses.jsonl> [--data-dir <path>] [--out <report.md>] [--summary <summary.json>] [--model <name>] [--reference-model <name>]
```

`--out` defaults to `report.md` beside the responses file; `--summary`
defaults to `summary.json` beside it. `--model` defaults to
`gemini-decision-2` and `--reference-model` defaults to
`gemini-decision-1`; pass non-default names for a future model upgrade so
the report header and per-prompt baseline table use those names. Use
`--help` for usage.
