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
} from "@/components/Icons"
import { cn } from "@/lib/cn"
import { bytes, convertCurrency, fleetBilling, fleetParts, pair, rate, shortMoney, useLiveRates } from "@/lib/format"
import { useI18n } from "@/lib/i18n"

function SparkArea({
  history,
}: {
  history: { rx: number; tx: number }[]
}) {
  const gradId = `spark-rx-${useId()}`
  const pts = history.length >= 2 ? history : [{ rx: 0, tx: 0 }, ...history]
  const top = Math.max(...pts.flatMap((p) => [p.rx, p.tx]), 1024)
  const w = 120
  const h = 32
  const span = Math.max(pts.length - 1, 1)

  const lineOf = (pick: (p: { rx: number; tx: number }) => number) =>
    pts
      .map((p, i) => {
        const x = (i / span) * w
        const y = h - 2 - (pick(p) / top) * (h - 5)
        return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join("")

  const rxLine = lineOf((p) => p.rx)
  const txLine = lineOf((p) => p.tx)
  const rxArea = `${rxLine}L${w},${h}L0,${h}Z`

  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="h-8 w-full overflow-hidden" aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2={h} gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="var(--online)" stop-opacity="0.32" />
          <stop offset="100%" stop-color="var(--online)" stop-opacity="0" />
        </linearGradient>
      </defs>
      <path d={rxArea} fill={`url(#${gradId})`} />
      <path d={txLine} fill="none" stroke="var(--brand)" stroke-width={1.3} stroke-opacity={0.75} vector-effect="non-scaling-stroke" />
      <path d={rxLine} fill="none" stroke="var(--online)" stroke-width={1.6} vector-effect="non-scaling-stroke" />
    </svg>
  )
}

export function Summary({
  nodes,
  group,
  layout = "bento",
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
  const ratesMeta = useLiveRates()
  const online = nodes.filter((n) => n.online)
  const onlinePct = nodes.length > 0 ? (online.length / nodes.length) * 100 : 0

  const sum = (pick: (n: Node) => number) => nodes.reduce((acc, n) => acc + pick(n), 0)
  const history = speedHistory.get(group) ?? []
  const nowSpeed = history.at(-1) ?? {
    rx: online.reduce((a, n) => a + (n.metrics?.net_rx ?? 0), 0),
    tx: online.reduce((a, n) => a + (n.metrics?.net_tx ?? 0), 0),
  }

  const slaNodes = nodes.filter((n) => typeof n.sla_30d === "number")
  const avgSla =
    slaNodes.length > 0 ? slaNodes.reduce((a, n) => a + (n.sla_30d ?? 0), 0) / slaNodes.length : null

  const totalCores = sum((n) => n.cpu_cores)
  const totalMem = sum((n) => n.mem_total)
  const usedMem = online.reduce((a, n) => a + (n.metrics?.mem_used ?? 0), 0)
  const totalDisk = sum((n) => n.disk_total)
  const usedDisk = online.reduce((a, n) => a + (n.metrics?.disk_used ?? 0), 0)

  const busiest = online.reduce<Node | null>(
    (top, n) => (n.metrics && (!top || n.metrics.cpu > top.metrics!.cpu) ? n : top),
    null,
  )

  const billing = showBilling ? fleetBilling(nodes, targetCurrency) : null
  const showBillingCard = !!(billing && billing.paidCount > 0)

  // Ring geometry (r=15, circumference ≈ 94.25)
  const circ = 2 * Math.PI * 15
  const dashOffset = circ * (1 - onlinePct / 100)

  const studioSkin = getStudioSkin(layout)
  const isEditorial = layout === "editorial" || studioSkin?.arch === "linear-cell"
  const isTerminal = layout === "terminal" || studioSkin?.arch === "terminal-hud"
  const isNezha = layout === "nezha" || studioSkin?.arch === "noc-rail"
  const isQuitaview = layout === "quitaview" || studioSkin?.arch === "blade-wide"
  const isRound =
    layout === "komari" ||
    layout === "glass" ||
    studioSkin?.arch === "capsule-rings" ||
    studioSkin?.arch === "capsule-bars" ||
    studioSkin?.arch === "vision-glass"

  const cardClass = (accentRail?: string) =>
    cn(
      "flex flex-col justify-between p-3.5",
      isEditorial
        ? "editorial-grid-cell bg-card"
        : cn(
            "surface",
            isQuitaview && "rounded-[16px]",
            isRound && "rounded-2xl",
            isTerminal && "rounded-md font-mono",
            isNezha && cn("border-l-[3px]", accentRail || "border-l-brand"),
          ),
    )

  return (
    <section
      aria-label="全局状态汇总"
      className={cn(
        isEditorial
          ? cn(
              "grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-border bg-border",
              showBillingCard ? "lg:grid-cols-5" : "lg:grid-cols-4",
            )
          : cn("grid grid-cols-2 gap-3", showBillingCard ? "lg:grid-cols-5" : "lg:grid-cols-4"),
      )}
    >
      {/* 1. Online Rate & SLA */}
      <div className={cardClass("border-l-online")}>
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className={cn("inline-flex items-center gap-1.5 font-medium", isEditorial && "text-[10.5px] uppercase tracking-wider")}>
            {!isEditorial && <IconServer className="size-3.5 text-brand" />}
            {isTerminal ? "[HEALTH]" : t("healthTitle")}
          </span>
          {avgSla !== null && (
            <span className="tnum rounded-full bg-online/10 px-1.5 py-0.5 text-[10px] font-medium text-online">
              SLA {avgSla.toFixed(2)}%
            </span>
          )}
        </div>
        <div className="mt-2 flex items-center justify-between gap-2">
          <div>
            <div className="tnum text-xl font-semibold tracking-tight text-foreground">
              {online.length} <span className="text-sm font-normal text-muted-foreground">/ {nodes.length}</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
              {(lang === "zh-CN"
                ? fleetParts(nodes)
                : [online.length === nodes.length ? t("online") : `${nodes.length - online.length} ${t("offline")}`]
              ).map((p, i) => (
                <span key={p}>
                  {i > 0 && " · "}
                  {p}
                </span>
              ))}
            </div>
          </div>
          <div className="relative grid size-10 shrink-0 place-items-center">
            <svg viewBox="0 0 36 36" className="size-10 -rotate-90">
              <circle cx="18" cy="18" r="15" fill="none" stroke="var(--bar-track)" stroke-width="3.2" />
              <circle
                cx="18"
                cy="18"
                r="15"
                fill="none"
                stroke={onlinePct >= 95 ? "var(--online)" : onlinePct >= 70 ? "var(--warn)" : "var(--danger)"}
                stroke-opacity={onlinePct > 0 ? 1 : 0}
                stroke-width="3.2"
                stroke-linecap="round"
                stroke-dasharray={circ}
                stroke-dashoffset={dashOffset}
                className="transition-[stroke-dashoffset,stroke-opacity] duration-500"
              />
            </svg>
            <span className="tnum absolute text-[10px] font-semibold text-foreground">
              {Math.round(onlinePct)}%
            </span>
          </div>
        </div>
      </div>

      {/* 2. Real-time Fleet Bandwidth + Area Sparkline */}
      <div className={cardClass("border-l-brand")}>
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className={cn("inline-flex items-center gap-1.5 font-medium", isEditorial && "text-[10.5px] uppercase tracking-wider")}>
            {!isEditorial && <IconGauge className="size-3.5 text-online" />}
            {isTerminal ? "[NET·IO]" : t("bandwidthTitle")}
          </span>
        </div>
        <div className="tnum mt-1.5 grid grid-cols-1 gap-0.5 text-xs font-semibold sm:grid-cols-2">
          <span className="inline-flex items-center gap-1 text-foreground">
            <IconArrowDown className="size-3 text-online" />
            {rate(nowSpeed.rx)}
          </span>
          <span className="inline-flex items-center gap-1 text-foreground/85">
            <IconArrowUp className="size-3 text-brand" />
            {rate(nowSpeed.tx)}
          </span>
        </div>
        <div className="mt-1.5">
          <SparkArea history={history} />
        </div>
      </div>

      {/* 3. Monthly & Cumulative Traffic */}
      <div className={cardClass("border-l-brand")}>
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className={cn("inline-flex items-center gap-1.5 font-medium", isEditorial && "text-[10.5px] uppercase tracking-wider")}>
            {!isEditorial && <IconActivity className="size-3.5 text-brand" />}
            {isTerminal ? "[TRAFFIC]" : t("trafficTitle")}
          </span>
          <span className="tnum text-[10px] text-muted-foreground">
            {t("todayPrefix")} {bytes(sum((n) => n.day_rx + n.day_tx))}
          </span>
        </div>
        <div className="tnum mt-1.5 text-lg font-semibold tracking-tight text-foreground">
          {bytes(sum((n) => n.month_rx + n.month_tx))}
        </div>
        <div className="tnum mt-1.5 flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
          <span>↓ {bytes(sum((n) => n.month_rx))} · ↑ {bytes(sum((n) => n.month_tx))}</span>
          <span>{t("totalPrefix")} {bytes(sum((n) => n.total_rx + n.total_tx))}</span>
        </div>
      </div>

      {/* 4. Compute & Storage Pool */}
      <div className={cardClass("border-l-brand")}>
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className={cn("inline-flex items-center gap-1.5 font-medium", isEditorial && "text-[10.5px] uppercase tracking-wider")}>
            {!isEditorial && <IconCpu className="size-3.5 text-brand" />}
            {isTerminal ? "[COMPUTE]" : t("computeTitle")}
          </span>
          <span className="tnum font-medium text-foreground">{totalCores} {t("coresUnit")}</span>
        </div>
        <div className="tnum mt-1.5 space-y-1 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t("mem")}</span>
            <span className="font-medium text-foreground">{pair(usedMem, totalMem)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t("storage")}</span>
            <span className="font-medium text-foreground">{pair(usedDisk, totalDisk)}</span>
          </div>
        </div>
        <div className="mt-1.5 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
          {busiest ? (
            <>
              <span className="shrink-0">{t("peakLoad")}</span>
              <span className="truncate font-medium text-foreground/85" title={busiest.name}>
                {busiest.name}
              </span>
              <span className="tnum shrink-0 font-medium text-foreground">
                ({busiest.metrics!.cpu.toFixed(1)}%)
              </span>
            </>
          ) : (
            <span className="truncate">{t("noOnlineLoad")}</span>
          )}
        </div>
      </div>

      {/* 5. Optional Fleet Cost & Remaining Asset Valuation */}
      {showBillingCard && billing && (() => {
        const usdRate = convertCurrency(1, "USD", targetCurrency)
        const rateDate =
          ratesMeta.updatedAt > 0
            ? new Date(ratesMeta.updatedAt).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })
            : ""
        const fxTooltip =
          targetCurrency === "USD"
            ? `1 CNY = $${convertCurrency(1, "CNY", "USD").toFixed(4)} · ${ratesMeta.source === "live" && rateDate ? `${rateDate} 实时汇率` : "参考汇率"}`
            : `1 USD = ${targetCurrency === "CNY" ? "¥" : `${targetCurrency} `}${usdRate.toFixed(4)} · ${ratesMeta.source === "live" && rateDate ? `${rateDate} 更新` : "内置参考汇率"}`

        return (
          <div className={cn(cardClass("border-l-online"), "col-span-2 lg:col-span-1")}>
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className={cn("inline-flex items-center gap-1.5 font-medium", isEditorial && "text-[10.5px] uppercase tracking-wider")}>
                {!isEditorial && <IconWallet className="size-3.5 text-online" />}
                {isTerminal ? "[ASSETS]" : t("billingTitle")}
              </span>
              <span
                title={fxTooltip}
                className="inline-flex cursor-help items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
              >
                {ratesMeta.source === "live" && <span className="size-1.5 rounded-full bg-online" />}
                {targetCurrency}
              </span>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <div className="tnum text-lg font-semibold tracking-tight text-online">
                {t("remPrefix")} {shortMoney(billing.remaining, targetCurrency)}
              </div>
              {billing.expiringSoon > 0 && (
                <span className="tnum shrink-0 rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">
                  {billing.expiringSoon} {t("expiringCountSuffix")}
                </span>
              )}
            </div>
            <div className="tnum mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-muted-foreground">
              <span>年费 {shortMoney(billing.annual, targetCurrency)}</span>
              <span className="opacity-45">·</span>
              <span>{t("monthlyPrefix")} {shortMoney(billing.monthly, targetCurrency)}</span>
              <span className="opacity-45">·</span>
              <span>日均 {shortMoney(billing.daily, targetCurrency)}</span>
            </div>
          </div>
        )
      })()}
    </section>
  )
}
