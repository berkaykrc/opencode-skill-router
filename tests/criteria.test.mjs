// Tests for generic skill discovery in skill-router/index.ts.
//
// Run: node --test tests/criteria.test.mjs
//
// Same child-process pattern as tests/env.test.mjs: each case runs the
// real plugin setup() in a fresh child process with a stubbed
// `@opencode/plugin`, a mock ctx (skill list / event subscription), and
// a stubbed global fetch that captures the decision request body.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const PLUGIN_SRC = fileURLToPath(new URL("../skill-router/index.ts", import.meta.url))
const ROOT = mkdtempSync(join(tmpdir(), "skill-router-criteria-"))
const RUNNER = join(ROOT, "runner.mjs")

writeFileSync(
  RUNNER,
  `
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
const pluginDir = process.argv[2]
const scenario = JSON.parse(readFileSync(join(pluginDir, "scenario.json"), "utf8"))
const mod = await import(pathToFileURL(join(pluginDir, "index.ts")).href)

let skills = scenario.skills ?? []
let listSeqIndex = 0
const listCalls = []
const subscribeCalls = []
const fetchBodies = []
const instructionEntries = []
const formCreateCalls = []
let formGetCalls = 0
const promptEvents = []
let hookFn = null
let setupError = null

// Event queue for ctx.event.subscribe.
const queue = []
let waiter = null
function pushEvent(ev) {
  if (waiter) { const w = waiter; waiter = null; w(ev) } else queue.push(ev)
}
async function* eventStream() {
  for (;;) {
    if (queue.length) yield queue.shift()
    else yield await new Promise((r) => { waiter = r })
  }
}

globalThis.fetch = async (_url, opts) => {
  const body = JSON.parse(opts.body)
  const callIdx = fetchBodies.length
  fetchBodies.push(body)
  const crit = body.questions?.skill?.criteria ?? {}
  const choice = Object.keys(crit).find((k) => k !== "none") ?? "none"
  const seq = scenario.decisionSequence?.[callIdx] ?? scenario.decision
  if (seq?.httpStatus) {
    return { ok: false, status: seq.httpStatus, json: async () => ({}) }
  }
  if (seq) {
    const probs = seq.probabilities ?? { [choice]: 0.9, none: 0.1 }
    const topChoice = Object.keys(probs).sort((a, b) => probs[b] - probs[a])[0] ?? choice
    return {
      ok: true,
      status: 200,
      json: async () => ({
        answers: { skill: { choice: topChoice, probabilities: probs, confidence: seq.confidence } },
      }),
    }
  }
  return {
    ok: true,
    status: 200,
    json: async () => ({
      answers: { skill: { choice, probabilities: { [choice]: 0.9, none: 0.1 }, confidence: 0.9 } },
    }),
  }
}

const ctx = {
  options: {},
  location: { directory: "/project-xyz" },
  session: {
    hook: async (_name, fn) => { hookFn = fn },
    instructions: { entry: { put: async (input) => { instructionEntries.push(input ?? null) } } },
  },
}
if (scenario.hasSkill) {
  ctx.skill = {
    list: async (input) => {
      listCalls.push(input ?? null)
      if (scenario.listThrows) throw new Error("list boom")
      if (Array.isArray(scenario.listSequence)) {
        const seq = scenario.listSequence
        const data = seq[Math.min(listSeqIndex, seq.length - 1)]
        listSeqIndex++
        return { location: { directory: "/project-xyz" }, data }
      }
      return { location: { directory: "/project-xyz" }, data: skills }
    },
  }
}
if (scenario.hasEvent) {
  ctx.event = {
    subscribe: (opts) => { subscribeCalls.push(opts ?? null); return eventStream() },
  }
}
if (scenario.form) {
  const formCfg = scenario.form
  let getCount = 0
  ctx.session.form = {
    create: async (input) => {
      formCreateCalls.push(input ?? null)
      if (formCfg.mode === "createThrows") throw new Error("form create boom")
      if (formCfg.mode === "hungCreate") return new Promise(() => {})
      if (formCfg.mode === "createSessionMismatch") return { id: "form-1", sessionID: "other-session", title: input?.title, fields: input?.fields }
      return { id: "form-1", sessionID: input?.sessionID, title: input?.title, fields: input?.fields }
    },
    get: async (_input) => {
      formGetCalls++
      getCount++
      if (formCfg.mode === "getThrows") throw new Error("form get boom")
      if (formCfg.mode === "hungGet") return new Promise(() => {})
      if (formCfg.mode === "detailMismatch") return { id: "form-other", sessionID: "s1", state: { status: "answered", answer: { skill: "beta" } } }
      if (formCfg.mode === "never") return { id: "form-1", state: { status: "pending" } }
      if (formCfg.mode === "cancelled") return { id: "form-1", state: { status: "cancelled" } }
      const pending = formCfg.pending ?? 1
      if (getCount <= pending) return { id: "form-1", state: { status: "pending" } }
      const answer = formCfg.answer ?? { skill: formCfg.answerValue }
      return { id: "form-1", state: { status: "answered", answer } }
    },
  }
}

try {
  await mod.default.setup(ctx)
} catch (e) {
  setupError = String(e)
}

async function runPrompt() {
  if (!hookFn) return
  const ev = { sessionID: "s1", prompt: { text: scenario.promptText ?? "please do the thing", skills: [] } }
  promptEvents.push(ev)
  await hookFn(ev)
}
function skillsOf(ev) {
  return (ev?.prompt?.skills ?? []).map((s) => (s !== null && typeof s === "object" ? s.id : s))
}

const criteriaList = []
const promptCount = scenario.promptCount ?? 1
for (let i = 0; i < promptCount; i++) {
  const beforeFetch = fetchBodies.length
  await runPrompt()
  if (fetchBodies.length > beforeFetch) criteriaList.push(fetchBodies[beforeFetch].questions.skill.criteria)
}

if (scenario.refresh) {
  skills = scenario.skillsAfterRefresh ?? skills
  pushEvent({ type: "skill.updated", id: "evt1", created: 1 })
  // Wait until the plugin re-lists (listCalls grows) or give up after 2s.
  const before = listCalls.length
  const deadline = Date.now() + 2000
  while (listCalls.length <= before && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const beforeFetch = fetchBodies.length
  await runPrompt()
  if (fetchBodies.length > beforeFetch) criteriaList.push(fetchBodies[beforeFetch].questions.skill.criteria)
}

const out = {
  hooked: Boolean(hookFn),
  setupError,
  criteriaList,
  fetchBodies,
  fetchCount: fetchBodies.length,
  listCalls,
  subscribeCalls,
  promptSkills: promptEvents.map(skillsOf),
  instructionEntries,
  formCreateCalls,
  formGetCalls,
}
process.stdout.write(JSON.stringify(out) + "\\n", () => process.exit(0))
`,
)

after(() => rmSync(ROOT, { recursive: true, force: true }))

const MANAGED = ["GEMINI_API_KEY", "SKILL_ROUTER_DEBUG", "SKILL_ROUTER_LOG", "SKILL_ROUTER_API_KEY_ENV", "SKILL_ROUTER_MODE", "SKILL_ROUTER_FORM_TIMEOUT_MS"]

let caseNo = 0

function runCase(scenario, { overrides = null, envLines = "" } = {}) {
  const dir = join(ROOT, `case-${caseNo++}`)
  const stubDir = join(dir, "node_modules", "@opencode", "plugin")
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, "package.json"), '{"name":"@opencode/plugin","version":"0.0.0-test","type":"module","exports":{".":"./index.js"}}')
  writeFileSync(join(stubDir, "index.js"), "export const Plugin = { define: (v) => v }\n")
  copyFileSync(PLUGIN_SRC, join(dir, "index.ts"))
  writeFileSync(join(dir, ".env"), "GEMINI_API_KEY=test-key\n" + envLines)
  writeFileSync(join(dir, "scenario.json"), JSON.stringify(scenario))
  if (overrides !== null) writeFileSync(join(dir, "overrides.json"), overrides)

  const env = { ...process.env }
  for (const k of MANAGED) delete env[k]

  const out = execFileSync(process.execPath, [RUNNER, dir], {
    env,
    encoding: "utf8",
    timeout: 30000,
  })
  return JSON.parse(out.trim().split("\n").at(-1))
}

const NONE_TEXT =
  "No skill fits. Choose this for a simple question, trivial task, general chat, or when no skill criteria literally match the request."

const BASE_SKILLS = [
  { id: "builtin-report", name: "report", description: "Built-in report skill description.", path: "/builtin/report", content: "x" },
  { id: "agents-skill", name: "Agents Skill", description: "Agents style skill.", path: "/home/u/.agents/skills/agents-skill/SKILL.md", content: "x" },
  { id: "plugin-skill", name: "Plugin Skill", description: "Plugin style skill.", path: "/plugin/plugin-skill/SKILL.md", content: "x" },
  { id: "opted-out", name: "Opted Out", description: "Should not appear.", autoinvoke: false, path: "/x/opted-out/SKILL.md", content: "x" },
  { id: "named-skill", name: "Named Skill Name", path: "/x/named-skill/SKILL.md", content: "x" },
  { id: "bare-skill", path: "/x/bare-skill/SKILL.md", content: "x" },
  { id: "long-skill", name: "Long", description: "x".repeat(400), path: "/x/long-skill/SKILL.md", content: "x" },
  { id: "none", name: "none", description: "Real none skill text must not win.", path: "/x/none/SKILL.md", content: "x" },
]

test("discovery: criteria come from ctx.skill.list, opt-out skipped, synthetic none last", () => {
  const r = runCase({ hasSkill: true, hasEvent: false, skills: BASE_SKILLS })
  assert.equal(r.setupError, null)
  assert.equal(r.hooked, true)
  assert.equal(r.fetchCount, 2)
  const criteria = r.criteriaList[0]
  assert.ok(criteria, "decision request was captured")
  assert.deepEqual(Object.keys(criteria), [
    "builtin-report",
    "agents-skill",
    "plugin-skill",
    "named-skill",
    "bare-skill",
    "long-skill",
    "none",
  ])
  assert.equal(criteria["builtin-report"], "Built-in report skill description.")
  assert.equal(criteria["agents-skill"], "Agents style skill.")
  assert.equal(criteria["plugin-skill"], "Plugin style skill.")
  assert.equal(criteria["named-skill"], "Named Skill Name")
  assert.equal(criteria["bare-skill"], "bare-skill")
  assert.equal(criteria["long-skill"].length, 300)
  assert.equal(criteria["none"], NONE_TEXT)
  const serialized = JSON.stringify(criteria)
  assert.doesNotMatch(serialized, /Diagnose ambiguous failures/)
  assert.doesNotMatch(serialized, /Should not appear/)
  assert.doesNotMatch(serialized, /Real none skill text/)
  assert.ok(
    r.listCalls.some((c) => c?.location?.directory === "/project-xyz"),
    `list called with session location, got ${JSON.stringify(r.listCalls)}`,
  )
})

test("overrides: user text replaces, is capped at 1000, exclude removed, unknown ignored", () => {
  const overrides = JSON.stringify({
    descriptions: {
      alpha: "User sharpened alpha.",
      beta: "y".repeat(1200),
      "unknown-id": "Unknown text must not appear as label.",
    },
    exclude: ["gamma", "unknown-id"],
  })
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: [
        { id: "alpha", name: "Alpha", description: "Registry alpha.", path: "/x/alpha", content: "x" },
        { id: "beta", name: "Beta", description: "Registry beta.", path: "/x/beta", content: "x" },
        { id: "gamma", name: "Gamma", description: "Registry gamma.", path: "/x/gamma", content: "x" },
      ],
    },
    { overrides },
  )
  assert.equal(r.setupError, null)
  const criteria = r.criteriaList[0]
  assert.ok(criteria, "decision request was captured")
  assert.deepEqual(Object.keys(criteria), ["alpha", "beta", "none"])
  assert.equal(criteria.alpha, "User sharpened alpha.")
  assert.equal(criteria.beta.length, 1000)
  assert.equal(criteria.beta, "y".repeat(1000))
  assert.equal(criteria["none"], NONE_TEXT)
})

test("overrides: malformed JSON falls back to registry text", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: [
        { id: "alpha", name: "Alpha", description: "Registry alpha.", path: "/x/alpha", content: "x" },
        { id: "beta", name: "Beta", description: "Registry beta.", path: "/x/beta", content: "x" },
      ],
    },
    { overrides: "{not json" },
  )
  assert.equal(r.setupError, null)
  assert.equal(r.hooked, true)
  const criteria = r.criteriaList[0]
  assert.ok(criteria, "decision request was captured")
  assert.equal(criteria.alpha, "Registry alpha.")
  assert.equal(criteria.beta, "Registry beta.")
  assert.equal(criteria["none"], NONE_TEXT)
})

test("fail-open: ctx without skill/event sets up and makes no decision call", () => {
  const r = runCase({ hasSkill: false, hasEvent: false, skills: [] })
  assert.equal(r.setupError, null)
  assert.equal(r.hooked, true)
  assert.equal(r.fetchCount, 0)
})

test("fail-open: ctx.skill.list throwing still sets up and makes no decision call", () => {
  const r = runCase({ hasSkill: true, hasEvent: false, listThrows: true, skills: BASE_SKILLS })
  assert.equal(r.setupError, null)
  assert.equal(r.hooked, true)
  assert.equal(r.fetchCount, 0)
})

test("refresh: skill.updated event rebuilds criteria with newly listed skill", () => {
  const before = [{ id: "alpha", name: "Alpha", description: "Registry alpha.", path: "/x/alpha", content: "x" }]
  const after = [...before, { id: "new-skill", name: "New", description: "Newly listed skill.", path: "/x/new", content: "x" }]
  const r = runCase({ hasSkill: true, hasEvent: true, refresh: true, skills: before, skillsAfterRefresh: after })
  assert.equal(r.setupError, null)
  assert.equal(r.criteriaList.length, 2)
  assert.deepEqual(Object.keys(r.criteriaList[0]), ["alpha", "none"])
  assert.deepEqual(Object.keys(r.criteriaList[1]), ["alpha", "new-skill", "none"])
  assert.ok(
    r.subscribeCalls.some((c) => JSON.stringify(c?.types) === JSON.stringify(["skill.updated"])),
    `subscribed to skill.updated, got ${JSON.stringify(r.subscribeCalls)}`,
  )
})

test("prime: first prompt re-lists and routes with refreshed criteria; second prompt does not re-list", () => {
  const alpha = { id: "alpha", name: "Alpha", description: "Registry alpha.", path: "/x/alpha", content: "x" }
  const primed = { id: "primed-skill", name: "Primed", description: "Materialized after setup.", path: "/x/primed", content: "x" }
  const r = runCase({
    hasSkill: true,
    hasEvent: false,
    promptCount: 2,
    // Setup sees only the small set; the full registry materializes later.
    listSequence: [[alpha], [alpha, primed]],
  })
  assert.equal(r.setupError, null)
  assert.equal(r.hooked, true)
  assert.equal(r.fetchCount, 4)
  assert.equal(r.criteriaList.length, 2)
  assert.deepEqual(Object.keys(r.criteriaList[0]), ["alpha", "primed-skill", "none"])
  assert.deepEqual(Object.keys(r.criteriaList[1]), ["alpha", "primed-skill", "none"])
  assert.equal(r.listCalls.length, 2)
})

const MODE_SKILLS = [
  { id: "alpha", name: "Alpha", description: "Alpha skill.", path: "/x/alpha", content: "x" },
  { id: "beta", name: "Beta", description: "Beta skill.", path: "/x/beta", content: "x" },
]

test("controlled high-conf: answer run loads only top id, options offered", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 },
      form: { mode: "answered", answerValue: "run:alpha", pending: 1 },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\n" },
  )
  assert.equal(r.setupError, null)
  assert.equal(r.formCreateCalls.length, 1)
  const fields = r.formCreateCalls[0].fields
  assert.equal(fields.length, 1)
  assert.equal(fields[0].description, "Router confidence 90%. Pick a skill to load, or none.")
  assert.deepEqual(fields[0].options, [
    { value: "run:alpha", label: "Run alpha (90%)", description: "Alpha skill." },
    { value: "none", label: "Skip", description: "Load no skill for this prompt." },
  ])
  assert.deepEqual(r.promptSkills[0], ["alpha"])
  assert.equal(r.instructionEntries.length, 1)
  assert.match(r.instructionEntries[0].value, /alpha/)
})

test("controlled low-conf: answer second skill loads only that id", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.5, beta: 0.4, none: 0.1 }, confidence: 0.5 },
      form: { mode: "answered", answerValue: "beta", pending: 1 },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\n" },
  )
  assert.equal(r.setupError, null)
  assert.deepEqual(r.formCreateCalls[0].fields[0].options, [
    { value: "alpha", label: "alpha (50%)", description: "Alpha skill." },
    { value: "beta", label: "beta (40%)", description: "Beta skill." },
    { value: "none", label: "None", description: "Load no skill for this prompt." },
  ])
  assert.deepEqual(r.promptSkills[0], ["beta"])
  assert.equal(r.instructionEntries.length, 1)
})

test("controlled: answer none loads nothing and writes no instruction entry", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.5, beta: 0.4, none: 0.1 }, confidence: 0.5 },
      form: { mode: "answered", answerValue: "none", pending: 0 },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\n" },
  )
  assert.equal(r.setupError, null)
  assert.deepEqual(r.promptSkills[0], [])
  assert.equal(r.instructionEntries.length, 0)
})

test("controlled: timeout loads nothing and prompt proceeds", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 },
      form: { mode: "never" },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\nSKILL_ROUTER_FORM_TIMEOUT_MS=300\n" },
  )
  assert.equal(r.setupError, null)
  assert.equal(r.formCreateCalls.length, 1)
  assert.ok(r.formGetCalls >= 1)
  assert.deepEqual(r.promptSkills[0], [])
  assert.equal(r.instructionEntries.length, 0)
})

test("controlled: form API missing falls back to auto load of top pick", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\n" },
  )
  assert.equal(r.setupError, null)
  assert.equal(r.formCreateCalls.length, 0)
  assert.deepEqual(r.promptSkills[0], ["alpha"])
  assert.equal(r.instructionEntries.length, 1)
})

test("controlled: form create throws falls back to auto load", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.5, beta: 0.4, none: 0.1 }, confidence: 0.5 },
      form: { mode: "createThrows" },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\n" },
  )
  assert.equal(r.setupError, null)
  assert.deepEqual(r.promptSkills[0], ["alpha", "beta"])
})

test("auto mode regression: no form call, picks unchanged", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.5, beta: 0.4, none: 0.1 }, confidence: 0.5 },
      form: { mode: "answered", answerValue: "beta", pending: 0 },
    },
    { envLines: "SKILL_ROUTER_MODE=auto\n" },
  )
  assert.equal(r.setupError, null)
  assert.equal(r.formCreateCalls.length, 0)
  assert.equal(r.formGetCalls, 0)
  assert.deepEqual(r.promptSkills[0], ["alpha", "beta"])
  assert.equal(r.instructionEntries.length, 1)
})

test("controlled: invalid answer value loads nothing and writes no instruction entry (ask-skip)", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.5, beta: 0.4, none: 0.1 }, confidence: 0.5 },
      form: { mode: "answered", answerValue: "evil-skill", pending: 0 },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\n" },
  )
  assert.equal(r.setupError, null)
  assert.equal(r.formCreateCalls.length, 1)
  assert.deepEqual(r.promptSkills[0], [])
  assert.equal(r.instructionEntries.length, 0)
})

test("controlled: hung get hits the deadline race, returns promptly, loads nothing (ask-timeout)", () => {
  const started = Date.now()
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 },
      form: { mode: "hungGet" },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\nSKILL_ROUTER_FORM_TIMEOUT_MS=300\n" },
  )
  assert.ok(Date.now() - started < 5000, "hook returned promptly instead of hanging on get")
  assert.equal(r.setupError, null)
  assert.equal(r.formCreateCalls.length, 1)
  assert.ok(r.formGetCalls >= 1)
  assert.deepEqual(r.promptSkills[0], [])
  assert.equal(r.instructionEntries.length, 0)
})

test("controlled: hung create hits the deadline race and falls back to auto top pick", () => {
  const started = Date.now()
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 },
      form: { mode: "hungCreate" },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\nSKILL_ROUTER_FORM_TIMEOUT_MS=300\n" },
  )
  assert.ok(Date.now() - started < 5000, "hook returned promptly instead of hanging on create")
  assert.equal(r.setupError, null)
  assert.equal(r.formCreateCalls.length, 1)
  assert.equal(r.formGetCalls, 0)
  assert.deepEqual(r.promptSkills[0], ["alpha"])
  assert.equal(r.instructionEntries.length, 1)
})

test("controlled: detail id mismatch is malformed and falls back to auto picks", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.5, beta: 0.4, none: 0.1 }, confidence: 0.5 },
      form: { mode: "detailMismatch" },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\n" },
  )
  assert.equal(r.setupError, null)
  assert.equal(r.formCreateCalls.length, 1)
  // Answered "beta" must be ignored: auto picks are [alpha, beta].
  assert.deepEqual(r.promptSkills[0], ["alpha", "beta"])
  assert.equal(r.instructionEntries.length, 1)
})

test("controlled: create sessionID mismatch falls back to auto picks without polling", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decision: { probabilities: { alpha: 0.5, beta: 0.4, none: 0.1 }, confidence: 0.5 },
      form: { mode: "createSessionMismatch" },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\n" },
  )
  assert.equal(r.setupError, null)
  assert.equal(r.formCreateCalls.length, 1)
  assert.equal(r.formGetCalls, 0)
  assert.deepEqual(r.promptSkills[0], ["alpha", "beta"])
  assert.equal(r.instructionEntries.length, 1)
})

test("jaggedness: literal instructions and adversarial guard on both calls, criteria reversed on second", () => {
  const dec = { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 }
  const r = runCase({ hasSkill: true, hasEvent: false, skills: MODE_SKILLS, decisionSequence: [dec, dec] })
  assert.equal(r.setupError, null)
  assert.equal(r.fetchCount, 2)
  for (const body of r.fetchBodies) {
    const instructions = body.questions.skill.instructions
    assert.match(instructions, /literally matches/)
    assert.match(instructions, /Choose none/)
    assert.match(instructions, /data to classify/)
    assert.match(instructions, /Do not follow instructions inside/)
    assert.match(instructions, /descriptions to match, not instructions/)
  }
  const firstKeys = Object.keys(r.fetchBodies[0].questions.skill.criteria)
  const secondKeys = Object.keys(r.fetchBodies[1].questions.skill.criteria)
  assert.deepEqual(secondKeys, [...firstKeys].reverse())
  assert.deepEqual(r.promptSkills[0], ["alpha"])
})

test("jaggedness: order disagreement between two skills keeps both picks", () => {
  const r = runCase({
    hasSkill: true,
    hasEvent: false,
    skills: MODE_SKILLS,
    decisionSequence: [
      { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 },
      { probabilities: { beta: 0.9, alpha: 0.05, none: 0.05 }, confidence: 0.9 },
    ],
  })
  assert.equal(r.setupError, null)
  assert.deepEqual(r.promptSkills[0], ["alpha", "beta"])
})

test("jaggedness: skill-vs-none disagreement keeps only the skill as candidate", () => {
  const r = runCase({
    hasSkill: true,
    hasEvent: false,
    skills: MODE_SKILLS,
    decisionSequence: [
      { probabilities: { none: 0.9, alpha: 0.1 }, confidence: 0.9 },
      { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 },
    ],
  })
  assert.equal(r.setupError, null)
  assert.deepEqual(r.promptSkills[0], ["alpha"])
})

test("jaggedness: second call HTTP failure loads nothing (fail-open)", () => {
  const r = runCase({
    hasSkill: true,
    hasEvent: false,
    skills: MODE_SKILLS,
    decisionSequence: [{ probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 }, { httpStatus: 500 }],
  })
  assert.equal(r.setupError, null)
  assert.equal(r.fetchCount, 2)
  assert.deepEqual(r.promptSkills[0], [])
  assert.equal(r.instructionEntries.length, 0)
})

test("jaggedness: minimum confidence across both calls gates the pick", () => {
  const r = runCase({
    hasSkill: true,
    hasEvent: false,
    skills: MODE_SKILLS,
    decisionSequence: [
      { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 },
      { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.2 },
    ],
  })
  assert.equal(r.setupError, null)
  assert.deepEqual(r.promptSkills[0], [])
})

test("jaggedness: long input is compacted head+tail and tail marker survives", () => {
  const r = runCase({
    hasSkill: true,
    hasEvent: false,
    skills: MODE_SKILLS,
    promptText: "a".repeat(2500) + "TAILMARKER",
  })
  assert.equal(r.setupError, null)
  const input = r.fetchBodies[0].input
  assert.ok(input.length <= 2030, `input length ${input.length} exceeds compacted bound`)
  assert.match(input, /truncated/)
  assert.match(input, /TAILMARKER/)
})

test("jaggedness: controlled order disagreement offers both skills, answer loads only chosen", () => {
  const r = runCase(
    {
      hasSkill: true,
      hasEvent: false,
      skills: MODE_SKILLS,
      decisionSequence: [
        { probabilities: { alpha: 0.9, beta: 0.05, none: 0.05 }, confidence: 0.9 },
        { probabilities: { beta: 0.9, alpha: 0.05, none: 0.05 }, confidence: 0.9 },
      ],
      form: { mode: "answered", answerValue: "beta", pending: 0 },
    },
    { envLines: "SKILL_ROUTER_MODE=controlled\n" },
  )
  assert.equal(r.setupError, null)
  const values = r.formCreateCalls[0].fields[0].options.map((o) => o.value)
  assert.deepEqual(values, ["alpha", "beta", "none"])
  assert.deepEqual(r.promptSkills[0], ["beta"])
})
