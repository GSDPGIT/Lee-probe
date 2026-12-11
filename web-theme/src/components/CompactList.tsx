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

const GRID_WITH_BILLING =
  "lg:grid-cols-[minmax(188px,1.4fr)_minmax(216px,1.8fr)_154px_172px_162px]"
const GRID_NO_BILLING =
  "lg:grid-cols-[minmax(220px,1.5fr)_minmax(256px,2fr)_160px_176px]"

export function CompactList({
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
  const gridCols = showBilling ? GRID_WITH_BILLING : GRID_NO_BILLING

  return (
    <div className="surface divide-y divide-border/70 overflow-hidden">
      {/* Desktop Column Alignment Header */}
      <div
        className={cn(
          "hidden items-center gap-x-3 bg-muted/35 px-3.5 py-2 text-[11px] font-semibold tracking-wide text-muted-foreground lg:grid",
          gridCols,
        )}
      >
        <span>{lang.startsWith("en") ? "Node" : lang.startsWith("ja") ? "ノード" : "节点"}</span>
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

      {nodes.map((node) => (
        <CompactRow
          key={node.id}
          node={node}
          showBilling={showBilling}
          targetCurrency={targetCurrency}
          gridCols={gridCols}
          onOpen={onOpen}
          onWarmDetail={onWarmDetail}
        />
      ))}
    </div>
  )
}

const CompactRow = memo(function CompactRow({
  node,
  showBilling,
  targetCurrency,
  gridCols,
  onOpen,
  onWarmDetail,
}: {
  node: Node
  showBilling: boolean
  targetCurrency: TargetCurrency
  gridCols: string
  onOpen: (id: number) => void
  onWarmDetail: () => void
}) {
  const m = node.online ? node.metrics : null
  const isDep = deployed(node)
  const inMaint = isInMaintenance(node)
  const isDown = !node.online && isDep
  const base = baseOf(node)
  const mUsed = monthUsage(node)
  const memPct = m ? percent(m.mem_used, m.mem_total) : null
  const memCachedPct = m && m.mem_cached ? percent(m.mem_cached, m.mem_total) : null
  const firstTag = splitRemarks(node.public_remark || node.remark)[0]

  return (
    <div
      role="button"
      tabIndex={0}
      onPointerEnter={onWarmDetail}
      onClick={() => onOpen(node.id)}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpen(node.id))}
      className={cn(
        "grid cursor-pointer items-center gap-x-3 gap-y-2 px-3.5 py-2.5 transition-colors hover:bg-accent/55",
        gridCols,
        isDown && (inMaint ? "bg-maint/[0.03] hover:bg-maint/[0.06]" : "bg-danger/[0.03] hover:bg-danger/[0.06]"),
      )}
    >
      {/* Col 1: Status dot + Flag + OS + Node Name (generous width, never prematurely clipped) */}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            title={inMaint ? "维护中" : node.online ? "在线" : isDep ? "离线" : "未接入"}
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
          <OsIcon os={node.os} />
          <span className="min-w-0 truncate text-[13px] font-medium text-foreground" title={node.name}>
            {node.name}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {inMaint && (
            <span className="rounded bg-maint/14 px-1 py-0.5 text-[10px] font-medium text-maint ring-1 ring-inset ring-maint/30">
              维护中
            </span>
          )}
          <WorkloadBadges node={node} compact />
          <EdgeTelemetryPills node={node} compact />
          {m?.temp && <TempBadge temp={m.temp} />}
          {m && (m.routes?.length || m.unlocks?.length) ? (
            <div className="hidden 2xl:block">
              <RouteUnlockPills routes={m.routes} unlocks={m.unlocks} compact />
            </div>
          ) : (
            firstTag && (
              <span
                title={firstTag}
                className="hidden max-w-26 truncate rounded-md bg-brand/8 px-1.5 py-0.5 text-[10px] font-medium text-brand ring-1 ring-inset ring-brand/18 2xl:inline-block dark:bg-brand/12 dark:ring-brand/25"
              >
                {firstTag}
              </span>
            )
          )}
          {/* Mobile speed summary */}
          <div className="tnum flex items-center gap-2 text-[11px] font-medium lg:hidden">
            <span className="text-online">↓{m ? compactRate(m.net_rx) : "—"}</span>
            <span className="text-brand">↑{m ? compactRate(m.net_tx) : "—"}</span>
          </div>
        </div>
      </div>

      {/* Col 2: Four vertically aligned compact semantic GPU bars */}
      <div className={cn("grid grid-cols-4 gap-1.5", isDown && "opacity-45")}>
        <MiniBar pct={m ? m.cpu : null} label={m ? `${m.cpu.toFixed(0)}%` : "—"} tooltip={`CPU (${node.cpu_cores} 核)`} />
        <MiniBar
          pct={memPct}
          secondaryPct={memCachedPct}
          label={memPct !== null ? `${memPct.toFixed(0)}%` : "—"}
          tooltip={
            m
              ? `已用 ${bytes(m.mem_used)}${m.mem_cached ? ` / 缓存 ${bytes(m.mem_cached)}` : ""} / 总计 ${bytes(m.mem_total)}`
              : undefined
          }
        />
        <MiniBar
          pct={m ? percent(m.disk_used, m.disk_total) : null}
          label={m ? `${percent(m.disk_used, m.disk_total).toFixed(0)}%` : "—"}
          tooltip={m ? `存储 ${bytes(m.disk_used)} / ${bytes(m.disk_total)}` : undefined}
        />
        <MiniBar
          pct={node.traffic_limit > 0 ? percent(mUsed, node.traffic_limit) : null}
          label={
            node.traffic_limit > 0
              ? `${compactBytes(mUsed, base)}/${compactBytes(node.traffic_limit, base)}`
              : `${compactBytes(mUsed, base)}/${FOREVER}`
          }
          tooltip="当月计费流量"
        />
      </div>

      {/* Col 3: Desktop Real-time Speed (Fixed 148px 2-subcol aligned) */}
      <div className="tnum hidden grid-cols-2 items-center gap-1.5 text-right text-xs font-medium lg:grid">
        <span className="inline-flex items-center justify-end gap-0.5 whitespace-nowrap text-foreground">
          <IconArrowDown className="size-3 shrink-0 text-online" />
          {m ? compactRate(m.net_rx) : "—"}
        </span>
        <span className="inline-flex items-center justify-end gap-0.5 whitespace-nowrap text-foreground/85">
          <IconArrowUp className="size-3 shrink-0 text-brand" />
          {m ? compactRate(m.net_tx) : "—"}
        </span>
      </div>

      {/* Col 4: 30-day SLA Strip (Fixed 132px right-aligned on desktop) */}
      <div className="flex items-center justify-between lg:justify-end">
        <UptimeBars bars={node.uptime_bars} sla={node.sla_30d} online={node.online} />
        {showBilling && (
          <div className="lg:hidden">
            <BillingBadges node={node} targetCurrency={targetCurrency} compact />
          </div>
        )}
      </div>

      {/* Col 5: Billing / Remaining Valuation (Fixed 156px right-aligned on desktop) */}
      {showBilling && (
        <div className="hidden items-center justify-end whitespace-nowrap lg:flex">
          <BillingBadges node={node} targetCurrency={targetCurrency} compact />
        </div>
      )}
    </div>
  )
})
