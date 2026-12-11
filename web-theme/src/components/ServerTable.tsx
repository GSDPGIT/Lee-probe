import { memo } from "@/lib/memo"
import { useEffect, useMemo, useState } from "preact/hooks"
import type { ComponentChildren, ComponentType } from "preact"
import { fetchNodeHistory, type HistoryResponse, type Node, type PingPoint, type ProbeMeta } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
import {
  BillingBadges,
  CountryFlag,
  EdgeTelemetryPills,
  RemarkPills,
  RouteUnlockPills,
  TempBadge,
  WorkloadBadges,
} from "@/components/Badges"
import { IconChevronDown, IconChevronRight, IconShare, IconSort, OsIcon } from "@/components/Glyphs"
import { MiniBar } from "@/components/MiniBar"
import { cn } from "@/lib/cn"
import {
  baseOf,
  bytes,
  compactBytes,
  compactRate,
  cpuName,
  cycle,
  deployed,
  distroShort,
  expiresIn,
  FOREVER,
  isInMaintenance,
  money,
  monthUsage,
  osName,
  pair,
  percent,
  rate,
  remainingValue,
  shortMoney,
  shortUptime,
  sinceSeen,
  uptime,
  useLiveRates,
} from "@/lib/format"
import { useI18n } from "@/lib/i18n"

type SortField = "default" | "name" | "uptime" | "load" | "speed" | "cpu" | "mem" | "disk" | "traffic" | "sla" | "value"

export function ServerTable({
  nodes,
  showBilling,
  targetCurrency,
  onOpen,
  onShare,
  onWarmDetail,
}: {
  nodes: Node[]
  showBilling: boolean
  targetCurrency: TargetCurrency
  onOpen: (id: number) => void
  onShare: (node: Node) => void
  onWarmDetail: () => void
}) {
  const { lang, t } = useI18n()
  const ratesMeta = useLiveRates()
  const [sortBy, setSortBy] = useState<SortField>("default")
  const [desc, setDesc] = useState(true)

  const handleSort = (field: SortField) => {
    if (sortBy === field) {
      setDesc((d) => !d)
    } else {
      setSortBy(field)
      setDesc(field !== "name")
    }
  }

  const sortedNodes = useMemo(() => {
    if (sortBy === "default") return nodes
    const dir = desc ? -1 : 1
    return [...nodes].sort((a, b) => {
      const val = (n: Node): number => {
        const m = n.online ? n.metrics : null
        switch (sortBy) {
          case "uptime":
            return m?.uptime ?? -1
          case "load":
            return m?.load[0] ?? -1
          case "speed":
            return m ? m.net_rx + m.net_tx : -1
          case "cpu":
            return m?.cpu ?? -1
          case "mem":
            return m ? percent(m.mem_used, m.mem_total) : -1
          case "disk":
            return m ? percent(m.disk_used, m.disk_total) : -1
          case "traffic":
            return n.traffic_limit > 0 ? percent(monthUsage(n), n.traffic_limit) : monthUsage(n) / 1e12
          case "sla":
            return n.sla_30d ?? -1
          case "value":
            return remainingValue(n, targetCurrency) ?? -1
          default:
            return 0
        }
      }
      if (sortBy === "name") return a.name.localeCompare(b.name, "zh-CN") * (desc ? -1 : 1)
      return (val(a) - val(b)) * dir
    })
  }, [nodes, sortBy, desc, targetCurrency, ratesMeta.updatedAt])

  const SortHeader = ({ field, label, className }: { field: SortField; label: string; className?: string }) => (
    <th
      scope="col"
      onClick={() => handleSort(field)}
      className={cn(
        "cursor-pointer px-2.5 py-2.5 text-left text-[11px] font-semibold tracking-wide text-muted-foreground select-none hover:text-foreground",
        className,
      )}
    >
      <span className="inline-flex items-center gap-1">
        {label}
        <IconSort className={cn("size-3 opacity-45", sortBy === field && "text-brand opacity-100")} />
      </span>
    </th>
  )

  const colCount = showBilling ? 11 : 10

  return (
    <div className="surface overflow-x-auto">
      <table className="w-full min-w-[780px] border-collapse text-xs">
        <thead>
          <tr className="border-b border-border/80 bg-muted/35">
            <SortHeader field="name" label={lang.startsWith("en") ? "Node" : lang.startsWith("ja") ? "ノード" : "节点"} className="pl-3.5" />
            <th className="px-2 py-2.5 text-left text-[11px] font-semibold text-muted-foreground max-lg:hidden">OS</th>
            <SortHeader field="uptime" label={t("online")} className="max-md:hidden" />
            <SortHeader field="load" label={t("loadLabel")} className="max-xl:hidden" />
            <SortHeader field="speed" label={`${t("sortSpeed")} ↓|↑`} />
            <SortHeader field="cpu" label="CPU" className="w-24" />
            <SortHeader field="mem" label={t("mem")} className="w-24" />
            <SortHeader field="disk" label={t("storage")} className="w-24 max-sm:hidden" />
            <SortHeader field="traffic" label={t("monthTraffic")} className="w-32" />
            <SortHeader field="sla" label="30d SLA" className="max-lg:hidden" />
            {showBilling && <SortHeader field="value" label={t("sortValue")} className="pr-3.5 text-right" />}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60">
          {sortedNodes.map((node) => (
            <TableRowItem
              key={node.id}
              node={node}
              colCount={colCount}
              showBilling={showBilling}
              targetCurrency={targetCurrency}
              onOpen={onOpen}
              onShare={onShare}
              onWarmDetail={onWarmDetail}
            />
          ))}
        </tbody>
      </table>
    </div>
  )
}

const TableRowItem = memo(function TableRowItem({
  node,
  colCount,
  showBilling,
  targetCurrency,
  onOpen,
  onShare,
  onWarmDetail,
}: {
  node: Node
  colCount: number
  showBilling: boolean
  targetCurrency: TargetCurrency
  onOpen: (id: number) => void
  onShare: (node: Node) => void
  onWarmDetail: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const m = node.online ? node.metrics : null
  const isDep = deployed(node)
  const inMaint = isInMaintenance(node)
  const base = baseOf(node)
  const mUsed = monthUsage(node)
  const memPct = m ? percent(m.mem_used, m.mem_total) : null
  const memCachedPct = m && m.mem_cached ? percent(m.mem_cached, m.mem_total) : null

  return (
    <>
      <tr
        tabIndex={0}
        aria-expanded={expanded}
        onPointerEnter={onWarmDetail}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setExpanded((v) => !v))}
        className={cn(
          "cursor-pointer transition-colors hover:bg-accent/55",
          !node.online && isDep && (inMaint ? "bg-maint/[0.03]" : "bg-danger/[0.03]"),
          expanded && "bg-accent/40",
        )}
      >
        {/* Node Identity */}
        <td className="py-2 pr-2 pl-3.5">
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground">
              {expanded ? <IconChevronDown className="size-3.5" /> : <IconChevronRight className="size-3.5" />}
            </span>
            <span
              className={cn(
                "size-2 shrink-0 rounded-full",
                inMaint
                  ? "bg-maint"
                  : node.online
                    ? "bg-online dot-pulse"
                    : isDep
                      ? "bg-danger"
                      : "bg-muted-foreground/40",
              )}
            />
            <CountryFlag code={node.country} />
            <span className="max-w-44 truncate font-medium text-foreground" title={node.name}>
              {node.name}
            </span>
            <WorkloadBadges node={node} compact />
            <EdgeTelemetryPills node={node} compact />
            {m?.temp && <TempBadge temp={m.temp} />}
          </div>
        </td>

        {/* OS */}
        <td className="px-2 py-2 text-muted-foreground max-lg:hidden">
          <span className="inline-flex items-center gap-1.5">
            <OsIcon os={node.os} />
            <span className="max-w-24 truncate">{distroShort(node.os) || "—"}</span>
          </span>
        </td>

        {/* Uptime */}
        <td className="tnum px-2.5 py-2 text-muted-foreground max-md:hidden">
          {inMaint ? (
            <span className="font-medium text-maint">维护中</span>
          ) : node.online ? (
            m ? shortUptime(m.uptime) : "—"
          ) : (
            <span className="text-danger">离线</span>
          )}
        </td>

        {/* Load */}
        <td className="tnum px-2.5 py-2 text-muted-foreground max-xl:hidden">
          {m ? m.load[0].toFixed(2) : "—"}
        </td>

        {/* Speed */}
        <td className="tnum px-2.5 py-2 font-medium whitespace-nowrap">
          {m ? (
            <span>
              <span className="text-online">{compactRate(m.net_rx)}</span>
              <span className="mx-1 text-muted-foreground/50">|</span>
              <span className="text-brand">{compactRate(m.net_tx)}</span>
            </span>
          ) : (
            <span className="text-muted-foreground">— | —</span>
          )}
        </td>

        {/* CPU */}
        <td className="px-2 py-2">
          <MiniBar pct={m ? m.cpu : null} />
        </td>

        {/* Mem (Dual segment) */}
        <td className="px-2 py-2">
          <MiniBar
            pct={memPct}
            secondaryPct={memCachedPct}
            tooltip={
              m
                ? `已用 ${bytes(m.mem_used)}${m.mem_cached ? ` / 缓存 ${bytes(m.mem_cached)}` : ""} / 总计 ${bytes(m.mem_total)}`
                : undefined
            }
          />
        </td>

        {/* Disk */}
        <td className="px-2 py-2 max-sm:hidden">
          <MiniBar pct={m ? percent(m.disk_used, m.disk_total) : null} />
        </td>

        {/* Traffic */}
        <td className="px-2 py-2">
          <MiniBar
            pct={node.traffic_limit > 0 ? percent(mUsed, node.traffic_limit) : null}
            label={`${compactBytes(mUsed, base)} / ${node.traffic_limit > 0 ? compactBytes(node.traffic_limit, base) : FOREVER}`}
          />
        </td>

        {/* SLA */}
        <td className="tnum px-2.5 py-2 max-lg:hidden">
          {node.sla_30d != null ? (
            <span className={cn("font-medium", node.sla_30d >= 99 ? "text-online" : node.sla_30d >= 95 ? "text-warn" : "text-danger")}>
              {node.sla_30d.toFixed(2)}%
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </td>

        {/* Billing */}
        {showBilling && (
          <td className="py-2 pr-3.5 pl-2 text-right">
            <BillingBadges node={node} targetCurrency={targetCurrency} compact />
          </td>
        )}
      </tr>

      {/* Inline Expandable Telemetry Summary */}
      {expanded && (
        <tr className="bg-muted/25">
          <td colSpan={colCount} className="px-5 py-3.5">
            <InlineNodeSummary
              node={node}
              showBilling={showBilling}
              targetCurrency={targetCurrency}
              onOpen={() => onOpen(node.id)}
              onShare={() => onShare(node)}
            />
          </td>
        </tr>
      )}
    </>
  )
})

function InlineNodeSummary({
  node,
  showBilling,
  targetCurrency,
  onOpen,
  onShare,
}: {
  node: Node
  showBilling: boolean
  targetCurrency: TargetCurrency
  onOpen: () => void
  onShare: () => void
}) {
  const m = node.online ? node.metrics : null
  const base = baseOf(node)
  const days = expiresIn(node)
  const rem = remainingValue(node, targetCurrency)
  const away = sinceSeen(node)

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">
            {node.cpu_name ? `${cpuName(node.cpu_name)} × ${node.cpu_cores}核` : `${node.cpu_cores} 核处理器`}
          </span>
          <span className="text-muted-foreground">·</span>
          <span className="text-muted-foreground">
            {[osName(node.os), node.kernel, node.virt !== "none" && node.virt, node.arch].filter(Boolean).join(" / ")}
          </span>
          <RemarkPills node={node} />
          {m && <RouteUnlockPills routes={m.routes} unlocks={m.unlocks} />}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onShare()
            }}
            className="inline-flex items-center gap-1 rounded-lg border bg-card px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-accent"
          >
            <IconShare className="size-3.5 text-brand" />
            分享 / 出鸡卡
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onOpen()
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-1 text-xs font-medium text-primary-foreground shadow-2xs transition-opacity hover:opacity-90"
          >
            进入完整监控页 →
          </button>
        </div>
      </div>

      <div className="tnum grid gap-x-6 gap-y-1.5 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <span className="text-muted-foreground">CPU 遥测：</span>
          {m
            ? `${m.cpu.toFixed(1)}%${m.cpu_steal !== undefined ? ` · Steal ${m.cpu_steal.toFixed(1)}%` : ""}${m.cpu_iowait !== undefined ? ` · IOwait ${m.cpu_iowait.toFixed(1)}%` : ""}`
            : "—"}
        </div>
        <div>
          <span className="text-muted-foreground">内存 / 缓存：</span>
          {m
            ? `${pair(m.mem_used, m.mem_total)}${m.mem_cached ? ` (缓存 ${bytes(m.mem_cached)})` : ""}`
            : bytes(node.mem_total)}
        </div>
        <div>
          <span className="text-muted-foreground">磁盘读写：</span>
          {m && (m.disk_read !== undefined || m.disk_write !== undefined)
            ? `读 ${rate(m.disk_read ?? 0)} · 写 ${rate(m.disk_write ?? 0)}`
            : m
              ? pair(m.disk_used, m.disk_total)
              : bytes(node.disk_total)}
        </div>
        <div>
          <span className="text-muted-foreground">连接 / 进程：</span>
          {m ? `TCP ${m.tcp} · UDP ${m.udp} · ${m.procs} 进程` : "—"}
        </div>
        <div>
          <span className="text-muted-foreground">今日流量：</span>
          ↓ {bytes(node.day_rx, undefined, base)} · ↑ {bytes(node.day_tx, undefined, base)}
        </div>
        <div>
          <span className="text-muted-foreground">累计总流量：</span>
          ↓ {bytes(node.total_rx, undefined, base)} · ↑ {bytes(node.total_tx, undefined, base)}
        </div>
        <div>
          <span className="text-muted-foreground">{node.online ? "持续在线：" : "离线时长："}</span>
          {node.online ? (m ? uptime(m.uptime) : "—") : away >= 60 ? uptime(away) : "刚刚"}
          {node.traffic_reset_day > 0 && ` · 每月 ${node.traffic_reset_day} 日重置`}
        </div>
        {showBilling && (
          <div>
            <span className="text-muted-foreground">账单详情：</span>
            {node.price > 0 ? `${money(node.price, node.currency)} / ${cycle(node.billing_cycle)}` : "免费"}
            {rem !== null && rem > 0 && ` · 剩 ${shortMoney(rem, targetCurrency)}`}
            {days !== null && ` (${days < 0 ? `过期${-days}天` : `${days}天后到期`})`}
          </div>
        )}
      </div>

      {/* Per-mount disks preview if multiple partitions exist */}
      {m?.disks && m.disks.length > 0 && (
        <div className="flex flex-wrap gap-2 pt-1">
          {m.disks.map((d) => (
            <span
              key={d.mount}
              className="tnum inline-flex items-center gap-1.5 rounded-md border bg-card px-2 py-0.5 text-[11px]"
            >
              <span className="font-medium text-foreground">{d.mount}</span>
              <span className="text-muted-foreground">({d.fs})</span>
              <span>{pair(d.used, d.total)}</span>
            </span>
          ))}
        </div>
      )}

      {/* Nezha-style Inline 1-Day Smooth Latency & Packet-Loss Chart */}
      <InlineTableLatency nodeId={node.id} />
    </div>
  )
}

type LatencyChartComp = ComponentType<{
  ping: PingPoint[]
  probes: Record<string, string>
  loss?: Record<string, number>
  probeMeta?: Record<string, ProbeMeta>
  hours: number
  compact?: boolean
  embedded?: boolean
  headerExtra?: ComponentChildren
}>

let latencyCompPromise: Promise<LatencyChartComp> | null = null
function loadLatencyComp() {
  if (!latencyCompPromise) {
    latencyCompPromise = import("@/components/Charts").then((m) => m.LatencyChart)
  }
  return latencyCompPromise
}

const INLINE_RANGES = [
  { hours: 1, label: "1小时" },
  { hours: 6, label: "6小时" },
  { hours: 24, label: "1天" },
  { hours: 168, label: "7天" },
] as const

function InlineTableLatency({ nodeId }: { nodeId: number }) {
  const [hours, setHours] = useState(24)
  const [ChartComp, setChartComp] = useState<LatencyChartComp | null>(null)
  const [state, setState] = useState<{ key: string; data: HistoryResponse | null; err: string }>({
    key: "",
    data: null,
    err: "",
  })

  const key = `${nodeId}:${hours}`

  useEffect(() => {
    let active = true
    void loadLatencyComp().then((C) => {
      if (active) setChartComp(() => C)
    })
    fetchNodeHistory(nodeId, hours, "ping", 480)
      .then((res) => {
        if (active) setState({ key, data: res, err: "" })
      })
      .catch((e: Error) => {
        if (active) setState({ key, data: null, err: e.message })
      })
    return () => {
      active = false
    }
  }, [nodeId, hours, key])

  const loading = state.key !== key || !ChartComp
  const rangeSwitcher = (
    <div className="inline-flex rounded-md bg-muted/70 p-0.5 text-[11px]" onClick={(e) => e.stopPropagation()}>
      {INLINE_RANGES.map((r) => (
        <button
          key={r.hours}
          type="button"
          onClick={() => setHours(r.hours)}
          className={cn(
            "rounded px-2 py-0.5 font-medium transition-colors",
            hours === r.hours ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {r.label}
        </button>
      ))}
    </div>
  )

  return (
    <div className="pt-1" onClick={(e) => e.stopPropagation()}>
      {loading ? (
        <div className="flex h-[220px] items-center justify-center rounded-lg border border-border/60 bg-card/60 text-xs text-muted-foreground">
          <span className="mr-2 size-2 rounded-full bg-brand dot-pulse" />
          正在加载近 {hours === 24 ? "1 天" : hours === 168 ? "7 天" : `${hours} 小时`}三网延迟与丢包图…
        </div>
      ) : state.err ? (
        <div className="rounded-lg border border-danger/30 bg-danger/[0.04] py-6 text-center text-xs text-danger">
          延迟图表加载失败：{state.err}
        </div>
      ) : state.data && ChartComp ? (
        <ChartComp
          ping={state.data.ping}
          probes={state.data.probes}
          loss={state.data.loss}
          probeMeta={state.data.probe_meta}
          hours={hours}
          compact
          embedded
          headerExtra={rangeSwitcher}
        />
      ) : null}
    </div>
  )
}
