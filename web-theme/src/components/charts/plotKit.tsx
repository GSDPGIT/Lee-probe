import type { ComponentChildren, RefObject } from "preact"
import { useEffect, useRef, useState } from "preact/hooks"
import { clampZoomRange } from "@/lib/chartMath"

export const PLOT_PAD = { l: 62, r: 14, t: 12, b: 24 } as const
export const MIN_ZOOM_DRAG_PX = 12

export const PROBE_PALETTE = [
  "oklch(0.60 0.20 255)",
  "oklch(0.70 0.18 52)",
  "oklch(0.65 0.17 156)",
  "oklch(0.62 0.21 300)",
  "oklch(0.65 0.20 352)",
  "oklch(0.68 0.15 202)",
  "oklch(0.74 0.17 86)",
  "oklch(0.58 0.19 278)",
  "oklch(0.64 0.16 132)",
  "oklch(0.66 0.18 28)",
  "oklch(0.64 0.15 180)",
  "oklch(0.66 0.20 326)",
]

const CARRIER_RULES: readonly [RegExp, readonly string[]][] = [
  [/电信|telecom|\bct\b|cn2/i, ["oklch(0.60 0.20 255)", "oklch(0.66 0.16 218)", "oklch(0.56 0.19 276)", "oklch(0.68 0.14 198)"]],
  [/联通|unicom|\bcu\b|9929/i, ["oklch(0.70 0.18 52)", "oklch(0.65 0.19 28)", "oklch(0.75 0.16 84)", "oklch(0.64 0.20 352)"]],
  [
    /移动|mobile|\bcm\b|cmi/i,
    [
      "oklch(0.64 0.17 156)",
      "oklch(0.66 0.15 184)",
      "oklch(0.62 0.20 302)",
      "oklch(0.65 0.19 348)",
      "oklch(0.66 0.16 126)",
      "oklch(0.68 0.16 205)",
      "oklch(0.64 0.19 326)",
    ],
  ],
]

export function probeColor(name: string, index: number, carrierOrdinal = index): string {
  for (const [rx, colors] of CARRIER_RULES) {
    if (rx.test(name)) return colors[carrierOrdinal % colors.length]
  }
  return PROBE_PALETTE[index % PROBE_PALETTE.length]
}

export const TIME_SHORT = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})

export const TIME_FULL = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
})

export function formatMs(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—"
  return v >= 100 ? `${Math.round(v)} ms` : `${v.toFixed(1)} ms`
}

export function formatRange(lo: number, hi: number): string {
  return lo && hi && hi > lo ? `${TIME_SHORT.format(lo)} - ${TIME_SHORT.format(hi)}` : ""
}

export function useContainerWidth(fallback = 520) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(fallback)

  useEffect(() => {
    const node = ref.current
    if (!node) return
    const sync = () => {
      if (node.clientWidth > 40) setWidth(node.clientWidth)
    }
    sync()
    const obs = new ResizeObserver(sync)
    obs.observe(node)
    return () => obs.disconnect()
  }, [])

  return [ref, width] as const
}

export function findNearest<T extends { ts: number }>(rows: T[], target: number): T | null {
  const len = rows.length
  if (!len) return null
  let left = 0
  let right = len - 1
  while (left < right) {
    const mid = (left + right) >>> 1
    if (rows[mid].ts < target) left = mid + 1
    else right = mid
  }
  const next = rows[left]
  const prev = left > 0 ? rows[left - 1] : next
  const pick = Math.abs(next.ts - target) <= Math.abs(prev.ts - target) ? next : prev
  const maxDrift = Math.max(rows[len - 1].ts - rows[0].ts, 60_000) * 0.08
  return Math.abs(pick.ts - target) <= maxDrift ? pick : null
}

type Pt = { x: number; y: number }

const fmtPt = (p: Pt) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`

function hermitePath(pts: Pt[], smooth: boolean): string {
  const n = pts.length
  if (!n) return ""
  if (n === 1) return `M${fmtPt(pts[0])}`
  if (!smooth || n === 2) {
    let out = `M${fmtPt(pts[0])}`
    for (let i = 1; i < n; i++) out += `L${fmtPt(pts[i])}`
    return out
  }

  const dx = new Float64Array(n - 1)
  const sec = new Float64Array(n - 1)
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1].x - pts[i].x
    sec[i] = dx[i] > 1e-6 ? (pts[i + 1].y - pts[i].y) / dx[i] : 0
  }

  const tan = new Float64Array(n)
  tan[0] = sec[0]
  tan[n - 1] = sec[n - 2]
  for (let i = 1; i < n - 1; i++) {
    const a = sec[i - 1]
    const b = sec[i]
    if (a * b > 0) {
      const wA = 2 * dx[i] + dx[i - 1]
      const wB = dx[i] + 2 * dx[i - 1]
      tan[i] = (wA + wB) / (wA / a + wB / b)
    }
  }

  for (let i = 0; i < n - 1; i++) {
    const s = sec[i]
    if (Math.abs(s) < 1e-9) {
      tan[i] = 0
      tan[i + 1] = 0
      continue
    }
    const alpha = tan[i] / s
    const beta = tan[i + 1] / s
    const sq = alpha * alpha + beta * beta
    if (sq > 9) {
      const k = 3 / Math.sqrt(sq)
      tan[i] = k * alpha * s
      tan[i + 1] = k * beta * s
    }
  }

  let d = `M${fmtPt(pts[0])}`
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3
    const p0 = pts[i]
    const p1 = pts[i + 1]
    d += `C${(p0.x + h).toFixed(1)},${(p0.y + tan[i] * h).toFixed(1)} ${(p1.x - h).toFixed(1)},${(p1.y - tan[i + 1] * h).toFixed(1)} ${fmtPt(p1)}`
  }
  return d
}

export interface SeriesGeometry {
  line: string
  area: string
  dots: Pt[]
}

export function buildCurveAndArea<T extends { ts: number; gap?: boolean }>(
  rows: T[],
  xOf: (ts: number) => number,
  yOf: (row: T) => number | null,
  baseY: number,
  smooth = true,
  bridgeGaps = false,
): SeriesGeometry {
  let line = ""
  let area = ""
  const dots: Pt[] = []
  let run: Pt[] = []

  const commit = () => {
    if (!run.length) return
    if (run.length === 1) {
      dots.push(run[0])
    } else {
      const seg = hermitePath(run, smooth)
      line += seg
      const head = run[0]
      const tail = run[run.length - 1]
      area += `${seg}L${tail.x.toFixed(1)},${baseY.toFixed(1)}L${head.x.toFixed(1)},${baseY.toFixed(1)}Z`
    }
    run = []
  }

  for (const row of rows) {
    if (row.gap) {
      if (!bridgeGaps) commit()
      continue
    }
    const y = yOf(row)
    if (y === null || !Number.isFinite(y)) {
      if (!bridgeGaps) commit()
      continue
    }
    run.push({ x: xOf(row.ts), y })
  }
  commit()
  return { line, area, dots }
}

export function buildBand<T extends { ts: number; gap?: boolean }>(
  rows: T[],
  xOf: (ts: number) => number,
  rangeOf: (row: T) => [number, number] | null,
  bridgeGaps = false,
): string {
  let out = ""
  let run: { x: number; lo: number; hi: number }[] = []

  const commit = () => {
    if (run.length >= 2) {
      let upper = ""
      for (let i = 0; i < run.length; i++) {
        upper += `${i === 0 ? "M" : "L"}${run[i].x.toFixed(1)},${run[i].hi.toFixed(1)}`
      }
      let lower = ""
      for (let i = run.length - 1; i >= 0; i--) {
        lower += `L${run[i].x.toFixed(1)},${run[i].lo.toFixed(1)}`
      }
      out += `${upper}${lower}Z`
    }
    run = []
  }

  for (const row of rows) {
    if (row.gap) {
      if (!bridgeGaps) commit()
      continue
    }
    const pair = rangeOf(row)
    if (!pair || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1])) {
      if (!bridgeGaps) commit()
      continue
    }
    run.push({ x: xOf(row.ts), lo: pair[0], hi: pair[1] })
  }
  commit()
  return out
}

export function svgXOf(ev: PointerEvent, svgWidth: number): number {
  const box = (ev.currentTarget as SVGSVGElement).getBoundingClientRect()
  const raw = ((ev.clientX - box.left) * svgWidth) / Math.max(box.width, 1)
  return Math.max(PLOT_PAD.l, Math.min(svgWidth - PLOT_PAD.r, raw))
}

export function linearY(value: number, top: number, baseY: number, plotH: number): number {
  const frac = Math.max(0, Math.min(1, value / Math.max(top, 1e-9)))
  return baseY - frac * plotH
}

export function logY(value: number, domain: [number, number], baseY: number, plotH: number): number {
  const lo = Math.log10(domain[0])
  const hi = Math.log10(domain[1])
  const clamped = Math.max(domain[0], Math.min(domain[1], value))
  return baseY - ((Math.log10(clamped) - lo) / Math.max(hi - lo, 1e-6)) * plotH
}

export function AreaGradient({
  id,
  color,
  topOpacity = 0.24,
  baseY,
}: {
  id: string
  color: string
  topOpacity?: number
  baseY: number
}) {
  return (
    <linearGradient id={id} x1="0" y1={PLOT_PAD.t} x2="0" y2={baseY} gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color={color} stop-opacity={String(topOpacity)} />
      <stop offset="100%" stop-color={color} stop-opacity="0" />
    </linearGradient>
  )
}

export function PlotAxes({
  width,
  height,
  xTicks,
  fmtX,
  xOf,
  yTicks,
}: {
  width: number
  height: number
  xTicks: number[]
  fmtX: (ms: number) => string
  xOf: (ts: number) => number
  yTicks: { y: number; label: string }[]
}) {
  return (
    <>
      {yTicks.map((tick, idx) => (
        <g key={idx}>
          <line
            x1={PLOT_PAD.l}
            x2={width - PLOT_PAD.r}
            y1={tick.y}
            y2={tick.y}
            stroke="var(--border)"
            stroke-dasharray={idx === 0 ? undefined : "3 3"}
          />
          <text
            x={PLOT_PAD.l - 8}
            y={tick.y + 3.5}
            text-anchor="end"
            className="tnum fill-muted-foreground text-[10px]"
          >
            {tick.label}
          </text>
        </g>
      ))}
      {xTicks.map((ts) => {
        const x = xOf(ts)
        if (x < PLOT_PAD.l + 18 || x > width - PLOT_PAD.r - 18) return null
        return (
          <text
            key={ts}
            x={x}
            y={height - 5}
            text-anchor="middle"
            className="tnum fill-muted-foreground text-[10px]"
          >
            {fmtX(ts)}
          </text>
        )
      })}
    </>
  )
}

export function PlotOverlays({
  dragRect,
  syncX,
  baseY,
}: {
  dragRect?: { x: number; w: number } | null
  syncX: number | null
  baseY: number
}) {
  return (
    <>
      {dragRect && dragRect.w >= 2 && (
        <rect
          x={dragRect.x}
          y={PLOT_PAD.t}
          width={dragRect.w}
          height={baseY - PLOT_PAD.t}
          fill="var(--brand)"
          fill-opacity={0.16}
          stroke="var(--brand)"
          stroke-opacity={0.65}
          stroke-width={1}
        />
      )}
      {syncX !== null && (
        <line
          x1={syncX}
          x2={syncX}
          y1={PLOT_PAD.t}
          y2={baseY}
          stroke="var(--foreground)"
          stroke-opacity={0.35}
          stroke-width={1}
          stroke-dasharray="3 2"
        />
      )}
    </>
  )
}

export interface TooltipEntry {
  color: string
  label: string
  val: string
}

export function SyncChartCard({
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
  measureRef?: RefObject<HTMLDivElement>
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
  tooltip: TooltipEntry[] | null
  activeTs?: number
  onPointerDown?: (e: PointerEvent) => void
  onPointerMove: (e: PointerEvent) => void
  onPointerUp?: () => void
  onPointerLeave: () => void
  onDblClick?: () => void
  children: ComponentChildren
}) {
  const baseY = height - PLOT_PAD.b
  const flipLeft = syncX !== null && syncX > panelW * 0.56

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
            style={flipLeft ? { left: `${PLOT_PAD.l + 8}px` } : { right: `${PLOT_PAD.r + 8}px` }}
            className="pointer-events-none absolute top-1.5 z-10 rounded-lg border bg-popover/95 px-2.5 py-1.5 text-[11px] shadow-md backdrop-blur-xs"
          >
            <div className="tnum mb-1 font-medium text-muted-foreground">{TIME_SHORT.format(activeTs)}</div>
            <div className="space-y-0.5">
              {tooltip.map((entry) => (
                <div key={entry.label} className="tnum flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <span className="size-2 rounded-full" style={{ backgroundColor: entry.color }} />
                    {entry.label}
                  </span>
                  <span className="font-semibold text-foreground">{entry.val}</span>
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
          <PlotAxes width={panelW} height={height} xTicks={xTicks} fmtX={fmtX} xOf={xOf} yTicks={yTicks} />
          {children}
          <PlotOverlays dragRect={dragRect} syncX={syncX} baseY={baseY} />
        </svg>
      </div>
    </div>
  )
}

export function useMultiPanelDrag<T extends { ts: number }>(
  rows: T[],
  panelW: number,
  minTs: number,
  maxTs: number,
  tsOfX: (x: number) => number,
  setSyncTs: (ts: number | null) => void,
  setZoomRange: (range: [number, number] | null) => void,
) {
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [drag, setDrag] = useState<{ key: string; a: number; b: number } | null>(null)

  const onDown = (key: string, ev: PointerEvent) => {
    if (ev.button !== 0 || rows.length < 3) return
    const x = svgXOf(ev, panelW)
    setDrag({ key, a: x, b: x })
  }

  const onMove = (key: string, ev: PointerEvent) => {
    const x = svgXOf(ev, panelW)
    if (drag && drag.key === key) setDrag((prev) => (prev ? { ...prev, b: x } : null))
    const hit = findNearest(rows, tsOfX(x))
    setSyncTs(hit ? hit.ts : null)
    setActiveKey(key)
  }

  const onUp = () => {
    if (!drag) return
    if (Math.abs(drag.b - drag.a) >= MIN_ZOOM_DRAG_PX) {
      const range = clampZoomRange(tsOfX(drag.a), tsOfX(drag.b), minTs, maxTs)
      if (range) setZoomRange(range)
    }
    setDrag(null)
  }

  const onLeave = () => {
    setDrag(null)
    setSyncTs(null)
    setActiveKey(null)
  }

  const rectOf = (key: string) =>
    drag && drag.key === key ? { x: Math.min(drag.a, drag.b), w: Math.abs(drag.b - drag.a) } : null

  return { activeKey, onDown, onMove, onUp, onLeave, rectOf }
}
