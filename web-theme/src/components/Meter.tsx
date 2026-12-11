import type { ComponentChildren } from "preact"
import { useState } from "preact/hooks"
import type { SlaStyle } from "@/lib/config"
import { cn } from "@/lib/cn"

export type MeterTone = "cpu" | "mem" | "disk" | "traffic"

const SLA_DAYS = 30
const WIDE_VIEW_W = 300
const CLASSIC_VIEW_W = 135

const bound = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

function meterFillClass(pct: number): string {
  if (pct >= 90) return "bg-danger"
  if (pct >= 75) return "bg-warn"
  return "bg-gradient-to-r from-brand to-[oklch(0.64_0.16_185)]"
}

function meterTextClass(pct: number | null): string {
  if (pct === null) return "text-foreground"
  if (pct >= 90) return "text-danger"
  if (pct >= 75) return "text-warn"
  return "text-foreground"
}

export interface MeterProps {
  label: string
  badge?: string | null
  pct: number | null
  secondaryPct?: number | null
  foot: string
  empty?: string
  tooltip?: string
  tone?: MeterTone
}

/** Semantic meter bar supporting an optional secondary cached/buffered segment. */
export function Meter({
  label,
  badge,
  pct,
  secondaryPct,
  foot,
  empty = "—",
  tooltip,
  tone,
}: MeterProps) {
  const primary = pct === null ? 0 : bound(pct, 0, 100)
  const secondary = pct !== null && secondaryPct ? bound(secondaryPct, 0, 100 - primary) : 0
  const readout = pct === null ? empty : `${pct.toFixed(pct >= 100 ? 0 : 1)}%`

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
        <span className={cn("tnum shrink-0 font-medium", meterTextClass(pct))}>{readout}</span>
      </div>

      <div data-tone={tone} className="meter-track relative h-1.5 w-full overflow-hidden rounded-full bg-bar-track">
        {secondary > 0 && (
          <div
            data-tone={tone}
            className="meter-sec absolute inset-0 origin-left rounded-full bg-brand/28 dark:bg-brand/35 transition-transform duration-300 ease-out will-change-transform"
            style={{ transform: `scaleX(${(primary + secondary) / 100})` }}
          />
        )}
        <div
          data-tone={tone}
          className={cn(
            "meter-fill relative h-full w-full origin-left rounded-full transition-transform duration-300 ease-out will-change-transform",
            meterFillClass(primary),
          )}
          style={{ transform: `scaleX(${primary / 100})` }}
        />
      </div>

      <div className="tnum truncate text-[11px] text-muted-foreground">{foot}</div>
    </div>
  )
}

type SlaTier = "empty" | "excellent" | "good" | "warn" | "bad"

function tierOf(val: number): SlaTier {
  if (val === 255) return "empty"
  if (val >= 99) return "excellent"
  if (val >= 95) return "good"
  if (val >= 80) return "warn"
  return "bad"
}

const BG_BY_TIER: Record<SlaTier, string> = {
  empty: "bg-muted-foreground/20",
  excellent: "bg-online",
  good: "bg-online/70",
  warn: "bg-warn",
  bad: "bg-danger",
}

const FILL_BY_TIER: Record<SlaTier, string> = {
  empty: "fill-muted-foreground/22",
  excellent: "fill-online",
  good: "fill-online/75",
  warn: "fill-warn",
  bad: "fill-danger",
}

export function slaBarTone(v: number): string {
  return BG_BY_TIER[tierOf(v)]
}

function slaSummaryClasses(sla?: number | null, online = true) {
  if (sla == null) {
    return {
      text: "text-muted-foreground",
      dot: online ? "bg-online" : "bg-danger",
      bar: "bg-muted-foreground/30",
      badge: "bg-muted text-muted-foreground ring-border",
    }
  }
  if (sla >= 99) {
    return {
      text: "text-online",
      dot: "bg-online",
      bar: "bg-gradient-to-r from-online/85 to-online",
      badge: "bg-online/10 text-online ring-online/25",
    }
  }
  if (sla >= 95) {
    return {
      text: "text-warn",
      dot: "bg-warn",
      bar: "bg-warn",
      badge: "bg-warn/12 text-warn ring-warn/30",
    }
  }
  return {
    text: "text-danger",
    dot: "bg-danger",
    bar: "bg-danger",
    badge: "bg-danger/10 text-danger ring-danger/25",
  }
}

interface DaySlot {
  val: number
  ago: number
}

function sampleDaySlots(days30: number[], requested: number): DaySlot[] {
  const n = bound(Math.round(Number.isFinite(requested) ? requested : SLA_DAYS), 7, 60)
  const out: DaySlot[] = new Array(n)
  for (let i = 0; i < n; i++) {
    const idx = n <= SLA_DAYS ? SLA_DAYS - n + i : Math.min(SLA_DAYS - 1, Math.floor((i * SLA_DAYS) / n))
    out[i] = { val: days30[idx], ago: SLA_DAYS - 1 - idx }
  }
  return out
}

function dayOffsetCaption(ago: number): string {
  if (ago <= 0) return "今天"
  if (ago === 1) return "昨天"
  return `${ago} 天前`
}

function SlaPopover({ index, count, slot }: { index: number; count: number; slot: DaySlot }) {
  const edgeClass =
    index < count * 0.28 ? "left-0" : index > count * 0.72 ? "right-0" : "left-1/2 -translate-x-1/2"
  const valTone =
    slot.val === 255
      ? "text-muted-foreground"
      : slot.val >= 99
        ? "text-online"
        : slot.val >= 80
          ? "text-warn"
          : "text-danger"

  return (
    <div
      className={cn(
        "pointer-events-none absolute bottom-full z-20 mb-1.5 whitespace-nowrap rounded-lg border border-border/80 bg-popover px-2.5 py-1 text-[10.5px] shadow-lg backdrop-blur-xs",
        edgeClass,
      )}
    >
      <div className="tnum flex items-center gap-2">
        <span className="text-muted-foreground">{dayOffsetCaption(slot.ago)}</span>
        <span className={cn("font-semibold", valTone)}>
          {slot.val === 255 ? "未接入记录" : `${slot.val}% 在线`}
        </span>
      </div>
    </div>
  )
}

function SlaHeaderRow({
  dotClass,
  textClass,
  label,
  pctText,
}: {
  dotClass: string
  textClass: string
  label: string
  pctText: string
}) {
  return (
    <div className="tnum flex items-center justify-between gap-2 text-[10.5px]">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
        <span className="truncate font-medium text-foreground/90">{label}</span>
      </div>
      <span className={cn("shrink-0 font-semibold", textClass)}>{pctText}</span>
    </div>
  )
}

function SlaStripShell({
  wrapperClass,
  summaryTip,
  hovered,
  hoveredIdx,
  slotCount,
  onClear,
  header,
  children,
}: {
  wrapperClass: string
  summaryTip: string
  hovered: DaySlot | null
  hoveredIdx: number | null
  slotCount: number
  onClear: () => void
  header?: ComponentChildren
  children: ComponentChildren
}) {
  return (
    <div className={cn("relative", wrapperClass)} title={summaryTip} onPointerLeave={onClear}>
      {hovered && hoveredIdx !== null && <SlaPopover index={hoveredIdx} count={slotCount} slot={hovered} />}
      {header}
      {children}
    </div>
  )
}

export interface UptimeBarsProps {
  bars?: number[] | null
  sla?: number | null
  online: boolean
  spread?: boolean
  styleVariant?: SlaStyle
  slots?: number
}

/** 30-day SLA strip supporting 6 visual styles and configurable slot density (7–60). */
export function UptimeBars({
  bars,
  sla,
  online,
  spread = false,
  styleVariant,
  slots = SLA_DAYS,
}: UptimeBarsProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)

  const days30 =
    bars && bars.length === SLA_DAYS
      ? bars
      : Array.from({ length: SLA_DAYS }, (_, i) => (i === SLA_DAYS - 1 ? (online ? 100 : 0) : 255))

  const items = sampleDaySlots(days30, slots)
  const count = items.length
  const mode: SlaStyle = styleVariant ?? (spread ? "probe_match" : "classic")
  const tone = slaSummaryClasses(sla, online)
  const pctText = sla != null ? `${sla.toFixed(2)}%` : "—"
  const summaryTip = sla != null ? `近 30 天在线率 ${sla.toFixed(2)}%` : "近 30 天可用性状态"
  const spanDays = Math.min(SLA_DAYS, count)
  const hovered = hoveredIdx !== null && hoveredIdx < count ? items[hoveredIdx] : null
  const clearHover = () => setHoveredIdx(null)

  if (mode === "pill_bar") {
    const pctNum = sla != null ? bound(sla, 0, 100) : online ? 100 : 0
    return (
      <div className="tnum flex w-full items-center gap-2 text-[10.5px]" title={summaryTip}>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className={cn("size-1.5 shrink-0 rounded-full", tone.dot)} />
          <span className="font-medium text-muted-foreground">30d SLA</span>
        </div>
        <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-bar-track">
          <div
            className={cn(
              "h-full w-full origin-left rounded-full transition-transform duration-300 ease-out will-change-transform",
              tone.bar,
            )}
            style={{ transform: `scaleX(${pctNum / 100})` }}
          />
        </div>
        <span className={cn("shrink-0 font-semibold", tone.text)}>{pctText}</span>
      </div>
    )
  }

  if (mode === "badge_only") {
    return (
      <div className="tnum flex w-full items-center justify-between gap-2 text-[11px]" title={summaryTip}>
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <span className={cn("size-1.5 shrink-0 rounded-full", tone.dot)} />
          <span>近 30 天在线率</span>
        </span>
        <span
          className={cn(
            "inline-flex h-5 items-center rounded-full px-2 text-[10.5px] leading-none font-semibold ring-1 ring-inset",
            tone.badge,
          )}
        >
          {pctText}
        </span>
      </div>
    )
  }

  if (mode === "classic") {
    const vbH = 12
    const step = CLASSIC_VIEW_W / count
    const gap = step * 0.32
    const rx = count >= 45 ? 0.45 : 0.9
    return (
      <SlaStripShell
        wrapperClass={spread ? "flex w-full items-center justify-between gap-2" : "inline-flex items-center gap-1.5"}
        summaryTip={summaryTip}
        hovered={hovered}
        hoveredIdx={hoveredIdx}
        slotCount={count}
        onClear={clearHover}
      >
        <svg
          viewBox={`0 0 ${CLASSIC_VIEW_W} ${vbH}`}
          preserveAspectRatio="none"
          shape-rendering="geometricPrecision"
          className={cn("block h-[12px] shrink-0", spread ? "w-[126px]" : "w-[114px]")}
          role="img"
          aria-label={summaryTip}
        >
          {items.map((item, idx) => (
            <g key={idx} onPointerEnter={() => setHoveredIdx(idx)}>
              <rect x={idx * step} y={0} width={step} height={vbH} fill="transparent" />
              <rect
                x={idx * step + gap / 2}
                y={0}
                width={step - gap}
                height={vbH}
                rx={rx}
                className={cn(
                  "transition-opacity duration-100",
                  FILL_BY_TIER[tierOf(item.val)],
                  hoveredIdx === idx ? "opacity-100" : item.val === 255 ? "opacity-75" : "opacity-90",
                )}
              />
            </g>
          ))}
        </svg>
        <span className={cn("tnum shrink-0 text-[11px] leading-none font-medium", tone.text)}>{pctText}</span>
      </SlaStripShell>
    )
  }

  // Full-width vector variants: `probe_match` | `dots` | `heatmap`
  const step = WIDE_VIEW_W / count
  const isProbe = mode === "probe_match"
  const vbH = isProbe ? 16 : bound(step, 5, 12)
  const heading = mode === "heatmap" ? `${spanDays} 天热力格` : `${spanDays} 天在线率`

  return (
    <SlaStripShell
      wrapperClass={isProbe ? "w-full space-y-1" : "w-full space-y-1.5"}
      summaryTip={summaryTip}
      hovered={hovered}
      hoveredIdx={hoveredIdx}
      slotCount={count}
      onClear={clearHover}
      header={<SlaHeaderRow dotClass={tone.dot} textClass={tone.text} label={heading} pctText={pctText} />}
    >
      <svg
        viewBox={`0 0 ${WIDE_VIEW_W} ${vbH}`}
        preserveAspectRatio={isProbe ? "none" : undefined}
        shape-rendering="geometricPrecision"
        className={isProbe ? "block h-[16px] w-full" : "block w-full"}
        style={isProbe ? undefined : { aspectRatio: `${WIDE_VIEW_W} / ${vbH}` }}
        role="img"
        aria-label={summaryTip}
      >
        {items.map((item, idx) => {
          const empty = item.val === 255
          const active = hoveredIdx === idx
          const fill = FILL_BY_TIER[tierOf(item.val)]
          const opacity = active
            ? "opacity-100"
            : empty
              ? mode === "heatmap"
                ? "opacity-60"
                : "opacity-65"
              : isProbe
                ? "opacity-88"
                : "opacity-90"

          if (mode === "dots") {
            const baseR = Math.min(step * 0.32, vbH * 0.34)
            return (
              <g key={idx} onPointerEnter={() => setHoveredIdx(idx)}>
                <rect x={idx * step} y={0} width={step} height={vbH} fill="transparent" />
                <circle
                  cx={idx * step + step / 2}
                  cy={vbH / 2}
                  r={active ? baseR * 1.2 : empty ? baseR * 0.8 : baseR}
                  className={cn("transition-opacity duration-100", fill, opacity)}
                />
              </g>
            )
          }

          if (mode === "heatmap") {
            const side = Math.min(step * 0.78, vbH * 0.82)
            return (
              <g key={idx} onPointerEnter={() => setHoveredIdx(idx)}>
                <rect x={idx * step} y={0} width={step} height={vbH} fill="transparent" />
                <rect
                  x={idx * step + (step - side) / 2}
                  y={(vbH - side) / 2}
                  width={side}
                  height={side}
                  rx={Math.max(0.8, side * 0.24)}
                  className={cn("transition-opacity duration-100", fill, opacity)}
                />
              </g>
            )
          }

          const gap = step * 0.3
          const ratio = empty ? 0.36 : item.val === 0 ? 1 : 0.56 + 0.44 * (bound(item.val, 0, 100) / 100)
          const h = vbH * ratio
          return (
            <g key={idx} onPointerEnter={() => setHoveredIdx(idx)}>
              <rect x={idx * step} y={0} width={step} height={vbH} fill="transparent" />
              <rect
                x={idx * step + gap / 2}
                y={vbH - h}
                width={step - gap}
                height={h}
                rx={count >= 45 ? 0.85 : 1.3}
                className={cn("transition-opacity duration-100", fill, opacity)}
              />
            </g>
          )
        })}
      </svg>
    </SlaStripShell>
  )
}
