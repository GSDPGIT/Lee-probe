import { bytes } from "@/lib/format"

const UNITS_LEN = 6
const unitOf = (n: number, base = 1024) => Math.min(Math.floor(Math.log(n) / Math.log(base)), UNITS_LEN - 1)

export function axisBytes(v: number): string {
  if (!v || v < 0) return "0 B"
  return bytes(v, v / 1024 ** unitOf(v) >= 100 ? 0 : 1).replace(".0 ", " ")
}

const HHMM = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
const MDHHMM = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})
const MMDD = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" })

export function clockFor(hours: number): (ms: number) => string {
  return hours <= 24 ? HHMM.format : MDHHMM.format
}

export function tickClock(ticks: number[], hours: number): (ms: number) => string {
  const midnight = (t: number) => new Date(t).getHours() === 0 && new Date(t).getMinutes() === 0
  return ticks.length > 0 && ticks.every(midnight) ? MMDD.format : clockFor(hours)
}

const WINDOWS = [1, 6, 24, 168, 720, 2160]

export function windows(days: number): { hours: number; label: string }[] {
  const whole = Math.max(1, Math.floor(days)) * 24
  return [...WINDOWS.filter((h) => h * 1.25 <= whole), whole].map((hours) => ({
    hours,
    label: hours < 24 ? `${hours} 小时` : hours === 8760 ? "1 年" : `${hours / 24} 天`,
  }))
}

const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080, 20160].map((m) => m * 60_000)
const TICK_MONTHS = [1, 2, 3, 6, 12]

export function timeTicks(from: number, to: number, count = 7): number[] {
  if (to <= from) return []
  const step = TICK_STEPS.find((s) => (to - from) / s <= count)
  if (step === undefined) return monthTicks(from, to, count)
  const zone = new Date(from).getTimezoneOffset() * 60_000
  const ticks: number[] = []
  for (let t = Math.ceil((from - zone) / step) * step + zone; t <= to; t += step) {
    const tick = step < 86_400_000 ? t : new Date(t + 43_200_000).setHours(0, 0, 0, 0)
    if (tick >= from && tick <= to) ticks.push(tick)
  }
  return ticks
}

function monthTicks(from: number, to: number, count: number): number[] {
  const start = new Date(from)
  const every = TICK_MONTHS.find((k) => (to - from) / (k * 30 * 86_400_000) <= count) ?? 12
  let month = start.getFullYear() * 12 + start.getMonth()
  if (new Date(start.getFullYear(), start.getMonth(), 1).getTime() < from) month++
  const ticks: number[] = []
  for (month = Math.ceil(month / every) * every; ; month += every) {
    const t = new Date(Math.floor(month / 12), month % 12, 1).getTime()
    if (t > to) return ticks
    ticks.push(t)
  }
}

const LADDER = [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10]

export function axisTop(max: number, floor: number, cap: number): number {
  const target = Math.min(cap, Math.max(max, floor)) / 4
  const scale = 10 ** Math.floor(Math.log10(target))
  return Math.min(cap, LADDER.find((m) => m * scale >= target)! * scale * 4)
}

export function quarters(top: number): number[] {
  return [0, 0.25, 0.5, 0.75, 1].map((f) => top * f)
}

export function withGaps<T extends { ts: number }>(rows: T[]): (T | { ts: number; gap: true })[] {
  if (rows.length <= 1) return rows
  const gaps = rows
    .slice(1)
    .map((r, i) => r.ts - rows[i].ts)
    .sort((a, b) => a - b)
  const usual = gaps[(gaps.length - 1) >> 1]
  return rows.flatMap((r, i) =>
    i > 0 && r.ts - rows[i - 1].ts > 2 * usual ? [{ ts: (r.ts + rows[i - 1].ts) / 2, gap: true as const }, r] : [r],
  )
}

const rung = (i: number) => 1024 ** Math.floor(i / 3) * 10 ** (i % 3)
const FLOOR = 3
export const RATE_FLOOR = rung(FLOOR)

export function rateAxis(low: number, high: number): { domain: [number, number]; ticks: number[] } {
  let bottom = FLOOR
  while (rung(bottom + 1) <= Math.min(low, high)) bottom++
  let top = bottom + 1
  while (rung(top) < high) top++
  const step = Math.ceil((top - bottom) / 5)
  const ticks: number[] = []
  for (let i = top; i >= bottom; i -= step) ticks.unshift(rung(i))
  return { domain: [rung(bottom), rung(top)], ticks }
}

export function despike(values: (number | null)[], window = 7, sigmas = 3): (number | null)[] {
  const half = window >> 1
  return values.map((v, i) => {
    if (v === null) return null
    const near = values.slice(Math.max(0, i - half), i + half + 1).filter((n): n is number => n !== null)
    if (near.length === 0) return v
    const mid = median(near)
    const mad = Math.max(median(near.map((n) => Math.abs(n - mid))), 1)
    return Math.abs(v - mid) > sigmas * 1.4826 * mad ? mid : v
  })
}

export function despikeWindow(points: { ts: number }[]): number {
  let step = Infinity
  for (let i = 1; i < points.length; i++) step = Math.min(step, points[i].ts - points[i - 1].ts)
  if (!Number.isFinite(step) || step <= 0) return 7
  return Math.min(15, Math.max(3, Math.round(420 / step) | 1))
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const half = sorted.length >> 1
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
}

/** Nearest-rank percentile (`p` in `0..1`, e.g. `0.99` for P99). */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const clampedP = Math.min(1, Math.max(0, p))
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(clampedP * sorted.length) - 1))
  return sorted[idx]
}

/** Infers median sampling interval in seconds from ascending timestamps (supports sec or ms). */
export function inferIntervalSec(points: { ts: number }[]): number | null {
  if (points.length < 2) return null
  const diffs: number[] = []
  const isMs = points[0].ts > 1e11
  for (let i = 1; i < points.length; i++) {
    const raw = points[i].ts - points[i - 1].ts
    if (raw > 0) diffs.push(isMs ? raw / 1000 : raw)
  }
  if (diffs.length === 0) return null
  const med = median(diffs)
  return med >= 1 ? Math.round(med) : Math.max(1, Math.round(med))
}

export type SeriesStats = {
  latest: number | null
  avg: number | null
  p99: number | null
  min: number | null
  max: number | null
  jitter: number | null
  loss: number
  count: number
  interval: number | null
}

/** Computes comprehensive latency statistics over a visible (possibly zoomed) point slice. */
export function computeSeriesStats(
  points: { ts: number; raw: number | null; loss?: number }[],
  fallbackLoss?: number,
  metaInterval?: number,
): SeriesStats {
  const valid: number[] = []
  let latest: number | null = null
  let min = Infinity
  let max = -Infinity
  let sum = 0
  let jitterSum = 0
  let jitterCount = 0
  let prevValid: number | null = null
  let failedCount = 0
  let explicitLossSum = 0
  let explicitLossPoints = 0

  for (const p of points) {
    if (p.raw !== null && Number.isFinite(p.raw) && p.raw >= 0) {
      valid.push(p.raw)
      latest = p.raw
      sum += p.raw
      if (p.raw < min) min = p.raw
      if (p.raw > max) max = p.raw
      if (prevValid !== null) {
        jitterSum += Math.abs(p.raw - prevValid)
        jitterCount++
      }
      prevValid = p.raw
    } else {
      failedCount++
    }
    if (typeof p.loss === "number" && Number.isFinite(p.loss)) {
      explicitLossSum += p.loss
      explicitLossPoints++
    }
  }

  let loss = 0
  if (points.length > 0) {
    const nullLoss = (failedCount / points.length) * 100
    const avgBucketLoss = explicitLossPoints > 0 ? explicitLossSum / explicitLossPoints : 0
    loss = Math.max(nullLoss, avgBucketLoss)
  } else if (fallbackLoss !== undefined) {
    loss = fallbackLoss
  }

  const interval = metaInterval && metaInterval > 0 ? metaInterval : inferIntervalSec(points)

  return {
    latest,
    avg: valid.length > 0 ? sum / valid.length : null,
    p99: percentile(valid, 0.99),
    min: valid.length > 0 ? min : null,
    max: valid.length > 0 ? max : null,
    jitter: jitterCount > 0 ? jitterSum / jitterCount : null,
    loss,
    count: points.length,
    interval,
  }
}

/** Normalizes and clamps a drag-box zoom range `[a, b]` inside `[minTs, maxTs]`. */
export function clampZoomRange(
  a: number,
  b: number,
  minTs: number,
  maxTs: number,
): [number, number] | null {
  if (!Number.isFinite(a) || !Number.isFinite(b) || maxTs <= minTs) return null
  const lo = Math.max(minTs, Math.min(a, b))
  const hi = Math.min(maxTs, Math.max(a, b))
  if (hi - lo <= 0) return null
  return [lo, hi]
}
