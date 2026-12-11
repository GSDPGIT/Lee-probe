import { memo } from "@/lib/memo"
import type { Node } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
import {
  BillingBadges,
  CountryFlag,
  EdgeTelemetryPills,
  RouteUnlockPills,
  TempBadge,
  WorkloadBadges,
} from "@/components/Badges"
import { IconArrowDown, IconArrowUp, OsIcon } from "@/components/Glyphs"
import { UptimeBars } from "@/components/Meter"
import { MiniBar } from "@/components/MiniBar"
import { cn } from "@/lib/cn"
import {
  baseOf,
  bytes,
  compactBytes,
  compactRate,
  deployed,
  FOREVER,
  isInMaintenance,
  monthUsage,
  percent,
  splitRemarks,
} from "@/lib/format"
import { useI18n } from "@/lib/i18n"

const COLS_BILLING = "lg:grid-cols-[minmax(188px,1.4fr)_minmax(216px,1.8fr)_154px_172px_162px]"
const COLS_PLAIN = "lg:grid-cols-[minmax(220px,1.5fr)_minmax(256px,2fr)_160px_176px]"

export function CompactFleetList({
  nodes,
  showBilling,
  targetCurrency,
  onOpen,
  onWarmDetail,
}: {
  nodes: Node[]
  showBilling: boolean
  targetCurrency: TargetCurrency
  onOpen: (id: number) => void
  onWarmDetail: () => void
}) {
  const { lang, t } = useI18n()
  const cols = showBilling ? COLS_BILLING : COLS_PLAIN
  const isEn = lang.startsWith("en")
  const isJa = lang.startsWith("ja")

  return (
    <div className="surface divide-y divide-border/70 overflow-hidden">
      <div className={cn("hidden items-center gap-x-3 bg-muted/35 px-3.5 py-2 text-[11px] font-semibold tracking-wide text-muted-foreground lg:grid", cols)}>
        <span>{isEn ? "Node" : isJa ? "ノード" : "节点"}</span>
        <div className="grid grid-cols-4 gap-1.5 text-center">
          <span>CPU</span>
          <span>{t("mem")}</span>
          <span>{t("storage")}</span>
          <span>{t("monthTraffic")}</span>
        </div>
        <div className="grid grid-cols-2 gap-1.5 text-right">
          <span>↓ RX</span>
          <span>↑ TX</span>
        </div>
        <span className="text-right">30d SLA</span>
        {showBilling && <span className="text-right">{t("sortValue")}</span>}
      </div>

      {nodes.map((item) => (
        <FleetCompactItem
          key={item.id}
          node={item}
          cols={cols}
          showBilling={showBilling}
          targetCurrency={targetCurrency}
          isEn={isEn}
          isJa={isJa}
          onOpen={onOpen}
          onWarmDetail={onWarmDetail}
        />
      ))}
    </div>
  )
}

const FleetCompactItem = memo(function FleetCompactItem({
  node,
  cols,
  showBilling,
  targetCurrency,
  isEn,
  isJa,
  onOpen,
  onWarmDetail,
}: {
  node: Node
  cols: string
  showBilling: boolean
  targetCurrency: TargetCurrency
  isEn: boolean
  isJa: boolean
  onOpen: (id: number) => void
  onWarmDetail: () => void
}) {
  const live = node.online ? node.metrics : null
  const active = deployed(node)
  const muted = isInMaintenance(node)
  const offline = !node.online && active
  const unitBase = baseOf(node)
  const monthlyUsed = monthUsage(node)
  const memRatio = live ? percent(live.mem_used, live.mem_total) : null
  const cacheRatio = live?.mem_cached ? percent(live.mem_cached, live.mem_total) : null
  const diskRatio = live ? percent(live.disk_used, live.disk_total) : null
  const leadRemark = splitRemarks(node.public_remark || node.remark)[0]

  const dotTitle = muted
    ? isEn ? "Maintenance" : isJa ? "メンテナンス" : "维护中"
    : node.online
      ? isEn ? "Online" : isJa ? "オンライン" : "在线"
      : active
        ? isEn ? "Offline" : isJa ? "オフライン" : "离线"
        : isEn ? "Pending" : isJa ? "未接続" : "未接入"

  const dotClass = muted
    ? "bg-maint"
    : node.online
      ? "bg-online dot-pulse"
      : active
        ? "bg-danger"
        : "bg-muted-foreground/40"

  const triggerOpen = () => onOpen(node.id)

  return (
    <div
      role="button"
      tabIndex={0}
      onPointerEnter={onWarmDetail}
      onClick={triggerOpen}
      onKeyDown={(ev) => (ev.key === "Enter" || ev.key === " ") && (ev.preventDefault(), triggerOpen())}
      className={cn(
        "grid cursor-pointer items-center gap-x-3 gap-y-2 px-3.5 py-2.5 transition-colors hover:bg-accent/55",
        cols,
        offline && (muted ? "bg-maint/[0.03] hover:bg-maint/[0.06]" : "bg-danger/[0.03] hover:bg-danger/[0.06]"),
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span title={dotTitle} className={cn("size-2 shrink-0 rounded-full", dotClass)} />
          <CountryFlag code={node.country} />
          <OsIcon os={node.os} />
          <span className="min-w-0 truncate text-[13px] font-medium text-foreground" title={node.name}>
            {node.name}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {muted && (
            <span className="rounded bg-maint/14 px-1 py-0.5 text-[10px] font-medium text-maint ring-1 ring-inset ring-maint/30">
              {isEn ? "Maint" : isJa ? "保守" : "维护中"}
            </span>
          )}
          <WorkloadBadges node={node} compact />
          <EdgeTelemetryPills node={node} compact />
          {live?.temp && <TempBadge temp={live.temp} />}
          {live && (live.routes?.length || live.unlocks?.length) ? (
            <div className="hidden 2xl:block">
              <RouteUnlockPills routes={live.routes} unlocks={live.unlocks} compact />
            </div>
          ) : (
            leadRemark && (
              <span
                title={leadRemark}
                className="hidden max-w-26 truncate rounded-md bg-brand/8 px-1.5 py-0.5 text-[10px] font-medium text-brand ring-1 ring-inset ring-brand/18 2xl:inline-block dark:bg-brand/12 dark:ring-brand/25"
              >
                {leadRemark}
              </span>
            )
          )}
          <div className="tnum flex items-center gap-2 text-[11px] font-medium lg:hidden">
            <span className="text-online">↓{live ? compactRate(live.net_rx) : "—"}</span>
            <span className="text-brand">↑{live ? compactRate(live.net_tx) : "—"}</span>
          </div>
        </div>
      </div>

      <div className={cn("grid grid-cols-4 gap-1.5", offline && "opacity-45")}>
        <MiniBar pct={live ? live.cpu : null} label={live ? `${live.cpu.toFixed(0)}%` : "—"} tooltip={`CPU (${node.cpu_cores}C)`} />
        <MiniBar
          pct={memRatio}
          secondaryPct={cacheRatio}
          label={memRatio !== null ? `${memRatio.toFixed(0)}%` : "—"}
          tooltip={live ? `${bytes(live.mem_used)}${live.mem_cached ? ` (+${bytes(live.mem_cached)})` : ""} / ${bytes(live.mem_total)}` : undefined}
        />
        <MiniBar
          pct={diskRatio}
          label={diskRatio !== null ? `${diskRatio.toFixed(0)}%` : "—"}
          tooltip={live ? `${bytes(live.disk_used)} / ${bytes(live.disk_total)}` : undefined}
        />
        <MiniBar
          pct={node.traffic_limit > 0 ? percent(monthlyUsed, node.traffic_limit) : null}
          label={`${compactBytes(monthlyUsed, unitBase)}/${node.traffic_limit > 0 ? compactBytes(node.traffic_limit, unitBase) : FOREVER}`}
          tooltip={isEn ? "Monthly traffic" : isJa ? "月間トラフィック" : "当月计费流量"}
        />
      </div>

      <div className="tnum hidden grid-cols-2 items-center gap-1.5 text-right text-xs font-medium lg:grid">
        <span className="inline-flex items-center justify-end gap-0.5 whitespace-nowrap text-foreground">
          <IconArrowDown className="size-3 shrink-0 text-online" />
          {live ? compactRate(live.net_rx) : "—"}
        </span>
        <span className="inline-flex items-center justify-end gap-0.5 whitespace-nowrap text-foreground/85">
          <IconArrowUp className="size-3 shrink-0 text-brand" />
          {live ? compactRate(live.net_tx) : "—"}
        </span>
      </div>

      <div className="flex items-center justify-between lg:justify-end">
        <UptimeBars bars={node.uptime_bars} sla={node.sla_30d} online={node.online} />
        {showBilling && (
          <div className="lg:hidden">
            <BillingBadges node={node} targetCurrency={targetCurrency} compact />
          </div>
        )}
      </div>

      {showBilling && (
        <div className="hidden items-center justify-end whitespace-nowrap lg:flex">
          <BillingBadges node={node} targetCurrency={targetCurrency} compact />
        </div>
      )}
    </div>
  )
})
