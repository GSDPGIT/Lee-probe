import type { ComponentChildren } from "preact"
import { useEffect, useId, useMemo, useState } from "preact/hooks"
import type { PingPoint, ProbeMeta, PushMonitorSample } from "@/lib/api"
import { IconRefresh } from "@/components/Glyphs"
import { cn } from "@/lib/cn"
import {
  clampZoomRange,
  computeSeriesStats,
  despike,
  despikeWindow,
  tickClock,
  timeTicks,
  withGaps,
} from "@/lib/chartMath"
import {
  AreaGradient,
  buildBand,
  buildCurveAndArea,
  findNearest,
  formatMs,
  formatRange,
  MIN_ZOOM_DRAG_PX,
  PLOT_PAD,
  PlotAxes,
  PlotOverlays,
  probeColor,
  svgXOf,
  TIME_FULL,
  useContainerWidth,
} from "./plotKit"

function buildNiceMsScale(lo: number, hi: number, fallbackHi: number, padFloor: number, stepQuantum: number) {
  let minV = lo
  let maxV = hi
  if (!Number.isFinite(minV) || !Number.isFinite(maxV)) {
    minV = 0
    maxV = fallbackHi
  }
  const pad = Math.max((maxV - minV) * (stepQuantum >= 10 ? 0.16 : 0.14), padFloor)
  const domainMin = Math.max(0, Math.floor((minV - pad) / stepQuantum) * stepQuantum)
  const domainMax = Math.max(domainMin + (stepQuantum >= 10 ? 10 : 4), Math.ceil((maxV + pad) / stepQuantum) * stepQuantum)
  const inc = Math.max(1, (domainMax - domainMin) / 4)
  const ticks = [0, 1, 2, 3, 4].map((i) => Math.round(domainMin + inc * i))
  return { domainMin, domainMax, ticks }
}

function FailCross({ x, y, half, strokeW }: { x: number; y: number; half: number; strokeW: number }) {
  return (
    <g stroke="var(--danger)" stroke-width={strokeW} stroke-linecap="round">
      <line x1={x - half} y1={y - half} x2={x + half} y2={y + half} />
      <line x1={x + half} y1={y - half} x2={x - half} y2={y + half} />
    </g>
  )
}

function ToggleChip({
  checked,
  label,
  compactPadding = false,
  onChange,
}: {
  checked: boolean
  label: string
  compactPadding?: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <label
      className={cn(
        "inline-flex cursor-pointer items-center gap-1.5 rounded-lg border bg-muted/50 py-1 text-xs font-medium text-foreground select-none hover:bg-muted",
        compactPadding ? "px-2" : "px-2.5",
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange((e.target as HTMLInputElement).checked)}
        className="accent-brand"
      />
      {label}
    </label>
  )
}

export interface LatencyChartProps {
  ping: PingPoint[]
  probes: Record<string, string>
  loss?: Record<string, number>
  probeMeta?: Record<string, ProbeMeta>
  hours: number
  compact?: boolean
  embedded?: boolean
  headerExtra?: ComponentChildren
  onRefresh?: () => void
}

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
}: LatencyChartProps) {
  const uid = useId()
  const [boxRef, width] = useContainerWidth(compact ? 640 : 760)
  const [smooth, setSmooth] = useState(true)
  const [connectGaps, setConnectGaps] = useState(false)
  const [hiddenIds, setHiddenIds] = useState<number[]>([])
  const [focusedId, setFocusedId] = useState<number | null>(null)
  const [hoverTs, setHoverTs] = useState<number | null>(null)
  const [zoomRange, setZoomRange] = useState<[number, number] | null>(null)
  const [drag, setDrag] = useState<{ a: number; b: number } | null>(null)

  useEffect(() => {
    setZoomRange(null)
  }, [hours, ping])

  const seriesAll = useMemo(() => {
    const grouped = new Map<number, PingPoint[]>()
    for (const p of ping) {
      let bucket = grouped.get(p.task_id)
      if (!bucket) {
        bucket = []
        grouped.set(p.task_id, bucket)
      }
      bucket.push(p)
    }

    const counts = { ct: 0, cu: 0, cm: 0 }
    let idx = 0
    const list = []
    for (const [id, raw] of grouped) {
      raw.sort((a, b) => a.ts - b.ts)
      const name = probes[id] ?? `探测 ${id}`
      const meta = probeMeta?.[String(id)]
      const ordinal = /电信|telecom|\bct\b|cn2/i.test(name)
        ? counts.ct++
        : /联通|unicom|\bcu\b|9929/i.test(name)
          ? counts.cu++
          : /移动|mobile|\bcm\b|cmi/i.test(name)
            ? counts.cm++
            : idx

      const win = despikeWindow(raw)
      const smLat = despike(raw.map((p) => p.latency), win)
      const smLo = despike(raw.map((p) => p.band?.[0] ?? p.latency), win)
      const smHi = despike(raw.map((p) => p.band?.[1] ?? p.latency), win)

      const points = raw.map((p, i) => ({
        ts: p.ts * 1000,
        raw: p.latency,
        smooth: smLat[i],
        loss: p.loss ?? 0,
        rawBand: p.band ?? null,
        smoothBand:
          smLo[i] !== null && smHi[i] !== null && smLat[i] !== null
            ? ([Math.min(smLo[i]!, smHi[i]!, smLat[i]!), Math.max(smLo[i]!, smHi[i]!, smLat[i]!)] as [number, number])
            : null,
      }))

      if (points.length) {
        list.push({
          id,
          name,
          kind: meta?.kind ?? "",
          chain: meta?.chain ?? "",
          metaInterval: meta?.interval,
          color: probeColor(name, idx, ordinal),
          windowLoss: loss?.[id] ?? 0,
          points,
        })
      }
      idx += 1
    }
    return list
  }, [ping, probes, loss, probeMeta])

  const hiddenSet = useMemo(() => new Set(hiddenIds), [hiddenIds])

  const seriesZoomed = useMemo(() => {
    if (!zoomRange) {
      return seriesAll.map((s) => ({
        ...s,
        visiblePoints: s.points,
        stats: computeSeriesStats(s.points, s.windowLoss, s.metaInterval),
      }))
    }
    const candidates = seriesAll.map((s) => ({
      s,
      pts: s.points.filter((p) => p.ts >= zoomRange[0] && p.ts <= zoomRange[1]),
    }))
    const visiblePts = candidates.reduce((acc, c) => acc + (hiddenSet.has(c.s.id) ? 0 : c.pts.length), 0)
    const keepSlice = visiblePts >= 2
    return candidates.map(({ s, pts }) => {
      const effective = keepSlice ? pts : s.points
      return { ...s, visiblePoints: effective, stats: computeSeriesStats(effective, s.windowLoss, s.metaInterval) }
    })
  }, [seriesAll, zoomRange, hiddenSet])

  const visible = useMemo(() => seriesZoomed.filter((s) => !hiddenSet.has(s.id)), [seriesZoomed, hiddenSet])

  const timeline = useMemo(() => {
    const byTs = new Map<
      number,
      { ts: number; maxLoss: number; hasFailure: boolean; values: Record<number, { ms: number | null; loss: number }> }
    >()
    for (const s of visible) {
      for (const pt of s.visiblePoints) {
        let row = byTs.get(pt.ts)
        if (!row) {
          row = { ts: pt.ts, maxLoss: 0, hasFailure: false, values: {} }
          byTs.set(pt.ts, row)
        }
        row.values[s.id] = { ms: smooth ? pt.smooth : pt.raw, loss: pt.loss }
        if (pt.loss > row.maxLoss) row.maxLoss = pt.loss
        if (pt.raw === null) row.hasFailure = true
      }
    }
    return [...byTs.values()].sort((a, b) => a.ts - b.ts)
  }, [visible, smooth])

  const height = compact ? 206 : 278
  const plotW = Math.max(120, width - PLOT_PAD.l - PLOT_PAD.r)
  const plotH = height - PLOT_PAD.t - PLOT_PAD.b
  const baseY = PLOT_PAD.t + plotH

  const minTs = timeline[0]?.ts ?? 0
  const maxTs = timeline[timeline.length - 1]?.ts ?? 1
  const spanTs = Math.max(maxTs - minTs, 1)
  const xOf = (ts: number) => PLOT_PAD.l + ((ts - minTs) / spanTs) * plotW
  const tsOfX = (x: number) => minTs + Math.max(0, Math.min(1, (x - PLOT_PAD.l) / plotW)) * spanTs

  const yScale = useMemo(() => {
    let lo = Infinity
    let hi = -Infinity
    const spotlight = visible.length === 1 ? visible[0].id : focusedId
    for (const s of visible) {
      for (const p of s.visiblePoints) {
        const v = smooth ? p.smooth : p.raw
        if (v !== null) {
          lo = Math.min(lo, v)
          hi = Math.max(hi, v)
        }
        if (s.id === spotlight) {
          const b = smooth ? p.smoothBand : p.rawBand
          if (b) {
            lo = Math.min(lo, b[0])
            hi = Math.max(hi, b[1])
          }
        }
      }
    }
    return buildNiceMsScale(lo, hi, 100, 4, 5)
  }, [visible, smooth, focusedId])

  const yOf = (ms: number) => {
    const frac = (ms - yScale.domainMin) / Math.max(yScale.domainMax - yScale.domainMin, 1)
    return baseY - Math.max(0, Math.min(1, frac)) * plotH
  }

  const effHours = zoomRange ? Math.max(0.25, (maxTs - minTs) / 3_600_000) : hours
  const xTicks = useMemo(() => timeTicks(minTs, maxTs, width < 480 ? 4 : 7), [minTs, maxTs, width])
  const fmtX = useMemo(() => tickClock(xTicks, effHours), [xTicks, effHours])

  const activePoint = useMemo(() => (hoverTs !== null ? findNearest(timeline, hoverTs) : null), [timeline, hoverTs])
  const syncX = activePoint ? xOf(activePoint.ts) : null
  const flipLeft = syncX !== null && syncX > width * 0.56
  const lossBarW = timeline.length <= 1 ? 4 : Math.min(7, Math.max(2, (plotW / timeline.length) * 0.85))

  const geos = useMemo(() => {
    const spotlight = visible.length === 1 ? visible[0].id : focusedId
    return visible.map((s) => {
      const prepared = connectGaps ? s.visiblePoints : withGaps(s.visiblePoints)
      const geo = buildCurveAndArea(
        prepared,
        xOf,
        (r) => {
          if (!("raw" in r)) return null
          const v = smooth ? r.smooth : r.raw
          return v !== null ? yOf(v) : null
        },
        baseY,
        smooth,
        connectGaps,
      )
      const band =
        s.id === spotlight
          ? buildBand(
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
      const failedXs = s.visiblePoints.filter((p) => p.raw === null).map((p) => xOf(p.ts))
      return { ...s, geo, band, failedXs }
    })
  }, [visible, smooth, connectGaps, focusedId, plotW, yScale, minTs, spanTs])

  const chains = useMemo(() => {
    const seen = new Set<string>()
    return visible
      .filter((s) => s.chain && !seen.has(s.chain) && (seen.add(s.chain), true))
      .map((s) => ({ name: s.name, chain: s.chain, color: s.color }))
  }, [visible])

  const toggleSeries = (id: number) =>
    setHiddenIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  const allHidden = seriesAll.length > 0 && visible.length === 0
  const dragRect = drag ? { x: Math.min(drag.a, drag.b), w: Math.abs(drag.b - drag.a) } : null

  if (!seriesAll.length) {
    return (
      <div
        className={cn(
          embedded ? "rounded-lg border border-border/60 bg-card/60 py-8" : "surface py-12",
          "text-center text-sm text-muted-foreground",
        )}
      >
        当前时间窗口内暂无延迟探测数据
      </div>
    )
  }

  return (
    <div className={cn(embedded ? "rounded-lg border border-border/70 bg-card/85 p-3" : "surface space-y-3 p-4")}>
      <div className={cn("flex flex-wrap items-start justify-between gap-2.5", compact && "mb-2")}>
        <div className="min-w-0 space-y-1">
          <h4 className="text-xs font-semibold text-foreground">多线路 TCP / HTTP 延迟与丢包监测</h4>
          {!compact && (
            <div className="tnum flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
              {timeline.length > 1 && <span>覆盖 {formatRange(minTs, maxTs)}</span>}
              <span>
                {timeline.length > 1 ? "· " : ""}采样 {timeline.length} 个点
              </span>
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
          <ToggleChip checked={smooth} label={compact ? "曲线平滑" : "削峰平滑"} onChange={setSmooth} />
          {!compact && (
            <>
              <ToggleChip checked={connectGaps} label="断点连线" onChange={setConnectGaps} />
              <button
                type="button"
                onClick={() => setHiddenIds(allHidden ? [] : seriesAll.map((s) => s.id))}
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

      {!compact && chains.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-brand/25 bg-brand/[0.05] px-3 py-2 text-[11px]">
          {chains.map((c) => (
            <div key={c.chain} className="inline-flex min-w-0 items-center gap-1.5">
              <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: c.color }} />
              <span className="font-semibold text-foreground">{c.name}：</span>
              <span className="truncate text-muted-foreground">{c.chain}</span>
            </div>
          ))}
        </div>
      )}

      {!compact && (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
          {seriesZoomed.map((s) => {
            const active = !hiddenSet.has(s.id)
            const st = s.stats
            const lossTone =
              st.loss <= 0 ? "bg-online/12 text-online" : st.loss < 5 ? "bg-warn/14 text-warn" : "bg-danger/14 text-danger"
            return (
              <button
                key={s.id}
                type="button"
                aria-pressed={active}
                onClick={() => toggleSeries(s.id)}
                onPointerEnter={() => active && setFocusedId(s.id)}
                onPointerLeave={() => setFocusedId(null)}
                style={{
                  borderColor: active ? `color-mix(in oklab, ${s.color} 38%, var(--border))` : undefined,
                  backgroundColor: active ? `color-mix(in oklab, ${s.color} 5%, var(--card))` : undefined,
                }}
                className={cn(
                  "flex flex-col gap-1.5 rounded-xl border p-2.5 text-left transition-all",
                  active ? "shadow-2xs hover:shadow-xs" : "border-border/60 bg-muted/35 opacity-45 hover:opacity-70",
                  focusedId === s.id && active && "ring-1 ring-brand/40",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: s.color }} />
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
                    {formatMs(st.latest)}
                  </span>
                </div>

                <div className="tnum flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[10.5px] text-muted-foreground">
                  <span>
                    均值 <strong className="font-semibold text-foreground">{formatMs(st.avg)}</strong>
                  </span>
                  <span className={cn("rounded px-1.5 py-px font-medium", lossTone)}>
                    {s.kind === "http" ? "失败" : "丢包"} {st.loss.toFixed(1)}%
                  </span>
                </div>

                <div className="tnum grid grid-cols-3 gap-1 border-t border-border/50 pt-1.5 text-[10px] text-muted-foreground">
                  <div>
                    P99 <span className="font-medium text-foreground">{formatMs(st.p99)}</span>
                  </div>
                  <div>
                    抖动 <span className="font-medium text-foreground">{st.jitter !== null ? `±${Math.round(st.jitter)}ms` : "—"}</span>
                  </div>
                  <div className="text-right">
                    {st.count}点{st.interval ? ` · ${st.interval}s` : ""}
                  </div>
                  <div className="col-span-3 flex items-center justify-between text-[10px] opacity-85">
                    <span>min {formatMs(st.min)}</span>
                    <span>max {formatMs(st.max)}</span>
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      )}

      <div ref={boxRef} className="relative w-full select-none">
        {!visible.length ? (
          <div className={cn("grid place-items-center text-sm text-muted-foreground", compact ? "h-[206px]" : "h-[278px]")}>
            请点击上方卡片开启至少一条探测线路
          </div>
        ) : (
          <>
            {activePoint && syncX !== null && !drag && (
              <div
                style={flipLeft ? { left: `${PLOT_PAD.l + 10}px` } : { right: `${PLOT_PAD.r + 10}px` }}
                className="pointer-events-none absolute top-2 z-10 min-w-44 rounded-lg border bg-popover/95 px-3 py-2 text-[11px] shadow-lg backdrop-blur-xs"
              >
                <div className="tnum mb-1.5 font-medium text-muted-foreground">{TIME_FULL.format(activePoint.ts)}</div>
                <div className="space-y-1">
                  {visible.map((s) => {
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
                          {!cell ? "—" : cell.ms != null ? `${Math.round(cell.ms)} ms` : s.kind === "http" ? "请求失败" : "超时"}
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
                try {
                  ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
                } catch {}
                const x = svgXOf(e, width)
                setDrag({ a: x, b: x })
              }}
              onPointerMove={(e) => {
                const x = svgXOf(e, width)
                if (drag) setDrag((prev) => (prev ? { ...prev, b: x } : null))
                const near = findNearest(timeline, tsOfX(x))
                setHoverTs(near ? near.ts : null)
              }}
              onPointerUp={(e) => {
                try {
                  ;(e.currentTarget as Element).releasePointerCapture(e.pointerId)
                } catch {}
                if (drag && Math.abs(drag.b - drag.a) >= MIN_ZOOM_DRAG_PX) {
                  const next = clampZoomRange(tsOfX(drag.a), tsOfX(drag.b), minTs, maxTs)
                  if (next) setZoomRange(next)
                }
                setDrag(null)
              }}
              onPointerCancel={() => {
                setDrag(null)
                setHoverTs(null)
              }}
              onPointerLeave={() => {
                if (!drag) setHoverTs(null)
              }}
              onDblClick={() => setZoomRange(null)}
            >
              <defs>
                {geos.map((s) => (
                  <AreaGradient key={s.id} id={`grad-probe-${uid}-${s.id}`} color={s.color} topOpacity={0.22} baseY={baseY} />
                ))}
              </defs>

              <PlotAxes
                width={width}
                height={height}
                xTicks={xTicks}
                fmtX={fmtX}
                xOf={xOf}
                yTicks={yScale.ticks.map((t) => ({ y: yOf(t), label: `${t} ms` }))}
              />

              {timeline.map((row) => {
                if (row.maxLoss <= 0) return null
                const barH = Math.max(3, (row.maxLoss / 100) * (plotH * 0.28))
                return (
                  <rect
                    key={row.ts}
                    x={Math.max(PLOT_PAD.l, xOf(row.ts) - lossBarW / 2)}
                    y={baseY - barH}
                    width={lossBarW}
                    height={barH}
                    rx={1}
                    fill="oklch(0.63 0.21 25 / 0.42)"
                  />
                )
              })}

              {geos.map((s) => {
                const dimmed = focusedId !== null && focusedId !== s.id
                const solo = focusedId === s.id || geos.length === 1
                return (
                  <g key={s.id} style={{ opacity: dimmed ? 0.16 : 1, transition: "opacity 160ms ease" }}>
                    {s.band && <path d={s.band} fill={s.color} fill-opacity={0.15} />}
                    {solo && s.geo.area && <path d={s.geo.area} fill={`url(#grad-probe-${uid}-${s.id})`} />}
                    {s.geo.line && (
                      <path
                        d={s.geo.line}
                        fill="none"
                        stroke={s.color}
                        stroke-width={focusedId === s.id ? 2.4 : 1.75}
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    )}
                    {s.geo.dots.map((d, i) => (
                      <circle key={i} cx={d.x} cy={d.y} r={2} fill={s.color} />
                    ))}
                    {s.failedXs.map((fx, i) => (
                      <FailCross key={`f-${i}`} x={fx} y={baseY - 5} half={2.6} strokeW={1.5} />
                    ))}
                  </g>
                )
              })}

              <PlotOverlays dragRect={dragRect} syncX={syncX} baseY={baseY} />

              {activePoint &&
                syncX !== null &&
                visible.map((s) => {
                  const ms = activePoint.values[s.id]?.ms
                  return ms != null ? (
                    <circle key={s.id} cx={syncX} cy={yOf(ms)} r={3.5} fill={s.color} stroke="var(--card)" stroke-width={1.5} />
                  ) : null
                })}
            </svg>
          </>
        )}
      </div>

      {compact && (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2 border-t pt-3">
          {seriesZoomed.map((s) => {
            const active = !hiddenSet.has(s.id)
            return (
              <button
                key={s.id}
                type="button"
                aria-pressed={active}
                onClick={() => toggleSeries(s.id)}
                onPointerEnter={() => active && setFocusedId(s.id)}
                onPointerLeave={() => setFocusedId(null)}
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
                    transform: focusedId === s.id ? "scale(1.25)" : undefined,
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

export interface E2EChartProps {
  samples: PushMonitorSample[]
  hours: number
  name: string
  color?: string
}

export function E2EChart({ samples, hours, name, color = "oklch(0.60 0.20 255)" }: E2EChartProps) {
  const uid = useId()
  const [boxRef, width] = useContainerWidth(720)
  const [smooth, setSmooth] = useState(true)
  const [connectGaps, setConnectGaps] = useState(false)
  const [hoverTs, setHoverTs] = useState<number | null>(null)
  const [zoomRange, setZoomRange] = useState<[number, number] | null>(null)
  const [drag, setDrag] = useState<{ a: number; b: number } | null>(null)

  useEffect(() => {
    setZoomRange(null)
  }, [hours, samples])

  const allRows = useMemo(
    () =>
      samples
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
  const plotW = Math.max(120, width - PLOT_PAD.l - PLOT_PAD.r)
  const plotH = height - PLOT_PAD.t - PLOT_PAD.b
  const baseY = PLOT_PAD.t + plotH

  const minTs = rows[0]?.ts ?? 0
  const maxTs = rows[rows.length - 1]?.ts ?? 1
  const spanTs = Math.max(maxTs - minTs, 1)
  const xOf = (ts: number) => PLOT_PAD.l + ((ts - minTs) / spanTs) * plotW
  const tsOfX = (x: number) => minTs + Math.max(0, Math.min(1, (x - PLOT_PAD.l) / plotW)) * spanTs

  const yScale = useMemo(() => {
    let lo = Infinity
    let hi = -Infinity
    for (const r of rows) {
      if (r.val !== null) {
        lo = Math.min(lo, r.val)
        hi = Math.max(hi, r.val)
      }
    }
    return buildNiceMsScale(lo, hi, 200, 10, 10)
  }, [rows])

  const yOf = (ms: number) => {
    const frac = (ms - yScale.domainMin) / Math.max(yScale.domainMax - yScale.domainMin, 1)
    return baseY - Math.max(0, Math.min(1, frac)) * plotH
  }

  const effHours = zoomRange ? Math.max(0.25, (maxTs - minTs) / 3_600_000) : hours
  const xTicks = useMemo(() => timeTicks(minTs, maxTs, width < 480 ? 4 : 7), [minTs, maxTs, width])
  const fmtX = useMemo(() => tickClock(xTicks, effHours), [xTicks, effHours])

  const geo = useMemo(() => {
    const prepared = connectGaps ? rows : withGaps(rows)
    return buildCurveAndArea(
      prepared,
      xOf,
      (r) => ("val" in r && r.val !== null ? yOf(r.val) : null),
      baseY,
      smooth,
      connectGaps,
    )
  }, [rows, smooth, connectGaps, plotW, yScale, minTs, spanTs])

  const failedXs = useMemo(() => rows.filter((r) => !r.ok).map((r) => xOf(r.ts)), [rows, minTs, spanTs, plotW])
  const activePoint = useMemo(() => (hoverTs !== null ? findNearest(rows, hoverTs) : null), [rows, hoverTs])
  const syncX = activePoint ? xOf(activePoint.ts) : null
  const flipLeft = syncX !== null && syncX > width * 0.56
  const dragRect = drag ? { x: Math.min(drag.a, drag.b), w: Math.abs(drag.b - drag.a) } : null

  if (!rows.length) {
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
          {rows.length > 1 && <span>覆盖 {formatRange(minTs, maxTs)}</span>}
          <span className="hidden sm:inline">· 框选缩放 · 双击还原</span>
          {failedXs.length > 0 && (
            <span className="inline-flex items-center gap-1 text-danger">
              <span>× 红色标记表示请求失败 ({failedXs.length})</span>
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
          <ToggleChip checked={smooth} label="平滑曲线" compactPadding onChange={setSmooth} />
          <ToggleChip checked={connectGaps} label="断点连线" compactPadding onChange={setConnectGaps} />
        </div>
      </div>

      <div ref={boxRef} className="relative w-full select-none">
        {activePoint && syncX !== null && !drag && (
          <div
            style={flipLeft ? { left: `${PLOT_PAD.l + 10}px` } : { right: `${PLOT_PAD.r + 10}px` }}
            className="pointer-events-none absolute top-2 z-10 max-w-64 rounded-lg border bg-popover/95 px-3 py-2 text-[11px] shadow-lg backdrop-blur-xs"
          >
            <div className="tnum mb-1 font-medium text-muted-foreground">{TIME_FULL.format(activePoint.ts)}</div>
            <div className="tnum flex items-center justify-between gap-3">
              <span className="inline-flex items-center gap-1.5 text-foreground/85">
                <span className="size-2 rounded-full" style={{ backgroundColor: activePoint.ok ? color : "var(--danger)" }} />
                {name}
              </span>
              <span className={cn("font-semibold", activePoint.ok ? "text-foreground" : "text-danger")}>
                {activePoint.ok ? (activePoint.val !== null ? `${Math.round(activePoint.val)} ms` : "正常") : "请求失败"}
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
            const x = svgXOf(e, width)
            setDrag({ a: x, b: x })
          }}
          onPointerMove={(e) => {
            const x = svgXOf(e, width)
            if (drag) setDrag((prev) => (prev ? { ...prev, b: x } : null))
            const near = findNearest(rows, tsOfX(x))
            setHoverTs(near ? near.ts : null)
          }}
          onPointerUp={() => {
            if (drag && Math.abs(drag.b - drag.a) >= MIN_ZOOM_DRAG_PX) {
              const next = clampZoomRange(tsOfX(drag.a), tsOfX(drag.b), minTs, maxTs)
              if (next) setZoomRange(next)
            }
            setDrag(null)
          }}
          onPointerCancel={() => {
            setDrag(null)
            setHoverTs(null)
          }}
          onPointerLeave={() => {
            setDrag(null)
            setHoverTs(null)
          }}
          onDblClick={() => setZoomRange(null)}
        >
          <defs>
            <AreaGradient id={`grad-e2e-${uid}`} color={color} topOpacity={0.26} baseY={baseY} />
          </defs>

          <PlotAxes
            width={width}
            height={height}
            xTicks={xTicks}
            fmtX={fmtX}
            xOf={xOf}
            yTicks={yScale.ticks.map((t) => ({ y: yOf(t), label: `${t} ms` }))}
          />

          {geo.area && <path d={geo.area} fill={`url(#grad-e2e-${uid})`} />}
          {geo.line && (
            <path d={geo.line} fill="none" stroke={color} stroke-width={1.85} stroke-linecap="round" stroke-linejoin="round" />
          )}
          {geo.dots.map((d, i) => (
            <circle key={i} cx={d.x} cy={d.y} r={2.2} fill={color} />
          ))}
          {failedXs.map((fx, i) => (
            <FailCross key={`ef-${i}`} x={fx} y={baseY - 6} half={3} strokeW={1.7} />
          ))}

          <PlotOverlays dragRect={dragRect} syncX={syncX} baseY={baseY} />

          {activePoint && syncX !== null && (
            activePoint.ok ? (
              activePoint.val !== null ? (
                <circle cx={syncX} cy={yOf(activePoint.val)} r={3.8} fill={color} stroke="var(--card)" stroke-width={1.6} />
              ) : (
                <circle cx={syncX} cy={baseY - 6} r={3.5} fill="var(--online)" stroke="var(--card)" stroke-width={1.5} />
              )
            ) : (
              <circle cx={syncX} cy={baseY - 6} r={4} fill="var(--danger)" fill-opacity={0.25} stroke="var(--danger)" stroke-width={1.4} />
            )
          )}
        </svg>
      </div>
    </div>
  )
}
