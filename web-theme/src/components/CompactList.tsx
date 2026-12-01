import { memo } from "@/lib/memo"
import type { Node } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
import { BillingBadges, CountryFlag, RemarkPills, TempBadge } from "@/components/Badges"
import { IconArrowDown, IconArrowUp, OsIcon } from "@/components/Icons"
import { MiniBar, UptimeBars } from "@/components/Meter"
import { cn } from "@/lib/cn"
import {
  baseOf,
  bytes,
  compactBytes,
  compactRate,
  deployed,
  FOREVER,
  monthUsage,
  percent,
} from "@/lib/format"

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
  return (
    <div className="surface divide-y divide-border/70 overflow-hidden">
      {nodes.map((node) => (
        <CompactRow
          key={node.id}
          node={node}
          showBilling={showBilling}
          targetCurrency={targetCurrency}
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
  onOpen,
  onWarmDetail,
}: {
  node: Node
  showBilling: boolean
  targetCurrency: TargetCurrency
  onOpen: (id: number) => void
  onWarmDetail: () => void
}) {
  const m = node.online ? node.metrics : null
  const isDep = deployed(node)
  const isDown = !node.online && isDep
  const base = baseOf(node)
  const mUsed = monthUsage(node)
  const memPct = m ? percent(m.mem_used, m.mem_total) : null
  const memCachedPct = m && m.mem_cached ? percent(m.mem_cached, m.mem_total) : null

  return (
    <div
      role="button"
      tabIndex={0}
      onPointerEnter={onWarmDetail}
      onClick={() => onOpen(node.id)}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpen(node.id))}
      className={cn(
        "grid cursor-pointer items-center gap-x-3 gap-y-2 px-3.5 py-2.5 transition-colors hover:bg-accent/55 lg:grid-cols-[minmax(200px,1.5fr)_minmax(280px,2.2fr)_145px_auto]",
        isDown && "bg-danger/[0.03] hover:bg-danger/[0.06]",
      )}
    >
      {/* Col 1: Status dot + Flag + Name + OS + Remark pill */}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            title={node.online ? "在线" : isDep ? "离线" : "未接入"}
            className={cn(
              "size-2 shrink-0 rounded-full",
              node.online ? "bg-online dot-pulse" : isDep ? "bg-danger" : "bg-muted-foreground/40",
            )}
          />
          <CountryFlag code={node.country} />
          <OsIcon os={node.os} />
          <span className="truncate text-[13px] font-medium text-foreground" title={node.name}>
            {node.name}
          </span>
          {m?.temp && <TempBadge temp={m.temp} />}
          <div className="hidden sm:block">
            <RemarkPills node={node} max={2} />
          </div>
        </div>
        {/* Mobile speed summary */}
        <div className="tnum flex shrink-0 items-center gap-2 text-[11px] font-medium lg:hidden">
          <span className="text-online">↓{m ? compactRate(m.net_rx) : "—"}</span>
          <span className="text-brand">↑{m ? compactRate(m.net_tx) : "—"}</span>
        </div>
      </div>

      {/* Col 2: Four compact semantic GPU bars */}
      <div className={cn("grid grid-cols-4 gap-1.5", isDown && "opacity-45")}>
        <MiniBar pct={m ? m.cpu : null} label={m ? `C ${m.cpu.toFixed(0)}%` : "CPU —"} tooltip={`CPU (${node.cpu_cores} 核)`} />
        <MiniBar
          pct={memPct}
          secondaryPct={memCachedPct}
          label={memPct !== null ? `M ${memPct.toFixed(0)}%` : "MEM —"}
          tooltip={
            m
              ? `已用 ${bytes(m.mem_used)}${m.mem_cached ? ` / 缓存 ${bytes(m.mem_cached)}` : ""} / 总计 ${bytes(m.mem_total)}`
              : undefined
          }
        />
        <MiniBar
          pct={m ? percent(m.disk_used, m.disk_total) : null}
          label={m ? `D ${percent(m.disk_used, m.disk_total).toFixed(0)}%` : "DSK —"}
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

      {/* Col 3: Desktop Real-time Speed */}
      <div className="tnum hidden items-center justify-end gap-2.5 text-xs font-medium lg:flex">
        <span className="inline-flex items-center gap-0.5 text-foreground">
          <IconArrowDown className="size-3 text-online" />
          {m ? compactRate(m.net_rx) : "—"}
        </span>
        <span className="inline-flex items-center gap-0.5 text-foreground/85">
          <IconArrowUp className="size-3 text-brand" />
          {m ? compactRate(m.net_tx) : "—"}
        </span>
      </div>

      {/* Col 4: SLA + Billing / Remaining Valuation */}
      <div className="flex flex-wrap items-center justify-between gap-3 lg:justify-end">
        <UptimeBars bars={node.uptime_bars} sla={node.sla_30d} online={node.online} />
        {showBilling && <BillingBadges node={node} targetCurrency={targetCurrency} compact />}
      </div>
    </div>
  )
})
