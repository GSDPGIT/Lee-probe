import { useEffect, useMemo, useRef, useState } from "preact/hooks"
import type { ComponentChildren } from "preact"
import type { MetricPoint, PingPoint } from "@/lib/api"
import { cn } from "@/lib/cn"
import { bytes, rate } from "@/lib/format"
import {
  axisBytes,
  axisTop,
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
 * Fritsch-Carlson Monotone Cubic Hermite Spline -> SVG path (same math as Recharts `type="monotone"` / Nezha 1.0).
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

  // Clamp tangents to prevent any overshoot (Fritsch-Carlson condition)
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

/** Build SVG smooth curve & closed area paths while breaking cleanly across `gap` markers or nulls. */
function buildSeriesGeometry<T extends { ts: number; gap?: boolean }>(
  rows: T[],
  xOf: (ts: number) => number,
  yOf: (row: T) => number | null,
  baselineY: number,
  smoothCurve = true,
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
      flush()
      continue
    }
    const y = yOf(r)
    if (y === null || !Number.isFinite(y)) {
      flush()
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
      flush()
      continue
    }
    const b = bandOf(r)
    if (!b || !Number.isFinite(b[0]) || !Number.isFinite(b[1])) {
      flush()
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

type PreparedMetric = MetricPoint & {
  ts: number
  rxLift: number
  txLift: number
  rxMaxLift: number
  txMaxLift: number
  drLift: number
  dwLift: number
}

/**
 * 4 synchronized resource time-series charts with global `syncTs` crosshair linkage:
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
}: {
  points: MetricPoint[]
  hours: number
  memTotal: number
  diskTotal: number
  compact?: boolean
}) {
  const [measureRef, panelW] = useElementWidth(compact ? 380 : 520)
  const [syncTs, setSyncTs] = useState<number | null>(null)
  const [activeChart, setActiveChart] = useState<string | null>(null)

  const hasDiskIo = useMemo(
    () => points.some((p) => (p.disk_read ?? 0) > 0 || (p.disk_write ?? 0) > 0),
    [points],
  )
  const [diskMode, setDiskMode] = useState<"io" | "usage">("io")
  const effectiveDiskMode = hasDiskIo ? diskMode : "usage"

  const rows = useMemo<PreparedMetric[]>(() => {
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
  }, [points])

  const gapped = useMemo(() => withGaps(rows), [rows])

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
  const xTicks = useMemo(() => timeTicks(minTs, maxTs, panelW < 420 ? 4 : 6), [minTs, maxTs, panelW])
  const fmtX = useMemo(() => tickClock(xTicks, hours), [xTicks, hours])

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

  const handlePointer = (chartKey: string, e: PointerEvent) => {
    const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect()
    const scaleX = panelW / Math.max(rect.width, 1)
    const relX = (e.clientX - rect.left) * scaleX - PAD.l
    const ratio = Math.min(1, Math.max(0, relX / plotW))
    const near = nearestTimestamp(rows, minTs + ratio * spanTs)
    setSyncTs(near ? near.ts : null)
    setActiveChart(chartKey)
  }

  const clearPointer = () => {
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
      main: buildSeriesGeometry(gapped, xOf, (r) => ("cpu" in r ? yLinear(r.cpu, top) : null), baseY),
      steal: buildSeriesGeometry(
        gapped,
        xOf,
        (r) => ("cpu" in r && (r.cpu_steal ?? 0) > 0 ? yLinear(r.cpu_steal!, top) : null),
        baseY,
      ),
      band: buildBandPath(gapped, xOf, (r) =>
        "cpu" in r && r.cpu_max !== undefined ? [yLinear(r.cpu, top), yLinear(r.cpu_max, top)] : null,
      ),
    }
  }, [gapped, axes.cpu.top, plotW, minTs, spanTs])

  const memGeo = useMemo(() => {
    const top = axes.mem.top
    return {
      main: buildSeriesGeometry(gapped, xOf, (r) => ("mem_used" in r ? yLinear(r.mem_used, top) : null), baseY),
      swap: buildSeriesGeometry(
        gapped,
        xOf,
        (r) => ("mem_used" in r && (r.swap_used ?? 0) > 0 ? yLinear(r.swap_used!, top) : null),
        baseY,
      ),
    }
  }, [gapped, axes.mem.top, plotW, minTs, spanTs])

  const netGeo = useMemo(() => {
    const dom = axes.net.domain
    return {
      rx: buildSeriesGeometry(gapped, xOf, (r) => ("rxLift" in r ? yLog(r.rxLift, dom) : null), baseY),
      tx: buildSeriesGeometry(gapped, xOf, (r) => ("txLift" in r ? yLog(r.txLift, dom) : null), baseY),
      rxBand: buildBandPath(gapped, xOf, (r) =>
        "rxLift" in r ? [yLog(r.rxLift, dom), yLog(r.rxMaxLift, dom)] : null,
      ),
      txBand: buildBandPath(gapped, xOf, (r) =>
        "txLift" in r ? [yLog(r.txLift, dom), yLog(r.txMaxLift, dom)] : null,
      ),
    }
  }, [gapped, axes.net.domain, plotW, minTs, spanTs])

  const diskGeo = useMemo(() => {
    if (effectiveDiskMode === "io") {
      const dom = axes.io.domain
      return {
        mode: "io" as const,
        read: buildSeriesGeometry(gapped, xOf, (r) => ("drLift" in r ? yLog(r.drLift, dom) : null), baseY),
        write: buildSeriesGeometry(gapped, xOf, (r) => ("dwLift" in r ? yLog(r.dwLift, dom) : null), baseY),
      }
    }
    const top = axes.disk.top
    return {
      mode: "usage" as const,
      used: buildSeriesGeometry(gapped, xOf, (r) => ("disk_used" in r ? yLinear(r.disk_used, top) : null), baseY),
    }
  }, [gapped, effectiveDiskMode, axes.io.domain, axes.disk.top, plotW, minTs, spanTs])

  const syncX = activeRow ? xOf(activeRow.ts) : null

  return (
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
        onPointerMove={(e) => handlePointer("cpu", e)}
        onPointerLeave={clearPointer}
      >
        <defs>
          <linearGradient id="grad-cpu" x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="oklch(0.62 0.19 258)" stop-opacity="0.28" />
            <stop offset="100%" stop-color="oklch(0.62 0.19 258)" stop-opacity="0" />
          </linearGradient>
        </defs>
        {cpuGeo.band && <path d={cpuGeo.band} fill="oklch(0.62 0.19 258 / 0.14)" />}
        {cpuGeo.main.area && <path d={cpuGeo.main.area} fill="url(#grad-cpu)" />}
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
        tooltip={
          activeChart === "mem" && activeRow
            ? [
                { color: "oklch(0.64 0.19 295)", label: "已用内存", val: bytes(activeRow.mem_used) },
                ...(activeRow.swap_used ? [{ color: "oklch(0.68 0.14 210)", label: "交换分区", val: bytes(activeRow.swap_used) }] : []),
              ]
            : null
        }
        activeTs={activeRow?.ts}
        onPointerMove={(e) => handlePointer("mem", e)}
        onPointerLeave={clearPointer}
      >
        <defs>
          <linearGradient id="grad-mem" x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="oklch(0.64 0.19 295)" stop-opacity="0.28" />
            <stop offset="100%" stop-color="oklch(0.64 0.19 295)" stop-opacity="0" />
          </linearGradient>
        </defs>
        {memGeo.main.area && <path d={memGeo.main.area} fill="url(#grad-mem)" />}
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
        onPointerMove={(e) => handlePointer("net", e)}
        onPointerLeave={clearPointer}
      >
        <defs>
          <linearGradient id="grad-rx" x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="oklch(0.68 0.17 160)" stop-opacity="0.22" />
            <stop offset="100%" stop-color="oklch(0.68 0.17 160)" stop-opacity="0" />
          </linearGradient>
          <linearGradient id="grad-tx" x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="oklch(0.62 0.19 255)" stop-opacity="0.20" />
            <stop offset="100%" stop-color="oklch(0.62 0.19 255)" stop-opacity="0" />
          </linearGradient>
        </defs>
        {netGeo.rxBand && <path d={netGeo.rxBand} fill="oklch(0.68 0.17 160 / 0.14)" stroke="oklch(0.68 0.17 160 / 0.45)" stroke-width={0.8} stroke-dasharray="2 2" />}
        {netGeo.txBand && <path d={netGeo.txBand} fill="oklch(0.62 0.19 255 / 0.14)" stroke="oklch(0.62 0.19 255 / 0.45)" stroke-width={0.8} stroke-dasharray="2 2" />}
        {netGeo.rx.area && <path d={netGeo.rx.area} fill="url(#grad-rx)" />}
        {netGeo.tx.area && <path d={netGeo.tx.area} fill="url(#grad-tx)" />}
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
        onPointerMove={(e) => handlePointer("disk", e)}
        onPointerLeave={clearPointer}
      >
        <defs>
          <linearGradient id="grad-disk" x1="0" y1={PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="oklch(0.66 0.16 205)" stop-opacity="0.26" />
            <stop offset="100%" stop-color="oklch(0.66 0.16 205)" stop-opacity="0" />
          </linearGradient>
        </defs>
        {diskGeo.mode === "io" ? (
          <>
            {diskGeo.read.area && <path d={diskGeo.read.area} fill="url(#grad-disk)" />}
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
            {diskGeo.used.area && <path d={diskGeo.used.area} fill="url(#grad-disk)" />}
            {diskGeo.used.line && <path d={diskGeo.used.line} fill="none" stroke="oklch(0.66 0.16 205)" stroke-width={1.65} />}
            {activeRow && syncX !== null && (
              <circle cx={syncX} cy={yLinear(activeRow.disk_used, axes.disk.top)} r={3.5} fill="oklch(0.66 0.16 205)" stroke="var(--card)" stroke-width={1.5} />
            )}
          </>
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
  tooltip,
  activeTs,
  onPointerMove,
  onPointerLeave,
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
  tooltip: { color: string; label: string; val: string }[] | null
  activeTs?: number
  onPointerMove: (e: PointerEvent) => void
  onPointerLeave: () => void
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
        {tooltip && syncX !== null && activeTs !== undefined && (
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
          className="block w-full touch-pan-y overflow-hidden"
          onPointerMove={onPointerMove}
          onPointerLeave={onPointerLeave}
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
 * Multi-carrier & service latency chart with:
 * - OKLCH 8-color semantic palette
 * - Hampel outlier despike toggle
 * - Coral-red translucent bottom packet-loss bars
 * - Clickable legend toggles & hover spotlight highlighting
 */
export function LatencyChart({
  ping,
  probes,
  loss,
  hours,
  compact = false,
  embedded = false,
  headerExtra,
}: {
  ping: PingPoint[]
  probes: Record<string, string>
  loss?: Record<string, number>
  hours: number
  compact?: boolean
  embedded?: boolean
  headerExtra?: ComponentChildren
}) {
  const [boxRef, width] = useElementWidth(compact ? 640 : 760)
  const [smooth, setSmooth] = useState(true)
  const [hidden, setHidden] = useState<number[]>([])
  const [hoveredId, setHoveredId] = useState<number | null>(null)
  const [hoverTs, setHoverTs] = useState<number | null>(null)

  const seriesList = useMemo(() => {
    const ids = [...new Set(ping.map((p) => p.task_id))]
    const carrierCount = { ct: 0, cu: 0, cm: 0 }
    return ids
      .map((id, index) => {
        const name = probes[id] ?? `探测 ${id}`
        let ordinal = index
        if (/电信|telecom|\bct\b|cn2/i.test(name)) ordinal = carrierCount.ct++
        else if (/联通|unicom|\bcu\b|9929/i.test(name)) ordinal = carrierCount.cu++
        else if (/移动|mobile|\bcm\b|cmi/i.test(name)) ordinal = carrierCount.cm++

        const rawPoints = ping.filter((p) => p.task_id === id).sort((a, b) => a.ts - b.ts)
        const win = despikeWindow(rawPoints)
        const smoothedLat = despike(rawPoints.map((p) => p.latency), win)
        const loSmoothed = despike(rawPoints.map((p) => p.band?.[0] ?? p.latency), win)
        const hiSmoothed = despike(rawPoints.map((p) => p.band?.[1] ?? p.latency), win)
        // Compute mean RFC-style consecutive round-trip jitter (ms)
        let jitterSum = 0
        let jitterCount = 0
        let prevValid: number | null = null
        for (const p of rawPoints) {
          if (p.latency !== null && p.latency >= 0) {
            if (prevValid !== null) {
              jitterSum += Math.abs(p.latency - prevValid)
              jitterCount++
            }
            prevValid = p.latency
          }
        }
        const avgJitter = jitterCount > 0 ? jitterSum / jitterCount : null

        return {
          id,
          name,
          color: probeColor(name, index, ordinal),
          windowLoss: loss?.[id] ?? 0,
          avgJitter,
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
  }, [ping, probes, loss])

  const visibleSeries = useMemo(
    () => seriesList.filter((s) => !hidden.includes(s.id)),
    [seriesList, hidden],
  )

  const timeline = useMemo(() => {
    const map = new Map<
      number,
      { ts: number; maxLoss: number; values: Record<number, { ms: number | null; loss: number }> }
    >()
    for (const s of visibleSeries) {
      for (const p of s.points) {
        let entry = map.get(p.ts)
        if (!entry) {
          entry = { ts: p.ts, maxLoss: 0, values: {} }
          map.set(p.ts, entry)
        }
        const ms = smooth ? p.smooth : p.raw
        entry.values[s.id] = { ms, loss: p.loss }
        if (p.loss > entry.maxLoss) entry.maxLoss = p.loss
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

  const yScale = useMemo(() => {
    let lo = Infinity
    let hi = -Infinity
    const singleSpotlight = visibleSeries.length === 1 ? visibleSeries[0].id : hoveredId
    for (const s of visibleSeries) {
      for (const p of s.points) {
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

  const xTicks = useMemo(() => timeTicks(minTs, maxTs, width < 480 ? 4 : 7), [minTs, maxTs, width])
  const fmtX = useMemo(() => tickClock(xTicks, hours), [xTicks, hours])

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
      const gapped = withGaps(s.points)
      const geo = buildSeriesGeometry(
        gapped,
        xOf,
        (r) => ("raw" in r ? ((smooth ? r.smooth : r.raw) !== null ? yOf((smooth ? r.smooth : r.raw)!) : null) : null),
        baseY,
        smooth,
      )
      const band =
        s.id === spotlight
          ? buildBandPath(gapped, xOf, (r) => {
              if (!("raw" in r)) return null
              const b = smooth ? r.smoothBand : r.rawBand
              return b ? [yOf(b[0]), yOf(b[1])] : null
            })
          : ""
      return { ...s, geo, band }
    })
  }, [visibleSeries, smooth, hoveredId, plotW, yScale, minTs, spanTs])

  if (seriesList.length === 0) {
    return (
      <div className={cn(embedded ? "rounded-lg border border-border/60 bg-card/60 py-8" : "surface py-12", "text-center text-sm text-muted-foreground")}>
        当前时间窗口内暂无延迟探测数据
      </div>
    )
  }

  return (
    <div className={cn(embedded ? "rounded-lg border border-border/70 bg-card/85 p-3" : "surface p-4")}>
      <div className={cn("flex flex-wrap items-center justify-between gap-2", compact ? "mb-2" : "mb-3")}>
        <div>
          <h4 className="text-xs font-semibold text-foreground">多线路 TCP / HTTP 延迟与丢包监测</h4>
          {!compact && (
            <p className="text-[11px] text-muted-foreground">
              悬停底部图例可聚光灯高亮单条线路 · 底部珊瑚红柱表示时段丢包率
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {headerExtra}
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border bg-muted/50 px-2.5 py-1 text-xs font-medium text-foreground select-none hover:bg-muted">
            <input
              type="checkbox"
              checked={smooth}
              onChange={(e) => setSmooth((e.target as HTMLInputElement).checked)}
              className="accent-brand"
            />
            丝滑曲线平滑
          </label>
        </div>
      </div>

      <div ref={boxRef} className="relative w-full select-none">
        {visibleSeries.length === 0 ? (
          <div className={cn("grid place-items-center text-sm text-muted-foreground", compact ? "h-[206px]" : "h-[278px]")}>
            请在下方点击开启至少一条探测线路
          </div>
        ) : (
          <>
            {activePoint && syncX !== null && (
              <div
                style={flipTooltip ? { left: `${PAD.l + 10}px` } : { right: `${PAD.r + 10}px` }}
                className="pointer-events-none absolute top-2 z-10 min-w-44 rounded-lg border bg-popover/95 px-3 py-2 text-[11px] shadow-lg backdrop-blur-xs"
              >
                <div className="tnum mb-1.5 font-medium text-muted-foreground">{FULL_TIME.format(activePoint.ts)}</div>
                <div className="space-y-1">
                  {visibleSeries.map((s) => {
                    const cell = activePoint.values[s.id]
                    return (
                      <div key={s.id} className="tnum flex items-center justify-between gap-3">
                        <span className="inline-flex items-center gap-1.5 text-foreground/85">
                          <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} />
                          {s.name}
                        </span>
                        <span className="font-semibold text-foreground">
                          {cell?.ms != null ? `${Math.round(cell.ms)} ms` : "超时"}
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
              className={cn("block w-full touch-pan-y overflow-hidden", compact ? "h-[206px]" : "h-[278px]")}
              onPointerMove={(e) => {
                const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect()
                const scaleX = width / Math.max(rect.width, 1)
                const relX = (e.clientX - rect.left) * scaleX - PAD.l
                const ratio = Math.min(1, Math.max(0, relX / plotW))
                const near = nearestTimestamp(timeline, minTs + ratio * spanTs)
                setHoverTs(near ? near.ts : null)
              }}
              onPointerLeave={() => setHoverTs(null)}
            >
              <defs>
                {geometries.map((s) => (
                  <linearGradient
                    key={s.id}
                    id={`grad-probe-${s.id}`}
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

              {/* Latency bands, gradient fills & curves with hover spotlight */}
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
                    {highlighted && s.geo.area && <path d={s.geo.area} fill={`url(#grad-probe-${s.id})`} />}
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
                  </g>
                )
              })}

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

      {/* Interactive Probe Legend Pills */}
      <div className="mt-3 flex flex-wrap items-center justify-center gap-2 border-t pt-3">
        {seriesList.map((s) => {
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
              {s.avgJitter !== null && (
                <span className="tnum text-[10px] text-muted-foreground" title="窗口平均往返抖动 (Jitter)">
                  ±{Math.round(s.avgJitter)}ms
                </span>
              )}
              {s.windowLoss > 0 && (
                <span className="tnum rounded bg-danger/12 px-1 py-px text-[10px] font-medium text-danger">
                  丢 {s.windowLoss < 1 ? "<1" : s.windowLoss.toFixed(1)}%
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}
