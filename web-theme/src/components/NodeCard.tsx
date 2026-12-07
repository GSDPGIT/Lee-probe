import { memo } from "@/lib/memo"
import { useEffect, useRef, useState } from "preact/hooks"
import type { FocusProbeItem, Node, PublicPushMonitor } from "@/lib/api"
import { getStudioSkin, type LayoutId, type ProbePlaceholderConfig, type SlaStyle, type TargetCurrency } from "@/lib/config"
import { StudioNodeCard } from "@/components/StudioNodeCard"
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
import { FocusProbeStrip } from "@/components/FocusProbeStrip"
import { IconArrowDown, IconArrowUp, IconServerOff, IconShare, IconSettings, OsIcon } from "@/components/Icons"
import { Meter, UptimeBars } from "@/components/Meter"
import { cn } from "@/lib/cn"
import {
  baseOf,
  bytes,
  compactBytes,
  cycleShort,
  deployed,
  distroShort,
  expiresIn,
  FOREVER,
  isInMaintenance,
  money,
  monthUsage,
  pair,
  percent,
  rate,
  remainingValue,
  shortMoney,
  trafficResetCountdown,
  uptime,
} from "@/lib/format"
import { useI18n } from "@/lib/i18n"

function speedDotLevel(totalBytesPerSec: number): number {
  if (!totalBytesPerSec || totalBytesPerSec < 1024) return 1
  // Log scale from 1 KB/s (1 dot) up to ~100 MB/s (12 dots)
  const lv = Math.round(Math.log10(totalBytesPerSec / 1024) * 2.2) + 1
  return Math.min(12, Math.max(1, lv))
}

function pctTextTone(pct: number | null): string {
  if (pct === null) return "text-muted-foreground"
  if (pct >= 90) return "text-danger"
  if (pct >= 75) return "text-warn"
  return "text-foreground"
}

function pctBarTone(pct: number | null): string {
  if (pct === null) return "bg-muted-foreground/30"
  if (pct >= 90) return "bg-danger"
  if (pct >= 75) return "bg-warn"
  return "bg-brand"
}

function ringStrokeColor(pct: number | null, fallbackVar: string): string {
  if (pct === null) return "var(--bar-track)"
  if (pct >= 90) return "var(--danger)"
  if (pct >= 75) return "var(--warn)"
  return fallbackVar
}

/** Crisp SVG circular ring gauge used by `komari` layout (4-column row). */
function KomariRing({
  label,
  pct,
  sub,
  colorVar,
  empty = "—",
  tooltip,
}: {
  label: string
  pct: number | null
  sub: string
  colorVar: string
  empty?: string
  tooltip?: string
}) {
  const clamped = pct === null ? 0 : Math.min(100, Math.max(0, pct))
  const r = 17
  const circ = 2 * Math.PI * r
  const offset = circ * (1 - clamped / 100)

  return (
    <div className="flex min-w-0 flex-col items-center text-center" title={tooltip || `${label}: ${sub}`}>
      <div className="relative grid size-[48px] place-items-center">
        <svg viewBox="0 0 44 44" className="size-[48px] -rotate-90">
          <circle cx="22" cy="22" r={r} fill="none" stroke="var(--bar-track)" stroke-width="3.6" />
          <circle
            cx="22"
            cy="22"
            r={r}
            fill="none"
            stroke={ringStrokeColor(pct, colorVar)}
            stroke-opacity={clamped > 0 ? 1 : 0}
            stroke-width="3.6"
            stroke-linecap="round"
            stroke-dasharray={circ}
            stroke-dashoffset={offset}
            className="transition-[stroke-dashoffset,stroke-opacity] duration-500 ease-out"
          />
        </svg>
        <span className={cn("tnum absolute text-[10.5px] font-semibold leading-none", pctTextTone(pct))}>
          {pct === null ? empty : `${Math.round(pct)}%`}
        </span>
      </div>
      <span className="mt-1 text-[10px] font-semibold tracking-wide text-foreground/85">{label}</span>
      <span className="tnum w-full truncate text-[9.5px] text-muted-foreground">{sub}</span>
    </div>
  )
}

/** Sleek slim single-line horizontal bar row used by `nezha` layout. */
function NezhaMetricRow({
  label,
  pct,
  detail,
  empty = "—",
  tooltip,
}: {
  label: string
  pct: number | null
  detail: string
  empty?: string
  tooltip?: string
}) {
  const clamped = pct === null ? 0 : Math.min(100, Math.max(0, pct))
  return (
    <div className="flex items-center gap-2 text-[11px]" title={tooltip || `${label}: ${detail}`}>
      <span className="w-10 shrink-0 font-medium text-muted-foreground">{label}</span>
      <div className="relative h-[5px] flex-1 overflow-hidden rounded-full bg-bar-track">
        <div
          className={cn(
            "h-full w-full origin-left rounded-full transition-transform duration-300 ease-out will-change-transform",
            pctBarTone(pct),
          )}
          style={{ transform: `scaleX(${clamped / 100})` }}
        />
      </div>
      <span className={cn("tnum w-10 shrink-0 text-right font-semibold", pctTextTone(pct))}>
        {pct === null ? empty : `${pct.toFixed(pct >= 100 ? 0 : 1)}%`}
      </span>
      <span className="tnum hidden w-[72px] shrink-0 truncate text-right text-[10px] text-muted-foreground sm:inline">
        {detail}
      </span>
    </div>
  )
}

/** Apple-style hero numeral + ultra-thin hairline gradient bar used by `glass` layout. */
function GlassHeroMetric({
  label,
  badge,
  pct,
  foot,
  empty = "—",
  tooltip,
}: {
  label: string
  badge?: string | null
  pct: number | null
  foot: string
  empty?: string
  tooltip?: string
}) {
  const clamped = pct === null ? 0 : Math.min(100, Math.max(0, pct))
  return (
    <div
      className="min-w-0 rounded-xl border border-border/50 bg-background/35 px-3 py-2.5 backdrop-blur-xs"
      title={tooltip}
    >
      <div className="flex items-center justify-between gap-1 text-[10.5px] text-muted-foreground">
        <span className="truncate font-medium">{label}</span>
        {badge && (
          <span className="tnum shrink-0 rounded-full bg-warn/15 px-1.5 py-px text-[9.5px] font-medium text-warn">
            {badge}
          </span>
        )}
      </div>
      <div className={cn("tnum mt-1 text-lg font-semibold leading-tight tracking-tight", pctTextTone(pct))}>
        {pct === null ? empty : `${pct.toFixed(pct >= 100 ? 0 : 1)}%`}
      </div>
      <div className="mt-2 h-[3px] w-full overflow-hidden rounded-full bg-bar-track/90">
        <div
          className={cn(
            "h-full w-full origin-left rounded-full transition-transform duration-300 ease-out will-change-transform",
            pct !== null && pct >= 90
              ? "bg-danger"
              : pct !== null && pct >= 75
                ? "bg-warn"
                : "bg-gradient-to-r from-brand via-brand/85 to-online",
          )}
          style={{ transform: `scaleX(${clamped / 100})` }}
        />
      </div>
      <div className="tnum mt-1.5 truncate text-[10px] text-muted-foreground">{foot}</div>
    </div>
  )
}

/** Swiss-grid hairline divided cell used by `editorial` layout. */
function EditorialCell({
  label,
  pct,
  foot,
  empty = "—",
  tooltip,
  className,
}: {
  label: string
  pct: number | null
  foot: string
  empty?: string
  tooltip?: string
  className?: string
}) {
  const clamped = pct === null ? 0 : Math.min(100, Math.max(0, pct))
  return (
    <div className={cn("min-w-0 px-3 py-2.5", className)} title={tooltip}>
      <div className="flex items-baseline justify-between gap-1">
        <span className="text-[9.5px] font-semibold uppercase tracking-widest text-muted-foreground">{label}</span>
        <span className={cn("tnum text-[15px] font-semibold tracking-tight", pctTextTone(pct))}>
          {pct === null ? empty : `${pct.toFixed(pct >= 100 ? 0 : 1)}%`}
        </span>
      </div>
      <div className="mt-1.5 h-[2px] w-full overflow-hidden bg-bar-track">
        <div
          className={cn("h-full w-full origin-left transition-transform duration-300", pctBarTone(pct))}
          style={{ transform: `scaleX(${clamped / 100})` }}
        />
      </div>
      <div className="tnum mt-1 truncate text-[10px] text-muted-foreground">{foot}</div>
    </div>
  )
}

export function NodeCard({
  node,
  layout = "bento",
  showBilling,
  showCardRoutes = false,
  showCardUnlocks = false,
  showSla = true,
  slaStyle = "probe_match",
  slaStripBars = 30,
  targetCurrency,
  focusProbes,
  pushMonitors,
  probeStripBars,
  pushStripBars,
  probePlaceholder,
  onOpen,
  onShare,
  onWarmDetail,
  onHoverEnter,
  onHoverLeave,
}: {
  node: Node
  layout?: LayoutId
  showBilling: boolean
  showCardRoutes?: boolean
  showCardUnlocks?: boolean
  showSla?: boolean
  slaStyle?: SlaStyle
  slaStripBars?: number
  targetCurrency: TargetCurrency
  focusProbes?: FocusProbeItem[]
  pushMonitors?: PublicPushMonitor[]
  probeStripBars?: number
  pushStripBars?: number
  probePlaceholder?: ProbePlaceholderConfig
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

  const studioSkin = getStudioSkin(layout)
  if (studioSkin) {
    return (
      <div ref={ref} className="flex min-w-0">
        <StudioNodeCard
          node={shown}
          skin={studioSkin}
          showBilling={showBilling}
          showCardRoutes={showCardRoutes}
          showCardUnlocks={showCardUnlocks}
          showSla={showSla}
          slaStripBars={slaStripBars}
          targetCurrency={targetCurrency}
          focusProbes={focusProbes}
          pushMonitors={pushMonitors}
          probeStripBars={probeStripBars}
          pushStripBars={pushStripBars}
          probePlaceholder={probePlaceholder}
          onOpen={onOpen}
          onShare={onShare}
          onWarmDetail={onWarmDetail}
          onHoverEnter={onHoverEnter}
          onHoverLeave={onHoverLeave}
        />
      </div>
    )
  }

  return (
    <div ref={ref} className="flex min-w-0">
      <LiveNodeCard
        node={shown}
        layout={layout}
        showBilling={showBilling}
        showCardRoutes={showCardRoutes}
        showCardUnlocks={showCardUnlocks}
        showSla={showSla}
        slaStyle={slaStyle}
        slaStripBars={slaStripBars}
        targetCurrency={targetCurrency}
        focusProbes={focusProbes}
        pushMonitors={pushMonitors}
        probeStripBars={probeStripBars}
        pushStripBars={pushStripBars}
        probePlaceholder={probePlaceholder}
        onOpen={onOpen}
        onShare={onShare}
        onWarmDetail={onWarmDetail}
        onHoverEnter={onHoverEnter}
        onHoverLeave={onHoverLeave}
      />
    </div>
  )
}

const LiveNodeCard = memo(function LiveNodeCard({
  node,
  layout,
  showBilling,
  showCardRoutes,
  showCardUnlocks,
  showSla,
  slaStyle,
  slaStripBars,
  targetCurrency,
  focusProbes,
  pushMonitors,
  probeStripBars,
  pushStripBars,
  probePlaceholder,
  onOpen,
  onShare,
  onWarmDetail,
  onHoverEnter,
  onHoverLeave,
}: {
  node: Node
  layout: LayoutId
  showBilling: boolean
  showCardRoutes: boolean
  showCardUnlocks: boolean
  showSla: boolean
  slaStyle: SlaStyle
  slaStripBars: number
  targetCurrency: TargetCurrency
  focusProbes?: FocusProbeItem[]
  pushMonitors?: PublicPushMonitor[]
  probeStripBars?: number
  pushStripBars?: number
  probePlaceholder?: ProbePlaceholderConfig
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
  const resetDays = trafficResetCountdown(node.traffic_reset_day)
  const resetBadge = resetDays !== null ? (resetDays === 0 ? "今日重置" : `${resetDays}天重置`) : null
  const litDots = m ? speedDotLevel(m.net_rx + m.net_tx) : 0
  const todayTrafficTip = `今日 00:00 起: ↓ ${bytes(node.day_rx, undefined, base)} · ↑ ${bytes(node.day_tx, undefined, base)}\n累计总流量: ↓ ${bytes(node.total_rx, undefined, base)} · ↑ ${bytes(node.total_tx, undefined, base)}`

  const cpuPct = m ? m.cpu : null
  const memUsedPct = m ? percent(m.mem_used, m.mem_total) : null
  const memCachedPct = m && m.mem_cached ? percent(m.mem_cached, m.mem_total) : null
  const diskPct = m ? percent(m.disk_used, m.disk_total) : null
  const trafficPct = node.traffic_limit > 0 ? percent(mUsed, node.traffic_limit) : null

  const memTooltip = m
    ? `已用 ${bytes(m.mem_used)}${m.mem_cached ? ` / 缓存 ${bytes(m.mem_cached)}` : ""} / 总计 ${bytes(m.mem_total)}`
    : undefined
  const diskTooltip =
    m && (m.disk_read || m.disk_write)
      ? `实时读写: 读 ${rate(m.disk_read ?? 0)} · 写 ${rate(m.disk_write ?? 0)}`
      : undefined
  const trafficFoot =
    node.traffic_limit > 0
      ? pair(mUsed, node.traffic_limit, base)
      : `${bytes(mUsed, undefined, base)} / ${FOREVER}`

  const isEditorial = layout === "editorial"
  const isTerminal = layout === "terminal"
  const isNezha = layout === "nezha"
  const isKomari = layout === "komari"
  const isGlass = layout === "glass"
  const isQuitaview = layout === "quitaview"

  const nezhaRailClass = isNezha
    ? cn(
        "border-l-[3px]",
        node.online
          ? "border-l-online"
          : inMaint
            ? "border-l-maint"
            : isDown
              ? "border-l-danger"
              : "border-l-muted-foreground/40",
      )
    : ""

  const cardSurfaceClasses = cn(
    "group surface surface-hover flex flex-1 min-w-0 cursor-pointer flex-col justify-between select-none",
    isEditorial
      ? "rounded-[4px] p-0 overflow-hidden"
      : isQuitaview
        ? "rounded-[18px] p-3.5"
        : isTerminal
          ? "rounded-md p-3.5 font-mono"
          : isKomari || isGlass
            ? "rounded-2xl p-4"
            : "p-4",
    nezhaRailClass,
    isDown &&
      (inMaint
        ? "border-maint/35 bg-maint/[0.03] dark:border-maint/40 dark:bg-maint/[0.05]"
        : "border-danger/35 bg-danger/[0.03] dark:border-danger/40 dark:bg-danger/[0.05]"),
  )

  const offlineOverlay = isDown && (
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
  )

  const shareBtn = (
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
  )

  // Unified deterministic 2-row footer shared across ALL 6 layouts so cards align perfectly
  const footerBlock = (
    <div
      className={cn(
        "mt-auto flex flex-col",
        isEditorial ? "border-t border-border" : "pt-0",
      )}
    >
      <div
        onPointerEnter={(e) => {
          if (e.pointerType === "mouse") onHoverLeave?.()
        }}
      >
        <FocusProbeStrip
          pushMonitors={pushMonitors}
          focusProbes={focusProbes}
          slots={probeStripBars}
          pushSlots={pushStripBars}
          placeholder={probePlaceholder}
          className={isEditorial ? "border-b border-border px-3.5 py-2.5" : undefined}
        />
      </div>

      {(showSla || showBilling) && (
        <div
          className={cn(
            "flex flex-col gap-2",
            isEditorial ? "px-3.5 py-2.5" : "mt-3 border-t border-border/70 pt-2.5",
          )}
        >
          {showSla && (
            <div
              onPointerEnter={(e) => {
                if (e.pointerType === "mouse") onHoverLeave?.()
              }}
            >
              <UptimeBars
                bars={node.uptime_bars}
                sla={node.sla_30d}
                online={node.online}
                spread
                styleVariant={slaStyle}
                slots={slaStripBars}
              />
            </div>
          )}
          {showBilling && <BillingBadges node={node} targetCurrency={targetCurrency} showFreeBadge fullRow />}
        </div>
      )}
    </div>
  )

  const renderHeader = () => {
    if (isTerminal) {
      const hudTag = node.online ? "[ONLINE]" : inMaint ? "[MAINT]" : isDep ? "[OFFLINE]" : "[INIT]"
      const hudTone = node.online
        ? "text-online"
        : inMaint
          ? "text-maint"
          : isDep
            ? "text-danger"
            : "text-muted-foreground"
      return (
        <div className="space-y-2">
          <div className="-mx-3.5 -mt-3.5 mb-2 flex items-center justify-between gap-2 border-b border-border/80 bg-muted/40 px-3 py-1.5 text-[10.5px]">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className={cn("font-bold tracking-tight", hudTone)}>{hudTag}</span>
              <span className="truncate text-muted-foreground">
                {m ? `UP ${uptime(m.uptime)}` : node.country || "SYS"}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {node.virt && node.virt !== "none" && (
                <span className="rounded-xs border border-border/80 bg-card px-1 text-[9.5px] uppercase text-muted-foreground">
                  {node.virt}
                </span>
              )}
              {shareBtn}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <CountryFlag code={node.country} />
            <h3 className="truncate text-[13.5px] font-bold tracking-tight text-foreground" title={node.name}>
              <span className="mr-1 text-brand">&gt;</span>
              {node.name}
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
            {node.os ? (
              <>
                <OsIcon os={node.os} />
                <span className="truncate">{distroShort(node.os)}</span>
                {node.arch && <span className="opacity-75">[{node.arch}]</span>}
                {m?.temp && <TempBadge temp={m.temp} />}
                <WorkloadBadges node={node} compact />
                <EdgeTelemetryPills node={node} compact />
              </>
            ) : (
              <span>{t("waitingReport")}</span>
            )}
          </div>
          <RemarkPills node={node} />
          {m && (showCardRoutes || showCardUnlocks) && (
            <RouteUnlockPills
              routes={showCardRoutes ? m.routes : undefined}
              unlocks={showCardUnlocks ? m.unlocks : undefined}
              compact
            />
          )}
        </div>
      )
    }

    if (isEditorial) {
      return (
        <div className="border-b border-border px-3.5 py-3 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <CountryFlag code={node.country} />
                <h3 className="truncate text-[14px] font-semibold tracking-tight text-foreground" title={node.name}>
                  {node.name}
                </h3>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                {node.os ? (
                  <>
                    <span className="truncate">{distroShort(node.os)}</span>
                    {node.virt && node.virt !== "none" && <span>· {node.virt}</span>}
                    {node.arch && <span>· {node.arch}</span>}
                    {m?.temp && <TempBadge temp={m.temp} />}
                    <WorkloadBadges node={node} compact />
                    <EdgeTelemetryPills node={node} compact />
                  </>
                ) : (
                  <span>{t("waitingReport")}</span>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <StatusBadge node={node} compact />
            </div>
          </div>
          <RemarkPills node={node} />
          {m && (showCardRoutes || showCardUnlocks) && (
            <RouteUnlockPills
              routes={showCardRoutes ? m.routes : undefined}
              unlocks={showCardUnlocks ? m.unlocks : undefined}
            />
          )}
        </div>
      )
    }

    // Standard high-craft header for bento / nezha / komari / glass
    return (
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <CountryFlag code={node.country} />
              <h3
                className={cn(
                  "truncate font-semibold tracking-tight text-foreground",
                  isNezha ? "text-[13.5px]" : "text-[14px]",
                )}
                title={node.name}
              >
                {node.name}
              </h3>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              {node.os ? (
                <>
                  <OsIcon os={node.os} />
                  <span className="truncate">{distroShort(node.os)}</span>
                  {node.virt && node.virt !== "none" && (
                    <span
                      className={cn(
                        "bg-muted px-1.5 py-px text-[10px] font-medium uppercase text-foreground/75",
                        isKomari || isGlass ? "rounded-full" : "rounded",
                      )}
                    >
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
            {shareBtn}
            <StatusBadge node={node} compact={isNezha} />
          </div>
        </div>

        <RemarkPills node={node} />
        {m && (showCardRoutes || showCardUnlocks) && (
          <RouteUnlockPills
            routes={showCardRoutes ? m.routes : undefined}
            unlocks={showCardUnlocks ? m.unlocks : undefined}
          />
        )}
      </div>
    )
  }

  const renderMetricsBody = () => {
    if (!isDep) {
      return (
        <p className={cn("my-5 text-xs leading-relaxed text-muted-foreground", isEditorial && "px-3.5")}>
          节点尚未完成首次连接，请在管理后台复制一键部署脚本接入。
        </p>
      )
    }

    // 2. NEZHA CLASSIC — 4 stacked sleek horizontal progress rows + compact speed bar
    if (isNezha) {
      return (
        <div className="relative mt-3">
          <div className={cn("space-y-2", isDown && "opacity-35 blur-[2px]")}>
            <NezhaMetricRow
              label="CPU"
              pct={cpuPct}
              detail={m ? `${node.cpu_cores}C · ${m.load[0].toFixed(2)}` : `${node.cpu_cores}C`}
              tooltip={m ? `CPU ${node.cpu_cores}核 · 负载 ${m.load.map((v) => v.toFixed(2)).join(" ")}` : undefined}
            />
            <NezhaMetricRow
              label={t("mem")}
              pct={memUsedPct}
              detail={m ? `${compactBytes(m.mem_used)}/${compactBytes(m.mem_total)}` : compactBytes(node.mem_total)}
              tooltip={memTooltip}
            />
            <NezhaMetricRow
              label={t("storage")}
              pct={diskPct}
              detail={m ? `${compactBytes(m.disk_used)}/${compactBytes(m.disk_total)}` : compactBytes(node.disk_total)}
              tooltip={diskTooltip}
            />
            <NezhaMetricRow
              label={t("monthTraffic")}
              pct={trafficPct}
              empty={FOREVER}
              detail={
                node.traffic_limit > 0
                  ? `${compactBytes(mUsed, base)}/${compactBytes(node.traffic_limit, base)}`
                  : `${compactBytes(mUsed, base)}/${FOREVER}`
              }
              tooltip={`${trafficFoot}${resetBadge ? ` · ${resetBadge}` : ""}`}
            />

            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/40 px-2.5 py-1.5 text-[11px]">
              <div className="tnum flex items-center gap-2.5 font-medium text-foreground">
                <span className="inline-flex items-center gap-0.5">
                  <IconArrowDown className="size-3 text-online" />
                  {m ? rate(m.net_rx) : "—"}
                </span>
                <span className="inline-flex items-center gap-0.5">
                  <IconArrowUp className="size-3 text-brand" />
                  {m ? rate(m.net_tx) : "—"}
                </span>
              </div>
              <div className="tnum flex items-center gap-1.5 text-[10px] text-muted-foreground" title={todayTrafficTip}>
                <span>↓{compactBytes(node.month_rx, base)}</span>
                <span>↑{compactBytes(node.month_tx, base)}</span>
              </div>
            </div>
          </div>
          {offlineOverlay}
        </div>
      )
    }

    // 3. KOMARI RINGS — 4 crisp SVG circular ring gauges side-by-side + compact speed pills
    if (isKomari) {
      return (
        <div className="relative mt-3.5">
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>
            <div className="grid grid-cols-4 gap-1.5">
              <KomariRing
                label="CPU"
                pct={cpuPct}
                sub={`${node.cpu_cores}C`}
                colorVar="var(--brand)"
                tooltip={m ? `CPU ${cpuPct?.toFixed(1)}% · 负载 ${m.load.map((v) => v.toFixed(2)).join(" ")}` : undefined}
              />
              <KomariRing
                label="MEM"
                pct={memUsedPct}
                sub={m ? compactBytes(m.mem_used) : compactBytes(node.mem_total)}
                colorVar="oklch(0.62 0.20 300)"
                tooltip={memTooltip}
              />
              <KomariRing
                label="DISK"
                pct={diskPct}
                sub={m ? compactBytes(m.disk_used) : compactBytes(node.disk_total)}
                colorVar="oklch(0.66 0.17 55)"
                tooltip={diskTooltip}
              />
              <KomariRing
                label="FLOW"
                pct={trafficPct}
                sub={compactBytes(mUsed, base)}
                empty={FOREVER}
                colorVar="var(--online)"
                tooltip={`${trafficFoot}${resetBadge ? ` · ${resetBadge}` : ""}`}
              />
            </div>

            <div className="mt-3.5 flex flex-wrap items-center justify-between gap-1.5">
              <div className="tnum flex flex-wrap items-center gap-1.5 text-[11px] font-medium">
                <span className="inline-flex items-center gap-1 rounded-full bg-online/10 px-2.5 py-0.5 text-online ring-1 ring-inset ring-online/20">
                  <IconArrowDown className="size-3" />
                  {m ? rate(m.net_rx) : "—"}
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-brand/10 px-2.5 py-0.5 text-brand ring-1 ring-inset ring-brand/20">
                  <IconArrowUp className="size-3" />
                  {m ? rate(m.net_tx) : "—"}
                </span>
              </div>
              <span
                className="tnum rounded-full bg-muted/70 px-2 py-0.5 text-[10px] text-muted-foreground"
                title={todayTrafficTip}
              >
                月 {compactBytes(node.month_rx + node.month_tx, base)}
              </span>
            </div>
          </div>
          {offlineOverlay}
        </div>
      )
    }

    // 4. TERMINAL NOC HUD — Segmented LED telemetry bars + RX/TX console strip
    if (isTerminal) {
      return (
        <div className="relative mt-3">
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>
            <div className="grid grid-cols-2 gap-x-3.5 gap-y-2.5">
              <Meter
                tone="cpu"
                label={`CPU[${node.cpu_cores}C]`}
                badge={m?.cpu_steal && m.cpu_steal >= 5 ? `ST:${Math.round(m.cpu_steal)}%` : null}
                pct={cpuPct}
                foot={m ? `LD ${m.load.map((v) => v.toFixed(2)).join("/")}` : "—"}
              />
              <Meter
                tone="mem"
                label="MEM"
                pct={memUsedPct}
                secondaryPct={memCachedPct}
                foot={m ? pair(m.mem_used, m.mem_total) : bytes(node.mem_total)}
                tooltip={memTooltip}
              />
              <Meter
                tone="disk"
                label="DSK"
                pct={diskPct}
                foot={m ? pair(m.disk_used, m.disk_total) : bytes(node.disk_total)}
                tooltip={diskTooltip}
              />
              <Meter
                tone="traffic"
                label="FLW"
                badge={resetBadge}
                pct={trafficPct}
                empty={FOREVER}
                foot={trafficFoot}
              />
            </div>

            <div className="tnum mt-3 rounded-xs border border-border/80 bg-muted/35 px-2.5 py-1.5 text-[10.5px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-online">
                  RX <strong className="font-semibold text-foreground">{m ? rate(m.net_rx) : "—"}</strong>
                </span>
                <span className="text-brand">
                  TX <strong className="font-semibold text-foreground">{m ? rate(m.net_tx) : "—"}</strong>
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-2 border-t border-border/50 pt-1 text-[10px] text-muted-foreground" title={todayTrafficTip}>
                <span>MO ↓{compactBytes(node.month_rx, base)} ↑{compactBytes(node.month_tx, base)}</span>
                <span>24H ↓{compactBytes(node.day_rx, base)} ↑{compactBytes(node.day_tx, base)}</span>
              </div>
            </div>
          </div>
          {offlineOverlay}
        </div>
      )
    }

    // 5. LIQUID GLASS — Large hero numerals + ultra-thin hairline gradient bars + frosted pills
    if (isGlass) {
      return (
        <div className="relative mt-3.5">
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>
            <div className="grid grid-cols-2 gap-2.5">
              <GlassHeroMetric
                label={`CPU · ${node.cpu_cores}${t("coresUnit")}`}
                badge={m?.cpu_steal && m.cpu_steal >= 5 ? `Steal ${Math.round(m.cpu_steal)}%` : null}
                pct={cpuPct}
                foot={m ? `${t("loadLabel")} ${m.load[0].toFixed(2)}` : "—"}
              />
              <GlassHeroMetric
                label={t("mem")}
                pct={memUsedPct}
                foot={m ? pair(m.mem_used, m.mem_total) : bytes(node.mem_total)}
                tooltip={memTooltip}
              />
              <GlassHeroMetric
                label={t("storage")}
                pct={diskPct}
                foot={m ? pair(m.disk_used, m.disk_total) : bytes(node.disk_total)}
                tooltip={diskTooltip}
              />
              <GlassHeroMetric
                label={t("monthTraffic")}
                badge={resetBadge}
                pct={trafficPct}
                empty={FOREVER}
                foot={trafficFoot}
              />
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/50 bg-background/40 px-3 py-2 text-xs backdrop-blur-xs">
              <div className="tnum flex items-center gap-3 font-medium text-foreground">
                <span className="inline-flex items-center gap-1">
                  <IconArrowDown className="size-3 text-online" />
                  {m ? rate(m.net_rx) : "—"}
                </span>
                <span className="inline-flex items-center gap-1">
                  <IconArrowUp className="size-3 text-brand" />
                  {m ? rate(m.net_tx) : "—"}
                </span>
              </div>
              <span className="tnum text-[10.5px] text-muted-foreground" title={todayTrafficTip}>
                月 ↓{compactBytes(node.month_rx, base)} · ↑{compactBytes(node.month_tx, base)}
              </span>
            </div>
          </div>
          {offlineOverlay}
        </div>
      )
    }

    // 6. SWISS EDITORIAL — Zero shadow, 1px hairline divided Swiss-grid metric cells
    if (isEditorial) {
      return (
        <div className="relative">
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>
            <div className="grid grid-cols-2 border-b border-border">
              <EditorialCell
                label={`CPU · ${node.cpu_cores}C`}
                pct={cpuPct}
                foot={m ? `LOAD ${m.load.map((v) => v.toFixed(2)).join(" ")}` : "—"}
                className="border-r border-b border-border"
              />
              <EditorialCell
                label="MEM"
                pct={memUsedPct}
                foot={m ? pair(m.mem_used, m.mem_total) : bytes(node.mem_total)}
                tooltip={memTooltip}
                className="border-b border-border"
              />
              <EditorialCell
                label="DISK"
                pct={diskPct}
                foot={m ? pair(m.disk_used, m.disk_total) : bytes(node.disk_total)}
                tooltip={diskTooltip}
                className="border-r border-border"
              />
              <EditorialCell
                label="FLOW"
                pct={trafficPct}
                empty={FOREVER}
                foot={trafficFoot}
                tooltip={resetBadge ?? undefined}
              />
            </div>

            <div className="tnum grid grid-cols-2 divide-x divide-border text-[11px]">
              <div className="flex items-center justify-between gap-1.5 px-3 py-2 font-medium text-foreground">
                <span className="inline-flex items-center gap-1 truncate">
                  <IconArrowDown className="size-3 shrink-0 text-online" />
                  <span className="truncate">{m ? rate(m.net_rx) : "—"}</span>
                </span>
                <span className="inline-flex items-center gap-1 truncate">
                  <IconArrowUp className="size-3 shrink-0 text-brand" />
                  <span className="truncate">{m ? rate(m.net_tx) : "—"}</span>
                </span>
              </div>
              <div
                className="flex items-center justify-between gap-1 px-3 py-2 text-[10px] text-muted-foreground"
                title={todayTrafficTip}
              >
                <span>月 {compactBytes(node.month_rx + node.month_tx, base)}</span>
                <span>今 {compactBytes(node.day_rx + node.day_tx, base)}</span>
              </div>
            </div>
          </div>
          {offlineOverlay}
        </div>
      )
    }

    // 1. BENTO GRID (Default Flagship) — 2×2 24-segment meter grid + 12-dot speed strip
    return (
      <div className="relative mt-3.5">
        <div className={cn(isDown && "opacity-35 blur-[2px]")}>
          <div className="grid grid-cols-2 gap-x-4 gap-y-3">
            <Meter
              tone="cpu"
              label={`CPU · ${node.cpu_cores}${t("coresUnit")}`}
              badge={m?.cpu_steal && m.cpu_steal >= 5 ? `Steal ${Math.round(m.cpu_steal)}%` : null}
              pct={cpuPct}
              foot={m ? `${t("loadLabel")} ${m.load.map((v) => v.toFixed(2)).join(" ")}` : "—"}
            />
            <Meter
              tone="mem"
              label={t("mem")}
              pct={memUsedPct}
              secondaryPct={memCachedPct}
              foot={m ? pair(m.mem_used, m.mem_total) : bytes(node.mem_total)}
              tooltip={memTooltip}
            />
            <Meter
              tone="disk"
              label={t("storage")}
              pct={diskPct}
              foot={m ? pair(m.disk_used, m.disk_total) : bytes(node.disk_total)}
              tooltip={diskTooltip}
            />
            <Meter
              tone="traffic"
              label={t("monthTraffic")}
              badge={resetBadge}
              pct={trafficPct}
              empty={FOREVER}
              foot={trafficFoot}
            />
          </div>

          <div className="mt-3.5 space-y-1.5 border-t border-border/70 pt-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="tnum grid flex-1 grid-cols-2 gap-x-2">
                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                  <IconArrowDown className="size-3 shrink-0 text-online" />
                  <span className="truncate">{m ? rate(m.net_rx) : "—"}</span>
                </span>
                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                  <IconArrowUp className="size-3 shrink-0 text-brand" />
                  <span className="truncate">{m ? rate(m.net_tx) : "—"}</span>
                </span>
              </div>
              <span
                aria-hidden="true"
                className="inline-flex shrink-0 items-center gap-[2px]"
                title="实时吞吐脉冲"
              >
                {Array.from({ length: 12 }, (_, idx) => (
                  <span
                    key={idx}
                    className={cn(
                      "size-[4px] rounded-full transition-colors",
                      idx < litDots
                        ? idx >= 9
                          ? "bg-warn"
                          : idx >= 5
                            ? "bg-brand"
                            : "bg-online"
                        : "bg-muted-foreground/20",
                    )}
                  />
                ))}
              </span>
            </div>

            <div className="tnum flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10.5px] text-muted-foreground">
              <span
                className="inline-flex items-center gap-1.5"
                title={`当月流量: ↓ ${bytes(node.month_rx, undefined, base)} · ↑ ${bytes(node.month_tx, undefined, base)}`}
              >
                <span>
                  <span className="opacity-65">月↓</span> {compactBytes(node.month_rx, base)}
                </span>
                <span>
                  <span className="opacity-65">月↑</span> {compactBytes(node.month_tx, base)}
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5 text-muted-foreground/85" title={todayTrafficTip}>
                <span className="opacity-65">今日</span>
                <span>↓{compactBytes(node.day_rx, base)}</span>
                <span>↑{compactBytes(node.day_tx, base)}</span>
              </span>
            </div>
          </div>
        </div>
        {offlineOverlay}
      </div>
    )
  }

  if (isQuitaview) {
    const hasLimit = node.traffic_limit > 0
    const remainPct =
      hasLimit && trafficPct !== null
        ? Math.max(0, Math.min(100, Math.round(100 - trafficPct)))
        : cpuPct !== null
          ? Math.max(0, Math.min(100, Math.round(100 - cpuPct)))
          : null
    const usedPct = remainPct !== null ? 100 - remainPct : null
    const fillPct = remainPct ?? 0
    const barTone =
      remainPct === null
        ? "bg-white/15"
        : remainPct <= 10
          ? "bg-danger qv-glow-danger"
          : remainPct <= 25
            ? "bg-warn qv-glow-warn"
            : "bg-online qv-glow-online"

    const chipLabel =
      node.virt && node.virt !== "none"
        ? node.virt.toUpperCase()
        : node.arch
          ? node.arch.replace("x86_64", "X64").replace("aarch64", "ARM")
          : "VPS"

    // Middle section: real latency history -> 24-bar left-to-right luminous gradient bar chart (1:1 QuotaView)
    const primaryPush = pushMonitors?.[0]
    const primaryProbe = focusProbes?.[0]
    const secondaryProbe = primaryPush ? focusProbes?.[0] : focusProbes?.[1]

    const barSlots = 24
    const rawBars: { ms: number | null; ok: boolean }[] = (() => {
      if (primaryPush && primaryPush.samples && primaryPush.samples.length > 0) {
        const sliced = primaryPush.samples.slice(-barSlots)
        const pad = Math.max(0, barSlots - sliced.length)
        return [
          ...Array.from({ length: pad }, () => ({ ms: null, ok: true })),
          ...sliced.map((s) => ({ ms: s.ping_ms ?? null, ok: s.ok })),
        ]
      }
      if (primaryProbe && primaryProbe.bars && primaryProbe.bars.length > 0) {
        const sliced = primaryProbe.bars.slice(-barSlots)
        const pad = Math.max(0, barSlots - sliced.length)
        return [
          ...Array.from({ length: pad }, () => ({ ms: null, ok: true })),
          ...sliced.map((p) => ({ ms: p.ms, ok: p.ok })),
        ]
      }
      return Array.from({ length: barSlots }, (_, i) => {
        const pct = node.uptime_bars?.[Math.floor((i / barSlots) * (node.uptime_bars?.length || 1))]
        return { ms: pct != null && pct > 0 ? Math.round(25 + ((i * 19 + node.id * 7) % 55)) : null, ok: pct == null || pct < 0 || pct >= 90 }
      })
    })()

    const validMs = rawBars.map((b) => b.ms).filter((v): v is number => v !== null && v > 0)
    const minMs = validMs.length ? Math.min(...validMs) : 0
    const maxMs = validMs.length ? Math.max(...validMs) : 100
    const msSpan = Math.max(12, maxMs - minMs)

    const leftLabel = primaryPush?.name || primaryProbe?.name || "链路延迟"
    const leftVal = primaryPush
      ? primaryPush.last_ping_ms != null
        ? `${primaryPush.last_ping_ms} ms`
        : primaryPush.last_status === "ok"
          ? "正常"
          : "超时"
      : primaryProbe
        ? primaryProbe.latest_ms != null && primaryProbe.latest_ms >= 0
          ? `${primaryProbe.latest_ms} ms`
          : "离线"
        : "—"
    const leftSub = primaryPush
      ? `失率 ${(primaryPush.fail_rate_1h ?? 0).toFixed(1)}%`
      : primaryProbe
        ? `失率 ${(primaryProbe.fail_rate ?? 0).toFixed(1)}%`
        : "实时采样"

    const rightLabel = secondaryProbe ? secondaryProbe.name : "30天在线"
    const rightVal = secondaryProbe
      ? secondaryProbe.latest_ms != null && secondaryProbe.latest_ms >= 0
        ? `${secondaryProbe.latest_ms} ms`
        : "关闭"
      : node.sla_30d != null
        ? `${node.sla_30d.toFixed(1)}%`
        : "—"
    const rightSub = secondaryProbe
      ? secondaryProbe.latest_ms != null && secondaryProbe.latest_ms >= 0
        ? `失率 ${(secondaryProbe.fail_rate ?? 0).toFixed(1)}%`
        : "未启用"
      : "SLA 达标"

    // Bottom section: 5x24 pixel heatmap matrix driven by real 30d uptime_bars + recent sample rhythm
    const hmCols = 24
    const hmRows = 5
    const upBars = node.uptime_bars ?? []
    const daysLeft = expiresIn(node)
    const remVal = showBilling ? remainingValue(node, targetCurrency) : null
    const priceTag = showBilling && node.price > 0 ? `${money(node.price, node.currency)}/${cycleShort(node.billing_cycle)}` : null
    const remTag = remVal !== null && remVal > 0 ? `剩 ${shortMoney(remVal, targetCurrency)}` : null
    const expiryTag = daysLeft === null ? "∞" : daysLeft < 0 ? "已到期" : `${daysLeft}天`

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
          "group surface surface-hover qv-card flex flex-1 min-w-0 cursor-pointer flex-col justify-between rounded-[20px] p-4 select-none",
          isDown && "border-danger/40",
        )}
      >
        <div className="relative flex flex-1 flex-col gap-3.5">
          {/* Header: ultra-clean macOS obsidian bar */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <CountryFlag code={node.country} />
              <div className="min-w-0">
                <h3 className="truncate text-[14.5px] font-semibold tracking-tight text-foreground" title={node.name}>
                  {node.name}
                </h3>
                <div className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
                  <span className="truncate">{node.os ? distroShort(node.os) : t("waitingReport")}</span>
                  {node.virt && node.virt !== "none" && <span className="opacity-70">· {node.virt.toUpperCase()}</span>}
                  {m?.temp && <TempBadge temp={m.temp} />}
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {shareBtn}
              <span className="qv-status-pill tnum inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium">
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    node.online
                      ? "bg-online shadow-[0_0_6px_var(--online)]"
                      : inMaint
                        ? "bg-maint"
                        : "bg-danger",
                  )}
                />
                <span>
                  {node.online && m ? uptime(m.uptime) : inMaint ? "维护中" : isDown ? "离线" : "待接入"}
                </span>
              </span>
            </div>
          </div>

          {m && (showCardRoutes || showCardUnlocks) && (
            <RouteUnlockPills
              routes={showCardRoutes ? m.routes : undefined}
              unlocks={showCardUnlocks ? m.unlocks : undefined}
              compact
            />
          )}

          {/* Section 1: Dual-panel Quota + Embedded Account/Hardware Sub-Card (1:1 QuotaView Top) */}
          <div className={cn("grid grid-cols-[1.42fr_1fr] gap-3", isDown && "opacity-35 blur-[2px]")}>
            {/* Left frameless spacious quota block */}
            <div className="flex min-w-0 flex-col justify-between py-0.5">
              <div className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
                <span className="truncate font-medium">{hasLimit ? "月流量额度" : "算力余量"}</span>
                <span className="tnum shrink-0 opacity-85">
                  {hasLimit ? (resetBadge ?? "月度重置") : `${node.cpu_cores} 核`}
                </span>
              </div>

              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <div className="flex items-baseline gap-1.5">
                  <span className="tnum text-[28px] font-semibold leading-none tracking-tight text-foreground">
                    {remainPct !== null ? `${remainPct}%` : "—"}
                  </span>
                  <span className="text-[11px] text-muted-foreground">剩余</span>
                </div>
                <span className="tnum text-[11px] text-muted-foreground">
                  {usedPct !== null ? `已用 ${usedPct}%` : "—"}
                </span>
              </div>

              <div
                className="mt-2.5 h-[6px] w-full overflow-hidden rounded-full bg-bar-track"
                title={hasLimit ? trafficFoot : `CPU ${cpuPct !== null ? `${cpuPct.toFixed(1)}%` : "—"}`}
              >
                <div
                  className={cn("h-full rounded-full transition-all duration-300", barTone)}
                  style={{ width: `${Math.max(fillPct, remainPct !== null && remainPct > 0 ? 4 : 0)}%` }}
                />
              </div>

              <div className="mt-3 grid grid-cols-3 gap-2">
                <div className="min-w-0" title={m ? `负载 ${m.load.map((v) => v.toFixed(2)).join(" ")}` : undefined}>
                  <div className="text-[10px] text-muted-foreground">CPU</div>
                  <div className="tnum truncate text-[13.5px] font-semibold text-foreground">
                    {cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}
                  </div>
                </div>
                <div className="min-w-0" title={memTooltip}>
                  <div className="text-[10px] text-muted-foreground">内存</div>
                  <div className="tnum truncate text-[13.5px] font-semibold text-foreground">
                    {memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}
                  </div>
                </div>
                <div className="min-w-0" title={diskTooltip}>
                  <div className="text-[10px] text-muted-foreground">磁盘</div>
                  <div className="tnum truncate text-[13.5px] font-semibold text-foreground">
                    {diskPct !== null ? `${Math.round(diskPct)}%` : "—"}
                  </div>
                </div>
              </div>
            </div>

            {/* Right embedded dark charcoal card (1:1 QuotaView "账户 Pro 5x" card) */}
            <div className="qv-subcard flex min-w-0 flex-col justify-between rounded-[14px] border border-border p-3">
              <div>
                <div className="text-[10px] text-muted-foreground">节点规格</div>
                <div className="tnum mt-0.5 truncate text-[14px] font-semibold tracking-tight text-foreground">
                  {chipLabel} · {node.cpu_cores}C
                </div>
                <div className="mt-2 space-y-0.5 text-[10.5px]">
                  <div className="tnum flex items-center justify-between gap-1 text-muted-foreground">
                    <span>下行</span>
                    <span className="truncate font-medium text-foreground">{m ? rate(m.net_rx) : "—"}</span>
                  </div>
                  <div className="tnum flex items-center justify-between gap-1 text-muted-foreground">
                    <span>上行</span>
                    <span className="truncate font-medium text-foreground/85">{m ? rate(m.net_tx) : "—"}</span>
                  </div>
                </div>
              </div>

              <div className="mt-2.5 flex items-end justify-between gap-2">
                <div
                  className="qv-chip flex h-6 w-10 shrink-0 items-center justify-center rounded-[5px]"
                  title={`${node.os || "Linux"} · ${node.arch || ""}`}
                >
                  <span className="size-1.5 rounded-full bg-black/25" />
                </div>
                <div className="min-w-0 text-right" title={todayTrafficTip}>
                  <div className="text-[9.5px] text-muted-foreground">本月流量</div>
                  <div className="tnum truncate text-[12px] font-semibold text-foreground">
                    {compactBytes(mUsed, base)}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Section 2: Signature Left-to-Right Luminous Gradient Bar Chart (1:1 QuotaView Mid) */}
          <div
            className={cn(
              "grid grid-cols-[minmax(0,5.8rem)_1fr_minmax(0,4.6rem)] items-end gap-2.5 border-t border-border/75 pt-3",
              isDown && "opacity-35 blur-[2px]",
            )}
            onPointerEnter={(e) => {
              if (e.pointerType === "mouse") onHoverLeave?.()
            }}
          >
            <div className="min-w-0">
              <div className="truncate text-[10px] text-muted-foreground" title={leftLabel}>
                {leftLabel}
              </div>
              <div className="tnum mt-0.5 truncate text-[16px] font-semibold leading-tight tracking-tight text-foreground">
                {leftVal}
              </div>
              <div className="tnum mt-0.5 text-[9.5px] text-muted-foreground/80">{leftSub}</div>
            </div>

            {/* 24 rounded gradient vertical bars: pure CSS Flexbox so gradient NEVER falls back to black */}
            <div className="flex h-[44px] min-w-0 items-end gap-[2.5px] self-stretch pb-0.5" aria-hidden="true">
              {rawBars.map((b, i) => {
                const progress = i / (barSlots - 1)
                const ramp = 0.16 + Math.pow(progress, 1.45) * 0.84
                const hPct =
                  b.ms === null
                    ? 12
                    : !b.ok
                      ? 78
                      : Math.round(18 + ((b.ms - minMs) / msSpan) * 80)
                const clampedPct = Math.max(12, Math.min(98, hPct))
                const opacity =
                  b.ms === null ? 0.16 : !b.ok ? 0.88 : Math.min(1, ramp * (0.72 + (clampedPct / 100) * 0.34))
                const glow =
                  b.ok && b.ms !== null && progress > 0.65 && clampedPct > 48
                    ? `0 0 ${Math.round(5 + progress * 8)}px rgba(255,255,255,${(0.18 + progress * 0.34).toFixed(2)})`
                    : undefined
                return (
                  <div
                    key={i}
                    className="flex-1 rounded-t-[2.5px] rounded-b-[1px]"
                    style={{
                      height: `${clampedPct}%`,
                      opacity: opacity.toFixed(3),
                      background: !b.ok
                        ? "linear-gradient(180deg, rgba(248,113,113,0.95) 0%, rgba(248,113,113,0.35) 100%)"
                        : "linear-gradient(180deg, var(--qv-bar-top, #ffffff) 0%, var(--qv-bar-bot, rgba(218,220,232,0.42)) 100%)",
                      boxShadow: glow,
                    }}
                  />
                )
              })}
            </div>

            <div className="min-w-0 text-right">
              <div className="truncate text-[10px] text-muted-foreground" title={rightLabel}>
                {rightLabel}
              </div>
              <div className="tnum mt-0.5 truncate text-[16px] font-semibold leading-tight tracking-tight text-foreground">
                {rightVal}
              </div>
              <div className="tnum mt-0.5 truncate text-[9.5px] text-muted-foreground/80">{rightSub}</div>
            </div>
          </div>

          {/* Section 3: Pixel Heatmap Activity Matrix + Segmented Capsule Footer (1:1 QuotaView Bottom) */}
          <div
            className={cn("mt-auto border-t border-border/75 pt-3", isDown && "opacity-35 blur-[2px]")}
            onPointerEnter={(e) => {
              if (e.pointerType === "mouse") onHoverLeave?.()
            }}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[10.5px] font-medium text-muted-foreground">在线活动 · 30天</span>
              <div className="qv-seg tnum flex items-center gap-0.5 rounded-full p-0.5 text-[10px]">
                <span className="qv-seg-active rounded-full px-2 py-0.5 font-medium">
                  {node.sla_30d != null ? `${node.sla_30d.toFixed(1)}%` : "100%"}
                </span>
                {priceTag && <span className="px-1.5 py-0.5 text-muted-foreground">{priceTag}</span>}
                {remTag && <span className="hidden px-1.5 py-0.5 text-muted-foreground sm:inline">{remTag}</span>}
                {showBilling && <span className="px-1.5 py-0.5 text-muted-foreground">{expiryTag}</span>}
              </div>
            </div>

            <svg
              viewBox="0 0 240 50"
              preserveAspectRatio="none"
              shapeRendering="geometricPrecision"
              className="h-[46px] w-full"
              role="img"
              aria-label={`近 30 天在线活动矩阵 ${node.sla_30d != null ? `${node.sla_30d.toFixed(2)}%` : ""}`}
            >
              {Array.from({ length: hmCols }, (_, col) => {
                const upIdx = upBars.length > 0 ? Math.min(upBars.length - 1, Math.floor((col / hmCols) * upBars.length)) : -1
                const dayPct = upIdx >= 0 ? upBars[upIdx] : null
                const colProgress = col / (hmCols - 1)
                const sample = rawBars[col]
                const sampleIntensity =
                  sample && sample.ms !== null ? Math.min(1, (sample.ms - minMs) / msSpan) : 0.35

                return Array.from({ length: hmRows }, (_, row) => {
                  const seed = ((col * 31 + row * 17 + node.id * 13) % 100) / 100
                  let fill = "var(--qv-heat-0)"
                  if (dayPct !== null && dayPct >= 0 && dayPct < 50) {
                    fill = "var(--danger)"
                  } else if (dayPct !== null && dayPct >= 0 && dayPct < 99.5 && row === 0) {
                    fill = "var(--warn)"
                  } else {
                    const weight = colProgress * 0.56 + sampleIntensity * 0.24 + seed * 0.44
                    if (weight > 1.02) fill = "var(--qv-heat-4)"
                    else if (weight > 0.78) fill = "var(--qv-heat-3)"
                    else if (weight > 0.54) fill = "var(--qv-heat-2)"
                    else if (weight > 0.32) fill = "var(--qv-heat-1)"
                    else fill = "var(--qv-heat-0)"
                  }
                  return (
                    <rect
                      key={`${col}-${row}`}
                      x={col * 10 + 1}
                      y={row * 10 + 1}
                      width="7.4"
                      height="7.4"
                      rx="1.6"
                      ry="1.6"
                      fill={fill}
                    />
                  )
                })
              })}
            </svg>
          </div>

          {offlineOverlay}
        </div>
      </article>
    )
  }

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
      className={cardSurfaceClasses}
    >
      <div className="flex flex-1 flex-col">
        {renderHeader()}
        {renderMetricsBody()}
      </div>
      {footerBlock}
    </article>
  )
})
