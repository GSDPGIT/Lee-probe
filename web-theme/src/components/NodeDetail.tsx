import { useMemo } from "preact/hooks"
import type { Node, PublicPushMonitor } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
import {
  CountryFlag,
  EdgeTelemetryPills,
  IpNativeBadge,
  RemarkPills,
  StatusBadge,
  TempBadge,
  WorkloadBadges,
} from "@/components/Badges"
import {
  IconActivity,
  IconArrowLeft,
  IconCpu,
  IconGpu,
  IconHardDrive,
  IconServer,
  IconShare,
  OsIcon,
} from "@/components/Glyphs"
import { Meter } from "@/components/Meter"
import { cn } from "@/lib/cn"
import {
  baseOf,
  bytes,
  cpuName,
  cycle,
  expiresIn,
  FOREVER,
  money,
  monthlyCost,
  monthUsage,
  osName,
  pair,
  percent,
  rate,
  remainingValue,
  shortMoney,
  useLiveRates,
} from "@/lib/format"
import { useI18n } from "@/lib/i18n"
import { NodeHistoryPane, type DetailTab } from "./detail/HistoryPane"
import {
  DetailedUptimeStrip,
  hasHomelabTelemetry,
  hasNetSecurityTelemetry,
  HomelabAndSecurityGrid,
  RouteUnlockGrid,
  ServiceAndHardwarePanels,
} from "./detail/TelemetryPanels"

export { hasHomelabTelemetry, hasNetSecurityTelemetry, type DetailTab }

function CpuStatChip({ label, value, alert }: { label: string; value: string; alert?: "warn" | "danger" | null }) {
  const tone = alert === "danger" ? "text-danger" : alert === "warn" ? "text-warn" : "text-foreground"
  return (
    <div className="rounded-md bg-muted/55 px-2 py-1">
      <div className="text-[10px] text-muted-foreground">{label}</div>
      <div className={cn("font-semibold", tone)}>{value}</div>
    </div>
  )
}

export function NodeDetail({
  node,
  historyDays,
  showBilling,
  targetCurrency,
  publicPushMonitors,
  initialTab,
  onBack,
  onShare,
}: {
  node: Node
  historyDays: number
  showBilling: boolean
  targetCurrency: TargetCurrency
  publicPushMonitors?: PublicPushMonitor[]
  initialTab?: DetailTab
  onBack: () => void
  onShare: (node: Node) => void
}) {
  const { t } = useI18n()
  useLiveRates()

  const m = node.online ? node.metrics : null
  const base = baseOf(node)
  const usedTraffic = monthUsage(node)
  const daysLeft = expiresIn(node)
  const remVal = remainingValue(node, targetCurrency)
  const monthPrice = monthlyCost(node, targetCurrency)
  const gpus = m?.gpus ?? []

  const nodePushMonitors = useMemo(
    () => (publicPushMonitors ?? []).filter((pm) => pm.node_id === node.id),
    [publicPushMonitors, node.id],
  )

  const billingSummary =
    remVal !== null && remVal > 0
      ? `剩 ${shortMoney(remVal, targetCurrency)} (${daysLeft}天)`
      : monthPrice > 0
        ? `月均 ${shortMoney(monthPrice, targetCurrency)}`
        : daysLeft !== null
          ? `${daysLeft}天后到期`
          : "长期有效"

  return (
    <div className="space-y-4">
      <div className="surface flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 rounded-lg border bg-muted/50 px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            <IconArrowLeft className="size-3.5" />
            {t("backToList")}
          </button>
          <CountryFlag code={node.country} className="h-4 w-6" />
          <h1 className="truncate text-base font-semibold tracking-tight text-foreground sm:text-lg" title={node.name}>
            {node.name}
          </h1>
          <StatusBadge node={node} />
          <IpNativeBadge node={node} compact />
          {m?.temp && <TempBadge temp={m.temp} />}
          <WorkloadBadges node={node} />
          <EdgeTelemetryPills node={node} />
          {node.agent_version && (
            <span className="tnum rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
              Agent v{node.agent_version}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <RemarkPills node={node} />
          <button
            type="button"
            onClick={() => onShare(node)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-xs transition-opacity hover:opacity-92"
          >
            <IconShare className="size-3.5" />
            {t("sharePoster")}
          </button>
        </div>
      </div>

      <DetailedUptimeStrip bars={node.uptime_bars} sla={node.sla_30d} online={node.online} />

      <div className="grid gap-3.5 md:grid-cols-2 xl:grid-cols-4">
        <div className="surface flex flex-col justify-between space-y-3 p-4">
          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <IconCpu className="size-3.5 text-brand" />
                {t("cpuCard")}
              </span>
              {node.virt && node.virt !== "none" && (
                <span className="rounded bg-muted px-1.5 py-px text-[10px] font-medium uppercase text-foreground/80">
                  {node.virt} · {node.arch}
                </span>
              )}
            </div>
            <div className="truncate text-xs font-semibold text-foreground" title={node.cpu_name}>
              {node.cpu_name ? `${cpuName(node.cpu_name)} × ${node.cpu_cores}核` : `${node.cpu_cores} 核处理器`}
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <OsIcon os={node.os} />
              <span className="truncate">{[osName(node.os), node.kernel].filter(Boolean).join(" · ") || "—"}</span>
            </div>
            {gpus.length > 0 && (
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground" title={gpus.map((g) => g.name).join(" / ")}>
                <IconGpu className="size-3.5 shrink-0 text-[oklch(0.64_0.20_300)]" />
                <span className="truncate font-medium text-foreground/85">GPU: {gpus.map((g) => g.name).join(" · ")}</span>
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-border/60 pt-2.5">
            <Meter
              label="实时 CPU"
              pct={m ? m.cpu : null}
              foot={m ? `Load: ${m.load.map((v) => v.toFixed(2)).join(" / ")}` : "—"}
            />
            <div className="tnum grid grid-cols-3 gap-1.5 text-[11px]">
              <CpuStatChip
                label="Steal 超售"
                value={m?.cpu_steal !== undefined ? `${m.cpu_steal.toFixed(2)}%` : "—"}
                alert={(m?.cpu_steal ?? 0) >= 5 ? "warn" : null}
              />
              <CpuStatChip
                label="I/O Wait"
                value={m?.cpu_iowait !== undefined ? `${m.cpu_iowait.toFixed(2)}%` : "—"}
                alert={(m?.cpu_iowait ?? 0) >= 10 ? "warn" : null}
              />
              <CpuStatChip
                label="核心温度"
                value={m?.temp ? `${m.temp.toFixed(1)}°C` : "—"}
                alert={(m?.temp ?? 0) >= 75 ? "danger" : null}
              />
            </div>
          </div>
        </div>

        <div className="surface flex flex-col justify-between space-y-3 p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <IconServer className="size-3.5 text-brand" />
              {t("memCard")}
            </span>
            <span className="tnum font-medium text-foreground">{bytes(node.mem_total)}</span>
          </div>
          <Meter
            label="物理内存 (含缓存双段)"
            pct={m ? percent(m.mem_used, m.mem_total) : null}
            secondaryPct={m?.mem_cached ? percent(m.mem_cached, m.mem_total) : null}
            foot={m ? `已用 ${bytes(m.mem_used)}${m.mem_cached ? ` · 缓存 ${bytes(m.mem_cached)}` : ""}` : bytes(node.mem_total)}
          />
          <div className="space-y-2 border-t border-border/60 pt-2.5">
            <Meter
              label="Swap 交换分区"
              pct={node.swap_total > 0 && m ? percent(m.swap_used, m.swap_total) : null}
              empty={node.swap_total > 0 ? "—" : "未启用"}
              foot={node.swap_total > 0 ? (m ? pair(m.swap_used, node.swap_total) : bytes(node.swap_total)) : "0 B"}
            />
          </div>
        </div>

        <div className="surface flex flex-col justify-between space-y-3 p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <IconHardDrive className="size-3.5 text-brand" />
              {t("diskCard")}
            </span>
            <span className="tnum font-medium text-foreground">{bytes(node.disk_total)}</span>
          </div>
          <div className="tnum grid grid-cols-2 gap-2 rounded-lg bg-muted/50 px-2.5 py-1.5 text-[11px]">
            <div>
              <span className="text-muted-foreground">读速率 </span>
              <span className="font-semibold text-foreground">{m ? rate(m.disk_read ?? 0) : "—"}</span>
            </div>
            <div>
              <span className="text-muted-foreground">写速率 </span>
              <span className="font-semibold text-foreground">{m ? rate(m.disk_write ?? 0) : "—"}</span>
            </div>
          </div>
          <div className="max-h-36 space-y-2 overflow-y-auto pr-0.5">
            {m?.disks?.length ? (
              m.disks.map((d) => (
                <Meter key={d.mount} label={`${d.mount} (${d.fs})`} pct={percent(d.used, d.total)} foot={pair(d.used, d.total)} />
              ))
            ) : (
              <Meter
                label="总存储空间"
                pct={m ? percent(m.disk_used, m.disk_total) : null}
                foot={m ? pair(m.disk_used, m.disk_total) : bytes(node.disk_total)}
              />
            )}
          </div>
        </div>

        <div className="surface flex flex-col justify-between space-y-3 p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <IconActivity className="size-3.5 text-online" />
              {t("netCard")}
            </span>
            {node.traffic_reset_day > 0 && (
              <span className="tnum rounded bg-muted px-1.5 py-px text-[10px]">每月 {node.traffic_reset_day} 日重置</span>
            )}
          </div>
          <Meter
            label="当月套餐流量"
            pct={node.traffic_limit > 0 ? percent(usedTraffic, node.traffic_limit) : null}
            empty={FOREVER}
            foot={node.traffic_limit > 0 ? pair(usedTraffic, node.traffic_limit, base) : `${bytes(usedTraffic, undefined, base)} / 无上限`}
          />
          <div className="tnum space-y-1.5 border-t border-border/60 pt-2 text-[11px]">
            <div className="flex justify-between">
              <span className="text-muted-foreground">连接与进程</span>
              <span className="font-medium text-foreground">
                {m ? `TCP ${m.tcp} · UDP ${m.udp} · ${m.procs} 进程` : "—"}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">今日 / 总流量</span>
              <span className="font-medium text-foreground">
                {bytes(node.day_rx + node.day_tx, undefined, base)} / {bytes(node.total_rx + node.total_tx, undefined, base)}
              </span>
            </div>
            {showBilling && (
              <div className="flex flex-wrap items-center justify-between gap-1 pt-0.5">
                <span className="text-muted-foreground">
                  {node.price > 0 ? `${money(node.price, node.currency)}/${cycle(node.billing_cycle)}` : "免费节点"}
                </span>
                <span className="font-semibold text-online">{billingSummary}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      <HomelabAndSecurityGrid node={node} />
      <RouteUnlockGrid node={node} />
      <ServiceAndHardwarePanels node={node} />

      <NodeHistoryPane
        nodeId={node.id}
        historyDays={historyDays}
        memTotal={node.mem_total}
        swapTotal={node.swap_total}
        diskTotal={node.disk_total}
        nodePushMonitors={nodePushMonitors}
        initialTab={initialTab}
      />
    </div>
  )
}
