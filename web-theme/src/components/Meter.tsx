import { cn } from "@/lib/cn"

function toneClass(pct: number): string {
  if (pct >= 90) return "bg-danger"
  if (pct >= 75) return "bg-warn"
  return "bg-gradient-to-r from-brand to-[oklch(0.64_0.16_185)]"
}

/**
 * GPU-composited (`transform: scaleX`) semantic meter bar.
 * Supports an optional `secondaryPct` segment (e.g. `mem_cached` right after `mem_used`).
 */
export function Meter({
  label,
  badge,
  pct,
  secondaryPct,
  foot,
  empty = "—",
  tooltip,
}: {
  label: string
  badge?: string | null
  pct: number | null
  secondaryPct?: number | null
  foot: string
  empty?: string
  tooltip?: string
}) {
  const clamped = pct === null ? 0 : Math.min(100, Math.max(0, pct))
  const sec = secondaryPct && pct !== null ? Math.min(100 - clamped, Math.max(0, secondaryPct)) : 0
  const combined = clamped + sec

  return (
    <div className="min-w-0 space-y-1.5" title={tooltip}>
      <div className="flex items-center justify-between gap-1.5 text-xs">
        <span className="inline-flex min-w-0 items-center gap-1 truncate text-muted-foreground">
          <span className="truncate font-medium text-foreground/85">{label}</span>
          {badge && (
            <span className="tnum shrink-0 rounded bg-warn/15 px-1 py-px text-[10px] font-medium text-warn">
              {badge}
            </span>
          )}
        </span>
        <span
          className={cn(
            "tnum shrink-0 font-medium",
            pct !== null && pct >= 90
              ? "text-danger"
              : pct !== null && pct >= 75
                ? "text-warn"
                : "text-foreground",
          )}
        >
          {pct === null ? empty : `${pct.toFixed(pct >= 100 ? 0 : 1)}%`}
        </span>
      </div>

      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-bar-track">
        {sec > 0 && (
          <div
            className="absolute inset-0 origin-left rounded-full bg-brand/28 dark:bg-brand/35 transition-transform duration-300 ease-out will-change-transform"
            style={{ transform: `scaleX(${combined / 100})` }}
          />
        )}
        <div
          className={cn(
            "relative h-full w-full origin-left rounded-full transition-transform duration-300 ease-out will-change-transform",
            toneClass(clamped),
          )}
          style={{ transform: `scaleX(${clamped / 100})` }}
        />
      </div>

      <div className="tnum truncate text-[11px] text-muted-foreground">{foot}</div>
    </div>
  )
}

/** High-density inline GPU-composited progress bar for Compact and Table views. */
export function MiniBar({
  pct,
  secondaryPct,
  label,
  tooltip,
  className,
}: {
  pct: number | null
  secondaryPct?: number | null
  label?: string
  tooltip?: string
  className?: string
}) {
  const clamped = pct === null ? 0 : Math.min(100, Math.max(0, pct))
  const sec = secondaryPct && pct !== null ? Math.min(100 - clamped, Math.max(0, secondaryPct)) : 0
  const combined = clamped + sec
  const fillTone =
    clamped >= 90
      ? "bg-danger/28 dark:bg-danger/35"
      : clamped >= 75
        ? "bg-warn/28 dark:bg-warn/35"
        : "bg-brand/20 dark:bg-brand/28"

  return (
    <div
      title={tooltip}
      className={cn(
        "relative h-5 w-full overflow-hidden rounded-md bg-bar-track ring-1 ring-inset ring-border/50",
        className,
      )}
    >
      {sec > 0 && (
        <div
          className="absolute inset-0 origin-left bg-brand/10 dark:bg-brand/14 transition-transform duration-300 ease-out will-change-transform"
          style={{ transform: `scaleX(${combined / 100})` }}
        />
      )}
      <div
        className={cn(
          "absolute inset-0 origin-left transition-transform duration-300 ease-out will-change-transform",
          fillTone,
        )}
        style={{ transform: `scaleX(${clamped / 100})` }}
      />
      <span
        className={cn(
          "tnum relative z-1 flex h-full items-center justify-between px-1.5 text-[11px] leading-none font-medium",
          clamped >= 90 ? "text-danger" : clamped >= 75 ? "text-warn" : "text-foreground/90",
        )}
      >
        <span className="truncate">{label ?? (pct === null ? "—" : `${pct.toFixed(1)}%`)}</span>
      </span>
    </div>
  )
}

function slaBarTone(v: number): string {
  if (v === 255) return "bg-muted-foreground/20"
  if (v >= 99) return "bg-online"
  if (v >= 95) return "bg-online/70"
  if (v >= 80) return "bg-warn"
  return "bg-danger"
}

/** 30-day SLA availability bar strip (`0..=100`, `255` = unrecorded prior to onboarding). */
export function UptimeBars({
  bars,
  sla,
  online,
  detailed = false,
}: {
  bars?: number[] | null
  sla?: number | null
  online: boolean
  detailed?: boolean
}) {
  const list =
    bars && bars.length === 30
      ? bars
      : Array.from({ length: 30 }, (_, i) => (i === 29 ? (online ? 100 : 0) : 255))

  if (detailed) {
    const now = Date.now()
    return (
      <div className="surface p-4">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-foreground">近 30 天逐日可用性 (SLA)</span>
            <span className="text-[11px] text-muted-foreground">悬停查看单日在线健康度</span>
          </div>
          <span
            className={cn(
              "tnum text-sm font-semibold",
              sla == null ? "text-muted-foreground" : sla >= 99 ? "text-online" : sla >= 95 ? "text-warn" : "text-danger",
            )}
          >
            {sla != null ? `${sla.toFixed(2)}%` : "统计中"}
          </span>
        </div>
        <div className="grid grid-cols-30 gap-1">
          {list.map((v, idx) => {
            const daysAgo = 29 - idx
            const dateStr = new Date(now - daysAgo * 86_400_000).toLocaleDateString("zh-CN", {
              month: "2-digit",
              day: "2-digit",
            })
            const tip = v === 255 ? `${dateStr} · 未建档` : `${dateStr} · 在线率 ${v}%`
            return (
              <div
                key={idx}
                title={tip}
                className={cn(
                  "group relative h-7 rounded-[3px] transition-transform hover:scale-y-115",
                  slaBarTone(v),
                )}
              />
            )
          })}
        </div>
        <div className="mt-1.5 flex justify-between text-[11px] text-muted-foreground">
          <span>29 天前</span>
          <span>今日</span>
        </div>
      </div>
    )
  }

  return (
    <div
      className="inline-flex items-center gap-1.5"
      title={sla != null ? `近 30 天在线率 ${sla.toFixed(2)}%` : "近 30 天可用性状态"}
    >
      <div className="flex items-center gap-[1.5px]">
        {list.map((v, idx) => (
          <span key={idx} className={cn("h-3 w-[2.5px] rounded-[1px]", slaBarTone(v))} />
        ))}
      </div>
      <span
        className={cn(
          "tnum text-[11px] font-medium",
          sla == null ? "text-muted-foreground" : sla >= 99 ? "text-online" : sla >= 95 ? "text-warn" : "text-danger",
        )}
      >
        {sla != null ? `${sla.toFixed(2)}%` : "—"}
      </span>
    </div>
  )
}
