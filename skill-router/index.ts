import { Plugin } from "@opencode/plugin"
import { appendFile, mkdir, readFile, readdir } from "fs/promises"
import { homedir } from "os"
import { dirname, join } from "path"
import { fileURLToPath } from "url"

// Skill router: on each user message, ask Gemini Decision 1 (direct
// Google API) which skill fits, then add that skill to the prompt.
// Key comes from env GEMINI_API_KEY in the server process environment,
// or from a `.env` file beside this plugin file (see loadPluginEnv).
// Fail-open: any error means no routing, normal flow continues.
let LOG =
  process.env.SKILL_ROUTER_LOG ??
  join(homedir(), ".local", "state", "opencode", "skill-router.log")
const API = "https://generativelanguage.googleapis.com/v1beta/decisions"
const MODEL = "gemini-decision-1"
const MARGIN_TOP2 = 0.2
const MIN_CONFIDENCE = 0.35

type Criteria = Record<string, string>

interface DecisionsResponse {
  answers?: {
    skill?: {
      choice?: string
      probabilities?: Record<string, number>
      confidence?: number
    }
  }
}

// Sharpened label texts for ambiguous pairs (beats raw frontmatter).
const OVERRIDES: Criteria = {
  "investigate-first":
    "Diagnose ambiguous failures before editing. Use ONLY when the cause is unknown or intermittent and NO fix will be made yet. Investigation only.",
  "systematic-debugging":
    "Use for any bug, test failure, or unexpected behavior where code WILL be fixed. Root-cause investigation followed by a fix. Supersedes investigate-first when a fix is intended.",
  "caveman-review":
    "Ultra-compressed code review comments: ONE LINE per finding, path:line problem. fix. Use when user asks for a review of a PR or diff in terse one-line format, or says 'review this PR' / '/review'.",
  "requesting-code-review":
    "Use when implementation is complete and you want a separate reviewer pass before merging. Full structured review. NOT one-line comments.",
  "verification-before-completion":
    "Prove existing completed work passes verification before claiming done or merging. Validation only, no new changes. (Covers verify-and-stop.)",
  migration:
    "Reversible compatibility transitions of schema, data, API, protocol, or dependency versions, with rollback planning, in the user's project code.",
  opencode:
    "OpenCode itself: opencode.json config shape (permissions, agents, MCP, skills, providers), CLI behavior, agent definitions, OpenCode troubleshooting.",
}
// One router label for the verify pair; the skill itself stays installed.
const ALIAS_OUT = new Set(["verify-and-stop"])
// Built-in skills that do not live on disk in a SKILL.md we scan.
const BUILTINS: Criteria = {
  report:
    "Use when the user wants to report an opencode issue or bug. Collects diagnostics and publishes an issue with GitHub CLI.",
}

// Minimal `.env` parser for the file beside this plugin. Supports blank
// lines, `#` comments, an optional `export ` prefix, single/double
// quotes, and ` #` inline comments on unquoted values. Malformed lines
// are ignored. Values are never logged.
function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    line = line.replace(/^export\s+/, "")
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1]
    const raw = match[2].trim()
    let value: string
    if (raw.startsWith('"')) {
      const end = raw.indexOf('"', 1)
      const inner = end >= 0 ? raw.slice(1, end) : raw.slice(1)
      value = inner.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\"/g, '"')
    } else if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1)
      value = end >= 0 ? raw.slice(1, end) : raw.slice(1)
    } else {
      value = raw.replace(/\s+#.*$/, "").trim()
    }
    out[key] = value
  }
  return out
}

// Load `.env` from the directory that holds this plugin file, e.g.
// `~/.config/opencode/plugins/skill-router/.env` for a global install
// or `<project>/.opencode/plugins/skill-router/.env` for a local one.
// A variable already set in the real process environment wins, so a
// terminal `export` still overrides the file. Missing or unreadable
// file is not an error. Returns the names that were loaded (no values).
async function loadPluginEnv(): Promise<string[]> {
  let text: string
  try {
    const dir = dirname(fileURLToPath(import.meta.url))
    text = await readFile(join(dir, ".env"), "utf8")
  } catch {
    return []
  }
  const loaded: string[] = []
  for (const [key, value] of Object.entries(parseEnv(text))) {
    if (process.env[key] === undefined) {
      process.env[key] = value
      loaded.push(key)
    }
  }
  // SKILL_ROUTER_LOG may itself come from `.env`.
  LOG = process.env.SKILL_ROUTER_LOG ?? "/tmp/opencode-skill-router.log"
  return loaded
}

async function log(line: string): Promise<void> {
  // Off unless SKILL_ROUTER_DEBUG=1 in the server environment or the plugin `.env`.
  // (Logging was my addition, not a user requirement.)
  if (process.env.SKILL_ROUTER_DEBUG !== "1") return
  try {
    await mkdir(dirname(LOG), { recursive: true })
    await appendFile(LOG, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // logging must never break routing
  }
}

function parseDescription(text: string): string {
  const lines = text.split("\n")
  const start = lines.findIndex((l) => l.startsWith("description:"))
  if (start < 0) return ""
  const first = lines[start].slice("description:".length).trim()
  if (first && first !== ">" && first !== "|") return first.replace(/^["']|["']$/g, "")
  const parts: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^\s+\S/.test(line)) parts.push(line.trim())
    else break
  }
  return parts.join(" ")
}

async function scanSkills(root: string, out: Criteria): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return
  }
  for (const entry of entries) {
    if (ALIAS_OUT.has(entry)) continue
    let text: string
    try {
      text = await readFile(join(root, entry, "SKILL.md"), "utf8")
    } catch {
      continue
    }
    out[entry] = OVERRIDES[entry] ?? parseDescription(text).slice(0, 300) ?? entry
    if (!out[entry]) out[entry] = entry
  }
}

async function buildCriteria(): Promise<Criteria> {
  const home = homedir()
  const out: Criteria = {}
  await scanSkills(join(home, ".agents", "skills"), out)
  // Superpowers skills live in the npm cache (versioned directories).
  const cacheRoot = join(home, ".cache", "opencode", "npm")
  try {
    for (const entry of await readdir(cacheRoot)) {
      if (!entry.startsWith("git-superpowers-")) continue
      const versions = join(cacheRoot, entry)
      for (const ver of await readdir(versions).catch((): string[] => [])) {
        await scanSkills(join(versions, ver, "node_modules", "superpowers", "skills"), out)
      }
    }
  } catch {
    // cache scan is best-effort
  }
  for (const [id, desc] of Object.entries(BUILTINS)) out[id] = desc
  if (out["opencode"] === undefined) out["opencode"] = OVERRIDES["opencode"]
  out["none"] = "No skill fits. Simple question, trivial task, or general chat."
  return out
}

export default Plugin.define({
  id: "skill-router",
  async setup(ctx) {
    // `.env` beside this plugin first, so GEMINI_API_KEY,
    // SKILL_ROUTER_DEBUG, SKILL_ROUTER_LOG, and SKILL_ROUTER_API_KEY_ENV
    // can live in that file instead of the terminal/server environment.
    const loadedEnv = await loadPluginEnv()
    const keyEnv =
      (typeof ctx.options?.apiKeyEnv === "string" && ctx.options.apiKeyEnv) ||
      process.env.SKILL_ROUTER_API_KEY_ENV ||
      "GEMINI_API_KEY"
    const criteria = await buildCriteria()
    await log(
      `ready labels=${Object.keys(criteria).length} keyEnv=${keyEnv} keyPresent=${Boolean(process.env[keyEnv])} envLoaded=${loadedEnv.join(",") || "none"}`,
    )

    await ctx.session.hook("prompt", async (event) => {
      try {
        const text = event.prompt.text.trim()
        if (!text || text.startsWith("/")) return
        if (event.prompt.skills && event.prompt.skills.length > 0) return
        const apiKey = process.env[keyEnv]
        if (!apiKey) {
          await log("skip: no api key in env")
          return
        }
        const res = await fetch(API, {
          method: "POST",
          headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: MODEL,
            input: text.slice(0, 8000),
            questions: {
              skill: {
                type: "choice",
                instructions: "Which skill should an AI coding agent load for this user request?",
                criteria,
              },
            },
          }),
          signal: AbortSignal.timeout(8000),
        })
        if (!res.ok) {
          await log(`api http ${res.status}`)
          return
        }
        const data = (await res.json()) as DecisionsResponse
        const ans = data.answers?.skill
        const ranked = Object.entries(ans?.probabilities ?? {}).sort((a, b) => b[1] - a[1])
        const top = ranked[0]
        if (!ans || !top || top[0] === "none") {
          await log(`pick none text=${JSON.stringify(text.slice(0, 60))}`)
          return
        }
        const conf = ans.confidence ?? top[1]
        if (conf < MIN_CONFIDENCE) {
          await log(`pick low-conf ${top[0]} conf=${conf}`)
          return
        }
        const picks: string[] = [top[0]]
        const second = ranked[1]
        if (second && top[1] - second[1] < MARGIN_TOP2 && second[0] !== "none") {
          picks.push(second[0])
        }
        // Add chosen skills to the prompt draft (normal resolution path).
        // prompt.skills items are objects { id }; plain strings fail
        // Skill.resolve schema validation (observed 500s, 2026-12-10).
        const existing = event.prompt.skills ??= []
        for (const id of picks) {
          const already = existing.some(
            (s) => s !== null && typeof s === "object" && (s as { id?: unknown }).id === id,
          )
          if (!already) existing.push({ id } as (typeof existing)[number])
        }
        try {
          await ctx.session.instructions.entry.put({
            sessionID: event.sessionID,
            key: "skill-router",
            value: `Skill router selected: ${picks.join(", ")}. Load the selected skill with the skill tool before other work.`,
          })
        } catch {
          // instruction entry is a bonus channel; skills array is primary
        }
        await log(`pick ${picks.join(",")} conf=${conf} text=${JSON.stringify(text.slice(0, 60))}`)
      } catch (e) {
        await log(`hook error fail-open: ${String(e)}`)
      }
    })
  },
})
