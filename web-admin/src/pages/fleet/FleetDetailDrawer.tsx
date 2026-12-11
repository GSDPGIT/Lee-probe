import { useCallback, useEffect, useMemo, useState } from "react"
import { Activity, Cpu, Lock, MemoryStick, Network, RefreshCw, ShieldAlert, Sparkles, Terminal, Thermometer, XIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"
import { toast } from "sonner"

import { Segments } from "@/components/common"
import { CountryBadge } from "@/components/Flag"
import { nameText } from "@/components/pickers"
import { TrendChart } from "@/components/TrendChart"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { api, normalizePingSeries, reprobeNode } from "@/lib/api"
import type { LatencyMatrixResponse, MetricPoint, Node, NodeMetricsResponse, PingSeries } from "@/lib/api"
import { bytes, rate, uptime } from "@/lib/format"
import { ContainersSection, DiskList, GpuSection, HomelabSection, NodeBadgeSection, RoutesAndUnlocksSection, SecurityPostureSection, ServicesSection, SmartSection, UptimeStrip } from "./DrawerSections"
import { levelTextClass, StatusPill, UsageBar } from "./fleetUi"

type HorizonKey = "1h" | "6h" | "24h" | "7d"

const HORIZONS: readonly { key: HorizonKey; label: string; hours: number; points: number }[] = [
  { key: "1h", label: "1 小时", hours: 1, points: 120 },
  { key: "6h", label: "6 小时", hours: 6, points: 360 },
  { key: "24h", label: "24 小时", hours: 24, points: 360 },
  { key: "7d", label: "7 天", hours: 168, points: 336 },
]
const HORIZON_OPTIONS = HORIZONS.map((h) => ({ key: h.key, label: h.label }))
const SERIES_COLORS = ["#3b82f6", "#10b981", "#f59e0b", "#8b5cf6", "#f43f5e", "#06b6d4"]

function buildPingChart(seriesList: PingSeries[]) {
  if (!seriesList.length) return null
  const stampSet = new Set<number>()
  const lookup = seriesList.map((item) => {
    const byTs = new Map<number, number | null>()
    for (const pt of item.points ?? item.records ?? []) {
      const val = pt.latency ?? pt.avg ?? pt.ms ?? null
      stampSet.add(pt.ts)
      byTs.set(pt.ts, val !== null && val >= 0 ? val : null)
    }
    return { name: item.name, byTs }
  })
  const ts = [...stampSet].sort((a, b) => a - b)
  if (!ts.length) return null
  return {
    ts,
    series: lookup.map((row, idx) => ({
      label: row.name,
      color: SERIES_COLORS[idx % SERIES_COLORS.length],
      values: ts.map((t) => row.byTs.get(t) ?? null),
    })),
  }
}

export function FleetDetailDrawer({
  nodeId,
  initialNode,
  nodes,
  site,
  onOpenOps,
  onRefresh,
  onClose,
}: {
  nodeId: number
  initialNode: Node
  nodes: Node[]
  site: string
  onOpenOps?: (node: Node) => void
  onRefresh?: () => void
  onClose: () => void
}) {
  const node = nodes.find((item) => item.id === nodeId) ?? initialNode
  const live = node.metrics
  const nowSec = Math.floor(Date.now() / 1000)
  const muteRemain = (node.mute_until ?? 0) > nowSec ? (node.mute_until ?? 0) - nowSec : 0

  const [horizon, setHorizon] = useState<HorizonKey>("24h")
  const [reprobeBusy, setReprobeBusy] = useState(false)
  const [points, setPoints] = useState<MetricPoint[]>([])
  const [pingTracks, setPingTracks] = useState<PingSeries[]>([])
  const [matrix, setMatrix] = useState<LatencyMatrixResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState("")
  const [fetchNonce, setFetchNonce] = useState(0)

  const activeHorizon = HORIZONS.find((h) => h.key === horizon) ?? HORIZONS[2]

  const switchHorizon = useCallback((next: HorizonKey) => {
    setHorizon(next)
    setLoading(true)
    setLoadError("")
  }, [])

  const reloadCharts = useCallback(() => {
    setLoading(true)
    setLoadError("")
    setFetchNonce((n) => n + 1)
  }, [])

  useEffect(() => {
    let stale = false
    Promise.all([
      api<NodeMetricsResponse>(`/nodes/${nodeId}/metrics?hours=${activeHorizon.hours}&points=${activeHorizon.points}`),
      api<LatencyMatrixResponse>(`/latency-matrix?hours=${activeHorizon.hours}`).catch(() => null),
    ])
      .then(([histResp, matResp]) => {
        if (stale) return
        setPoints(Array.isArray(histResp.metrics) ? histResp.metrics : [])
        setPingTracks(normalizePingSeries(histResp))
        setMatrix(matResp)
        setLoadError("")
      })
      .catch((err: Error) => { if (!stale) setLoadError(err.message) })
      .finally(() => { if (!stale) setLoading(false) })
    return () => { stale = true }
  }, [nodeId, activeHorizon, fetchNonce])

  const stamps = useMemo(() => points.map((p) => p.ts), [points])
  const showSteal = useMemo(() => points.some((p) => (p.cpu_steal ?? 0) > 0.05), [points])
  const maxTemp = useMemo(() => points.reduce((hi, p) => (p.temp && p.temp > hi ? p.temp : hi), 0), [points])
  const pingPlot = useMemo(() => buildPingChart(pingTracks), [pingTracks])

  const memCap = live?.mem_total || node.mem_total || 0
  const swapCap = live?.swap_total || node.swap_total || 0
  const memPct = live && memCap > 0 ? Math.min(100, (live.mem_used / memCap) * 100) : 0
  const swapPct = live && swapCap > 0 ? Math.min(100, (live.swap_used / swapCap) * 100) : 0

  const matrixRow = matrix?.nodes.find((r) => r.node_id === node.id)
  const matrixTasks = (matrix?.tasks ?? []).filter((t) => matrixRow?.cells[String(t.id)] !== undefined)

  async function triggerReprobe() {
    setReprobeBusy(true)
    try {
      const resp = await reprobeNode(node.id)
      const notes = [
        resp.ip_rir_country ? `归属 ${resp.ip_rir_country}` : "已刷新归属",
        resp.agent_notified ? "已通知 Agent 立即重测路由与解锁" : "节点离线或未推送",
      ]
      toast.success(`重测已触发：${notes.join(" · ")}`)
      onRefresh?.()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setReprobeBusy(false)
    }
  }

  const specSummary = [
    node.os,
    node.kernel,
    node.arch,
    node.virt,
    node.agent_version && `Agent v${node.agent_version}`,
    live?.uptime ? `运行 ${uptime(live.uptime)}` : null,
  ].filter(Boolean).join(" · ") || "尚未收到系统规格上报"

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px] data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="fixed inset-y-0 right-0 z-50 flex h-dvh w-full max-w-2xl flex-col border-l bg-background shadow-2xl duration-200 outline-none data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=open]:animate-in data-[state=open]:slide-in-from-right"
        >
          <div className="flex items-start justify-between gap-4 border-b px-6 py-4">
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <DialogPrimitive.Title className="text-base font-semibold">{nameText(node.name)}</DialogPrimitive.Title>
                {node.country && <CountryBadge code={node.country} pinned={Boolean(node.country_pin)} />}
                <Badge variant={node.online ? "default" : "secondary"} className="font-normal">{node.online ? "在线" : "离线"}</Badge>
                {muteRemain > 0 && <StatusPill tone="info" className="tnum text-xs">维护中 · 剩 {uptime(muteRemain)}</StatusPill>}
                {!node.public && <Badge variant="outline" className="font-normal">私有节点</Badge>}
                {node.group && <Badge variant="secondary" className="font-normal">{node.group}</Badge>}
              </div>
              <DialogPrimitive.Description className="tnum text-xs text-muted-foreground">{specSummary}</DialogPrimitive.Description>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {onOpenOps && (
                <Button size="xs" variant="outline" disabled={reprobeBusy} onClick={triggerReprobe} title="立即重测该节点的原生 IP 归属与流媒体/AI 解锁状态">
                  <Sparkles className={`size-3.5 ${reprobeBusy ? "animate-pulse" : ""}`} />
                  {reprobeBusy ? "重测中…" : "重测 IP/解锁"}
                </Button>
              )}
              {onOpenOps && node.online && (
                <Button size="xs" variant="outline" onClick={() => onOpenOps(node)} title="打开零信任安全轻运维">
                  <Terminal className="size-3.5" /> 轻运维
                </Button>
              )}
              <DialogPrimitive.Close aria-label="关闭监控抽屉" className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
                <XIcon className="size-4" />
              </DialogPrimitive.Close>
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5 [scrollbar-gutter:stable]">
            <UptimeStrip sla={node.sla_30d} bars={node.uptime_bars} />

            <section className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2 rounded-xl border bg-muted/20 p-3.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-muted-foreground"><Cpu className="size-3.5" /> CPU 处理器</span>
                  <div className="tnum flex items-center gap-2">
                    {live?.temp !== undefined && live.temp > 0 && (
                      <span className={`inline-flex items-center gap-0.5 font-medium ${levelTextClass(live.temp, 72, 85)}`}>
                        <Thermometer className="size-3" />{live.temp.toFixed(1)}°C
                      </span>
                    )}
                    <span className={`text-sm font-semibold ${live ? levelTextClass(live.cpu, 75, 90) : ""}`}>
                      {live ? `${live.cpu.toFixed(1)}%` : "—"}
                    </span>
                  </div>
                </div>
                {live && <UsageBar percent={live.cpu} warn={75} crit={90} />}
                <div className="truncate text-xs text-muted-foreground" title={node.cpu_name}>
                  {node.cpu_name || "未知型号"}
                  {node.cpu_cores > 0 && <span className="tnum"> · {node.cpu_cores} 核</span>}
                </div>
                {live && (
                  <div className="tnum flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                    <span>负载 {live.load.map((v) => v.toFixed(2)).join(" / ")}</span>
                    {live.cpu_steal !== undefined && <span className={levelTextClass(live.cpu_steal, 10, 25)}>超售 Steal {live.cpu_steal.toFixed(1)}%</span>}
                    {live.cpu_iowait !== undefined && <span>IOWait {live.cpu_iowait.toFixed(1)}%</span>}
                  </div>
                )}
              </div>

              <div className="space-y-2 rounded-xl border bg-muted/20 p-3.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-muted-foreground"><MemoryStick className="size-3.5" /> 内存与交换分区</span>
                  <span className={`tnum text-sm font-semibold ${live ? levelTextClass(memPct, 80, 92) : ""}`}>
                    {live && memCap > 0 ? `${memPct.toFixed(1)}%` : "—"}
                  </span>
                </div>
                {live && memCap > 0 && <UsageBar percent={memPct} warn={80} crit={92} />}
                <div className="tnum text-xs text-muted-foreground">
                  {live ? `${bytes(live.mem_used)} / ${bytes(memCap)}` : bytes(memCap)}
                  {live?.mem_cached !== undefined && live.mem_cached > 0 && `（缓存 ${bytes(live.mem_cached)}）`}
                </div>
                <div className="tnum flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span>Swap：{swapCap > 0 ? `${live ? bytes(live.swap_used) : "0 B"} / ${bytes(swapCap)} (${swapPct.toFixed(0)}%)` : "未启用"}</span>
                  {(live?.oom_kills ?? 0) > 0 && (
                    <span className="inline-flex items-center gap-0.5 font-medium text-over">
                      <ShieldAlert className="size-3" /> OOM {live!.oom_kills} 次
                    </span>
                  )}
                </div>
              </div>

              <div className="space-y-1.5 rounded-xl border bg-muted/20 p-3.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-muted-foreground"><Network className="size-3.5" /> 实时网络与流量</span>
                  {live && <span className="tnum text-xs font-medium">↑ {rate(live.net_tx)} · ↓ {rate(live.net_rx)}</span>}
                </div>
                <div className="tnum text-xs text-muted-foreground">
                  本期：↑ {bytes(node.month_tx, undefined, node.traffic_base)} · ↓ {bytes(node.month_rx, undefined, node.traffic_base)}
                </div>
                <div className="tnum text-[11px] text-muted-foreground">
                  累计：↑ {bytes(node.total_tx, undefined, node.traffic_base)} · ↓ {bytes(node.total_rx, undefined, node.traffic_base)}
                </div>
              </div>

              <div className="space-y-1.5 rounded-xl border bg-muted/20 p-3.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-muted-foreground"><Activity className="size-3.5" /> 连接数与磁盘吞吐</span>
                  {live && <span className="tnum text-xs font-medium">进程 {live.procs}</span>}
                </div>
                <div className="tnum text-xs text-muted-foreground">{live ? `活跃连接：TCP ${live.tcp} · UDP ${live.udp}` : "节点当前离线"}</div>
                <div className="tnum text-[11px] text-muted-foreground">
                  {live && (live.disk_read !== undefined || live.disk_write !== undefined)
                    ? `块设备 IO：读 ${rate(live.disk_read ?? 0)} · 写 ${rate(live.disk_write ?? 0)}`
                    : `上报周期：${node.interval ? `${node.interval} 秒` : "默认"}`}
                </div>
              </div>
            </section>

            <ServicesSection services={live?.services} />
            <SecurityPostureSection netDiag={node.net_diag} rblHits={node.rbl_hits} sshFailed={live?.ssh_failed} sshStatus={live?.ssh_status} />
            <HomelabSection pve={live?.pve} zfs={live?.zfs} ups={live?.ups} />
            <RoutesAndUnlocksSection routes={live?.routes} unlocks={live?.unlocks} />
            <GpuSection gpus={live?.gpus} />
            <DiskList disks={live?.disks} totalUsed={live?.disk_used ?? 0} totalSize={live?.disk_total || node.disk_total || 0} />
            <SmartSection smart={live?.smart} />
            <ContainersSection containers={live?.containers} running={live?.containers_running} total={live?.containers_total} />
            <NodeBadgeSection node={node} site={site} />

            <section className="space-y-3 border-t pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium">历史趋势曲线</h3>
                <div className="flex items-center gap-2">
                  <Segments label="时间范围" value={horizon} onPick={switchHorizon} options={HORIZON_OPTIONS} />
                  <Button variant="ghost" size="icon" className="size-8" disabled={loading} onClick={reloadCharts} title="刷新历史数据" aria-label="刷新历史数据">
                    <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
                  </Button>
                </div>
              </div>
              {loadError && <p className="text-xs text-destructive">读取历史数据失败：{loadError}</p>}
              <div className="space-y-3">
                <TrendChart
                  title="CPU 使用率"
                  subtitle={maxTemp > 0 ? `最高温度 ${maxTemp.toFixed(1)}°C` : undefined}
                  timestamps={stamps}
                  hours={activeHorizon.hours}
                  fixedMax={100}
                  formatValue={(v) => `${v.toFixed(1)}%`}
                  series={[
                    { label: "CPU", color: "#3b82f6", fill: true, values: points.map((p) => p.cpu) },
                    ...(showSteal ? [{ label: "Steal", color: "#f59e0b", values: points.map((p) => p.cpu_steal ?? 0) }] : []),
                  ]}
                />
                <TrendChart
                  title="内存占用"
                  subtitle={memCap > 0 ? `总量 ${bytes(memCap)}` : undefined}
                  timestamps={stamps}
                  hours={activeHorizon.hours}
                  fixedMax={memCap > 0 ? 100 : undefined}
                  formatValue={(v) => (memCap > 0 ? `${v.toFixed(1)}%` : bytes(v))}
                  series={[
                    { label: "内存", color: "#8b5cf6", fill: true, values: points.map((p) => (memCap > 0 ? Math.min(100, (p.mem_used / memCap) * 100) : p.mem_used)) },
                    ...(swapCap > 0 ? [{ label: "Swap", color: "#64748b", values: points.map((p) => Math.min(100, (p.swap_used / swapCap) * 100)) }] : []),
                  ]}
                />
                <TrendChart
                  title="网络吞吐速率"
                  timestamps={stamps}
                  hours={activeHorizon.hours}
                  formatValue={(v) => rate(v)}
                  series={[
                    { label: "下行", color: "#06b6d4", fill: true, values: points.map((p) => p.net_rx) },
                    { label: "上行", color: "#10b981", fill: true, values: points.map((p) => p.net_tx) },
                  ]}
                />
                {pingPlot && (
                  <TrendChart title="探测延迟曲线" timestamps={pingPlot.ts} hours={activeHorizon.hours} formatValue={(v) => `${Math.round(v)} ms`} series={pingPlot.series} />
                )}
                {matrixTasks.length > 0 && (
                  <div className="rounded-xl border bg-muted/20 p-3.5">
                    <h4 className="mb-2.5 text-xs font-medium">服务拨测与三网延迟（近 {activeHorizon.label}）</h4>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {matrixTasks.map((task) => {
                        const cell = matrixRow!.cells[String(task.id)]
                        const jitter = cell.jitter ?? task.last_jitter ?? null
                        const lossTone = cell.loss >= 10 ? "text-over font-medium" : cell.loss > 0 ? "text-near" : ""
                        return (
                          <div key={task.id} className="flex items-center justify-between gap-2 rounded-lg border bg-background/60 px-3 py-2 text-xs">
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex items-center gap-1.5">
                                <Badge variant="outline" className="px-1 py-0 text-[10px] font-normal uppercase">{task.kind}</Badge>
                                <span className="truncate font-medium">{task.name}</span>
                              </div>
                              {(task.last_status !== null || task.cert_days !== null) && (
                                <div className="tnum flex items-center gap-2 text-[11px] text-muted-foreground">
                                  {task.last_status !== null && <span>HTTP {task.last_status}</span>}
                                  {task.cert_days !== null && (
                                    <span className={task.cert_days < 7 ? "text-over" : task.cert_days < 14 ? "text-near" : ""}>
                                      <Lock className="mr-0.5 inline size-2.5" />
                                      {task.cert_days < 0 ? `过期 ${Math.abs(task.cert_days)}天` : `${task.cert_days}天`}
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                            <div className="tnum shrink-0 text-right">
                              <div className="font-medium">
                                {cell.latest !== null && cell.latest >= 0 ? `${Math.round(cell.latest)} ms` : "超时"}
                                {jitter !== null && jitter >= 0 && <span className="ml-1 text-[11px] font-normal text-muted-foreground">±{Math.round(jitter)}ms</span>}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                均 {cell.avg !== null ? `${Math.round(cell.avg)}ms` : "—"} · <span className={lossTone}>丢包 {cell.loss.toFixed(1)}%</span>
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            </section>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
