import { cn } from "@/lib/cn"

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
