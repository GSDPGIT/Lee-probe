import { useEffect, useId, useMemo, useState } from "preact/hooks"
import type { MetricPoint } from "@/lib/api"
import { cn } from "@/lib/cn"
import { bytes, rate } from "@/lib/format"
import { axisBytes, axisTop, quarters, RATE_FLOOR, rateAxis, tickClock, timeTicks, withGaps } from "@/lib/chartMath"
import {
  AreaGradient,
  buildBand,
  buildCurveAndArea,
  findNearest,
  formatRange,
  linearY,
  logY,
  PLOT_PAD,
  SyncChartCard,
  TIME_SHORT,
  useContainerWidth,
  useMultiPanelDrag,
} from "./plotKit"

type PreparedRow = MetricPoint & {
  ts: number
  rxLift: number
  txLift: number
  rxMaxLift: number
  txMaxLift: number
  drLift: number
  dwLift: number
}

const liftFloor = (v: number) => Math.max(v || 0, RATE_FLOOR)

function normalizeMetrics(points: MetricPoint[]): PreparedRow[] {
  return points.map((p) => ({
    ...p,
    ts: p.ts * 1000,
    rxLift: liftFloor(p.net_rx),
    txLift: liftFloor(p.net_tx),
    rxMaxLift: liftFloor(p.net_rx_max ?? p.net_rx),
    txMaxLift: liftFloor(p.net_tx_max ?? p.net_tx),
    drLift: liftFloor(p.disk_read ?? 0),
    dwLift: liftFloor(p.disk_write ?? 0),
  }))
}

function sliceByZoom<T extends { ts: number }>(rows: T[], zoom: [number, number] | null): T[] {
  if (!zoom) return rows
  const inside = rows.filter((r) => r.ts >= zoom[0] && r.ts <= zoom[1])
  return inside.length >= 2 ? inside : rows
}

function ModePillSwitch<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T
  options: readonly [T, string][]
  onChange: (next: T) => void
}) {
  return (
    <div className="inline-flex shrink-0 rounded-md bg-muted p-0.5 text-[10px]">
      {options.map(([key, label]) => (
        <button
          key={key}
          type="button"
          onClick={() => onChange(key)}
          className={cn(
            "rounded px-1.5 py-0.5 transition-colors",
            value === key ? "bg-card font-medium text-foreground shadow-2xs" : "text-muted-foreground",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

export interface ResourceChartsProps {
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
}

export function ResourceCharts({
  points,
  hours,
  memTotal,
  diskTotal,
  compact = false,
  syncTs: extSyncTs,
  onSyncTsChange,
  zoomRange: extZoom,
  onZoomRangeChange,
  connectGaps: extGaps,
  onConnectGapsChange,
  showControls = !compact,
}: ResourceChartsProps) {
  const uid = useId()
  const [measureRef, panelW] = useContainerWidth(compact ? 380 : 520)
  const [localSync, setLocalSync] = useState<number | null>(null)
  const [localZoom, setLocalZoom] = useState<[number, number] | null>(null)
  const [localGaps, setLocalGaps] = useState(false)
  const [diskView, setDiskView] = useState<"io" | "usage">("io")

  const syncTs = extSyncTs !== undefined ? extSyncTs : localSync
  const setSyncTs = onSyncTsChange ?? setLocalSync
  const zoomRange = extZoom !== undefined ? extZoom : localZoom
  const setZoomRange = onZoomRangeChange ?? setLocalZoom
  const connectGaps = extGaps !== undefined ? extGaps : localGaps
  const setConnectGaps = onConnectGapsChange ?? setLocalGaps

  useEffect(() => {
    setZoomRange(null)
  }, [hours, points])

  const hasDiskIo = useMemo(
    () => points.some((p) => (p.disk_read ?? 0) > 0 || (p.disk_write ?? 0) > 0),
    [points],
  )
  const diskMode = hasDiskIo ? diskView : "usage"

  const allRows = useMemo(() => normalizeMetrics(points), [points])
  const rows = useMemo(() => sliceByZoom(allRows, zoomRange), [allRows, zoomRange])
  const gapped = useMemo(() => (connectGaps ? rows : withGaps(rows)), [rows, connectGaps])
  const activeRow = useMemo(() => (syncTs !== null ? findNearest(rows, syncTs) : null), [rows, syncTs])

  const minTs = rows[0]?.ts ?? 0
  const maxTs = rows[rows.length - 1]?.ts ?? 1
  const spanTs = Math.max(maxTs - minTs, 1)
  const height = compact ? 128 : 172
  const plotW = Math.max(100, panelW - PLOT_PAD.l - PLOT_PAD.r)
  const plotH = height - PLOT_PAD.t - PLOT_PAD.b
  const baseY = PLOT_PAD.t + plotH

  const xOf = (ts: number) => PLOT_PAD.l + ((ts - minTs) / spanTs) * plotW
  const tsOfX = (x: number) => minTs + Math.max(0, Math.min(1, (x - PLOT_PAD.l) / plotW)) * spanTs
  const effHours = zoomRange ? Math.max(0.25, (maxTs - minTs) / 3_600_000) : hours
  const xTicks = useMemo(() => timeTicks(minTs, maxTs, panelW < 420 ? 4 : 6), [minTs, maxTs, panelW])
  const fmtX = useMemo(() => tickClock(xTicks, effHours), [xTicks, effHours])

  const yLin = (v: number, top: number) => linearY(v, top, baseY, plotH)
  const yLog = (v: number, dom: [number, number]) => logY(v, dom, baseY, plotH)

  const scales = useMemo(() => {
    let maxCpu = 0
    let maxMem = memTotal
    let maxDisk = diskTotal
    let loNet = Infinity
    let hiNet = RATE_FLOOR
    let loIo = Infinity
    let hiIo = RATE_FLOOR
    for (const r of rows) {
      maxCpu = Math.max(maxCpu, r.cpu_max ?? r.cpu, r.cpu_steal ?? 0)
      maxMem = Math.max(maxMem, r.mem_used)
      maxDisk = Math.max(maxDisk, r.disk_used)
      loNet = Math.min(loNet, r.rxLift, r.txLift)
      hiNet = Math.max(hiNet, r.rxMaxLift, r.txMaxLift)
      loIo = Math.min(loIo, r.drLift, r.dwLift)
      hiIo = Math.max(hiIo, r.drLift, r.dwLift)
    }
    const cpuTop = axisTop(maxCpu, 4, 100)
    const memCap = Math.max(maxMem, 1)
    const diskCap = Math.max(maxDisk, 1)
    return {
      cpu: { top: cpuTop, ticks: quarters(cpuTop) },
      mem: { top: memCap, ticks: quarters(memCap) },
      net: rateAxis(loNet, hiNet),
      io: rateAxis(loIo, hiIo),
      disk: { top: diskCap, ticks: quarters(diskCap) },
    }
  }, [rows, memTotal, diskTotal])

  const peakNet = useMemo(() => {
    if (!rows.some((r) => r.net_rx_max !== undefined)) return null
    let rx = 0
    let tx = 0
    for (const r of rows) {
      rx = Math.max(rx, r.net_rx_max ?? 0)
      tx = Math.max(tx, r.net_tx_max ?? 0)
    }
    return { rx, tx }
  }, [rows])

  const drag = useMultiPanelDrag(rows, panelW, minTs, maxTs, tsOfX, setSyncTs, setZoomRange)

  const cpuGeo = useMemo(() => {
    const top = scales.cpu.top
    return {
      main: buildCurveAndArea(gapped, xOf, (r) => ("cpu" in r ? yLin(r.cpu, top) : null), baseY, true, connectGaps),
      steal: buildCurveAndArea(
        gapped,
        xOf,
        (r) => ("cpu" in r && (r.cpu_steal ?? 0) > 0 ? yLin(r.cpu_steal!, top) : null),
        baseY,
        true,
        connectGaps,
      ),
      band: buildBand(
        gapped,
        xOf,
        (r) => ("cpu" in r && r.cpu_max !== undefined ? [yLin(r.cpu, top), yLin(r.cpu_max, top)] : null),
        connectGaps,
      ),
    }
  }, [gapped, scales.cpu.top, plotW, minTs, spanTs, connectGaps])

  const memGeo = useMemo(() => {
    const top = scales.mem.top
    return {
      main: buildCurveAndArea(gapped, xOf, (r) => ("mem_used" in r ? yLin(r.mem_used, top) : null), baseY, true, connectGaps),
      swap: buildCurveAndArea(
        gapped,
        xOf,
        (r) => ("mem_used" in r && (r.swap_used ?? 0) > 0 ? yLin(r.swap_used!, top) : null),
        baseY,
        true,
        connectGaps,
      ),
    }
  }, [gapped, scales.mem.top, plotW, minTs, spanTs, connectGaps])

  const netGeo = useMemo(() => {
    const dom = scales.net.domain
    return {
      rx: buildCurveAndArea(gapped, xOf, (r) => ("rxLift" in r ? yLog(r.rxLift, dom) : null), baseY, true, connectGaps),
      tx: buildCurveAndArea(gapped, xOf, (r) => ("txLift" in r ? yLog(r.txLift, dom) : null), baseY, true, connectGaps),
      rxBand: buildBand(gapped, xOf, (r) => ("rxLift" in r ? [yLog(r.rxLift, dom), yLog(r.rxMaxLift, dom)] : null), connectGaps),
      txBand: buildBand(gapped, xOf, (r) => ("txLift" in r ? [yLog(r.txLift, dom), yLog(r.txMaxLift, dom)] : null), connectGaps),
    }
  }, [gapped, scales.net.domain, plotW, minTs, spanTs, connectGaps])

  const diskGeo = useMemo(() => {
    if (diskMode === "io") {
      const dom = scales.io.domain
      return {
        mode: "io" as const,
        read: buildCurveAndArea(gapped, xOf, (r) => ("drLift" in r ? yLog(r.drLift, dom) : null), baseY, true, connectGaps),
        write: buildCurveAndArea(gapped, xOf, (r) => ("dwLift" in r ? yLog(r.dwLift, dom) : null), baseY, true, connectGaps),
      }
    }
    const top = scales.disk.top
    return {
      mode: "usage" as const,
      used: buildCurveAndArea(gapped, xOf, (r) => ("disk_used" in r ? yLin(r.disk_used, top) : null), baseY, true, connectGaps),
    }
  }, [gapped, diskMode, scales.io.domain, scales.disk.top, plotW, minTs, spanTs, connectGaps])

  const syncX = activeRow ? xOf(activeRow.ts) : null
  const commonProps = (key: string) => ({
    panelW,
    height,
    xTicks,
    fmtX,
    xOf,
    syncX,
    dragRect: drag.rectOf(key),
    activeTs: activeRow?.ts,
    onPointerDown: (e: PointerEvent) => drag.onDown(key, e),
    onPointerMove: (e: PointerEvent) => drag.onMove(key, e),
    onPointerUp: drag.onUp,
    onPointerLeave: drag.onLeave,
    onDblClick: () => setZoomRange(null),
  })

  return (
    <div className="space-y-3">
      {showControls && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11px] text-muted-foreground">
          <div className="tnum flex flex-wrap items-center gap-2">
            {rows.length > 1 && <span>覆盖 {formatRange(minTs, maxTs)}</span>}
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
        <SyncChartCard
          {...commonProps("cpu")}
          measureRef={measureRef}
          title="处理器负载 (CPU)"
          readout={
            activeRow
              ? `${TIME_SHORT.format(activeRow.ts)} · ${activeRow.cpu.toFixed(1)}%${activeRow.cpu_max ? ` (峰 ${activeRow.cpu_max.toFixed(1)}%)` : ""}${activeRow.cpu_steal ? ` · Steal ${activeRow.cpu_steal.toFixed(1)}%` : ""}${activeRow.temp ? ` · ${activeRow.temp.toFixed(1)}°C` : ""}`
              : "均值曲线 · 峰值波段 · Steal 监测"
          }
          yTicks={scales.cpu.ticks.map((t) => ({ y: yLin(t, scales.cpu.top), label: `${Math.round(t)}%` }))}
          tooltip={
            drag.activeKey === "cpu" && activeRow
              ? [
                  { color: "oklch(0.62 0.19 258)", label: "CPU 均值", val: `${activeRow.cpu.toFixed(1)}%` },
                  ...(activeRow.cpu_max !== undefined
                    ? [{ color: "oklch(0.62 0.19 258 / 0.5)", label: "区间峰值", val: `${activeRow.cpu_max.toFixed(1)}%` }]
                    : []),
                  ...(activeRow.cpu_steal
                    ? [{ color: "oklch(0.72 0.17 65)", label: "超售 Steal", val: `${activeRow.cpu_steal.toFixed(2)}%` }]
                    : []),
                  ...(activeRow.temp
                    ? [{ color: "oklch(0.68 0.16 165)", label: "核心温度", val: `${activeRow.temp.toFixed(1)}°C` }]
                    : []),
                ]
              : null
          }
        >
          <defs>
            <AreaGradient id={`grad-cpu-${uid}`} color="oklch(0.62 0.19 258)" topOpacity={0.28} baseY={baseY} />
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
            <circle cx={syncX} cy={yLin(activeRow.cpu, scales.cpu.top)} r={3.5} fill="oklch(0.62 0.19 258)" stroke="var(--card)" stroke-width={1.5} />
          )}
        </SyncChartCard>

        <SyncChartCard
          {...commonProps("mem")}
          title={`物理内存 · ${bytes(memTotal)}`}
          readout={
            activeRow
              ? `${TIME_SHORT.format(activeRow.ts)} · ${bytes(activeRow.mem_used)}${activeRow.swap_used ? ` · Swap ${bytes(activeRow.swap_used)}` : ""}`
              : "容量封顶比例尺 · 含 Swap 曲线"
          }
          yTicks={scales.mem.ticks.map((t) => ({ y: yLin(t, scales.mem.top), label: axisBytes(t) }))}
          tooltip={
            drag.activeKey === "mem" && activeRow
              ? [
                  { color: "oklch(0.64 0.19 295)", label: "已用内存", val: bytes(activeRow.mem_used) },
                  ...(activeRow.swap_used
                    ? [{ color: "oklch(0.68 0.14 210)", label: "交换分区", val: bytes(activeRow.swap_used) }]
                    : []),
                ]
              : null
          }
        >
          <defs>
            <AreaGradient id={`grad-mem-${uid}`} color="oklch(0.64 0.19 295)" topOpacity={0.28} baseY={baseY} />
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
            <circle cx={syncX} cy={yLin(activeRow.mem_used, scales.mem.top)} r={3.5} fill="oklch(0.64 0.19 295)" stroke="var(--card)" stroke-width={1.5} />
          )}
        </SyncChartCard>

        <SyncChartCard
          {...commonProps("net")}
          title="实时吞吐网速 (对数坐标)"
          readout={
            activeRow
              ? `${TIME_SHORT.format(activeRow.ts)} · ↓ ${rate(activeRow.net_rx)} · ↑ ${rate(activeRow.net_tx)}`
              : peakNet
                ? `窗口峰值 ↓ ${rate(peakNet.rx)} · ↑ ${rate(peakNet.tx)}`
                : "下行翠绿 · 上行电光蓝 · 峰值波段"
          }
          yTicks={scales.net.ticks.map((t) => ({ y: yLog(t, scales.net.domain), label: `${axisBytes(t)}/s` }))}
          tooltip={
            drag.activeKey === "net" && activeRow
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
        >
          <defs>
            <AreaGradient id={`grad-rx-${uid}`} color="oklch(0.68 0.17 160)" topOpacity={0.22} baseY={baseY} />
            <AreaGradient id={`grad-tx-${uid}`} color="oklch(0.62 0.19 255)" topOpacity={0.2} baseY={baseY} />
          </defs>
          {netGeo.rxBand && <path d={netGeo.rxBand} fill="oklch(0.68 0.17 160 / 0.14)" stroke="oklch(0.68 0.17 160 / 0.45)" stroke-width={0.8} stroke-dasharray="2 2" />}
          {netGeo.txBand && <path d={netGeo.txBand} fill="oklch(0.62 0.19 255 / 0.14)" stroke="oklch(0.62 0.19 255 / 0.45)" stroke-width={0.8} stroke-dasharray="2 2" />}
          {netGeo.rx.area && <path d={netGeo.rx.area} fill={`url(#grad-rx-${uid})`} />}
          {netGeo.tx.area && <path d={netGeo.tx.area} fill={`url(#grad-tx-${uid})`} />}
          {netGeo.rx.line && <path d={netGeo.rx.line} fill="none" stroke="oklch(0.68 0.17 160)" stroke-width={1.65} />}
          {netGeo.tx.line && <path d={netGeo.tx.line} fill="none" stroke="oklch(0.62 0.19 255)" stroke-width={1.5} />}
          {activeRow && syncX !== null && (
            <>
              <circle cx={syncX} cy={yLog(activeRow.rxLift, scales.net.domain)} r={3.5} fill="oklch(0.68 0.17 160)" stroke="var(--card)" stroke-width={1.5} />
              <circle cx={syncX} cy={yLog(activeRow.txLift, scales.net.domain)} r={3.5} fill="oklch(0.62 0.19 255)" stroke="var(--card)" stroke-width={1.5} />
            </>
          )}
        </SyncChartCard>

        <SyncChartCard
          {...commonProps("disk")}
          title={diskMode === "io" ? "磁盘读写吞吐 (I/O)" : `存储空间占用 · ${bytes(diskTotal)}`}
          readout={
            activeRow
              ? diskMode === "io"
                ? `${TIME_SHORT.format(activeRow.ts)} · 读 ${rate(activeRow.disk_read ?? 0)} · 写 ${rate(activeRow.disk_write ?? 0)}`
                : `${TIME_SHORT.format(activeRow.ts)} · 已用 ${bytes(activeRow.disk_used)}`
              : diskMode === "io"
                ? "块设备物理读取与写入吞吐速率"
                : "总存储空间占用趋势"
          }
          headerExtra={
            hasDiskIo ? (
              <ModePillSwitch
                value={diskMode}
                options={[["io", "读写 I/O"], ["usage", "空间占用"]]}
                onChange={setDiskView}
              />
            ) : null
          }
          yTicks={
            diskMode === "io"
              ? scales.io.ticks.map((t) => ({ y: yLog(t, scales.io.domain), label: `${axisBytes(t)}/s` }))
              : scales.disk.ticks.map((t) => ({ y: yLin(t, scales.disk.top), label: axisBytes(t) }))
          }
          tooltip={
            drag.activeKey === "disk" && activeRow
              ? diskMode === "io"
                ? [
                    { color: "oklch(0.68 0.15 205)", label: "读取速率", val: rate(activeRow.disk_read ?? 0) },
                    { color: "oklch(0.70 0.17 55)", label: "写入速率", val: rate(activeRow.disk_write ?? 0) },
                  ]
                : [{ color: "oklch(0.66 0.16 205)", label: "已用空间", val: bytes(activeRow.disk_used) }]
              : null
          }
        >
          <defs>
            <AreaGradient id={`grad-disk-${uid}`} color="oklch(0.66 0.16 205)" topOpacity={0.26} baseY={baseY} />
          </defs>
          {diskGeo.mode === "io" ? (
            <>
              {diskGeo.read.area && <path d={diskGeo.read.area} fill={`url(#grad-disk-${uid})`} />}
              {diskGeo.read.line && <path d={diskGeo.read.line} fill="none" stroke="oklch(0.68 0.15 205)" stroke-width={1.6} />}
              {diskGeo.write.line && <path d={diskGeo.write.line} fill="none" stroke="oklch(0.70 0.17 55)" stroke-width={1.5} />}
              {activeRow && syncX !== null && (
                <>
                  <circle cx={syncX} cy={yLog(activeRow.drLift, scales.io.domain)} r={3.5} fill="oklch(0.68 0.15 205)" stroke="var(--card)" stroke-width={1.5} />
                  <circle cx={syncX} cy={yLog(activeRow.dwLift, scales.io.domain)} r={3.5} fill="oklch(0.70 0.17 55)" stroke="var(--card)" stroke-width={1.5} />
                </>
              )}
            </>
          ) : (
            <>
              {diskGeo.used.area && <path d={diskGeo.used.area} fill={`url(#grad-disk-${uid})`} />}
              {diskGeo.used.line && <path d={diskGeo.used.line} fill="none" stroke="oklch(0.66 0.16 205)" stroke-width={1.65} />}
              {activeRow && syncX !== null && (
                <circle cx={syncX} cy={yLin(activeRow.disk_used, scales.disk.top)} r={3.5} fill="oklch(0.66 0.16 205)" stroke="var(--card)" stroke-width={1.5} />
              )}
            </>
          )}
        </SyncChartCard>
      </div>
    </div>
  )
}

export interface ExtendedResourceChartsProps {
  points: MetricPoint[]
  hours: number
  swapTotal?: number
  syncTs?: number | null
  onSyncTsChange?: (ts: number | null) => void
  zoomRange?: [number, number] | null
  onZoomRangeChange?: (range: [number, number] | null) => void
  connectGaps?: boolean
}

export function ExtendedResourceCharts({
  points,
  hours,
  swapTotal = 0,
  syncTs: extSyncTs,
  onSyncTsChange,
  zoomRange: extZoom,
  onZoomRangeChange,
  connectGaps = false,
}: ExtendedResourceChartsProps) {
  const uid = useId()
  const [measureRef, panelW] = useContainerWidth(380)
  const [localSync, setLocalSync] = useState<number | null>(null)
  const [localZoom, setLocalZoom] = useState<[number, number] | null>(null)
  const [thirdTab, setThirdTab] = useState<"swap" | "temp">("swap")

  const syncTs = extSyncTs !== undefined ? extSyncTs : localSync
  const setSyncTs = onSyncTsChange ?? setLocalSync
  const zoomRange = extZoom !== undefined ? extZoom : localZoom
  const setZoomRange = onZoomRangeChange ?? setLocalZoom

  const allRows = useMemo(() => points.map((p) => ({ ...p, ts: p.ts * 1000 })), [points])
  const rows = useMemo(() => sliceByZoom(allRows, zoomRange), [allRows, zoomRange])
  const gapped = useMemo(() => (connectGaps ? rows : withGaps(rows)), [rows, connectGaps])
  const activeRow = useMemo(() => (syncTs !== null ? findNearest(rows, syncTs) : null), [rows, syncTs])

  const hasTemp = useMemo(() => rows.some((r) => (r.temp ?? 0) > 0), [rows])
  const hasSwap = useMemo(() => swapTotal > 0 || rows.some((r) => (r.swap_used ?? 0) > 0), [rows, swapTotal])
  const thirdMode = hasSwap && hasTemp ? thirdTab : hasTemp ? "temp" : hasSwap ? "swap" : "steal"

  const minTs = rows[0]?.ts ?? 0
  const maxTs = rows[rows.length - 1]?.ts ?? 1
  const spanTs = Math.max(maxTs - minTs, 1)
  const height = 154
  const plotW = Math.max(90, panelW - PLOT_PAD.l - PLOT_PAD.r)
  const plotH = height - PLOT_PAD.t - PLOT_PAD.b
  const baseY = PLOT_PAD.t + plotH

  const xOf = (ts: number) => PLOT_PAD.l + ((ts - minTs) / spanTs) * plotW
  const tsOfX = (x: number) => minTs + Math.max(0, Math.min(1, (x - PLOT_PAD.l) / plotW)) * spanTs
  const effHours = zoomRange ? Math.max(0.25, (maxTs - minTs) / 3_600_000) : hours
  const xTicks = useMemo(() => timeTicks(minTs, maxTs, panelW < 360 ? 3 : 5), [minTs, maxTs, panelW])
  const fmtX = useMemo(() => tickClock(xTicks, effHours), [xTicks, effHours])
  const yLin = (v: number, top: number) => linearY(v, Math.max(top, 1), baseY, plotH)

  const scales = useMemo(() => {
    let maxConn = 0
    let maxProcs = 0
    let maxSwap = 0
    let maxTemp = 0
    let maxSteal = 0
    for (const r of rows) {
      maxConn = Math.max(maxConn, r.tcp ?? 0, r.udp ?? 0)
      maxProcs = Math.max(maxProcs, r.procs ?? 0)
      maxSwap = Math.max(maxSwap, r.swap_used ?? 0)
      maxTemp = Math.max(maxTemp, r.temp ?? 0)
      maxSteal = Math.max(maxSteal, r.cpu_max ?? r.cpu, r.cpu_steal ?? 0)
    }
    const connTop = axisTop(maxConn, 8, Math.max(maxConn * 1.25, 16))
    const procsTop = axisTop(maxProcs, 20, Math.max(maxProcs * 1.25, 40))
    const swapCap = Math.max(swapTotal, maxSwap, 1024 ** 2)
    const tempTop = axisTop(maxTemp, 40, Math.max(100, Math.ceil(maxTemp / 10) * 10))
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
    const top = scales.conn.top
    return {
      tcp: buildCurveAndArea(gapped, xOf, (r) => ("tcp" in r && r.tcp !== undefined ? yLin(r.tcp, top) : null), baseY, true, connectGaps),
      udp: buildCurveAndArea(gapped, xOf, (r) => ("udp" in r && r.udp !== undefined ? yLin(r.udp, top) : null), baseY, true, connectGaps),
    }
  }, [gapped, scales.conn.top, plotW, minTs, spanTs, connectGaps])

  const procsGeo = useMemo(
    () => buildCurveAndArea(gapped, xOf, (r) => ("procs" in r && r.procs !== undefined ? yLin(r.procs, scales.procs.top) : null), baseY, true, connectGaps),
    [gapped, scales.procs.top, plotW, minTs, spanTs, connectGaps],
  )

  const thirdGeo = useMemo(() => {
    if (thirdMode === "swap") {
      return {
        primary: buildCurveAndArea(gapped, xOf, (r) => ("swap_used" in r ? yLin(r.swap_used ?? 0, scales.swap.top) : null), baseY, true, connectGaps),
        secondary: null,
      }
    }
    if (thirdMode === "temp") {
      return {
        primary: buildCurveAndArea(gapped, xOf, (r) => ("temp" in r && (r.temp ?? 0) > 0 ? yLin(r.temp!, scales.temp.top) : null), baseY, true, connectGaps),
        secondary: null,
      }
    }
    const top = scales.steal.top
    return {
      primary: buildCurveAndArea(gapped, xOf, (r) => ("cpu" in r ? yLin(r.cpu_max ?? r.cpu, top) : null), baseY, true, connectGaps),
      secondary: buildCurveAndArea(gapped, xOf, (r) => ("cpu_steal" in r && (r.cpu_steal ?? 0) > 0 ? yLin(r.cpu_steal!, top) : null), baseY, true, connectGaps),
    }
  }, [gapped, thirdMode, scales.swap.top, scales.temp.top, scales.steal.top, plotW, minTs, spanTs, connectGaps])

  const drag = useMultiPanelDrag(rows, panelW, minTs, maxTs, tsOfX, setSyncTs, setZoomRange)
  const syncX = activeRow ? xOf(activeRow.ts) : null
  const thirdStroke = thirdMode === "temp" ? "oklch(0.65 0.20 25)" : "oklch(0.70 0.18 52)"

  const commonProps = (key: string) => ({
    panelW,
    height,
    xTicks,
    fmtX,
    xOf,
    syncX,
    dragRect: drag.rectOf(key),
    activeTs: activeRow?.ts,
    onPointerDown: (e: PointerEvent) => drag.onDown(key, e),
    onPointerMove: (e: PointerEvent) => drag.onMove(key, e),
    onPointerUp: drag.onUp,
    onPointerLeave: drag.onLeave,
    onDblClick: () => setZoomRange(null),
  })

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <SyncChartCard
        {...commonProps("conn")}
        measureRef={measureRef}
        title="网络连接数 (TCP / UDP)"
        readout={
          activeRow ? `${TIME_SHORT.format(activeRow.ts)} · TCP ${activeRow.tcp ?? 0} · UDP ${activeRow.udp ?? 0}` : "TCP 蓝线 · UDP 紫线"
        }
        yTicks={scales.conn.ticks.map((t) => ({ y: yLin(t, scales.conn.top), label: `${Math.round(t)}` }))}
        tooltip={
          drag.activeKey === "conn" && activeRow
            ? [
                { color: "oklch(0.60 0.20 255)", label: "TCP 连接", val: `${activeRow.tcp ?? 0}` },
                { color: "oklch(0.62 0.21 300)", label: "UDP 连接", val: `${activeRow.udp ?? 0}` },
              ]
            : null
        }
      >
        <defs>
          <AreaGradient id={`grad-tcp-${uid}`} color="oklch(0.60 0.20 255)" topOpacity={0.22} baseY={baseY} />
        </defs>
        {connGeo.tcp.area && <path d={connGeo.tcp.area} fill={`url(#grad-tcp-${uid})`} />}
        {connGeo.tcp.line && <path d={connGeo.tcp.line} fill="none" stroke="oklch(0.60 0.20 255)" stroke-width={1.6} />}
        {connGeo.udp.line && <path d={connGeo.udp.line} fill="none" stroke="oklch(0.62 0.21 300)" stroke-width={1.45} />}
        {activeRow && syncX !== null && (
          <>
            {activeRow.tcp !== undefined && <circle cx={syncX} cy={yLin(activeRow.tcp, scales.conn.top)} r={3.2} fill="oklch(0.60 0.20 255)" stroke="var(--card)" stroke-width={1.5} />}
            {activeRow.udp !== undefined && <circle cx={syncX} cy={yLin(activeRow.udp, scales.conn.top)} r={3.2} fill="oklch(0.62 0.21 300)" stroke="var(--card)" stroke-width={1.5} />}
          </>
        )}
      </SyncChartCard>

      <SyncChartCard
        {...commonProps("procs")}
        title="活跃进程数 (Procs)"
        readout={activeRow ? `${TIME_SHORT.format(activeRow.ts)} · ${activeRow.procs ?? 0} 个进程` : "系统活跃进程与线程数趋势"}
        yTicks={scales.procs.ticks.map((t) => ({ y: yLin(t, scales.procs.top), label: `${Math.round(t)}` }))}
        tooltip={
          drag.activeKey === "procs" && activeRow
            ? [{ color: "oklch(0.65 0.17 156)", label: "活跃进程", val: `${activeRow.procs ?? 0}` }]
            : null
        }
      >
        <defs>
          <AreaGradient id={`grad-procs-${uid}`} color="oklch(0.65 0.17 156)" topOpacity={0.24} baseY={baseY} />
        </defs>
        {procsGeo.area && <path d={procsGeo.area} fill={`url(#grad-procs-${uid})`} />}
        {procsGeo.line && <path d={procsGeo.line} fill="none" stroke="oklch(0.65 0.17 156)" stroke-width={1.6} />}
        {activeRow && syncX !== null && activeRow.procs !== undefined && (
          <circle cx={syncX} cy={yLin(activeRow.procs, scales.procs.top)} r={3.2} fill="oklch(0.65 0.17 156)" stroke="var(--card)" stroke-width={1.5} />
        )}
      </SyncChartCard>

      <SyncChartCard
        {...commonProps("third")}
        title={
          thirdMode === "swap"
            ? `Swap 交换区使用${swapTotal > 0 ? ` · ${bytes(swapTotal)}` : ""}`
            : thirdMode === "temp"
              ? "核心温度趋势 (°C)"
              : "CPU 峰值与超售趋势"
        }
        readout={
          activeRow
            ? thirdMode === "swap"
              ? `${TIME_SHORT.format(activeRow.ts)} · Swap ${bytes(activeRow.swap_used ?? 0)}${activeRow.temp ? ` · ${activeRow.temp.toFixed(1)}°C` : ""}`
              : thirdMode === "temp"
                ? `${TIME_SHORT.format(activeRow.ts)} · ${activeRow.temp ? `${activeRow.temp.toFixed(1)}°C` : "—"}`
                : `${TIME_SHORT.format(activeRow.ts)} · 峰 ${(activeRow.cpu_max ?? activeRow.cpu).toFixed(1)}%${activeRow.cpu_steal ? ` · Steal ${activeRow.cpu_steal.toFixed(1)}%` : ""}`
            : thirdMode === "swap"
              ? "交换空间占用历史趋势"
              : thirdMode === "temp"
                ? "传感器核心温度变化"
                : "CPU 区间峰值与 Steal 趋势"
        }
        headerExtra={
          hasSwap && hasTemp ? (
            <ModePillSwitch
              value={thirdMode as "swap" | "temp"}
              options={[["swap", "Swap"], ["temp", "温度"]]}
              onChange={setThirdTab}
            />
          ) : null
        }
        yTicks={
          thirdMode === "swap"
            ? scales.swap.ticks.map((t) => ({ y: yLin(t, scales.swap.top), label: axisBytes(t) }))
            : thirdMode === "temp"
              ? scales.temp.ticks.map((t) => ({ y: yLin(t, scales.temp.top), label: `${Math.round(t)}°C` }))
              : scales.steal.ticks.map((t) => ({ y: yLin(t, scales.steal.top), label: `${Math.round(t)}%` }))
        }
        tooltip={
          drag.activeKey === "third" && activeRow
            ? thirdMode === "swap"
              ? [
                  { color: "oklch(0.70 0.18 52)", label: "Swap 已用", val: bytes(activeRow.swap_used ?? 0) },
                  ...(activeRow.temp ? [{ color: "oklch(0.65 0.20 25)", label: "核心温度", val: `${activeRow.temp.toFixed(1)}°C` }] : []),
                ]
              : thirdMode === "temp"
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
      >
        <defs>
          <AreaGradient id={`grad-ext3-${uid}`} color={thirdStroke} topOpacity={0.24} baseY={baseY} />
        </defs>
        {thirdGeo.primary.area && <path d={thirdGeo.primary.area} fill={`url(#grad-ext3-${uid})`} />}
        {thirdGeo.primary.line && <path d={thirdGeo.primary.line} fill="none" stroke={thirdStroke} stroke-width={1.6} />}
        {thirdGeo.secondary?.line && (
          <path d={thirdGeo.secondary.line} fill="none" stroke="oklch(0.65 0.20 25)" stroke-width={1.35} stroke-dasharray="3 3" />
        )}
        {activeRow && syncX !== null && (thirdMode !== "temp" || (activeRow.temp ?? 0) > 0) && (
          <circle
            cx={syncX}
            cy={
              thirdMode === "swap"
                ? yLin(activeRow.swap_used ?? 0, scales.swap.top)
                : thirdMode === "temp"
                  ? yLin(activeRow.temp ?? 0, scales.temp.top)
                  : yLin(activeRow.cpu_max ?? activeRow.cpu, scales.steal.top)
            }
            r={3.2}
            fill={thirdStroke}
            stroke="var(--card)"
            stroke-width={1.5}
          />
        )}
      </SyncChartCard>
    </div>
  )
}
