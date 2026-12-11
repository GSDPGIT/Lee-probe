/// <reference types="node" />
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  api,
  ApiError,
  badIfaceName,
  batchNodes,
  behind,
  buildSanitizedThemePreset,
  buildScriptableWidget,
  byName,
  changes,
  checkDomainWatch,
  checkNodeRbl,
  CHUNK,
  computeAdminNodeHealth,
  configFields,
  configForm,
  configOverrides,
  configSections,
  configValues,
  createDdnsRule,
  createDomainWatch,
  createPushMonitor,
  createUser,
  currentIface,
  deleteDdnsRule,
  deleteDomainWatch,
  deletePushMonitor,
  deleteStatusSubscriber,
  deleteUser,
  exportGitops,
  fetchFxRates,
  fits,
  gbOf,
  getVapidPublicKey,
  GIB,
  groupsOf,
  ifaceChoice,
  ifaceSpec,
  importGitops,
  inGroup,
  isDomesticOrHkNode,
  keepOrder,
  LEGACY_SKIN_MAP,
  listDdnsRules,
  listDomainWatches,
  listPushMonitors,
  listStatusSubscribers,
  listUsers,
  login,
  loopbackOrigin,
  moveIdToRank,
  normalizeGroupsCsv,
  normalizePingSeries,
  outdatedAgents,
  parseThemePresetImport,
  provisioningSite,
  provisionRefusal,
  pushMonitorCurl,
  pushMonitorE2EScript,
  scriptableEndpoint,
  shortAddress,
  staticNodeKey,
  subscribeWebPush,
  summarizeLatencyHealth,
  syncDdnsRule,
  testWebPush,
  trafficCorrection,
  triggerRemoteBackup,
  updateDdnsRule,
  updateDomainWatch,
  updatePushMonitor,
  updateUser,
  upload,
} from "./api.ts"
import { addMonths, bytes, clockSeconds, clockTime, cycleLabel, cycleMonths, estimateMonthlySpend, hubZoneName, rate, utcOffset, zoneOffset } from "./format.ts"
import { encodeQr, qrSvgPath } from "./qr.ts"
import { NOTIFY_BASE_RULES, NOTIFY_RESOURCE_RULES, normalizeNotifyPatch } from "./settings.ts"
import { fromBase64Url, toBase64Url } from "./webauthn.ts"

// The same results as the hub's roll-over, which uses chrono's checked_add_months.
assert.equal(addMonths("2026-11-20", 1), "2026-12-20")
assert.equal(addMonths("2026-12-31", 2), "2027-02-28")
assert.equal(addMonths("2028-01-31", 1), "2028-02-29")
assert.equal(addMonths("2026-03-10", 60), "2031-03-10")
assert.equal(addMonths("2026-12-15", 12), "2027-12-15")
assert.equal(addMonths("0026-11-20", 1), "0026-12-20")
// The reset time travels as seconds from midnight; the box shows it to the second.
assert.equal(clockTime(8 * 3600 + 30 * 60 + 17), "08:30:17")
assert.equal(clockSeconds("08:30:17"), 30617)
assert.equal(clockSeconds("23:59"), 86340, "a browser dropping :00 seconds")
assert.equal(clockSeconds(""), 0)
// Written as the hub's log line writes them.
assert.equal(utcOffset(5 * 3600 + 45 * 60), "UTC+05:45")
assert.equal(utcOffset(-(3 * 3600 + 30 * 60)), "UTC-03:30")
assert.equal(utcOffset(0), "UTC+00:00")
// Twice: the second pass reads the kept formatters, and the kept null for a name the browser does not know.
for (let i = 0; i < 2; i++) {
  assert.equal(zoneOffset("Asia/Kathmandu"), "UTC+05:45")
  assert.equal(zoneOffset("UTC"), "UTC+00:00")
  assert.equal(zoneOffset("Nowhere/Gone"), undefined)
}
// Chrome's ICU name for this browser's zone, offered as the name the hub lists.
assert.equal(hubZoneName("Asia/Calcutta", ["UTC", "Asia/Colombo", "Asia/Kolkata"]), "Asia/Kolkata")
assert.equal(hubZoneName("Asia/Shanghai", ["UTC", "Asia/Shanghai"]), "Asia/Shanghai")
assert.equal(hubZoneName("Europe/Amsterdam", ["UTC", "Europe/Brussels"]), "Europe/Amsterdam", "not listed, kept for the hub to check")
assert.equal(hubZoneName("", ["UTC"]), "")
assert.deepEqual(moveIdToRank([10, 20, 30, 40], 40, 1), [40, 10, 20, 30])
assert.deepEqual(moveIdToRank([10, 20, 30, 40], 40, 2), [10, 40, 20, 30])
assert.deepEqual(moveIdToRank([10, 20, 30, 40], 10, 3), [20, 30, 10, 40])
assert.deepEqual(moveIdToRank([10, 20, 30], 30, 0), [30, 10, 20])
assert.deepEqual(moveIdToRank([10, 20, 30], 10, 999), [20, 30, 10])
assert.equal(moveIdToRank([10, 20, 30], 20, 2), null)
assert.equal(moveIdToRank([10, 20, 30], 99, 1), null)
assert.equal(moveIdToRank([10, 20, 30], 20, Number.NaN), null)
assert.equal(moveIdToRank([], 10, 1), null)
assert.deepEqual(changes({ public: true, price: 5 }, { price: 20 }), { price: 20 })
assert.deepEqual(changes({ total_rx: "100", month_tx: "2" }, { total_rx: "100", month_tx: "3" }), { month_tx: "3" })
assert.deepEqual(changes({ expires_at: "2030-01-01" as string | null }, { expires_at: null }), { expires_at: null })
assert.equal(provisioningSite("https://monitor.example.com:8443/"), "https://monitor.example.com:8443")
for (const site of ["http://monitor.example.com", "https://127.0.0.1", "https://[::1]", "https://2130706433", "https://0x7f000001", "https://localhost", "https://user@monitor.example.com", "https://monitor.example.com/path"]) {
  assert.equal(provisioningSite(site), "", site)
}
// A tunnelled panel: the hub allows it alongside --site, so the panel must read
// the same addresses as loopback, and a name merely beginning with one as not.
for (const origin of ["http://127.0.0.1:9911", "http://localhost:9911", "http://[::1]:9911", "https://127.0.0.1"]) {
  assert.equal(loopbackOrigin(origin), true, origin)
}
for (const origin of ["https://monitor.example.com", "http://127.0.0.1.example.com", "ftp://127.0.0.1", "nonsense"]) {
  assert.equal(loopbackOrigin(origin), false, origin)
}
// The refusal names the cause the operator can act on, as the hub decides it.
// A loopback --site is a bad --site, not a missing one.
for (const [origin, site, cause] of [
  ["https://monitor.example.com", "", ""],
  ["https://monitor.example.com", "https://hub.example.com", ""],
  ["http://127.0.0.1:9911", "https://hub.example.com", ""],
  ["http://127.0.0.1:9911", "", "加 --site"],
  ["http://127.0.0.1:9911", "http://127.0.0.1:28080", "不是 https 域名"],
  ["https://monitor.example.com", "https://198.51.100.1", "不是 https 域名"],
  ["http://198.51.100.1:28080", "https://hub.example.com", "请通过 HTTPS 域名"],
]) {
  const refusal = provisionRefusal(origin, site)
  assert.ok(cause ? refusal.includes(cause) : refusal === "", `${origin} ${site}: ${refusal}`)
}
// A node that never reported carries no version, an unreachable GitHub leaves no
// published one, and a locally built agent ahead of the release is not one to
// upgrade: none of the three is an upgrade to offer.
const fleet = [{ agent_version: "1.1.0" }, { agent_version: "1.0.9" }, { agent_version: "" }, { agent_version: "1.1.1" }]
assert.deepEqual(outdatedAgents(fleet, "1.1.0"), [{ agent_version: "1.0.9" }])
assert.deepEqual(outdatedAgents(fleet, ""), [])
assert.deepEqual(outdatedAgents([{ agent_version: "1.2" }], "1.2.0"), [])
assert.deepEqual(outdatedAgents([{ agent_version: "1.2.0-dev" }], "1.2.0"), [{ agent_version: "1.2.0-dev" }])
// The hub's own version goes through the same comparison.
assert.equal(behind("1.2.0", "1.10.0"), true)
assert.equal(behind("1.3.0", "1.2.0"), false)
assert.equal(behind("1.2.0", ""), false)

// An emptied traffic field means the counter is not to be corrected. Sent as 0
// it would clear a lifetime total, which must never decrease.
const shown = { total_rx: "1.5", total_tx: "2", month_rx: "0.25", month_tx: "1" }
assert.deepEqual(trafficCorrection(shown, { ...shown, total_rx: "" }, GIB), {})
assert.deepEqual(trafficCorrection(shown, { ...shown, total_rx: "   " }, GIB), {})
assert.deepEqual(trafficCorrection(shown, { ...shown, total_rx: "0" }, GIB), { total_rx: 0 })
assert.deepEqual(trafficCorrection(shown, { ...shown, total_tx: "3" }, GIB), { total_tx: 3 * GIB })
assert.deepEqual(trafficCorrection(shown, shown, GIB), {})
// A provider counting in thousands: its GB is 10⁹ bytes, and so is what it shows.
assert.equal(gbOf(1000), 1e9)
assert.equal(gbOf(1024), GIB)
assert.deepEqual(trafficCorrection(shown, { ...shown, total_tx: "3" }, gbOf(1000)), { total_tx: 3e9 })
assert.equal(bytes(1e12, undefined, 1000), "1.00 TB")
assert.equal(bytes(1e12), "931 GB")
// A long IPv6 keeps two groups each side; short ones and IPv4 are left whole,
// and a :: in what is kept survives.
assert.equal(shortAddress("2605:52c0:1:ca9:be24:11ff:fe84:2c48"), "2605:52c0…fe84:2c48")
assert.equal(shortAddress("2604:a880:800:10::7a1:e001"), "2604:a880…7a1:e001")
assert.equal(shortAddress("2a0e:1d80:ffff:ffff::1234"), "2a0e:1d80…ffff::1234")
assert.equal(shortAddress("2001:db8:1054:84::a4"), "2001:db8:1054:84::a4")
assert.equal(shortAddress("203.0.113.84"), "203.0.113.84")
console.log("partial edits, traffic corrections and provisioning checks passed")

// --iface from the two lists the install dialogs show, and back.
assert.equal(ifaceSpec({ only: " eth1, pppoe-wan ", skip: "" }), "eth1,pppoe-wan")
assert.equal(ifaceSpec({ only: "", skip: "vxlan100, nebula1" }), "-vxlan100,-nebula1")
assert.equal(ifaceSpec({ only: "enp1s0", skip: "enp5s0" }), "enp1s0,-enp5s0")
assert.equal(ifaceSpec({ only: "", skip: "" }), "", "both empty restores the default rules")
// Each of these the agent would refuse, or would match nothing without a word.
for (const bad of ["eth0 eth1", "eth*", "-eth0", "eth0;reboot", "eth0'"]) {
  assert.equal(ifaceSpec({ only: bad, skip: "" }), null, bad)
  assert.equal(ifaceSpec({ only: "", skip: bad }), null, bad)
}
// The dialog names the offender and marks the field it sits in.
assert.deepEqual(badIfaceName({ only: "eth0", skip: "vxlan100, eth*" }), { list: "skip", name: "eth*" })
assert.equal(badIfaceName({ only: "eth0", skip: "vxlan100" }), undefined)
assert.deepEqual(ifaceChoice("eth1,-vxlan100,pppoe-wan"), { only: "eth1,pppoe-wan", skip: "vxlan100" })
assert.equal(ifaceSpec(ifaceChoice("enp1s0,-enp5s0")), "enp1s0,-enp5s0")
// A node not reporting tells nothing; an agent predating --iface runs the default rules.
assert.equal(currentIface({ metrics: null }), undefined)
assert.equal(currentIface({ metrics: {} as never }), "")
assert.equal(currentIface({ metrics: { iface: "eth1,-eth0" } as never }), "eth1,-eth0")

// Groups follow the node order, and the filter keeps ungrouped nodes apart from
// a group whose name merely resembles a sentinel.
const fleet2 = [{ group: "东京" }, { group: "" }, { group: "none" }, { group: "东京" }, {}]
assert.deepEqual(groupsOf(fleet2), ["东京", "none"])
assert.equal(inGroup(fleet2, "all").length, 5)
assert.equal(inGroup(fleet2, "none").length, 2)
assert.deepEqual(inGroup(fleet2, "=none"), [{ group: "none" }])
assert.equal(inGroup(fleet2, "=东京").length, 2)

// A theme's form: malformed fields drop out one by one, a saved value the field
// can no longer hold shows the default, and only changes from a default are stored.
const entries = [
  { type: "title", label: "外观" },
  { key: "notice", type: "text", default: "" },
  { key: "layout", type: "select", default: "grid", options: [{ value: "grid" }, { value: "table" }] },
  { key: "refresh", type: "number", default: 5, min: 1, max: 60 },
  { key: "dark", type: "boolean", default: false },
  { key: "notice", type: "string", default: "duplicate" },
  { key: "odd", type: "color", default: "#000" },
  { key: "bare", type: "select", default: "a" },
  { key: "blank", type: "select", default: "", options: [{ value: "" }, { value: "a" }] },
  { key: "wrong", type: "boolean", default: "yes" },
  { key: "range", type: "number", default: 0, min: 1 },
  { key: "i18n", type: "string", default: "", label: { zh: "公告", en: "Notice" } },
  { key: "hinted", type: "boolean", default: true, help: 1 },
  { key: "labelled", type: "select", default: "a", options: [{ value: "a", label: { zh: "甲" } }] },
  "not a field",
  { type: "title" },
  { type: "title", label: "空" },
  { type: "title", label: "末尾" },
]
assert.deepEqual(configForm(entries).map((f) => (f.type === "title" ? `# ${f.label}` : f.key)), ["# 外观", "notice", "layout", "refresh", "dark"])
const form = configFields(entries)
assert.deepEqual(form.map((f) => f.key), ["notice", "layout", "refresh", "dark"])
assert.deepEqual(configFields({ notice: "x" }), [])
const saved = { layout: "cards", refresh: 10, legacy: 1 }
const initial = configValues(form, saved)
assert.deepEqual(initial, { notice: "", layout: "grid", refresh: 10, dark: false })
assert.equal(fits(form[2], 61), false)
assert.deepEqual(configOverrides(form, saved, { ...initial, refresh: 5, dark: true }), { legacy: 1, dark: true })
// 恢复默认 builds on nothing, so undeclared keys go with the overrides.
assert.deepEqual(configOverrides(form, {}, Object.fromEntries(form.map((f) => [f.key, f.default]))), {})
// Headings split the form; leading fields get a section, empty headings none.
assert.deepEqual(
  configSections(configForm([{ key: "a", type: "string", default: "" }, { type: "title", label: "空" }, { type: "title", label: "外观" }, { key: "b", type: "boolean", default: true }]))
    .map((s) => [s.label, s.fields.map((f) => f.key)]),
  [["通用", ["a"]], ["外观", ["b"]]],
)

// The same list from any starting order: 日本 (ri) before 香港 (xiang) by
// pinyin, Latin before Chinese.
const named = [
  { id: 1, name: "HK-10", group: "香港" },
  { id: 2, name: "solo", group: "" },
  { id: 3, name: "JP-1", group: "日本" },
  { id: 4, name: "香港 · 甲", group: "香港" },
  { id: 5, name: "备用机" },
  { id: 6, name: "HK-2", group: "香港" },
  { id: 7, name: "alpha" },
]
for (const start of [named, [...named].reverse()]) {
  assert.deepEqual(byName(start).map((n) => n.name), ["JP-1", "HK-2", "HK-10", "香港 · 甲", "alpha", "solo", "备用机"])
}

// Groups the numeric collation calls equal stay apart.
const close = [{ id: 1, name: "b", group: "G1" }, { id: 2, name: "a", group: "G01" }, { id: 3, name: "c", group: "G01" }]
for (const start of [close, [...close].reverse()]) {
  assert.deepEqual(byName(start).map((n) => n.name), ["a", "c", "b"])
}

// The same name twice: by id, so the order it started in leaves no trace.
const twins = [{ id: 2, name: "备用机" }, { id: 1, name: "备用机" }]
for (const start of [twins, [...twins].reverse()]) {
  assert.deepEqual(byName(start).map((n) => n.id), [1, 2])
}

// A row the hub listed while an order was held stays where the hub put it: a
// node registered mid-drag first, a probe added last, a node created in a group
// behind that group's last member even when the drag moved the next group ahead.
// A row deleted meanwhile is skipped.
{
  const rows = (...ids: number[]) => ids.map((id) => ({ id }))
  const kept = (ids: number[], hub: number[]) => keepOrder(ids, rows(...hub)).map((r) => r.id)
  assert.deepEqual(kept([3, 1, 2], [9, 8, 1, 2, 3]), [9, 8, 3, 1, 2])
  assert.deepEqual(kept([3, 1, 2], [1, 2, 3, 8, 9]), [3, 1, 2, 8, 9])
  assert.deepEqual(kept([3, 4, 1, 2], [1, 2, 9, 8, 3, 4]), [3, 4, 1, 2, 9, 8])
  assert.deepEqual(kept([3, 1, 2], [2, 3]), [3, 2])
  assert.deepEqual(kept([], [2, 1]), [2, 1])
}

// Every chunk but the last can be aborted. Once the last lands the hub applies
// it whether or not anyone waits, so an abort there would report a database
// that was replaced as one that was not.
{
  const signals: (AbortSignal | null | undefined)[] = []
  globalThis.fetch = async (_: RequestInfo | URL, init?: RequestInit) => {
    signals.push(init?.signal)
    return new Response("{}", { headers: { "content-type": "application/json" } })
  }
  const abort = new AbortController()
  await upload("/db/restore", new File([new Uint8Array(2 * CHUNK + 1)], "b.db"), undefined, abort.signal)
  assert.deepEqual(signals, [abort.signal, abort.signal, undefined])
  signals.length = 0
  await upload("/db/restore", new File([new Uint8Array(CHUNK)], "b.db"), undefined, abort.signal)
  assert.deepEqual(signals, [undefined])
}

// Contract 2.6: POST /api/nodes/batch payloads for all five actions.
{
  const calls: { url: string; method?: string; body: unknown }[] = []
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : null })
    return new Response("{}", { headers: { "content-type": "application/json" } })
  }
  await batchNodes({ ids: [1, 2], action: "set_public", public: false })
  await batchNodes({ ids: [3], action: "set_group", group: "亚太主力" })
  await batchNodes({ ids: [1, 3], action: "set_notify", notify: true })
  await batchNodes({ ids: [2], action: "set_billing", billing_cycle: "monthly", currency: "CNY" })
  await batchNodes({ ids: [4], action: "delete" })
  assert.deepEqual(calls, [
    { url: "/api/nodes/batch", method: "POST", body: { ids: [1, 2], action: "set_public", public: false } },
    { url: "/api/nodes/batch", method: "POST", body: { ids: [3], action: "set_group", group: "亚太主力" } },
    { url: "/api/nodes/batch", method: "POST", body: { ids: [1, 3], action: "set_notify", notify: true } },
    { url: "/api/nodes/batch", method: "POST", body: { ids: [2], action: "set_billing", billing_cycle: "monthly", currency: "CNY" } },
    { url: "/api/nodes/batch", method: "POST", body: { ids: [4], action: "delete" } },
  ])
}

// High-frequency stream decoupling: staticNodeKey ignores telemetry churn and catches admin edits.
{
  const base = {
    id: 1,
    name: "HK-01",
    public: false,
    online: true,
    agent_version: "2.0.0",
    group: "亚太",
    country: "HK",
    ip: "203.0.113.1",
    ipv4: "203.0.113.1",
    ipv6: "",
    ipv4_pin: "",
    ipv6_pin: "",
    notify: true,
  }
  assert.equal(staticNodeKey({ ...base }), staticNodeKey({ ...base }))
  assert.notEqual(staticNodeKey(base), staticNodeKey({ ...base, notify: false }))
  assert.notEqual(staticNodeKey(base), staticNodeKey({ ...base, online: false }))
  assert.notEqual(staticNodeKey(base), staticNodeKey({ ...base, group: "美西" }))
}

// Formatting & monthly spend estimation across single-currency, multi-currency and one-off plans.
assert.equal(rate(0), "0 B/s")
assert.equal(rate(1024 * 1024 * 12.5), "12.5 MB/s")
assert.equal(cycleLabel("monthly"), "月付")
assert.equal(cycleLabel("yearly"), "年付")
assert.equal(cycleLabel("once"), "买断")
assert.equal(cycleLabel("6m"), "6月")
{
  const free = estimateMonthlySpend([{ price: 0, currency: "CNY", billing_cycle: "monthly" }, { price: 99, currency: "USD", billing_cycle: "once" }])
  assert.equal(free.totalText, "免费")
  assert.equal(free.onceCount, 1)

  const cnyOnly = estimateMonthlySpend([
    { price: 30, currency: "CNY", billing_cycle: "monthly" },
    { price: 120, currency: "CNY", billing_cycle: "yearly" },
  ])
  assert.equal(cnyOnly.totalText, "¥40.00/月")
  assert.equal(cnyOnly.recurringCount, 2)

  const mixed = estimateMonthlySpend([
    { price: 10, currency: "USD", billing_cycle: "monthly" },
    { price: 27.5, currency: "CNY", billing_cycle: "monthly" },
  ])
  assert.equal(mixed.totalText, "≈ ¥99.90/月")
  assert.ok(mixed.breakdownText.includes("US$10.00") && mixed.breakdownText.includes("¥27.50"))
  assert.ok(mixed.rateHint?.includes("参考汇率"))

  // "RMB" normalizes to "CNY" so CNY+RMB fleets stay single-currency and mixed fleets convert cleanly.
  const rmbMerged = estimateMonthlySpend([
    { price: 30, currency: "RMB", billing_cycle: "monthly" },
    { price: 120, currency: "CNY", billing_cycle: "yearly" },
  ])
  assert.equal(rmbMerged.totalText, "¥40.00/月")
  assert.equal(rmbMerged.recurringCount, 2)
  assert.equal(rmbMerged.rateHint, undefined)

  const rmbMixed = estimateMonthlySpend([
    { price: 10, currency: "USD", billing_cycle: "monthly" },
    { price: 27.6, currency: "rmb", billing_cycle: "monthly" },
  ])
  assert.equal(rmbMixed.totalText, "≈ ¥100.00/月")
  assert.ok(rmbMixed.breakdownText.includes("¥27.60"))

  // rateSource: "fallback" must label 参考汇率 even when usdRates is provided; "cache"/"live" label 实时汇率.
  const fallbackRated = estimateMonthlySpend(
    [
      { price: 10, currency: "USD", billing_cycle: "monthly" },
      { price: 27.6, currency: "CNY", billing_cycle: "monthly" },
    ],
    "CNY",
    { USD: 1, CNY: 7.24 },
    "fallback",
  )
  assert.equal(fallbackRated.totalText, "≈ ¥100.00/月")
  assert.equal(fallbackRated.rateHint, "参考汇率 1 USD ≈ ¥7.24")

  const cacheRated = estimateMonthlySpend(
    [
      { price: 10, currency: "USD", billing_cycle: "monthly" },
      { price: 30, currency: "CNY", billing_cycle: "monthly" },
    ],
    "CNY",
    { USD: 1, CNY: 7.0 },
    "cache",
  )
  assert.equal(cacheRated.totalText, "≈ ¥100.00/月")
  assert.equal(cacheRated.rateHint, "实时汇率 1 USD ≈ ¥7.00")

  // Unknown currency must NOT be multiplied by TO_CNY.USD (7.24x) and should be flagged cleanly.
  const unknownCurrency = estimateMonthlySpend(
    [
      { price: 10, currency: "USD", billing_cycle: "monthly" },
      { price: 100, currency: "XYZ", billing_cycle: "monthly" },
    ],
    "CNY",
  )
  assert.equal(unknownCurrency.totalText, "≈ ¥72.40/月")
  assert.match(unknownCurrency.breakdownText, /XYZ\s+100\.00/)
  assert.ok(unknownCurrency.breakdownText.includes("另含未换算币种"))

  // cycleMonths("0m") must return NaN and NOT be miscounted as a one-off ("once") plan.
  assert.ok(Number.isNaN(cycleMonths("0m")))
  assert.equal(cycleMonths("once"), 0)
  assert.equal(cycleMonths("6m"), 6)
  const zeroMonth = estimateMonthlySpend([{ price: 50, currency: "CNY", billing_cycle: "0m" }])
  assert.equal(zeroMonth.totalText, "免费")
  assert.equal(zeroMonth.onceCount, 0)
  assert.equal(zeroMonth.recurringCount, 0)

  // Live USD-based FX rates match public page to the penny and clarify excluded `once` nodes.
  const liveMixed = estimateMonthlySpend(
    [
      { price: 83.9, currency: "USD", billing_cycle: "yearly" },
      { price: 2114.41, currency: "CNY", billing_cycle: "yearly" },
      { price: 99, currency: "USD", billing_cycle: "once" },
    ],
    "CNY",
    { USD: 1, CNY: 6.685924 },
    "live",
  )
  assert.equal(liveMixed.totalText, "≈ ¥222.95/月")
  assert.equal(liveMixed.recurringCount, 2)
  assert.equal(liveMixed.onceCount, 1)
  assert.ok(liveMixed.breakdownText.includes("US$6.99"))
  assert.ok(liveMixed.breakdownText.includes("¥176.20"))
  assert.ok(liveMixed.breakdownText.includes("1台买断不计月费"))
  assert.equal(liveMixed.rateHint, "实时汇率 1 USD ≈ ¥6.69")

  // Regional helper for Ping quick-select (`CN`/`HK`/`MO` vs overseas, with `country_pin` override).
  for (const code of ["CN", "cn", " HK ", "MO"]) {
    assert.equal(isDomesticOrHkNode({ country: code }), true, code)
  }
  for (const code of ["US", "JP", "SG", "TW", "KR", ""]) {
    assert.equal(isDomesticOrHkNode({ country: code }), false, code || "(empty)")
  }
  assert.equal(isDomesticOrHkNode({ country: "US", country_pin: "HK" }), true)
  assert.equal(isDomesticOrHkNode({ country: "CN", country_pin: "JP" }), false)
  assert.equal(isDomesticOrHkNode({ country: "CN", country_pin: "   " }), true)
}

// Contract 2.5: multi-dimensional alert threshold validation & normalization.
{
  const baseOk = normalizeNotifyPatch(NOTIFY_BASE_RULES, (k) => ({ notify_grace: "5", notify_traffic: "", notify_expiry: "14" })[k] ?? "")
  assert.deepEqual(baseOk.patch, { notify_grace: "5", notify_traffic: "0", notify_expiry: "14" })

  const baseBad = normalizeNotifyPatch(NOTIFY_BASE_RULES, (k) => (k === "notify_grace" ? "0" : "10"))
  assert.ok(baseBad.error?.includes("离线宽限期"))

  const resOk = normalizeNotifyPatch(
    NOTIFY_RESOURCE_RULES,
    (k) => ({ notify_cpu: "90", notify_mem: "85", notify_disk: "92", notify_loss: "", notify_loss_mins: "", notify_metric_mins: "", notify_cert: "14" })[k] ?? "",
  )
  assert.deepEqual(resOk.patch, {
    notify_cpu: "90",
    notify_mem: "85",
    notify_disk: "92",
    notify_loss: "0",
    notify_loss_mins: "0",
    notify_metric_mins: "0",
    notify_cert: "14",
  })

  const resBadDebounce = normalizeNotifyPatch(NOTIFY_RESOURCE_RULES, (k) => (k === "notify_loss_mins" ? "45" : "0"))
  assert.ok(resBadDebounce.error?.includes("丢包防抖"))

  const resBadCpu = normalizeNotifyPatch(NOTIFY_RESOURCE_RULES, (k) => (k === "notify_cpu" ? "101" : "0"))
  assert.ok(resBadCpu.error?.includes("CPU"))

  const resBadCert = normalizeNotifyPatch(NOTIFY_RESOURCE_RULES, (k) => (k === "notify_cert" ? "400" : "0"))
  assert.ok(resBadCert.error?.includes("HTTPS 证书"))
}

// Contract 2.7: flagship theme.json config schema compatibility (all 6 types: title, select, boolean, number, string, text).
{
  const themeSchema = [
    { type: "title", label: "视觉与布局" },
    { key: "show_summary", type: "boolean", default: true },
    {
      key: "default_view",
      type: "select",
      default: "grid",
      options: [{ value: "grid" }, { value: "compact" }, { value: "table" }, { value: "matrix" }],
    },
    { key: "show_billing", type: "boolean", default: true },
    {
      key: "target_currency",
      type: "select",
      default: "CNY",
      options: [{ value: "CNY" }, { value: "USD" }, { value: "EUR" }, { value: "HKD" }, { value: "JPY" }, { value: "GBP" }],
    },
    { key: "probe_strip_bars", type: "number", default: 24, min: 12, max: 60, step: 1 },
    { type: "title", label: "外观与自定义" },
    { key: "wallpaper_url", type: "string", default: "" },
    { key: "probe_placeholder_title", type: "string", default: "OpenAI 响应" },
    { key: "probe_placeholder_label", type: "string", default: "关闭" },
    { key: "notice", type: "text", default: "" },
    { key: "custom_css", type: "text", default: "" },
  ]
  const formEntries = configForm(themeSchema)
  const sections = configSections(formEntries)
  assert.equal(sections.length, 2)
  assert.equal(sections[0].label, "视觉与布局")
  assert.equal(sections[1].label, "外观与自定义")
  const fields = configFields(themeSchema)
  assert.equal(fields.length, 10)
  assert.deepEqual(configValues(fields, { default_view: "matrix", target_currency: "USD", custom_css: ".card{}" }), {
    show_summary: true,
    default_view: "matrix",
    show_billing: true,
    target_currency: "USD",
    probe_strip_bars: 24,
    wallpaper_url: "",
    probe_placeholder_title: "OpenAI 响应",
    probe_placeholder_label: "关闭",
    notice: "",
    custom_css: ".card{}",
  })
}

// Real ../web-theme/theme.json contract: ZERO fields dropped, all 4 sections & 27 fields parsed,
// and legacy `skin` migrates cleanly on load & is stripped on save.
{
  const realTheme = JSON.parse(
    readFileSync(new URL("../../../web-theme/theme.json", import.meta.url), "utf8"),
  ) as { config: unknown[] }
  const realForm = configForm(realTheme.config)
  assert.equal(realForm.length, realTheme.config.length, "configForm must drop ZERO entries from real web-theme/theme.json")
  const realSections = configSections(realForm)
  assert.equal(realSections.length, 4)
  assert.deepEqual(
    realSections.map((s) => s.label),
    ["布局主题与配色", "探测微条与假卡片", "悬浮浮窗内容", "背景与自定义样式"],
  )
  const realFields = configFields(realTheme.config)
  assert.equal(realFields.length, 33)
  assert.equal(
    realSections.reduce((sum, s) => sum + s.fields.length, 0),
    33,
  )

  for (const [legacySkin, expected] of Object.entries(LEGACY_SKIN_MAP)) {
    const migrated = configValues(realFields, { skin: legacySkin })
    assert.equal(migrated.layout, "s317", `legacy skin ${legacySkin} falls back to s317 when classic options are hidden`)
    assert.equal(migrated.palette, expected.palette, `legacy skin ${legacySkin} palette`)
  }
  const explicitStudio = configValues(realFields, { skin: "cyber", layout: "s516" })
  assert.equal(explicitStudio.layout, "s516")
  assert.equal(explicitStudio.palette, "p1")

  const defaults = Object.fromEntries(realFields.map((f) => [f.key, f.default]))
  assert.deepEqual(configOverrides(realFields, { skin: "cyber" }, defaults), {})
  assert.deepEqual(configOverrides(realFields, { skin: "cyber" }, { ...defaults, palette: "p2" }), { palette: "p2" })
}

// v3.0 & v4.0: Cross-platform command & Ed25519 zero-trust unit suites.
await import("./commands.test.ts")
await import("./ed25519.test.ts")

// v3.0 & v4.0: Batch maintenance mute window & staticNodeKey mute/watch_targets/probe_extra tracking.
{
  const sent: unknown[] = []
  globalThis.fetch = async (_: RequestInfo | URL, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)))
    return new Response("{}", { headers: { "content-type": "application/json" } })
  }
  await batchNodes({ ids: [1, 5], action: "set_mute", mute_until: 1800000000 })
  assert.deepEqual(sent, [{ ids: [1, 5], action: "set_mute", mute_until: 1800000000 }])

  const nodeBase = {
    id: 1,
    name: "SG-01",
    public: true,
    online: true,
    agent_version: "4.0.0",
    group: "亚太",
    country: "SG",
    ip: "198.51.100.2",
    ipv4: "198.51.100.2",
    ipv6: "",
    ipv4_pin: "",
    ipv6_pin: "",
    notify: true,
    mute_until: 0,
    watch_targets: "systemd:nginx",
    probe_extra: 0,
  }
  assert.notEqual(staticNodeKey(nodeBase), staticNodeKey({ ...nodeBase, mute_until: 1800000000 }))
  assert.notEqual(staticNodeKey(nodeBase), staticNodeKey({ ...nodeBase, watch_targets: "systemd:nginx,port:443" }))
  assert.notEqual(staticNodeKey(nodeBase), staticNodeKey({ ...nodeBase, probe_extra: 3 }))
}

// v3.0: HTTP 428 JSON TOTP challenge parsing in ApiError.
{
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ totp_required: true, error: "请输入两步验证动态口令" }), {
      status: 428,
      headers: { "content-type": "application/json" },
    })
  await assert.rejects(
    () => api("/auth/login", { method: "POST", body: JSON.stringify({ password: "secret" }) }),
    (err: unknown) => {
      assert.ok(err instanceof ApiError)
      assert.equal(err.status, 428)
      assert.equal(err.message, "请输入两步验证动态口令")
      assert.equal(err.data?.totp_required, true)
      return true
    },
  )
}

// v3.0: WebAuthn Base64URL codec round-trips across padding boundaries and 0xfb..0xff bytes.
for (const sample of [
  new Uint8Array([251, 255, 254, 62, 63, 0, 1]),
  new Uint8Array([1, 2]),
  new Uint8Array([9, 8, 7]),
  new Uint8Array(32).map((_, i) => (i * 37) & 0xff),
]) {
  const encoded = toBase64Url(sample)
  assert.ok(!/[+/=]/.test(encoded), `must be strict base64url: ${encoded}`)
  assert.deepEqual(fromBase64Url(encoded), sample)
}

// v3.0: Dependency-free ISO 18004 QR Code matrix & finder pattern verification.
{
  const m1 = encodeQr("HELLO")
  assert.equal(m1.length, 21)
  // Top-left, top-right, bottom-left 7x7 finder corners and centers must be dark.
  for (const [r0, c0] of [[0, 0], [0, 14], [14, 0]] as const) {
    assert.equal(m1[r0][c0], true)
    assert.equal(m1[r0 + 6][c0 + 6], true)
    assert.equal(m1[r0 + 3][c0 + 3], true)
    assert.equal(m1[r0 + 1][c0 + 1], false)
  }
  const otpUri = "otpauth://totp/RustProbe:admin?secret=JBSWY3DPEHPK3PXP&issuer=RustProbe&digits=6&period=30"
  const mOtp = encodeQr(otpUri)
  assert.ok(mOtp.length >= 33 && (mOtp.length - 17) % 4 === 0)
  const svg = qrSvgPath(mOtp, 2)
  assert.equal(svg.size, mOtp.length + 4)
  assert.ok(svg.d.startsWith("M"))
}

// v5.0: RBAC login, users, domain watches, push monitors, DDNS, RBL, subscribers, GitOps, Web Push, Scriptable & remote backup.
{
  assert.equal(normalizeGroupsCsv([" 香港 ", "东京", "香港", ""]), "香港,东京")
  assert.equal(normalizeGroupsCsv(" 亚太 , 美西 , 亚太 "), "亚太,美西")
  assert.equal(
    pushMonitorCurl("https://probe.example.com/", { token: "abc123" }),
    'curl -fsS "https://probe.example.com/api/push/abc123?status=ok"',
  )
  assert.equal(
    pushMonitorCurl("https://probe.example.com", { push_url: "/api/push/tok99?status=ok" }),
    'curl -fsS "https://probe.example.com/api/push/tok99?status=ok"',
  )
  assert.equal(
    scriptableEndpoint("https://probe.example.com/"),
    "https://probe.example.com/api/v1/scriptable.js",
  )
  const widgetCode = buildScriptableWidget("https://probe.example.com/", "lp_secret", "My Fleet")
  assert.ok(widgetCode.includes('const HUB_URL = "https://probe.example.com";'))
  assert.ok(widgetCode.includes('const API_KEY = "lp_secret";'))
  assert.ok(widgetCode.includes('const SITE_TITLE = "My Fleet";'))
  assert.ok(widgetCode.includes("/api/v1/widget"))
  assert.ok(widgetCode.includes("data.summary?.online"))
  assert.ok(widgetCode.includes("data.summary?.total"))
  assert.ok(widgetCode.includes("data.site_name || SITE_TITLE"))
  assert.ok(widgetCode.includes("typeof n.metrics.cpu === 'number'"))
  assert.ok(!widgetCode.includes("v5.0"))

  // Hub `/nodes/{id}/metrics` returns flat `ping` + `probes` map; group into PingSeries[] cleanly.
  const groupedPing = normalizePingSeries({
    ping: [
      { ts: 200, task_id: 2, latency: 42.5, loss: 0 },
      { ts: 100, task_id: 1, latency: 18.2, loss: 0 },
      { ts: 200, task_id: 1, latency: null, loss: 100 },
      { ts: 100, task_id: 2, latency: 40.0, loss: 0 },
      { ts: 150, task_id: 9, latency: 12.0 },
    ],
    probes: { "1": "上海电信", "2": "北京联通" },
  })
  assert.deepEqual(groupedPing, [
    {
      id: 2,
      task_id: 2,
      name: "北京联通",
      points: [
        { ts: 100, latency: 40.0, loss: 0 },
        { ts: 200, latency: 42.5, loss: 0 },
      ],
    },
    {
      id: 1,
      task_id: 1,
      name: "上海电信",
      points: [
        { ts: 100, latency: 18.2, loss: 0 },
        { ts: 200, latency: null, loss: 100 },
      ],
    },
    {
      id: 9,
      task_id: 9,
      name: "探测 9",
      points: [{ ts: 150, latency: 12.0, loss: undefined }],
    },
  ])
  assert.deepEqual(
    normalizePingSeries({ pings: [{ id: 3, name: "Fallback", points: [{ ts: 10, latency: 5 }] }] }),
    [{ id: 3, name: "Fallback", points: [{ ts: 10, latency: 5 }] }],
  )
  assert.deepEqual(normalizePingSeries({ ping: [] }), [])

  const logCalls: { url: string; method: string; body: unknown }[] = []
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    const body = init?.body ? JSON.parse(String(init.body)) : null
    logCalls.push({ url, method, body })

    if (url === "/api/users" && method === "GET") {
      return new Response(
        JSON.stringify({ users: [{ id: 2, username: "ops", role: "operator", allowed_groups: "亚太", created_at: 1700000000 }] }),
        { headers: { "content-type": "application/json" } },
      )
    }
    if (url === "/api/domain-watches" && method === "GET") {
      return new Response(
        JSON.stringify([{ id: 10, name: "主站", domain: "example.com", port: 443, expect_dns: "", interval_secs: 3600, alert_days: 14 }]),
        { headers: { "content-type": "application/json" } },
      )
    }
    if (url === "/api/push-monitors" && method === "GET") {
      return new Response(
        JSON.stringify({ monitors: [{ id: 7, name: "Cron", interval_secs: 300, grace_secs: 60, last_push_at: 0, last_status: "pending" }] }),
        { headers: { "content-type": "application/json" } },
      )
    }
    if (url === "/api/ddns-rules" && method === "GET") {
      return new Response(
        JSON.stringify({
          rules: [
            { id: 1, node_id: 5, provider: "cloudflare", zone_id: "z1", record_name: "hk.example.com", ip_mode: "ipv4", last_ip: "", last_sync_at: 0, last_error: "", enabled: 1 },
            { id: 2, node_id: 9, provider: "aliyun", zone_id: "ak", record_name: "jp.example.com", ip_mode: "both", last_ip: "", last_sync_at: 0, last_error: "", enabled: 1 },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      )
    }
    if (url === "/api/nodes/5/rbl-check") {
      return new Response(JSON.stringify({ ok: true, rbl_hits: ["zen.spamhaus.org"] }), {
        headers: { "content-type": "application/json" },
      })
    }
    if (url === "/api/admin/status-subscribers" && method === "GET") {
      return new Response(
        JSON.stringify({ subscribers: [{ id: 3, page_slug: "vip", kind: "webhook", target_mask: "https://hooks.slack.com/***", created_at: 1700000000 }] }),
        { headers: { "content-type": "application/json" } },
      )
    }
    if (url.startsWith("/api/admin/gitops/export")) {
      return new Response("ping_tasks:\n  - name: HK\n", { headers: { "content-type": "text/yaml; charset=utf-8" } })
    }
    if (url === "/api/admin/gitops/import") {
      return new Response(JSON.stringify({ ok: true, applied: { ping_tasks: 1 } }), {
        headers: { "content-type": "application/json" },
      })
    }
    if (url === "/api/webpush/vapid-public-key") {
      return new Response(JSON.stringify({ public_key: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg" }), {
        headers: { "content-type": "application/json" },
      })
    }
    if (url === "/api/db/backup-remote") {
      return new Response(JSON.stringify({ ok: true, bytes: 4096, target: "s3" }), {
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(JSON.stringify({ ok: true, id: 1 }), { headers: { "content-type": "application/json" } })
  }

  await login("owner-pass")
  await login("sub-pass", "ops-asia", "123456")
  assert.deepEqual(logCalls[0], { url: "/api/auth/login", method: "POST", body: { password: "owner-pass" } })
  assert.deepEqual(logCalls[1], {
    url: "/api/auth/login",
    method: "POST",
    body: { password: "sub-pass", username: "ops-asia", totp_code: "123456" },
  })

  const users = await listUsers()
  assert.equal(users.length, 1)
  assert.equal(users[0].role, "operator")
  await createUser({ username: "viewer1", password: "password123", role: "viewer", allowed_groups: "亚太,欧美" })
  await updateUser(2, { role: "admin", allowed_groups: "" })
  await deleteUser(2)

  const watches = await listDomainWatches()
  assert.equal(watches[0].domain, "example.com")
  await createDomainWatch({ name: "主站", domain: "example.com", port: 443, expect_dns: "203.0.113.1", interval_secs: 3600, alert_days: 14 })
  await updateDomainWatch(10, { name: "主站", domain: "example.com", port: 443, expect_dns: "", interval_secs: 1800, alert_days: 7 })
  await checkDomainWatch(10)
  await deleteDomainWatch(10)

  const monitors = await listPushMonitors()
  assert.equal(monitors[0].name, "Cron")
  await createPushMonitor({
    name: "Backup",
    interval_secs: 3600,
    grace_secs: 120,
    public: true,
    node_id: 5,
    chain: "家中 Debian → 品川 HTTPS → WireGuard → 落地服务",
    alert_after: 3,
  })
  await updatePushMonitor(7, {
    name: "Backup-v2",
    interval_secs: 60,
    grace_secs: 30,
    public: true,
    node_id: null,
    chain: "OVH → PROWEE → ATT5 → OpenAI API",
    alert_after: 5,
  })
  await deletePushMonitor(7)

  const e2eDefault = pushMonitorE2EScript("https://probe.example.com/", "tok_e2e_1")
  assert.ok(e2eDefault.includes("PUSH_URL='https://probe.example.com/api/push/tok_e2e_1'"))
  assert.ok(e2eDefault.includes("TARGET='https://www.google.com/generate_204'"))
  assert.ok(e2eDefault.includes("LC_ALL=C"))
  assert.ok(e2eDefault.includes("time_total"))
  assert.ok(e2eDefault.includes("?status=ok&ping=${MS}"))
  assert.ok(e2eDefault.includes("?status=fail&ping=${MS:-0}&msg=${MSG}"))

  const e2eCustom = pushMonitorE2EScript("https://probe.example.com", "/api/push/tok_e2e_2?status=ok", "https://api.openai.com/v1/models")
  assert.ok(e2eCustom.includes("PUSH_URL='https://probe.example.com/api/push/tok_e2e_2'"))
  assert.ok(e2eCustom.includes("TARGET='https://api.openai.com/v1/models'"))

  const updateCall = logCalls.find((c) => c.url === "/api/push-monitors/7" && c.method === "PUT")
  assert.deepEqual(updateCall?.body, {
    name: "Backup-v2",
    interval_secs: 60,
    grace_secs: 30,
    public: true,
    node_id: null,
    chain: "OVH → PROWEE → ATT5 → OpenAI API",
    alert_after: 5,
  })

  const node5Rules = await listDdnsRules(5)
  assert.equal(node5Rules.length, 1)
  assert.equal(node5Rules[0].record_name, "hk.example.com")
  await createDdnsRule({ node_id: 5, provider: "cloudflare", zone_id: "z1", record_name: "hk.example.com", token: "sec", ip_mode: "ipv4", enabled: true })
  await updateDdnsRule(1, { ip_mode: "both", enabled: false })
  await syncDdnsRule(1)
  await deleteDdnsRule(1)

  const rblRes = await checkNodeRbl(5)
  assert.deepEqual(rblRes.rbl_hits, ["zen.spamhaus.org"])

  const subs = await listStatusSubscribers()
  assert.equal(subs.length, 1)
  assert.equal(subs[0].page_slug, "vip")
  await deleteStatusSubscriber(3)

  const yamlText = await exportGitops("yaml")
  assert.ok(yamlText.startsWith("ping_tasks:"))
  const importRes = await importGitops("yaml", yamlText)
  assert.equal(importRes.applied?.ping_tasks, 1)

  const vapid = await getVapidPublicKey()
  assert.ok(vapid.public_key.startsWith("BEl62"))
  await subscribeWebPush({ endpoint: "https://fcm.googleapis.com/fcm/send/1", keys: { p256dh: "k1", auth: "a1" } })
  await testWebPush()

  const backupRes = await triggerRemoteBackup()
  assert.equal(backupRes.ok, true)
  assert.equal(backupRes.bytes, 4096)
  assert.equal(backupRes.target, "s3")

  // Live FX rates fetcher: parses valid response and degrades cleanly to null on failure.
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ base: "USD", rates: { USD: 1, CNY: 6.685924, EUR: 0.92 }, source: "live" }), {
      headers: { "content-type": "application/json" },
    })
  const fxOk = await fetchFxRates()
  assert.deepEqual(fxOk, { base: "USD", rates: { USD: 1, CNY: 6.685924, EUR: 0.92 }, source: "live" })

  globalThis.fetch = async () => new Response("error", { status: 503 })
  assert.equal(await fetchFxRates(), null)

  // Admin 24h latency health scoring & degradation top-3 summary
  const healthMatrix = {
    hours: 24,
    tasks: [
      { id: 1, name: "广西电信", kind: "tcp" as const, last_status: null, cert_days: null },
      { id: 2, name: "陕西联通", kind: "tcp" as const, last_status: null, cert_days: null },
    ],
    nodes: [
      {
        node_id: 10,
        cells: {
          "1": { latest: 30, avg: 30, loss: 0, jitter: 2 },
          "2": { latest: 40, avg: 40, loss: 0, jitter: 3 },
        },
      },
      {
        node_id: 20,
        cells: {
          "1": { latest: 220, avg: 230, loss: 12, jitter: 35 },
          "2": { latest: -1, avg: null, loss: 100, jitter: null },
        },
      },
    ],
  }
  const hGood = computeAdminNodeHealth(healthMatrix.nodes[0].cells, [1, 2])!
  const hBad = computeAdminNodeHealth(healthMatrix.nodes[1].cells, [1, 2])!
  assert.equal(hGood.score, 100)
  assert.ok(hBad.score < 30)
  const hSum = summarizeLatencyHealth(
    [
      { id: 10, name: "HK-Good" } as never,
      { id: 20, name: "US-Degraded" } as never,
    ],
    healthMatrix,
  )
  assert.equal(hSum.lowestScore[0].node.id, 20)
  assert.equal(hSum.topJitter[0].node.id, 20)
  assert.equal(hSum.topLoss[0].node.id, 20)

  // Sanitized theme preset export & validated import (drops secrets, blocks XSS)
  const sampleFields = configFields([
    { key: "layout", type: "select", default: "s317", options: [{ value: "s317" }, { value: "s309" }] },
    { key: "wallpaper_url", type: "string", default: "" },
    { key: "wallpaper_blur", type: "number", default: 16, min: 0, max: 40 },
    { key: "custom_css", type: "text", default: "" },
    { key: "show_billing", type: "boolean", default: true },
  ])
  const preset = buildSanitizedThemePreset("default", sampleFields, {
    layout: "s309",
    wallpaper_url: "https://cdn.example.com/bg.webp",
    wallpaper_blur: 12,
    custom_css: ".surface { border-radius: 14px; }",
    show_billing: false,
    api_token: "must-not-export",
  })
  assert.equal((preset.theme_config as Record<string, unknown>).api_token, undefined)
  assert.equal((preset.theme_config as Record<string, unknown>).layout, "s309")

  const okImp = parseThemePresetImport(
    JSON.stringify({ ...preset, theme_config: { ...(preset.theme_config as object), secret: "drop" } }),
    sampleFields,
    configValues(sampleFields, {}),
  )
  assert.equal(okImp.ok, true)
  if (okImp.ok) {
    assert.equal(okImp.values.layout, "s309")
    assert.equal(okImp.values.show_billing, false)
    assert.deepEqual(okImp.ignoredKeys, ["secret"])
  }
  const badUrl = parseThemePresetImport(
    JSON.stringify({ wallpaper_url: "javascript:alert(1)" }),
    sampleFields,
    configValues(sampleFields, {}),
  )
  assert.equal(badUrl.ok, false)
  const userinfoUrl = parseThemePresetImport(
    JSON.stringify({ wallpaper_url: "https://good.example@evil.example/bg.jpg" }),
    sampleFields,
    configValues(sampleFields, {}),
  )
  assert.equal(userinfoUrl.ok, false)
  const badCss = parseThemePresetImport(
    JSON.stringify({ custom_css: "</style><script>alert(1)</script>" }),
    sampleFields,
    configValues(sampleFields, {}),
  )
  assert.equal(badCss.ok, false)
  const importCss = parseThemePresetImport(
    JSON.stringify({ custom_css: "@import url('https://evil.example/x.css');" }),
    sampleFields,
    configValues(sampleFields, {}),
  )
  assert.equal(importCss.ok, false)
  // Whitespace number field in buildSanitizedThemePreset falls back to default (not 0)
  const blankNumPreset = buildSanitizedThemePreset("default", sampleFields, {
    wallpaper_blur: "   ",
  })
  assert.equal((blankNumPreset.theme_config as Record<string, unknown>).wallpaper_blur, 16)
  // Sparse GitOps theme_config resets omitted fields back to defaults
  const sparseReset = parseThemePresetImport(
    JSON.stringify({ theme_config: { layout: "s309" } }),
    sampleFields,
    { ...configValues(sampleFields, {}), show_billing: false },
  )
  assert.equal(sparseReset.ok, true)
  if (sparseReset.ok) {
    assert.equal(sparseReset.fullReset, true)
    assert.equal(sparseReset.values.show_billing, true)
  }
}

console.log("batch API, stream keys, spend estimation, alert thresholds, WebAuthn, QR & v5.0 contract checks passed")

await import("./path-probes.test.ts")
await import("./guideData.test.ts")
