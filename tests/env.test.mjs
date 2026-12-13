// Tests for the plugin `.env` loader in skill-router/index.ts.
//
// Run: node --test tests/env.test.mjs   (Node with TypeScript stripping)
//
// Each case runs the real plugin `setup()` in a fresh child process with
// a controlled `.env` file beside a copy of the plugin, then asserts the
// environment the plugin actually sees. No production code is changed
// for tests; the `@opencode/plugin` stub only provides `Plugin.define`.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const PLUGIN_SRC = fileURLToPath(new URL("../skill-router/index.ts", import.meta.url))
const ROOT = mkdtempSync(join(tmpdir(), "skill-router-tests-"))
const RUNNER = join(ROOT, "runner.mjs")

writeFileSync(
  RUNNER,
  `
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
const [pluginDir, keysJson] = process.argv.slice(2)
const keys = JSON.parse(keysJson)
const mod = await import(pathToFileURL(join(pluginDir, "index.ts")).href)
let hooked = false
const storePath = join(pluginDir, "storage.json")
const makeCtx = () => ({
  options: {},
  storage: {
    get: async (key) => {
      try { return JSON.parse(readFileSync(storePath, "utf8"))[key] } catch { return undefined }
    },
    set: async (key, value) => {
      let all = {}
      try { all = JSON.parse(readFileSync(storePath, "utf8")) } catch {}
      all[key] = value
      writeFileSync(storePath, JSON.stringify(all))
    },
  },
  session: {
    hook: async () => { hooked = true },
    instructions: { entry: { put: async () => {} } },
  },
})
await mod.default.setup(makeCtx())
const env = {}
for (const k of keys) env[k] = process.env[k] ?? null
let env2 = null
const secondPath = join(pluginDir, "second.env")
if (existsSync(secondPath)) {
  copyFileSync(secondPath, join(pluginDir, ".env"))
  const fresh = await import(pathToFileURL(join(pluginDir, "index.ts")).href + "?reload=1")
  await fresh.default.setup(makeCtx())
  env2 = {}
  for (const k of keys) env2[k] = process.env[k] ?? null
}
console.log(JSON.stringify({ hooked, env, env2 }))
`,
)

after(() => rmSync(ROOT, { recursive: true, force: true }))

// Keys that must not leak from the developer shell into a case.
const MANAGED = [
  "GEMINI_API_KEY", "gemini_api_key", "SKILL_ROUTER_DEBUG", "SKILL_ROUTER_LOG",
  "SKILL_ROUTER_API_KEY_ENV", "SKILL_ROUTER_MODE", "SKILL_ROUTER_FORM_TIMEOUT_MS",
  "K", "_", "ZERO", "FIRST", "LAST", "LONG",
  "EMPTY", "DQ", "SQ", "A", "B", "SPACED", "GOOD", "FILLER_0", "FILLER_5000",
  "FILLER_9999", "EMPTY_LINE_TEST",
]

let caseNo = 0

// envContent: string | Buffer | null (no .env file) | "DIR" (.env is a directory)
function runPlugin(envContent, { preset = {}, keys = [], secondEnvContent = null } = {}) {
  const dir = join(ROOT, `case-${caseNo++}`)
  const stubDir = join(dir, "node_modules", "@opencode", "plugin")
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, "package.json"), '{"name":"@opencode/plugin","version":"0.0.0-test","type":"module","exports":{".":"./index.js"}}')
  writeFileSync(join(stubDir, "index.js"), "export const Plugin = { define: (v) => v }\n")
  copyFileSync(PLUGIN_SRC, join(dir, "index.ts"))
  if (envContent === "DIR") mkdirSync(join(dir, ".env"))
  else if (envContent !== null) writeFileSync(join(dir, ".env"), envContent)
  if (secondEnvContent !== null) writeFileSync(join(dir, "second.env"), secondEnvContent)

  const env = { ...process.env }
  for (const k of MANAGED) delete env[k]
  Object.assign(env, preset)

  const started = Date.now()
  const out = execFileSync(process.execPath, [RUNNER, dir, JSON.stringify(keys)], {
    env,
    encoding: "utf8",
    timeout: 30000,
  })
  const elapsedMs = Date.now() - started
  return { ...JSON.parse(out.trim().split("\n").at(-1)), dir, elapsedMs }
}

function logPathFor(dir) {
  return join(dir, "router.log")
}

// --- Happy path -----------------------------------------------------------

test("happy: plain, quoted, export-prefixed, and commented values load", () => {
  const r = runPlugin(
    [
      "# comment",
      'GEMINI_API_KEY="test-key-123"',
      "SKILL_ROUTER_DEBUG=1",
      "export SKILL_ROUTER_LOG=/some/path # inline comment",
      "SKILL_ROUTER_API_KEY_ENV='GEMINI_API_KEY'",
      "EMPTY_LINE_TEST=plainvalue",
      "",
    ].join("\n"),
    { keys: ["GEMINI_API_KEY", "SKILL_ROUTER_DEBUG", "SKILL_ROUTER_LOG", "SKILL_ROUTER_API_KEY_ENV", "EMPTY_LINE_TEST"] },
  )
  assert.equal(r.hooked, true)
  assert.equal(r.env.GEMINI_API_KEY, "test-key-123")
  assert.equal(r.env.SKILL_ROUTER_DEBUG, "1")
  assert.equal(r.env.SKILL_ROUTER_LOG, "/some/path")
  assert.equal(r.env.SKILL_ROUTER_API_KEY_ENV, "GEMINI_API_KEY")
  assert.equal(r.env.EMPTY_LINE_TEST, "plainvalue")
})

test("happy: debug log from .env reports ready and never the secret value", () => {
  // The debug log path is only known after the case dir exists, so the
  // file is written by a first run and checked on its log afterwards.
  const pre = runPlugin("GEMINI_API_KEY=placeholder\n", { keys: ["GEMINI_API_KEY"] })
  const logPath = logPathFor(pre.dir)
  const r = runPlugin(
    `GEMINI_API_KEY=sekret123\nSKILL_ROUTER_DEBUG=1\nSKILL_ROUTER_LOG=${logPath}\n`,
    { keys: ["GEMINI_API_KEY", "SKILL_ROUTER_LOG"] },
  )
  assert.equal(r.env.SKILL_ROUTER_LOG, logPath)
  const log = readFileSync(logPath, "utf8")
  assert.match(log, /ready .*keyPresent=true.*envLoaded=.*GEMINI_API_KEY/)
  assert.doesNotMatch(log, /sekret123/)
})

// --- Empty / zero ---------------------------------------------------------

test("empty: empty .env file loads nothing and still registers the hook", () => {
  const r = runPlugin("", { keys: ["GEMINI_API_KEY"] })
  assert.equal(r.hooked, true)
  assert.equal(r.env.GEMINI_API_KEY, null)
})

test("empty: whitespace-and-comments-only file loads nothing", () => {
  const r = runPlugin("\n   \n# just a comment\n\t\n", { keys: ["GEMINI_API_KEY"] })
  assert.equal(r.hooked, true)
  assert.equal(r.env.GEMINI_API_KEY, null)
})

test("empty: KEY= sets an empty string, not a missing variable", () => {
  const r = runPlugin("GEMINI_API_KEY=\n", { keys: ["GEMINI_API_KEY"] })
  assert.equal(r.env.GEMINI_API_KEY, "")
})

test('zero: value "0" is preserved as the string "0"', () => {
  const r = runPlugin("ZERO=0\n", { keys: ["ZERO"] })
  assert.equal(r.env.ZERO, "0")
})

test("zero: SKILL_ROUTER_DEBUG=0 writes no debug log", () => {
  const pre = runPlugin("GEMINI_API_KEY=x\n", { keys: [] })
  const logPath = logPathFor(pre.dir)
  runPlugin(`SKILL_ROUTER_DEBUG=0\nSKILL_ROUTER_LOG=${logPath}\n`, { keys: [] })
  assert.equal(existsSync(logPath), false)
})

// --- Single element -------------------------------------------------------

test("single: a file with exactly one variable loads only that variable", () => {
  const r = runPlugin("GEMINI_API_KEY=only\n", { keys: ["GEMINI_API_KEY", "SKILL_ROUTER_DEBUG"] })
  assert.equal(r.env.GEMINI_API_KEY, "only")
  assert.equal(r.env.SKILL_ROUTER_DEBUG, null)
})

test("single: single-character keys and values load", () => {
  const r = runPlugin("K=x\n_=u\n", { keys: ["K", "_"] })
  assert.equal(r.env.K, "x")
  assert.equal(r.env._ , "u")
})

test("single: one line with no trailing newline loads", () => {
  const r = runPlugin("LAST=final", { keys: ["LAST"] })
  assert.equal(r.env.LAST, "final")
})

// --- Boundary values ------------------------------------------------------

test("boundary: first and last lines of a multi-line file both load", () => {
  const r = runPlugin("FIRST=1\nA=2\nB=3\nLAST=last\n", { keys: ["FIRST", "LAST"] })
  assert.equal(r.env.FIRST, "1")
  assert.equal(r.env.LAST, "last")
})

test("boundary: value containing '=' keeps everything after the first '='", () => {
  const r = runPlugin("K=a=b=c\n", { keys: ["K"] })
  assert.equal(r.env.K, "a=b=c")
})

test("boundary: spaces around key and value are trimmed", () => {
  const r = runPlugin("  SPACED =  value  \n", { keys: ["SPACED"] })
  assert.equal(r.env.SPACED, "value")
})

test("boundary: CRLF line endings parse like LF", () => {
  const r = runPlugin("A=1\r\nB=2\r\n", { keys: ["A", "B"] })
  assert.equal(r.env.A, "1")
  assert.equal(r.env.B, "2")
})

test("boundary: empty quoted values set empty strings", () => {
  const r = runPlugin('DQ=""\n' + "SQ=''\n", { keys: ["DQ", "SQ"] })
  assert.equal(r.env.DQ, "")
  assert.equal(r.env.SQ, "")
})

test("boundary: '#' without a preceding space stays in the value", () => {
  const r = runPlugin("K=a#b\n", { keys: ["K"] })
  assert.equal(r.env.K, "a#b")
})

// --- Duplicates -----------------------------------------------------------

test("duplicates: a repeated key takes the last value in the file", () => {
  const r = runPlugin("GEMINI_API_KEY=first\nGEMINI_API_KEY=second\n", { keys: ["GEMINI_API_KEY"] })
  assert.equal(r.env.GEMINI_API_KEY, "second")
})

test("duplicates: identical repeated lines load once with no error", () => {
  const r = runPlugin("K=same\nK=same\nK=same\n", { keys: ["K"] })
  assert.equal(r.hooked, true)
  assert.equal(r.env.K, "same")
})

test("duplicates: keys that differ only by case are distinct variables", () => {
  const r = runPlugin("gemini_api_key=lower\nGEMINI_API_KEY=upper\n", {
    keys: ["gemini_api_key", "GEMINI_API_KEY"],
  })
  assert.equal(r.env.gemini_api_key, "lower")
  assert.equal(r.env.GEMINI_API_KEY, "upper")
})

test("duplicates: real process environment wins over repeated file values", () => {
  const r = runPlugin("GEMINI_API_KEY=first\nGEMINI_API_KEY=second\n", {
    preset: { GEMINI_API_KEY: "real-env" },
    keys: ["GEMINI_API_KEY"],
  })
  assert.equal(r.env.GEMINI_API_KEY, "real-env")
})

// --- Invalid / unexpected input -------------------------------------------

test("invalid: malformed lines are ignored and valid lines still load", () => {
  const r = runPlugin(
    ["NOEQUALS", "=value", "1BAD=x", "BAD-KEY=x", "BAD KEY=x", "GOOD=ok", ""].join("\n"),
    { keys: ["GOOD", "BAD-KEY", "BAD KEY"] },
  )
  assert.equal(r.hooked, true)
  assert.equal(r.env.GOOD, "ok")
  assert.equal(r.env["BAD-KEY"], null)
  assert.equal(r.env["BAD KEY"], null)
})

test("invalid: unterminated quotes are taken literally to end of line", () => {
  const r = runPlugin('DQ="abc\n' + "SQ='xyz\n", { keys: ["DQ", "SQ"] })
  assert.equal(r.env.DQ, "abc")
  assert.equal(r.env.SQ, "xyz")
})

test("invalid: SKILL_ROUTER_DEBUG=-1 does not enable the debug log", () => {
  const pre = runPlugin("GEMINI_API_KEY=x\n", { keys: [] })
  const logPath = logPathFor(pre.dir)
  runPlugin(`SKILL_ROUTER_DEBUG=-1\nSKILL_ROUTER_LOG=${logPath}\n`, { keys: [] })
  assert.equal(existsSync(logPath), false)
})

test("invalid: binary garbage bytes do not crash the loader", () => {
  const content = Buffer.concat([
    Buffer.from([0x00, 0xff, 0xfe, 0x0a]),
    Buffer.from("GOOD=ok\n"),
    Buffer.from([0x80, 0x81, 0x0a]),
  ])
  const r = runPlugin(content, { keys: ["GOOD"] })
  assert.equal(r.hooked, true)
  assert.equal(r.env.GOOD, "ok")
})

test("invalid: missing .env file fails open and registers the hook", () => {
  const r = runPlugin(null, { keys: ["GEMINI_API_KEY"] })
  assert.equal(r.hooked, true)
  assert.equal(r.env.GEMINI_API_KEY, null)
})

test("invalid: .env as a directory fails open and registers the hook", () => {
  const r = runPlugin("DIR", { keys: ["GEMINI_API_KEY"] })
  assert.equal(r.hooked, true)
  assert.equal(r.env.GEMINI_API_KEY, null)
})

// --- Reload (second setup in same process) --------------------------------

test("reload: changed .env values apply on second setup in the same process", () => {
  const r = runPlugin("SKILL_ROUTER_MODE=auto\nGEMINI_API_KEY=k1\n", {
    secondEnvContent: "SKILL_ROUTER_MODE=controlled\nGEMINI_API_KEY=k2\n",
    keys: ["SKILL_ROUTER_MODE", "GEMINI_API_KEY"],
  })
  assert.equal(r.env.SKILL_ROUTER_MODE, "auto")
  assert.equal(r.env2.SKILL_ROUTER_MODE, "controlled")
  assert.equal(r.env2.GEMINI_API_KEY, "k2")
})

test("reload: real process environment still wins over changed file values", () => {
  const r = runPlugin("SKILL_ROUTER_MODE=controlled\n", {
    preset: { SKILL_ROUTER_MODE: "auto" },
    secondEnvContent: "SKILL_ROUTER_MODE=controlled\n",
    keys: ["SKILL_ROUTER_MODE"],
  })
  assert.equal(r.env.SKILL_ROUTER_MODE, "auto")
  assert.equal(r.env2.SKILL_ROUTER_MODE, "auto")
})

test("reload: a key removed from .env is unset on second setup", () => {
  const r = runPlugin("SKILL_ROUTER_MODE=controlled\nGEMINI_API_KEY=k1\n", {
    secondEnvContent: "GEMINI_API_KEY=k1\n",
    keys: ["SKILL_ROUTER_MODE", "GEMINI_API_KEY"],
  })
  assert.equal(r.env.SKILL_ROUTER_MODE, "controlled")
  assert.equal(r.env2.SKILL_ROUTER_MODE, null)
  assert.equal(r.env2.GEMINI_API_KEY, "k1")
})

// --- Scale ----------------------------------------------------------------

test("scale: 10000-line file loads first, middle, and last values fast", () => {
  const lines = ["FIRST=1"]
  for (let i = 0; i < 10000; i++) lines.push(`FILLER_${i}=value_${i}`)
  lines.push("LAST=last")
  const r = runPlugin(lines.join("\n") + "\n", {
    keys: ["FIRST", "FILLER_0", "FILLER_5000", "FILLER_9999", "LAST"],
  })
  assert.equal(r.env.FIRST, "1")
  assert.equal(r.env.FILLER_0, "value_0")
  assert.equal(r.env.FILLER_5000, "value_5000")
  assert.equal(r.env.FILLER_9999, "value_9999")
  assert.equal(r.env.LAST, "last")
  assert.ok(r.elapsedMs < 5000, `loader took ${r.elapsedMs}ms for 10000 lines`)
})

test("scale: a 100000-character value is preserved intact", () => {
  const big = "a".repeat(99999) + "b"
  const r = runPlugin(`LONG=${big}\n`, { keys: ["LONG"] })
  assert.equal(r.env.LONG.length, 100000)
  assert.equal(r.env.LONG.endsWith("b"), true)
})
