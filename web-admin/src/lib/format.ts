const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"]

const unitOf = (n: number, base: number) => Math.min(Math.floor(Math.log(n) / Math.log(base)), UNITS.length - 1)

/**
 * 1024-based, as VPS dashboards and `df` report bytes, but labelled MB/GB the way
 * `df -h` and hosting plans write them. Three significant digits by default.
 * `base` 1000 writes a node's traffic the way a provider counting in thousands
 * does (its `traffic_base`). Kept in step with the theme's copy of this file.
 */
export function bytes(n: number, digits?: number, base = 1024): string {
  // `< 1` rather than `< 0`: a fraction of a byte puts `unitOf` at -1 and prints
  // "512 undefined".
  if (!n || n < 1) return "0 B"
  const i = unitOf(n, base)
  const v = n / base ** i
  return `${v.toFixed(i === 0 ? 0 : (digits ?? (v >= 100 ? 0 : v >= 10 ? 1 : 2)))} ${UNITS[i]}`
}

export function rate(bytesPerSec: number): string {
  return !bytesPerSec || bytesPerSec < 1 ? "0 B/s" : `${bytes(bytesPerSec)}/s`
}

export function uptime(seconds: number): string {
  if (!seconds) return "—"
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return d > 0 ? `${d} 天 ${h} 小时` : h > 0 ? `${h} 小时 ${m} 分` : `${m} 分`
}

/**
 * No expiry and no traffic cap are both rendered as the absence of a ceiling.
 * U+221E rather than the emoji, which arrives as a coloured tile from whatever
 * font the browser provides; this inherits the text colour and size.
 */
export const FOREVER = "∞"

const MONEY = new Map<string, Intl.NumberFormat>()

/**
 * A price as zh-CN writes it: ¥12.00, US$12.00, HK$12.00, JP¥1,200, and the code
 * ahead of the amount where the locale has no symbol, as in SGD 12.00. The
 * locale is fixed so the figure does not vary with the browser's language, and
 * so JPY reads JP¥, apart from CNY. Fractions stop at two places, the precision
 * the price is entered in, not at the currency's minor unit: rounding to whole
 * yen would show a price of 0.4 as JP¥0. A formatter costs about 100 µs to
 * build, hence one per currency.
 */
export function money(amount: number, currency: string): string {
  try {
    let format = MONEY.get(currency)
    if (!format) {
      format = new Intl.NumberFormat("zh-CN", { style: "currency", currency, maximumFractionDigits: 2 })
      MONEY.set(currency, format)
    }
    return format.format(amount)
  } catch {
    // Intl throws on anything but three letters, which hubs before 1.3.1 stored
    // unchecked when written through the API.
    return `${currency} ${amount.toFixed(2)}`.trim()
  }
}

/** An offset in seconds as the hub writes it: UTC+08:00, UTC-03:30. */
export function utcOffset(seconds: number): string {
  const m = Math.round(Math.abs(seconds) / 60)
  return `UTC${seconds < 0 ? "-" : "+"}${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`
}

/** This browser's offset now, in seconds east of UTC, as the hub reports its own. */
export const browserOffset = () => -new Date().getTimezoneOffset() * 60

/** This browser's IANA zone, or "" where it does not say. */
export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone ?? ""

/**
 * The name in `zones`, the hub's list, for the zone the browser calls `zone`. Chrome reports ICU's
 * names (Asia/Calcutta for Asia/Kolkata), which the hub's tzdata may not hold; the browser's own
 * reading of each listed name finds the one it means. A zone the list lacks keeps its name, for the
 * hub to check.
 */
export function hubZoneName(zone: string, zones: string[]): string {
  if (!zone || zones.includes(zone)) return zone
  const read = (z: string) => {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: z }).resolvedOptions().timeZone
    } catch {
      return undefined
    }
  }
  const meant = read(zone)
  return (meant && zones.find((z) => read(z) === meant)) || zone
}

/** The IANA zones the browser knows; an older browser without the list offers none. */
export function zoneNames(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone")
  } catch {
    return []
  }
}

// One formatter per zone, kept, and null for a name the browser does not know:
// building one is most of the cost, about 0.1 ms each, so building them afresh
// would take 26-44 ms per opening for 418 zones against 3 ms reusing them
// (node, 2026-11-29). Each call still reads the offset at that moment.
const OFFSET_FORMATS = new Map<string, Intl.DateTimeFormat | null>()

/** A zone's offset now, as `utcOffset` writes it; undefined for a name the browser does not know. */
export function zoneOffset(zone: string): string | undefined {
  let format = OFFSET_FORMATS.get(zone)
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    } catch {
      format = null
    }
    OFFSET_FORMATS.set(zone, format)
  }
  if (!format) return undefined
  const name = format
    .formatToParts(new Date())
    .find((p) => p.type === "timeZoneName")?.value
  // "GMT+08:00", or a bare "GMT" at zero.
  return name?.replace(/^GMT$/, "GMT+00:00").replace("GMT", "UTC")
}

/** Seconds from midnight as HH:MM:SS, and back; an empty or malformed box is midnight. */
export const clockTime = (seconds: number) =>
  [seconds / 3600, (seconds % 3600) / 60, seconds % 60].map((n) => String(Math.floor(n)).padStart(2, "0")).join(":")
export function clockSeconds(text: string): number {
  const [h = 0, m = 0, s = 0] = text.split(":").map(Number)
  return [h, m, s].every(Number.isInteger) ? h * 3600 + m * 60 + s : 0
}

// The hub stores these lengths under a name and any other as `<n>m`.
const NAMED_CYCLES: Record<string, number> = { monthly: 1, quarterly: 3, semiannual: 6, yearly: 12, biennial: 24, triennial: 36 }

/** A billing cycle in months: 0 for one-off, NaN when unrecognized. */
export function cycleMonths(cycle: string): number {
  if (cycle === "once") return 0
  const named = NAMED_CYCLES[cycle]
  if (typeof named === "number") return named
  const m = Number(/^(\d+)m$/.exec(cycle)?.[1])
  return m > 0 ? m : NaN
}

const CYCLE_LABELS: Record<string, string> = {
  monthly: "月付",
  quarterly: "季付",
  semiannual: "半年",
  yearly: "年付",
  biennial: "两年",
  triennial: "三年",
  once: "买断",
}

export function cycleLabel(cycle: string): string {
  if (CYCLE_LABELS[cycle]) return CYCLE_LABELS[cycle]
  const m = cycleMonths(cycle)
  if (!Number.isFinite(m) || m <= 0) return ""
  return m % 12 === 0 ? `${m / 12}年` : `${m}月`
}

// Reference rates to CNY used only when summarizing mixed-currency fleets into one
// headline monthly estimate; single-currency fleets stay in their exact native currency.
const TO_CNY: Record<string, number> = {
  CNY: 1,
  USD: 7.24,
  EUR: 7.86,
  GBP: 9.18,
  HKD: 0.93,
  JPY: 0.048,
  TWD: 0.225,
  SGD: 5.4,
  CAD: 5.2,
  AUD: 4.7,
  KRW: 0.0052,
  CHF: 8.1,
  RUB: 0.075,
  MYR: 1.62,
}

export type MonthlySpendSummary = {
  totalText: string
  breakdownText: string
  recurringCount: number
  onceCount: number
  rateHint?: string
}

const normalizeCurrencyCode = (raw: string | undefined, fallback: string) => {
  const code = (raw || fallback).trim().toUpperCase()
  return code === "RMB" ? "CNY" : code
}

export function estimateMonthlySpend(
  nodes: { price: number; currency: string; billing_cycle: string }[],
  targetCurrency = "CNY",
  usdRates?: Record<string, number> | null,
  rateSource?: "live" | "cache" | "fallback",
): MonthlySpendSummary {
  const byCurrency = new Map<string, number>()
  let recurringCount = 0
  let onceCount = 0
  for (const n of nodes) {
    if (!(n.price > 0)) continue
    const months = cycleMonths(n.billing_cycle)
    if (months === 0) {
      onceCount++
      continue
    }
    if (!Number.isFinite(months) || months < 0) continue
    const code = normalizeCurrencyCode(n.currency, "USD")
    byCurrency.set(code, (byCurrency.get(code) ?? 0) + n.price / months)
    recurringCount++
  }
  if (byCurrency.size === 0) {
    return {
      totalText: "免费",
      breakdownText: onceCount > 0 ? `含 ${onceCount} 台一次性买断（不计月费）` : "未设置周期账单",
      recurringCount: 0,
      onceCount,
    }
  }
  if (byCurrency.size === 1) {
    const [[code, amount]] = [...byCurrency.entries()]
    return {
      totalText: `${money(amount, code)}/月`,
      breakdownText: `${recurringCount} 台周期计费${onceCount > 0 ? ` · ${onceCount}台买断不计月费` : ""}`,
      recurringCount,
      onceCount,
    }
  }
  const target = normalizeCurrencyCode(targetCurrency, "CNY")
  const targetCnyRate = TO_CNY[target]
  const liveRateOf = (code: string): number | undefined => {
    if (!usdRates) return undefined
    const normalized = code === "RMB" ? "CNY" : code
    const rate = usdRates[normalized] ?? (normalized === "USD" ? 1 : undefined)
    return typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : undefined
  }
  const targetUsdRate = liveRateOf(target)
  const isLiveSource =
    rateSource === undefined ? Boolean(usdRates) : rateSource === "live" || rateSource === "cache"
  let totalInTarget = 0
  let convertedCount = 0
  let usedUsdRates = false
  let usedFallback = false
  const unconverted: string[] = []
  const parts: string[] = []
  for (const [code, amount] of byCurrency) {
    const formatted = money(amount, code)
    parts.push(formatted)
    if (code === target) {
      totalInTarget += amount
      convertedCount++
    } else {
      const codeUsdRate = targetUsdRate !== undefined ? liveRateOf(code) : undefined
      if (targetUsdRate !== undefined && codeUsdRate !== undefined) {
        totalInTarget += amount * (targetUsdRate / codeUsdRate)
        convertedCount++
        usedUsdRates = true
      } else if (targetCnyRate !== undefined && TO_CNY[code] !== undefined) {
        totalInTarget += (amount * TO_CNY[code]) / targetCnyRate
        convertedCount++
        usedFallback = true
      } else {
        unconverted.push(formatted)
      }
    }
  }
  const breakdownSegments = [parts.join(" + ")]
  if (unconverted.length > 0) breakdownSegments.push("另含未换算币种")
  if (onceCount > 0) breakdownSegments.push(`${onceCount}台买断不计月费`)
  const breakdownText = breakdownSegments.join(" · ")
  let rateHint: string
  if (usedUsdRates && targetUsdRate !== undefined) {
    if (isLiveSource) {
      const baseHint = target === "USD" ? "实时汇率" : `实时汇率 1 USD ≈ ${money(targetUsdRate, target)}`
      rateHint = usedFallback ? `${baseHint}（部分币种使用参考汇率）` : baseHint
    } else {
      rateHint = target === "USD" ? "参考汇率" : `参考汇率 1 USD ≈ ${money(targetUsdRate, target)}`
    }
  } else {
    rateHint =
      target === "USD" || targetCnyRate === undefined
        ? "参考汇率"
        : `参考汇率 1 USD ≈ ${money(TO_CNY.USD / targetCnyRate, target)}`
  }
  return {
    totalText: convertedCount > 0 ? `≈ ${money(totalInTarget, target)}/月` : `${parts.join(" + ")}/月`,
    breakdownText,
    recurringCount,
    onceCount,
    rateHint,
  }
}

/** `date` (YYYY-MM-DD) plus whole months, a shorter month clamping to its last day as the hub's roll-over does. */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number)
  const at = new Date(0)
  // Day 0 of the following month is the last day of the target one.
  // setUTCFullYear, since Date.UTC would read a year below 100 as 19xx.
  at.setUTCFullYear(y, m + months, 0)
  at.setUTCDate(Math.min(d, at.getUTCDate()))
  return at.toISOString().slice(0, 10)
}
