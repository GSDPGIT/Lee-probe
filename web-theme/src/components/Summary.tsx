import { speedHistory, type Node } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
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
import { bytes, fleetBilling, fleetParts, pair, rate, shortMoney } from "@/lib/format"

function SparkArea({
  history,
}: {
  history: { rx: number; tx: number }[]
}) {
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
        <linearGradient id="spark-rx-grad" x1="0" y1="0" x2="0" y2={h} gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="var(--online)" stop-opacity="0.32" />
          <stop offset="100%" stop-color="var(--online)" stop-opacity="0" />
        </linearGradient>
      </defs>
      <path d={rxArea} fill="url(#spark-rx-grad)" />
      <path d={txLine} fill="none" stroke="var(--brand)" stroke-width={1.3} stroke-opacity={0.75} vector-effect="non-scaling-stroke" />
      <path d={rxLine} fill="none" stroke="var(--online)" stroke-width={1.6} vector-effect="non-scaling-stroke" />
    </svg>
  )
}

export function Summary({
  nodes,
  group,
  showBilling,
  targetCurrency,
}: {
  nodes: Node[]
  group: string | null
  showBilling: boolean
  targetCurrency: TargetCurrency
}) {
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

  return (
    <section
      aria-label="全局状态汇总"
      className={cn(
        "grid grid-cols-2 gap-3",
        showBillingCard ? "lg:grid-cols-5" : "lg:grid-cols-4",
      )}
    >
      {/* 1. Online Rate & SLA */}
      <div className="surface flex flex-col justify-between p-3.5">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <IconServer className="size-3.5 text-brand" />
            在线健康度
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
              {fleetParts(nodes).map((p, i) => (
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
                stroke-width="3.2"
                stroke-linecap="round"
                stroke-dasharray={circ}
                stroke-dashoffset={dashOffset}
                className="transition-[stroke-dashoffset] duration-500"
              />
            </svg>
            <span className="tnum absolute text-[10px] font-semibold text-foreground">
              {Math.round(onlinePct)}%
            </span>
          </div>
        </div>
      </div>

      {/* 2. Real-time Fleet Bandwidth + Area Sparkline */}
      <div className="surface flex flex-col justify-between p-3.5">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <IconGauge className="size-3.5 text-online" />
            全网实时带宽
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
      <div className="surface flex flex-col justify-between p-3.5">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <IconActivity className="size-3.5 text-brand" />
            当月消耗流量
          </span>
          <span className="tnum text-[10px] text-muted-foreground">
            今日 {bytes(sum((n) => n.day_rx + n.day_tx))}
          </span>
        </div>
        <div className="tnum mt-1.5 text-lg font-semibold tracking-tight text-foreground">
          {bytes(sum((n) => n.month_rx + n.month_tx))}
        </div>
        <div className="tnum mt-1.5 flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
          <span>↓ {bytes(sum((n) => n.month_rx))} · ↑ {bytes(sum((n) => n.month_tx))}</span>
          <span title="历史总计流量">累计 {bytes(sum((n) => n.total_rx + n.total_tx))}</span>
        </div>
      </div>

      {/* 4. Compute & Storage Pool */}
      <div className="surface flex flex-col justify-between p-3.5">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <IconCpu className="size-3.5 text-brand" />
            算力与存储池
          </span>
          <span className="tnum font-medium text-foreground">{totalCores} 核</span>
        </div>
        <div className="tnum mt-1.5 space-y-1 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">内存</span>
            <span className="font-medium text-foreground">{pair(usedMem, totalMem)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">存储</span>
            <span className="font-medium text-foreground">{pair(usedDisk, totalDisk)}</span>
          </div>
        </div>
        <div className="mt-1.5 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
          {busiest ? (
            <>
              <span className="shrink-0">峰值负载:</span>
              <span className="truncate font-medium text-foreground/85" title={busiest.name}>
                {busiest.name}
              </span>
              <span className="tnum shrink-0 font-medium text-foreground">
                ({busiest.metrics!.cpu.toFixed(1)}%)
              </span>
            </>
          ) : (
            <span className="truncate">暂无在线节点上报负载</span>
          )}
        </div>
      </div>

      {/* 5. Optional Fleet Cost & Remaining Asset Valuation */}
      {showBillingCard && billing && (
        <div className="surface col-span-2 flex flex-col justify-between p-3.5 lg:col-span-1">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <IconWallet className="size-3.5 text-online" />
              资产与持有成本
            </span>
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {targetCurrency}
            </span>
          </div>
          <div className="mt-1.5">
            <div className="tnum text-lg font-semibold tracking-tight text-online">
              剩 {shortMoney(billing.remaining, targetCurrency)}
            </div>
          </div>
          <div className="tnum mt-1.5 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>月均 {shortMoney(billing.monthly, targetCurrency)}/月</span>
            {billing.expiringSoon > 0 && (
              <span className="rounded bg-warn/15 px-1.5 py-0.5 font-medium text-warn">
                {billing.expiringSoon} 台将到期
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
