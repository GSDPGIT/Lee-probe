import { cn } from "@/lib/cn"

function toneClass(pct: number): string {
  if (pct >= 90) return "bg-danger"
  if (pct >= 75) return "bg-warn"
  return "bg-gradient-to-r from-brand to-[oklch(0.64_0.16_185)]"
}

export type MeterTone = "cpu" | "mem" | "disk" | "traffic"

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
  tone,
}: {
  label: string
  badge?: string | null
  pct: number | null
  secondaryPct?: number | null
  foot: string
  empty?: string
  tooltip?: string
  tone?: MeterTone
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

      <div
        data-tone={tone}
        className="meter-track relative h-1.5 w-full overflow-hidden rounded-full bg-bar-track"
      >
        {sec > 0 && (
          <div
            data-tone={tone}
            className="meter-sec absolute inset-0 origin-left rounded-full bg-brand/28 dark:bg-brand/35 transition-transform duration-300 ease-out will-change-transform"
            style={{ transform: `scaleX(${combined / 100})` }}
          />
        )}
        <div
          data-tone={tone}
          className={cn(
            "meter-fill relative h-full w-full origin-left rounded-full transition-transform duration-300 ease-out will-change-transform",
            toneClass(clamped),
          )}
          style={{ transform: `scaleX(${clamped / 100})` }}
        />
      </div>

      <div className="tnum truncate text-[11px] text-muted-foreground">{foot}</div>
    </div>
  )
}

export function slaBarTone(v: number): string {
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
  spread = false,
}: {
  bars?: number[] | null
  sla?: number | null
  online: boolean
  spread?: boolean
}) {
  const list =
    bars && bars.length === 30
      ? bars
      : Array.from({ length: 30 }, (_, i) => (i === 29 ? (online ? 100 : 0) : 255))

  return (
    <div
      className={cn(spread ? "flex w-full items-center justify-between gap-2" : "inline-flex items-center gap-1.5")}
      title={sla != null ? `近 30 天在线率 ${sla.toFixed(2)}%` : "近 30 天可用性状态"}
    >
      <div className="flex items-center gap-[1.5px]">
        {list.map((v, idx) => (
          <span key={idx} className={cn("h-3 w-[2.5px] rounded-[1px]", slaBarTone(v))} />
        ))}
      </div>
      <span
        className={cn(
          "tnum shrink-0 text-[11px] font-medium",
          sla == null ? "text-muted-foreground" : sla >= 99 ? "text-online" : sla >= 95 ? "text-warn" : "text-danger",
        )}
      >
        {sla != null ? `${sla.toFixed(2)}%` : "—"}
      </span>
    </div>
  )
}
