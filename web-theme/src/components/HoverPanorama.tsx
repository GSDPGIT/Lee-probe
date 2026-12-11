import { useEffect, useState } from "preact/hooks"
import { fetchNodeHistory, peekNodeHistory, type HistoryResponse, type Node } from "@/lib/api"
import type { HoverPanoramaConfig, TargetCurrency } from "@/lib/config"
import type { HoverPopoverLayout } from "@/lib/hoverIntent"
import {
  carrierName,
  CountryFlag,
  IpNativeBadge,
  ipNativeStatus,
  isCrossRegionUnlock,
  RemarkPills,
  routePillClass,
  StatusBadge,
  unlockShortLabel,
} from "@/components/Badges"
import { LatencyChart, ResourceCharts } from "@/components/Charts"
import { IconArrowDown, IconArrowUp, IconX } from "@/components/Glyphs"
import { cn } from "@/lib/cn"
import {
  baseOf,
  bytes,
  cpuName,
  cycle,
  distroShort,
  expiresIn,
  FOREVER,
  isInMaintenance,
  money,
  monthlyCost,
  monthUsage,
  osName,
  pair,
  percent,
  rate,
  remainingValue,
  shortMoney,
  splitRemarks,
  trafficResetCountdown,
} from "@/lib/format"

const RANGES = [
  { hours: 1, label: "1小时" },
  { hours: 6, label: "6小时" },
  { hours: 24, label: "1天" },
  { hours: 168, label: "7天" },
] as const

function SectionCard({
  title,
  badge,
  extra,
  children,
  className,
}: {
  title: string
  badge?: string | null
  extra?: preact.ComponentChildren
  children: preact.ComponentChildren
  className?: string
}) {
  return (
    <div className={cn("rounded-lg border border-border/70 bg-card/70 p-3", className)}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-semibold tracking-tight text-foreground">{title}</span>
          {extra}
        </div>
        {badge && <span className="tnum text-[10px] text-muted-foreground">{badge}</span>}
      </div>
      {children}
    </div>
  )
}

export function HoverPanorama({
  node,
  layout,
  hoverConfig,
  targetCurrency,
  popoverRef,
  onEnter,
  onLeave,
  onClose,
  onOpenDetail,
}: {
  node: Node
  layout: HoverPopoverLayout
  hoverConfig: HoverPanoramaConfig
  targetCurrency: TargetCurrency
  popoverRef?: { current: HTMLDivElement | null }
  onEnter: () => void
  onLeave: (relatedTarget: EventTarget | null) => void
  onClose: () => void
  onOpenDetail: (id: number) => void
}) {
  const needsHistory = hoverConfig.hover_show_latency || hoverConfig.hover_show_resources
  const historySeries: "all" | "metrics" | "ping" =
    hoverConfig.hover_show_latency && hoverConfig.hover_show_resources
      ? "all"
      : hoverConfig.hover_show_latency
        ? "ping"
        : "metrics"

  const [hours, setHours] = useState(24)
  const key = `${node.id}:${hours}:${historySeries}`
  const cachedData = needsHistory ? peekNodeHistory(node.id, hours, historySeries, 480) : null
  const [state, setState] = useState<{ key: string; data: HistoryResponse | null; err: string }>(() => ({
    key: cachedData ? key : "",
    data: cachedData,
    err: "",
  }))

  useEffect(() => {
    if (!needsHistory) return
    const warm = peekNodeHistory(node.id, hours, historySeries, 480)
    if (warm) {
      setState({ key, data: warm, err: "" })
      return
    }
    let active = true
    fetchNodeHistory(node.id, hours, historySeries, 480)
      .then((res) => {
        if (active) setState({ key, data: res, err: "" })
      })
      .catch((e: Error) => {
        if (active) setState({ key, data: null, err: e.message })
      })
    return () => {
      active = false
    }
  }, [node.id, hours, historySeries, key, needsHistory])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const resolvedData = state.key === key ? state.data : cachedData
  const resolvedErr = state.key === key ? state.err : ""
  const loading = needsHistory && resolvedData === null && !resolvedErr && state.key !== key
  const m = node.online ? node.metrics : null
  const base = baseOf(node)
  const routes = m?.routes ?? []
  const unlocks = m?.unlocks ?? []
  const showRoutesOrUnlocks = hoverConfig.hover_show_routes || hoverConfig.hover_show_unlocks

  // Collect health alerts for `hover_show_alerts`
  const alerts: { tone: "danger" | "warn"; title: string; detail: string }[] = []
  if (hoverConfig.hover_show_alerts) {
    if (!node.online) {
      alerts.push({
        tone: isInMaintenance(node) ? "warn" : "danger",
        title: isInMaintenance(node) ? "节点维护中" : "节点离线",
        detail: isInMaintenance(node) ? "处于计划维护静音窗口" : "心跳超时，暂未收到实时上报",
      })
    }
    if (node.net_diag === "ip_blocked") {
      alerts.push({ tone: "danger", title: "跨境 IP 疑似被墙", detail: "ICMP/TCP 跨境不可达，节点本身仍在线" })
    } else if (node.net_diag === "port_blocked") {
      alerts.push({ tone: "warn", title: "服务端口阻断", detail: "ICMP 可达但目标服务端口不可连接" })
    }
    if (node.rbl_hits && node.rbl_hits.length > 0) {
      alerts.push({ tone: "danger", title: `DNSBL 黑名单命中 ×${node.rbl_hits.length}`, detail: node.rbl_hits.join(", ") })
    }
    if (m) {
      if ((m.oom_kills ?? 0) > 0) {
        alerts.push({ tone: "danger", title: `OOM Kill ×${m.oom_kills}`, detail: "内核曾触发内存溢出强制终止进程" })
      }
      const downSvcs = (m.services ?? []).filter((s) => !s.ok)
      if (downSvcs.length > 0) {
        alerts.push({
          tone: "danger",
          title: `${downSvcs.length} 项守护服务异常`,
          detail: downSvcs.map((s) => `${s.name}(${s.detail || "down"})`).join(" · "),
        })
      }
      if (m.cpu >= 85) {
        alerts.push({ tone: m.cpu >= 95 ? "danger" : "warn", title: `CPU 高负载 ${m.cpu.toFixed(1)}%`, detail: `Load ${(m.load ?? []).map((v) => v.toFixed(2)).join(" ")}` })
      }
      const memPct = percent(m.mem_used, m.mem_total)
      if (memPct >= 85) {
        alerts.push({ tone: memPct >= 95 ? "danger" : "warn", title: `内存占用偏高 ${memPct.toFixed(1)}%`, detail: pair(m.mem_used, m.mem_total) })
      }
      const diskPct = percent(m.disk_used, m.disk_total)
      if (diskPct >= 85) {
        alerts.push({ tone: diskPct >= 95 ? "danger" : "warn", title: `磁盘空间偏紧 ${diskPct.toFixed(1)}%`, detail: pair(m.disk_used, m.disk_total) })
      }
      if (m.temp && m.temp >= 75) {
        alerts.push({ tone: m.temp >= 85 ? "danger" : "warn", title: `CPU 温度偏高 ${Math.round(m.temp)}°C`, detail: "请注意散热与功耗" })
      }
      const badZfs = (m.zfs ?? []).filter((z) => (z.health ?? "").toUpperCase() !== "ONLINE")
      if (badZfs.length > 0) {
        alerts.push({ tone: "danger", title: "ZFS 存储池降级", detail: badZfs.map((z) => `${z.name}:${z.health}`).join(" · ") })
      }
      if (m.ups?.status && (m.ups.status.toUpperCase().includes("OB") || m.ups.status.toUpperCase().includes("LB"))) {
        alerts.push({ tone: "warn", title: "UPS 正在电池供电", detail: `${m.ups.status}${m.ups.charge_pct != null ? ` (${Math.round(m.ups.charge_pct)}%)` : ""}` })
      }
    }
  }

  const mUsed = monthUsage(node)
  const resetDays = trafficResetCountdown(node.traffic_reset_day)
  const remVal = remainingValue(node, targetCurrency)
  const moCost = monthlyCost(node, targetCurrency)
  const expDays = expiresIn(node)
  const remarkTags = splitRemarks(node.public_remark || node.remark)

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={`${node.name} 全景视图`}
      onMouseEnter={(e) => {
        e.stopPropagation()
        onEnter()
      }}
      onMouseLeave={(e) => {
        e.stopPropagation()
        onLeave(e.relatedTarget)
      }}
      className="fixed z-[45] overflow-visible"
      style={{
        left: `${layout.left}px`,
        width: `${layout.width}px`,
        top: layout.top !== undefined ? `${layout.top}px` : undefined,
        bottom: layout.bottom !== undefined ? `${layout.bottom}px` : undefined,
      }}
    >
      {/* Invisible card-scoped hover corridor bridge so moving card -> popup never hits cards underneath */}
      {layout.bridgeWidth > 0 && (
        <div
          aria-hidden="true"
          className="absolute"
          style={{
            left: `${layout.bridgeLeft}px`,
            width: `${layout.bridgeWidth}px`,
            height: `${layout.bridgeHeight}px`,
            top: layout.placement === "below" ? `${-layout.bridgeHeight}px` : undefined,
            bottom: layout.placement === "above" ? `${-layout.bridgeHeight}px` : undefined,
          }}
        />
      )}
      <div
        className="surface flex flex-col overflow-hidden shadow-2xl ring-1 ring-border/80"
        style={{
          maxHeight: `${layout.maxHeight}px`,
          backgroundColor: "var(--popover)",
          backgroundImage: "none",
        }}
      >
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/75 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <CountryFlag code={node.country} />
          <span className="truncate text-sm font-semibold text-foreground">{node.name}</span>
          <StatusBadge node={node} />
          <span className="hidden truncate text-[11px] text-muted-foreground md:inline">
            {[distroShort(node.os), node.cpu_name ? `${cpuName(node.cpu_name)} ×${node.cpu_cores}核` : `${node.cpu_cores}核`]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {needsHistory && (
            <div className="inline-flex rounded-lg bg-muted/70 p-0.5 text-[11px]">
              {RANGES.map((r) => (
                <button
                  key={r.hours}
                  type="button"
                  onClick={() => setHours(r.hours)}
                  className={cn(
                    "rounded-md px-2 py-0.5 font-medium transition-colors",
                    hours === r.hours ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {r.label}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            onClick={() => {
              onClose()
              onOpenDetail(node.id)
            }}
            className="rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground shadow-2xs transition-opacity hover:opacity-90"
          >
            完整详情 →
          </button>
          <button
            type="button"
            aria-label="关闭浮窗"
            onClick={onClose}
            className="inline-flex size-7 items-center justify-center rounded-lg border bg-card text-muted-foreground hover:text-foreground"
          >
            <IconX className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Customized Panorama Body */}
      <div className="space-y-3 overflow-y-auto p-3.5">
        {/* Routes & Unlocks (Instant zero-latency telemetry cards) */}
        {showRoutesOrUnlocks && (
          <div className={cn("grid gap-2.5", hoverConfig.hover_show_routes && hoverConfig.hover_show_unlocks && "md:grid-cols-2")}>
            {hoverConfig.hover_show_routes && (
              <SectionCard title="三网回程路由" badge={routes.length > 0 ? `${routes.length} 条线路` : null}>
                {routes.length > 0 ? (
                  <div className="grid gap-1.5 sm:grid-cols-3">
                    {routes.map((r, i) => (
                      <div
                        key={`${r.carrier}-${i}`}
                        className="flex flex-col gap-0.5 rounded-md border border-border/60 bg-background/50 px-2.5 py-1.5"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-[10.5px] font-semibold text-foreground">{carrierName(r.carrier)}</span>
                          <span
                            className={cn(
                              "rounded px-1.5 py-px text-[10px] font-semibold ring-1 ring-inset",
                              routePillClass(r.line),
                            )}
                          >
                            {r.line}
                          </span>
                        </div>
                        <div className="tnum flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
                          <span className="truncate" title={r.detail}>
                            {r.detail || "直连回程"}
                          </span>
                          {r.rtt_ms != null && Number.isFinite(r.rtt_ms) && (
                            <span className="shrink-0 font-medium text-foreground/85">{Math.round(r.rtt_ms)}ms</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-muted-foreground">暂无回程路由数据</p>
                )}
              </SectionCard>
            )}

            {hoverConfig.hover_show_unlocks && (
              <SectionCard
                title="流媒体 / AI 解锁"
                extra={<IpNativeBadge node={node} compact />}
                badge={
                  unlocks.length > 0
                    ? `${unlocks.filter((u) => u.status === "ok" || u.status === "org").length}/${unlocks.length} 可用`
                    : null
                }
              >
                {unlocks.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {unlocks.map((u, i) => {
                      const isOk = u.status === "ok"
                      const isOrg = u.status === "org"
                      const cross = isCrossRegionUnlock(node, u)
                      const isNative = ipNativeStatus(node)?.kind === "native"
                      const tipDesc = isOk
                        ? cross
                          ? "跨区 / DNS 解锁"
                          : isNative
                            ? "原生全量解锁"
                            : "全量解锁"
                        : isOrg
                          ? "仅自制剧解锁"
                          : "未解锁"
                      return (
                        <span
                          key={`${u.service}-${i}`}
                          title={`${u.service}${u.region ? ` (${u.region})` : ""}: ${tipDesc}`}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium ring-1 ring-inset",
                            isOk
                              ? cross
                                ? "bg-brand/12 text-brand ring-brand/28"
                                : "bg-online/12 text-online ring-online/28"
                              : isOrg
                                ? "bg-warn/12 text-warn ring-warn/28"
                                : "bg-muted/70 text-muted-foreground line-through opacity-75 ring-border",
                          )}
                        >
                          <span>{unlockShortLabel(u)}</span>
                          {isOrg && <span className="text-[9px] opacity-85">自制</span>}
                        </span>
                      )
                    })}
                  </div>
                ) : (
                  <p className="text-[11px] text-muted-foreground">暂无流媒体 / AI 解锁数据</p>
                )}
              </SectionCard>
            )}
          </div>
        )}

        {/* History Charts (Only fetched & rendered when latency or resources toggle is enabled) */}
        {needsHistory &&
          (loading ? (
            <div className="grid gap-3 md:grid-cols-2">
              {hoverConfig.hover_show_resources &&
                [0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-36 animate-pulse rounded-lg border border-border/60 bg-muted/40" />
                ))}
              {hoverConfig.hover_show_latency && (
                <div className="h-52 animate-pulse rounded-lg border border-border/60 bg-muted/40 md:col-span-2" />
              )}
            </div>
          ) : resolvedErr ? (
            <div className="rounded-lg border border-danger/25 bg-danger/5 py-6 text-center text-xs text-danger">
              读取历史监控数据失败：{resolvedErr}
            </div>
          ) : resolvedData ? (
            <>
              {hoverConfig.hover_show_resources &&
                (resolvedData.metrics.length > 0 ? (
                  <ResourceCharts
                    points={resolvedData.metrics}
                    hours={hours}
                    memTotal={node.mem_total}
                    diskTotal={node.disk_total}
                    compact
                  />
                ) : (
                  <SectionCard title="系统资源历史">
                    <p className="text-[11px] text-muted-foreground">暂无该时间段的历史资源监控数据</p>
                  </SectionCard>
                ))}
              {hoverConfig.hover_show_latency && (
                <LatencyChart
                  ping={resolvedData.ping}
                  probes={resolvedData.probes}
                  loss={resolvedData.loss}
                  probeMeta={resolvedData.probe_meta}
                  hours={hours}
                  compact
                  embedded
                />
              )}
            </>
          ) : null)}

        {/* Optional Rich Instant Telemetry Panels */}
        {hoverConfig.hover_show_hardware && (
          <SectionCard title="硬件与系统规格" badge={node.agent_version ? `Agent v${node.agent_version}` : null}>
            <div className="tnum grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">处理器</div>
                <div className="truncate font-medium text-foreground" title={node.cpu_name}>
                  {node.cpu_name ? cpuName(node.cpu_name) : "—"}
                </div>
                <div className="text-[10px] text-muted-foreground">{node.cpu_cores} 核 · {node.arch || "—"}</div>
              </div>
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">内存 / Swap</div>
                <div className="font-medium text-foreground">{bytes(node.mem_total)}</div>
                <div className="text-[10px] text-muted-foreground">Swap {bytes(node.swap_total)}</div>
              </div>
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">磁盘与虚拟化</div>
                <div className="font-medium text-foreground">{bytes(node.disk_total)}</div>
                <div className="text-[10px] uppercase text-muted-foreground">{node.virt || "Baremetal"}</div>
              </div>
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">操作系统 / 内核</div>
                <div className="truncate font-medium text-foreground" title={node.os}>
                  {node.os ? osName(node.os) : "—"}
                </div>
                <div className="truncate text-[10px] text-muted-foreground" title={node.kernel}>
                  {node.kernel || "—"}
                </div>
              </div>
            </div>
            {m?.gpus && m.gpus.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5 text-[10.5px]">
                {m.gpus.map((g, i) => (
                  <span key={i} className="tnum rounded bg-brand/10 px-2 py-0.5 font-medium text-brand">
                    GPU: {g.name} · {Math.round(g.util ?? 0)}%
                    {g.temp != null && Number.isFinite(g.temp) ? ` · ${Math.round(g.temp)}°C` : ""}
                  </span>
                ))}
              </div>
            )}
          </SectionCard>
        )}

        {hoverConfig.hover_show_traffic && (
          <SectionCard
            title="实时速率与流量汇总"
            badge={resetDays !== null ? (resetDays === 0 ? "今日重置" : `${resetDays} 天后重置`) : null}
          >
            <div className="tnum grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">实时带宽</div>
                <div className="mt-0.5 flex items-center gap-1 font-semibold text-foreground">
                  <IconArrowDown className="size-3 text-online" />
                  {m ? rate(m.net_rx) : "—"}
                </div>
                <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                  <IconArrowUp className="size-3 text-brand" />
                  {m ? rate(m.net_tx) : "—"}
                </div>
              </div>
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">今日流量</div>
                <div className="mt-0.5 font-semibold text-foreground">{bytes(node.day_rx + node.day_tx, undefined, base)}</div>
                <div className="text-[10px] text-muted-foreground">
                  ↓{bytes(node.day_rx, undefined, base)} · ↑{bytes(node.day_tx, undefined, base)}
                </div>
              </div>
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">当月用量</div>
                <div className="mt-0.5 font-semibold text-foreground">
                  {node.traffic_limit > 0 ? pair(mUsed, node.traffic_limit, base) : bytes(mUsed, undefined, base)}
                </div>
                <div className="text-[10px] text-muted-foreground">
                  {node.traffic_limit > 0 ? `${percent(mUsed, node.traffic_limit).toFixed(1)}% 限额` : "不限月流量"}
                </div>
              </div>
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">累计总流量</div>
                <div className="mt-0.5 font-semibold text-foreground">{bytes(node.total_rx + node.total_tx, undefined, base)}</div>
                <div className="text-[10px] text-muted-foreground">
                  ↓{bytes(node.total_rx, undefined, base)} · ↑{bytes(node.total_tx, undefined, base)}
                </div>
              </div>
            </div>
          </SectionCard>
        )}

        {hoverConfig.hover_show_containers && (
          <SectionCard
            title="Docker 容器与进程概览"
            badge={
              m
                ? `TCP ${m.tcp ?? 0} · UDP ${m.udp ?? 0} · 进程 ${m.procs ?? 0}`
                : "节点离线"
            }
          >
            {m?.containers && m.containers.length > 0 ? (
              <div className="grid gap-1.5 sm:grid-cols-2">
                {m.containers.slice(0, 8).map((c, idx) => (
                  <div
                    key={`${c.name}-${idx}`}
                    className="tnum flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/50 px-2.5 py-1 text-[11px]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          c.state === "running" ? "bg-online" : "bg-danger",
                        )}
                      />
                      <span className="truncate font-medium text-foreground">{c.name}</span>
                    </span>
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      {(c.cpu ?? 0).toFixed(1)}% · {bytes(c.mem ?? 0)}
                    </span>
                  </div>
                ))}
                {m.containers.length > 8 && (
                  <div className="col-span-full text-[10px] text-muted-foreground">
                    另有 {m.containers.length - 8} 个容器，点击「完整详情」查看全部
                  </div>
                )}
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                {m ? "当前节点未上报运行中的 Docker 容器" : "节点离线，暂无容器与进程快照"}
              </p>
            )}
          </SectionCard>
        )}

        {hoverConfig.hover_show_alerts && (
          <SectionCard title="健康告警明细" badge={alerts.length > 0 ? `${alerts.length} 项告警` : "健康"}>
            {alerts.length > 0 ? (
              <div className="space-y-1.5">
                {alerts.map((a, idx) => (
                  <div
                    key={idx}
                    className={cn(
                      "flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-[11px]",
                      a.tone === "danger"
                        ? "border-danger/30 bg-danger/8 text-danger"
                        : "border-warn/30 bg-warn/8 text-warn",
                    )}
                  >
                    <span className="font-semibold">{a.title}</span>
                    <span className="truncate text-[10px] opacity-90">{a.detail}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="inline-flex items-center gap-1.5 rounded-md bg-online/10 px-2.5 py-1 text-[11px] font-medium text-online">
                <span className="size-1.5 rounded-full bg-online" />
                全部健康指标正常 · 无活跃告警
              </div>
            )}
          </SectionCard>
        )}

        {hoverConfig.hover_show_billing && (
          <SectionCard title="资产与账单估值" badge={targetCurrency}>
            <div className="tnum grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">续费价格</div>
                <div className="font-semibold text-foreground">
                  {node.price > 0 ? `${money(node.price, node.currency)} / ${cycle(node.billing_cycle)}` : "免费"}
                </div>
              </div>
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">折算月均 / 年费</div>
                <div className="font-semibold text-foreground">
                  {moCost > 0 ? `${shortMoney(moCost, targetCurrency)}/月` : "—"}
                </div>
                {moCost > 0 && (
                  <div className="text-[10px] text-muted-foreground">年 {shortMoney(moCost * 12, targetCurrency)}</div>
                )}
              </div>
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">剩余价值</div>
                <div className="font-semibold text-online">
                  {remVal !== null && remVal > 0 ? shortMoney(remVal, targetCurrency) : "—"}
                </div>
              </div>
              <div className="rounded-md bg-muted/45 px-2.5 py-1.5">
                <div className="text-[10px] text-muted-foreground">到期状态</div>
                <div className="font-semibold text-foreground">
                  {expDays === null ? FOREVER : expDays < 0 ? `已过期 ${-expDays} 天` : expDays === 0 ? "今日到期" : `剩 ${expDays} 天`}
                </div>
                {node.expires_at && <div className="text-[10px] text-muted-foreground">{node.expires_at}</div>}
              </div>
            </div>
          </SectionCard>
        )}

        {hoverConfig.hover_show_tags && (
          <SectionCard title="节点标签与备注">
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="rounded bg-muted px-2 py-0.5 text-muted-foreground">
                分组：{node.group || "未分组"}
              </span>
              {node.country && (
                <span className="rounded bg-muted px-2 py-0.5 text-muted-foreground">地区：{node.country}</span>
              )}
              {remarkTags.length > 0 ? (
                <RemarkPills node={node} />
              ) : (
                <span className="text-muted-foreground">暂无自定义备注标签</span>
              )}
            </div>
          </SectionCard>
        )}
      </div>
      </div>
    </div>
  )
}
