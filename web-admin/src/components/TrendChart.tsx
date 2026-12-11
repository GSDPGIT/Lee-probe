import { useId, useMemo, useState } from "react"

function formatChartTime(ts: number, hours: number) {
  const d = new Date(ts * 1000)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  if (hours <= 24) return `${hh}:${mm}`
  const mo = String(d.getMonth() + 1).padStart(2, "0")
  const da = String(d.getDate()).padStart(2, "0")
  return `${mo}-${da} ${hh}:${mm}`
}

export type SeriesSpec = {
  label: string
  color: string
  fill?: boolean
  values: (number | null)[]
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
  subtitle?: React.ReactNode
  timestamps: number[]
  series: SeriesSpec[]
  hours: number
  fixedMax?: number
  formatValue: (v: number) => string
  emptyText?: string
}) {
  const uid = useId().replace(/:/g, "")
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  const W = 600
  const H = 140
  const PAD_TOP = 10
  const PAD_BOTTOM = 10
  const plotH = H - PAD_TOP - PAD_BOTTOM

  const computed = useMemo(() => {
    if (!timestamps.length || !series.some((s) => s.values.some((v) => v !== null && Number.isFinite(v)))) {
      return null
    }
    const minTs = timestamps[0]
    const maxTs = timestamps[timestamps.length - 1]
    const spanTs = Math.max(60, maxTs - minTs)
    let peak = fixedMax ?? 0
    if (fixedMax === undefined) {
      for (const s of series) {
        for (const v of s.values) {
          if (v !== null && Number.isFinite(v) && v > peak) peak = v
        }
      }
    }
    const maxVal = peak > 0 ? (fixedMax ?? peak * 1.12) : 100
    const gapLimit = Math.max(600, (hours * 3600) / 36)

    const xOf = (ts: number, i: number) =>
      timestamps.length === 1 ? W / 2 : ((ts - minTs) / spanTs) * W || (i / (timestamps.length - 1)) * W
    const yOf = (v: number) => PAD_TOP + plotH - Math.max(0, Math.min(1, v / maxVal)) * plotH
    const baseY = PAD_TOP + plotH

    const paths = series.map((s) => {
      const lineParts: string[] = []
      const areaParts: string[] = []
      let seg: { x: number; y: number }[] = []

      const flush = () => {
        if (!seg.length) return
        if (seg.length === 1) {
          const p = seg[0]
          lineParts.push(`M ${(p.x - 1).toFixed(1)} ${p.y.toFixed(1)} L ${(p.x + 1).toFixed(1)} ${p.y.toFixed(1)}`)
        } else {
          const d = seg.map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ")
          lineParts.push(d)
          if (s.fill) {
            areaParts.push(
              `${d} L ${seg[seg.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L ${seg[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`,
            )
          }
        }
        seg = []
      }

      for (let i = 0; i < timestamps.length; i++) {
        const v = s.values[i]
        if (v === null || !Number.isFinite(v) || v < 0) {
          flush()
          continue
        }
        if (seg.length > 0 && i > 0 && timestamps[i] - timestamps[i - 1] > gapLimit) {
          flush()
        }
        seg.push({ x: xOf(timestamps[i], i), y: yOf(v) })
      }
      flush()
      return { ...s, line: lineParts.join(" "), area: areaParts.join(" ") }
    })

    return { maxVal, paths, xOf, yOf }
  }, [timestamps, series, fixedMax, hours, plotH])

  const activeIdx = hoverIdx !== null && hoverIdx < timestamps.length ? hoverIdx : timestamps.length - 1

  return (
    <div className="rounded-xl border bg-muted/20 p-3.5">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h4 className="text-xs font-medium">{title}</h4>
          {subtitle && <span className="tnum text-[11px] text-muted-foreground">{subtitle}</span>}
        </div>
        {computed && activeIdx >= 0 && (
          <div className="tnum flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
            {hoverIdx !== null && (
              <span className="text-muted-foreground">{formatChartTime(timestamps[activeIdx], hours)}</span>
            )}
            {series.map((s) => {
              const val = s.values[activeIdx]
              return (
                <span key={s.label} className="inline-flex items-center gap-1">
                  <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} />
                  <span className="text-muted-foreground">{s.label}</span>
                  <span className="font-medium">{val !== null && val >= 0 ? formatValue(val) : "—"}</span>
                </span>
              )
            })}
          </div>
        )}
      </div>

      {!computed ? (
        <div className="grid h-32 place-items-center text-xs text-muted-foreground">{emptyText}</div>
      ) : (
        <div className="relative select-none">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            className="h-32 w-full overflow-visible"
            onPointerMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              if (!rect.width) return
              const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
              const targetTs = timestamps[0] + ratio * (timestamps[timestamps.length - 1] - timestamps[0])
              let best = 0
              let bestDist = Infinity
              for (let i = 0; i < timestamps.length; i++) {
                const dist = Math.abs(timestamps[i] - targetTs)
                if (dist < bestDist) {
                  bestDist = dist
                  best = i
                }
              }
              setHoverIdx(best)
            }}
            onPointerLeave={() => setHoverIdx(null)}
          >
            <defs>
              {computed.paths.map((p, idx) =>
                p.fill ? (
                  <linearGradient key={p.label} id={`${uid}-g-${idx}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={p.color} stopOpacity="0.24" />
                    <stop offset="100%" stopColor={p.color} stopOpacity="0.01" />
                  </linearGradient>
                ) : null,
              )}
            </defs>

            {[0, 0.5, 1].map((step) => {
              const y = PAD_TOP + plotH * step
              return (
                <line
                  key={step}
                  x1={0}
                  x2={W}
                  y1={y}
                  y2={y}
                  stroke="currentColor"
                  strokeDasharray={step === 1 ? undefined : "3 3"}
                  className="text-border"
                  vectorEffect="non-scaling-stroke"
                />
              )
            })}

            {computed.paths.map((p, idx) => (
              <g key={p.label}>
                {p.fill && p.area && <path d={p.area} fill={`url(#${uid}-g-${idx})`} />}
                {p.line && (
                  <path
                    d={p.line}
                    fill="none"
                    stroke={p.color}
                    strokeWidth={1.75}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
              </g>
            ))}

            {hoverIdx !== null && hoverIdx < timestamps.length && (
              <g>
                <line
                  x1={computed.xOf(timestamps[hoverIdx], hoverIdx)}
                  x2={computed.xOf(timestamps[hoverIdx], hoverIdx)}
                  y1={PAD_TOP}
                  y2={PAD_TOP + plotH}
                  stroke="currentColor"
                  strokeDasharray="2 2"
                  className="text-muted-foreground/60"
                  vectorEffect="non-scaling-stroke"
                />
                {computed.paths.map((p) => {
                  const val = p.values[hoverIdx]
                  if (val === null || val < 0) return null
                  return (
                    <circle
                      key={p.label}
                      cx={computed.xOf(timestamps[hoverIdx], hoverIdx)}
                      cy={computed.yOf(val)}
                      r={3.5}
                      fill={p.color}
                      stroke="var(--background)"
                      strokeWidth={1.5}
                      vectorEffect="non-scaling-stroke"
                    />
                  )
                })}
              </g>
            )}
          </svg>
          <div className="tnum mt-1 flex justify-between text-[10px] text-muted-foreground">
            <span>{formatChartTime(timestamps[0], hours)}</span>
            <span>峰值 {formatValue(computed.maxVal / (fixedMax !== undefined ? 1 : 1.12))}</span>
            <span>{formatChartTime(timestamps[timestamps.length - 1], hours)}</span>
          </div>
        </div>
      )}
    </div>
  )
}
