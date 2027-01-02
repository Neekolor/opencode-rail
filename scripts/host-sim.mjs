// Runs gui/init.js in a vm against a mock host with a manual clock.
// Usage: npm run sim (set INIT_PATH to test a different init.js).
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const initPath = process.env.INIT_PATH || join(root, "gui/init.js")
const src = readFileSync(initPath, "utf8")

let failures = 0
const ok = (m) => console.log(`ok    ${m}`)
const fail = (m) => {
  failures++
  console.error(`FAIL  ${m}`)
}
const assert = (cond, m) => (cond ? ok(m) : fail(m))

// Signals
class Sig {
  constructor() {
    this.ls = []
    this.v = 0
  }
  Connect(cb) {
    this.ls.push(cb)
    return () => {}
  }
  Fire(...a) {
    this.v++
    for (const cb of [...this.ls]) cb(...a)
  }
  Version() {
    return this.v
  }
}

// Manual task clock
// Sandbox Date.now() reads this clock so time gates advance with task.advance(ms).
const epochMs = Date.now()
let nowMs = 0
let taskSeq = 0
const tasks = new Map()
const task = {
  delay(sec, fn) {
    const id = ++taskSeq
    tasks.set(id, { at: nowMs + Math.round(sec * 1000), fn })
    return id
  },
  defer(fn) {
    return task.delay(0, fn)
  },
  cancel(id) {
    tasks.delete(id)
  },
  advance(ms) {
    const target = nowMs + ms
    for (;;) {
      let due = null
      for (const [id, t] of tasks) {
        if (t.at <= target && (!due || t.at < due.t.at)) due = { id, t }
      }
      if (!due) break
      nowMs = due.t.at
      tasks.delete(due.id)
      due.t.fn()
    }
    nowMs = target
  },
}

// Editor mock
class EditorMock {
  constructor(initial) {
    this.text = initial || ""
    this.focused = false
    this.ver = 0
    this.Changed = new Sig()
    this.Submitted = new Sig()
    this.FocusChanged = new Sig()
    this.KeyPressed = new Sig()
  }
  Text() {
    return this.text
  }
  SetText(t) {
    this.text = t
    this.ver++
    this.Changed.Fire(t)
  }
  Focus() {
    if (!this.focused) {
      this.focused = true
      this.ver++
      this.FocusChanged.Fire(true)
    }
  }
  Blur() {
    if (this.focused) {
      this.focused = false
      this.ver++
      this.FocusChanged.Fire(false)
    }
  }
  Focused() {
    return this.focused
  }
  Version() {
    return this.ver
  }
  SelectAll() {}
  Selection() {
    return { start: this.text.length, stop: this.text.length }
  }
  SetSelection() {}
  Insert(t) {
    this.SetText(this.text + t)
  }
  Undo() {}
  Redo() {}
}
const editor = new EditorMock("")

// Mock host services
const TURNS = [
  { messageId: "u1", role: "user", text: "alpha first question", timestamp: 1700000000000 },
  { messageId: "a1", role: "assistant", text: "reply one", timestamp: 1700000001000 },
  { messageId: "u2", role: "user", text: "beta second question", timestamp: 1700000002000 },
  { messageId: "a2", role: "assistant", text: "reply two", timestamp: 1700000003000 },
  { messageId: "u3", role: "user", text: "alpha third question", timestamp: 1700000004000 },
  { messageId: "a3", role: "assistant", text: "reply three", timestamp: 1700000005000 },
]
// Extra turns push the session past one window so scrolling has room to move.
for (let i = 4; i <= 30; i++) {
  TURNS.push({
    messageId: `u${i}`,
    role: "user",
    text: `gamma turn ${i}`,
    timestamp: 1700000000000 + i * 2000,
  })
  TURNS.push({
    messageId: `a${i}`,
    role: "assistant",
    text: `reply ${i}`,
    timestamp: 1700000000000 + i * 2000 + 1000,
  })
}
const API_USERS = TURNS.filter((t) => t.role === "user").map((t) => ({
  id: t.messageId,
  text: t.text,
  time: { created: t.timestamp },
}))
const signals = {
  sessionsRouted: new Sig(),
  timelineChanged: new Sig(),
  activeChanged: new Sig(),
  i18nChanged: new Sig(),
  disposing: new Sig(),
}
const popoverState = { open: false, openCalls: [], spec: null }
const scrollCalls = []
const hostState = {
  sid: "ses_test",
  turns: TURNS,
  activeId: "a2",
  apiUsersOverride: null, // optional server list override for large-session tests
}
const serverHooks = { impl: null }
const i18nHooks = { localeId: "zh", t: null, date: null, direction: "ltr" }
const MOCK_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const defaultMockHostDate = (ms) => {
  const d = new Date(ms)
  return i18nHooks.localeId.startsWith("zh")
    ? `${d.getMonth() + 1}月${d.getDate()}日`
    : `${MOCK_MONTHS[d.getMonth()]} ${d.getDate()}`
}
const commandBook = [] // active command specs registered via ctx.AddCommand (mirrors host Contribs)
const storeHandles = {}
const cursorBook = new Map()
let cursorSeq = 0

function parseQuery(path) {
  const out = {}
  const qs = path.split("?")[1] || ""
  for (const part of qs.split("&")) {
    if (!part) continue
    const eq = part.indexOf("=")
    if (eq < 0) out[decodeURIComponent(part)] = ""
    else out[decodeURIComponent(part.slice(0, eq))] = decodeURIComponent(part.slice(eq + 1))
  }
  return out
}

// Mirrors SessionMessagesQuery: order applies to the first page, cursor carries order forward.
function defaultServerImpl(method, path) {
  const single = path.match(/\/message\/([^/?]+)$/)
  if (single) {
    const id = decodeURIComponent(single[1])
    const t = hostState.turns.find((x) => x.messageId === id)
    if (!t) return Promise.resolve({ ok: false, status: 404, json: { error: "not found" }, text: "" })
    return Promise.resolve({
      ok: true,
      status: 200,
      json: { data: { id, type: t.role, time: { created: t.timestamp } } },
      text: "",
    })
  }
  const q = parseQuery(path)
  const limit = Number(q.limit || 100)
  const all =
    hostState.apiUsersOverride ||
    hostState.turns
      .filter((t) => t.role === "user")
      .map((t) => ({ id: t.messageId, text: t.text, time: { created: t.timestamp } }))
  let desc = q.order === "desc"
  let offset = 0
  if (q.cursor) {
    const saved = cursorBook.get(q.cursor)
    if (!saved) return Promise.resolve({ ok: false, status: 400, json: { error: "invalid cursor" }, text: "" })
    desc = saved.desc
    offset = saved.offset
  }
  const ordered = desc ? [...all].reverse() : all
  const page = ordered.slice(offset, offset + limit)
  const nextOffset = offset + page.length
  const cursorOut = {}
  if (nextOffset < ordered.length && page.length > 0) {
    const token = `cur_${++cursorSeq}`
    cursorBook.set(token, { offset: nextOffset, desc })
    cursorOut.next = token
  }
  return Promise.resolve({ ok: true, status: 200, json: { data: page, cursor: cursorOut }, text: "" })
}

const Services = {
  Sessions: {
    Routed: () => (hostState.sid ? { id: hostState.sid } : null),
    RoutedChanged: signals.sessionsRouted,
  },
  Timeline: {
    Turns: () => hostState.turns,
    ActiveMessage: () => hostState.activeId,
    Changed: signals.timelineChanged,
    ActiveMessageChanged: signals.activeChanged,
    ScrollToMessage: (sessionId, messageId) => {
      scrollCalls.push({ sessionId, messageId })
      return true
    },
  },
  Server: {
    EncodeUri: (s) => encodeURIComponent(s),
    RequestAsync: (method, path) =>
      serverHooks.impl ? serverHooks.impl(method, path, defaultServerImpl) : defaultServerImpl(method, path),
  },
  I18n: {
    Locale: () => ({ id: i18nHooks.localeId }),
    T: (k, args) => (i18nHooks.t ? i18nHooks.t(k, args) : k),
    Date: (ms, style) => (i18nHooks.date ? i18nHooks.date(ms, style) : defaultMockHostDate(ms)),
    Direction: () => i18nHooks.direction,
    Changed: signals.i18nChanged,
  },
  Store: {
    Value: (name, def) => {
      let val = def
      const handle = {
        Get: () => val,
        Set: (v) => {
          val = v
        },
        Version: () => 0,
        Changed: new Sig(),
      }
      storeHandles[name] = handle
      return handle
    },
  },
  Popover: {
    Open: (spec) => {
      popoverState.open = true
      popoverState.spec = spec
      popoverState.openCalls.push(spec)
    },
    Close: () => {
      popoverState.open = false
    },
    Toggle: (spec) => {
      popoverState.open = !popoverState.open
      popoverState.openCalls.push(spec)
    },
    IsOpen: () => popoverState.open,
  },
}
const captured = { slot: null, popover: null, command: null, windowFn: null }
const createdSignals = []
const ctx = {
  GetService: (name) => {
    if (!(name in Services)) throw new Error("unknown service " + name)
    return Services[name]
  },
  CreateSignal: () => {
    const s = new Sig()
    createdSignals.push(s)
    return s
  },
  CreateEditor: (initial) => {
    if (initial) editor.text = initial
    return editor
  },
  AddSlot: (spec) => {
    captured.slot = spec
  },
  AddPopover: (spec) => {
    captured.popover = spec
  },
  AddCommand: (spec) => {
    const entry = { spec }
    commandBook.push(entry)
    captured.command = spec
    return {
      Withdraw: () => {
        const i = commandBook.indexOf(entry)
        if (i >= 0) commandBook.splice(i, 1)
        const remaining = [...commandBook].reverse().find((e) => e.spec.id === spec.id)
        if (captured.command === spec) captured.command = remaining ? remaining.spec : null
      },
      Refresh: () => {},
    }
  },
  Disposing: signals.disposing,
}

// UI builder mock with numeric prop checks
const NUMERIC = new Set([
  "w", "h", "minW", "minH", "maxW", "maxH", "pt", "pb", "pl", "pr", "px", "py",
  "m", "mx", "my", "mt", "mb", "ml", "mr", "gap",
])
function checkNumeric(type, props) {
  for (const [k, v] of Object.entries(props)) {
    if (NUMERIC.has(k) && typeof v === "number" && !Number.isFinite(v)) {
      throw new Error(`${type}: ${k} must be a finite number, got ${v}`)
    }
  }
}
function builder(type) {
  return (...args) => {
    const props = {}
    let children = []
    for (const a of args) {
      if (Array.isArray(a)) children = a
      else if (typeof a === "string" || typeof a === "number") props.__text = String(a)
      else if (a && typeof a === "object") {
        checkNumeric(type, a)
        Object.assign(props, a)
      }
    }
    return { type, props, children }
  }
}
const ui = new Proxy(
  {},
  {
    get: (_, prop) => {
      if (prop === "hex") return (c) => c
      return builder(String(prop))
    },
  },
)
const pluginMock = {
  defineWindow: (fn) => {
    captured.windowFn = fn
    return fn
  },
}
const fakeRequire = (id) => {
  if (id === "@opencode/plugin") return pluginMock
  if (id === "@opencode/ui") return ui
  throw new Error("unexpected require " + id)
}

// View mock with per-view Memo cache
function makeView() {
  const cache = new Map()
  return {
    dark: true,
    reducedMotion: false,
    Memo: (key, version, build) => {
      const hit = cache.get(key)
      if (hit && hit.version === version) return hit.node
      const node = build()
      cache.set(key, { version, node })
      return node
    },
    Handler: (cb) => cb,
  }
}
const slotView = makeView()
const popView = makeView()

// Load plugin
const consoleErrors = []
const sandboxConsole = {
  log: () => {},
  warn: () => {},
  error: (...a) => consoleErrors.push(a.join(" ")),
  info: () => {},
  debug: () => {},
}
const sandbox = {
  require: fakeRequire,
  module: { exports: {} },
  console: sandboxConsole,
  task,
  __epochMs: epochMs,
  __nowMs: () => nowMs,
}
sandbox.exports = sandbox.module.exports
vm.createContext(sandbox)
vm.runInContext("Date.now = () => __epochMs + __nowMs()", sandbox)
try {
  vm.runInContext(src, sandbox, { filename: "init.js" })
  captured.windowFn(ctx)
  ok("plugin loaded, defineWindow executed")
} catch (e) {
  fail("plugin load threw: " + (e && e.stack ? e.stack.split("\n").slice(0, 3).join(" | ") : e))
  process.exit(1)
}
const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r))
}
await flush()

function* walk(node) {
  if (!node || typeof node !== "object") return
  yield node
  for (const c of node.children || []) yield* walk(c)
}
function findByKey(tree, key) {
  for (const n of walk(tree)) if (n.props && n.props.key === key) return n
  return null
}

// Closed-state render checks
let slotTree = null
try {
  slotTree = captured.slot.render(slotView, { sessionId: "ses_test", width: 1200, height: 800 })
  ok("closed slot render")
} catch (e) {
  fail("closed slot render threw: " + e.message)
}
const stripNode = slotTree && findByKey(slotTree, "rail-strip")
assert(!!stripNode, "anchor node rail-strip present in overlay tree")
const hoverNode = slotTree && findByKey(slotTree, "rail-strip-visual-box")
assert(hoverNode && typeof hoverNode.props.onHover === "function", "visual box owns hover (single owner)")
assert(!!captured.popover, "popover registered")
assert(captured.popover && captured.popover.id === "panel", "popover id is panel")

// Scenario 1: hover dwell opens the popover
popStateReset()
function popStateReset() {
  popoverState.open = false
  popoverState.openCalls.length = 0
}
try {
  hoverNode.props.onHover({ entered: true })
  task.advance(220)
  await flush()
  assert(popoverState.openCalls.length >= 1, `Popover.Open called after dwell (calls=${popoverState.openCalls.length})`)
  const spec = popoverState.openCalls[0]
  assert(spec && spec.anchorKey === "rail-strip", `anchorKey is rail-strip (got ${spec && spec.anchorKey})`)
} catch (e) {
  fail("hover-open drive threw: " + e.message)
}

// Popover tree and initial rows
let popTree = null
let listNode = null
try {
  popTree = captured.popover.render(popView, { data: {} })
  ok("popover render produced a tree")
  for (const n of walk(popTree)) if (n.type === "virtualList") listNode = n
  assert(!!listNode, "virtualList present in popover tree")
  const field = [...walk(popTree)].find((n) => n.type === "field")
  assert(field && field.props.editor === editor, "search field bound to the plugin editor")
  if (listNode) {
    const count = listNode.props.count
    for (let i = 0; i < Math.min(count, 11); i++) listNode.props.renderRow(i)
    ok(`renderRow 0..${Math.min(count, 11) - 1} constructed without NaN/invalid props`)
  }
} catch (e) {
  fail("popover render threw: " + e.message)
}

// Typing filters the list
try {
  editor.Focus()
  editor.SetText("alpha")
  await flush()
  popTree = captured.popover.render(popView, { data: {} })
  for (const n of walk(popTree)) if (n.type === "virtualList") listNode = n
  assert(listNode && listNode.props.count === 2, `filter by "alpha" yields 2 rows (got ${listNode && listNode.props.count})`)
  if (listNode) for (let i = 0; i < listNode.props.count; i++) listNode.props.renderRow(i)
  ok("filtered rows render without error")
} catch (e) {
  fail("typing drive threw: " + e.message)
}

try {
  const frame = findByKey(popTree, "rail-panel")
  // Leaving while the search field is focused keeps the panel open.
  hoverNode.props.onHover({ entered: false })
  if (frame && frame.props.onHover) frame.props.onHover({ entered: false })
  task.advance(60)
  await flush()
  assert(popoverState.open, "stays open while field focused after leaving (by design)")
  // Once blurred, leaving closes the panel.
  editor.Blur()
  task.advance(400)
  await flush()
  assert(!popoverState.open, "closes after blur once pointer has left")
} catch (e) {
  fail("leave drive threw: " + e.message)
}

// Scenario 2: opening covers the strip; strip leave followed by frame enter stays open.
try {
  popStateReset()
  editor.Blur()
  hoverNode.props.onHover({ entered: true })
  task.advance(220)
  await flush()
  assert(popoverState.open, "scenario2: reopened on fresh hover")
  const frame2 = findByKey(captured.popover.render(popView, { data: {} }), "rail-panel")
  hoverNode.props.onHover({ entered: false })
  frame2.props.onHover({ entered: true })
  task.advance(1000)
  await flush()
  assert(popoverState.open, "scenario2: covered leave + frame enter keeps panel open")
  frame2.props.onHover({ entered: false })
  task.advance(200)
  await flush()
  assert(!popoverState.open, "scenario2: genuine frame leave closes")
} catch (e) {
  fail("scenario2 threw: " + e.message)
}

// Scenario 3: popover anchor stays stable across preview changes
try {
  const treeA = captured.slot.render(slotView, { sessionId: "ses_test", width: 1200, height: 800 })
  const wrapA = findByKey(treeA, "rail-strip-wrap-box")
  const anchorA = findByKey(treeA, "rail-strip")
  const surface = findByKey(treeA, "rail-strip-surface")
  surface.props.onPointerMove({ x: 20, y: 50, button: "left" })
  await flush()
  const treeB = captured.slot.render(slotView, { sessionId: "ses_test", width: 1200, height: 800 })
  const wrapB = findByKey(treeB, "rail-strip-wrap-box")
  const anchorB = findByKey(treeB, "rail-strip")
  const surfaceB = findByKey(treeB, "rail-strip-surface")
  assert(!!surfaceB, "surface present after preview change re-render")
  const kidsA = (wrapA && wrapA.children) ? wrapA.children.map((n) => n.props && n.props.key) : []
  assert(
    kidsA.includes("rail-strip") && kidsA.includes("rail-strip-visual-box"),
    "anchor is a direct sibling of the visual box in the wrapper",
  )
  assert(
    anchorA && anchorB && anchorA.props.key === "rail-strip" && anchorB.props.key === "rail-strip",
    "anchor key rail-strip stable across preview change",
  )
  assert(
    anchorA.props.h === anchorB.props.h && anchorA.props.pin.left === 39 && anchorB.props.pin.left === 39,
    "anchor geometry unchanged across preview change",
  )
  assert(!!wrapB && wrapB.props.h === wrapA.props.h, "wrapper height unchanged across preview change")
} catch (e) {
  fail("scenario3 threw: " + e.message)
}

// Scenario 4: host-side close is reconciled and hover reopens
try {
  popStateReset()
  editor.Blur()
  captured.command.run()
  assert(popoverState.open, "scenario4: command opens popover")
  task.advance(450)
  await flush()
  assert(popoverState.open, "scenario4: still open after pending-open grace when host confirms")
  popoverState.open = false // host closed it externally
  await flush()
  hoverNode.props.onHover({ entered: true })
  task.advance(220)
  await flush()
  assert(popoverState.open, "scenario4: hover reopens after host-side close")
  captured.command.run()
  await flush()
  assert(!popoverState.open, "scenario4: command closes the open popover")
} catch (e) {
  fail("scenario4 threw: " + e.message)
}

// Scenario 5: two-stage Esc in the search field
try {
  popStateReset()
  captured.command.run()
  task.advance(100)
  await flush()
  assert(popoverState.open, "scenario5: command opened popover")
  editor.SetText("alpha")
  await flush()
  editor.KeyPressed.Fire("Escape")
  await flush()
  assert(popoverState.open && editor.Text() === "", "scenario5: first Esc clears search, keeps panel")
  editor.KeyPressed.Fire("Escape")
  await flush()
  assert(!popoverState.open, "scenario5: second Esc closes panel")
} catch (e) {
  fail("scenario5 threw: " + e.message)
}

// Scenario 6: clear icon on focus, on Clear press, and on refocus
try {
  // Let the Esc-clear suppression window expire.
  task.advance(320)
  popStateReset()
  captured.command.run()
  task.advance(100)
  await flush()
  editor.Blur()
  await flush()
  const idle = captured.popover.render(popView, { data: {} })
  assert(!findByKey(idle, "rail-clear"), "scenario6: no clear button while empty and unfocused")
  // Host render can run before FocusChanged delivers the cue flag.
  editor.focused = true
  editor.ver++
  const early = captured.popover.render(popView, { data: {} })
  assert(!findByKey(early, "rail-clear"), "scenario6: pre-cue render has no clear button")
  editor.FocusChanged.Fire(true)
  await flush()
  const focused = captured.popover.render(popView, { data: {} })
  const clearBtn = findByKey(focused, "rail-clear")
  assert(!!clearBtn, "scenario6: clear button appears on focus without typing")
  clearBtn.props.onPress()
  await flush()
  assert(editor.Text() === "", "scenario6: pressing Clear empties the search text")
  assert(!editor.Focused(), "scenario6: pressing Clear drops focus (caret gone)")
  const cleared = captured.popover.render(popView, { data: {} })
  assert(!findByKey(cleared, "rail-clear"), "scenario6: pressing Clear hides the button")
  editor.Focus()
  await flush()
  const refocused = captured.popover.render(popView, { data: {} })
  assert(!!findByKey(refocused, "rail-clear"), "scenario6: refocus after Clear shows the button again")
} catch (e) {
  fail("scenario6 threw: " + e.message)
}

// Scenario 7: Clear must not take focus and bounce it back to the field.
// Pressable roles receive keyboard focus on pointer-down, so Clear uses role "group".
try {
  if (!popoverState.open) {
    popStateReset()
    captured.command.run()
    task.advance(100)
    await flush()
  }
  assert(popoverState.open, "scenario7: popover open for typed-clear check")
  editor.Focus()
  editor.SetText("alpha")
  await flush()
  const typed = captured.popover.render(popView, { data: {} })
  const clearBtn = findByKey(typed, "rail-clear")
  assert(!!clearBtn, "scenario7: typed query shows clear button")
  const pressable = new Set([
    "button",
    "checkbox",
    "combobox",
    "gridcell",
    "link",
    "radio",
    "switch",
    "tab",
    "treeitem",
  ])
  const role = (clearBtn && clearBtn.props.role) || "button"
  assert(
    !!clearBtn && !pressable.has(role),
    `scenario7: clear control uses a non-pressable role so press cannot take keyboard focus (got ${role})`,
  )
  clearBtn.props.onPress()
  await flush()
  assert(editor.Text() === "", "scenario7: Clear empties the typed query")
  assert(!editor.Focused(), "scenario7: Clear drops focus after typing")
  const afterClear = captured.popover.render(popView, { data: {} })
  assert(!findByKey(afterClear, "rail-clear"), "scenario7: Clear hides the × after typing")
  task.advance(200)
  await flush()
  assert(!editor.Focused(), "scenario7: no late focus restore after Clear")
  const settled = captured.popover.render(popView, { data: {} })
  assert(!findByKey(settled, "rail-clear"), "scenario7: × stays hidden after Clear settles")
  editor.Focus()
  await flush()
  const refocused = captured.popover.render(popView, { data: {} })
  assert(!!findByKey(refocused, "rail-clear"), "scenario7: clicking back in shows the clear cue")
  editor.SetText("beta")
  await flush()
  const retyped = captured.popover.render(popView, { data: {} })
  assert(!!findByKey(retyped, "rail-clear"), "scenario7: retyping shows the × again")
} catch (e) {
  fail("scenario7 threw: " + e.message)
}

// Scenario 8: two-step list positioning
try {
  if (popoverState.open) captured.command.run()
  await flush()
  assert(!popoverState.open, "scenario8: closed panel before positioning check")
  const closedTree = captured.slot.render(slotView, { sessionId: "ses_test", width: 1200, height: 800 })
  const surfaceNode = findByKey(closedTree, "rail-strip-surface")
  assert(
    !!surfaceNode && typeof surfaceNode.props.onScroll === "function",
    "scenario8: strip surface keeps the wheel handler (the only node that carries dy)",
  )
  // Wheel dy=48 targets first row 2, so the two-step anchor request is row 12.
  surfaceNode.props.onScroll({ dy: 48 })
  await flush()
  assert(popoverState.open, "scenario8: wheel on closed strip opens panel")
  let tree8 = captured.popover.render(popView, { data: {} })
  assert(
    !findByKey(tree8, "rail-header").props.onScroll &&
      !findByKey(tree8, "rail-panel-box").props.onScroll,
    "scenario8: header and panel box no longer carry dead onScroll forwarders",
  )
  let list8 = null
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  assert(!!list8, "scenario8: virtual list present after wheel open")
  assert(list8 && list8.props.scrollToIndex === 12, `scenario8: anchor step requests row 12 (got ${list8 && list8.props.scrollToIndex})`)
  // Ranges are half-open [first, last); pre-apply events keep the request.
  list8.props.onVisibleRows({ first: 0, last: 11 })
  await flush()
  tree8 = captured.popover.render(popView, { data: {} })
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  assert(list8 && list8.props.scrollToIndex === 12, "scenario8: pre-apply visible event keeps the request")
  list8.props.onVisibleRows({ first: 12, last: 23 })
  await flush()
  tree8 = captured.popover.render(popView, { data: {} })
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  assert(list8 && list8.props.scrollToIndex === 2, `scenario8: anchor visible switches to first row 2 (got ${list8 && list8.props.scrollToIndex})`)
  list8.props.onVisibleRows({ first: 2, last: 13 })
  await flush()
  tree8 = captured.popover.render(popView, { data: {} })
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  assert(list8 && list8.props.scrollToIndex === undefined, "scenario8: reaching target clears scrollToIndex")
  captured.command.run()
  await flush()
  assert(!popoverState.open, "scenario8: command closes panel before takeover check")
  const closedTree2 = captured.slot.render(slotView, { sessionId: "ses_test", width: 1200, height: 800 })
  findByKey(closedTree2, "rail-strip-surface").props.onScroll({ dy: 48 })
  await flush()
  tree8 = captured.popover.render(popView, { data: {} })
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  assert(list8 && list8.props.scrollToIndex === 12, "scenario8: takeover check starts at anchor request 12")
  list8.props.onVisibleRows({ first: 1, last: 12 })
  await flush()
  tree8 = captured.popover.render(popView, { data: {} })
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  assert(list8 && list8.props.scrollToIndex === undefined, "scenario8: small-step user scroll cancels positioning")
  captured.command.run()
  await flush()
  const closedTree3 = captured.slot.render(slotView, { sessionId: "ses_test", width: 1200, height: 800 })
  findByKey(closedTree3, "rail-strip-surface").props.onScroll({ dy: 48 })
  await flush()
  tree8 = captured.popover.render(popView, { data: {} })
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  list8.props.onVisibleRows({ first: 12, last: 23 })
  await flush()
  tree8 = captured.popover.render(popView, { data: {} })
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  assert(list8 && list8.props.scrollToIndex === 2, "scenario8: second step active for retry check")
  list8.props.onVisibleRows({ first: 0, last: 11 })
  await flush()
  tree8 = captured.popover.render(popView, { data: {} })
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  assert(list8 && list8.props.scrollToIndex === undefined, "scenario8: final-step miss drops target for retry")
  task.advance(30)
  await flush()
  tree8 = captured.popover.render(popView, { data: {} })
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  assert(list8 && list8.props.scrollToIndex === 2, "scenario8: retry re-applies final target")
  list8.props.onVisibleRows({ first: 2, last: 13 })
  await flush()
  tree8 = captured.popover.render(popView, { data: {} })
  for (const n of walk(tree8)) if (n.type === "virtualList") list8 = n
  assert(list8 && list8.props.scrollToIndex === undefined, "scenario8: retry lands and clears positioning")
} catch (e) {
  fail("scenario8 threw: " + e.message)
}

// Scenario 9: options view keeps list height and scrolls internally
try {
  const tree9 = captured.popover.render(popView, { data: {} })
  const gear = findByKey(tree9, "rail-settings-btn")
  assert(!!gear && typeof gear.props.onPress === "function", "scenario9: settings button present")
  gear.props.onPress()
  await flush()
  const settingsTree = captured.popover.render(popView, { data: {} })
  const settingsArea = findByKey(settingsTree, "rail-settings")
  assert(!!settingsArea, "scenario9: settings area rendered after pressing the gear")
  assert(
    !!settingsArea && settingsArea.props.h === 11 * 24 && settingsArea.props.scrollY === true,
    `scenario9: settings area keeps list height and scrolls internally (h=${settingsArea && settingsArea.props.h})`,
  )
  let switchCount = 0
  if (settingsArea) for (const n of walk(settingsArea)) if (n.type === "switch") switchCount++
  assert(switchCount === 4, `scenario9: all four switches inside settings area (got ${switchCount})`)
  const settingsCol = findByKey(settingsTree, "rail-panel-col")
  assert(settingsCol && settingsCol.props.pb === 0, "scenario9: settings panel pb is 0 because footer row IS the bottom band")
  const footer = findByKey(settingsTree, "rail-settings-footer")
  assert(
    !!footer && footer.props.h === 14 && footer.props.pb === 2 && footer.props.shrink === false && footer.props.justify === "center",
    "scenario9: footer occupies 14px bottom band with 2px bottom padding and non-shrinking",
  )
  assert(
    !!footer && footer.props.align === "start",
    `scenario9: footer aligns to content box start above the 2px bottom inset (got ${footer && footer.props.align})`,
  )
  assert(
    !!footer && !!settingsCol && settingsCol.children.includes(footer),
    "scenario9: footer is a direct child of panel column",
  )
  if (footer && settingsCol) {
    const sIdx = settingsCol.children.indexOf(settingsArea)
    const fIdx = settingsCol.children.indexOf(footer)
    assert(sIdx >= 0 && fIdx === sIdx + 1, "scenario9: footer sits immediately below listH area (occupies exact 14px bottom band)")
  }
  const copy = findByKey(settingsTree, "rail-settings-copy")
  assert(
    !!copy && copy.props.__text === "© Neekolor" && copy.props.size === 11 && copy.props.lineHeight === 12 && copy.props.color === "text-weaker" && footer.props.h - footer.props.pb === copy.props.lineHeight,
    `scenario9: copyright text 12px line box fills 14-2 content area leaving 2px bottom gap (got ${copy && copy.props.__text})`,
  )
  assert(
    !!settingsArea && settingsCol && footer && 49 + settingsArea.props.h + settingsCol.props.pb + footer.props.h === 49 + 11 * 24 + 14,
    "scenario9: settings total height equals message panel total height (HEAD_H + listH + PAD)",
  )
} catch (e) {
  fail("scenario9 threw: " + e.message)
}

// Shared helpers for scenarios 10 and later
function getListNode(tree) {
  let found = null
  for (const n of walk(tree)) if (n.type === "virtualList") found = n
  return found
}
function getTooltip(tree) {
  let found = null
  for (const n of walk(tree)) if (n.type === "tooltip") found = n
  return found
}
function renderSlotTree(sid) {
  return captured.slot.render(slotView, { sessionId: sid || hostState.sid, width: 1200, height: 800 })
}
function setStoreSettings(patch) {
  const h = storeHandles["settings.v2"]
  h.Set({ ...h.Get(), ...patch })
  h.Changed.Fire({})
}
async function resetToBaseSession() {
  serverHooks.impl = null
  hostState.apiUsersOverride = null
  i18nHooks.localeId = "zh"
  i18nHooks.t = null
  i18nHooks.date = null
  i18nHooks.direction = "ltr"
  signals.i18nChanged.Fire({ id: "zh" })
  setStoreSettings({ hoverDate: false, retainOnClose: false, hoverFullText: false, deepText: false })
  hostState.sid = "ses_test"
  hostState.turns = TURNS
  hostState.activeId = "a2"
  popStateReset()
  signals.sessionsRouted.Fire({ id: "ses_test" })
  await flush()
  editor.Blur()
  if (editor.Text()) editor.SetText("")
  task.advance(450)
  await flush()
}

// Scenario 10: strip memo updates on session switch and empty-session open
try {
  await resetToBaseSession()
  const mkTurns = (p) => [
    { messageId: `${p}_u1`, role: "user", text: `${p} first`, timestamp: 1000 },
    { messageId: `${p}_u2`, role: "user", text: `${p} second`, timestamp: 2000 },
    { messageId: `${p}_u3`, role: "user", text: `${p} third`, timestamp: 3000 },
  ]
  hostState.sid = "ses_a"
  hostState.turns = mkTurns("sA")
  hostState.activeId = "sA_missing" // missing message keeps activeUserId empty on both sessions
  signals.sessionsRouted.Fire({ id: "ses_a" })
  await flush()
  const treeA = renderSlotTree("ses_a")
  const keysA = findByKey(treeA, "rail-strip-col").children.map((n) => n.props.key)
  assert(keysA.join(",") === "sA_u1,sA_u2,sA_u3", `scenario10: session A ticks built (${keysA.join(",")})`)

  hostState.sid = "ses_b"
  hostState.turns = mkTurns("sB")
  hostState.activeId = "sB_missing"
  signals.sessionsRouted.Fire({ id: "ses_b" })
  await flush()
  const treeB = renderSlotTree("ses_b")
  const colB = findByKey(treeB, "rail-strip-col")
  const keysB = colB.children.map((n) => n.props.key)
  assert(
    keysB.join(",") === "sB_u1,sB_u2,sB_u3",
    `scenario10: equal-count session switch rebuilds ticks (got ${keysB.join(",")})`,
  )
  const surfaceB = findByKey(treeB, "rail-strip-surface")
  surfaceB.props.onPointerDown({ button: "left", x: 10, y: 5 })
  surfaceB.props.onPointerUp({ button: "left", x: 10, y: 5 })
  const lastJump = scrollCalls[scrollCalls.length - 1]
  assert(
    lastJump && lastJump.sessionId === "ses_b" && lastJump.messageId === "sB_u1",
    `scenario10: tick click after switch jumps to new session's message (got ${JSON.stringify(lastJump)})`,
  )

  // With zero turns, strip height depends on open state.
  hostState.sid = "ses_empty"
  hostState.turns = []
  hostState.activeId = ""
  signals.sessionsRouted.Fire({ id: "ses_empty" })
  await flush()
  const emptyClosed = renderSlotTree("ses_empty")
  assert(
    findByKey(emptyClosed, "rail-strip-visual-box").props.h === 0 && findByKey(emptyClosed, "rail-strip").props.h === 0,
    "scenario10: closed empty session strip has zero height",
  )
  captured.command.run()
  await flush()
  const emptyOpen = renderSlotTree("ses_empty")
  const expectedH = 49 + 11 * 24 + 14
  assert(
    findByKey(emptyOpen, "rail-strip-visual-box").props.h === expectedH &&
      findByKey(emptyOpen, "rail-strip").props.h === expectedH,
    `scenario10: opening empty session updates visual strip height too (got ${findByKey(emptyOpen, "rail-strip-visual-box").props.h})`,
  )
  captured.command.run()
  await flush()
  await resetToBaseSession()
} catch (e) {
  fail("scenario10 threw: " + e.message)
}

// Scenario 11: anchor fetch backoff and stale-session response handling
try {
  await resetToBaseSession()
  let anchorCallsA = 0
  serverHooks.impl = (method, path, def) => {
    if (path.endsWith("/message/aa_missing")) {
      anchorCallsA++
      return Promise.resolve({ ok: false, status: 500, json: { error: "server error" } })
    }
    return def(method, path)
  }
  hostState.sid = "ses_anch_a"
  hostState.turns = [
    { messageId: "aa_u1", role: "user", text: "aa one", timestamp: 1000 },
    { messageId: "aa_u2", role: "user", text: "aa two", timestamp: 2000 },
  ]
  hostState.activeId = "aa_missing"
  signals.sessionsRouted.Fire({ id: "ses_anch_a" })
  await flush()
  assert(anchorCallsA === 1, `scenario11: one anchor request attempted initially (got ${anchorCallsA})`)
  for (let i = 0; i < 5; i++) {
    signals.timelineChanged.Fire()
    task.advance(50)
    await flush()
  }
  assert(anchorCallsA === 1, `scenario11: HTTP 500 anchor failure backs off across Timeline.Changed (calls=${anchorCallsA})`)
  task.advance(30100)
  signals.timelineChanged.Fire()
  await flush()
  assert(anchorCallsA === 2, `scenario11: anchor retry allowed after 30s backoff (calls=${anchorCallsA})`)

  // Resolve session A's old request while session B's request is still in flight.
  const deferred = new Map()
  const anchorCounts = {}
  serverHooks.impl = (method, path, def) => {
    const m = path.match(/\/message\/([^/?]+)$/)
    if (m && (m[1] === "old_anch" || m[1] === "new_anch")) {
      anchorCounts[m[1]] = (anchorCounts[m[1]] || 0) + 1
      return new Promise((resolve) => deferred.set(m[1], resolve))
    }
    return def(method, path)
  }
  hostState.sid = "ses_anch_old"
  hostState.turns = [{ messageId: "o_u1", role: "user", text: "old u1", timestamp: 1000 }]
  hostState.activeId = "old_anch"
  signals.sessionsRouted.Fire({ id: "ses_anch_old" })
  await flush()
  assert(anchorCounts.old_anch === 1, "scenario11: old session anchor fetch started")

  hostState.sid = "ses_anch_new"
  hostState.turns = [
    { messageId: "n_u1", role: "user", text: "new u1", timestamp: 5000 },
    { messageId: "n_u2", role: "user", text: "new u2", timestamp: 6000 },
  ]
  hostState.activeId = "new_anch"
  signals.sessionsRouted.Fire({ id: "ses_anch_new" })
  await flush()
  assert(anchorCounts.new_anch === 1, "scenario11: new session anchor fetch started")

  deferred.get("old_anch")({ ok: false, status: 500, json: {} })
  await flush()
  signals.timelineChanged.Fire()
  await flush()
  signals.timelineChanged.Fire()
  await flush()
  assert(
    anchorCounts.new_anch === 1,
    `scenario11: stale session response does not clear new session's in-flight flag (new_anch calls=${anchorCounts.new_anch})`,
  )
  deferred.get("new_anch")({ ok: false, status: 500, json: {} })
  await flush()
  serverHooks.impl = null
  await resetToBaseSession()
} catch (e) {
  fail("scenario11 threw: " + e.message)
  serverHooks.impl = null
  await resetToBaseSession()
}

// Scenario 12: incremental fetch failures share the 30s backoff
try {
  await resetToBaseSession()
  let listCallsB = 0
  let failListB = true
  serverHooks.impl = (method, path, def) => {
    if (!/\/message\/[^/?]+$/.test(path)) {
      listCallsB++
      if (failListB) return Promise.resolve({ ok: false, status: 503, json: {} })
    }
    return def(method, path)
  }
  hostState.turns = [
    ...TURNS,
    { messageId: "u_stream_new", role: "user", text: "brand new tail question", timestamp: 1700000100000 },
  ]
  signals.timelineChanged.Fire()
  await flush()
  assert(listCallsB === 1, `scenario12: incremental tail fetch attempted once (calls=${listCallsB})`)
  for (let i = 0; i < 6; i++) {
    signals.timelineChanged.Fire()
    task.advance(50)
    await flush()
  }
  assert(listCallsB === 1, `scenario12: incremental failure backs off on subsequent Timeline.Changed (calls=${listCallsB})`)
  failListB = false
  task.advance(30100)
  signals.timelineChanged.Fire()
  await flush()
  assert(listCallsB >= 2, `scenario12: incremental fetch retries after backoff (calls=${listCallsB})`)
  captured.command.run()
  task.advance(100)
  await flush()
  const popB = captured.popover.render(popView, { data: {} })
  const listB = getListNode(popB)
  assert(
    listB && listB.props.count === 31 && listB.props.rowKey(30) === "u_stream_new",
    `scenario12: new tail user message merged after recovery (count=${listB && listB.props.count})`,
  )
  captured.command.run()
  await flush()
  serverHooks.impl = null
  await resetToBaseSession()
} catch (e) {
  fail("scenario12 threw: " + e.message)
  serverHooks.impl = null
  await resetToBaseSession()
}

// Scenario 13: pagination guards and >5000 message cap
try {
  await resetToBaseSession()
  let loopCalls = 0
  serverHooks.impl = (method, path, def) => {
    if (/\/message\/[^/?]+$/.test(path)) return def(method, path)
    loopCalls++
    // Mock stops at 120 pages so unfixed code fails instead of hanging.
    if (loopCalls <= 120) {
      return Promise.resolve({ ok: true, status: 200, json: { data: [], cursor: { next: `tok_${loopCalls}` } } })
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: { data: [{ id: "lp_u1", text: "loop anchor", time: { created: 1000 } }], cursor: {} },
    })
  }
  hostState.sid = "ses_loop"
  hostState.turns = [{ messageId: "lp_u1", role: "user", text: "loop anchor", timestamp: 1000 }]
  hostState.activeId = "lp_u1"
  signals.sessionsRouted.Fire({ id: "ses_loop" })
  await flush()
  assert(loopCalls <= 50, `scenario13: empty pages with fresh cursors stop within page cap (requests=${loopCalls})`)

  let dupCalls = 0
  serverHooks.impl = (method, path, def) => {
    if (/\/message\/[^/?]+$/.test(path)) return def(method, path)
    dupCalls++
    return Promise.resolve({
      ok: true,
      status: 200,
      json: { data: [{ id: `dp_${dupCalls}`, text: "dup", time: { created: 1000 + dupCalls } }], cursor: { next: "DUP" } },
    })
  }
  hostState.sid = "ses_loop_dup"
  hostState.turns = [{ messageId: "dp_1", role: "user", text: "dup", timestamp: 1001 }]
  hostState.activeId = "dp_1"
  signals.sessionsRouted.Fire({ id: "ses_loop_dup" })
  await flush()
  assert(dupCalls === 2, `scenario13: repeated cursor stops pagination (requests=${dupCalls})`)

  serverHooks.impl = null
  const bigAll = []
  for (let i = 1; i <= 6000; i++) {
    bigAll.push({ id: `big_u${i}`, text: `big question ${i}`, time: { created: 1700000000000 + i * 1000 } })
  }
  hostState.apiUsersOverride = bigAll
  hostState.sid = "ses_big"
  hostState.turns = bigAll.slice(-12).map((m) => ({
    messageId: m.id,
    role: "user",
    text: m.text,
    timestamp: m.time.created,
  }))
  hostState.activeId = "big_u6000"
  let firstPageCalls = 0
  serverHooks.impl = (method, path, def) => {
    if (!/\/message\/[^/?]+$/.test(path) && path.indexOf("cursor=") < 0) firstPageCalls++
    return def(method, path)
  }
  signals.sessionsRouted.Fire({ id: "ses_big" })
  await flush()
  assert(firstPageCalls === 1, `scenario13: single full-fetch chain loads big session (first-page requests=${firstPageCalls})`)
  captured.command.run()
  task.advance(100)
  await flush()
  const bigTree = captured.popover.render(popView, { data: {} })
  const bigList = getListNode(bigTree)
  assert(
    bigList &&
      bigList.props.count === 5000 &&
      bigList.props.rowKey(0) === "big_u1001" &&
      bigList.props.rowKey(4999) === "big_u6000",
    `scenario13: >5000 session retains newest 5000 in ascending order (count=${bigList && bigList.props.count}, first=${bigList && bigList.props.rowKey(0)}, last=${bigList && bigList.props.rowKey(4999)})`,
  )
  captured.command.run()
  await flush()
  for (let i = 0; i < 5; i++) {
    signals.timelineChanged.Fire()
    await flush()
  }
  assert(firstPageCalls === 1, `scenario13: big session does not re-trigger full fetches on timeline changes (first-page=${firstPageCalls})`)
  serverHooks.impl = null
  await resetToBaseSession()
} catch (e) {
  fail("scenario13 threw: " + e.message)
  serverHooks.impl = null
  await resetToBaseSession()
}

// Scenario 14: deepText and list height propagate through list memos
try {
  await resetToBaseSession()
  captured.command.run()
  task.advance(100)
  await flush()
  editor.Blur()
  await flush()
  const baseTree = captured.popover.render(popView, { data: {} })
  const listA = getListNode(baseTree)
  const rvA = listA && listA.props.rowVersions[5]
  assert(
    listA && listA.props.renderRow(5).children[1].props.color === "text-base",
    "scenario14: non-active row starts with text-base color",
  )
  setStoreSettings({ deepText: true })
  await flush()
  const darkTree = captured.popover.render(popView, { data: {} })
  const listDark = getListNode(darkTree)
  assert(
    listDark &&
      listDark.props.rowVersions[5] !== rvA &&
      listDark.props.renderRow(5).children[1].props.color === "text-chrome",
    "scenario14: cross-window deepText change rebuilds list zone and row version",
  )
  setStoreSettings({ deepText: false })
  await flush()
  const lightTree = captured.popover.render(popView, { data: {} })
  assert(
    getListNode(lightTree).props.renderRow(5).children[1].props.color === "text-base",
    "scenario14: turning deepText off restores text-base color",
  )
  captured.command.run()
  await flush()

  // Grow session turns while search matches stay the same.
  hostState.sid = "ses_short"
  hostState.turns = [
    { messageId: "sh_u1", role: "user", text: "apple pie recipe", timestamp: 1000 },
    { messageId: "sh_u2", role: "user", text: "banana bread", timestamp: 2000 },
  ]
  hostState.activeId = "sh_u1"
  signals.sessionsRouted.Fire({ id: "ses_short" })
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  editor.Blur()
  editor.SetText("apple")
  await flush()
  const shortTree1 = captured.popover.render(popView, { data: {} })
  const shortList1 = getListNode(shortTree1)
  assert(
    shortList1 && shortList1.props.h === 48 && shortList1.props.count === 1,
    `scenario14: short session search list starts at 2-turn height 48 (got ${shortList1 && shortList1.props.h})`,
  )
  hostState.turns = [
    ...hostState.turns,
    { messageId: "sh_u3", role: "user", text: "cherry tart", timestamp: 3000 },
  ]
  signals.timelineChanged.Fire()
  await flush()
  const shortTree2 = captured.popover.render(popView, { data: {} })
  const shortList2 = getListNode(shortTree2)
  assert(
    shortList2 && shortList2.props.h === 72 && shortList2.props.count === 1,
    `scenario14: list height follows turn count when filtered rows are unchanged (got h=${shortList2 && shortList2.props.h}, count=${shortList2 && shortList2.props.count})`,
  )
  captured.command.run()
  await flush()
  await resetToBaseSession()
} catch (e) {
  fail("scenario14 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 15: hover, tip, and header-date state cleanup
try {
  await resetToBaseSession()
  setStoreSettings({ hoverFullText: true, hoverDate: true })
  const d1 = new Date(2026, 0, 10, 10, 0).getTime()
  const d2 = new Date(2026, 0, 20, 10, 0).getTime()
  hostState.sid = "ses_tip"
  hostState.turns = [
    { messageId: "tp_u1", role: "user", text: "tenth day question", timestamp: d1 },
    { messageId: "tp_a1", role: "assistant", text: "reply", timestamp: d1 + 1000 },
    { messageId: "tp_u2", role: "user", text: "twentieth day long question text", timestamp: d2 },
    { messageId: "tp_a2", role: "assistant", text: "reply2", timestamp: d2 + 1000 },
  ]
  hostState.activeId = "tp_a1" // active user resolves to tp_u1
  signals.sessionsRouted.Fire({ id: "ses_tip" })
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  editor.Blur()
  await flush()

  const headerDateOf = (tree) => findByKey(tree, "rail-date").children[0].props.__text
  let t15 = captured.popover.render(popView, { data: {} })
  getListNode(t15).props.renderRow(1).props.onHover({ entered: true })
  task.advance(500)
  await flush()
  t15 = captured.popover.render(popView, { data: {} })
  assert(
    getTooltip(t15).props.open === true && headerDateOf(t15) === "1月20日",
    `scenario15: dwell shows full-text tip and hover date (date=${headerDateOf(t15)})`,
  )

  findByKey(t15, "rail-header").props.onHover({ entered: true })
  task.advance(50)
  await flush()
  t15 = captured.popover.render(popView, { data: {} })
  assert(
    getTooltip(t15).props.open === false && headerDateOf(t15) === "1月10日",
    "scenario15: entering header hides full-text tip and restores active-row date",
  )

  getListNode(t15).props.renderRow(1).props.onHover({ entered: true })
  task.advance(200)
  await flush()
  captured.command.run() // close
  task.advance(600)
  await flush()
  const closedStrip15 = renderSlotTree("ses_tip")
  findByKey(closedStrip15, "rail-strip-surface").props.onScroll({ dy: 24 })
  await flush()
  t15 = captured.popover.render(popView, { data: {} })
  assert(
    popoverState.open && getTooltip(t15).props.open === false && headerDateOf(t15) === "1月10日",
    `scenario15: wheel reopen after close has no stale tip/date (open=${getTooltip(t15).props.open}, date=${headerDateOf(t15)})`,
  )

  // Leave cardHover true on an unmounted card, then switch sessions.
  getListNode(t15).props.renderRow(1).props.onHover({ entered: true })
  task.advance(500)
  await flush()
  t15 = captured.popover.render(popView, { data: {} })
  const tipCard = findByKey(t15, "rail-tip-card")
  assert(
    !!tipCard && tipCard.children.some((c) => c.type === "text" && c.props.size === 12 && c.props.lineHeight === 17),
    "scenario15: full-text card text uses lineHeight 17 at size 12",
  )
  if (tipCard) tipCard.props.onHover({ entered: true })
  hostState.sid = "ses_tip_b"
  hostState.turns = [
    { messageId: "tb_u1", role: "user", text: "other session first", timestamp: d1 },
    { messageId: "tb_u2", role: "user", text: "other session second long text", timestamp: d2 },
  ]
  hostState.activeId = "tb_u1"
  signals.sessionsRouted.Fire({ id: "ses_tip_b" })
  task.advance(600)
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  editor.Blur()
  await flush()
  t15 = captured.popover.render(popView, { data: {} })
  assert(getTooltip(t15).props.open === false, "scenario15: session switch clears stale tipReadyId (no ghost card on reopen)")
  const r0a = getListNode(t15).props.renderRow(0)
  r0a.props.onHover({ entered: true })
  task.advance(500)
  await flush()
  t15 = captured.popover.render(popView, { data: {} })
  getListNode(t15).props.renderRow(0).props.onHover({ entered: false })
  t15 = captured.popover.render(popView, { data: {} })
  assert(getTooltip(t15).props.open === false, "scenario15: row leave hides tip (cardHover did not stick across session switch)")
  captured.command.run()
  await flush()
  await resetToBaseSession()
} catch (e) {
  fail("scenario15 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 16: half-open [first, last) visible range
try {
  await resetToBaseSession()
  const closed16 = renderSlotTree("ses_test")
  findByKey(closed16, "rail-strip-surface").props.onScroll({ dy: 48 })
  await flush()
  let tree16 = captured.popover.render(popView, { data: {} })
  let list16 = getListNode(tree16)
  assert(list16.props.scrollToIndex === 12, "scenario16: wheel open requests anchor row 12")

  // [4, 12) excludes row 12. first=4 avoids triggering the user-stepped heuristic.
  list16.props.onVisibleRows({ first: 4, last: 12 })
  await flush()
  list16 = getListNode(captured.popover.render(popView, { data: {} }))
  assert(list16.props.scrollToIndex === 12, "scenario16: anchor === half-open last is not treated as visible yet")

  list16.props.onVisibleRows({ first: 4, last: 13 })
  await flush()
  list16 = getListNode(captured.popover.render(popView, { data: {} }))
  assert(list16.props.scrollToIndex === 2, "scenario16: anchor inside half-open range advances to first row")

  // Now check keyboard cursor targeting with positioning idle.
  captured.command.run() // close
  await flush()
  captured.command.run() // open
  task.advance(100)
  await flush()
  editor.Blur()
  editor.SetText("turn")
  await flush()
  getListNode(captured.popover.render(popView, { data: {} })).props.onVisibleRows({ first: 0, last: 11 })
  await flush()
  for (let i = 0; i < 5; i++) editor.KeyPressed.Fire("ArrowDown")
  await flush()
  list16 = getListNode(captured.popover.render(popView, { data: {} }))
  assert(list16.props.scrollToIndex === 5, "scenario16: ArrowDown requests cursor row 5")
  list16.props.onVisibleRows({ first: 0, last: 5 })
  await flush()
  list16 = getListNode(captured.popover.render(popView, { data: {} }))
  assert(list16.props.scrollToIndex === 5, "scenario16: cursor === half-open last keeps scrollToIndex request")
  list16.props.onVisibleRows({ first: 0, last: 6 })
  await flush()
  list16 = getListNode(captured.popover.render(popView, { data: {} }))
  assert(list16.props.scrollToIndex === undefined, "scenario16: cursor inside half-open range clears scrollToIndex")
  captured.command.run()
  await flush()
  await resetToBaseSession()
} catch (e) {
  fail("scenario16 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 17: row drag click suppression and cleanup
try {
  await resetToBaseSession()
  captured.command.run()
  task.advance(100)
  await flush()
  editor.Blur()
  await flush()
  let tree17 = captured.popover.render(popView, { data: {} })
  let r6 = getListNode(tree17).props.renderRow(6)
  const s0 = scrollCalls.length
  r6.props.onDrag({ phase: "down" })
  r6.props.onDrag({ phase: "move", dx: 12, dy: 0 })
  r6.props.onDrag({ phase: "up" })
  task.advance(500)
  r6 = getListNode(captured.popover.render(popView, { data: {} })).props.renderRow(6)
  r6.props.onPress()
  assert(scrollCalls.length === s0 + 1, "scenario17: click 500ms after drag release is not swallowed as a drag")

  const s1 = scrollCalls.length
  r6 = getListNode(captured.popover.render(popView, { data: {} })).props.renderRow(6)
  r6.props.onDrag({ phase: "down" })
  r6.props.onDrag({ phase: "move", dx: 12, dy: 0 })
  r6.props.onDrag({ phase: "up" })
  r6.props.onPress()
  assert(scrollCalls.length === s1, "scenario17: immediate post-drag press is still suppressed (4px guard intact)")

  r6 = getListNode(captured.popover.render(popView, { data: {} })).props.renderRow(6)
  r6.props.onDrag({ phase: "down" })
  r6.props.onDrag({ phase: "move", dx: 12, dy: 0 }) // no up event delivered
  captured.command.run() // close
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  editor.Blur()
  await flush()
  const s2 = scrollCalls.length
  getListNode(captured.popover.render(popView, { data: {} })).props.renderRow(6).props.onPress()
  assert(scrollCalls.length === s2 + 1, "scenario17: close/reopen clears leftover rowDrag state")
  captured.command.run()
  await flush()
  await resetToBaseSession()
} catch (e) {
  fail("scenario17 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 18: missing Popover service does not wedge open state
try {
  const editor2 = new EditorMock("")
  const tasks2 = new Map()
  let seq2 = 0
  const task2 = {
    delay: (sec, fn) => {
      const id = ++seq2
      tasks2.set(id, { at: sec * 1000, fn })
      return id
    },
    defer: (fn) => task2.delay(0, fn),
    cancel: (id) => tasks2.delete(id),
    advance: (ms) => {
      for (const [id, t] of [...tasks2]) {
        if (t.at <= ms) {
          tasks2.delete(id)
          t.fn()
        }
      }
    },
  }
  const sig2 = () => new Sig()
  const captured2 = {}
  const services2 = {
    Sessions: { Routed: () => ({ id: "ses_np" }), RoutedChanged: sig2() },
    Timeline: {
      Turns: () => [{ messageId: "np_u1", role: "user", text: "np q", timestamp: 1000 }],
      ActiveMessage: () => "np_u1",
      Changed: sig2(),
      ActiveMessageChanged: sig2(),
      ScrollToMessage: () => true,
    },
    Server: {
      EncodeUri: encodeURIComponent,
      RequestAsync: () => Promise.resolve({ ok: true, status: 200, json: { data: [], cursor: {} } }),
    },
    I18n: { Locale: () => ({ id: "en" }), T: (k) => k, Changed: sig2() },
    Store: { Value: (k, d) => ({ Get: () => d, Set: () => {}, Version: () => 0, Changed: sig2() }) },
    // Popover intentionally omitted.
  }
  const pluginMock2 = {
    defineWindow: (fn) => {
      captured2.windowFn = fn
      return fn
    },
  }
  const ctx2 = {
    GetService: (name) => {
      if (!(name in services2)) throw new Error("service unavailable: " + name)
      return services2[name]
    },
    CreateSignal: () => sig2(),
    CreateEditor: () => editor2,
    AddSlot: (s) => {
      captured2.slot = s
    },
    AddPopover: (p) => {
      captured2.popover = p
    },
    AddCommand: (c) => {
      captured2.command = c
    },
    Disposing: sig2(),
  }
  const sb2 = {
    require: (id) => (id === "@opencode/plugin" ? pluginMock2 : ui),
    module: { exports: {} },
    console: sandboxConsole,
    task: task2,
  }
  sb2.exports = sb2.module.exports
  vm.createContext(sb2)
  vm.runInContext(src, sb2, { filename: "init-no-popover.js" })
  captured2.windowFn(ctx2)
  const view2 = makeView()
  const opacityOf = () => findByKey(captured2.slot.render(view2, { sessionId: "ses_np", width: 1200, height: 800 }), "rail-root").props.opacity
  assert(opacityOf() === 0.62, "scenario18: rail starts closed without Popover service")
  captured2.command.run()
  assert(opacityOf() === 0.62, "scenario18: toggle open without Popover does not leave isOpen stuck true")
  captured2.command.run()
  assert(opacityOf() === 0.62, "scenario18: second toggle without Popover stays consistent")
} catch (e) {
  fail("scenario18 threw: " + e.message)
}

// Scenario 19: hover-following date stays steady across row boundaries
try {
  await resetToBaseSession()
  setStoreSettings({ hoverDate: true, hoverFullText: false })
  const baseTs = (day) => new Date(2026, 2, day, 10, 0).getTime()
  hostState.sid = "ses_date"
  hostState.turns = [
    { messageId: "dt_u1", role: "user", text: "day ten active", timestamp: baseTs(10) },
    { messageId: "dt_u2", role: "user", text: "day eleven", timestamp: baseTs(11) },
    { messageId: "dt_u3", role: "user", text: "day twelve", timestamp: baseTs(12) },
    { messageId: "dt_u4", role: "user", text: "day thirteen", timestamp: baseTs(13) },
  ]
  hostState.activeId = "dt_u1" // active row is row 0
  signals.sessionsRouted.Fire({ id: "ses_date" })
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  editor.Blur()
  await flush()

  const dateNow = () =>
    findByKey(captured.popover.render(popView, { data: {} }), "rail-date").children[0].props.__text
  const rowHover = (i, entered) => {
    getListNode(captured.popover.render(popView, { data: {} }))
      .props.renderRow(i)
      .props.onHover({ entered })
  }
  assert(dateNow() === "3月10日", "scenario19: date starts on active row when not hovering")

  rowHover(1, true)
  task.advance(200)
  assert(dateNow() === "3月11日", "scenario19: dwell on row 1 settles date to 3月11日")

  // Cross from row 1 to row 2 without pausing long enough to settle.
  rowHover(1, false)
  assert(dateNow() === "3月11日", "scenario19: row leave does not drop date back to active row at boundary")
  rowHover(2, true)
  assert(dateNow() === "3月11日", "scenario19: immediate enter next row keeps previous stable date")
  task.advance(100)
  assert(dateNow() === "3月11日", "scenario19: mid-debounce still holds previous stable date")
  task.advance(100)
  assert(dateNow() === "3月12日", "scenario19: after 180ms quiet date advances to hovered row 2 (3月12日)")

  // Deliver row 2's leave late, after row 3's enter.
  rowHover(3, true)
  rowHover(2, false)
  task.advance(200)
  assert(dateNow() === "3月13日", "scenario19: late leave from old row cannot cancel new row's debounce")

  // Slide quickly across several rows.
  let cur = 3
  for (const next of [2, 1, 2, 3]) {
    rowHover(cur, false)
    rowHover(next, true)
    task.advance(60)
    assert(dateNow() !== "3月10日", `scenario19: fast slide cur=${cur}->${next} never blips active date`)
    cur = next
  }
  task.advance(200)
  assert(dateNow() === "3月13日", `scenario19: after stopping on row ${cur} date settles to hovered row`)

  findByKey(captured.popover.render(popView, { data: {} }), "rail-header").props.onHover({ entered: true })
  assert(dateNow() === "3月10日", "scenario19: entering header restores active-row date fallback")
  captured.command.run()
  await flush()
  await resetToBaseSession()
} catch (e) {
  fail("scenario19 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 20: failed fetch keeps dirty state, retries on timer without new events, bounded storm and switch cancel
try {
  await resetToBaseSession()
  let incCalls = 0
  let releaseFirst = null
  const mkTurn = (id, text, ts) => ({ messageId: id, role: "user", text, timestamp: ts })
  serverHooks.impl = (method, path, def) => {
    if (/\/message\/[^/?]+$/.test(path)) return def(method, path)
    incCalls++
    if (incCalls === 1) return new Promise((resolve) => { releaseFirst = resolve })
    return def(method, path)
  }
  hostState.turns = [...hostState.turns, mkTurn("r02_u31", "tail thirty one", 1700000101000)]
  signals.timelineChanged.Fire()
  await flush()
  assert(incCalls === 1 && typeof releaseFirst === "function", `scenario20: first incremental fetch in flight (calls=${incCalls})`)

  // Another user message arrives while request 1 is in flight (sets dirty), then request 1 fails.
  hostState.turns = [...hostState.turns, mkTurn("r02_u32", "tail thirty two", 1700000102000)]
  signals.timelineChanged.Fire()
  await flush()
  assert(incCalls === 1, `scenario20: dirty mark during flight does not start parallel fetch (calls=${incCalls})`)
  releaseFirst({ ok: false, status: 503, json: {} })
  await flush()
  assert(incCalls === 1, `scenario20: failed request does not immediately tight-loop (calls=${incCalls})`)

  // No further Timeline events or manual clicks: the backoff timer alone must recover.
  task.advance(30100)
  await flush()
  if (popoverState.open) captured.command.run()
  captured.command.run()
  task.advance(100)
  await flush()
  const tree20 = captured.popover.render(popView, { data: {} })
  const list20 = getListNode(tree20)
  assert(
    incCalls === 2 && list20 && list20.props.count === 32 && list20.props.rowKey(30) === "r02_u31" && list20.props.rowKey(31) === "r02_u32",
    `scenario20: timer retries once after backoff and merges dirty tail without further events (calls=${incCalls}, count=${list20 && list20.props.count})`,
  )
  if (popoverState.open) captured.command.run()
  await flush()
  serverHooks.impl = null
  await resetToBaseSession()

  // Bounded automatic retry storm on an empty Timeline window; immediate failure state and manual retry.
  let stormCalls = 0
  let stormFail = true
  let releaseStorm = null
  hostState.apiUsersOverride = [
    { id: "st_u1", text: "storm recovered one", time: { created: 1000 } },
    { id: "st_u2", text: "storm recovered two", time: { created: 2000 } },
  ]
  serverHooks.impl = (method, path, def) => {
    if (/\/message\/[^/?]+$/.test(path)) return def(method, path)
    stormCalls++
    if (stormFail) {
      if (stormCalls === 1) return new Promise((resolve) => { releaseStorm = resolve })
      return Promise.resolve({ ok: false, status: 503, json: {} })
    }
    return def(method, path)
  }
  hostState.sid = "ses_r02_storm"
  hostState.turns = []
  hostState.activeId = ""
  signals.sessionsRouted.Fire({ id: "ses_r02_storm" })
  await flush()
  captured.command.run()
  await flush()
  let treeStorm = captured.popover.render(popView, { data: {} })
  let emptyRow = findByKey(treeStorm, "rail-empty")
  const textOfEmpty = (row) => row && row.children[0] && row.children[0].props.__text
  assert(
    stormCalls === 1 && !!emptyRow && textOfEmpty(emptyRow) === "loading",
    `scenario20: in-flight full fetch shows loading state while panel already open (got ${textOfEmpty(emptyRow)})`,
  )
  // Resolve failure while panel stays open: no command or Timeline event allowed to cause repaint.
  const changedSig = createdSignals[0]
  const verBeforeFail = changedSig.Version()
  releaseStorm({ ok: false, status: 503, json: {} })
  await flush()
  treeStorm = captured.popover.render(popView, { data: {} })
  emptyRow = findByKey(treeStorm, "rail-empty")
  assert(
    changedSig.Version() > verBeforeFail && !!emptyRow && textOfEmpty(emptyRow) === "loadFailed",
    `scenario20: failure itself fires render signal and switches loading to loadFailed (repainted=${changedSig.Version() > verBeforeFail}, state=${textOfEmpty(emptyRow)})`,
  )
  for (let i = 0; i < 5; i++) {
    task.advance(31100)
    await flush()
  }
  assert(stormCalls === 4, `scenario20: persistent failure stops after bounded automatic retries (1 initial + 3 retries = ${stormCalls})`)
  stormFail = false
  treeStorm = captured.popover.render(popView, { data: {} })
  emptyRow = findByKey(treeStorm, "rail-empty")
  assert(!!emptyRow && typeof emptyRow.props.onPress === "function", "scenario20: error row still clickable after auto-retry budget exhausted")
  if (emptyRow) emptyRow.props.onPress()
  await flush()
  treeStorm = captured.popover.render(popView, { data: {} })
  const listStorm = getListNode(treeStorm)
  assert(
    stormCalls === 5 && listStorm && listStorm.props.count === 2,
    `scenario20: manual retry resets budget and recovers (calls=${stormCalls}, count=${listStorm && listStorm.props.count})`,
  )
  if (popoverState.open) captured.command.run()
  await flush()
  serverHooks.impl = null
  hostState.apiUsersOverride = null
  await resetToBaseSession()

  // Pending retry timer from session A must not fire after switching to session B.
  let oldSessionCalls = 0
  serverHooks.impl = (method, path, def) => {
    if (path.indexOf("/api/session/ses_r02_old/") < 0) return def(method, path)
    oldSessionCalls++
    return Promise.resolve({ ok: false, status: 503, json: {} })
  }
  hostState.sid = "ses_r02_old"
  hostState.turns = []
  hostState.activeId = ""
  signals.sessionsRouted.Fire({ id: "ses_r02_old" })
  await flush()
  assert(oldSessionCalls === 1, `scenario20: old session failure scheduled pending retry (calls=${oldSessionCalls})`)
  hostState.sid = "ses_after_storm"
  hostState.turns = TURNS
  hostState.activeId = "a2"
  signals.sessionsRouted.Fire({ id: "ses_after_storm" })
  await flush()
  task.advance(120000)
  await flush()
  assert(oldSessionCalls === 1, `scenario20: session switch cancels pending retry timer past backoff window (calls=${oldSessionCalls})`)
  serverHooks.impl = null
  await resetToBaseSession()
} catch (e) {
  fail("scenario20 threw: " + e.message)
  serverHooks.impl = null
  hostState.apiUsersOverride = null
  await resetToBaseSession()
}

// Scenario 21: jump expectation final deadline and ScrollToMessage=false rollback
try {
  await resetToBaseSession()
  const origScroll = Services.Timeline.ScrollToMessage
  const activeRowIdx = () => {
    const tree = captured.popover.render(popView, { data: {} })
    const list = getListNode(tree)
    if (!list) return -1
    for (let i = 0; i < 3; i++) if (list.props.renderRow(i).props.fill === "accent-subtle") return i
    return -1
  }
  hostState.sid = "ses_jump_dl"
  hostState.turns = [
    { messageId: "j_u1", role: "user", text: "jump one", timestamp: 1000 },
    { messageId: "j_u2", role: "user", text: "jump two", timestamp: 2000 },
    { messageId: "j_u3", role: "user", text: "jump three", timestamp: 3000 },
  ]
  hostState.activeId = "j_u1"
  signals.sessionsRouted.Fire({ id: "ses_jump_dl" })
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  assert(activeRowIdx() === 0, "scenario21: starts on real active anchor j_u1")

  Services.Timeline.ScrollToMessage = () => true
  hostState.activeId = ""
  signals.activeChanged.Fire("")
  await flush()
  getListNode(captured.popover.render(popView, { data: {} })).props.renderRow(1).props.onPress()
  await flush()
  assert(activeRowIdx() === 1, "scenario21: clicked row j_u2 held as expected target before deadline")
  let heldThrough = true
  for (let i = 0; i < 4; i++) {
    signals.activeChanged.Fire("")
    signals.timelineChanged.Fire()
    task.advance(500)
    await flush()
    if (activeRowIdx() !== 1) heldThrough = false
  }
  assert(heldThrough, "scenario21: repeated timeline/active events keep expectation during 2s window")
  task.advance(1600)
  await flush()
  assert(activeRowIdx() === -1, `scenario21: deadline clears expectation back to real empty anchor (activeIdx=${activeRowIdx()})`)
  signals.timelineChanged.Fire()
  task.advance(2000)
  await flush()
  assert(activeRowIdx() === -1, "scenario21: cleared expectation stays cleared on later timeline events")

  hostState.activeId = "j_u3"
  signals.activeChanged.Fire("j_u3")
  await flush()
  assert(activeRowIdx() === 2, "scenario21: real anchor updates highlight normally after deadline")

  Services.Timeline.ScrollToMessage = () => false
  getListNode(captured.popover.render(popView, { data: {} })).props.renderRow(0).props.onPress()
  await flush()
  assert(activeRowIdx() === 2, "scenario21: ScrollToMessage false rolls back to previous real anchor without new expectation")
  task.advance(5000)
  await flush()
  assert(activeRowIdx() === 2, "scenario21: rollback leaves no stray deadline timer")

  Services.Timeline.ScrollToMessage = origScroll
  if (popoverState.open) captured.command.run()
  await flush()
  await resetToBaseSession()
} catch (e) {
  fail("scenario21 threw: " + e.message)
  Services.Timeline.ScrollToMessage = (sessionId, messageId) => {
    scrollCalls.push({ sessionId, messageId })
    return true
  }
  await resetToBaseSession()
}

// Scenario 22: repeated/overlapping page messages deduped by id with ascending unique order
try {
  await resetToBaseSession()
  let dupPageCalls = 0
  const apiItem = (id, ts) => ({ id, text: `text ${id}`, time: { created: ts } })
  serverHooks.impl = (method, path, def) => {
    if (/\/message\/[^/?]+$/.test(path)) return def(method, path)
    dupPageCalls++
    const q = parseQuery(path)
    if (!q.cursor) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: { data: [apiItem("m3", 3000), apiItem("m2", 2000)], cursor: { next: "C1" } },
      })
    }
    // Page for C1 overlaps m2 with page 1 AND repeats cursor C1 (must stop after this request).
    return Promise.resolve({
      ok: true,
      status: 200,
      json: { data: [apiItem("m2", 2000), apiItem("m1", 1000)], cursor: { next: "C1" } },
    })
  }
  hostState.sid = "ses_dup_page"
  hostState.turns = [
    { messageId: "m1", role: "user", text: "text m1", timestamp: 1000 },
    { messageId: "m2", role: "user", text: "text m2", timestamp: 2000 },
    { messageId: "m3", role: "user", text: "text m3", timestamp: 3000 },
  ]
  hostState.activeId = "m1"
  signals.sessionsRouted.Fire({ id: "ses_dup_page" })
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  const list22 = getListNode(captured.popover.render(popView, { data: {} }))
  const keys22 = list22 ? [0, 1, 2].map((i) => list22.props.rowKey(i)) : []
  assert(dupPageCalls === 2, `scenario22: repeated next cursor still stops pagination at 2 requests (calls=${dupPageCalls})`)
  assert(
    list22 && list22.props.count === 3 && keys22.join(",") === "m1,m2,m3" && new Set(keys22).size === 3,
    `scenario22: overlapping page deduped by message id into unique ascending order (count=${list22 && list22.props.count}, keys=${keys22.join(",")})`,
  )
  if (popoverState.open) captured.command.run()
  await flush()
  serverHooks.impl = null
  await resetToBaseSession()
} catch (e) {
  fail("scenario22 threw: " + e.message)
  serverHooks.impl = null
  await resetToBaseSession()
}

// Scenario 23: visible tail boundary (no shrink on API lag, cut newer ghost items when tail unmatched)
try {
  await resetToBaseSession()
  const lagApi = []
  for (let i = 1; i <= 20; i++) {
    lagApi.push({ id: `lag_u${i}`, text: `lag question ${i}`, time: { created: i * 1000 } })
  }
  hostState.apiUsersOverride = lagApi
  hostState.sid = "ses_vis_lag"
  hostState.turns = [{ messageId: "lag_visible_tail", role: "user", text: "visible newest tail", timestamp: 50000 }]
  hostState.activeId = "lag_visible_tail"
  signals.sessionsRouted.Fire({ id: "ses_vis_lag" })
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  let list23 = getListNode(captured.popover.render(popView, { data: {} }))
  assert(
    list23 && list23.props.count === 20 && list23.props.rowKey(0) === "lag_u1" && list23.props.rowKey(19) === "lag_u20",
    `scenario23: missing visible tail with lagging API keeps full API history instead of shrinking to loaded window (count=${list23 && list23.props.count})`,
  )
  // Once API catches up to the visible tail, incremental fetch merges it.
  lagApi.push({ id: "lag_visible_tail", text: "visible newest tail", time: { created: 50000 } })
  signals.timelineChanged.Fire()
  await flush()
  list23 = getListNode(captured.popover.render(popView, { data: {} }))
  assert(
    list23 && list23.props.count === 21 && list23.props.rowKey(20) === "lag_visible_tail",
    `scenario23: lagging tail merges once API serves it (count=${list23 && list23.props.count})`,
  )
  captured.command.run()
  await flush()

  // API has a message newer than the visible tail, and visible tail id is absent from API: hide the newer item.
  hostState.apiUsersOverride = [
    { id: "cut_u1", text: "cut older prompt", time: { created: 1000 } },
    { id: "cut_ghost", text: "rolled back future prompt", time: { created: 9000 } },
  ]
  hostState.sid = "ses_vis_cut"
  hostState.turns = [
    { messageId: "cut_u1", role: "user", text: "cut older prompt", timestamp: 1000 },
    { messageId: "cut_tail", role: "user", text: "visible tail not yet in API", timestamp: 3000 },
  ]
  hostState.activeId = "cut_tail"
  signals.sessionsRouted.Fire({ id: "ses_vis_cut" })
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  list23 = getListNode(captured.popover.render(popView, { data: {} }))
  assert(
    list23 && list23.props.count === 1 && list23.props.rowKey(0) === "cut_u1",
    `scenario23: unmatched visible tail cuts API items newer than visible tail (count=${list23 && list23.props.count})`,
  )
  captured.command.run()
  await flush()
  hostState.apiUsersOverride = null
  await resetToBaseSession()
} catch (e) {
  fail("scenario23 threw: " + e.message)
  hostState.apiUsersOverride = null
  await resetToBaseSession()
}

// Scenario 24: text hash collision never serves stale text, and cached lowercase search stays correct
try {
  await resetToBaseSession()
  // DJB2 collisions by construction: 33*(+1) + (-33) === 0 at adjacent chars ('a','B') vs ('b','!').
  serverHooks.impl = (method, path, def) => {
    if (/\/message\/[^/?]+$/.test(path)) return def(method, path)
    return Promise.resolve({ ok: false, status: 503, json: {} })
  }
  hostState.sid = "ses_hash_col"
  hostState.turns = [{ messageId: "hc_u1", role: "user", text: "aB", timestamp: 1000 }]
  hostState.activeId = "hc_u1"
  signals.sessionsRouted.Fire({ id: "ses_hash_col" })
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  const labelOf = () => getListNode(captured.popover.render(popView, { data: {} })).props.renderRow(0).children[1].props.__text
  assert(labelOf() === "aB", `scenario24: initial label is aB (got ${labelOf()})`)

  // Same messageId and identical 32-bit hash (5863176) but different text.
  hostState.turns = [{ messageId: "hc_u1", role: "user", text: "b!", timestamp: 1000 }]
  signals.timelineChanged.Fire()
  await flush()
  assert(labelOf() === "b!", `scenario24: same-hash text change updates label instead of reusing stale turn (got ${labelOf()})`)

  editor.SetText("B!")
  await flush()
  const list24 = getListNode(captured.popover.render(popView, { data: {} }))
  assert(list24 && list24.props.count === 1, `scenario24: case-insensitive search matches updated text (count=${list24 && list24.props.count})`)
  editor.SetText("")
  await flush()
  captured.command.run()
  await flush()
  serverHooks.impl = null
  await resetToBaseSession()
} catch (e) {
  fail("scenario24 threw: " + e.message)
  serverHooks.impl = null
  await resetToBaseSession()
}

// Scenario 25: returning from settings restores the current reading window (windowStart), not page 0 or manual browse row
try {
  await resetToBaseSession()
  const settleList = async () => {
    let lastFirst = null
    for (let step = 0; step < 12; step++) {
      const list = getListNode(captured.popover.render(popView, { data: {} }))
      if (!list || list.props.scrollToIndex === undefined) break
      const target = list.props.scrollToIndex
      lastFirst = target
      list.props.onVisibleRows({ first: target, last: target + 11 })
      await flush()
    }
    return lastFirst
  }
  hostState.activeId = "a22"
  signals.activeChanged.Fire("a22")
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  const initialFirst = await settleList()
  assert(
    initialFirst === 16 && getListNode(captured.popover.render(popView, { data: {} })).props.scrollToIndex === undefined,
    `scenario25: initial open settles on current reading window first row 16 (got ${initialFirst})`,
  )

  // User browses list manually to row 4 (firstVisible=4 != windowStart=16).
  getListNode(captured.popover.render(popView, { data: {} })).props.onVisibleRows({ first: 4, last: 15 })
  await flush()
  let tree25 = captured.popover.render(popView, { data: {} })
  findByKey(tree25, "rail-settings-btn").props.onPress()
  await flush()
  tree25 = captured.popover.render(popView, { data: {} })
  assert(
    !getListNode(tree25) && !!findByKey(tree25, "rail-settings"),
    "scenario25: settings view unmounts message list",
  )

  findByKey(tree25, "rail-settings-btn").props.onPress()
  await flush()
  const listBack1 = getListNode(captured.popover.render(popView, { data: {} }))
  assert(
    !!listBack1 && typeof listBack1.props.scrollToIndex === "number",
    `scenario25: exiting settings supplies a concrete scrollToIndex (got ${listBack1 && listBack1.props.scrollToIndex})`,
  )
  const backFirst1 = await settleList()
  assert(
    backFirst1 === 16 && getListNode(captured.popover.render(popView, { data: {} })).props.scrollToIndex === undefined,
    `scenario25: settings roundtrip restores windowStart page (16), not manual browse row (4) or page 0 (got ${backFirst1})`,
  )

  // Move conversation anchor while settings is open (u28 -> windowStart clamps to 30-11=19); return follows new window.
  findByKey(captured.popover.render(popView, { data: {} }), "rail-settings-btn").props.onPress()
  await flush()
  hostState.activeId = "a28"
  signals.activeChanged.Fire("a28")
  await flush()
  findByKey(captured.popover.render(popView, { data: {} }), "rail-settings-btn").props.onPress()
  await flush()
  const backFirst2 = await settleList()
  assert(
    backFirst2 === 19 && getListNode(captured.popover.render(popView, { data: {} })).props.scrollToIndex === undefined,
    `scenario25: when active reading moves during settings, return lands on updated reading window (19) (got ${backFirst2})`,
  )
  captured.command.run()
  await flush()
  await resetToBaseSession()
} catch (e) {
  fail("scenario25 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 26: Live interface language switch (labels, monthDay date, command palette title, text direction, fill layer).
try {
  const loadCat = (rel) => JSON.parse(readFileSync(join(root, "gui/locales", rel), "utf8"))
  const catalogByLang = {}
  const fillByLang = {}
  for (const f of readdirSync(join(root, "gui/locales"))) {
    if (f.endsWith(".json")) catalogByLang[f.slice(0, -5)] = loadCat(f)
  }
  for (const f of readdirSync(join(root, "gui/locales/fill"))) {
    if (f.endsWith(".json")) fillByLang[f.slice(0, -5)] = loadCat("fill/" + f)
  }
  const RTL_LANGS = new Set(["ar", "he", "ur", "pa", "dv", "fa"])
  // Mirrors host plugin-runtime I18n.T lookup: merged(own lang + fill) -> en (bidi-isolated in RTL) -> key.
  const makeHostT = () => (key) => {
    const lang = i18nHooks.localeId
    const ownCat = { ...(fillByLang[lang] || {}), ...(catalogByLang[lang] || {}) }
    if (typeof ownCat[key] === "string") return ownCat[key]
    const enCat = catalogByLang.en || {}
    if (typeof enCat[key] === "string") return RTL_LANGS.has(lang) ? `\u2066${enCat[key]}\u2069` : enCat[key]
    return key
  }

  const ts = new Date(2026, 11, 24, 12, 0).getTime()
  await resetToBaseSession()
  hostState.sid = "ses_i18n"
  hostState.turns = [
    { messageId: "i18n_u1", role: "user", text: "مرحبا بالعالم", timestamp: ts },
    { messageId: "i18n_u2", role: "user", text: "plain prompt text", timestamp: ts },
  ]
  hostState.activeId = "i18n_u2"
  signals.sessionsRouted.Fire({ id: "ses_i18n" })
  await flush()

  i18nHooks.t = makeHostT()
  i18nHooks.localeId = "zh"
  signals.i18nChanged.Fire({ id: "zh" })
  await flush()
  captured.command.run()
  task.advance(100)
  await flush()
  editor.Blur()
  await flush()

  const dateInfo = { calls: [] }
  i18nHooks.date = (ms, style) => {
    dateInfo.calls.push({ ms, style })
    return style === "monthDay" ? `HOST_MD:${ms}` : `HOST_OTHER:${style}`
  }
  const headerDateNode = (t) => findByKey(t, "rail-date")
  let t26 = captured.popover.render(popView, { data: {} })
  const searchFieldProps = (t) => findByKey(t, "rail-search-field").props
  const rowTextNode = (t, text) => {
    for (const n of walk(t)) if (n.type === "text" && n.props.__text === text) return n
    return null
  }
  assert(
    searchFieldProps(t26).placeholder === catalogByLang.zh.search,
    `scenario26: zh search placeholder comes from zh.json (got ${searchFieldProps(t26).placeholder})`,
  )
  const list26 = getListNode(t26)
  const r0 = list26 && list26.props.renderRow(0)
  const r1 = list26 && list26.props.renderRow(1)
  assert(
    !!rowTextNode(r0, "مرحبا بالعالم") &&
      rowTextNode(r0, "مرحبا بالعالم").props.dir === "auto" &&
      !!rowTextNode(r1, "plain prompt text") &&
      rowTextNode(r1, "plain prompt text").props.dir === "auto",
    "scenario26: row prompt texts (both Arabic and Latin scripts) use dir auto for bidi",
  )

  // Switch to French while panel is open (no close/reopen).
  i18nHooks.localeId = "fr"
  signals.i18nChanged.Fire({ id: "fr", tag: "fr", name: "Français", direction: "ltr" })
  await flush()
  t26 = captured.popover.render(popView, { data: {} })
  const activeToggles = commandBook.filter((e) => e.spec.id === "toggle")
  assert(
    activeToggles.length === 1 && captured.command.title === catalogByLang.fr["command.toggle"] && captured.command.title !== catalogByLang.zh["command.toggle"],
    `scenario26: language switch re-registers one toggle command with French palette title (count=${activeToggles.length}, title=${captured.command && captured.command.title})`,
  )
  assert(
    searchFieldProps(t26).placeholder === catalogByLang.fr.search,
    `scenario26: open panel search placeholder switches to French immediately (got ${searchFieldProps(t26).placeholder})`,
  )
  // Full-text hover card text also follows prompt bidi direction.
  setStoreSettings({ hoverFullText: true })
  getListNode(t26).props.renderRow(0).props.onHover({ entered: true })
  task.advance(600)
  await flush()
  t26 = captured.popover.render(popView, { data: {} })
  const tipCard26 = findByKey(t26, "rail-tip-card")
  const tipText26 = tipCard26 && tipCard26.children && tipCard26.children[0]
  assert(
    !!tipText26 && tipText26.props.dir === "auto",
    `scenario26: full-text hover card text uses dir auto (got ${tipText26 && tipText26.props.dir})`,
  )
  // Clear hover state before moving to settings so tip timers do not linger.
  getListNode(t26) && getListNode(t26).props.renderRow(0).props.onHover({ entered: false })
  task.advance(200)
  await flush()
  assert(
    headerDateNode(t26).props.w >= 68,
    `scenario26: date box width widened to fit longer localized month-day strings (w=${headerDateNode(t26).props.w})`,
  )
  assert(
    dateInfo.calls.length > 0 && dateInfo.calls.every((c) => c.style === "monthDay") && headerDateNode(t26).children[0].props.__text === `HOST_MD:${ts}`,
    `scenario26: header date uses host I18n.Date(ms, "monthDay") output (got ${headerDateNode(t26).children[0].props.__text})`,
  )

  // Open settings while in French and check translated setting labels.
  findByKey(t26, "rail-settings-btn").props.onPress()
  await flush()
  const tSetFr = captured.popover.render(popView, { data: {} })
  const lblHoverDate = findByKey(tSetFr, "set-lbl-hoverDate")
  assert(
    !!lblHoverDate && lblHoverDate.props.__text === catalogByLang.fr.setHoverDate && lblHoverDate.props.shrink === true,
    `scenario26: open settings labels switch to French and can shrink (got ${lblHoverDate && lblHoverDate.props.__text})`,
  )

  // Switch to Kabyle (kab) which lives in locales/fill/kab.json like official plugins.
  findByKey(tSetFr, "rail-settings-btn").props.onPress()
  await flush()
  i18nHooks.localeId = "kab"
  signals.i18nChanged.Fire({ id: "kab" })
  await flush()
  t26 = captured.popover.render(popView, { data: {} })
  assert(
    searchFieldProps(t26).placeholder === fillByLang.kab.search && !!fillByLang.kab.search,
    `scenario26: kab fills from gui/locales/fill/kab.json via host fill layer (got ${searchFieldProps(t26).placeholder})`,
  )
  assert(
    captured.command.title === fillByLang.kab["command.toggle"],
    `scenario26: command palette title also follows kab fill translation (got ${captured.command.title})`,
  )

  // Switch to Arabic (RTL) and verify native Arabic strings + tip card dir auto.
  i18nHooks.localeId = "ar"
  i18nHooks.direction = "rtl"
  signals.i18nChanged.Fire({ id: "ar", tag: "ar", name: "العربية", direction: "rtl" })
  await flush()
  t26 = captured.popover.render(popView, { data: {} })
  assert(
    searchFieldProps(t26).placeholder === catalogByLang.ar.search && !!searchFieldProps(t26).placeholder,
    `scenario26: Arabic locale renders Arabic placeholder rather than key/English (got ${searchFieldProps(t26).placeholder})`,
  )

  await resetToBaseSession()
} catch (e) {
  fail("scenario26 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 27: All 64 locale catalogs produce valid non-key strings through host lookup chain; Date fallback is safe.
try {
  const loadCat = (rel) => JSON.parse(readFileSync(join(root, "gui/locales", rel), "utf8"))
  const expected64 = [
    "en", "zh", "zht", "ko", "de", "es", "fr", "da", "ja", "pl", "ru", "uk", "bs", "ar", "he", "no", "br",
    "th", "tr", "hi", "nl", "id", "vi", "it", "ur", "pa", "az", "fi", "sv", "am", "bg", "bn", "ca", "cs", "dv",
    "dz", "el", "et", "fa", "fo", "hr", "hu", "hy", "is", "ka", "kab", "km", "lo", "lt", "lv", "mk", "mn", "ms",
    "my", "ne", "ro", "si", "sk", "sl", "sq", "sr", "tg", "tk", "uz",
  ]
  let missingCount = 0
  for (const id of expected64) {
    let cat = null
    try { cat = loadCat(id + ".json") } catch { /* fall through to fill layer like host Catalogs */ }
    if (!cat) {
      try { cat = loadCat("fill/" + id + ".json") } catch { /* counted below */ }
    }
    const en = loadCat("en.json")
    for (const k of Object.keys(en)) {
      const v = cat && (cat[k] || en[k])
      if (typeof v !== "string" || !v || v === k) missingCount++
    }
  }
  assert(missingCount === 0, `scenario27: all 64 official locale ids resolve all 13 message keys via host chain (missing=${missingCount})`)

  // Distinct regional/script locales are not silently identical to English or simplified Chinese.
  const zht = loadCat("zht.json")
  const zh = loadCat("zh.json")
  assert(zht.search !== zh.search && zht.search === "搜尋", "scenario27: Traditional Chinese (zht id, not zh-TW) uses Traditional terms")

  // Host I18n.Date unavailable or throwing falls back to legacy month-day format without crashing.
  await resetToBaseSession()
  captured.command.run()
  task.advance(100)
  await flush()
  editor.Blur()
  await flush()
  i18nHooks.localeId = "fr"
  i18nHooks.date = () => {
    throw new Error("simulated host Date failure")
  }
  signals.i18nChanged.Fire({ id: "fr" })
  await flush()
  const dateTextFallback = findByKey(captured.popover.render(popView, { data: {} }), "rail-date").children[0].props.__text
  assert(
    typeof dateTextFallback === "string" && dateTextFallback.length >= 4 && !dateTextFallback.includes("NaN"),
    `scenario27: throwing host I18n.Date falls back to readable month-day text (got "${dateTextFallback}")`,
  )
  await resetToBaseSession()
} catch (e) {
  fail("scenario27 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 28: user anchor outside the loaded window keeps its own id (no older-turn substitution, no stale cache)
try {
  await resetToBaseSession()
  const s28Initial = [
    { messageId: "s28_u1", role: "user", text: "s28 first prompt", timestamp: 1000 },
    { messageId: "s28_u2", role: "user", text: "s28 second prompt", timestamp: 2000 },
  ]
  hostState.turns = s28Initial.slice()
  hostState.apiUsersOverride = s28Initial.map((t) => ({ id: t.messageId, text: t.text, time: { created: t.timestamp } }))
  hostState.sid = "ses_s28"
  hostState.activeId = "s28_u3" // user anchor newer than loaded timeline window, t=3000
  serverHooks.impl = (method, path, def) => {
    if (/\/message\/s28_u3$/.test(path)) {
      return Promise.resolve({ ok: true, status: 200, json: { data: { id: "s28_u3", type: "user", time: { created: 3000 } } }, text: "" })
    }
    return def(method, path)
  }
  signals.sessionsRouted.Fire({ id: "ses_s28" })
  await flush()

  // Identify active ticks by style semantics (accent fill without opacity), not
  // width, so a width tweak cannot silently turn this filter into an empty list.
  const stripActiveKeys28 = (tree) => {
    const col = findByKey(tree, "rail-strip-col")
    if (!col) return []
    return (col.children || [])
      .filter((r) => {
        const p = r.children && r.children[0] && r.children[0].props
        return !!p && p.fill === "accent" && p.opacity === undefined
      })
      .map((r) => r.props.key)
  }
  assert(
    stripActiveKeys28(renderSlotTree("ses_s28")).length === 0,
    `scenario28: out-of-window user anchor must not highlight an older loaded turn (got ${stripActiveKeys28(renderSlotTree("ses_s28")).join(",")})`,
  )

  hostState.activeId = "s28_u1"
  signals.activeChanged.Fire("s28_u1")
  await flush()
  assert(
    stripActiveKeys28(renderSlotTree("ses_s28")).join(",") === "s28_u1",
    "scenario28: switching to in-window user anchor highlights its own tick",
  )
  const s28ActiveRow = (findByKey(renderSlotTree("ses_s28"), "rail-strip-col").children || []).find(
    (r) => r.props && r.props.key === "s28_u1",
  )
  assert(
    !!(s28ActiveRow && s28ActiveRow.children[0].props.w === 20),
    `scenario28: active tick keeps the 20px width style (got ${s28ActiveRow && s28ActiveRow.children[0].props.w})`,
  )

  hostState.activeId = "s28_u3"
  signals.activeChanged.Fire("s28_u3")
  await flush()
  assert(
    stripActiveKeys28(renderSlotTree("ses_s28")).length === 0,
    "scenario28: anchor cache for out-of-window user anchor is not polluted by an older turn",
  )

  // Once s28_u3 enters the loaded list, its own tick lights up.
  const s28All = s28Initial.concat([{ messageId: "s28_u3", role: "user", text: "s28 third prompt", timestamp: 3000 }])
  hostState.turns = s28All
  hostState.apiUsersOverride = s28All.map((t) => ({ id: t.messageId, text: t.text, time: { created: t.timestamp } }))
  signals.timelineChanged.Fire({})
  await flush()
  assert(
    stripActiveKeys28(renderSlotTree("ses_s28")).join(",") === "s28_u3",
    `scenario28: once s28_u3 reaches loaded list its own tick lights up (got ${stripActiveKeys28(renderSlotTree("ses_s28")).join(",")})`,
  )
  serverHooks.impl = null
  await resetToBaseSession()
} catch (e) {
  serverHooks.impl = null
  fail("scenario28 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 29: >5000 API users with loaded window entirely older than retained slice falls back to loaded users
try {
  await resetToBaseSession()
  const bigS29 = []
  for (let i = 1; i <= 6000; i++) bigS29.push({ id: `s29_u${i}`, text: `s29 question ${i}`, time: { created: 1700000000000 + i * 1000 } })
  hostState.apiUsersOverride = bigS29
  hostState.turns = bigS29.slice(0, 12).map((m) => ({ messageId: m.id, role: "user", text: m.text, timestamp: m.time.created }))
  hostState.sid = "ses_s29"
  hostState.activeId = "s29_u5"
  signals.sessionsRouted.Fire({ id: "ses_s29" })
  await flush()

  const closedTree29 = renderSlotTree("ses_s29")
  const strip29 = findByKey(closedTree29, "rail-strip")
  const stripCol29 = findByKey(closedTree29, "rail-strip-col")
  const stripKeys29 = stripCol29 ? stripCol29.children.map((r) => r.props.key) : []
  assert(
    !!strip29 && strip29.props.h === 49 + 11 * 24 + 14 && stripKeys29.length === 11 && stripKeys29[0] === "s29_u1",
    `scenario29: closed rail strip stays visible with loaded older users when API window >5000 (h=${strip29 && strip29.props.h}, keys=${stripKeys29.length})`,
  )
  assert(
    stripKeys29.indexOf("s29_u1001") < 0 && stripKeys29.every((k) => /^s29_u([1-9]|1[0-1])$/.test(k)),
    "scenario29: fallback list never leaks messages beyond the visible older window",
  )

  captured.command.run()
  task.advance(100)
  await flush()
  const openTree29 = captured.popover.render(popView, { data: {} })
  const list29 = getListNode(openTree29)
  assert(
    !!list29 && list29.props.count === 12 && !findByKey(openTree29, "rail-empty"),
    `scenario29: opening panel renders loaded user list instead of empty noTurns state (count=${list29 && list29.props.count})`,
  )
  assert(
    !!list29 && list29.props.renderRow(0).props.key === "s29_u1" && list29.props.renderRow(11).props.key === "s29_u12",
    "scenario29: list rows match visible loaded users in chronological order",
  )
  await resetToBaseSession()
} catch (e) {
  fail("scenario29 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 30: closing with search (host deferred Changed + queued Popover.Close) and host-initiated close leave no positioning residue
try {
  const s30Turns = []
  for (let i = 0; i < 40; i++) s30Turns.push({ messageId: `s30_u${i}`, role: "user", text: `s30 prompt ${i}`, timestamp: 10000 + i * 1000 })

  const firstStripIdx30 = (sid) => {
    const col = findByKey(renderSlotTree(sid), "rail-strip-col")
    const k = col && col.children && col.children[0] ? String(col.children[0].props.key) : ""
    return Number(k.split("_u")[1])
  }

  const expectEdgeDwellAfterClose30 = async (sid, label) => {
    const w1 = firstStripIdx30(sid)
    const midIdx = w1 + 2
    const edgeIdx = w1 + 10
    if (!(edgeIdx < 39)) throw new Error(`${label}: window index ${w1} too close to tail for deterministic edge check`)
    hostState.activeId = `s30_u${midIdx}`
    signals.activeChanged.Fire(hostState.activeId)
    await flush()
    const w2 = firstStripIdx30(sid)
    assert(w2 === w1, `${label}: interior active change does not move window (${w1} -> ${w2})`)
    hostState.activeId = `s30_u${edgeIdx}`
    signals.activeChanged.Fire(hostState.activeId)
    const immediate = firstStripIdx30(sid)
    assert(
      immediate === w2,
      `${label}: closing must not leave posTarget armed that skips 140ms edge dwell (0ms window ${w2} -> ${immediate})`,
    )
    task.advance(160)
    await flush()
    const after = firstStripIdx30(sid)
    assert(after === w2 + 5, `${label}: after 140ms dwell window pages normally (${w2} -> ${after}, expected ${w2 + 5})`)
  }

  const runDeferredClose30 = async (sid, searchTerm, label) => {
    await resetToBaseSession()
    hostState.turns = s30Turns.slice()
    hostState.apiUsersOverride = null
    hostState.sid = sid
    hostState.activeId = "s30_u20"
    signals.sessionsRouted.Fire({ id: sid })
    await flush()

    const origSetText = editor.SetText.bind(editor)
    const origPopClose = Services.Popover.Close.bind(Services.Popover)
    let pendingEditorText = null
    let queuedClose = false
    try {
      editor.SetText = (t) => {
        if (editor.text !== t) {
          editor.text = t
          editor.ver++
          pendingEditorText = t
        }
      }
      Services.Popover.Close = () => {
        queuedClose = true
      }

      captured.command.run()
      task.advance(120)
      await flush()
      for (let k = 0; k < 5; k++) {
        const lv = getListNode(captured.popover.render(popView, { data: {} }))
        if (!lv || lv.props.scrollToIndex === undefined) break
        const target = lv.props.scrollToIndex
        lv.props.onVisibleRows({ first: target, last: target + 11 })
        await flush()
      }

      if (searchTerm) {
        editor.text = searchTerm
        editor.ver++
        editor.Changed.Fire(searchTerm)
        await flush()
      }

      // Close via command (closePanel): SetText queues no sync Changed; Popover.Close is queued by host.
      captured.command.run()
      // Host main loop fires the watched Changed before running the queued Close.
      if (pendingEditorText !== null) {
        const p = pendingEditorText
        pendingEditorText = null
        editor.Changed.Fire(p)
      }
      if (queuedClose) {
        queuedClose = false
        popoverState.open = false
      }
      await flush()
    } finally {
      editor.SetText = origSetText
      Services.Popover.Close = origPopClose
      popoverState.open = false
    }
    await expectEdgeDwellAfterClose30(sid, label)
  }

  await runDeferredClose30("ses_s30_search", "s30 prompt 2", "scenario30 search-close")
  await runDeferredClose30("ses_s30_plain", "", "scenario30 empty-close control")

  // Host-initiated close after the 0.4s open grace: syncPopDown clears positioning.
  await resetToBaseSession()
  hostState.turns = s30Turns.slice()
  hostState.apiUsersOverride = null
  hostState.sid = "ses_s30_hostclose"
  hostState.activeId = "s30_u20"
  signals.sessionsRouted.Fire({ id: "ses_s30_hostclose" })
  await flush()
  captured.command.run()
  task.advance(500) // past 0.4s pendingOpen grace so host registration is fully settled
  await flush()
  editor.SetText("s30 prompt 2")
  await flush()
  popoverState.open = false // host closed popover without plugin closePanel
  const stripBox30 = findByKey(renderSlotTree("ses_s30_hostclose"), "rail-strip-visual-box")
  stripBox30.props.onHover({ entered: true }) // stripHover calls syncPopDown()
  stripBox30.props.onHover({ entered: false })
  task.advance(200)
  await flush()
  await expectEdgeDwellAfterClose30("ses_s30_hostclose", "scenario30 host-close syncPopDown after grace")

  // Host-initiated close during the 0.4s grace: the reconcile timer calls closePanel().
  await resetToBaseSession()
  hostState.turns = s30Turns.slice()
  hostState.apiUsersOverride = null
  hostState.sid = "ses_s30_graceclose"
  hostState.activeId = "s30_u20"
  signals.sessionsRouted.Fire({ id: "ses_s30_graceclose" })
  await flush()
  captured.command.run()
  task.advance(120) // still inside 0.4s pendingOpen grace
  await flush()
  editor.SetText("s30 prompt 2")
  await flush()
  popoverState.open = false // host dismissed popover during grace period
  task.advance(400) // cross the 0.4s pendingOpen reconcile timer -> closePanel()
  await flush()
  await expectEdgeDwellAfterClose30("ses_s30_graceclose", "scenario30 host-close during grace reconcile")

  await resetToBaseSession()
} catch (e) {
  fail("scenario30 threw: " + e.message)
  await resetToBaseSession()
}

// Scenario 31: pinned panel hover leave repaints and clears preview; empty incremental fetch cooldown
try {
  await resetToBaseSession()
  captured.command.run() // pinned = true
  task.advance(100)
  await flush()
  for (let k = 0; k < 5; k++) {
    const lv = getListNode(captured.popover.render(popView, { data: {} }))
    if (!lv || lv.props.scrollToIndex === undefined) break
    const target = lv.props.scrollToIndex
    lv.props.onVisibleRows({ first: target, last: target + 11 })
    await flush()
  }
  let nonActiveIdx = -1
  {
    const lv = getListNode(captured.popover.render(popView, { data: {} }))
    for (let i = 0; i < lv.props.count; i++) {
      if (lv.props.renderRow(i).props.fill !== "accent-subtle") {
        nonActiveIdx = i
        break
      }
    }
  }
  assert(nonActiveIdx >= 0, "scenario31: found a non-active row to hover")
  getListNode(captured.popover.render(popView, { data: {} })).props.renderRow(nonActiveIdx).props.onHover({ entered: true })
  task.advance(200) // let tip/stable-hover timers fire while hovering
  await flush()
  const preLeaveRow = getListNode(captured.popover.render(popView, { data: {} })).props.renderRow(nonActiveIdx)
  assert(preLeaveRow.props.fill === "surface-hover", "scenario31: row preview is visible before leaving panel")

  const panelFrame = findByKey(captured.popover.render(popView, { data: {} }), "rail-panel")
  const verSum = () => createdSignals.reduce((s, sig) => s + sig.Version(), 0)
  const beforeLeaveVer = verSum()
  panelFrame.props.onHover({ entered: false })
  const afterLeaveVer = verSum()
  assert(afterLeaveVer > beforeLeaveVer, "scenario31: pinned panel leave triggers immediate repaint signal")

  task.advance(300)
  await flush()
  const afterTree = captured.popover.render(popView, { data: {} })
  const afterList = getListNode(afterTree)
  assert(!!afterList, "scenario31: pinned panel stays open after mouse leaves")
  let anyHoverFill = false
  for (let i = 0; i < afterList.props.count; i++) {
    if (afterList.props.renderRow(i).props.fill === "surface-hover") anyHoverFill = true
  }
  assert(!anyHoverFill, "scenario31: row hover preview highlight is cleared after panel leave")
  const stripAfter31 = renderSlotTree()
  let anyPreviewTick = false
  for (const n of walk(stripAfter31)) {
    if (n.props && n.props.opacity === 0.5 && n.props.w === 16) anyPreviewTick = true
  }
  assert(!anyPreviewTick, "scenario31: strip preview tick is also cleared after panel leave")
  await resetToBaseSession()

  // API lags behind visible tail: repeated Timeline.Changed within cooldown issues at most one incremental request.
  hostState.turns = [{ messageId: "s31_local_new", role: "user", text: "local newest not yet in api", timestamp: 50000 }]
  hostState.apiUsersOverride = [{ id: "s31_api_tail", text: "api known tail", time: { created: 10000 } }]
  let listCalls31 = 0
  serverHooks.impl = (method, path, def) => {
    if (!/\/message\/[^/?]+$/.test(path)) listCalls31++
    return def(method, path)
  }
  hostState.sid = "ses_s31"
  hostState.activeId = "s31_local_new"
  signals.sessionsRouted.Fire({ id: "ses_s31" })
  await flush()
  const callsBeforeBurst = listCalls31
  for (let i = 0; i < 6; i++) {
    signals.timelineChanged.Fire({})
    await flush()
  }
  const burstCalls = listCalls31 - callsBeforeBurst
  assert(
    burstCalls === 1,
    `scenario31: 6 Timeline.Changed events during API lag cause only 1 incremental request inside cooldown (got ${burstCalls})`,
  )
  task.advance(1600)
  await flush()
  signals.timelineChanged.Fire({})
  await flush()
  assert(
    listCalls31 - callsBeforeBurst === 2,
    `scenario31: after 1.5s cooldown expires the next event triggers recovery fetch (total extra=${listCalls31 - callsBeforeBurst})`,
  )
  serverHooks.impl = null
  await resetToBaseSession()
} catch (e) {
  serverHooks.impl = null
  fail("scenario31 threw: " + e.message)
  await resetToBaseSession()
}

if (consoleErrors.length) fail(`console.error captured: ${consoleErrors[0]}`)
console.log(failures ? `\n${failures} failure(s)` : "\nall simulated-host checks passed")
process.exit(failures ? 1 : 0)
