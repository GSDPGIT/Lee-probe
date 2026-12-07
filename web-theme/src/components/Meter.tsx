import { useState } from "preact/hooks"
import type { SlaStyle } from "@/lib/config"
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

function slaBarFill(v: number): string {
  if (v === 255) return "fill-muted-foreground/22"
  if (v >= 99) return "fill-online"
  if (v >= 95) return "fill-online/75"
  if (v >= 80) return "fill-warn"
  return "fill-danger"
}

function slaTextTone(sla?: number | null): string {
  if (sla == null) return "text-muted-foreground"
  if (sla >= 99) return "text-online"
  if (sla >= 95) return "text-warn"
  return "text-danger"
}

function slaDotTone(sla?: number | null, online = true): string {
  if (sla != null) {
    if (sla >= 99) return "bg-online"
    if (sla >= 95) return "bg-warn"
    return "bg-danger"
  }
  return online ? "bg-online" : "bg-danger"
}

function slaDayLabel(ago: number): string {
  if (ago <= 0) return "今天"
  if (ago === 1) return "昨天"
  return `${ago} 天前`
}

type SlaSlotItem = {
  val: number
  ago: number
}

function buildSlaSlots(list30: number[], slots: number): SlaSlotItem[] {
  const count = Math.min(60, Math.max(7, Math.round(Number.isFinite(slots) ? slots : SLA_DAYS)))
  if (count <= SLA_DAYS) {
    const start = SLA_DAYS - count
    return Array.from({ length: count }, (_, i) => {
      const dayIdx = start + i
      return { val: list30[dayIdx], ago: SLA_DAYS - 1 - dayIdx }
    })
  }
  return Array.from({ length: count }, (_, i) => {
    const dayIdx = Math.min(SLA_DAYS - 1, Math.floor((i * SLA_DAYS) / count))
    return { val: list30[dayIdx], ago: SLA_DAYS - 1 - dayIdx }
  })
}

function SlaTooltip({
  idx,
  total,
  item,
}: {
  idx: number
  total: number
  item: SlaSlotItem
}) {
  const alignClass =
    idx < total * 0.28 ? "left-0" : idx > total * 0.72 ? "right-0" : "left-1/2 -translate-x-1/2"

  return (
    <div
      className={cn(
        "pointer-events-none absolute bottom-full z-20 mb-1.5 whitespace-nowrap rounded-lg border border-border/80 bg-popover px-2.5 py-1 text-[10.5px] shadow-lg backdrop-blur-xs",
        alignClass,
      )}
    >
      <div className="tnum flex items-center gap-2">
        <span className="text-muted-foreground">{slaDayLabel(item.ago)}</span>
        <span
          className={cn(
            "font-semibold",
            item.val === 255
              ? "text-muted-foreground"
              : item.val >= 99
                ? "text-online"
                : item.val >= 80
                  ? "text-warn"
                  : "text-danger",
          )}
        >
          {item.val === 255 ? "未接入记录" : `${item.val}% 在线`}
        </span>
      </div>
    </div>
  )
}

const SLA_VB_W = 300
const SLA_DAYS = 30

/**
 * 30-day SLA availability strip (`0..=100`, `255` = unrecorded prior to onboarding).
 * Uses `shape-rendering="geometricPrecision"` SVG for zero subpixel bar-width jitter
 * across all viewport widths and Windows DPI scaling, with 6 selectable visual styles
 * and configurable slot density (7–60, default 30).
 */
export function UptimeBars({
  bars,
  sla,
  online,
  spread = false,
  styleVariant,
  slots = SLA_DAYS,
}: {
  bars?: number[] | null
  sla?: number | null
  online: boolean
  spread?: boolean
  styleVariant?: SlaStyle
  slots?: number
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)

  const list30 =
    bars && bars.length === SLA_DAYS
      ? bars
      : Array.from({ length: SLA_DAYS }, (_, i) => (i === 29 ? (online ? 100 : 0) : 255))

  const items = buildSlaSlots(list30, slots)
  const slotCount = items.length
  const slotW = SLA_VB_W / slotCount
  const spanDays = Math.min(SLA_DAYS, slotCount)
  const variant: SlaStyle = styleVariant ?? (spread ? "probe_match" : "classic")
  const pctText = sla != null ? `${sla.toFixed(2)}%` : "—"
  const summaryTip = sla != null ? `近 30 天在线率 ${sla.toFixed(2)}%` : "近 30 天可用性状态"
  const hovered = hoveredIdx !== null && hoveredIdx < slotCount ? items[hoveredIdx] : null

  // Style 1: `probe_match` — Full-width vector strip aligned column-for-column with OpenAI FocusProbeStrip
  if (variant === "probe_match") {
    const vbH = 16
    const gap = slotW * 0.3
    const barW = slotW - gap
    const rx = slotCount >= 45 ? 0.85 : 1.3
    return (
      <div
        className="relative w-full space-y-1"
        title={summaryTip}
        onPointerLeave={() => setHoveredIdx(null)}
      >
        {hovered && hoveredIdx !== null && <SlaTooltip idx={hoveredIdx} total={slotCount} item={hovered} />}

        <div className="tnum flex items-center justify-between gap-2 text-[10.5px]">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={cn("size-1.5 shrink-0 rounded-full", slaDotTone(sla, online))} />
            <span className="truncate font-medium text-foreground/90">{spanDays} 天在线率</span>
          </div>
          <span className={cn("shrink-0 font-semibold", slaTextTone(sla))}>{pctText}</span>
        </div>

        <svg
          viewBox={`0 0 ${SLA_VB_W} ${vbH}`}
          preserveAspectRatio="none"
          shape-rendering="geometricPrecision"
          className="block h-[16px] w-full"
          role="img"
          aria-label={summaryTip}
        >
          {items.map((item, idx) => {
            const v = item.val
            const isEmpty = v === 255
            const hRatio = isEmpty ? 0.36 : v === 0 ? 1 : 0.56 + 0.44 * (Math.min(100, Math.max(0, v)) / 100)
            const barH = vbH * hRatio
            const active = hoveredIdx === idx
            return (
              <g key={idx} onPointerEnter={() => setHoveredIdx(idx)}>
                <rect x={idx * slotW} y={0} width={slotW} height={vbH} fill="transparent" />
                <rect
                  x={idx * slotW + gap / 2}
                  y={vbH - barH}
                  width={barW}
                  height={barH}
                  rx={rx}
                  className={cn(
                    "transition-opacity duration-100",
                    slaBarFill(v),
                    active ? "opacity-100" : isEmpty ? "opacity-65" : "opacity-88",
                  )}
                />
              </g>
            )
          })}
        </svg>
      </div>
    )
  }

  // Style 3: `pill_bar` — Minimal sleek gradient capsule progress bar
  if (variant === "pill_bar") {
    const pctNum = sla != null ? Math.min(100, Math.max(0, sla)) : online ? 100 : 0
    return (
      <div className="tnum flex w-full items-center gap-2 text-[10.5px]" title={summaryTip}>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className={cn("size-1.5 shrink-0 rounded-full", slaDotTone(sla, online))} />
          <span className="font-medium text-muted-foreground">30d SLA</span>
        </div>
        <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-bar-track">
          <div
            className={cn(
              "h-full w-full origin-left rounded-full transition-transform duration-300 ease-out will-change-transform",
              sla == null
                ? "bg-muted-foreground/30"
                : sla >= 99
                  ? "bg-gradient-to-r from-online/85 to-online"
                  : sla >= 95
                    ? "bg-warn"
                    : "bg-danger",
            )}
            style={{ transform: `scaleX(${pctNum / 100})` }}
          />
        </div>
        <span className={cn("shrink-0 font-semibold", slaTextTone(sla))}>{pctText}</span>
      </div>
    )
  }

  // Style 4: `dots` — Perfectly circular proportional SVG dots across full width
  if (variant === "dots") {
    const vbH = Math.min(12, Math.max(5, slotW))
    const cy = vbH / 2
    const baseR = Math.min(slotW * 0.32, vbH * 0.34)
    return (
      <div
        className="relative w-full space-y-1.5"
        title={summaryTip}
        onPointerLeave={() => setHoveredIdx(null)}
      >
        {hovered && hoveredIdx !== null && <SlaTooltip idx={hoveredIdx} total={slotCount} item={hovered} />}

        <div className="tnum flex items-center justify-between gap-2 text-[10.5px]">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={cn("size-1.5 shrink-0 rounded-full", slaDotTone(sla, online))} />
            <span className="truncate font-medium text-foreground/90">{spanDays} 天在线率</span>
          </div>
          <span className={cn("shrink-0 font-semibold", slaTextTone(sla))}>{pctText}</span>
        </div>

        <svg
          viewBox={`0 0 ${SLA_VB_W} ${vbH}`}
          shape-rendering="geometricPrecision"
          className="block w-full"
          style={{ aspectRatio: `${SLA_VB_W} / ${vbH}` }}
          role="img"
          aria-label={summaryTip}
        >
          {items.map((item, idx) => {
            const v = item.val
            const active = hoveredIdx === idx
            const isEmpty = v === 255
            return (
              <g key={idx} onPointerEnter={() => setHoveredIdx(idx)}>
                <rect x={idx * slotW} y={0} width={slotW} height={vbH} fill="transparent" />
                <circle
                  cx={idx * slotW + slotW / 2}
                  cy={cy}
                  r={active ? baseR * 1.2 : isEmpty ? baseR * 0.8 : baseR}
                  className={cn(
                    "transition-opacity duration-100",
                    slaBarFill(v),
                    active ? "opacity-100" : isEmpty ? "opacity-65" : "opacity-90",
                  )}
                />
              </g>
            )
          })}
        </svg>
      </div>
    )
  }

  // Style 5: `heatmap` — GitHub-contribution style proportional rounded square tiles
  if (variant === "heatmap") {
    const vbH = Math.min(12, Math.max(5, slotW))
    const tile = Math.min(slotW * 0.78, vbH * 0.82)
    const offsetX = (slotW - tile) / 2
    const offsetY = (vbH - tile) / 2
    const tileRx = Math.max(0.8, tile * 0.24)
    return (
      <div
        className="relative w-full space-y-1.5"
        title={summaryTip}
        onPointerLeave={() => setHoveredIdx(null)}
      >
        {hovered && hoveredIdx !== null && <SlaTooltip idx={hoveredIdx} total={slotCount} item={hovered} />}

        <div className="tnum flex items-center justify-between gap-2 text-[10.5px]">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={cn("size-1.5 shrink-0 rounded-full", slaDotTone(sla, online))} />
            <span className="truncate font-medium text-foreground/90">{spanDays} 天热力格</span>
          </div>
          <span className={cn("shrink-0 font-semibold", slaTextTone(sla))}>{pctText}</span>
        </div>

        <svg
          viewBox={`0 0 ${SLA_VB_W} ${vbH}`}
          shape-rendering="geometricPrecision"
          className="block w-full"
          style={{ aspectRatio: `${SLA_VB_W} / ${vbH}` }}
          role="img"
          aria-label={summaryTip}
        >
          {items.map((item, idx) => {
            const v = item.val
            const active = hoveredIdx === idx
            const isEmpty = v === 255
            return (
              <g key={idx} onPointerEnter={() => setHoveredIdx(idx)}>
                <rect x={idx * slotW} y={0} width={slotW} height={vbH} fill="transparent" />
                <rect
                  x={idx * slotW + offsetX}
                  y={offsetY}
                  width={tile}
                  height={tile}
                  rx={tileRx}
                  className={cn(
                    "transition-opacity duration-100",
                    slaBarFill(v),
                    active ? "opacity-100" : isEmpty ? "opacity-60" : "opacity-90",
                  )}
                />
              </g>
            )
          })}
        </svg>
      </div>
    )
  }

  // Style 6: `badge_only` — Ultra-minimal label + tinted percentage pill
  if (variant === "badge_only") {
    return (
      <div className="tnum flex w-full items-center justify-between gap-2 text-[11px]" title={summaryTip}>
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <span className={cn("size-1.5 shrink-0 rounded-full", slaDotTone(sla, online))} />
          <span>近 30 天在线率</span>
        </span>
        <span
          className={cn(
            "inline-flex h-5 items-center rounded-full px-2 text-[10.5px] leading-none font-semibold ring-1 ring-inset",
            sla == null
              ? "bg-muted text-muted-foreground ring-border"
              : sla >= 99
                ? "bg-online/10 text-online ring-online/25"
                : sla >= 95
                  ? "bg-warn/12 text-warn ring-warn/30"
                  : "bg-danger/10 text-danger ring-danger/25",
          )}
        >
          {pctText}
        </span>
      </div>
    )
  }

  // Style 2: `classic` (also default for inline CompactList / StatusPage) — Uniform geometricPrecision SVG
  const classicVbW = 135
  const classicVbH = 12
  const classicSlot = classicVbW / slotCount
  const classicGap = classicSlot * 0.32
  const classicBarW = classicSlot - classicGap
  const classicRx = slotCount >= 45 ? 0.45 : 0.9

  return (
    <div
      className={cn(
        "relative",
        spread ? "flex w-full items-center justify-between gap-2" : "inline-flex items-center gap-1.5",
      )}
      title={summaryTip}
      onPointerLeave={() => setHoveredIdx(null)}
    >
      {hovered && hoveredIdx !== null && <SlaTooltip idx={hoveredIdx} total={slotCount} item={hovered} />}

      <svg
        viewBox={`0 0 ${classicVbW} ${classicVbH}`}
        preserveAspectRatio="none"
        shape-rendering="geometricPrecision"
        className={cn("block h-[12px] shrink-0", spread ? "w-[126px]" : "w-[114px]")}
        role="img"
        aria-label={summaryTip}
      >
        {items.map((item, idx) => {
          const v = item.val
          const active = hoveredIdx === idx
          return (
            <g key={idx} onPointerEnter={() => setHoveredIdx(idx)}>
              <rect x={idx * classicSlot} y={0} width={classicSlot} height={classicVbH} fill="transparent" />
              <rect
                x={idx * classicSlot + classicGap / 2}
                y={0}
                width={classicBarW}
                height={classicVbH}
                rx={classicRx}
                className={cn(
                  "transition-opacity duration-100",
                  slaBarFill(v),
                  active ? "opacity-100" : v === 255 ? "opacity-75" : "opacity-90",
                )}
              />
            </g>
          )
        })}
      </svg>

      <span className={cn("tnum shrink-0 text-[11px] leading-none font-medium", slaTextTone(sla))}>
        {pctText}
      </span>
    </div>
  )
}
