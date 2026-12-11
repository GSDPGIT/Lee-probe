import type { ComponentChildren } from "preact"
import { useId } from "preact/hooks"
import { speedHistory, type Node } from "@/lib/api"
import { getStudioSkin, type LayoutId, type TargetCurrency } from "@/lib/config"
import {
  IconActivity,
  IconArrowDown,
  IconArrowUp,
  IconCpu,
  IconGauge,
  IconServer,
  IconWallet,
} from "@/components/Glyphs"
import { cn } from "@/lib/cn"
import { bytes, convertCurrency, fleetBilling, fleetParts, pair, rate, shortMoney, useLiveRates } from "@/lib/format"
import { useI18n } from "@/lib/i18n"

const RING_RADIUS = 15
const RING_CIRC = 2 * Math.PI * RING_RADIUS

function BandwidthSpark({ samples }: { samples: { rx: number; tx: number }[] }) {
  const fillId = `rp-bw-fill-${useId()}`
  const series = samples.length >= 2 ? samples : [{ rx: 0, tx: 0 }, ...samples]
  const peak = Math.max(1024, ...series.map((s) => Math.max(s.rx, s.tx)))
  const width = 120
  const height = 32
  const denom = Math.max(1, series.length - 1)

  const trace = (select: (pt: { rx: number; tx: number }) => number) =>
    series
      .map((pt, idx) => {
        const px = ((idx / denom) * width).toFixed(1)
        const py = (height - 2 - (select(pt) / peak) * (height - 5)).toFixed(1)
        return `${idx === 0 ? "M" : "L"}${px},${py}`
      })
      .join("")

  const rxPath = trace((s) => s.rx)
  const txPath = trace((s) => s.tx)

  return (
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="h-8 w-full overflow-hidden" aria-hidden="true">
      <defs>
        <linearGradient id={fillId} x1="0" y1="0" x2="0" y2={height} gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="var(--online)" stop-opacity="0.32" />
          <stop offset="100%" stop-color="var(--online)" stop-opacity="0" />
        </linearGradient>
      </defs>
      <path d={`${rxPath}L${width},${height}L0,${height}Z`} fill={`url(#${fillId})`} />
      <path d={txPath} fill="none" stroke="var(--brand)" stroke-width={1.3} stroke-opacity={0.75} vector-effect="non-scaling-stroke" />
      <path d={rxPath} fill="none" stroke="var(--online)" stroke-width={1.6} vector-effect="non-scaling-stroke" />
    </svg>
  )
}

function HealthGauge({ pct }: { pct: number }) {
  const strokeTone = pct >= 95 ? "var(--online)" : pct >= 70 ? "var(--warn)" : "var(--danger)"
  return (
    <div className="relative grid size-10 shrink-0 place-items-center">
      <svg viewBox="0 0 36 36" className="size-10 -rotate-90">
        <circle cx="18" cy="18" r={RING_RADIUS} fill="none" stroke="var(--bar-track)" stroke-width="3.2" />
        <circle
          cx="18"
          cy="18"
          r={RING_RADIUS}
          fill="none"
          stroke={strokeTone}
          stroke-opacity={pct > 0 ? 1 : 0}
          stroke-width="3.2"
          stroke-linecap="round"
          stroke-dasharray={RING_CIRC}
          stroke-dashoffset={RING_CIRC * (1 - pct / 100)}
          className="transition-[stroke-dashoffset,stroke-opacity] duration-500"
        />
      </svg>
      <span className="tnum absolute text-[10px] font-semibold text-foreground">{Math.round(pct)}%</span>
    </div>
  )
}

function OverviewTile({
  shellClass,
  icon,
  title,
  badge,
  editorial,
  children,
}: {
  shellClass: string
  icon: ComponentChildren
  title: string
  badge?: ComponentChildren
  editorial: boolean
  children: ComponentChildren
}) {
  return (
    <div className={shellClass}>
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className={cn("inline-flex items-center gap-1.5 font-medium", editorial && "text-[10.5px] uppercase tracking-wider")}>
          {!editorial && icon}
          {title}
        </span>
        {badge}
      </div>
      {children}
    </div>
  )
}

export function FleetOverview({
  nodes,
  group,
  layout = "s317",
  showBilling,
  targetCurrency,
}: {
  nodes: Node[]
  group: string | null
  layout?: LayoutId
  showBilling: boolean
  targetCurrency: TargetCurrency
}) {
  const { t, lang } = useI18n()
  const fxState = useLiveRates()
  const skin = getStudioSkin(layout)

  const liveNodes: Node[] = []
  let coresTotal = 0
  let memTotal = 0
  let memUsed = 0
  let diskTotal = 0
  let diskUsed = 0
  let dayBytes = 0
  let monthRx = 0
  let monthTx = 0
  let allTimeBytes = 0
  let slaSum = 0
  let slaCount = 0
  let peakNode: Node | null = null

  for (const n of nodes) {
    coresTotal += n.cpu_cores
    memTotal += n.mem_total
    diskTotal += n.disk_total
    dayBytes += n.day_rx + n.day_tx
    monthRx += n.month_rx
    monthTx += n.month_tx
    allTimeBytes += n.total_rx + n.total_tx
    if (typeof n.sla_30d === "number") {
      slaSum += n.sla_30d
      slaCount++
    }
    if (n.online) {
      liveNodes.push(n)
      if (n.metrics) {
        memUsed += n.metrics.mem_used
        diskUsed += n.metrics.disk_used
        if (!peakNode || n.metrics.cpu > (peakNode.metrics?.cpu ?? -1)) peakNode = n
      }
    }
  }

  const onlineRatio = nodes.length > 0 ? (liveNodes.length / nodes.length) * 100 : 0
  const meanSla = slaCount > 0 ? slaSum / slaCount : null
  const samples = speedHistory.get(group) ?? []
  const currentIo = samples.at(-1) ?? {
    rx: liveNodes.reduce((acc, n) => acc + (n.metrics?.net_rx ?? 0), 0),
    tx: liveNodes.reduce((acc, n) => acc + (n.metrics?.net_tx ?? 0), 0),
  }

  const costSummary = showBilling ? fleetBilling(nodes, targetCurrency) : null
  const hasCostTile = Boolean(costSummary && costSummary.paidCount > 0)

  const isEditorial = layout === "editorial"
  const isTerminal = layout === "terminal" || skin?.arch === "terminal-hud"
  const isBlade = layout === "quitaview" || skin?.arch === "blade-wide"
  const isCapsule =
    layout === "komari" || layout === "glass" || skin?.arch === "capsule-rings" || skin?.arch === "capsule-bars"

  const tileShell = (extra?: string) =>
    cn(
      "flex flex-col justify-between p-3.5",
      isEditorial
        ? "editorial-grid-cell bg-card"
        : cn("surface", isBlade && "rounded-[16px]", isCapsule && "rounded-2xl", isTerminal && "rounded-md font-mono"),
      extra,
    )

  const statusChips =
    lang === "zh-CN"
      ? fleetParts(nodes)
      : [liveNodes.length === nodes.length ? t("online") : `${nodes.length - liveNodes.length} ${t("offline")}`]

  const isEn = lang.startsWith("en")
  const isJa = lang.startsWith("ja")

  return (
    <section
      aria-label={isEn ? "Fleet Overview" : isJa ? "フリート概要" : "全局状态汇总"}
      className={cn(
        isEditorial
          ? cn("grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-border bg-border", hasCostTile ? "lg:grid-cols-5" : "lg:grid-cols-4")
          : cn("grid grid-cols-2 gap-3", hasCostTile ? "lg:grid-cols-5" : "lg:grid-cols-4"),
      )}
    >
      <OverviewTile
        shellClass={tileShell()}
        editorial={isEditorial}
        icon={<IconServer className="size-3.5 text-brand" />}
        title={isTerminal ? "[HEALTH]" : t("healthTitle")}
        badge={
          meanSla !== null && (
            <span className="tnum rounded-full bg-online/10 px-1.5 py-0.5 text-[10px] font-medium text-online">
              SLA {meanSla.toFixed(2)}%
            </span>
          )
        }
      >
        <div className="mt-2 flex items-center justify-between gap-2">
          <div>
            <div className="tnum text-xl font-semibold tracking-tight text-foreground">
              {liveNodes.length} <span className="text-sm font-normal text-muted-foreground">/ {nodes.length}</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
              {statusChips.map((chip, idx) => (
                <span key={chip}>
                  {idx > 0 && " · "}
                  {chip}
                </span>
              ))}
            </div>
          </div>
          <HealthGauge pct={onlineRatio} />
        </div>
      </OverviewTile>

      <OverviewTile
        shellClass={tileShell()}
        editorial={isEditorial}
        icon={<IconGauge className="size-3.5 text-online" />}
        title={isTerminal ? "[NET·IO]" : t("bandwidthTitle")}
      >
        <div className="tnum mt-1.5 grid grid-cols-1 gap-0.5 text-xs font-semibold sm:grid-cols-2">
          <span className="inline-flex items-center gap-1 text-foreground">
            <IconArrowDown className="size-3 text-online" />
            {rate(currentIo.rx)}
          </span>
          <span className="inline-flex items-center gap-1 text-foreground/85">
            <IconArrowUp className="size-3 text-brand" />
            {rate(currentIo.tx)}
          </span>
        </div>
        <div className="mt-1.5">
          <BandwidthSpark samples={samples} />
        </div>
      </OverviewTile>

      <OverviewTile
        shellClass={tileShell()}
        editorial={isEditorial}
        icon={<IconActivity className="size-3.5 text-brand" />}
        title={isTerminal ? "[TRAFFIC]" : t("trafficTitle")}
        badge={
          <span className="tnum text-[10px] text-muted-foreground">
            {t("todayPrefix")} {bytes(dayBytes)}
          </span>
        }
      >
        <div className="tnum mt-1.5 text-lg font-semibold tracking-tight text-foreground">{bytes(monthRx + monthTx)}</div>
        <div className="tnum mt-1.5 flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
          <span>
            ↓ {bytes(monthRx)} · ↑ {bytes(monthTx)}
          </span>
          <span>
            {t("totalPrefix")} {bytes(allTimeBytes)}
          </span>
        </div>
      </OverviewTile>

      <OverviewTile
        shellClass={tileShell()}
        editorial={isEditorial}
        icon={<IconCpu className="size-3.5 text-brand" />}
        title={isTerminal ? "[COMPUTE]" : t("computeTitle")}
        badge={
          <span className="tnum font-medium text-foreground">
            {coresTotal} {t("coresUnit")}
          </span>
        }
      >
        <div className="tnum mt-1.5 space-y-1 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t("mem")}</span>
            <span className="font-medium text-foreground">{pair(memUsed, memTotal)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t("storage")}</span>
            <span className="font-medium text-foreground">{pair(diskUsed, diskTotal)}</span>
          </div>
        </div>
        <div className="mt-1.5 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
          {peakNode ? (
            <>
              <span className="shrink-0">{t("peakLoad")}</span>
              <span className="truncate font-medium text-foreground/85" title={peakNode.name}>
                {peakNode.name}
              </span>
              <span className="tnum shrink-0 font-medium text-foreground">({peakNode.metrics!.cpu.toFixed(1)}%)</span>
            </>
          ) : (
            <span className="truncate">{t("noOnlineLoad")}</span>
          )}
        </div>
      </OverviewTile>

      {hasCostTile && costSummary && (() => {
        const fxDate =
          fxState.updatedAt > 0
            ? new Date(fxState.updatedAt).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })
            : ""
        const fxHint =
          targetCurrency === "USD"
            ? `1 CNY = $${convertCurrency(1, "CNY", "USD").toFixed(4)} · ${fxState.source === "live" && fxDate ? `${fxDate} 实时汇率` : "参考汇率"}`
            : `1 USD = ${targetCurrency === "CNY" ? "¥" : `${targetCurrency} `}${convertCurrency(1, "USD", targetCurrency).toFixed(4)} · ${fxState.source === "live" && fxDate ? `${fxDate} 更新` : "内置参考汇率"}`

        return (
          <OverviewTile
            shellClass={tileShell("col-span-2 lg:col-span-1")}
            editorial={isEditorial}
            icon={<IconWallet className="size-3.5 text-online" />}
            title={isTerminal ? "[ASSETS]" : t("billingTitle")}
            badge={
              <span
                title={fxHint}
                className="inline-flex cursor-help items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
              >
                {fxState.source === "live" && <span className="size-1.5 rounded-full bg-online" />}
                {targetCurrency}
              </span>
            }
          >
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <div className="tnum text-lg font-semibold tracking-tight text-online">
                {t("remPrefix")} {shortMoney(costSummary.remaining, targetCurrency)}
              </div>
              {costSummary.expiringSoon > 0 && (
                <span className="tnum shrink-0 rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">
                  {costSummary.expiringSoon} {t("expiringCountSuffix")}
                </span>
              )}
            </div>
            <div className="tnum mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-muted-foreground">
              <span>
                {isEn ? "Yr" : isJa ? "年額" : "年费"} {shortMoney(costSummary.annual, targetCurrency)}
              </span>
              <span className="opacity-45">·</span>
              <span>
                {t("monthlyPrefix")} {shortMoney(costSummary.monthly, targetCurrency)}
              </span>
              <span className="opacity-45">·</span>
              <span>
                {isEn ? "Day" : isJa ? "日額" : "日均"} {shortMoney(costSummary.daily, targetCurrency)}
              </span>
            </div>
          </OverviewTile>
        )
      })()}
    </section>
  )
}
