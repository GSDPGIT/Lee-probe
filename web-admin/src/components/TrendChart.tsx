import { useId, useMemo, useState, type ReactNode } from "react"

export interface SeriesSpec {
  label: string
  color: string
  fill?: boolean
  values: (number | null)[]
}

const VIEW_W = 600
const VIEW_H = 140
const PAD_Y = 10
const PLOT_H = VIEW_H - PAD_Y * 2

function stampLabel(epochSec: number, hours: number): string {
  const d = new Date(epochSec * 1000)
  const p = (n: number) => String(n).padStart(2, "0")
  const hhmm = `${p(d.getHours())}:${p(d.getMinutes())}`
  return hours <= 24 ? hhmm : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hhmm}`
}

function nearestIndex(ts: number[], target: number): number {
  let lo = 0
  let hi = ts.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (ts[mid] < target) lo = mid + 1
    else hi = mid
  }
  if (lo > 0 && Math.abs(ts[lo - 1] - target) < Math.abs(ts[lo] - target)) return lo - 1
  return lo
}

export function TrendChart({
  title,
  subtitle,
  timestamps,
  series,
  hours,
  fixedMax,
  formatValue,
  emptyText = "暂无该时段历史采样",
}: {
  title: string
  subtitle?: ReactNode
  timestamps: number[]
  series: SeriesSpec[]
  hours: number
  fixedMax?: number
  formatValue: (v: number) => string
  emptyText?: string
}) {
  const gradPrefix = useId().replace(/:/g, "")
  const [cursorIdx, setCursorIdx] = useState<number | null>(null)

  const layout = useMemo(() => {
    if (!timestamps.length) return null
    let peak = fixedMax ?? 0
    let anyValid = false
    for (const s of series) {
      for (const v of s.values) {
        if (v !== null && Number.isFinite(v)) {
          anyValid = true
          if (fixedMax === undefined && v > peak) peak = v
        }
      }
    }
    if (!anyValid) return null

    const t0 = timestamps[0]
    const tSpan = Math.max(60, timestamps[timestamps.length - 1] - t0)
    const ceiling = peak > 0 ? (fixedMax ?? peak * 1.12) : 100
    const gapSec = Math.max(600, (hours * 3600) / 36)
    const baseY = PAD_Y + PLOT_H

    const xOf = (ts: number, i: number) =>
      timestamps.length === 1 ? VIEW_W / 2 : ((ts - t0) / tSpan) * VIEW_W || (i / (timestamps.length - 1)) * VIEW_W
    const yOf = (val: number) => baseY - Math.max(0, Math.min(1, val / ceiling)) * PLOT_H

    const shapes = series.map((spec) => {
      const strokes: string[] = []
      const fills: string[] = []
      let run: [number, number][] = []

      const seal = () => {
        if (!run.length) return
        if (run.length === 1) {
          const [x, y] = run[0]
          strokes.push(`M ${(x - 1).toFixed(1)} ${y.toFixed(1)} L ${(x + 1).toFixed(1)} ${y.toFixed(1)}`)
        } else {
          const d = run.map(([x, y], k) => `${k ? "L" : "M"} ${x.toFixed(1)} ${y.toFixed(1)}`).join(" ")
          strokes.push(d)
          if (spec.fill) {
            fills.push(`${d} L ${run[run.length - 1][0].toFixed(1)} ${baseY.toFixed(1)} L ${run[0][0].toFixed(1)} ${baseY.toFixed(1)} Z`)
          }
        }
        run = []
      }

      for (let i = 0; i < timestamps.length; i++) {
        const val = spec.values[i]
        if (val === null || !Number.isFinite(val) || val < 0) {
          seal()
          continue
        }
        if (run.length && i > 0 && timestamps[i] - timestamps[i - 1] > gapSec) seal()
        run.push([xOf(timestamps[i], i), yOf(val)])
      }
      seal()
      return { ...spec, stroke: strokes.join(" "), area: fills.join(" ") }
    })

    return { ceiling, shapes, xOf, yOf }
  }, [timestamps, series, fixedMax, hours])

  const shownIdx = cursorIdx !== null && cursorIdx < timestamps.length ? cursorIdx : timestamps.length - 1
  const rawPeak = layout ? layout.ceiling / (fixedMax !== undefined ? 1 : 1.12) : 0

  return (
    <div className="rounded-xl border bg-muted/20 p-3.5">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h4 className="text-xs font-medium">{title}</h4>
          {subtitle && <span className="tnum text-[11px] text-muted-foreground">{subtitle}</span>}
        </div>
        {layout && shownIdx >= 0 && (
          <div className="tnum flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
            {cursorIdx !== null && <span className="text-muted-foreground">{stampLabel(timestamps[shownIdx], hours)}</span>}
            {series.map((s) => {
              const v = s.values[shownIdx]
              return (
                <span key={s.label} className="inline-flex items-center gap-1">
                  <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} />
                  <span className="text-muted-foreground">{s.label}</span>
                  <span className="font-medium">{v !== null && v >= 0 ? formatValue(v) : "—"}</span>
                </span>
              )
            })}
          </div>
        )}
      </div>

      {!layout ? (
        <div className="grid h-32 place-items-center text-xs text-muted-foreground">{emptyText}</div>
      ) : (
        <div className="relative select-none">
          <svg
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            preserveAspectRatio="none"
            className="h-32 w-full overflow-visible"
            onPointerMove={(ev) => {
              const box = ev.currentTarget.getBoundingClientRect()
              if (!box.width) return
              const frac = Math.max(0, Math.min(1, (ev.clientX - box.left) / box.width))
              const tTarget = timestamps[0] + frac * (timestamps[timestamps.length - 1] - timestamps[0])
              setCursorIdx(nearestIndex(timestamps, tTarget))
            }}
            onPointerLeave={() => setCursorIdx(null)}
          >
            <defs>
              {layout.shapes.map((s, idx) =>
                s.fill ? (
                  <linearGradient key={s.label} id={`${gradPrefix}-g-${idx}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={s.color} stopOpacity="0.24" />
                    <stop offset="100%" stopColor={s.color} stopOpacity="0.01" />
                  </linearGradient>
                ) : null,
              )}
            </defs>

            {[0, 0.5, 1].map((frac) => {
              const y = PAD_Y + PLOT_H * frac
              return (
                <line
                  key={frac}
                  x1={0}
                  x2={VIEW_W}
                  y1={y}
                  y2={y}
                  stroke="currentColor"
                  strokeDasharray={frac === 1 ? undefined : "3 3"}
                  className="text-border"
                  vectorEffect="non-scaling-stroke"
                />
              )
            })}

            {layout.shapes.map((s, idx) => (
              <g key={s.label}>
                {s.fill && s.area && <path d={s.area} fill={`url(#${gradPrefix}-g-${idx})`} />}
                {s.stroke && (
                  <path
                    d={s.stroke}
                    fill="none"
                    stroke={s.color}
                    strokeWidth={1.75}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
              </g>
            ))}

            {cursorIdx !== null && cursorIdx < timestamps.length && (() => {
              const cx = layout.xOf(timestamps[cursorIdx], cursorIdx)
              return (
                <g>
                  <line
                    x1={cx}
                    x2={cx}
                    y1={PAD_Y}
                    y2={PAD_Y + PLOT_H}
                    stroke="currentColor"
                    strokeDasharray="2 2"
                    className="text-muted-foreground/60"
                    vectorEffect="non-scaling-stroke"
                  />
                  {layout.shapes.map((s) => {
                    const val = s.values[cursorIdx]
                    if (val === null || val < 0) return null
                    return (
                      <circle
                        key={s.label}
                        cx={cx}
                        cy={layout.yOf(val)}
                        r={3.5}
                        fill={s.color}
                        stroke="var(--background)"
                        strokeWidth={1.5}
                        vectorEffect="non-scaling-stroke"
                      />
                    )
                  })}
                </g>
              )
            })()}
          </svg>

          <div className="tnum mt-1 flex justify-between text-[10px] text-muted-foreground">
            <span>{stampLabel(timestamps[0], hours)}</span>
            <span>峰值 {formatValue(rawPeak)}</span>
            <span>{stampLabel(timestamps[timestamps.length - 1], hours)}</span>
          </div>
        </div>
      )}
    </div>
  )
}
