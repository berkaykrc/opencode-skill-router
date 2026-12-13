// Tests for the TUI part in skill-router/tui.tsx (toast + status slot +
// controlled-mode custom dialog).
//
// Run: node --test tests/tui.test.mjs   (Node with TypeScript stripping)
//
// Each case runs the real plugin `setup()` in a fresh child process with a
// stubbed `@opencode/plugin/tui` module and a fake TUI context that captures
// the `data.on` handler, `toast.show` calls, the slot claims, the dialog
// show/set/clear calls, and the keymap layers.
//
// Node cannot import `.tsx` files (unknown extension) and its type-stripping
// cannot parse JSX, while the real TUI host compiles JSX itself. So the
// child copy is written as `tui.ts` with each `<text>...</text>` JSX
// element lowered to its inner expression (a string). The handler, storage,
// toast, and slot-registration logic under test is the production code
// unchanged. A parent-side assertion below fails if the production file
// stops using a `<text>` JSX element, so the lowering cannot silently drift.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const TUI_SRC = fileURLToPath(new URL("../skill-router/tui.tsx", import.meta.url))
const ROOT = mkdtempSync(join(tmpdir(), "skill-router-tui-tests-"))
const RUNNER = join(ROOT, "runner.mjs")

writeFileSync(
  RUNNER,
  `
import { join } from "node:path"
import { pathToFileURL } from "node:url"
const [pluginDir] = process.argv.slice(2)
const mod = await import(pathToFileURL(join(pluginDir, "tui.ts")).href)

const toasts = []
const handlers = {}
let storeRef = null
let handler = null
let handlerType = null
let inboxHandlerType = null
let unsubscribed = false
let inboxUnsubscribed = false
const slotClaims = []
let slotUnregistered = false
let panelUnregistered = false
let formHandlerType = null
let formUnsubscribed = false
const formReplies = []
const formCancels = []
const selectCalls = []
const dialogSetCalls = []
const attentionCalls = []
const selectResults = ["run:opencode", undefined, undefined]
const dialogShowCalls = []
const dialogClearCalls = []
const dialogShowResults = [true, true, true, false]
let dialogRenderFn = null
let dialogOnCloseFn = null
const keymapLayers = []

const context = {
  storage: {
    memory: (key, options) => {
      const data = { ...options.initial }
      if (key === "last-skill") storeRef = data
      return [data, (mutation) => mutation(data)]
    },
  },
  data: {
    on: (type, h) => {
      handlers[type] = h
      if (type === "session.skill.activated") { handlerType = type; handler = h }
      if (type === "session.inbox.enqueued") inboxHandlerType = type
      if (type === "form.created") formHandlerType = type
      return () => {
        if (type === "session.skill.activated") unsubscribed = true
        if (type === "session.inbox.enqueued") inboxUnsubscribed = true
        if (type === "form.created") formUnsubscribed = true
      }
    },
    session: {
      form: {
        reply: async (input) => { formReplies.push(input) },
        cancel: async (input) => { formCancels.push(input) },
        sync: async () => {},
        list: () => [],
        invalidate: () => {},
      },
    },
  },
  attention: {
    notify: async (options) => { attentionCalls.push(options); return { ok: true, notification: true, sound: true } },
  },
  theme: { text: { base: "#base", muted: "#muted", selection: "#selection" }, background: { selection: "#bgselection" } },
  ui: {
    toast: { show: (options) => toasts.push(options) },
    dialog: {
      select: async (options) => {
        selectCalls.push(options)
        return selectResults.length > 0 ? selectResults.shift() : undefined
      },
      set: (options) => { dialogSetCalls.push(options) },
      show: (render, onClose) => {
        const ok = dialogShowResults.length > 0 ? dialogShowResults.shift() : true
        dialogShowCalls.push(ok)
        if (!ok) throw new Error("dialog show failed")
        dialogRenderFn = render
        dialogOnCloseFn = onClose ?? null
      },
      clear: () => {
        dialogClearCalls.push("clear")
        const cb = dialogOnCloseFn
        dialogRenderFn = null
        dialogOnCloseFn = null
        if (cb) cb()
      },
    },
    slot: (claim) => {
      slotClaims.push(claim)
      return () => {
        if (claim.append === "prompt.footer.status") slotUnregistered = true
        if (claim.append === "session.panel") panelUnregistered = true
      }
    },
  },
  keymap: {
    layer: (factory) => { keymapLayers.push(factory()) },
  },
}

const cleanup = await mod.default.setup(context)

const footerClaim = slotClaims.find((claim) => claim.append === "prompt.footer.status") ?? null
const render = (input) => (footerClaim ? String(footerClaim.render(input) ?? "") : null)
const renderDialog = () => {
  if (!dialogRenderFn) return null
  const value = dialogRenderFn()
  if (Array.isArray(value)) return value.flat(Infinity).join("\\n")
  return String(value ?? "")
}
const closeDialogExternally = () => {
  const cb = dialogOnCloseFn
  dialogRenderFn = null
  dialogOnCloseFn = null
  if (cb) cb()
}
const pressKey = (bind) => {
  const layer = keymapLayers.at(-1)
  const command = layer?.commands?.find((item) => item.bind === bind)
  if (command) command.run()
  return Boolean(command)
}
const before = render({ sessionID: "s1", mode: "normal", showDetails: false })

let malformedError = null
let malformedToasts = null
let malformedStore = null
if (handler) {
  const toastCountBefore = toasts.length
  try {
    handler({ type: "session.skill.activated" })
    handler({ type: "session.skill.activated", data: { sessionID: "s1" } })
    handler({ type: "session.skill.activated", data: { sessionID: "s1", id: "" } })
    handler({ type: "session.skill.activated", data: { id: "some-skill" } })
    handler({ type: "session.skill.activated", data: { sessionID: "", id: "some-skill" } })
    handler({ type: "session.skill.activated", data: { sessionID: "s1", id: 42 } })
  } catch (e) {
    malformedError = String(e)
  }
  malformedToasts = toasts.slice(toastCountBefore)
  malformedStore = storeRef ? { ...storeRef } : null
}

if (handler) {
  handler({
    type: "session.skill.activated",
    data: { sessionID: "s1", id: "systematic-debugging", name: "Systematic Debugging", text: "..." },
  })
}

const afterS1 = render({ sessionID: "s1", mode: "normal", showDetails: false })
const afterOther = render({ sessionID: "s2", mode: "normal", showDetails: false })
const afterNone = render({ mode: "normal", showDetails: false })
const activatedToastCount = toasts.length

const inboxHandler = handlers["session.inbox.enqueued"]
let inboxToasts = null
let inboxAfterValid = null
let inboxAfterWrongType = null
let inboxAfterEmpty = null
let inboxAfterDup = null
let inboxMalformedError = null
if (inboxHandler) {
  const base = toasts.length
  const renderS1 = () => render({ sessionID: "s1", mode: "normal", showDetails: false })
  const valid = () => inboxHandler({ type: "session.inbox.enqueued", data: { sessionID: "s1", inboxID: "m1", item: { type: "user", payload: { text: "x", skills: [{ id: "caveman" }, { id: "opencode" }] } } } })
  try {
    valid()
    inboxAfterValid = renderS1()
    inboxHandler({ type: "session.inbox.enqueued", data: { sessionID: "s1", inboxID: "m2", item: { type: "synthetic", payload: { text: "s", skills: [{ id: "other" }] } } } })
    inboxAfterWrongType = renderS1()
    inboxHandler({ type: "session.inbox.enqueued", data: { sessionID: "s1", inboxID: "m3", item: { type: "user", payload: { text: "y", skills: [] } } } })
    inboxAfterEmpty = renderS1()
    inboxHandler({ type: "session.inbox.enqueued", data: { item: { type: "user", payload: { skills: [{ id: "other" }] } } } })
    valid()
    inboxAfterDup = renderS1()
  } catch (e) {
    inboxMalformedError = String(e)
  }
  inboxToasts = toasts.slice(base)
}

const formHandler = handlers["form.created"]
let formError = null
let formSelectAfterMalformed = null
let formSelectAfterDuplicate = null
const flushForm = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 5)) }
const frm1 = { id: "frm_1", sessionID: "s1", title: "Skill router", fields: [{ key: "skill", type: "string", required: true, options: [{ value: "run:opencode", label: "Run opencode (99%)", description: "OpenCode itself: config, agents, MCP, skills." }, { value: "none", label: "Skip", description: "Load no skill for this prompt." }] }] }
if (formHandler) {
  try {
    formHandler({ type: "form.created" })
    formHandler({ type: "form.created", data: {} })
    formHandler({ type: "form.created", data: { form: { id: "frm_x", sessionID: "s1", title: "Other", fields: [{ key: "skill", type: "string", options: [{ value: "a", label: "A" }] }] } } })
    formHandler({ type: "form.created", data: { form: { id: "", sessionID: "s1", title: "Skill router", fields: [{ key: "skill", type: "string", options: [{ value: "a", label: "A" }] }] } } })
    formHandler({ type: "form.created", data: { form: { id: "frm_x", sessionID: "s1", title: "Skill router", fields: [{ key: "other", type: "string", options: [{ value: "a", label: "A" }] }] } } })
    formHandler({ type: "form.created", data: { form: { id: "frm_x", sessionID: "s1", title: "Skill router", fields: [{ key: "skill", type: "string", options: [] }] } } })
    formSelectAfterMalformed = selectCalls.length
    formHandler({ type: "form.created", data: { form: frm1 } })
    formHandler({ type: "form.created", data: { form: frm1 } })
    formSelectAfterDuplicate = selectCalls.length
    await flushForm()
    formHandler({ type: "form.created", data: { form: { id: "frm_2", sessionID: "s1", title: "Skill router", fields: [{ key: "skill", type: "string", required: true, options: [{ value: "alpha", label: "alpha" }, { value: "none", label: "None" }] }] } } })
    await flushForm()
    formHandler({ type: "form.created", data: { form: { id: "frm_3", sessionID: "s1", title: "Skill router", fields: [{ key: "skill", type: "string", required: true, options: [{ value: "gamma", label: "gamma (60%)", description: "Gamma skill." }, { value: "none", label: "None" }] }] } } })
    await flushForm()
  } catch (e) {
    formError = String(e)
  }
}

let cleanupType = typeof cleanup
if (typeof cleanup === "function") await cleanup()

console.log(JSON.stringify({
  handlerType,
  toasts,
  slotAppend: footerClaim ? (footerClaim.append ?? null) : null,
  hasRender: footerClaim ? typeof footerClaim.render : null,
  panelSlotAppend: slotClaims.some((claim) => claim.append === "session.panel"),
  before,
  malformedError,
  malformedToasts,
  malformedStore,
  afterS1,
  afterOther,
  afterNone,
  cleanupType,
  unsubscribed,
  slotUnregistered,
  panelUnregistered,
  dialogShowCalls,
  dialogClearCalls,
  dialogSetCalls,
  activatedToastCount,
  inboxHandlerType,
  inboxToasts,
  inboxAfterValid,
  inboxAfterWrongType,
  inboxAfterEmpty,
  inboxAfterDup,
  inboxMalformedError,
  inboxUnsubscribed,
  formHandlerType,
  formError,
  formSelectAfterMalformed,
  formSelectAfterDuplicate,
  selectCalls,
  setCalls: dialogSetCalls,
  attentionCalls,
  formReplies,
  formCancels,
  formUnsubscribed,
}))
`,
)

after(() => rmSync(ROOT, { recursive: true, force: true }))

let caseNo = 0

function runTui() {
  assert.ok(existsSync(TUI_SRC), "skill-router/tui.tsx must exist")
  const pkgPath = new URL("../skill-router/package.json", import.meta.url)
  assert.ok(existsSync(pkgPath), "skill-router/package.json must exist")
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
  assert.equal(pkg.name, "opencode-skill-router")
  assert.equal(pkg.type, "module")
  assert.deepEqual(pkg.exports, { ".": "./index.ts", "./tui": "./tui.tsx" })
  const source = readFileSync(TUI_SRC, "utf8")
  assert.match(source, /<text>/, "tui.tsx must render status text with a <text> JSX element")
  assert.match(source, /<\/text>/, "tui.tsx must close its <text> JSX element")
  assert.match(source, /dialog\.select\(/, "tui.tsx must use the native select dialog")
  assert.doesNotMatch(source, /dialog\.show\(/, "tui.tsx must not use a custom dialog")
  assert.doesNotMatch(source, /session\.panel/, "tui.tsx must not use the session panel")

  const dir = join(ROOT, `case-${caseNo++}`)
  const stubDir = join(dir, "node_modules", "@opencode", "plugin")
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(
    join(stubDir, "package.json"),
    '{"name":"@opencode/plugin","version":"0.0.0-test","type":"module","exports":{"./tui":"./tui.js"}}',
  )
  writeFileSync(join(stubDir, "tui.js"), "export const Plugin = { define: (v) => v }\n")

  const lowered = source
    .replace(/<text(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>\s*\{([\s\S]*?)\}\s*<\/text>/g, "($1)")
    .replace(/<box(?:\s[^>]*)?>/g, "[")
    .replace(/<\/box>/g, "]")
    // Unwrap the dialog IIFE child braces so the lowered box array parses.
    .replace(/\{\(\(\) =>/g, "(() =>")
    .replace(/\}\)\(\)\}/g, "})()")
  assert.notEqual(lowered, source, "JSX lowering must change the source")
  assert.doesNotMatch(lowered, /<text>|<box>|<\/box>/, "JSX lowering must remove every <text> and <box> element")
  writeFileSync(join(dir, "tui.ts"), lowered)

  const out = execFileSync(process.execPath, [RUNNER, dir], {
    encoding: "utf8",
    timeout: 30000,
  })
  return JSON.parse(out.trim().split("\n").at(-1))
}

test("activated event shows a toast naming the skill and fills the status slot for that session only", () => {
  const r = runTui()
  assert.equal(r.handlerType, "session.skill.activated")
  assert.equal(r.slotAppend, "prompt.footer.status")
  assert.equal(r.hasRender, "function")

  assert.equal(r.activatedToastCount, 1)
  assert.equal(r.toasts[0].message, "skill-router: systematic-debugging")

  assert.equal(r.before, "")
  assert.equal(r.afterS1, "skill: systematic-debugging")
  assert.equal(r.afterOther, "")
  assert.equal(r.afterNone, "")
})

test("malformed activated events are silently ignored: no toast, no store write, no throw", () => {
  const r = runTui()
  assert.equal(r.malformedError, null)
  assert.deepEqual(r.malformedToasts, [])
  assert.deepEqual(r.malformedStore, {})
  // The valid event sent after the malformed ones still works normally.
  assert.equal(r.activatedToastCount, 1)
  assert.equal(r.toasts[0].message, "skill-router: systematic-debugging")
  assert.equal(r.afterS1, "skill: systematic-debugging")
})

test("setup returns a cleanup that unsubscribes the handler and unregisters the slot", async () => {
  const r = runTui()
  assert.equal(r.cleanupType, "function")
  assert.equal(r.unsubscribed, true)
  assert.equal(r.inboxUnsubscribed, true)
  assert.equal(r.formUnsubscribed, true)
  assert.equal(r.slotUnregistered, true)
  assert.equal(r.panelSlotAppend, false)
  assert.equal(r.panelUnregistered, false)
})

test("inbox.enqueued with resolved skills shows toast and footer for that session", () => {
  const r = runTui()
  assert.equal(r.inboxHandlerType, "session.inbox.enqueued")
  assert.deepEqual(r.inboxToasts.map((t) => t.message), [
    "skill-router: caveman, opencode",
  ])
  assert.equal(r.inboxAfterValid, "skill: caveman, opencode")
})

test("inbox.enqueued ignores non-user items, empty skills, malformed events, and duplicates", () => {
  const r = runTui()
  assert.equal(r.inboxMalformedError, null)
  assert.equal(r.inboxAfterWrongType, "skill: caveman, opencode")
  assert.equal(r.inboxAfterEmpty, "skill: caveman, opencode")
  assert.equal(r.inboxAfterDup, "skill: caveman, opencode")
  assert.equal(r.inboxToasts.length, 1)
})

test("form.created opens the native select dialog; a choice replies; a duplicate opens once", () => {
  const r = runTui()
  assert.equal(r.formHandlerType, "form.created")
  assert.equal(r.formError, null)
  assert.equal(r.formSelectAfterMalformed, 0)
  assert.equal(r.formSelectAfterDuplicate, 1)
  assert.equal(r.panelSlotAppend, false)
  assert.deepEqual(r.dialogShowCalls, [])
  assert.deepEqual(r.dialogSetCalls, [])
  assert.equal(r.selectCalls.length, 3)
  assert.equal(r.selectCalls[0].title, "Skill router")
  assert.deepEqual(r.selectCalls[0].options, [
    { title: "Run opencode (99%)", value: "run:opencode", description: "OpenCode itself: config, agents, MCP, skills." },
    { title: "Skip", value: "none", description: "Load no skill for this prompt." },
  ])
  assert.deepEqual(r.formReplies, [
    { sessionID: "s1", formID: "frm_1", answer: { skill: "run:opencode" } },
  ])
})

test("dismiss (escape or clear, resolves undefined) cancels each form", () => {
  const r = runTui()
  assert.equal(r.formError, null)
  assert.deepEqual(r.formCancels, [
    { sessionID: "s1", formID: "frm_2", message: "No selection" },
    { sessionID: "s1", formID: "frm_3", message: "No selection" },
  ])
  assert.deepEqual(r.attentionCalls, [
    {
      title: "Skill router",
      message: "Pick a skill: Run opencode (99%)",
      notification: { when: "blurred" },
      sound: { name: "question", volume: 0.5, when: "blurred" },
    },
    {
      title: "Skill router",
      message: "Pick a skill: alpha",
      notification: { when: "blurred" },
      sound: { name: "question", volume: 0.5, when: "blurred" },
    },
    {
      title: "Skill router",
      message: "Pick a skill: gamma (60%)",
      notification: { when: "blurred" },
      sound: { name: "question", volume: 0.5, when: "blurred" },
    },
  ])
})
