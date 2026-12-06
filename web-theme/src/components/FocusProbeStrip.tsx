import { useState } from "preact/hooks"
import type { FocusProbeItem, PublicPushMonitor } from "@/lib/api"
import { cn } from "@/lib/cn"

type StripBar = {
  ts: number | null
  ms: number | null
  ok: boolean
  msg?: string
}

type NormalizedStrip = {
  key: string
  title: string
  chain: string
  latestMs: number | null
  stale: boolean
  down: boolean
  failRate: number
  failLabel: string
  slots: number
  bars: StripBar[]
}

const HHMMSS = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
})

function toMsTs(ts: number): number {
  return ts > 0 && ts < 1e12 ? ts * 1000 : ts
}

/** Normal successful probes use green (<200ms) / amber (>=200ms) ONLY; red is reserved strictly for failures. */
function latencyToneText(ms: number | null, stale: boolean, down = false): string {
  if (down) return "text-danger"
  if (stale) return "text-warn"
  if (ms === null) return "text-online"
  return ms < 200 ? "text-online" : "text-warn"
}

function barToneBg(bar: StripBar): string {
  if (bar.ts === null) return "bg-muted-foreground/15"
  if (!bar.ok) return "bg-danger"
  if (bar.ms === null) return "bg-online/80"
  return bar.ms < 200 ? "bg-online" : "bg-warn"
}

function padBars(raw: StripBar[], slots: number): StripBar[] {
  const sliced = raw.slice(-slots)
  if (sliced.length >= slots) return sliced
  const padCount = slots - sliced.length
  const empty: StripBar[] = Array.from({ length: padCount }, () => ({ ts: null, ms: null, ok: true }))
  return [...empty, ...sliced]
}

function SingleProbeStrip({ strip }: { strip: NormalizedStrip }) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)

  const maxMs = strip.bars.reduce((hi, b) => (b.ok && b.ms !== null ? Math.max(hi, b.ms) : hi), 0)
  const scaleCeil = Math.max(maxMs, 100)
  const hovered = hoveredIdx !== null ? strip.bars[hoveredIdx] : null
  const alignClass =
    hoveredIdx === null
      ? "left-1/2 -translate-x-1/2"
      : hoveredIdx < strip.slots * 0.28
        ? "left-0"
        : hoveredIdx > strip.slots * 0.72
          ? "right-0"
          : "left-1/2 -translate-x-1/2"

  return (
    <div
      className="relative space-y-1"
      onPointerLeave={() => setHoveredIdx(null)}
    >
      {/* Floating crisp tooltip right above strip; pointer-events-none so card remains 100% clickable */}
      {hovered && hovered.ts !== null && (
        <div
          className={cn(
            "pointer-events-none absolute bottom-full z-20 mb-1.5 max-w-[230px] rounded-lg border border-border/80 bg-popover px-2.5 py-1.5 text-[10.5px] shadow-lg backdrop-blur-xs",
            alignClass,
          )}
        >
          <div className="tnum flex items-center justify-between gap-2.5 whitespace-nowrap">
            <span className="text-muted-foreground">{HHMMSS.format(toMsTs(hovered.ts))}</span>
            <span className={cn("font-semibold", hovered.ok ? latencyToneText(hovered.ms, false) : "text-danger")}>
              {hovered.ok ? (hovered.ms !== null ? `${Math.round(hovered.ms)} ms` : "正常") : "请求失败"}
            </span>
          </div>
          {hovered.msg && (
            <div className="mt-0.5 truncate text-[10px] text-muted-foreground">{hovered.msg}</div>
          )}
          {strip.chain && (
            <div className="mt-0.5 truncate border-t border-border/50 pt-0.5 text-[9.5px] text-muted-foreground/90">
              {strip.chain}
            </div>
          )}
        </div>
      )}

      {/* Header row: Title + latest ms on left, failure/loss rate on right */}
      <div className="tnum flex items-center justify-between gap-2 text-[10.5px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              strip.down || strip.failRate >= 50
                ? "bg-danger"
                : strip.stale || strip.failRate > 0
                  ? "bg-warn"
                  : "bg-online",
            )}
          />
          <span className="truncate font-medium text-foreground/90" title={strip.chain ? `${strip.title} · ${strip.chain}` : strip.title}>
            {strip.title}
          </span>
          <span className={cn("shrink-0 font-semibold", latencyToneText(strip.latestMs, strip.stale, strip.down))}>
            {strip.down
              ? "失败"
              : strip.stale
                ? "已过期"
                : strip.latestMs !== null
                  ? `${Math.round(strip.latestMs)} ms`
                  : strip.bars.some((b) => b.ts !== null && b.ok)
                    ? "正常"
                    : "—"}
          </span>
        </div>
        <span
          className={cn(
            "shrink-0 font-medium",
            strip.failRate <= 0
              ? "text-online"
              : strip.failRate < 10
                ? "text-warn"
                : "text-danger",
          )}
        >
          {strip.failLabel} {strip.failRate.toFixed(1)}%
        </span>
      </div>

      {/* Unified micro-bar strip: customizable slot count (12-60, default 24) shared across E2E & pinned probes */}
      <div
        className={cn("flex h-[18px] w-full items-end", strip.slots >= 45 ? "gap-[1px]" : "gap-[2px]")}
        aria-label={`${strip.title} 探测状态条`}
      >
        {strip.bars.map((bar, idx) => {
          const isEmpty = bar.ts === null
          const hPct = isEmpty
            ? 24
            : !bar.ok
              ? 100
              : bar.ms !== null
                ? Math.min(100, Math.max(36, Math.round((bar.ms / scaleCeil) * 100)))
                : 62
          const active = hoveredIdx === idx && !isEmpty
          return (
            <span
              key={idx}
              onPointerEnter={() => !isEmpty && setHoveredIdx(idx)}
              className="flex h-full flex-1 items-end"
            >
              <span
                style={{ height: `${hPct}%` }}
                className={cn(
                  "w-full transition-opacity duration-100",
                  strip.slots >= 45 ? "rounded-[1px]" : "rounded-[2px]",
                  barToneBg(bar),
                  active ? "opacity-100 ring-1 ring-foreground/45" : isEmpty ? "opacity-55" : "opacity-85 hover:opacity-100",
                )}
              />
            </span>
          )
        })}
      </div>
    </div>
  )
}

/**
 * Home card focus probe micro-bar strip (Item 1).
 * Renders bound E2E push monitors first, then pinned ping probes, using a unified
 * customizable bar slot count (12–60, default 24) capped at 2 compact strips.
 */
export function FocusProbeStrip({
  pushMonitors,
  focusProbes,
  slots = 24,
}: {
  pushMonitors?: PublicPushMonitor[]
  focusProbes?: FocusProbeItem[]
  slots?: number
}) {
  const barSlots = Math.min(60, Math.max(12, Math.round(Number.isFinite(slots) ? slots : 24)))
  const strips: NormalizedStrip[] = []

  if (pushMonitors && pushMonitors.length > 0) {
    for (const pm of pushMonitors) {
      if (strips.length >= 2) break
      const samples = Array.isArray(pm.samples) ? pm.samples : []
      const failCount = samples.filter((s) => !s.ok).length
      const isDown = pm.last_status === "fail" || pm.last_status === "down"
      const computedFailRate =
        pm.fail_rate_1h != null && Number.isFinite(pm.fail_rate_1h)
          ? pm.fail_rate_1h
          : samples.length > 0
            ? (failCount / samples.length) * 100
            : isDown
              ? 100
              : 0
      strips.push({
        key: `push-${pm.id}`,
        title: pm.name,
        chain: pm.chain || "",
        latestMs: isDown ? null : pm.last_ping_ms,
        stale: !isDown && (pm.stale || pm.last_status === "pending"),
        down: isDown,
        failRate: computedFailRate,
        failLabel: "请求失败率",
        slots: barSlots,
        bars: padBars(
          samples.map((s) => ({ ts: s.ts, ms: s.ping_ms, ok: s.ok, msg: s.msg })),
          barSlots,
        ),
      })
    }
  }

  if (focusProbes && focusProbes.length > 0) {
    for (const fp of focusProbes) {
      if (strips.length >= 2) break
      const bars = Array.isArray(fp.bars) ? fp.bars : []
      const lastBar = bars.length > 0 ? bars[bars.length - 1] : null
      const latestFailed = lastBar !== null && !lastBar.ok
      strips.push({
        key: `ping-${fp.task_id}`,
        title: fp.name,
        chain: fp.chain || "",
        latestMs: latestFailed ? null : fp.latest_ms,
        stale: false,
        down: latestFailed,
        failRate: Number.isFinite(fp.fail_rate) ? fp.fail_rate : 0,
        failLabel: fp.kind === "http" ? "请求失败率" : "丢包率",
        slots: barSlots,
        bars: padBars(
          bars.map((b) => ({ ts: b.ts, ms: b.ms, ok: b.ok })),
          barSlots,
        ),
      })
    }
  }

  if (strips.length === 0) return null

  return (
    <div className="mt-3 space-y-2 border-t border-border/70 pt-2.5">
      {strips.map((strip) => (
        <SingleProbeStrip key={strip.key} strip={strip} />
      ))}
    </div>
  )
}
