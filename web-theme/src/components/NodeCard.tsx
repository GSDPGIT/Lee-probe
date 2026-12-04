import { memo } from "@/lib/memo"
import { useEffect, useRef, useState } from "preact/hooks"
import type { Node } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
import {
  BillingBadges,
  CountryFlag,
  EdgeTelemetryPills,
  RemarkPills,
  RouteUnlockPills,
  StatusBadge,
  TempBadge,
  WorkloadBadges,
} from "@/components/Badges"
import { IconArrowDown, IconArrowUp, IconServerOff, IconShare, IconSettings, OsIcon } from "@/components/Icons"
import { Meter, UptimeBars } from "@/components/Meter"
import { cn } from "@/lib/cn"
import {
  baseOf,
  bytes,
  deployed,
  distroShort,
  FOREVER,
  isInMaintenance,
  monthUsage,
  pair,
  percent,
  rate,
} from "@/lib/format"
import { useI18n } from "@/lib/i18n"

export function NodeCard({
  node,
  showBilling,
  targetCurrency,
  onOpen,
  onShare,
  onWarmDetail,
  onHoverEnter,
  onHoverLeave,
}: {
  node: Node
  showBilling: boolean
  targetCurrency: TargetCurrency
  onOpen: (id: number) => void
  onShare: (node: Node) => void
  onWarmDetail: () => void
  onHoverEnter?: (node: Node, rect: DOMRect) => void
  onHoverLeave?: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(true)

  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === "undefined") return
    const obs = new IntersectionObserver(
      (entries) => setNear(entries[entries.length - 1].isIntersecting),
      { rootMargin: "50% 0px" },
    )
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  const [shown, setShown] = useState(node)
  if (near && shown !== node) setShown(node)

  return (
    <div ref={ref} className="min-w-0">
      <LiveBentoCard
        node={shown}
        showBilling={showBilling}
        targetCurrency={targetCurrency}
        onOpen={onOpen}
        onShare={onShare}
        onWarmDetail={onWarmDetail}
        onHoverEnter={onHoverEnter}
        onHoverLeave={onHoverLeave}
      />
    </div>
  )
}

const LiveBentoCard = memo(function LiveBentoCard({
  node,
  showBilling,
  targetCurrency,
  onOpen,
  onShare,
  onWarmDetail,
  onHoverEnter,
  onHoverLeave,
}: {
  node: Node
  showBilling: boolean
  targetCurrency: TargetCurrency
  onOpen: (id: number) => void
  onShare: (node: Node) => void
  onWarmDetail: () => void
  onHoverEnter?: (node: Node, rect: DOMRect) => void
  onHoverLeave?: () => void
}) {
  const { t } = useI18n()
  const m = node.online ? node.metrics : null
  const isDep = deployed(node)
  const inMaint = isInMaintenance(node)
  const isDown = !node.online && isDep
  const base = baseOf(node)
  const mUsed = monthUsage(node)

  const memUsedPct = m ? percent(m.mem_used, m.mem_total) : null
  const memCachedPct = m && m.mem_cached ? percent(m.mem_cached, m.mem_total) : null
  const memTooltip = m
    ? `已用 ${bytes(m.mem_used)}${m.mem_cached ? ` / 缓存 ${bytes(m.mem_cached)}` : ""} / 总计 ${bytes(m.mem_total)}`
    : undefined

  return (
    <article
      role="button"
      tabIndex={0}
      onPointerEnter={(e) => {
        onWarmDetail()
        if (e.pointerType === "mouse" && onHoverEnter) {
          onHoverEnter(node, (e.currentTarget as HTMLElement).getBoundingClientRect())
        }
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse" && onHoverLeave) onHoverLeave()
      }}
      onClick={() => {
        onHoverLeave?.()
        onOpen(node.id)
      }}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpen(node.id))}
      className={cn(
        "group surface surface-hover flex min-w-0 cursor-pointer flex-col justify-between p-4 select-none",
        isDown &&
          (inMaint
            ? "border-maint/35 bg-maint/[0.03] dark:border-maint/40 dark:bg-maint/[0.05]"
            : "border-danger/35 bg-danger/[0.03] dark:border-danger/40 dark:bg-danger/[0.05]"),
      )}
    >
      {/* Header: Identity, OS, Virt, Temp, GPU/Containers & Status */}
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <CountryFlag code={node.country} />
              <h3 className="truncate text-[14px] font-semibold tracking-tight text-foreground" title={node.name}>
                {node.name}
              </h3>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              {node.os ? (
                <>
                  <OsIcon os={node.os} />
                  <span className="truncate">{distroShort(node.os)}</span>
                  {node.virt && node.virt !== "none" && (
                    <span className="rounded bg-muted px-1.5 py-px text-[10px] font-medium uppercase text-foreground/75">
                      {node.virt}
                    </span>
                  )}
                  {node.arch && <span className="text-[10px] opacity-75">{node.arch}</span>}
                  {m?.temp && <TempBadge temp={m.temp} />}
                  <WorkloadBadges node={node} />
                  <EdgeTelemetryPills node={node} />
                </>
              ) : (
                <>
                  <span>{t("waitingReport")}</span>
                  <EdgeTelemetryPills node={node} />
                </>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              title="生成小鸡体检 / 剩余价值出鸡卡 & 嵌入徽章"
              onClick={(e) => {
                e.stopPropagation()
                onShare(node)
              }}
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-65 transition-all hover:bg-muted hover:text-brand hover:opacity-100"
            >
              <IconShare className="size-3.5" />
            </button>
            <StatusBadge node={node} />
          </div>
        </div>

        {/* Capsule tags split from `public_remark` & v4.0 Carrier Route / Streaming Unlock pills */}
        <RemarkPills node={node} />
        {m && <RouteUnlockPills routes={m.routes} unlocks={m.unlocks} />}
      </div>

      {/* Metrics Body */}
      {isDep ? (
        <div className="relative mt-3.5">
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>
            <div className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Meter
                label={`CPU · ${node.cpu_cores}${t("coresUnit")}`}
                badge={m?.cpu_steal && m.cpu_steal >= 5 ? `Steal ${Math.round(m.cpu_steal)}%` : null}
                pct={m ? m.cpu : null}
                foot={m ? `${t("loadLabel")} ${m.load.map((v) => v.toFixed(2)).join(" ")}` : "—"}
              />
              <Meter
                label={t("mem")}
                pct={memUsedPct}
                secondaryPct={memCachedPct}
                foot={m ? pair(m.mem_used, m.mem_total) : bytes(node.mem_total)}
                tooltip={memTooltip}
              />
              <Meter
                label={t("storage")}
                pct={m ? percent(m.disk_used, m.disk_total) : null}
                foot={m ? pair(m.disk_used, m.disk_total) : bytes(node.disk_total)}
                tooltip={
                  m && (m.disk_read || m.disk_write)
                    ? `实时读写: 读 ${rate(m.disk_read ?? 0)} · 写 ${rate(m.disk_write ?? 0)}`
                    : undefined
                }
              />
              <Meter
                label={t("monthTraffic")}
                pct={node.traffic_limit > 0 ? percent(mUsed, node.traffic_limit) : null}
                empty={FOREVER}
                foot={
                  node.traffic_limit > 0
                    ? pair(mUsed, node.traffic_limit, base)
                    : `${bytes(mUsed, undefined, base)} / ${FOREVER}`
                }
              />
            </div>

            {/* Throughput & Traffic Row */}
            <div className="mt-3.5 grid grid-cols-2 gap-x-3 gap-y-1.5 border-t border-border/70 pt-3 text-xs">
              <span className="tnum inline-flex items-center gap-1 font-medium text-foreground">
                <IconArrowDown className="size-3 text-online" />
                {m ? rate(m.net_rx) : "—"}
              </span>
              <span className="tnum inline-flex items-center gap-1 font-medium text-foreground">
                <IconArrowUp className="size-3 text-brand" />
                {m ? rate(m.net_tx) : "—"}
              </span>
              <span className="tnum inline-flex items-center gap-1 text-[11px] text-muted-foreground" title="当月下行流量">
                <span className="opacity-65">月↓</span> {bytes(node.month_rx, undefined, base)}
              </span>
              <span className="tnum inline-flex items-center gap-1 text-[11px] text-muted-foreground" title="当月上行流量">
                <span className="opacity-65">月↑</span> {bytes(node.month_tx, undefined, base)}
              </span>
            </div>
          </div>

          {isDown && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-0 grid place-items-center">
              {inMaint ? (
                <div className="flex items-center gap-1.5 rounded-full border border-maint/35 bg-card/90 px-3.5 py-1.5 text-xs font-semibold text-maint shadow-sm backdrop-blur-xs">
                  <IconSettings className="size-3.5" />
                  {t("scheduledMaint")}
                </div>
              ) : (
                <div className="flex items-center gap-1.5 rounded-full border border-danger/30 bg-card/90 px-3.5 py-1.5 text-xs font-semibold text-danger shadow-sm backdrop-blur-xs">
                  <IconServerOff className="size-3.5" />
                  {t("nodeOffline")}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <p className="my-5 text-xs leading-relaxed text-muted-foreground">
          节点尚未完成首次连接，请在管理后台复制一键部署脚本接入。
        </p>
      )}

      {/* Footer: 30-day SLA Strip + Billing & Remaining Valuation */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5">
        <UptimeBars bars={node.uptime_bars} sla={node.sla_30d} online={node.online} />
        {showBilling && <BillingBadges node={node} targetCurrency={targetCurrency} />}
      </div>
    </article>
  )
})
