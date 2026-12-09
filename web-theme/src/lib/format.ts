import { useEffect, useState } from "preact/hooks"
import type { Node } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"]
const SHORT_UNITS = ["B", "K", "M", "G", "T", "P"]

const unitOf = (n: number, base = 1024) => Math.min(Math.floor(Math.log(n) / Math.log(base)), UNITS.length - 1)

export const baseOf = (node: { traffic_base?: number }) => (node.traffic_base === 1000 ? 1000 : 1024)

export function bytes(n: number, digits?: number, base = 1024): string {
  if (!n || n < 1 || !Number.isFinite(n)) return "0 B"
  const i = unitOf(n, base)
  const v = n / base ** i
  return `${v.toFixed(i === 0 ? 0 : (digits ?? (v >= 100 ? 0 : v >= 10 ? 1 : 2)))} ${UNITS[i]}`
}

export function compactBytes(n: number, base = 1024): string {
  if (!n || n < 1 || !Number.isFinite(n)) return "0B"
  const i = unitOf(n, base)
  const v = n / base ** i
  return `${v.toFixed(i === 0 ? 0 : v >= 100 ? 0 : 1)}${SHORT_UNITS[i]}`
}

export function pair(used: number, total: number, base = 1024): string {
  if (used > 0 && total > 0 && unitOf(used, base) === unitOf(total, base)) {
    const i = unitOf(total, base)
    const f = (n: number) => (n / base ** i).toFixed(i === 0 ? 0 : 2)
    return `${f(used)} / ${f(total)} ${UNITS[i]}`
  }
  return `${bytes(used, undefined, base)} / ${bytes(total, undefined, base)}`
}

export function rate(n: number): string {
  return `${bytes(n, 1)}/s`
}

export function compactRate(n: number): string {
  return `${compactBytes(n)}/s`
}

export function percent(used: number, total: number): number {
  return total > 0 ? (used / total) * 100 : 0
}

export function monthUsage(node: Pick<Node, "month_used" | "month_rx" | "month_tx" | "traffic_mode">): number {
  if (typeof node.month_used === "number") return node.month_used
  const { month_rx: rx, month_tx: tx } = node
  switch (node.traffic_mode) {
    case "up":
      return tx
    case "down":
      return rx
    case "max":
      return Math.max(rx, tx)
    default:
      return rx + tx
  }
}

export function uptime(seconds: number): string {
  if (!seconds || seconds < 1) return "—"
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return d > 0 ? `${d} 天 ${h} 时` : h > 0 ? `${h} 时 ${m} 分` : `${Math.max(1, m)} 分`
}

export function shortUptime(seconds: number): string {
  if (!seconds || seconds < 1) return "—"
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return d > 0 ? `${d}天` : h > 0 ? `${h}时` : `${Math.max(1, m)}分`
}

export function daysUntil(date?: string | null): number | null {
  if (!date) return null
  const target = new Date(`${date}T00:00:00Z`).getTime()
  if (Number.isNaN(target)) return null
  return Math.ceil((target - Date.now()) / 86400000)
}

/** Escapes a CSV cell and neutralizes spreadsheet formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`). */
export function escapeCsvCell(v: unknown): string {
  const raw = String(v ?? "")
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw
  return `"${safe.replace(/"/g, '""')}"`
}

export function expiresIn(node: { expires_in?: number | null; expires_at: string | null }): number | null {
  return node.expires_in !== undefined ? node.expires_in : daysUntil(node.expires_at)
}

/** Days until next monthly traffic reset day (`1..31`). Returns `0` when today is the reset day. */
export function trafficResetCountdown(resetDay?: number | null, now = new Date()): number | null {
  if (resetDay == null || !Number.isFinite(resetDay)) return null
  const day = Math.floor(resetDay)
  if (day < 1 || day > 31) return null

  const year = now.getFullYear()
  const month = now.getMonth()
  const today = new Date(year, month, now.getDate())
  const daysInThisMonth = new Date(year, month + 1, 0).getDate()
  const targetThisMonth = new Date(year, month, Math.min(day, daysInThisMonth))

  if (targetThisMonth.getTime() >= today.getTime()) {
    return Math.round((targetThisMonth.getTime() - today.getTime()) / 86_400_000)
  }

  const nextYear = month === 11 ? year + 1 : year
  const nextMonth = (month + 1) % 12
  const daysInNextMonth = new Date(nextYear, nextMonth + 1, 0).getDate()
  const targetNextMonth = new Date(nextYear, nextMonth, Math.min(day, daysInNextMonth))
  return Math.round((targetNextMonth.getTime() - today.getTime()) / 86_400_000)
}

export const FOREVER = "∞"

export function splitRemarks(remark?: string | null): string[] {
  if (!remark) return []
  return remark
    .split(/[|·]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

const MONEY = new Map<string, Intl.NumberFormat>()

export function money(amount: number, currency: string): string {
  try {
    let format = MONEY.get(currency)
    if (!format) {
      format = new Intl.NumberFormat("zh-CN", { style: "currency", currency, maximumFractionDigits: 2 })
      MONEY.set(currency, format)
    }
    return format.format(amount)
  } catch {
    return `${currency} ${amount.toFixed(2)}`.trim()
  }
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: "¥",
  USD: "$",
  EUR: "€",
  GBP: "£",
  HKD: "HK$",
  JPY: "JP¥",
  KRW: "₩",
  AUD: "A$",
  CAD: "C$",
  SGD: "S$",
  TWD: "NT$",
}

export function shortMoney(amount: number, currency: string): string {
  const code = (currency || "CNY").toUpperCase()
  const sym = CURRENCY_SYMBOLS[code]
  const abs = Math.abs(amount)
  const digits = code === "JPY" || code === "KRW" || abs >= 1000 ? 0 : abs >= 100 ? 1 : 2
  const formatted = amount.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  })
  return sym ? `${sym}${formatted}` : `${code} ${formatted}`
}

export const FX_TO_CNY: Record<string, number> = {
  CNY: 1,
  RMB: 1,
  USD: 7.24,
  EUR: 7.86,
  GBP: 9.18,
  HKD: 0.93,
  JPY: 0.048,
  KRW: 0.0052,
  AUD: 4.72,
  CAD: 5.25,
  SGD: 5.38,
  TWD: 0.225,
  CHF: 8.15,
  RUB: 0.078,
  MYR: 1.62,
}

export type RatesMeta = {
  updatedAt: number
  source: "live" | "fallback"
  rates: Record<string, number>
}

let ratesMeta: RatesMeta = {
  updatedAt: 0,
  source: "fallback",
  rates: { ...FX_TO_CNY },
}

const rateListeners = new Set<() => void>()

function notifyRates() {
  for (const fn of rateListeners) fn()
}

export function getRatesMeta(): RatesMeta {
  return ratesMeta
}

export function subscribeRates(listener: () => void): () => void {
  rateListeners.add(listener)
  return () => {
    rateListeners.delete(listener)
  }
}

export function useLiveRates(): RatesMeta {
  const [meta, setMeta] = useState<RatesMeta>(() => ratesMeta)
  useEffect(() => {
    setMeta(ratesMeta)
    return subscribeRates(() => setMeta(ratesMeta))
  }, [])
  return meta
}

export function applyRatesPayload(raw: unknown): RatesMeta {
  if (!raw || typeof raw !== "object") return ratesMeta
  const obj = raw as Record<string, unknown>
  const rawRates = (obj.rates && typeof obj.rates === "object" ? obj.rates : obj) as Record<string, unknown>
  const base = typeof obj.base === "string" ? obj.base.toUpperCase() : ""

  const numeric: Record<string, number> = {}
  for (const [k, v] of Object.entries(rawRates)) {
    const code = k.toUpperCase()
    const num = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN
    if (/^[A-Z]{3}$/.test(code) && Number.isFinite(num) && num > 0) {
      numeric[code] = num
    }
  }
  if (Object.keys(numeric).length === 0) return ratesMeta

  const normalized: Record<string, number> = { ...FX_TO_CNY }
  if (base === "USD" && numeric.CNY && numeric.CNY > 1) {
    const cnyPerUsd = numeric.CNY
    normalized.USD = cnyPerUsd
    normalized.CNY = 1
    normalized.RMB = 1
    for (const [code, perUsd] of Object.entries(numeric)) {
      if (code === "CNY" || code === "RMB") continue
      normalized[code] = cnyPerUsd / perUsd
    }
  } else if (base === "CNY" && numeric.USD && numeric.USD < 1) {
    normalized.CNY = 1
    normalized.RMB = 1
    for (const [code, perCny] of Object.entries(numeric)) {
      if (code === "CNY" || code === "RMB") continue
      normalized[code] = 1 / perCny
    }
  } else {
    // Direct `X -> CNY` rates (e.g., USD: 7.24, CNY: 1)
    for (const [code, toCny] of Object.entries(numeric)) {
      normalized[code] = toCny
    }
    normalized.CNY = 1
    normalized.RMB = 1
  }

  for (const [code, val] of Object.entries(normalized)) {
    FX_TO_CNY[code] = val
  }

  const rawUpdated =
    typeof obj.updated_at === "number"
      ? obj.updated_at
      : typeof obj.updatedAt === "number"
        ? obj.updatedAt
        : Date.now()
  const updatedAt = rawUpdated > 0 && rawUpdated < 1e12 ? rawUpdated * 1000 : rawUpdated
  const src: "live" | "fallback" = obj.source === "fallback" ? "fallback" : "live"

  ratesMeta = {
    updatedAt,
    source: src,
    rates: { ...FX_TO_CNY },
  }
  notifyRates()
  return ratesMeta
}

export async function fetchLiveRates(): Promise<RatesMeta> {
  try {
    const res = await fetch("/api/rates", { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) return ratesMeta
    const data = await res.json().catch(() => null)
    return applyRatesPayload(data)
  } catch {
    return ratesMeta
  }
}

export function convertCurrency(amount: number, from: string, to: string): number {
  if (!Number.isFinite(amount) || amount === 0) return 0
  const src = (from || "CNY").toUpperCase()
  const dst = (to || "CNY").toUpperCase()
  if (src === dst) return amount
  const srcRate = FX_TO_CNY[src]
  const dstRate = FX_TO_CNY[dst]
  if (!srcRate || !dstRate) return amount
  return (amount * srcRate) / dstRate
}

const NAMED_CYCLES: Record<string, number> = {
  monthly: 1,
  quarterly: 3,
  semiannual: 6,
  yearly: 12,
  biennial: 24,
  triennial: 36,
}

const CYCLE_WORDS: Record<number, string> = { 1: "月付", 3: "季付", 6: "半年付", 12: "年付" }
const CYCLE_SHORT: Record<number, string> = { 1: "月", 3: "季", 6: "半年", 12: "年" }

export function cycleMonths(billing: string): number | null {
  if (!billing || billing === "once") return null
  const months = NAMED_CYCLES[billing] ?? Number(/^(\d+)m$/.exec(billing)?.[1])
  return months > 0 ? months : null
}

export function cycleDays(billing: string): number | null {
  const m = cycleMonths(billing)
  if (!m) return null
  if (m === 1) return 30
  if (m === 3) return 91
  if (m === 6) return 182.5
  if (m % 12 === 0) return (m / 12) * 365
  return m * 30.4375
}

export function cycle(billing: string): string {
  if (billing === "once") return "一次性"
  const months = cycleMonths(billing)
  if (!months) return billing
  return CYCLE_WORDS[months] ?? (months % 12 ? `${months} 个月付` : `${months / 12} 年付`)
}

export function cycleShort(billing: string): string {
  if (billing === "once") return "买断"
  const months = cycleMonths(billing)
  if (!months) return billing
  return CYCLE_SHORT[months] ?? (months % 12 ? `${months}月` : `${months / 12}年`)
}

export function remainingValue(
  node: Pick<Node, "price" | "currency" | "billing_cycle" | "expires_at" | "expires_in">,
  targetCurrency: TargetCurrency = "CNY",
): number | null {
  if (!node.price || node.price <= 0) return null
  const totalDays = cycleDays(node.billing_cycle)
  if (!totalDays) return null
  const days = expiresIn(node)
  if (days === null) return null
  if (days <= 0) return 0
  const rawRemaining = node.price * (days / totalDays)
  return convertCurrency(rawRemaining, node.currency, targetCurrency)
}

export function monthlyCost(
  node: Pick<Node, "price" | "currency" | "billing_cycle">,
  targetCurrency: TargetCurrency = "CNY",
): number {
  if (!node.price || node.price <= 0) return 0
  const months = cycleMonths(node.billing_cycle)
  if (!months) return 0
  return convertCurrency(node.price / months, node.currency, targetCurrency)
}

export function fleetBilling(nodes: Node[], targetCurrency: TargetCurrency = "CNY") {
  let monthly = 0
  let remaining = 0
  let paidCount = 0
  let expiringSoon = 0

  for (const n of nodes) {
    if (n.price > 0) paidCount++
    monthly += monthlyCost(n, targetCurrency)
    const rem = remainingValue(n, targetCurrency)
    if (rem !== null) remaining += rem
    const d = expiresIn(n)
    if (d !== null && d <= 7) expiringSoon++
  }

  const annual = monthly * 12
  const daily = annual / 365

  return { monthly, annual, daily, remaining, paidCount, expiringSoon }
}

export function osName(name: string): string {
  if (!name) return ""
  return name.replace("GNU/Linux ", "").replace(/\s*\([^)]*\)\s*$/, "").trim()
}

export function distroShort(name: string): string {
  const clean = osName(name)
  if (!clean) return ""
  const m = clean.match(/^([A-Za-z]+(?:\s+Linux)?)\s*(\d+(?:\.\d+)?)?/i)
  if (!m) return clean.slice(0, 14)
  const brand = m[1].replace(/\s+Linux$/i, "")
  return m[2] ? `${brand} ${m[2].split(".")[0]}` : brand
}

export function cpuName(name: string): string {
  if (!name) return ""
  return name
    .replace(/\((R|TM|r|tm)\)/g, "")
    .replace(/\s+(CPU|Processor)\b/g, "")
    .replace(/\s+\d+-Core\b/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

export function deployed(node: { cpu_cores: number; mem_total: number }): boolean {
  return node.cpu_cores > 0 || node.mem_total > 0
}

/** Whether the node is currently inside an active scheduled maintenance window (`mute_until > now`). */
export function isInMaintenance(node: { mute_until?: number }, nowSec = Date.now() / 1000): boolean {
  return typeof node.mute_until === "number" && node.mute_until > nowSec
}

export function muteRemainingText(muteUntil?: number, nowSec = Date.now() / 1000): string {
  if (!muteUntil || muteUntil <= nowSec) return ""
  return `计划维护中（剩余 ${uptime(Math.ceil(muteUntil - nowSec))}）`
}

/** Format S.M.A.R.T. `power_hours` into human-friendly lifespan text, e.g. `4,280h (178天)` or `19,500h (2.2年)`. */
export function powerHoursText(hours?: number): string {
  if (hours === undefined || hours === null || !Number.isFinite(hours) || hours < 0) return "—"
  const h = Math.round(hours)
  const hStr = `${h.toLocaleString("en-US")}h`
  if (h >= 8760) return `${hStr} (${(h / 8760).toFixed(1)}年)`
  if (h >= 48) return `${hStr} (${Math.floor(h / 24)}天)`
  return hStr
}

export function fleetParts(
  nodes: { online: boolean; cpu_cores: number; mem_total: number; mute_until?: number }[],
  nowSec = Date.now() / 1000,
): string[] {
  if (nodes.length === 0) return ["暂无节点"]
  const maint = nodes.filter((n) => isInMaintenance(n, nowSec)).length
  const absent = nodes.filter((n) => !n.online && !isInMaintenance(n, nowSec) && deployed(n)).length
  const pending = nodes.filter((n) => !n.online && !isInMaintenance(n, nowSec) && !deployed(n)).length
  const parts = [
    maint > 0 ? `${maint} 维护中` : "",
    absent > 0 ? `${absent} 离线` : "",
    pending > 0 ? `${pending} 未接入` : "",
  ].filter(Boolean)
  return parts.length > 0 ? parts : ["全部在线"]
}

const REGION_NAMES_ZH: Record<string, string> = {
  HK: "香港",
  TW: "台湾",
  MO: "澳门",
  CN: "中国",
  JP: "日本",
  SG: "新加坡",
  KR: "韩国",
  US: "美国",
  GB: "英国",
  UK: "英国",
  DE: "德国",
  NL: "荷兰",
  FR: "法国",
  CA: "加拿大",
  AU: "澳大利亚",
  RU: "俄罗斯",
  IN: "印度",
  MY: "马来西亚",
  TH: "泰国",
  VN: "越南",
  PH: "菲律宾",
  ID: "印度尼西亚",
  TR: "土耳其",
  CH: "瑞士",
  SE: "瑞典",
  FI: "芬兰",
  NO: "挪威",
  LU: "卢森堡",
  IE: "爱尔兰",
  PL: "波兰",
  IT: "意大利",
  ES: "西班牙",
  BR: "巴西",
  AE: "阿联酋",
  ZA: "南非",
}

let regionDisplayNamesCache: Record<string, Intl.DisplayNames | null> = {}

/** Normalize ISO country code for region grouping (`UK` -> `GB`). */
export function normalizeRegionCode(code?: string | null): string {
  const norm = (code ?? "").trim().toUpperCase()
  return norm === "UK" ? "GB" : norm
}

/** Convert an ISO 3166-1 alpha-2 country code (e.g. "HK", "JP") to a localized display name. */
export function countryDisplayName(code?: string | null, lang = "zh-CN"): string {
  const norm = normalizeRegionCode(code)
  if (!norm) {
    if (lang.startsWith("en")) return "Other"
    if (lang.startsWith("ja")) return "その他"
    return "未知地区"
  }
  if (lang.startsWith("zh") && REGION_NAMES_ZH[norm]) return REGION_NAMES_ZH[norm]
  if (/^[A-Z]{2}$/.test(norm)) {
    if (!(lang in regionDisplayNamesCache)) {
      try {
        regionDisplayNamesCache[lang] =
          typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function"
            ? new Intl.DisplayNames([lang], { type: "region" })
            : null
      } catch {
        regionDisplayNamesCache[lang] = null
      }
    }
    try {
      const resolved = regionDisplayNamesCache[lang]?.of(norm)
      if (resolved && resolved !== norm) return resolved
    } catch {
      // Ignore single-code lookup errors without disabling the cached formatter.
    }
  }
  return lang.startsWith("zh") ? (REGION_NAMES_ZH[norm] ?? norm) : norm
}

export function sinceSeen(node: { last_seen: number; last_seen_ago?: number | null }): number {
  if (node.last_seen_ago !== undefined) return node.last_seen_ago ?? 0
  return node.last_seen ? Math.max(0, Date.now() / 1000 - node.last_seen) : 0
}
