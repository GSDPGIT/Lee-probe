import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks"
import type { ComponentChildren } from "preact"
import type { MetricPoint, PingPoint, ProbeMeta, PushMonitorSample } from "@/lib/api"
import { IconRefresh } from "@/components/Glyphs"
import { cn } from "@/lib/cn"
import { bytes, rate } from "@/lib/format"
import {
  axisBytes,
  axisTop,
  clampZoomRange,
  computeSeriesStats,
  despike,
  despikeWindow,
  quarters,
  RATE_FLOOR,
  rateAxis,
  tickClock,
  timeTicks,
  withGaps,
} from "@/lib/chartMath"

const PAD = { l: 62, r: 14, t: 12, b: 24 }
const MIN_DRAG_PX = 12

/** High-distinction 12-color OKLCH palette so 10+ multi-province carrier probes never collide. */
export const PROBE_PALETTE = [
  "oklch(0.60 0.20 255)", // Royal Blue
  "oklch(0.70 0.18 52)",  // Warm Amber
  "oklch(0.65 0.17 156)", // Emerald
  "oklch(0.62 0.21 300)", // Vivid Violet
  "oklch(0.65 0.20 352)", // Coral Rose
  "oklch(0.68 0.15 202)", // Sky Cyan
  "oklch(0.74 0.17 86)",  // Honey Gold
  "oklch(0.58 0.19 278)", // Indigo
  "oklch(0.64 0.16 132)", // Leaf Lime
  "oklch(0.66 0.18 28)",  // Terracotta
  "oklch(0.64 0.15 180)", // Teal Mint
  "oklch(0.66 0.20 326)", // Magenta Orchid
]

const CARRIER_PALETTES = {
  ct: ["oklch(0.60 0.20 255)", "oklch(0.66 0.16 218)", "oklch(0.56 0.19 276)", "oklch(0.68 0.14 198)"],
  cu: ["oklch(0.70 0.18 52)", "oklch(0.65 0.19 28)", "oklch(0.75 0.16 84)", "oklch(0.64 0.20 352)"],
  cm: [
    "oklch(0.64 0.17 156)",
    "oklch(0.66 0.15 184)",
    "oklch(0.62 0.20 302)",
    "oklch(0.65 0.19 348)",
    "oklch(0.66 0.16 126)",
    "oklch(0.68 0.16 205)",
    "oklch(0.64 0.19 326)",
  ],
} as const

export function probeColor(name: string, index: number, carrierOrdinal = index): string {
  if (/电信|telecom|\bct\b|cn2/i.test(name)) {
    return CARRIER_PALETTES.ct[carrierOrdinal % CARRIER_PALETTES.ct.length]
  }
  if (/联通|unicom|\bcu\b|9929/i.test(name)) {
    return CARRIER_PALETTES.cu[carrierOrdinal % CARRIER_PALETTES.cu.length]
  }
  if (/移动|mobile|\bcm\b|cmi/i.test(name)) {
    return CARRIER_PALETTES.cm[carrierOrdinal % CARRIER_PALETTES.cm.length]
  }
  return PROBE_PALETTE[index % PROBE_PALETTE.length]
}

function useElementWidth(initial = 520) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(initial)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => {
      const w = el.clientWidth
      if (w > 40) setWidth(w)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  return [ref, width] as const
}

function nearestTimestamp<T extends { ts: number }>(rows: T[], targetTs: number): T | null {
  if (rows.length === 0) return null
  let lo = 0
  let hi = rows.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (rows[mid].ts < targetTs) lo = mid + 1
    else hi = mid
  }
  const candA = rows[lo]
  const candB = lo > 0 ? rows[lo - 1] : candA
  const best = Math.abs(candA.ts - targetTs) <= Math.abs(candB.ts - targetTs) ? candA : candB
  const span = Math.max(rows[rows.length - 1].ts - rows[0].ts, 60_000)
  return Math.abs(best.ts - targetTs) <= span * 0.08 ? best : null
}

/**
 * Fritsch-Carlson Monotone Cubic Hermite Spline -> SVG path.
 * Produces fluid, organic curves while mathematically preventing overshoot beyond local extrema.
 */
function monotoneSegmentPath(seg: { x: number; y: number }[], smoothCurve: boolean): string {
  const n = seg.length
  if (n === 0) return ""
  if (n === 1) return `M${seg[0].x.toFixed(1)},${seg[0].y.toFixed(1)}`
  if (!smoothCurve || n === 2) {
    return seg.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join("")
  }

  const dx = new Float64Array(n - 1)
  const dy = new Float64Array(n - 1)
  const slope = new Float64Array(n - 1)
  for (let i = 0; i < n - 1; i++) {
    dx[i] = seg[i + 1].x - seg[i].x
    dy[i] = seg[i + 1].y - seg[i].y
    slope[i] = dx[i] > 1e-6 ? dy[i] / dx[i] : 0
  }

  const m = new Float64Array(n)
  m[0] = slope[0]
  m[n - 1] = slope[n - 2]
  for (let i = 1; i < n - 1; i++) {
    const s0 = slope[i - 1]
    const s1 = slope[i]
    if (s0 * s1 <= 0) {
      m[i] = 0
    } else {
      const w0 = 2 * dx[i] + dx[i - 1]
      const w1 = dx[i] + 2 * dx[i - 1]
      m[i] = (w0 + w1) / (w0 / s0 + w1 / s1)
    }
  }

  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(slope[i]) < 1e-9) {
      m[i] = 0
      m[i + 1] = 0
    } else {
      const a = m[i] / slope[i]
      const b = m[i + 1] / slope[i]
      const mag = a * a + b * b
      if (mag > 9) {
        const tau = 3 / Math.sqrt(mag)
        m[i] = tau * a * slope[i]
        m[i + 1] = tau * b * slope[i]
      }
    }
  }

  let d = `M${seg[0].x.toFixed(1)},${seg[0].y.toFixed(1)}`
  for (let i = 0; i < n - 1; i++) {
    const step = dx[i] / 3
    const cx1 = seg[i].x + step
    const cy1 = seg[i].y + m[i] * step
    const cx2 = seg[i + 1].x - step
    const cy2 = seg[i + 1].y - m[i + 1] * step
    d += `C${cx1.toFixed(1)},${cy1.toFixed(1)} ${cx2.toFixed(1)},${cy2.toFixed(1)} ${seg[i + 1].x.toFixed(1)},${seg[i + 1].y.toFixed(1)}`
  }
  return d
}

/** Build SVG smooth curve & closed area paths while optionally bridging across gaps/nulls. */
function buildSeriesGeometry<T extends { ts: number; gap?: boolean }>(
  rows: T[],
  xOf: (ts: number) => number,
  yOf: (row: T) => number | null,
  baselineY: number,
  smoothCurve = true,
  connectGaps = false,
) {
  let line = ""
  let area = ""
  const dots: { x: number; y: number }[] = []
  let seg: { x: number; y: number }[] = []

  const flush = () => {
    if (seg.length === 0) return
    if (seg.length === 1) {
      dots.push(seg[0])
    } else {
      const pts = monotoneSegmentPath(seg, smoothCurve)
      line += pts
      const first = seg[0]
      const last = seg[seg.length - 1]
      area += `${pts}L${last.x.toFixed(1)},${baselineY.toFixed(1)}L${first.x.toFixed(1)},${baselineY.toFixed(1)}Z`
    }
    seg = []
  }

  for (const r of rows) {
    if (r.gap) {
      if (!connectGaps) flush()
      continue
    }
    const y = yOf(r)
    if (y === null || !Number.isFinite(y)) {
      if (!connectGaps) flush()
      continue
    }
    seg.push({ x: xOf(r.ts), y })
  }
  flush()

  return { line, area, dots }
}

function buildBandPath<T extends { ts: number; gap?: boolean }>(
  rows: T[],
  xOf: (ts: number) => number,
  bandOf: (row: T) => [number, number] | null,
  connectGaps = false,
): string {
  let path = ""
  let seg: { x: number; y0: number; y1: number }[] = []

  const flush = () => {
    if (seg.length >= 2) {
      const top = seg.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y1.toFixed(1)}`).join("")
      const bot = [...seg]
        .reverse()
        .map((p) => `L${p.x.toFixed(1)},${p.y0.toFixed(1)}`)
        .join("")
      path += `${top}${bot}Z`
    }
    seg = []
  }

  for (const r of rows) {
    if (r.gap) {
      if (!connectGaps) flush()
      continue
    }
    const b = bandOf(r)
    if (!b || !Number.isFinite(b[0]) || !Number.isFinite(b[1])) {
      if (!connectGaps) flush()
      continue
    }
    seg.push({ x: xOf(r.ts), y0: b[0], y1: b[1] })
  }
  flush()
  return path
}

const FULL_TIME = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})

const FULL_TIME_SEC = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
})

type DragBox = {
  chartKey: string
  startX: number
  currentX: number
}

function pointerToSvgX(e: PointerEvent, svgWidth: number): number {
  const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect()
  const scaleX = svgWidth / Math.max(rect.width, 1)
  return (e.clientX - rect.left) * scaleX
}

function clampPlotX(x: number, svgWidth: number): number {
  return Math.min(svgWidth - PAD.r, Math.max(PAD.l, x))
}

function fmtMs(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—"
  return v >= 100 ? `${Math.round(v)} ms` : `${v.toFixed(1)} ms`
}

function fmtCoverage(minTs: number, maxTs: number): string {
  if (!minTs || !maxTs || maxTs <= minTs) return ""
  return `${FULL_TIME.format(minTs)} - ${FULL_TIME.format(maxTs)}`
}

type PreparedMetric = MetricPoint & {
  ts: number
  rxLift: number
  txLift: number
  rxMaxLift: number
  txMaxLift: number
  drLift: number
  dwLift: number
}

function prepareMetrics(points: MetricPoint[]): PreparedMetric[] {
  const lift = (v: number) => Math.max(v || 0, RATE_FLOOR)
  return points.map((p) => ({
    ...p,
    ts: p.ts * 1000,
    rxLift: lift(p.net_rx),
    txLift: lift(p.net_tx),
    rxMaxLift: lift(p.net_rx_max ?? p.net_rx),
    txMaxLift: lift(p.net_tx_max ?? p.net_tx),
    drLift: lift(p.disk_read ?? 0),
    dwLift: lift(p.disk_write ?? 0),
  }))
}

/**
 * 4 synchronized resource time-series charts with global `syncTs` crosshair linkage,
 * drag-box zoom + double-click reset, and `connectGaps` toggle:
 * 1. CPU (+ peak band & steal overlay)
 * 2. Memory (+ swap overlay, capacity-anchored)
 * 3. Real-time Throughput (scientific logarithmic scale + mean/peak band)
 * 4. Disk Read/Write I/O or Storage Capacity
 */
export function ResourceCharts({
  points,
  hours,
  memTotal,
  diskTotal,
  compact = false,
  syncTs: extSyncTs,
  onSyncTsChange,
  zoomRange: extZoomRange,
  onZoomRangeChange,
  connectGaps: extConnectGaps,
  onConnectGapsChange,
  showControls = !compact,
}: {
  points: MetricPoint[]
  hours: number
  memTotal: number
  diskTotal: number
  compact?: boolean
  syncTs?: number | null
  onSyncTsChange?: (ts: number | null) => void
  zoomRange?: [number, number] | null
  onZoomRangeChange?: (range: [number, number] | null) => void
  connectGaps?: boolean
  onConnectGapsChange?: (v: boolean) => void
  showControls?: boolean
}) {
  const uid = useId()
  const [measureRef, panelW] = useElementWidth(compact ? 380 : 520)
  const [localSyncTs, setLocalSyncTs] = useState<number | null>(null)
  const [activeChart, setActiveChart] = useState<string | null>(null)
  const [localZoom, setLocalZoom] = useState<[number, number] | null>(null)
  const [localConnectGaps, setLocalConnectGaps] = useState(false)
  const [dragBox, setDragBox] = useState<DragBox | null>(null)

  const syncTs = extSyncTs !== undefined ? extSyncTs : localSyncTs
  const setSyncTs = onSyncTsChange ?? setLocalSyncTs
  const zoomRange = extZoomRange !== undefined ? extZoomRange : localZoom
  const setZoomRange = onZoomRangeChange ?? setLocalZoom
  const connectGaps = extConnectGaps !== undefined ? extConnectGaps : localConnectGaps
  const setConnectGaps = onConnectGapsChange ?? setLocalConnectGaps

  useEffect(() => {
    setZoomRange(null)
  }, [hours, points])

  const hasDiskIo = useMemo(
    () => points.some((p) => (p.disk_read ?? 0) > 0 || (p.disk_write ?? 0) > 0),
    [points],
  )
  const [diskMode, setDiskMode] = useState<"io" | "usage">("io")
  const effectiveDiskMode = hasDiskIo ? diskMode : "usage"

  const allRows = useMemo(() => prepareMetrics(points), [points])

  const rows = useMemo(() => {
    if (!zoomRange) return allRows
    const sliced = allRows.filter((r) => r.ts >= zoomRange[0] && r.ts <= zoomRange[1])
    return sliced.length >= 2 ? sliced : allRows
  }, [allRows, zoomRange])

  const gapped = useMemo(() => (connectGaps ? rows : withGaps(rows)), [rows, connectGaps])

  const activeRow = useMemo(
    () => (syncTs !== null ? nearestTimestamp(rows, syncTs) : null),
    [rows, syncTs],
  )

  const minTs = rows[0]?.ts ?? 0
  const maxTs = rows[rows.length - 1]?.ts ?? 1
  const spanTs = Math.max(maxTs - minTs, 1)

  const plotW = Math.max(100, panelW - PAD.l - PAD.r)
  const height = compact ? 128 : 172
  const plotH = height - PAD.t - PAD.b
  const baseY = PAD.t + plotH

  const xOf = (ts: number) => PAD.l + ((ts - minTs) / spanTs) * plotW
  const tsOfX = (x: number) => minTs + (Math.min(1, Math.max(0, (x - PAD.l) / plotW)) * spanTs)
  const effectiveHours = zoomRange ? Math.max(0.25, (maxTs - minTs) / 3_600_000) : hours
  const xTicks = useMemo(() => timeTicks(minTs, maxTs, panelW < 420 ? 4 : 6), [minTs, maxTs, panelW])
  const fmtX = useMemo(() => tickClock(xTicks, effectiveHours), [xTicks, effectiveHours])

  const axes = useMemo(() => {
    const maxCpu = rows.reduce((hi, m) => Math.max(hi, m.cpu_max ?? m.cpu, m.cpu_steal ?? 0), 0)
    const cpuTop = axisTop(maxCpu, 4, 100)
    const netAxis = rateAxis(
      rows.reduce((lo, m) => Math.min(lo, m.rxLift, m.txLift), Infinity),
      rows.reduce((hi, m) => Math.max(hi, m.rxMaxLift, m.txMaxLift), RATE_FLOOR),
    )
    const ioAxis = rateAxis(
      rows.reduce((lo, m) => Math.min(lo, m.drLift, m.dwLift), Infinity),
      rows.reduce((hi, m) => Math.max(hi, m.drLift, m.dwLift), RATE_FLOOR),
    )
    const memCap = Math.max(memTotal, rows.reduce((hi, m) => Math.max(hi, m.mem_used), 1))
    const diskCap = Math.max(diskTotal, rows.reduce((hi, m) => Math.max(hi, m.disk_used), 1))
    return {
      cpu: { top: cpuTop, ticks: quarters(cpuTop) },
      mem: { top: memCap, ticks: quarters(memCap) },
      net: netAxis,
      io: ioAxis,
      disk: { top: diskCap, ticks: quarters(diskCap) },
    }
  }, [rows, memTotal, diskTotal])

  const peakNet = useMemo(() => {
    if (!rows.some((r) => r.net_rx_max !== undefined)) return null
    return {
      rx: rows.reduce((hi, r) => Math.max(hi, r.net_rx_max ?? 0), 0),
      tx: rows.reduce((hi, r) => Math.max(hi, r.net_tx_max ?? 0), 0),
    }
  }, [rows])

  const handlePointerDown = (chartKey: string, e: PointerEvent) => {
    if (e.button !== 0 || rows.length < 3) return
    const x = clampPlotX(pointerToSvgX(e, panelW), panelW)
    setDragBox({ chartKey, startX: x, currentX: x })
  }

  const handlePointerMove = (chartKey: string, e: PointerEvent) => {
    const x = clampPlotX(pointerToSvgX(e, panelW), panelW)
    if (dragBox && dragBox.chartKey === chartKey) {
      setDragBox((prev) => (prev ? { ...prev, currentX: x } : null))
    }
    const near = nearestTimestamp(rows, tsOfX(x))
    setSyncTs(near ? near.ts : null)
    setActiveChart(chartKey)
  }

  const handlePointerUp = () => {
    if (!dragBox) return
    if (Math.abs(dragBox.currentX - dragBox.startX) >= MIN_DRAG_PX) {
      const next = clampZoomRange(tsOfX(dragBox.startX), tsOfX(dragBox.currentX), minTs, maxTs)
      if (next) setZoomRange(next)
    }
    setDragBox(null)
  }

  const clearPointer = () => {
    setDragBox(null)
    setSyncTs(null)
    setActiveChart(null)
  }

  const yLinear = (v: number, top: number) => baseY - Math.min(1, Math.max(0, v / top)) * plotH
  const yLog = (v: number, domain: [number, number]) => {
    const lo = Math.log10(domain[0])
    const hi = Math.log10(domain[1])
    const clamped = Math.min(domain[1], Math.max(domain[0], v))
    return baseY - ((Math.log10(clamped) - lo) / Math.max(hi - lo, 1e-6)) * plotH
  }

  const cpuGeo = useMemo(() => {
    const top = axes.cpu.top
    return {
      main: buildSeriesGeometry(gapped, xOf, (r) => ("cpu" in r ? yLinear(r.cpu, top) : null), baseY, true, connectGaps),
      steal: buildSeriesGeometry(
        gapped,
        xOf,
        (r) => ("cpu" in r && (r.cpu_steal ?? 0) > 0 ? yLinear(r.cpu_steal!, top) : null),
        baseY,
        true,
        connectGaps,
      ),
      band: buildBandPath(
        gapped,
        xOf,
        (r) => ("cpu" in r && r.cpu_max !== undefined ? [yLinear(r.cpu, top), yLinear(r.cpu_max, top)] : null),
        connectGaps,
      ),
    }
  }, [gapped, axes.cpu.top, plotW, minTs, spanTs, connectGaps])

  const memGeo = useMemo(() => {
    const top = axes.mem.top
    return {
      main: buildSeriesGeometry(gapped, xOf, (r) => ("mem_used" in r ? yLinear(r.mem_used, top) : null), baseY, true, connectGaps),
      swap: buildSeriesGeometry(
        gapped,
        xOf,
        (r) => ("mem_used" in r && (r.swap_used ?? 0) > 0 ? yLinear(r.swap_used!, top) : null),
        baseY,
        true,
        connectGaps,
      ),
    }
  }, [gapped, axes.mem.top, plotW, minTs, spanTs, connectGaps])

  const netGeo = useMemo(() => {
    const dom = axes.net.domain
    return {
      rx: buildSeriesGeometry(gapped, xOf, (r) => ("rxLift" in r ? yLog(r.rxLift, dom) : null), baseY, true, connectGaps),
      tx: buildSeriesGeometry(gapped, xOf, (r) => ("txLift" in r ? yLog(r.txLift, dom) : null), baseY, true, connectGaps),
      rxBand: buildBandPath(gapped, xOf, (r) => ("rxLift" in r ? [yLog(r.rxLift, dom), yLog(r.rxMaxLift, dom)] : null), connectGaps),
      txBand: buildBandPath(gapped, xOf, (r) => ("txLift" in r ? [yLog(r.txLift, dom), yLog(r.txMaxLift, dom)] : null), connectGaps),
    }
  }, [gapped, axes.net.domain, plotW, minTs, spanTs, connectGaps])

  const diskGeo = useMemo(() => {
    if (effectiveDiskMode === "io") {
      const dom = axes.io.domain
      return {
        mode: "io" as const,
        read: buildSeriesGeometry(gapped, xOf, (r) => ("drLift" in r ? yLog(r.drLift, dom) : null), baseY, true, connectGaps),
        write: buildSeriesGeometry(gapped, xOf, (r) => ("dwLift" in r ? yLog(r.dwLift, dom) : null), baseY, true, connectGaps),
      }
    }
    const top = axes.disk.top
    return {
      mode: "usage" as const,
      used: buildSeriesGeometry(gapped, xOf, (r) => ("disk_used" in r ? yLinear(r.disk_used, top) : null), baseY, true, connectGaps),
    }
  }, [gapped, effectiveDiskMode, axes.io.domain, axes.disk.top, plotW, minTs, spanTs, connectGaps])

  const syncX = activeRow ? xOf(activeRow.ts) : null
  const dragRectFor = (key: string) =>
    dragBox && dragBox.chartKey === key
      ? { x: Math.min(dragBox.startX, dragBox.currentX), w: Math.abs(dragBox.currentX - dragBox.startX) }
      : null

  return (
    <div className="space-y-3">
      {showControls && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11px] text-muted-foreground">
          <div className="tnum flex flex-wrap items-center gap-2">
            {rows.length > 1 && <span>覆盖 {fmtCoverage(minTs, maxTs)}</span>}
            <span>· 采样 {rows.length} 个点</span>
            <span className="hidden sm:inline">· 框选缩放 · 双击还原</span>
            {zoomRange && (
              <button
                type="button"
                onClick={() => setZoomRange(null)}
                className="rounded-md border border-brand/35 bg-brand/10 px-2 py-0.5 text-[11px] font-medium text-brand transition-colors hover:bg-brand/18"
              >
                还原缩放
              </button>
            )}
          </div>
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border bg-muted/45 px-2.5 py-1 text-xs font-medium text-foreground select-none hover:bg-muted">
            <input
              type="checkbox"
              checked={connectGaps}
              onChange={(e) => setConnectGaps((e.target as HTMLInputElement).checked)}
              className="accent-brand"
            />
            断点连线
          </label>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {/* 1. CPU */}
        <SyncPanel
          measureRef={measureRef}
          title="处理器负载 (CPU)"
          readout={
            activeRow
              ? `${FULL_TIME.format(activeRow.ts)} · ${activeRow.cpu.toFixed(1)}%${activeRow.cpu_max ? ` (峰 ${activeRow.cpu_max.toFixed(1)}%)` : ""}${activeRow.cpu_steal ? ` · Steal ${activeRow.cpu_steal.toFixed(1)}%` : ""}${activeRow.temp ? ` · ${activeRow.temp.toFixed(1)}°C` : ""}`
              : "均值曲线 · 峰值波段 · Steal 监测"
          }
          panelW={panelW}
          height={height}
          xTicks={xTicks}
          fmtX={fmtX}
          xOf={xOf}
          yTicks={axes.cpu.ticks.map((t) => ({ y: yLinear(t, axes.cpu.top), label: `${Math.round(t)}%` }))}
          syncX={syncX}
          dragRect={dragRectFor("cpu")}
          tooltip={
            activeChart === "cpu" && activeRow
              ? [
                  { color: "oklch(0.62 0.19 258)", label: "CPU 均值", val: `${activeRow.cpu.toFixed(1)}%` },
                  ...(activeRow.cpu_max !== undefined
                    ? [{ color: "oklch(0.62 0.19 258 / 0.5)", label: "区间峰值", val: `${activeRow.cpu_max.toFixed(1)}%` }]
                    : []),
                  ...(activeRow.cpu_steal
                    ? [{ color: "oklch(0.72 0.17 65)", label: "超售 Steal", val: `${activeRow.cpu_steal.toFixed(2)}%` }]
                    : []),
                  ...(activeRow.temp ? [{ color: "oklch(0.68 0.16 165)", label: "核心温度", val: `${activeRow.temp.toFixed(1)}°C` }] : []),
                ]
              : null
          }
          activeTs={activeRow?.ts}
          onPointerDown={(e) => handlePointerDown("cpu", e)}
          onPointerMove={(e) => handlePointerMove("cpu", e)}
          onPointerUp={handlePointerUp}
          onPointerLeave={clearPointer}
          onDblClick={() => setZoomRange(null)}
        >
          <defs>
            <linearGradient id={`grad-cpu-${uid}`} x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="oklch(0.62 0.19 258)" stop-opacity="0.28" />
              <stop offset="100%" stop-color="oklch(0.62 0.19 258)" stop-opacity="0" />
            </linearGradient>
          </defs>
          {cpuGeo.band && <path d={cpuGeo.band} fill="oklch(0.62 0.19 258 / 0.14)" />}
          {cpuGeo.main.area && <path d={cpuGeo.main.area} fill={`url(#grad-cpu-${uid})`} />}
          {cpuGeo.main.line && <path d={cpuGeo.main.line} fill="none" stroke="oklch(0.62 0.19 258)" stroke-width={1.65} />}
          {cpuGeo.steal.line && (
            <path d={cpuGeo.steal.line} fill="none" stroke="oklch(0.72 0.17 65)" stroke-width={1.4} stroke-dasharray="3 3" />
          )}
          {cpuGeo.main.dots.map((d, i) => (
            <circle key={i} cx={d.x} cy={d.y} r={2} fill="oklch(0.62 0.19 258)" />
          ))}
          {activeRow && syncX !== null && (
            <circle cx={syncX} cy={yLinear(activeRow.cpu, axes.cpu.top)} r={3.5} fill="oklch(0.62 0.19 258)" stroke="var(--card)" stroke-width={1.5} />
          )}
        </SyncPanel>

        {/* 2. Memory */}
        <SyncPanel
          title={`物理内存 · ${bytes(memTotal)}`}
          readout={
            activeRow
              ? `${FULL_TIME.format(activeRow.ts)} · ${bytes(activeRow.mem_used)}${activeRow.swap_used ? ` · Swap ${bytes(activeRow.swap_used)}` : ""}`
              : "容量封顶比例尺 · 含 Swap 曲线"
          }
          panelW={panelW}
          height={height}
          xTicks={xTicks}
          fmtX={fmtX}
          xOf={xOf}
          yTicks={axes.mem.ticks.map((t) => ({ y: yLinear(t, axes.mem.top), label: axisBytes(t) }))}
          syncX={syncX}
          dragRect={dragRectFor("mem")}
          tooltip={
            activeChart === "mem" && activeRow
              ? [
                  { color: "oklch(0.64 0.19 295)", label: "已用内存", val: bytes(activeRow.mem_used) },
                  ...(activeRow.swap_used ? [{ color: "oklch(0.68 0.14 210)", label: "交换分区", val: bytes(activeRow.swap_used) }] : []),
                ]
              : null
          }
          activeTs={activeRow?.ts}
          onPointerDown={(e) => handlePointerDown("mem", e)}
          onPointerMove={(e) => handlePointerMove("mem", e)}
          onPointerUp={handlePointerUp}
          onPointerLeave={clearPointer}
          onDblClick={() => setZoomRange(null)}
        >
          <defs>
            <linearGradient id={`grad-mem-${uid}`} x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="oklch(0.64 0.19 295)" stop-opacity="0.28" />
              <stop offset="100%" stop-color="oklch(0.64 0.19 295)" stop-opacity="0" />
            </linearGradient>
          </defs>
          {memGeo.main.area && <path d={memGeo.main.area} fill={`url(#grad-mem-${uid})`} />}
          {memGeo.main.line && <path d={memGeo.main.line} fill="none" stroke="oklch(0.64 0.19 295)" stroke-width={1.65} />}
          {memGeo.swap.line && (
            <path d={memGeo.swap.line} fill="none" stroke="oklch(0.68 0.14 210)" stroke-width={1.3} stroke-dasharray="3 3" />
          )}
          {memGeo.main.dots.map((d, i) => (
            <circle key={i} cx={d.x} cy={d.y} r={2} fill="oklch(0.64 0.19 295)" />
          ))}
          {activeRow && syncX !== null && (
            <circle cx={syncX} cy={yLinear(activeRow.mem_used, axes.mem.top)} r={3.5} fill="oklch(0.64 0.19 295)" stroke="var(--card)" stroke-width={1.5} />
          )}
        </SyncPanel>

        {/* 3. Network Throughput */}
        <SyncPanel
          title="实时吞吐网速 (对数坐标)"
          readout={
            activeRow
              ? `${FULL_TIME.format(activeRow.ts)} · ↓ ${rate(activeRow.net_rx)} · ↑ ${rate(activeRow.net_tx)}`
              : peakNet
                ? `窗口峰值 ↓ ${rate(peakNet.rx)} · ↑ ${rate(peakNet.tx)}`
                : "下行翠绿 · 上行电光蓝 · 峰值波段"
          }
          panelW={panelW}
          height={height}
          xTicks={xTicks}
          fmtX={fmtX}
          xOf={xOf}
          yTicks={axes.net.ticks.map((t) => ({ y: yLog(t, axes.net.domain), label: `${axisBytes(t)}/s` }))}
          syncX={syncX}
          dragRect={dragRectFor("net")}
          tooltip={
            activeChart === "net" && activeRow
              ? [
                  {
                    color: "oklch(0.68 0.17 160)",
                    label: "下行吞吐",
                    val:
                      activeRow.net_rx_max !== undefined
                        ? `${rate(activeRow.net_rx)} (峰 ${rate(activeRow.net_rx_max)})`
                        : rate(activeRow.net_rx),
                  },
                  {
                    color: "oklch(0.62 0.19 255)",
                    label: "上行吞吐",
                    val:
                      activeRow.net_tx_max !== undefined
                        ? `${rate(activeRow.net_tx)} (峰 ${rate(activeRow.net_tx_max)})`
                        : rate(activeRow.net_tx),
                  },
                ]
              : null
          }
          activeTs={activeRow?.ts}
          onPointerDown={(e) => handlePointerDown("net", e)}
          onPointerMove={(e) => handlePointerMove("net", e)}
          onPointerUp={handlePointerUp}
          onPointerLeave={clearPointer}
          onDblClick={() => setZoomRange(null)}
        >
          <defs>
            <linearGradient id={`grad-rx-${uid}`} x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="oklch(0.68 0.17 160)" stop-opacity="0.22" />
              <stop offset="100%" stop-color="oklch(0.68 0.17 160)" stop-opacity="0" />
            </linearGradient>
            <linearGradient id={`grad-tx-${uid}`} x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="oklch(0.62 0.19 255)" stop-opacity="0.20" />
              <stop offset="100%" stop-color="oklch(0.62 0.19 255)" stop-opacity="0" />
            </linearGradient>
          </defs>
          {netGeo.rxBand && <path d={netGeo.rxBand} fill="oklch(0.68 0.17 160 / 0.14)" stroke="oklch(0.68 0.17 160 / 0.45)" stroke-width={0.8} stroke-dasharray="2 2" />}
          {netGeo.txBand && <path d={netGeo.txBand} fill="oklch(0.62 0.19 255 / 0.14)" stroke="oklch(0.62 0.19 255 / 0.45)" stroke-width={0.8} stroke-dasharray="2 2" />}
          {netGeo.rx.area && <path d={netGeo.rx.area} fill={`url(#grad-rx-${uid})`} />}
          {netGeo.tx.area && <path d={netGeo.tx.area} fill={`url(#grad-tx-${uid})`} />}
          {netGeo.rx.line && <path d={netGeo.rx.line} fill="none" stroke="oklch(0.68 0.17 160)" stroke-width={1.65} />}
          {netGeo.tx.line && <path d={netGeo.tx.line} fill="none" stroke="oklch(0.62 0.19 255)" stroke-width={1.5} />}
          {activeRow && syncX !== null && (
            <>
              <circle cx={syncX} cy={yLog(activeRow.rxLift, axes.net.domain)} r={3.5} fill="oklch(0.68 0.17 160)" stroke="var(--card)" stroke-width={1.5} />
              <circle cx={syncX} cy={yLog(activeRow.txLift, axes.net.domain)} r={3.5} fill="oklch(0.62 0.19 255)" stroke="var(--card)" stroke-width={1.5} />
            </>
          )}
        </SyncPanel>

        {/* 4. Disk I/O or Storage */}
        <SyncPanel
          title={effectiveDiskMode === "io" ? "磁盘读写吞吐 (I/O)" : `存储空间占用 · ${bytes(diskTotal)}`}
          readout={
            activeRow
              ? effectiveDiskMode === "io"
                ? `${FULL_TIME.format(activeRow.ts)} · 读 ${rate(activeRow.disk_read ?? 0)} · 写 ${rate(activeRow.disk_write ?? 0)}`
                : `${FULL_TIME.format(activeRow.ts)} · 已用 ${bytes(activeRow.disk_used)}`
              : effectiveDiskMode === "io"
                ? "块设备物理读取与写入吞吐速率"
                : "总存储空间占用趋势"
          }
          headerExtra={
            hasDiskIo ? (
              <div className="inline-flex shrink-0 rounded-md bg-muted p-0.5 text-[10px]">
                <button
                  type="button"
                  onClick={() => setDiskMode("io")}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors",
                    effectiveDiskMode === "io" ? "bg-card font-medium text-foreground shadow-2xs" : "text-muted-foreground",
                  )}
                >
                  读写 I/O
                </button>
                <button
                  type="button"
                  onClick={() => setDiskMode("usage")}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors",
                    effectiveDiskMode === "usage" ? "bg-card font-medium text-foreground shadow-2xs" : "text-muted-foreground",
                  )}
                >
                  空间占用
                </button>
              </div>
            ) : null
          }
          panelW={panelW}
          height={height}
          xTicks={xTicks}
          fmtX={fmtX}
          xOf={xOf}
          yTicks={
            effectiveDiskMode === "io"
              ? axes.io.ticks.map((t) => ({ y: yLog(t, axes.io.domain), label: `${axisBytes(t)}/s` }))
              : axes.disk.ticks.map((t) => ({ y: yLinear(t, axes.disk.top), label: axisBytes(t) }))
          }
          syncX={syncX}
          dragRect={dragRectFor("disk")}
          tooltip={
            activeChart === "disk" && activeRow
              ? effectiveDiskMode === "io"
                ? [
                    { color: "oklch(0.68 0.15 205)", label: "读取速率", val: rate(activeRow.disk_read ?? 0) },
                    { color: "oklch(0.70 0.17 55)", label: "写入速率", val: rate(activeRow.disk_write ?? 0) },
                  ]
                : [{ color: "oklch(0.66 0.16 205)", label: "已用空间", val: bytes(activeRow.disk_used) }]
              : null
          }
          activeTs={activeRow?.ts}
          onPointerDown={(e) => handlePointerDown("disk", e)}
          onPointerMove={(e) => handlePointerMove("disk", e)}
          onPointerUp={handlePointerUp}
          onPointerLeave={clearPointer}
          onDblClick={() => setZoomRange(null)}
        >
          <defs>
            <linearGradient id={`grad-disk-${uid}`} x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="oklch(0.66 0.16 205)" stop-opacity="0.26" />
              <stop offset="100%" stop-color="oklch(0.66 0.16 205)" stop-opacity="0" />
            </linearGradient>
          </defs>
          {diskGeo.mode === "io" ? (
            <>
              {diskGeo.read.area && <path d={diskGeo.read.area} fill={`url(#grad-disk-${uid})`} />}
              {diskGeo.read.line && <path d={diskGeo.read.line} fill="none" stroke="oklch(0.68 0.15 205)" stroke-width={1.6} />}
              {diskGeo.write.line && <path d={diskGeo.write.line} fill="none" stroke="oklch(0.70 0.17 55)" stroke-width={1.5} />}
              {activeRow && syncX !== null && (
                <>
                  <circle cx={syncX} cy={yLog(activeRow.drLift, axes.io.domain)} r={3.5} fill="oklch(0.68 0.15 205)" stroke="var(--card)" stroke-width={1.5} />
                  <circle cx={syncX} cy={yLog(activeRow.dwLift, axes.io.domain)} r={3.5} fill="oklch(0.70 0.17 55)" stroke="var(--card)" stroke-width={1.5} />
                </>
              )}
            </>
          ) : (
            <>
              {diskGeo.used.area && <path d={diskGeo.used.area} fill={`url(#grad-disk-${uid})`} />}
              {diskGeo.used.line && <path d={diskGeo.used.line} fill="none" stroke="oklch(0.66 0.16 205)" stroke-width={1.65} />}
              {activeRow && syncX !== null && (
                <circle cx={syncX} cy={yLinear(activeRow.disk_used, axes.disk.top)} r={3.5} fill="oklch(0.66 0.16 205)" stroke="var(--card)" stroke-width={1.5} />
              )}
            </>
          )}
        </SyncPanel>
      </div>
    </div>
  )
}

/**
 * Extended System History Charts (Item 7):
 * 1. Network Connections (TCP blue + UDP purple)
 * 2. Active Processes (Procs emerald)
 * 3. Swap Usage (amber) / Temperature (coral) / CPU Peak & Steal
 * Shares `syncTs`, `zoomRange`, and `connectGaps` seamlessly with `ResourceCharts`.
 */
export function ExtendedResourceCharts({
  points,
  hours,
  swapTotal = 0,
  syncTs: extSyncTs,
  onSyncTsChange,
  zoomRange: extZoomRange,
  onZoomRangeChange,
  connectGaps = false,
}: {
  points: MetricPoint[]
  hours: number
  swapTotal?: number
  syncTs?: number | null
  onSyncTsChange?: (ts: number | null) => void
  zoomRange?: [number, number] | null
  onZoomRangeChange?: (range: [number, number] | null) => void
  connectGaps?: boolean
}) {
  const uid = useId()
  const [measureRef, panelW] = useElementWidth(380)
  const [localSyncTs, setLocalSyncTs] = useState<number | null>(null)
  const [activeChart, setActiveChart] = useState<string | null>(null)
  const [localZoom, setLocalZoom] = useState<[number, number] | null>(null)
  const [dragBox, setDragBox] = useState<DragBox | null>(null)

  const syncTs = extSyncTs !== undefined ? extSyncTs : localSyncTs
  const setSyncTs = onSyncTsChange ?? setLocalSyncTs
  const zoomRange = extZoomRange !== undefined ? extZoomRange : localZoom
  const setZoomRange = onZoomRangeChange ?? setLocalZoom

  const allRows = useMemo(
    () => points.map((p) => ({ ...p, ts: p.ts * 1000 })),
    [points],
  )

  const rows = useMemo(() => {
    if (!zoomRange) return allRows
    const sliced = allRows.filter((r) => r.ts >= zoomRange[0] && r.ts <= zoomRange[1])
    return sliced.length >= 2 ? sliced : allRows
  }, [allRows, zoomRange])

  const gapped = useMemo(() => (connectGaps ? rows : withGaps(rows)), [rows, connectGaps])

  const activeRow = useMemo(
    () => (syncTs !== null ? nearestTimestamp(rows, syncTs) : null),
    [rows, syncTs],
  )

  const hasTemp = useMemo(() => rows.some((r) => (r.temp ?? 0) > 0), [rows])
  const hasSwap = useMemo(() => swapTotal > 0 || rows.some((r) => (r.swap_used ?? 0) > 0), [rows, swapTotal])
  const [panel3Mode, setPanel3Mode] = useState<"swap" | "temp">("swap")
  const effectivePanel3 = hasSwap && hasTemp ? panel3Mode : hasTemp ? "temp" : hasSwap ? "swap" : "steal"

  const minTs = rows[0]?.ts ?? 0
  const maxTs = rows[rows.length - 1]?.ts ?? 1
  const spanTs = Math.max(maxTs - minTs, 1)

  const plotW = Math.max(90, panelW - PAD.l - PAD.r)
  const height = 154
  const plotH = height - PAD.t - PAD.b
  const baseY = PAD.t + plotH

  const xOf = (ts: number) => PAD.l + ((ts - minTs) / spanTs) * plotW
  const tsOfX = (x: number) => minTs + (Math.min(1, Math.max(0, (x - PAD.l) / plotW)) * spanTs)
  const effectiveHours = zoomRange ? Math.max(0.25, (maxTs - minTs) / 3_600_000) : hours
  const xTicks = useMemo(() => timeTicks(minTs, maxTs, panelW < 360 ? 3 : 5), [minTs, maxTs, panelW])
  const fmtX = useMemo(() => tickClock(xTicks, effectiveHours), [xTicks, effectiveHours])

  const yLinear = (v: number, top: number) => baseY - Math.min(1, Math.max(0, v / Math.max(top, 1))) * plotH

  const axes = useMemo(() => {
    const maxConn = rows.reduce((hi, r) => Math.max(hi, r.tcp ?? 0, r.udp ?? 0), 0)
    const connTop = axisTop(maxConn, 8, Math.max(maxConn * 1.25, 16))
    const maxProcs = rows.reduce((hi, r) => Math.max(hi, r.procs ?? 0), 0)
    const procsTop = axisTop(maxProcs, 20, Math.max(maxProcs * 1.25, 40))
    const maxSwap = rows.reduce((hi, r) => Math.max(hi, r.swap_used ?? 0), 0)
    const swapCap = Math.max(swapTotal, maxSwap, 1024 ** 2)
    const maxTemp = rows.reduce((hi, r) => Math.max(hi, r.temp ?? 0), 0)
    const tempTop = axisTop(maxTemp, 40, Math.max(100, Math.ceil(maxTemp / 10) * 10))
    const maxSteal = rows.reduce((hi, r) => Math.max(hi, r.cpu_max ?? r.cpu, r.cpu_steal ?? 0), 0)
    const stealTop = axisTop(maxSteal, 8, 100)
    return {
      conn: { top: connTop, ticks: quarters(connTop) },
      procs: { top: procsTop, ticks: quarters(procsTop) },
      swap: { top: swapCap, ticks: quarters(swapCap) },
      temp: { top: tempTop, ticks: quarters(tempTop) },
      steal: { top: stealTop, ticks: quarters(stealTop) },
    }
  }, [rows, swapTotal])

  const connGeo = useMemo(() => {
    const top = axes.conn.top
    return {
      tcp: buildSeriesGeometry(gapped, xOf, (r) => ("tcp" in r && r.tcp !== undefined ? yLinear(r.tcp, top) : null), baseY, true, connectGaps),
      udp: buildSeriesGeometry(gapped, xOf, (r) => ("udp" in r && r.udp !== undefined ? yLinear(r.udp, top) : null), baseY, true, connectGaps),
    }
  }, [gapped, axes.conn.top, plotW, minTs, spanTs, connectGaps])

  const procsGeo = useMemo(() => {
    const top = axes.procs.top
    return buildSeriesGeometry(gapped, xOf, (r) => ("procs" in r && r.procs !== undefined ? yLinear(r.procs, top) : null), baseY, true, connectGaps)
  }, [gapped, axes.procs.top, plotW, minTs, spanTs, connectGaps])

  const thirdGeo = useMemo(() => {
    if (effectivePanel3 === "swap") {
      const top = axes.swap.top
      return {
        primary: buildSeriesGeometry(gapped, xOf, (r) => ("swap_used" in r ? yLinear(r.swap_used ?? 0, top) : null), baseY, true, connectGaps),
      }
    }
    if (effectivePanel3 === "temp") {
      const top = axes.temp.top
      return {
        primary: buildSeriesGeometry(gapped, xOf, (r) => ("temp" in r && (r.temp ?? 0) > 0 ? yLinear(r.temp!, top) : null), baseY, true, connectGaps),
      }
    }
    const top = axes.steal.top
    return {
      primary: buildSeriesGeometry(gapped, xOf, (r) => ("cpu" in r ? yLinear(r.cpu_max ?? r.cpu, top) : null), baseY, true, connectGaps),
      secondary: buildSeriesGeometry(gapped, xOf, (r) => ("cpu_steal" in r && (r.cpu_steal ?? 0) > 0 ? yLinear(r.cpu_steal!, top) : null), baseY, true, connectGaps),
    }
  }, [gapped, effectivePanel3, axes.swap.top, axes.temp.top, axes.steal.top, plotW, minTs, spanTs, connectGaps])

  const handlePointerDown = (chartKey: string, e: PointerEvent) => {
    if (e.button !== 0 || rows.length < 3) return
    const x = clampPlotX(pointerToSvgX(e, panelW), panelW)
    setDragBox({ chartKey, startX: x, currentX: x })
  }

  const handlePointerMove = (chartKey: string, e: PointerEvent) => {
    const x = clampPlotX(pointerToSvgX(e, panelW), panelW)
    if (dragBox && dragBox.chartKey === chartKey) {
      setDragBox((prev) => (prev ? { ...prev, currentX: x } : null))
    }
    const near = nearestTimestamp(rows, tsOfX(x))
    setSyncTs(near ? near.ts : null)
    setActiveChart(chartKey)
  }

  const handlePointerUp = () => {
    if (!dragBox) return
    if (Math.abs(dragBox.currentX - dragBox.startX) >= MIN_DRAG_PX) {
      const next = clampZoomRange(tsOfX(dragBox.startX), tsOfX(dragBox.currentX), minTs, maxTs)
      if (next) setZoomRange(next)
    }
    setDragBox(null)
  }

  const clearPointer = () => {
    setDragBox(null)
    setSyncTs(null)
    setActiveChart(null)
  }

  const syncX = activeRow ? xOf(activeRow.ts) : null
  const dragRectFor = (key: string) =>
    dragBox && dragBox.chartKey === key
      ? { x: Math.min(dragBox.startX, dragBox.currentX), w: Math.abs(dragBox.currentX - dragBox.startX) }
      : null

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      {/* 1. TCP / UDP Connections */}
      <SyncPanel
        measureRef={measureRef}
        title="网络连接数 (TCP / UDP)"
        readout={
          activeRow
            ? `${FULL_TIME.format(activeRow.ts)} · TCP ${activeRow.tcp ?? 0} · UDP ${activeRow.udp ?? 0}`
            : "TCP 蓝线 · UDP 紫线"
        }
        panelW={panelW}
        height={height}
        xTicks={xTicks}
        fmtX={fmtX}
        xOf={xOf}
        yTicks={axes.conn.ticks.map((t) => ({ y: yLinear(t, axes.conn.top), label: `${Math.round(t)}` }))}
        syncX={syncX}
        dragRect={dragRectFor("conn")}
        tooltip={
          activeChart === "conn" && activeRow
            ? [
                { color: "oklch(0.60 0.20 255)", label: "TCP 连接", val: `${activeRow.tcp ?? 0}` },
                { color: "oklch(0.62 0.21 300)", label: "UDP 连接", val: `${activeRow.udp ?? 0}` },
              ]
            : null
        }
        activeTs={activeRow?.ts}
        onPointerDown={(e) => handlePointerDown("conn", e)}
        onPointerMove={(e) => handlePointerMove("conn", e)}
        onPointerUp={handlePointerUp}
        onPointerLeave={clearPointer}
        onDblClick={() => setZoomRange(null)}
      >
        <defs>
          <linearGradient id={`grad-tcp-${uid}`} x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="oklch(0.60 0.20 255)" stop-opacity="0.22" />
            <stop offset="100%" stop-color="oklch(0.60 0.20 255)" stop-opacity="0" />
          </linearGradient>
        </defs>
        {connGeo.tcp.area && <path d={connGeo.tcp.area} fill={`url(#grad-tcp-${uid})`} />}
        {connGeo.tcp.line && <path d={connGeo.tcp.line} fill="none" stroke="oklch(0.60 0.20 255)" stroke-width={1.6} />}
        {connGeo.udp.line && <path d={connGeo.udp.line} fill="none" stroke="oklch(0.62 0.21 300)" stroke-width={1.45} />}
        {activeRow && syncX !== null && (
          <>
            {activeRow.tcp !== undefined && (
              <circle cx={syncX} cy={yLinear(activeRow.tcp, axes.conn.top)} r={3.2} fill="oklch(0.60 0.20 255)" stroke="var(--card)" stroke-width={1.5} />
            )}
            {activeRow.udp !== undefined && (
              <circle cx={syncX} cy={yLinear(activeRow.udp, axes.conn.top)} r={3.2} fill="oklch(0.62 0.21 300)" stroke="var(--card)" stroke-width={1.5} />
            )}
          </>
        )}
      </SyncPanel>

      {/* 2. Active Processes */}
      <SyncPanel
        title="活跃进程数 (Procs)"
        readout={
          activeRow
            ? `${FULL_TIME.format(activeRow.ts)} · ${activeRow.procs ?? 0} 个进程`
            : "系统活跃进程与线程数趋势"
        }
        panelW={panelW}
        height={height}
        xTicks={xTicks}
        fmtX={fmtX}
        xOf={xOf}
        yTicks={axes.procs.ticks.map((t) => ({ y: yLinear(t, axes.procs.top), label: `${Math.round(t)}` }))}
        syncX={syncX}
        dragRect={dragRectFor("procs")}
        tooltip={
          activeChart === "procs" && activeRow
            ? [{ color: "oklch(0.65 0.17 156)", label: "活跃进程", val: `${activeRow.procs ?? 0}` }]
            : null
        }
        activeTs={activeRow?.ts}
        onPointerDown={(e) => handlePointerDown("procs", e)}
        onPointerMove={(e) => handlePointerMove("procs", e)}
        onPointerUp={handlePointerUp}
        onPointerLeave={clearPointer}
        onDblClick={() => setZoomRange(null)}
      >
        <defs>
          <linearGradient id={`grad-procs-${uid}`} x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="oklch(0.65 0.17 156)" stop-opacity="0.24" />
            <stop offset="100%" stop-color="oklch(0.65 0.17 156)" stop-opacity="0" />
          </linearGradient>
        </defs>
        {procsGeo.area && <path d={procsGeo.area} fill={`url(#grad-procs-${uid})`} />}
        {procsGeo.line && <path d={procsGeo.line} fill="none" stroke="oklch(0.65 0.17 156)" stroke-width={1.6} />}
        {activeRow && syncX !== null && activeRow.procs !== undefined && (
          <circle cx={syncX} cy={yLinear(activeRow.procs, axes.procs.top)} r={3.2} fill="oklch(0.65 0.17 156)" stroke="var(--card)" stroke-width={1.5} />
        )}
      </SyncPanel>

      {/* 3. Swap Usage / Temperature / CPU Peak & Steal */}
      <SyncPanel
        title={
          effectivePanel3 === "swap"
            ? `Swap 交换区使用${swapTotal > 0 ? ` · ${bytes(swapTotal)}` : ""}`
            : effectivePanel3 === "temp"
              ? "核心温度趋势 (°C)"
              : "CPU 峰值与超售趋势"
        }
        readout={
          activeRow
            ? effectivePanel3 === "swap"
              ? `${FULL_TIME.format(activeRow.ts)} · Swap ${bytes(activeRow.swap_used ?? 0)}${activeRow.temp ? ` · ${activeRow.temp.toFixed(1)}°C` : ""}`
              : effectivePanel3 === "temp"
                ? `${FULL_TIME.format(activeRow.ts)} · ${activeRow.temp ? `${activeRow.temp.toFixed(1)}°C` : "—"}`
                : `${FULL_TIME.format(activeRow.ts)} · 峰 ${(activeRow.cpu_max ?? activeRow.cpu).toFixed(1)}%${activeRow.cpu_steal ? ` · Steal ${activeRow.cpu_steal.toFixed(1)}%` : ""}`
            : effectivePanel3 === "swap"
              ? "交换空间占用历史趋势"
              : effectivePanel3 === "temp"
                ? "传感器核心温度变化"
                : "CPU 区间峰值与 Steal 趋势"
        }
        headerExtra={
          hasSwap && hasTemp ? (
            <div className="inline-flex shrink-0 rounded-md bg-muted p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => setPanel3Mode("swap")}
                className={cn(
                  "rounded px-1.5 py-0.5 transition-colors",
                  effectivePanel3 === "swap" ? "bg-card font-medium text-foreground shadow-2xs" : "text-muted-foreground",
                )}
              >
                Swap
              </button>
              <button
                type="button"
                onClick={() => setPanel3Mode("temp")}
                className={cn(
                  "rounded px-1.5 py-0.5 transition-colors",
                  effectivePanel3 === "temp" ? "bg-card font-medium text-foreground shadow-2xs" : "text-muted-foreground",
                )}
              >
                温度
              </button>
            </div>
          ) : null
        }
        panelW={panelW}
        height={height}
        xTicks={xTicks}
        fmtX={fmtX}
        xOf={xOf}
        yTicks={
          effectivePanel3 === "swap"
            ? axes.swap.ticks.map((t) => ({ y: yLinear(t, axes.swap.top), label: axisBytes(t) }))
            : effectivePanel3 === "temp"
              ? axes.temp.ticks.map((t) => ({ y: yLinear(t, axes.temp.top), label: `${Math.round(t)}°C` }))
              : axes.steal.ticks.map((t) => ({ y: yLinear(t, axes.steal.top), label: `${Math.round(t)}%` }))
        }
        syncX={syncX}
        dragRect={dragRectFor("third")}
        tooltip={
          activeChart === "third" && activeRow
            ? effectivePanel3 === "swap"
              ? [
                  { color: "oklch(0.70 0.18 52)", label: "Swap 已用", val: bytes(activeRow.swap_used ?? 0) },
                  ...(activeRow.temp ? [{ color: "oklch(0.65 0.20 25)", label: "核心温度", val: `${activeRow.temp.toFixed(1)}°C` }] : []),
                ]
              : effectivePanel3 === "temp"
                ? [
                    { color: "oklch(0.65 0.20 25)", label: "核心温度", val: activeRow.temp ? `${activeRow.temp.toFixed(1)}°C` : "—" },
                    ...(activeRow.swap_used ? [{ color: "oklch(0.70 0.18 52)", label: "Swap 已用", val: bytes(activeRow.swap_used) }] : []),
                  ]
                : [
                    { color: "oklch(0.70 0.18 52)", label: "CPU 峰值", val: `${(activeRow.cpu_max ?? activeRow.cpu).toFixed(1)}%` },
                    ...(activeRow.cpu_steal !== undefined
                      ? [{ color: "oklch(0.65 0.20 25)", label: "Steal 超售", val: `${activeRow.cpu_steal.toFixed(2)}%` }]
                      : []),
                  ]
            : null
        }
        activeTs={activeRow?.ts}
        onPointerDown={(e) => handlePointerDown("third", e)}
        onPointerMove={(e) => handlePointerMove("third", e)}
        onPointerUp={handlePointerUp}
        onPointerLeave={clearPointer}
        onDblClick={() => setZoomRange(null)}
      >
        <defs>
          <linearGradient id={`grad-ext3-${uid}`} x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color={effectivePanel3 === "temp" ? "oklch(0.65 0.20 25)" : "oklch(0.70 0.18 52)"} stop-opacity="0.24" />
            <stop offset="100%" stop-color={effectivePanel3 === "temp" ? "oklch(0.65 0.20 25)" : "oklch(0.70 0.18 52)"} stop-opacity="0" />
          </linearGradient>
        </defs>
        {thirdGeo.primary.area && <path d={thirdGeo.primary.area} fill={`url(#grad-ext3-${uid})`} />}
        {thirdGeo.primary.line && (
          <path
            d={thirdGeo.primary.line}
            fill="none"
            stroke={effectivePanel3 === "temp" ? "oklch(0.65 0.20 25)" : "oklch(0.70 0.18 52)"}
            stroke-width={1.6}
          />
        )}
        {"secondary" in thirdGeo && thirdGeo.secondary?.line && (
          <path d={thirdGeo.secondary.line} fill="none" stroke="oklch(0.65 0.20 25)" stroke-width={1.35} stroke-dasharray="3 3" />
        )}
        {activeRow && syncX !== null && (effectivePanel3 !== "temp" || (activeRow.temp ?? 0) > 0) && (
          <circle
            cx={syncX}
            cy={
              effectivePanel3 === "swap"
                ? yLinear(activeRow.swap_used ?? 0, axes.swap.top)
                : effectivePanel3 === "temp"
                  ? yLinear(activeRow.temp ?? 0, axes.temp.top)
                  : yLinear(activeRow.cpu_max ?? activeRow.cpu, axes.steal.top)
            }
            r={3.2}
            fill={effectivePanel3 === "temp" ? "oklch(0.65 0.20 25)" : "oklch(0.70 0.18 52)"}
            stroke="var(--card)"
            stroke-width={1.5}
          />
        )}
      </SyncPanel>
    </div>
  )
}

function SyncPanel({
  measureRef,
  title,
  readout,
  headerExtra,
  panelW,
  height,
  xTicks,
  fmtX,
  xOf,
  yTicks,
  syncX,
  dragRect,
  tooltip,
  activeTs,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerLeave,
  onDblClick,
  children,
}: {
  measureRef?: preact.RefObject<HTMLDivElement>
  title: string
  readout: string
  headerExtra?: ComponentChildren
  panelW: number
  height: number
  xTicks: number[]
  fmtX: (ms: number) => string
  xOf: (ts: number) => number
  yTicks: { y: number; label: string }[]
  syncX: number | null
  dragRect?: { x: number; w: number } | null
  tooltip: { color: string; label: string; val: string }[] | null
  activeTs?: number
  onPointerDown?: (e: PointerEvent) => void
  onPointerMove: (e: PointerEvent) => void
  onPointerUp?: () => void
  onPointerLeave: () => void
  onDblClick?: () => void
  children: ComponentChildren
}) {
  const baseY = height - PAD.b
  const flipTooltip = syncX !== null && syncX > panelW * 0.56

  return (
    <div className="surface flex flex-col p-3.5">
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="text-xs font-semibold text-foreground">{title}</h4>
          <p className="tnum truncate text-[11px] text-muted-foreground">{readout}</p>
        </div>
        {headerExtra}
      </div>

      <div ref={measureRef} className="relative w-full select-none">
        {tooltip && syncX !== null && activeTs !== undefined && !dragRect && (
          <div
            style={flipTooltip ? { left: `${PAD.l + 8}px` } : { right: `${PAD.r + 8}px` }}
            className="pointer-events-none absolute top-1.5 z-10 rounded-lg border bg-popover/95 px-2.5 py-1.5 text-[11px] shadow-md backdrop-blur-xs"
          >
            <div className="tnum mb-1 font-medium text-muted-foreground">{FULL_TIME.format(activeTs)}</div>
            <div className="space-y-0.5">
              {tooltip.map((item) => (
                <div key={item.label} className="tnum flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <span className="size-2 rounded-full" style={{ backgroundColor: item.color }} />
                    {item.label}
                  </span>
                  <span className="font-semibold text-foreground">{item.val}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        <svg
          viewBox={`0 0 ${panelW} ${height}`}
          style={{ height: `${height}px` }}
          className="block w-full cursor-crosshair touch-pan-y overflow-hidden"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerLeave}
          onPointerLeave={onPointerLeave}
          onDblClick={onDblClick}
        >
          {/* Horizontal quarter / log gridlines & right-aligned Y labels outside plot area */}
          {yTicks.map((t, idx) => (
            <g key={idx}>
              <line
                x1={PAD.l}
                x2={panelW - PAD.r}
                y1={t.y}
                y2={t.y}
                stroke="var(--border)"
                stroke-dasharray={idx === 0 ? undefined : "3 3"}
              />
              <text
                x={PAD.l - 8}
                y={t.y + 3.5}
                text-anchor="end"
                className="tnum fill-muted-foreground text-[10px]"
              >
                {t.label}
              </text>
            </g>
          ))}

          {/* X-axis round clock labels */}
          {xTicks.map((t) => {
            const x = xOf(t)
            if (x < PAD.l + 18 || x > panelW - PAD.r - 18) return null
            return (
              <text
                key={t}
                x={x}
                y={height - 5}
                text-anchor="middle"
                className="tnum fill-muted-foreground text-[10px]"
              >
                {fmtX(t)}
              </text>
            )
          })}

          {children}

          {/* Drag-box zoom overlay */}
          {dragRect && dragRect.w >= 2 && (
            <rect
              x={dragRect.x}
              y={PAD.t}
              width={dragRect.w}
              height={baseY - PAD.t}
              fill="var(--brand)"
              fill-opacity={0.16}
              stroke="var(--brand)"
              stroke-opacity={0.65}
              stroke-width={1}
            />
          )}

          {/* Synchronized vertical crosshair */}
          {syncX !== null && (
            <line
              x1={syncX}
              x2={syncX}
              y1={PAD.t}
              y2={baseY}
              stroke="var(--foreground)"
              stroke-opacity={0.35}
              stroke-width={1}
              stroke-dasharray="3 2"
            />
          )}
        </svg>
      </div>
    </div>
  )
}

/**
 * Multi-carrier & service latency chart (Items 3 & 4) with:
 * - Selectable per-series stat cards (latest, avg, p99, min/max, jitter, loss, samples, interval)
 * - Chain callout banner when probe_meta.chain is present
 * - Drag-box zoom + double-click reset + Reset Zoom button
 * - Hampel despike (`削峰平滑`), `断点连线` (`connectGaps`), and `隐藏全部/显示全部` toggles
 * - Red `×` baseline markers for failed HTTP/HTTPS probes & timeouts
 */
export function LatencyChart({
  ping,
  probes,
  loss,
  probeMeta,
  hours,
  compact = false,
  embedded = false,
  headerExtra,
  onRefresh,
}: {
  ping: PingPoint[]
  probes: Record<string, string>
  loss?: Record<string, number>
  probeMeta?: Record<string, ProbeMeta>
  hours: number
  compact?: boolean
  embedded?: boolean
  headerExtra?: ComponentChildren
  onRefresh?: () => void
}) {
  const uid = useId()
  const [boxRef, width] = useElementWidth(compact ? 640 : 760)
  const [smooth, setSmooth] = useState(true)
  const [connectGaps, setConnectGaps] = useState(false)
  const [hidden, setHidden] = useState<number[]>([])
  const [hoveredId, setHoveredId] = useState<number | null>(null)
  const [hoverTs, setHoverTs] = useState<number | null>(null)
  const [zoomRange, setZoomRange] = useState<[number, number] | null>(null)
  const [dragBox, setDragBox] = useState<{ startX: number; currentX: number } | null>(null)

  useEffect(() => {
    setZoomRange(null)
  }, [hours, ping])

  const seriesList = useMemo(() => {
    const ids = [...new Set(ping.map((p) => p.task_id))]
    const carrierCount = { ct: 0, cu: 0, cm: 0 }
    return ids
      .map((id, index) => {
        const name = probes[id] ?? `探测 ${id}`
        const meta = probeMeta?.[String(id)]
        let ordinal = index
        if (/电信|telecom|\bct\b|cn2/i.test(name)) ordinal = carrierCount.ct++
        else if (/联通|unicom|\bcu\b|9929/i.test(name)) ordinal = carrierCount.cu++
        else if (/移动|mobile|\bcm\b|cmi/i.test(name)) ordinal = carrierCount.cm++

        const rawPoints = ping.filter((p) => p.task_id === id).sort((a, b) => a.ts - b.ts)
        const win = despikeWindow(rawPoints)
        const smoothedLat = despike(rawPoints.map((p) => p.latency), win)
        const loSmoothed = despike(rawPoints.map((p) => p.band?.[0] ?? p.latency), win)
        const hiSmoothed = despike(rawPoints.map((p) => p.band?.[1] ?? p.latency), win)

        return {
          id,
          name,
          kind: meta?.kind ?? "",
          chain: meta?.chain ?? "",
          metaInterval: meta?.interval,
          color: probeColor(name, index, ordinal),
          windowLoss: loss?.[id] ?? 0,
          points: rawPoints.map((p, i) => ({
            ts: p.ts * 1000,
            raw: p.latency,
            smooth: smoothedLat[i],
            loss: p.loss ?? 0,
            rawBand: p.band ?? null,
            smoothBand:
              loSmoothed[i] !== null && hiSmoothed[i] !== null && smoothedLat[i] !== null
                ? ([
                    Math.min(loSmoothed[i]!, hiSmoothed[i]!, smoothedLat[i]!),
                    Math.max(loSmoothed[i]!, hiSmoothed[i]!, smoothedLat[i]!),
                  ] as [number, number])
                : null,
          })),
        }
      })
      .filter((s) => s.points.length > 0)
  }, [ping, probes, loss, probeMeta])

  const zoomedSeriesList = useMemo(() => {
    if (!zoomRange) {
      return seriesList.map((s) => ({
        ...s,
        visiblePoints: s.points,
        stats: computeSeriesStats(s.points, s.windowLoss, s.metaInterval),
      }))
    }
    const sliced = seriesList.map((s) => ({
      series: s,
      pts: s.points.filter((p) => p.ts >= zoomRange[0] && p.ts <= zoomRange[1]),
    }))
    const totalVisiblePts = sliced.reduce(
      (sum, item) => sum + (hidden.includes(item.series.id) ? 0 : item.pts.length),
      0,
    )
    const useSliced = totalVisiblePts >= 2
    return sliced.map(({ series: s, pts }) => {
      const effectivePts = useSliced ? pts : s.points
      const stats = computeSeriesStats(effectivePts, s.windowLoss, s.metaInterval)
      return { ...s, visiblePoints: effectivePts, stats }
    })
  }, [seriesList, zoomRange, hidden])

  const visibleSeries = useMemo(
    () => zoomedSeriesList.filter((s) => !hidden.includes(s.id)),
    [zoomedSeriesList, hidden],
  )

  const timeline = useMemo(() => {
    const map = new Map<
      number,
      { ts: number; maxLoss: number; hasFailure: boolean; values: Record<number, { ms: number | null; loss: number }> }
    >()
    for (const s of visibleSeries) {
      for (const p of s.visiblePoints) {
        let entry = map.get(p.ts)
        if (!entry) {
          entry = { ts: p.ts, maxLoss: 0, hasFailure: false, values: {} }
          map.set(p.ts, entry)
        }
        const ms = smooth ? p.smooth : p.raw
        entry.values[s.id] = { ms, loss: p.loss }
        if (p.loss > entry.maxLoss) entry.maxLoss = p.loss
        if (p.raw === null) entry.hasFailure = true
      }
    }
    return [...map.values()].sort((a, b) => a.ts - b.ts)
  }, [visibleSeries, smooth])

  const height = compact ? 206 : 278
  const plotW = Math.max(120, width - PAD.l - PAD.r)
  const plotH = height - PAD.t - PAD.b
  const baseY = PAD.t + plotH

  const minTs = timeline[0]?.ts ?? 0
  const maxTs = timeline[timeline.length - 1]?.ts ?? 1
  const spanTs = Math.max(maxTs - minTs, 1)
  const xOf = (ts: number) => PAD.l + ((ts - minTs) / spanTs) * plotW
  const tsOfX = (x: number) => minTs + (Math.min(1, Math.max(0, (x - PAD.l) / plotW)) * spanTs)

  const yScale = useMemo(() => {
    let lo = Infinity
    let hi = -Infinity
    const singleSpotlight = visibleSeries.length === 1 ? visibleSeries[0].id : hoveredId
    for (const s of visibleSeries) {
      for (const p of s.visiblePoints) {
        const v = smooth ? p.smooth : p.raw
        if (v !== null) {
          lo = Math.min(lo, v)
          hi = Math.max(hi, v)
        }
        if (s.id === singleSpotlight) {
          const b = smooth ? p.smoothBand : p.rawBand
          if (b) {
            lo = Math.min(lo, b[0])
            hi = Math.max(hi, b[1])
          }
        }
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      lo = 0
      hi = 100
    }
    const pad = Math.max((hi - lo) * 0.14, 4)
    const domainMin = Math.max(0, Math.floor((lo - pad) / 5) * 5)
    const domainMax = Math.ceil((hi + pad) / 5) * 5
    const step = Math.max(1, (domainMax - domainMin) / 4)
    const ticks = [0, 1, 2, 3, 4].map((i) => Math.round(domainMin + step * i))
    return { domainMin, domainMax: Math.max(domainMin + 4, domainMax), ticks }
  }, [visibleSeries, smooth, hoveredId])

  const yOf = (ms: number) => {
    const ratio = (ms - yScale.domainMin) / Math.max(yScale.domainMax - yScale.domainMin, 1)
    return baseY - Math.min(1, Math.max(0, ratio)) * plotH
  }

  const effectiveHours = zoomRange ? Math.max(0.25, (maxTs - minTs) / 3_600_000) : hours
  const xTicks = useMemo(() => timeTicks(minTs, maxTs, width < 480 ? 4 : 7), [minTs, maxTs, width])
  const fmtX = useMemo(() => tickClock(xTicks, effectiveHours), [xTicks, effectiveHours])

  const activePoint = useMemo(
    () => (hoverTs !== null ? nearestTimestamp(timeline, hoverTs) : null),
    [timeline, hoverTs],
  )
  const syncX = activePoint ? xOf(activePoint.ts) : null
  const flipTooltip = syncX !== null && syncX > width * 0.56

  const barWidth = useMemo(() => {
    if (timeline.length <= 1) return 4
    return Math.min(7, Math.max(2, (plotW / timeline.length) * 0.85))
  }, [timeline.length, plotW])

  const geometries = useMemo(() => {
    const spotlight = visibleSeries.length === 1 ? visibleSeries[0].id : hoveredId
    return visibleSeries.map((s) => {
      const prepared = connectGaps ? s.visiblePoints : withGaps(s.visiblePoints)
      const geo = buildSeriesGeometry(
        prepared,
        xOf,
        (r) => ("raw" in r ? ((smooth ? r.smooth : r.raw) !== null ? yOf((smooth ? r.smooth : r.raw)!) : null) : null),
        baseY,
        smooth,
        connectGaps,
      )
      const band =
        s.id === spotlight
          ? buildBandPath(
              prepared,
              xOf,
              (r) => {
                if (!("raw" in r)) return null
                const b = smooth ? r.smoothBand : r.rawBand
                return b ? [yOf(b[0]), yOf(b[1])] : null
              },
              connectGaps,
            )
          : ""
      const failedXs = s.visiblePoints
        .filter((p) => p.raw === null)
        .map((p) => ({ ts: p.ts, x: xOf(p.ts) }))
      return { ...s, geo, band, failedXs }
    })
  }, [visibleSeries, smooth, connectGaps, hoveredId, plotW, yScale, minTs, spanTs])

  const visibleChains = useMemo(() => {
    const seen = new Set<string>()
    const out: { name: string; chain: string; color: string }[] = []
    for (const s of visibleSeries) {
      if (s.chain && !seen.has(s.chain)) {
        seen.add(s.chain)
        out.push({ name: s.name, chain: s.chain, color: s.color })
      }
    }
    return out
  }, [visibleSeries])

  const allHidden = seriesList.length > 0 && visibleSeries.length === 0

  if (seriesList.length === 0) {
    return (
      <div className={cn(embedded ? "rounded-lg border border-border/60 bg-card/60 py-8" : "surface py-12", "text-center text-sm text-muted-foreground")}>
        当前时间窗口内暂无延迟探测数据
      </div>
    )
  }

  return (
    <div className={cn(embedded ? "rounded-lg border border-border/70 bg-card/85 p-3" : "surface space-y-3 p-4")}>
      {/* Header + Controls */}
      <div className={cn("flex flex-wrap items-start justify-between gap-2.5", compact ? "mb-2" : "")}>
        <div className="min-w-0 space-y-1">
          <h4 className="text-xs font-semibold text-foreground">多线路 TCP / HTTP 延迟与丢包监测</h4>
          {!compact && (
            <div className="tnum flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
              {timeline.length > 1 && <span>覆盖 {fmtCoverage(minTs, maxTs)}</span>}
              <span>{timeline.length > 1 ? "· " : ""}采样 {timeline.length} 个点</span>
              <span className="hidden sm:inline">· 框选缩放 · 双击还原</span>
              {zoomRange && (
                <button
                  type="button"
                  onClick={() => setZoomRange(null)}
                  className="rounded-md border border-brand/35 bg-brand/10 px-2 py-0.5 text-[11px] font-medium text-brand transition-colors hover:bg-brand/18"
                >
                  还原缩放
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {headerExtra}
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border bg-muted/50 px-2.5 py-1 text-xs font-medium text-foreground select-none hover:bg-muted">
            <input
              type="checkbox"
              checked={smooth}
              onChange={(e) => setSmooth((e.target as HTMLInputElement).checked)}
              className="accent-brand"
            />
            {compact ? "曲线平滑" : "削峰平滑"}
          </label>
          {!compact && (
            <>
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border bg-muted/50 px-2.5 py-1 text-xs font-medium text-foreground select-none hover:bg-muted">
                <input
                  type="checkbox"
                  checked={connectGaps}
                  onChange={(e) => setConnectGaps((e.target as HTMLInputElement).checked)}
                  className="accent-brand"
                />
                断点连线
              </label>
              <button
                type="button"
                onClick={() => setHidden(allHidden ? [] : seriesList.map((s) => s.id))}
                className="rounded-lg border bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                {allHidden ? "显示全部" : "隐藏全部"}
              </button>
              {onRefresh && (
                <button
                  type="button"
                  onClick={onRefresh}
                  title="刷新探测数据"
                  className="inline-flex size-7 items-center justify-center rounded-lg border bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <IconRefresh className="size-3.5" />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Chain description callout banner when any visible series provides a chain */}
      {!compact && visibleChains.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-brand/25 bg-brand/[0.05] px-3 py-2 text-[11px]">
          {visibleChains.map((c) => (
            <div key={c.chain} className="inline-flex min-w-0 items-center gap-1.5">
              <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: c.color }} />
              <span className="font-semibold text-foreground">{c.name}：</span>
              <span className="truncate text-muted-foreground">{c.chain}</span>
            </div>
          ))}
        </div>
      )}

      {/* Full Mode: Selectable Series Stat Cards above the chart (Item 3) */}
      {!compact && (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
          {zoomedSeriesList.map((s) => {
            const active = !hidden.includes(s.id)
            const st = s.stats
            const lossLabel = s.kind === "http" ? "失败" : "丢包"
            return (
              <button
                key={s.id}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  setHidden((prev) => (active ? [...prev, s.id] : prev.filter((id) => id !== s.id)))
                }
                onPointerEnter={() => active && setHoveredId(s.id)}
                onPointerLeave={() => setHoveredId(null)}
                style={{
                  borderColor: active ? `color-mix(in oklab, ${s.color} 38%, var(--border))` : undefined,
                  backgroundColor: active ? `color-mix(in oklab, ${s.color} 5%, var(--card))` : undefined,
                }}
                className={cn(
                  "flex flex-col gap-1.5 rounded-xl border p-2.5 text-left transition-all",
                  active
                    ? "shadow-2xs hover:shadow-xs"
                    : "border-border/60 bg-muted/35 opacity-45 hover:opacity-70",
                  hoveredId === s.id && active && "ring-1 ring-brand/40",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="size-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: s.color }}
                    />
                    <span className="truncate text-xs font-semibold text-foreground" title={s.name}>
                      {s.name}
                    </span>
                    {s.kind && (
                      <span className="rounded bg-muted px-1 py-px font-mono text-[9px] uppercase text-muted-foreground">
                        {s.kind}
                      </span>
                    )}
                  </div>
                  <span
                    className="tnum shrink-0 text-sm font-bold"
                    style={{ color: active && st.latest !== null ? s.color : undefined }}
                  >
                    {fmtMs(st.latest)}
                  </span>
                </div>

                <div className="tnum flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[10.5px] text-muted-foreground">
                  <span>
                    均值 <strong className="font-semibold text-foreground">{fmtMs(st.avg)}</strong>
                  </span>
                  <span
                    className={cn(
                      "rounded px-1.5 py-px font-medium",
                      st.loss <= 0
                        ? "bg-online/12 text-online"
                        : st.loss < 5
                          ? "bg-warn/14 text-warn"
                          : "bg-danger/14 text-danger",
                    )}
                  >
                    {lossLabel} {st.loss.toFixed(1)}%
                  </span>
                </div>

                <div className="tnum grid grid-cols-3 gap-1 border-t border-border/50 pt-1.5 text-[10px] text-muted-foreground">
                  <div>
                    P99 <span className="font-medium text-foreground">{fmtMs(st.p99)}</span>
                  </div>
                  <div>
                    抖动 <span className="font-medium text-foreground">{st.jitter !== null ? `±${Math.round(st.jitter)}ms` : "—"}</span>
                  </div>
                  <div className="text-right">
                    {st.count}点{st.interval ? ` · ${st.interval}s` : ""}
                  </div>
                  <div className="col-span-3 flex items-center justify-between text-[10px] opacity-85">
                    <span>min {fmtMs(st.min)}</span>
                    <span>max {fmtMs(st.max)}</span>
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      )}

      {/* Plot Canvas */}
      <div ref={boxRef} className="relative w-full select-none">
        {visibleSeries.length === 0 ? (
          <div className={cn("grid place-items-center text-sm text-muted-foreground", compact ? "h-[206px]" : "h-[278px]")}>
            请点击上方卡片开启至少一条探测线路
          </div>
        ) : (
          <>
            {activePoint && syncX !== null && !dragBox && (
              <div
                style={flipTooltip ? { left: `${PAD.l + 10}px` } : { right: `${PAD.r + 10}px` }}
                className="pointer-events-none absolute top-2 z-10 min-w-44 rounded-lg border bg-popover/95 px-3 py-2 text-[11px] shadow-lg backdrop-blur-xs"
              >
                <div className="tnum mb-1.5 font-medium text-muted-foreground">{FULL_TIME_SEC.format(activePoint.ts)}</div>
                <div className="space-y-1">
                  {visibleSeries.map((s) => {
                    const cell = activePoint.values[s.id]
                    return (
                      <div key={s.id} className="tnum flex items-center justify-between gap-3">
                        <span className="inline-flex items-center gap-1.5 text-foreground/85">
                          <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} />
                          {s.name}
                        </span>
                        <span
                          className={cn(
                            "font-semibold",
                            !cell ? "text-muted-foreground" : cell.ms == null ? "text-danger" : "text-foreground",
                          )}
                        >
                          {!cell
                            ? "—"
                            : cell.ms != null
                              ? `${Math.round(cell.ms)} ms`
                              : s.kind === "http"
                                ? "请求失败"
                                : "超时"}
                          {cell && cell.loss > 0 && (
                            <span className="ml-1 text-[10px] text-danger">丢{Math.round(cell.loss)}%</span>
                          )}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            <svg
              viewBox={`0 0 ${width} ${height}`}
              className={cn("block w-full cursor-crosshair touch-pan-y overflow-hidden", compact ? "h-[206px]" : "h-[278px]")}
              onPointerDown={(e) => {
                if (e.button !== 0 || timeline.length < 3) return
                try { (e.currentTarget as Element).setPointerCapture(e.pointerId) } catch {}
                const x = clampPlotX(pointerToSvgX(e, width), width)
                setDragBox({ startX: x, currentX: x })
              }}
              onPointerMove={(e) => {
                const x = clampPlotX(pointerToSvgX(e, width), width)
                if (dragBox) {
                  setDragBox((prev) => (prev ? { ...prev, currentX: x } : null))
                }
                const near = nearestTimestamp(timeline, tsOfX(x))
                setHoverTs(near ? near.ts : null)
              }}
              onPointerUp={(e) => {
                try { (e.currentTarget as Element).releasePointerCapture(e.pointerId) } catch {}
                if (!dragBox) return
                if (Math.abs(dragBox.currentX - dragBox.startX) >= MIN_DRAG_PX) {
                  const next = clampZoomRange(tsOfX(dragBox.startX), tsOfX(dragBox.currentX), minTs, maxTs)
                  if (next) setZoomRange(next)
                }
                setDragBox(null)
              }}
              onPointerCancel={() => {
                setDragBox(null)
                setHoverTs(null)
              }}
              onPointerLeave={() => {
                if (!dragBox) setHoverTs(null)
              }}
              onDblClick={() => setZoomRange(null)}
            >
              <defs>
                {geometries.map((s) => (
                  <linearGradient
                    key={s.id}
                    id={`grad-probe-${uid}-${s.id}`}
                    x1="0"
                    y1={PAD.t}
                    x2="0"
                    y2={baseY}
                    gradientUnits="userSpaceOnUse"
                  >
                    <stop offset="0%" stop-color={s.color} stop-opacity="0.22" />
                    <stop offset="100%" stop-color={s.color} stop-opacity="0" />
                  </linearGradient>
                ))}
              </defs>

              {/* Y-axis gridlines & right-aligned labels cleanly outside plot area */}
              {yScale.ticks.map((t, idx) => {
                const y = yOf(t)
                return (
                  <g key={idx}>
                    <line
                      x1={PAD.l}
                      x2={width - PAD.r}
                      y1={y}
                      y2={y}
                      stroke="var(--border)"
                      stroke-dasharray={idx === 0 ? undefined : "3 3"}
                    />
                    <text
                      x={PAD.l - 8}
                      y={y + 3.5}
                      text-anchor="end"
                      className="tnum fill-muted-foreground text-[10px]"
                    >
                      {t} ms
                    </text>
                  </g>
                )
              })}

              {/* X-axis labels */}
              {xTicks.map((t) => {
                const x = xOf(t)
                if (x < PAD.l + 18 || x > width - PAD.r - 18) return null
                return (
                  <text
                    key={t}
                    x={x}
                    y={height - 5}
                    text-anchor="middle"
                    className="tnum fill-muted-foreground text-[10px]"
                  >
                    {fmtX(t)}
                  </text>
                )
              })}

              {/* Translucent coral-red packet loss bars clamped strictly inside plot area */}
              {timeline.map((row) => {
                if (row.maxLoss <= 0) return null
                const barH = Math.max(3, (row.maxLoss / 100) * (plotH * 0.28))
                const x = Math.max(PAD.l, xOf(row.ts) - barWidth / 2)
                return (
                  <rect
                    key={row.ts}
                    x={x}
                    y={baseY - barH}
                    width={barWidth}
                    height={barH}
                    rx={1}
                    fill="oklch(0.63 0.21 25 / 0.42)"
                  />
                )
              })}

              {/* Latency bands, gradient fills, curves & red `×` failure baseline markers */}
              {geometries.map((s) => {
                const dimmed = hoveredId !== null && hoveredId !== s.id
                const highlighted = hoveredId === s.id || geometries.length === 1
                return (
                  <g
                    key={s.id}
                    style={{
                      opacity: dimmed ? 0.16 : 1,
                      transition: "opacity 160ms ease",
                    }}
                  >
                    {s.band && <path d={s.band} fill={s.color} fill-opacity={0.15} />}
                    {highlighted && s.geo.area && <path d={s.geo.area} fill={`url(#grad-probe-${uid}-${s.id})`} />}
                    {s.geo.line && (
                      <path
                        d={s.geo.line}
                        fill="none"
                        stroke={s.color}
                        stroke-width={hoveredId === s.id ? 2.4 : 1.75}
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    )}
                    {s.geo.dots.map((d, idx) => (
                      <circle key={idx} cx={d.x} cy={d.y} r={2} fill={s.color} />
                    ))}
                    {/* Red `×` markers along baseline for failed HTTP/HTTPS probes or timeouts */}
                    {s.failedXs.map((f, idx) => {
                      const cy = baseY - 5
                      return (
                        <g key={`fail-${idx}`} stroke="var(--danger)" stroke-width={1.5} stroke-linecap="round">
                          <line x1={f.x - 2.6} y1={cy - 2.6} x2={f.x + 2.6} y2={cy + 2.6} />
                          <line x1={f.x + 2.6} y1={cy - 2.6} x2={f.x - 2.6} y2={cy + 2.6} />
                        </g>
                      )
                    })}
                  </g>
                )
              })}

              {/* Drag-box zoom overlay */}
              {dragBox && Math.abs(dragBox.currentX - dragBox.startX) >= 2 && (
                <rect
                  x={Math.min(dragBox.startX, dragBox.currentX)}
                  y={PAD.t}
                  width={Math.abs(dragBox.currentX - dragBox.startX)}
                  height={plotH}
                  fill="var(--brand)"
                  fill-opacity={0.16}
                  stroke="var(--brand)"
                  stroke-opacity={0.65}
                  stroke-width={1}
                />
              )}

              {/* Crosshair & active dots */}
              {activePoint && syncX !== null && (
                <>
                  <line
                    x1={syncX}
                    x2={syncX}
                    y1={PAD.t}
                    y2={baseY}
                    stroke="var(--foreground)"
                    stroke-opacity={0.35}
                    stroke-width={1}
                    stroke-dasharray="3 2"
                  />
                  {visibleSeries.map((s) => {
                    const ms = activePoint.values[s.id]?.ms
                    if (ms == null) return null
                    return (
                      <circle
                        key={s.id}
                        cx={syncX}
                        cy={yOf(ms)}
                        r={3.5}
                        fill={s.color}
                        stroke="var(--card)"
                        stroke-width={1.5}
                      />
                    )
                  })}
                </>
              )}
            </svg>
          </>
        )}
      </div>

      {/* Compact Mode: Keep tidy pill legend for HoverPanorama & ServerTable inline expansions */}
      {compact && (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2 border-t pt-3">
          {zoomedSeriesList.map((s) => {
            const active = !hidden.includes(s.id)
            return (
              <button
                key={s.id}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  setHidden((prev) => (active ? [...prev, s.id] : prev.filter((id) => id !== s.id)))
                }
                onPointerEnter={() => active && setHoveredId(s.id)}
                onPointerLeave={() => setHoveredId(null)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-all",
                  active
                    ? "bg-card text-foreground shadow-2xs hover:border-brand/50"
                    : "border-border/60 bg-muted/40 text-muted-foreground opacity-65",
                )}
              >
                <span
                  className="size-2.5 rounded-full transition-transform"
                  style={{
                    backgroundColor: s.color,
                    opacity: active ? 1 : 0.35,
                    transform: hoveredId === s.id ? "scale(1.25)" : undefined,
                  }}
                />
                <span className="font-medium">{s.name}</span>
                {s.stats.jitter !== null && (
                  <span className="tnum text-[10px] text-muted-foreground" title="窗口平均往返抖动 (Jitter)">
                    ±{Math.round(s.stats.jitter)}ms
                  </span>
                )}
                {s.stats.loss > 0 && (
                  <span className="tnum rounded bg-danger/12 px-1 py-px text-[10px] font-medium text-danger">
                    丢 {s.stats.loss < 1 ? "<1" : s.stats.loss.toFixed(1)}%
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * Dedicated E2E Push Monitor Response Chart (Item 6):
 * Smooth curve, connect-gaps toggle, drag-box zoom + double-click reset,
 * interactive crosshair + tooltip, and red `×` baseline markers for every `ok === false` sample.
 */
export function E2EChart({
  samples,
  hours,
  name,
  color = "oklch(0.60 0.20 255)",
}: {
  samples: PushMonitorSample[]
  hours: number
  name: string
  color?: string
}) {
  const uid = useId()
  const [boxRef, width] = useElementWidth(720)
  const [smooth, setSmooth] = useState(true)
  const [connectGaps, setConnectGaps] = useState(false)
  const [hoverTs, setHoverTs] = useState<number | null>(null)
  const [zoomRange, setZoomRange] = useState<[number, number] | null>(null)
  const [dragBox, setDragBox] = useState<{ startX: number; currentX: number } | null>(null)

  useEffect(() => {
    setZoomRange(null)
  }, [hours, samples])

  const allRows = useMemo(
    () =>
      [...samples]
        .map((s) => ({
          ...s,
          ts: s.ts > 0 && s.ts < 1e12 ? s.ts * 1000 : s.ts,
          val: s.ok && s.ping_ms !== null && Number.isFinite(s.ping_ms) ? s.ping_ms : null,
        }))
        .sort((a, b) => a.ts - b.ts),
    [samples],
  )

  const rows = useMemo(() => {
    if (!zoomRange) return allRows
    const sliced = allRows.filter((r) => r.ts >= zoomRange[0] && r.ts <= zoomRange[1])
    return sliced.length >= 2 ? sliced : allRows
  }, [allRows, zoomRange])

  const height = 256
  const plotW = Math.max(120, width - PAD.l - PAD.r)
  const plotH = height - PAD.t - PAD.b
  const baseY = PAD.t + plotH

  const minTs = rows[0]?.ts ?? 0
  const maxTs = rows[rows.length - 1]?.ts ?? 1
  const spanTs = Math.max(maxTs - minTs, 1)
  const xOf = (ts: number) => PAD.l + ((ts - minTs) / spanTs) * plotW
  const tsOfX = (x: number) => minTs + (Math.min(1, Math.max(0, (x - PAD.l) / plotW)) * spanTs)

  const yScale = useMemo(() => {
    let lo = Infinity
    let hi = -Infinity
    for (const r of rows) {
      if (r.val !== null) {
        lo = Math.min(lo, r.val)
        hi = Math.max(hi, r.val)
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      lo = 0
      hi = 200
    }
    const pad = Math.max((hi - lo) * 0.16, 10)
    const domainMin = Math.max(0, Math.floor((lo - pad) / 10) * 10)
    const domainMax = Math.ceil((hi + pad) / 10) * 10
    const step = Math.max(1, (domainMax - domainMin) / 4)
    const ticks = [0, 1, 2, 3, 4].map((i) => Math.round(domainMin + step * i))
    return { domainMin, domainMax: Math.max(domainMin + 10, domainMax), ticks }
  }, [rows])

  const yOf = (ms: number) => {
    const ratio = (ms - yScale.domainMin) / Math.max(yScale.domainMax - yScale.domainMin, 1)
    return baseY - Math.min(1, Math.max(0, ratio)) * plotH
  }

  const effectiveHours = zoomRange ? Math.max(0.25, (maxTs - minTs) / 3_600_000) : hours
  const xTicks = useMemo(() => timeTicks(minTs, maxTs, width < 480 ? 4 : 7), [minTs, maxTs, width])
  const fmtX = useMemo(() => tickClock(xTicks, effectiveHours), [xTicks, effectiveHours])

  const geo = useMemo(() => {
    const prepared = connectGaps ? rows : withGaps(rows)
    return buildSeriesGeometry(
      prepared,
      xOf,
      (r) => ("val" in r && r.val !== null ? yOf(r.val) : null),
      baseY,
      smooth,
      connectGaps,
    )
  }, [rows, smooth, connectGaps, plotW, yScale, minTs, spanTs])

  const failedMarkers = useMemo(
    () => rows.filter((r) => !r.ok).map((r) => ({ ts: r.ts, x: xOf(r.ts) })),
    [rows, minTs, spanTs, plotW],
  )

  const activePoint = useMemo(
    () => (hoverTs !== null ? nearestTimestamp(rows, hoverTs) : null),
    [rows, hoverTs],
  )
  const syncX = activePoint ? xOf(activePoint.ts) : null
  const flipTooltip = syncX !== null && syncX > width * 0.56

  if (rows.length === 0) {
    return (
      <div className="rounded-xl border border-border/60 bg-muted/20 py-10 text-center text-xs text-muted-foreground">
        该时间窗口暂无端到端响应采样记录
      </div>
    )
  }

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <div className="tnum flex flex-wrap items-center gap-2">
          {rows.length > 1 && <span>覆盖 {fmtCoverage(minTs, maxTs)}</span>}
          <span className="hidden sm:inline">· 框选缩放 · 双击还原</span>
          {failedMarkers.length > 0 && (
            <span className="inline-flex items-center gap-1 text-danger">
              <span>× 红色标记表示请求失败 ({failedMarkers.length})</span>
            </span>
          )}
          {zoomRange && (
            <button
              type="button"
              onClick={() => setZoomRange(null)}
              className="rounded-md border border-brand/35 bg-brand/10 px-2 py-0.5 text-[11px] font-medium text-brand hover:bg-brand/18"
            >
              还原缩放
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border bg-muted/50 px-2 py-1 text-xs font-medium text-foreground select-none hover:bg-muted">
            <input
              type="checkbox"
              checked={smooth}
              onChange={(e) => setSmooth((e.target as HTMLInputElement).checked)}
              className="accent-brand"
            />
            平滑曲线
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border bg-muted/50 px-2 py-1 text-xs font-medium text-foreground select-none hover:bg-muted">
            <input
              type="checkbox"
              checked={connectGaps}
              onChange={(e) => setConnectGaps((e.target as HTMLInputElement).checked)}
              className="accent-brand"
            />
            断点连线
          </label>
        </div>
      </div>

      <div ref={boxRef} className="relative w-full select-none">
        {activePoint && syncX !== null && !dragBox && (
          <div
            style={flipTooltip ? { left: `${PAD.l + 10}px` } : { right: `${PAD.r + 10}px` }}
            className="pointer-events-none absolute top-2 z-10 max-w-64 rounded-lg border bg-popover/95 px-3 py-2 text-[11px] shadow-lg backdrop-blur-xs"
          >
            <div className="tnum mb-1 font-medium text-muted-foreground">{FULL_TIME_SEC.format(activePoint.ts)}</div>
            <div className="tnum flex items-center justify-between gap-3">
              <span className="inline-flex items-center gap-1.5 text-foreground/85">
                <span className="size-2 rounded-full" style={{ backgroundColor: activePoint.ok ? color : "var(--danger)" }} />
                {name}
              </span>
              <span className={cn("font-semibold", activePoint.ok ? "text-foreground" : "text-danger")}>
                {activePoint.ok
                  ? activePoint.val !== null
                    ? `${Math.round(activePoint.val)} ms`
                    : "正常"
                  : "请求失败"}
              </span>
            </div>
            {activePoint.msg && (
              <div className="mt-1 truncate border-t border-border/50 pt-1 text-[10px] text-muted-foreground">
                {activePoint.msg}
              </div>
            )}
          </div>
        )}

        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="block h-[256px] w-full cursor-crosshair touch-pan-y overflow-hidden"
          onPointerDown={(e) => {
            if (e.button !== 0 || rows.length < 3) return
            const x = clampPlotX(pointerToSvgX(e, width), width)
            setDragBox({ startX: x, currentX: x })
          }}
          onPointerMove={(e) => {
            const x = clampPlotX(pointerToSvgX(e, width), width)
            if (dragBox) setDragBox((prev) => (prev ? { ...prev, currentX: x } : null))
            const near = nearestTimestamp(rows, tsOfX(x))
            setHoverTs(near ? near.ts : null)
          }}
          onPointerUp={() => {
            if (!dragBox) return
            if (Math.abs(dragBox.currentX - dragBox.startX) >= MIN_DRAG_PX) {
              const next = clampZoomRange(tsOfX(dragBox.startX), tsOfX(dragBox.currentX), minTs, maxTs)
              if (next) setZoomRange(next)
            }
            setDragBox(null)
          }}
          onPointerCancel={() => {
            setDragBox(null)
            setHoverTs(null)
          }}
          onPointerLeave={() => {
            setDragBox(null)
            setHoverTs(null)
          }}
          onDblClick={() => setZoomRange(null)}
        >
          <defs>
            <linearGradient id={`grad-e2e-${uid}`} x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color={color} stop-opacity="0.26" />
              <stop offset="100%" stop-color={color} stop-opacity="0" />
            </linearGradient>
          </defs>

          {yScale.ticks.map((t, idx) => {
            const y = yOf(t)
            return (
              <g key={idx}>
                <line
                  x1={PAD.l}
                  x2={width - PAD.r}
                  y1={y}
                  y2={y}
                  stroke="var(--border)"
                  stroke-dasharray={idx === 0 ? undefined : "3 3"}
                />
                <text x={PAD.l - 8} y={y + 3.5} text-anchor="end" className="tnum fill-muted-foreground text-[10px]">
                  {t} ms
                </text>
              </g>
            )
          })}

          {xTicks.map((t) => {
            const x = xOf(t)
            if (x < PAD.l + 18 || x > width - PAD.r - 18) return null
            return (
              <text key={t} x={x} y={height - 5} text-anchor="middle" className="tnum fill-muted-foreground text-[10px]">
                {fmtX(t)}
              </text>
            )
          })}

          {geo.area && <path d={geo.area} fill={`url(#grad-e2e-${uid})`} />}
          {geo.line && (
            <path d={geo.line} fill="none" stroke={color} stroke-width={1.85} stroke-linecap="round" stroke-linejoin="round" />
          )}
          {geo.dots.map((d, idx) => (
            <circle key={idx} cx={d.x} cy={d.y} r={2.2} fill={color} />
          ))}

          {/* Red `×` markers along baseline for every `ok === false` sample */}
          {failedMarkers.map((f, idx) => {
            const cy = baseY - 6
            return (
              <g key={`e2e-fail-${idx}`} stroke="var(--danger)" stroke-width={1.7} stroke-linecap="round">
                <line x1={f.x - 3} y1={cy - 3} x2={f.x + 3} y2={cy + 3} />
                <line x1={f.x + 3} y1={cy - 3} x2={f.x - 3} y2={cy + 3} />
              </g>
            )
          })}

          {dragBox && Math.abs(dragBox.currentX - dragBox.startX) >= 2 && (
            <rect
              x={Math.min(dragBox.startX, dragBox.currentX)}
              y={PAD.t}
              width={Math.abs(dragBox.currentX - dragBox.startX)}
              height={plotH}
              fill="var(--brand)"
              fill-opacity={0.16}
              stroke="var(--brand)"
              stroke-opacity={0.65}
              stroke-width={1}
            />
          )}

          {activePoint && syncX !== null && (
            <>
              <line
                x1={syncX}
                x2={syncX}
                y1={PAD.t}
                y2={baseY}
                stroke="var(--foreground)"
                stroke-opacity={0.35}
                stroke-width={1}
                stroke-dasharray="3 2"
              />
              {activePoint.ok ? (
                activePoint.val !== null ? (
                  <circle cx={syncX} cy={yOf(activePoint.val)} r={3.8} fill={color} stroke="var(--card)" stroke-width={1.6} />
                ) : (
                  <circle cx={syncX} cy={baseY - 6} r={3.5} fill="var(--online)" stroke="var(--card)" stroke-width={1.5} />
                )
              ) : (
                <circle cx={syncX} cy={baseY - 6} r={4} fill="var(--danger)" fill-opacity={0.25} stroke="var(--danger)" stroke-width={1.4} />
              )}
            </>
          )}
        </svg>
      </div>
    </div>
  )
}
