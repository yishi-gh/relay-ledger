import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import test from "node:test"

const require = createRequire(import.meta.url)
const ts = require("typescript")
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const HOUR = 3600000
const DAY = 24 * HOUR
const NOW = Date.parse("2026-11-11T02:23:00Z")
const MAX_T = Date.parse("2026-11-10T15:30:00Z")
const PREFERENCES = "relay-ledger:preferences:v1"
const LAST_RANGE = "relay-ledger:last-range"
const plain = (value) => JSON.parse(JSON.stringify(value))

function textContent(value) {
  if (Array.isArray(value)) return value.map(textContent).join("")
  if (value && typeof value === "object" && value.props) return textContent(value.props.children)
  return value == null ? "" : String(value)
}

function deferred() {
  let resolvePromise
  const promise = new Promise((resolve) => { resolvePromise = resolve })
  return { promise, resolve: resolvePromise }
}

function profitFixture(range, granularity) {
  return {
    ...range, granularity,
    buckets: [
      { label: granularity === "hour" ? "2026-11-11 08:00" : "2026-11-10" },
      { label: granularity === "hour" ? "2026-11-11 09:00" : "2026-11-11" },
    ],
    sites: [
      { account_id: "a", name: "A", revenue: 30, cost: 4 },
      { account_id: "b", name: "B", revenue: 130, cost: 9 },
      { account_id: "ext", name: "外部", kind: "external", revenue: 1400, cost: 0 },
    ],
    series: {
      revenue_by_site: { a: [10, 20], b: [100, 30], ext: [700, 700] },
      revenue_by_channel: [
        { channel_id: 1, channel_name: "渠道甲", account_id: "a", points: [10, 20] },
        { channel_id: 2, channel_name: "渠道乙", account_id: "b", points: [100, 30] },
        { channel_id: 3, channel_name: "外部渠道", account_id: "ext", points: [700, 700] },
      ],
      cost_by_site: { a: [4, null], b: [null, 9], ext: [0, 0] },
    },
    quality: { accounts_missing_balance: ["b"] },
    unmapped: { revenue: 5 },
  }
}

/** 编译并执行真实 TS 模块；仅隔离 UI 组件与 React hooks，不复制业务实现。 */
function runtime({ stored = {}, defaultRange, href = "http://localhost/?view=overview", metaMaxT = MAX_T, entry = "src/App.tsx", exportName = "App", props = {} } = {}) {
  let now = NOW
  const storage = new Map(Object.entries(stored))
  const storageReads = new Map()
  if (defaultRange) {
    const defaults = JSON.parse(readFileSync(resolve(root, "../shared/settings-defaults.json"), "utf8"))
    storage.set(PREFERENCES, JSON.stringify({ display: defaults.display, refresh: { ...defaults.refresh, defaultRange } }))
  }
  const requests = []
  const collectionRequests = []
  let collectionReply = null
  let viewReply = null
  const failures = new Set()
  const held = new Map()
  const timers = new Map()
  let nextTimerId = 0
  const windowListeners = new Map()
  const documentListeners = new Map()
  const historyCalls = []
  const window = {
    location: new URL(href),
    localStorage: {
      getItem(key) { storageReads.set(key, (storageReads.get(key) ?? 0) + 1); return storage.get(key) ?? null },
      setItem(key, value) { storage.set(key, value) },
    },
    addEventListener(name, fn) { windowListeners.set(name, fn) },
    removeEventListener(name) { windowListeners.delete(name) },
    setTimeout(callback, delay) { const id = ++nextTimerId; timers.set(id, { callback, delay }); return id },
    clearTimeout(id) { timers.delete(id) },
    history: { state: { existing: true }, ...Object.fromEntries(["pushState", "replaceState"].map((method) => [method, (state, title, url) => {
      historyCalls.push({ method, state, url })
      window.location = new URL(url, window.location)
    }])) },
  }
  const document = {
    hidden: false,
    addEventListener(name, fn) { documentListeners.set(name, fn) },
    removeEventListener(name) { documentListeners.delete(name) },
  }
  const slots = []
  let hookIndex = 0
  let effects = []
  let dirty = true
  let tree
  let pendingLazyCount = 0
  const expandLazy = (node) => {
    if (Array.isArray(node)) return node.map(expandLazy)
    if (!node || typeof node !== "object") return node
    if (typeof node.type === "function" && node.type._isLazy) {
      return expandLazy(node.type(node.props))
    }
    const children = node.props?.children
    if (children === undefined) return node
    return { ...node, props: { ...node.props, children: expandLazy(children) } }
  }
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  const react = {
    useState(initial) {
      const index = hookIndex++
      if (!slots[index]) slots[index] = { value: typeof initial === "function" ? initial() : initial }
      return [slots[index].value, (next) => {
        const value = typeof next === "function" ? next(slots[index].value) : next
        if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true }
      }]
    },
    useRef(initial) {
      const index = hookIndex++
      return slots[index] ??= { current: initial }
    },
    useMemo(callback, deps) {
      const index = hookIndex++
      if (!slots[index] || !sameDeps(slots[index].deps, deps)) slots[index] = { value: callback(), deps }
      return slots[index].value
    },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps) },
    useEffect(callback, deps) {
      const index = hookIndex++
      if (!slots[index] || !sameDeps(slots[index].deps, deps)) {
        effects.push(() => {
          slots[index]?.cleanup?.()
          slots[index] = { deps, cleanup: callback() }
        })
      }
    },
    useLayoutEffect(callback, deps) {
      return react.useEffect(callback, deps)
    },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
    memo(Component) { return Component },
    Suspense({ children }) { return children ?? null },
    createContext(defaultValue) {
      return {
        _defaultValue: defaultValue,
        Provider({ children }) { return children ?? null },
      }
    },
    useContext(context) { return context?._defaultValue },
    useId() { return "test-id" },
    lazy(loader) {
      let Loaded = null
      let pending = null
      function LazyProxy(proxyProps) {
        if (Loaded) return jsx(Loaded, proxyProps)
        if (!pending) {
          pendingLazyCount += 1
          pending = Promise.resolve(loader())
            .then((mod) => {
              Loaded = mod?.default ?? mod
              dirty = true
            })
            .finally(() => {
              pendingLazyCount = Math.max(0, pendingLazyCount - 1)
            })
        }
        return null
      }
      LazyProxy._isLazy = true
      return LazyProxy
    },
  }
  const jsx = (type, props) => ({ type, props })
  const ui = new Proxy({}, { get: (_target, key) => key === "__esModule" ? true : String(key) })
  const context = vm.createContext({
    console, window, document, URL, URLSearchParams, AbortController,
    setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
    Date: class extends Date { static now() { return now } },
    fetch: async (input, options) => {
      const url = new URL(input)
      if (url.pathname === "/api/refresh") {
        collectionRequests.push({ url, options })
        if (collectionReply) return collectionReply(url, options)
        return Response.json({ groups: [{ resource: "logs", request_id: 1, completed_id: 1, state: "fresh", last_success_at: now - 1000, last_attempt_at: now - 1000, retry_at: null, error: null }], revision: "fixture" })
      }
      requests.push({ url, options })
      if (url.pathname === "/api/settings") {
        return Response.json({ error: { message: "settings disabled in fixture" } }, { status: 503 })
      }
      if (url.pathname === "/api/view") {
        const name = url.searchParams.get("name") || "overview"
        const rangeType = url.searchParams.get("range")
        const fromParam = url.searchParams.get("from")
        const toParam = url.searchParams.get("to")
        const range = fromParam && toParam
          ? { from: Number(fromParam), to: Number(toParam) }
          : rangeType === "today"
            ? { from: Date.parse("2026-11-10T16:00:00Z"), to: now }
            : rangeType === "7d"
              ? { from: Date.parse("2026-11-04T16:00:00Z"), to: metaMaxT ?? now }
              : { from: Date.parse("2026-11-09T16:00:00Z"), to: metaMaxT ?? now }
        if (held.has(range.from)) await held.get(range.from).promise
        if (held.has(name)) await held.get(name).promise
        if (viewReply) return viewReply({ url, options, name, rangeType, range })
        if (failures.has("/api/view") || failures.has(name)) {
          return Response.json({ error: { message: `fixture ${url.pathname}` } }, { status: 503 })
        }
        const granularity = range.to - range.from > 36 * HOUR ? "day" : "hour"
        const meta = { max_t: metaMaxT, rows: 10, site_name: "测试站" }
        const profit = profitFixture(range, granularity)
        const channels = { rows: [{ channel_id: 1, channel_name: "渠道甲", revenue: 30 }] }
        const groups = { groups: [{ group_name: "g", revenue: 10 }] }
        const users = { users: [{ user_name: "u1", revenue: 30 }], total_revenue: 100 }
        const models = { models: [{ model: "gpt-4o", revenue: 50, requests: 10, tokens: 1000, share: 1, per_1e8: 5 }], total_revenue: 50 }
        const capital = { range, accounts: [{ account_id: "a", balance: 42 }], total: { balance: 42 } }
        const status = {
          from: range.from,
          to: range.to,
          level: name === "groups_detail" ? "group" : "channel",
          bucket: granularity === "hour" ? "15m" : "1h",
          components: [],
          overall: { requests: 0, errors: 0, uptime: null },
          coverage: { errors_since: null, errors_available: false },
        }
        const viewBodies = {
          overview: {
            meta,
            range,
            overview: { range, revenue: 1000, requests: 500, tokens: { total: 900 }, cache_rate: 0.4 },
            trend: { granularity, points: [{ bucket: "2026-11-11 08:00", requests: 7, tokens: 70, cache_rate: 0.5 }] },
            profit,
            capital,
            accounts_sync: [{ id: "a", name: "A", last_sync: now - 1000, status: "ok" }],
            quality_summary: { collect_errors: [] },
            channel_shares: channels,
          },
          profit: { meta, range, profit },
          rank: { meta, range, channels, groups, users, models, profit_sites: profit.sites, status_channel: status },
          models: { meta, range, models },
          channels_detail: { meta, range, channels, status },
          groups_detail: { meta, range, groups, status },
          upstreams: {
            meta,
            range,
            upstreams: { accounts: [{ account_id: "a", name: "A", status: "complete" }] },
            capital,
            profit_sites: profit.sites,
            profit_quality: profit.quality,
          },
          routes: {
            meta,
            routes: { available: true, synced_at: now, last_attempt_at: now, error: null, routes_available: true, routes_error: null, channels: [], accounts: [], abilities: [] },
          },
          quality: { meta, quality: { source_last_t: metaMaxT, schema_ok: true }, accounts: [{ account_id: "a", name: "A", status: "complete" }] },
          system: {
            meta,
            range,
            services: { ...range, generated_at: now, bucket_ms: DAY, services: [] },
            errors: { ...range, available: true, total: 0, buckets: [], top_status: [], by_path_group: [] },
            healthz: { ok: true },
          },
          settings: { meta },
        }
        assert.ok(Object.hasOwn(viewBodies, name), `未约定的视图名 ${name}`)
        return Response.json(viewBodies[name])
      }
      const range = { from: Number(url.searchParams.get("from")), to: Number(url.searchParams.get("to")) }
      if (failures.has(url.pathname)) return Response.json({ error: { message: `fixture ${url.pathname}` } }, { status: 503 })
      if (url.pathname === "/api/status") {
        return Response.json({
          from: Number(url.searchParams.get("from")),
          to: Number(url.searchParams.get("to")),
          level: url.searchParams.get("level"),
          bucket: url.searchParams.get("bucket"),
          components: [],
          overall: { requests: 0, errors: 0, uptime: null },
          coverage: { errors_since: null, errors_available: false },
        })
      }
      const granularity = url.searchParams.get("granularity") ?? "hour"
      const bodies = {
        "/api/overview": { range, revenue: 1000, requests: 500, tokens: { total: 900 }, cache_rate: 0.4 },
        "/api/trend": { granularity, points: [{ bucket: "2026-11-11 08:00", requests: 7, tokens: 70, cache_rate: 0.5 }] },
        "/api/profit": profitFixture(range, granularity),
        "/api/channels": { rows: [{ channel_id: 1, channel_name: "渠道甲", revenue: 30 }] },
        "/api/groups": { groups: [{ group: "g" }] },
        "/api/users": { users: [{ id: 1, revenue: 30 }], total_revenue: 100 },
        "/api/upstreams": { accounts: [{ account_id: "a", name: "A" }] },
        "/api/quality": { source_last_t: metaMaxT, schema_ok: true },
        "/api/capital": { range, accounts: [{ account_id: "a", balance: 42 }], total: { balance: 42 } },
        "/api/services": { ...range, bucket_ms: DAY, services: [] },
      }
      assert.ok(Object.hasOwn(bodies, url.pathname), `未约定的全局接口 ${url.pathname}`)
      return Response.json(bodies[url.pathname])
    },
  })
  const modules = new Map()
  function load(path) {
    const file = resolve(root, path)
    if (modules.has(file)) return modules.get(file).exports
    const module = { exports: {} }
    modules.set(file, module)
    if (file.endsWith(".json")) { module.exports = JSON.parse(readFileSync(file, "utf8")); return module.exports }
    const source = readFileSync(file, "utf8").replaceAll("import.meta.env.DEV", "false")
    const output = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
    const localRequire = (name) => {
      if (name === "react") return react
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" }
      if (name === "lucide-react" || name.startsWith("@/components/")) return ui
      if (name === "cn") return { cn: (...values) => values.filter(Boolean).join(" ") }
      const target = name.startsWith("@/") ? resolve(root, "src", name.slice(2)) : resolve(dirname(file), name)
      const sourcePath = target.endsWith(".json")
        ? target
        : existsSync(`${target}.ts`) ? `${target}.ts` : `${target}.tsx`
      return load(sourcePath)
    }
    vm.runInContext(`(function(require,module,exports){${output}\n})`, context, { filename: file })(localRequire, module, module.exports)
    return module.exports
  }
  function render() {
    const Component = load(entry)[exportName]
    assert.equal(typeof Component, "function", `找不到入口组件 ${exportName}`)
    let runs = 0
    do {
      assert.ok(++runs < 20, "App 不应发生无限重渲染")
      dirty = false
      hookIndex = 0
      effects = []
      tree = expandLazy(Component(props))
      for (const effect of effects) effect()
    } while (dirty)
    return tree
  }
  function find(type) {
    function visit(node) {
      if (!node || typeof node !== "object") return null
      if (node.type === type) return node.props
      for (const child of [node.props?.children].flat(Infinity)) {
        const found = visit(child)
        if (found) return found
      }
      return null
    }
    return visit(tree)
  }
  function findAll(type) {
    const matches = []
    function visit(node) {
      if (!node || typeof node !== "object") return
      if (node.type === type) matches.push(node.props)
      for (const child of [node.props?.children].flat(Infinity)) visit(child)
    }
    visit(tree)
    return matches
  }
  async function settle() {
    await new Promise(setImmediate)
    render()
    await new Promise(setImmediate)
    render()
    while (pendingLazyCount > 0) {
      await new Promise(setImmediate)
      render()
    }
    return tree
  }
  return { load, requests, collectionRequests, failures, held, storage, storageReads, historyCalls, window, timers, render, find, findAll, settle, setCollectionReply(reply) { collectionReply = reply }, setViewReply(reply) { viewReply = reply }, setNow(value) { now = value } }
}

test("北京时间输入与范围不依赖 OS 时区，保留旧 24h/7d 锚点", () => {
  const { load } = runtime()
  const time = load("src/lib/time-range.ts")
  const api = load("src/lib/api.ts")
  const oldTZ = process.env.TZ
  try {
    for (const tz of ["UTC", "America/Los_Angeles", "Asia/Shanghai"]) {
      process.env.TZ = tz
      assert.equal(time.parseBeijingDateTime("2024-02-29T08:05"), Date.parse("2024-02-29T00:05:00Z"))
      assert.equal(time.formatBeijingDateTimeInput(NOW), "2026-11-11T10:23")
    }
  } finally {
    if (oldTZ === undefined) delete process.env.TZ
    else process.env.TZ = oldTZ
  }
  for (const input of ["2026-02-29T12:00", "2026-11-31T12:00", "2026-11-11T24:00", "2026-11-11T10:60", "2026-11-11"]) {
    assert.throws(() => time.parseBeijingDateTime(input))
  }
  const meta = { max_t: MAX_T }
  assert.deepEqual(plain(api.computeRange(meta, "24h", undefined, NOW)), { from: Date.parse("2026-11-09T16:00:00Z"), to: MAX_T })
  assert.deepEqual(plain(api.computeRange(meta, "7d", undefined, NOW)), { from: Date.parse("2026-11-03T16:00:00Z"), to: MAX_T })
  assert.deepEqual(plain(api.computeRange(meta, "today", undefined, NOW)), { from: Date.parse("2026-11-10T16:00:00Z"), to: NOW })
  assert.equal(api.computeRange({ max_t: null }, "today", undefined, NOW).to, NOW)
  const atMidnight = Date.parse("2026-11-11T16:00:00Z")
  assert.equal(api.computeRange(meta, "today", undefined, atMidnight).from, atMidnight)
})

test("自定义校验覆盖顺序、31 天上限、未来时间和 36 小时粒度边界", () => {
  const time = runtime().load("src/lib/time-range.ts")
  assert.deepEqual(plain(time.validateCustomRange({ from: NOW - 31 * DAY, to: NOW }, NOW)), { from: NOW - 31 * DAY, to: NOW })
  for (const range of [null, { from: NaN, to: NOW }, { from: NOW, to: NOW }, { from: NOW - 31 * DAY - 1, to: NOW }, { from: NOW, to: NOW + 60001 }]) {
    assert.throws(() => time.validateCustomRange(range, NOW))
  }
  assert.equal(time.validateCustomRange({ from: NOW - HOUR, to: NOW + 60000 }, NOW).to, NOW + 60000)
  assert.equal(time.getRangeGranularity("custom", { from: NOW - 36 * HOUR, to: NOW }), "hour")
  assert.equal(time.getRangeGranularity("custom", { from: NOW - 36 * HOUR - 1, to: NOW }), "day")
  assert.equal(time.getRangeGranularity("today", { from: NOW - DAY, to: NOW }), "hour")
  assert.equal(time.getRangeGranularity("7d", { from: NOW - HOUR, to: NOW }), "day")
})

test("fetchView 单请求组装预设与自定义参数，rank 自动归一化用户 share", async () => {
  const r = runtime({ metaMaxT: null })
  const api = r.load("src/lib/api.ts")
  const from = Date.parse("2026-11-10T16:00:00Z")
  const gate = deferred()
  r.held.set(from, gate)
  const pending = api.fetchView("overview", "today")
  await new Promise(setImmediate)
  assert.equal(r.requests.length, 1)
  assert.equal(r.requests[0].url.pathname, "/api/view")
  assert.equal(r.requests[0].url.searchParams.get("name"), "overview")
  assert.equal(r.requests[0].url.searchParams.get("range"), "today")
  assert.equal(r.requests[0].url.searchParams.get("from"), null)
  gate.resolve()
  const ov = await pending
  const chart = r.load("src/lib/dashboard-data.ts").buildTrafficChartData(ov.trend, ov.range)
  assert.equal(chart.length, 11)
  assert.equal(chart[0].fullLabel, "2026-11-11 00:00")
  assert.equal(chart[8].requests, 7)
  assert.equal(chart[10].requests, 0)

  const rank = await api.fetchView("rank", "custom", { from: NOW - HOUR, to: NOW })
  assert.equal(rank.users.users[0].share, 0.3)

  r.failures.add("/api/view")
  await assert.rejects(api.fetchView("overview", "24h"), /HTTP 503/)
})

test("实际自定义/预设窗口请求粒度、服务查询和盈利金额一致", async () => {
  const r = runtime()
  const api = r.load("src/lib/api.ts")
  const data = r.load("src/lib/dashboard-data.ts")
  for (const [type, custom, granularity] of [
    ["24h", undefined, "hour"], ["7d", undefined, "day"],
    ["custom", { from: NOW - HOUR, to: NOW }, "hour"],
    ["custom", { from: NOW - 3 * DAY, to: NOW }, "day"],
  ]) {
    const result = await api.fetchView("profit", type, custom)
    assert.equal(result.profit.granularity, granularity)
    assert.deepEqual(plain(data.aggregateProfitBuckets(result.profit).totals), {
      revenue: 40, cost: 13, profit: 27, margin: 27 / 40, coveredBuckets: 2, bucketCount: 2,
    })
    assert.equal(data.aggregateProfitBuckets(result.profit).rows[0].label, granularity === "hour" ? "08:00" : "11-10")
    if (custom) assert.deepEqual(plain(result.range), custom)
  }
  await api.fetchServices("24h")
  assert.equal(r.requests.at(-1).url.search, "?range=24h")
  await api.fetchServices("7d")
  assert.equal(r.requests.at(-1).url.search, "?range=7d")
  const selected = { from: NOW - HOUR, to: NOW }
  const services = await api.fetchServices("custom", { dateRange: selected })
  assert.equal(services.bucket_ms, DAY)
  assert.equal(r.requests.at(-1).url.searchParams.get("range"), null)
  assert.equal(Number(r.requests.at(-1).url.searchParams.get("from")), selected.from)
  const before = r.requests.length
  await assert.rejects(api.fetchView("overview", "custom"), /自定义时间范围/)
  await assert.rejects(api.fetchServices("custom"), /自定义时间范围/)
  assert.equal(r.requests.length, before)
  const missing = profitFixture(selected, "hour")
  missing.series.cost_by_site = {}
  assert.equal(data.aggregateProfitBuckets(missing).totals, null)
  assert.equal(data.aggregateProfitBuckets(missing).rows[0].profit, null)
  const denseDays = data.buildTrafficChartData({ granularity: "day", points: [] }, { from: NOW - 2 * DAY, to: NOW })
  assert.deepEqual(plain(denseDays.map((row) => row.fullLabel)), ["2026-11-09", "2026-11-10", "2026-11-11"])
})

test("remember 兼容旧值，自定义完整保存且一次读取，损坏值回退并显示错误", () => {
  for (const value of ["24h", "7d", "today"]) {
    const r = runtime({ defaultRange: "remember", stored: { [LAST_RANGE]: value } })
    const settings = r.load("src/lib/settings.ts")
    assert.equal(settings.getInitialTimeRange(), value)
    assert.equal(settings.getInitialCustomRange(), null)
    assert.equal(r.storageReads.get(LAST_RANGE), 1)
  }
  const custom = { from: NOW - DAY, to: NOW }
  const r = runtime({ defaultRange: "remember", stored: { [LAST_RANGE]: JSON.stringify({ type: "custom", ...custom }) } })
  const settings = r.load("src/lib/settings.ts")
  assert.equal(settings.getInitialTimeRange(), "custom")
  assert.deepEqual(plain(settings.getInitialCustomRange()), custom)
  settings.rememberTimeRange("custom", custom)
  assert.deepEqual(JSON.parse(r.storage.get(LAST_RANGE)), { type: "custom", ...custom })
  assert.equal(r.storageReads.get(LAST_RANGE), 1)
  assert.throws(() => settings.validatePreferences({ ...plain(settings.getPreferences()), refresh: { ...settings.getPreferences().refresh, defaultRange: "custom" } }))
  assert.equal(runtime({ defaultRange: "today" }).load("src/lib/settings.ts").getInitialTimeRange(), "today")
  for (const bad of ["garbage", JSON.stringify({ type: "custom", from: NOW, to: NOW }), JSON.stringify({ type: "custom", from: 0, to: NOW })]) {
    const broken = runtime({ defaultRange: "remember", stored: { [LAST_RANGE]: bad } })
    const store = broken.load("src/lib/settings.ts")
    assert.equal(store.getInitialTimeRange(), "24h")
    assert.equal(store.getInitialCustomRange(), null)
    assert.match(store.useSettings().timeRangeError, /已恢复近 24 小时/)
  }
})

test("真实 App 拒绝旧请求写回，切窗保留旧数据不闪白屏，刷新保持起止", async () => {
  const r = runtime()
  r.render()
  await r.settle()
  assert.equal(r.find("OverviewView").kpiData.revenue, 1565)
  assert.equal(r.find("OverviewView").kpiData.requests, 7)
  const a = { from: NOW - 2 * HOUR, to: NOW - HOUR }
  const b = { from: NOW - 4 * HOUR, to: NOW - 3 * HOUR }
  const gateA = deferred()
  const gateB = deferred()
  r.held.set(a.from, gateA)
  r.held.set(b.from, gateB)
  r.find("TopBar").onTimeRangeChange("custom", a)
  r.render()
  // SWR 与无闪白屏改造后：切窗口保留旧画面而不是清空为 null
  assert.ok(r.find("OverviewView"))
  assert.equal(r.find("TopBar").refreshing, true)
  await r.settle()
  r.find("TopBar").onTimeRangeChange("custom", b)
  r.render()
  await r.settle()
  gateA.resolve()
  await r.settle()
  assert.equal(r.find("OverviewView").profitData.to, MAX_T)
  assert.equal(r.find("TopBar").refreshing, true)
  gateB.resolve()
  await r.settle()
  assert.equal(r.find("OverviewView").profitData.from, b.from)
  assert.equal(r.find("TopBar").refreshing, false)
  r.setNow(NOW + 5 * HOUR)
  r.find("TopBar").onRefresh()
  await r.settle()
  assert.equal(r.find("OverviewView").profitData.from, b.from)
  assert.equal(r.find("OverviewView").profitData.to, b.to)
  const beforeInvalid = r.requests.length
  r.find("TopBar").onTimeRangeChange("custom")
  r.render()
  assert.equal(r.requests.length, beforeInvalid)
  assert.equal(r.find("AlertTitle").children, "时间范围异常")
  r.find("TopBar").onTimeRangeChange("7d")
  await r.settle()
  assert.equal(r.find("OverviewView").kpiData.revenue, 1000)
  assert.equal(r.find("OverviewView").kpiData.requests, 500)
})

test("真实 App 今日手动与自动刷新重算 now，资本旧入口 replace 并保留参数与 hash", async () => {
  const r = runtime({ defaultRange: "today", href: "http://localhost/?view=capital&preview=1&keep=yes#account" })
  r.render()
  await r.settle()
  assert.equal(r.find("AppSidebar").currentView, "upstreams")
  assert.equal(r.historyCalls.length, 1)
  assert.equal(r.historyCalls[0].method, "replaceState")
  assert.deepEqual(r.historyCalls[0].state, { existing: true })
  assert.equal(r.window.location.searchParams.get("preview"), "1")
  assert.equal(r.window.location.searchParams.get("keep"), "yes")
  assert.equal(r.window.location.hash, "#account")
  const upstreams = r.find("UpstreamsView")
  assert.equal(upstreams.capital.total.balance, 42)
  assert.equal(upstreams.profitSites.length, 3)
  assert.equal(upstreams.dateRange.to, NOW)
  r.setNow(NOW + HOUR)
  r.find("TopBar").onRefresh()
  await r.settle()
  assert.equal(r.find("UpstreamsView").dateRange.to, NOW + HOUR)
  r.setNow(NOW + 2 * HOUR)
  const timer = [...r.timers.values()][0]
  assert.ok(timer)
  timer.callback()
  await r.settle()
  assert.equal(r.find("UpstreamsView").dateRange.to, NOW + 2 * HOUR)
  r.find("AppSidebar").onSelectView("rank")
  r.render()
  await r.settle()
  assert.equal(r.find("RankView").dateRange.to, NOW + 2 * HOUR)
  assert.equal(r.find("RankView").profitSites.length, 3)
  assert.equal(r.requests.filter(({ url }) => url.pathname === "/api/models").length, 0)
  assert.equal(r.requests.filter(({ url }) => url.pathname === "/api/status").length, 0)
})

test("首屏/切页/只读刷新 0 次自动采集；手动同步发 force=true；SWR 命中与静态视图免重拉", async () => {
  const r = runtime()
  r.render()
  await r.settle()
  assert.equal(r.collectionRequests.length, 0, "首屏打开禁止自动触发 POST /api/refresh")
  assert.equal(r.requests.filter(({ url }) => url.pathname === "/api/view" && url.searchParams.get("range") === "24h").length, 1)

  r.find("AppSidebar").onSelectView("models")
  r.render()
  await r.settle()
  assert.equal(r.collectionRequests.length, 0, "切视图禁止自动触发 POST /api/refresh")

  // SWR 60s 内切回 overview 不重发请求
  const beforeBack = r.requests.length
  r.find("AppSidebar").onSelectView("overview")
  r.render()
  await r.settle()
  assert.equal(r.requests.length, beforeBack, "SWR 新鲜命中应零请求直出")

  // 点击 TopBar 只读刷新只重读 /api/view，不发 POST /api/refresh
  r.find("TopBar").onRefresh()
  await r.settle()
  assert.equal(r.collectionRequests.length, 0)

  // 点击 TopBar 同步上游才发送 POST /api/refresh { view, force: true }
  r.find("TopBar").onSync()
  await r.settle()
  assert.equal(r.collectionRequests.length, 1)
  assert.deepEqual(JSON.parse(r.collectionRequests[0].options.body), { view: "overview", force: true })

  // 静态视图（routes/quality/settings）切换时间窗不重发 /api/view
  r.find("AppSidebar").onSelectView("routes")
  r.render()
  await r.settle()
  const routesCount = r.requests.filter(({ url }) => url.pathname === "/api/view" && url.searchParams.get("name") === "routes").length
  assert.equal(routesCount, 1)
  r.find("TopBar").onTimeRangeChange("7d")
  r.render()
  await r.settle()
  assert.equal(
    r.requests.filter(({ url }) => url.pathname === "/api/view" && url.searchParams.get("name") === "routes").length,
    routesCount,
  )

  // custom 与 settings 禁用同步
  r.find("TopBar").onTimeRangeChange("custom", { from: NOW - DAY, to: NOW - HOUR })
  r.render()
  assert.equal(r.find("TopBar").syncDisabled, true)
  r.find("TopBar").onSync()
  await r.settle()
  assert.equal(r.collectionRequests.length, 1)
})

test("手动同步失败保留数据，读取失败不刷新成功时间", async () => {
  const r = runtime({ defaultRange: "today" })
  r.render()
  await r.settle()
  r.setCollectionReply(() => Response.json({ error: { code: "collector_unavailable", message: "采集进程离线" } }, { status: 503 }))
  r.setNow(NOW + HOUR)
  r.find("TopBar").onSync()
  await r.settle()
  assert.equal(r.find("OverviewView").kpiData.revenue, 1000)
  assert.equal(r.find("AlertTitle").children, "本次采集未完成")
  assert.equal(r.find("Alert")["data-floating"], "collection")
  assert.match(r.find("Alert").className, /border-destructive\/50/)
  assert.match(textContent(r.find("AlertDescription").children), /采集进程离线/)
  r.find("button").onClick()
  r.render()
  assert.equal(r.find("AlertTitle"), null)
  r.find("AppSidebar").onSelectView("settings")
  r.render()
  await r.settle()
  const readAt = r.find("SettingsView").lastRefreshTime
  r.failures.add("/api/view")
  r.setNow(NOW + 2 * HOUR)
  r.find("TopBar").onRefresh()
  await r.settle()
  assert.equal(r.find("SettingsView").lastRefreshTime, readAt)
  assert.equal(r.find("AlertTitle").children, "本次数据读取失败")
})

test("离开页面取消旧手动同步等待，迟到失败不覆盖新页面", async () => {
  const r = runtime()
  r.render()
  await r.settle()
  const hold = deferred()
  r.setCollectionReply(async () => {
    await hold.promise
    return Response.json({ error: { message: "旧页面失败" } }, { status: 503 })
  })
  r.find("TopBar").onSync()
  await r.settle()
  const sourceSignal = r.collectionRequests.at(-1).options.signal
  r.find("AppSidebar").onSelectView("settings")
  r.render()
  await r.settle()
  assert.equal(sourceSignal.aborted, true)
  hold.resolve()
  await r.settle()
  assert.equal(r.find("AlertTitle"), null)
  assert.equal(r.find("AppSidebar").currentView, "settings")
})

test("连续切页中止陈旧在途请求，最终视图正确渲染", async () => {
  const r = runtime()
  const gate = deferred()
  r.held.set("models", gate)
  r.render()
  await r.settle()
  for (const view of ["profit", "models"]) {
    r.find("AppSidebar").onSelectView(view)
    r.render()
    await r.settle()
  }
  const modelsReq = r.requests.filter(({ url }) => url.searchParams.get("name") === "models").at(-1)
  assert.equal(modelsReq.options.signal.aborted, false)
  gate.resolve()
  await r.settle()
  assert.equal(r.find("AlertTitle"), null)
  assert.ok(r.find("ModelsView"))
})

test("手动同步部分成功后只重读一次视图，并显示更新账户与异常原因", async () => {
  const r = runtime({ href: "http://localhost/?view=overview" })
  r.render()
  await r.settle()
  const initialReads = r.requests.filter(({ url }) => url.pathname === "/api/view").length
  const partial = {
    resource: "spend", request_id: 2, completed_id: 2, state: "partial",
    last_success_at: NOW - 7 * DAY, last_attempt_at: NOW, retry_at: NOW + 30_000, error: null,
    spend_result: {
      updated_accounts: Array.from({ length: 7 }, (_, index) => `账户 ${index + 1}`),
      issues: [{ name: "异常账户", reason: "网络错误" }],
    },
  }
  r.setCollectionReply((_url, { method }) => Response.json({
    revision: "new",
    groups: [method === "POST" ? { ...partial, state: "queued", completed_id: 1, spend_result: undefined } : partial],
  }))
  r.find("TopBar").onSync()
  await r.settle()
  assert.equal(r.requests.filter(({ url }) => url.pathname === "/api/view").length, initialReads)
  const poll = [...r.timers.values()].find((timer) => timer.delay === 1000)
  assert.ok(poll)
  poll.callback()
  await r.settle()
  assert.equal(r.requests.filter(({ url }) => url.pathname === "/api/view").length, initialReads + 1)
  assert.equal(r.find("AlertTitle").children, "余额与充值部分成功")
  assert.equal(r.find("Alert")["data-floating"], "collection")
  assert.match(r.find("Alert").className, /border-amber-500\/40/)
  assert.match(textContent(r.find("AlertDescription").children), /异常账户：网络错误/)
})

test("总览渠道占比支持悬停明细，新鲜度压缩为未同步计数", async () => {
  let opened = 0
  const r = runtime({
    entry: "src/components/overview-view.tsx",
    exportName: "OverviewView",
    props: {
      timeRange: "24h",
      kpiData: {
        revenue: 100, tokens: 10, requests: 2, cacheRate: 0.5,
        upstreamCost: 40, profit: 60, margin: 0.6, coveredBuckets: 1,
        bucketCount: 1, isCache7d: false, accountableRevenue: 100,
      },
      activeChannels: [
        { key: "channel:1", channel_id: 1, name: "渠道甲", revenue: 75 },
        { key: "channel:2", channel_id: 2, name: "渠道乙", revenue: 25 },
      ],
      trendChartData: [
        { label: "08:00", fullLabel: "2026-11-11 08:00", "channel:1": 50, "channel:2": 20 },
        { label: "09:00", fullLabel: "2026-11-11 09:00", "channel:1": 25, "channel:2": 5 },
      ],
      trafficChartData: [],
      getChannelColor: (channelId) => `var(--channel-${channelId})`,
      channels: [
        { channel_id: 1, channel_name: "渠道甲", upstream_account: "Eula", revenue: 75 },
        { channel_id: 2, channel_name: "渠道乙", upstream_account: "其他站", revenue: 25 },
      ],
    },
  })
  r.render()
  const cardTitles = r.findAll("CardTitle")
  for (const title of ["核算覆盖", "渠道占比"]) {
    assert.ok(cardTitles.some((props) => props.children === title && props.className.includes("text-[14px]")))
  }
  assert.equal(r.findAll("aside").some((props) => props["aria-label"] === "售出结构图例"), false)
  const chartContents = r.findAll("CardContent").filter((props) => props.className.includes("min-h-[180px] md:min-h-0"))
  assert.equal(chartContents.length, 2)
  assert.match(r.find("div").className, /md:overflow-hidden/)
  assert.ok(r.findAll("TooltipContent").some((props) => {
    const text = textContent(props.children)
    return text.includes("渠道甲") && text.includes("$75.00") && text.includes("75.0%")
  }))
  assert.deepEqual(
    r.findAll("TooltipTrigger").map((props) => props.render.props.style.backgroundColor),
    ["var(--channel-1)", "var(--channel-2)"],
  )

  const compact = runtime({
    entry: "src/components/freshness-card.tsx",
    exportName: "FreshnessCard",
    props: {
      compact: true,
      now: NOW,
      accounts: [
        { id: "a", name: "账户甲", last_sync: null },
        { id: "b", name: "账户乙", last_sync: NOW - 2 * HOUR },
        { id: "c", name: "账户丙", last_sync: NOW },
      ],
      onSelect: () => { opened += 1 },
    },
  })
  compact.render()
  const card = compact.find("Card")
  assert.equal(card.role, "button")
  assert.match(card["aria-label"], /2 个未同步，点击查看详情/)
  assert.equal(compact.find("QualityStatusRow"), null)
  card.onClick()
  assert.equal(opened, 1)
})

test("总览售出结构按渠道生成分桶序列", async () => {
  const r = runtime({ defaultRange: "today" })
  r.render()
  await r.settle()
  const overview = r.find("OverviewView")
  assert.deepEqual(overview.activeChannels.map((channel) => channel.channel_id), [3, 2, 1])
  assert.deepEqual(Object.keys(overview.trendChartData[0]).sort(), [
    "channel:1",
    "channel:2",
    "channel:3",
    "fullLabel",
    "label",
  ])
  const channelColors = overview.activeChannels.map((channel) => overview.getChannelColor(channel.channel_id))
  for (const color of channelColors) {
    assert.match(color, /^var\(--chart-\d+\)$/)
  }
  assert.equal(new Set(channelColors).size, 3)
  const fallbackColor = overview.getChannelColor(99)
  assert.notEqual(fallbackColor, "var(--muted-foreground)")
  assert.match(fallbackColor, /^var\(--chart-\d+\)$/)
})

test("视图读取分别报告超时与 HTTP 错误，切换时间范围取消旧请求", async () => {
  const r = runtime()
  r.render()
  await r.settle()
  r.failures.add("/api/view")
  r.find("TopBar").onRefresh()
  await r.settle()
  assert.match(textContent(r.find("AlertDescription").children), /HTTP 503/)
  r.setViewReply(({ options }) => new Promise((_, reject) => {
    options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })
  }))
  r.find("TopBar").onRefresh()
  await r.settle()
  const request = r.requests.at(-1)
  const timeout = [...r.timers.values()].find((timer) => timer.delay === 15_000)
  assert.ok(timeout)
  timeout.callback()
  await r.settle()
  assert.equal(request.options.signal.aborted, true)
  assert.match(textContent(r.find("AlertDescription").children), /15 秒/)
  r.find("TopBar").onRefresh()
  await r.settle()
  const obsolete = r.requests.at(-1)
  r.setViewReply(null)
  r.failures.delete("/api/view")
  r.find("TopBar").onTimeRangeChange("today")
  await r.settle()
  assert.equal(obsolete.options.signal.aborted, true)
  assert.equal(r.find("AlertTitle"), null)
})

test("损坏的自定义记忆只发送 24h 请求，错误在 App 可见", async () => {
  const r = runtime({ defaultRange: "remember", stored: { [LAST_RANGE]: '{"type":"custom","from":10}' } })
  r.render()
  await r.settle()
  assert.equal(r.find("TopBar").timeRange, "24h")
  assert.match(r.find("AlertDescription").children, /已恢复近 24 小时/)
  assert.equal(r.find("OverviewView").profitData.to, MAX_T)
})

test("HealthView 直接使用 computeRange 的窗口，24h/7d 不再重锚起点", async () => {
  const api = runtime().load("src/lib/api.ts")
  const cases = [
    { name: "24h 整点", type: "24h", maxT: Date.parse("2026-11-10T15:00:00Z"), bucket: "15m" },
    { name: "24h 非整点", type: "24h", maxT: Date.parse("2026-11-10T15:30:00Z"), bucket: "15m" },
    { name: "7d 北京 00:00", type: "7d", maxT: Date.parse("2026-11-10T16:00:00Z"), bucket: "1h" },
    { name: "7d 北京 14:37", type: "7d", maxT: Date.parse("2026-11-10T06:37:00Z"), bucket: "1h" },
    { name: "today", type: "today", bucket: "15m" },
    { name: "自定义 36h 内", type: "custom", custom: { from: NOW - 36 * HOUR, to: NOW }, bucket: "15m" },
    { name: "自定义 36h 外", type: "custom", custom: { from: NOW - 3 * DAY, to: NOW }, bucket: "1h" },
  ]

  for (const item of cases) {
    const dateRange = api.computeRange({ max_t: item.maxT ?? MAX_T, rows: 1 }, item.type, item.custom, NOW)
    const r = runtime({
      entry: "src/components/health-view.tsx",
      exportName: "HealthView",
      props: { timeRange: item.type, dateRange },
    })
    r.render()
    await r.settle()
    const request = r.requests.filter(({ url }) => url.pathname === "/api/status").at(-1)
    assert.ok(request, `${item.name} 应请求 /api/status`)
    assert.equal(Number(request.url.searchParams.get("from")), dateRange.from, `${item.name} from`)
    assert.equal(Number(request.url.searchParams.get("to")), dateRange.to, `${item.name} to`)
    assert.equal(request.url.searchParams.get("bucket"), item.bucket, `${item.name} bucket`)
  }
})

test("详情表格零值与无效值样式助手返回统一弱化灰阶", () => {
  const utils = runtime().load("src/components/table-utils.ts")
  assert.equal(utils.isZeroOrEmpty(0), true)
  assert.equal(utils.isZeroOrEmpty(null), true)
  assert.equal(utils.isZeroOrEmpty(undefined), true)
  assert.equal(utils.isZeroOrEmpty(Number.NaN), true)
  assert.equal(utils.isZeroOrEmpty(0.5), false)
  assert.equal(utils.isZeroOrEmpty(-1), false)

  assert.equal(utils.numericToneClass(0), utils.ZERO_TONE_CLASS)
  assert.equal(utils.numericToneClass(null), utils.ZERO_TONE_CLASS)
  assert.equal(utils.numericToneClass(undefined), utils.ZERO_TONE_CLASS)
  assert.equal(utils.numericToneClass(42), "text-foreground")
  assert.equal(utils.numericToneClass(-5, "text-destructive font-semibold"), "text-destructive font-semibold")

  assert.equal(utils.cacheToneClass(0), utils.ZERO_TONE_CLASS)
  assert.equal(utils.cacheToneClass(null), "text-muted-foreground")
  assert.notEqual(utils.cacheToneClass(0.8), utils.ZERO_TONE_CLASS)

  assert.equal(utils.latencyP50ToneClass(0), utils.ZERO_TONE_CLASS)
  assert.equal(utils.latencyP50ToneClass(null), "text-muted-foreground")
  assert.notEqual(utils.latencyP50ToneClass(450), utils.ZERO_TONE_CLASS)

  assert.equal(utils.latencyP95ToneClass(0), utils.ZERO_TONE_CLASS)
  assert.equal(utils.latencyP95ToneClass(-1), "text-muted-foreground")
  assert.notEqual(utils.latencyP95ToneClass(1200), utils.ZERO_TONE_CLASS)
})
