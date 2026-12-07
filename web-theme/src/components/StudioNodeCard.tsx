import { memo } from "@/lib/memo"
import { cn } from "@/lib/cn"
import type { FocusProbeItem, Node, PublicPushMonitor } from "@/lib/api"
import type { ProbePlaceholderConfig, TargetCurrency } from "@/lib/config"
import type { StudioSkinDef } from "@/lib/studioSkins"
import {
  CountryFlag,
  EdgeTelemetryPills,
  RemarkPills,
  RouteUnlockPills,
  TempBadge,
  WorkloadBadges,
} from "@/components/Badges"
import {
  baseOf,
  compactBytes,
  cycleShort,
  deployed,
  distroShort,
  expiresIn,
  isInMaintenance,
  money,
  monthUsage,
  muteRemainingText,
  percent,
  rate,
  remainingValue,
  shortMoney,
  trafficResetCountdown,
  uptime,
} from "@/lib/format"
import { IconShare } from "@/components/Icons"

type BarSample = { pct: number; ok: boolean; tip: string }

const PLACEHOLDER_RGB: Record<string, { hex: string; rgb: string }> = {
  red: { hex: "#f87171", rgb: "248,113,113" },
  green: { hex: "#4ade80", rgb: "74,222,128" },
  amber: { hex: "#fbbf24", rgb: "251,191,36" },
  blue: { hex: "#60a5fa", rgb: "96,165,250" },
  cyan: { hex: "#22d3ee", rgb: "34,211,238" },
  violet: { hex: "#a78bfa", rgb: "167,139,250" },
  muted: { hex: "#94a3b8", rgb: "148,163,184" },
}

function normalizeSamples(
  raw: { ms: number | null; ok: boolean }[],
  slots: number,
): BarSample[] {
  const sliced = raw.slice(-slots)
  const pad = Math.max(0, slots - sliced.length)
  const padded = [
    ...Array.from({ length: pad }, () => ({ ms: null as number | null, ok: true })),
    ...sliced,
  ]
  const valid = padded.map((b) => b.ms).filter((v): v is number => v !== null && v > 0)
  const minMs = valid.length ? Math.min(...valid) : 0
  const maxMs = valid.length ? Math.max(...valid) : 100
  const span = Math.max(12, maxMs - minMs)
  return padded.map((b) => {
    if (b.ms === null) {
      return { pct: b.ok ? 16 : 68, ok: b.ok, tip: b.ok ? "无数据" : "超时" }
    }
    const p = !b.ok ? 80 : Math.round(20 + ((b.ms - minMs) / span) * 76)
    return {
      pct: Math.max(14, Math.min(98, p)),
      ok: b.ok,
      tip: b.ok ? `${b.ms} ms` : "失败",
    }
  })
}

function buildSlaSamples(uptimeBars: number[] | undefined, slots: number, fallbackPct: number): BarSample[] {
  const src = uptimeBars && uptimeBars.length > 0 ? uptimeBars : Array.from({ length: slots }, () => fallbackPct)
  const out: BarSample[] = []
  for (let i = 0; i < slots; i++) {
    const idx = Math.min(src.length - 1, Math.floor((i / Math.max(1, slots)) * src.length))
    const val = src[idx]
    const v = typeof val === "number" && val >= 0 ? val : fallbackPct
    const ok = v >= 95
    out.push({
      pct: v <= 0 ? 18 : Math.max(24, Math.min(100, Math.round(v))),
      ok,
      tip: `${v.toFixed(1)}%`,
    })
  }
  return out
}

function StudioNeedles({
  samples,
  rgbTop,
  rgbBot,
  glowRgb,
  height = 34,
  widthPx = 3,
  sharp = false,
  dangerRgb = "248,113,113",
}: {
  samples: BarSample[]
  rgbTop: string
  rgbBot: string
  glowRgb: string | null
  height?: number
  widthPx?: number
  sharp?: boolean
  dangerRgb?: string
}) {
  const n = Math.max(1, samples.length)
  return (
    <div className="flex w-full items-end justify-between gap-[2px]" style={{ height: `${height}px` }}>
      {samples.map((b, i) => {
        const t = n > 1 ? i / (n - 1) : 1
        const ease = Math.pow(t, 1.35)
        const a1 = (0.16 + 0.84 * ease).toFixed(2)
        const a2 = (0.06 + 0.46 * ease).toFixed(2)
        const top = b.ok ? rgbTop : dangerRgb
        const bot = b.ok ? rgbBot : dangerRgb
        const glow =
          b.ok && glowRgb && t > 0.62 && b.pct > 44
            ? `0 0 ${Math.round(5 + t * 8)}px rgba(${glowRgb},${(0.22 + t * 0.42).toFixed(2)})`
            : undefined
        return (
          <div
            key={i}
            title={b.tip}
            className="shrink-0 transition-transform duration-150 hover:scale-y-110"
            style={{
              width: `${widthPx}px`,
              height: `${b.pct}%`,
              borderRadius: sharp ? "1px" : "999px",
              background: `linear-gradient(180deg, rgba(${top},${a1}) 0%, rgba(${bot},${a2}) 100%)`,
              boxShadow: glow,
            }}
          />
        )
      })}
    </div>
  )
}

function StudioBoldBars({
  samples,
  rgbTop,
  rgbBot,
  glowRgb,
  height = 28,
  sharp = false,
  dangerRgb = "248,113,113",
}: {
  samples: BarSample[]
  rgbTop: string
  rgbBot: string
  glowRgb: string | null
  height?: number
  sharp?: boolean
  dangerRgb?: string
}) {
  const n = Math.max(1, samples.length)
  return (
    <div className="flex w-full items-end gap-[2.5px]" style={{ height: `${height}px` }}>
      {samples.map((b, i) => {
        const t = n > 1 ? i / (n - 1) : 1
        const ease = Math.pow(t, 1.3)
        const a1 = (0.18 + 0.82 * ease).toFixed(2)
        const a2 = (0.09 + 0.52 * ease).toFixed(2)
        const top = b.ok ? rgbTop : dangerRgb
        const bot = b.ok ? rgbBot : dangerRgb
        const glow =
          b.ok && glowRgb && t > 0.68 && b.pct > 48
            ? `0 0 8px rgba(${glowRgb},${(0.2 + t * 0.34).toFixed(2)})`
            : undefined
        return (
          <div
            key={i}
            title={b.tip}
            className="flex-1 transition-transform duration-150 hover:scale-y-110"
            style={{
              height: `${b.pct}%`,
              borderRadius: sharp ? "1px" : "3px 3px 1.5px 1.5px",
              background: `linear-gradient(180deg, rgba(${top},${a1}) 0%, rgba(${bot},${a2}) 100%)`,
              boxShadow: glow,
            }}
          />
        )
      })}
    </div>
  )
}

function StudioCapsules({
  samples,
  rgb,
  height = 10,
  sharp = false,
  ramp = true,
  dangerRgb = "248,113,113",
}: {
  samples: BarSample[]
  rgb: string
  height?: number
  sharp?: boolean
  ramp?: boolean
  dangerRgb?: string
}) {
  const n = Math.max(1, samples.length)
  return (
    <div className="flex w-full items-center gap-[2.5px]" style={{ height: `${height}px` }}>
      {samples.map((b, i) => {
        const t = n > 1 ? i / (n - 1) : 1
        const a = ramp ? (0.34 + 0.66 * Math.pow(t, 1.1)).toFixed(2) : "0.86"
        const c = b.ok ? rgb : dangerRgb
        return (
          <div
            key={i}
            title={b.tip}
            className="h-full flex-1"
            style={{
              borderRadius: sharp ? "1.5px" : "3px",
              backgroundColor: `rgba(${c},${a})`,
            }}
          />
        )
      })}
    </div>
  )
}

function StudioRulerTicks({
  samples,
  rgb,
  height = 14,
  dangerRgb = "248,113,113",
}: {
  samples: BarSample[]
  rgb: string
  height?: number
  dangerRgb?: string
}) {
  const n = Math.max(1, samples.length)
  return (
    <div className="flex w-full items-end justify-between" style={{ height: `${height}px` }}>
      {samples.map((b, i) => {
        const t = n > 1 ? i / (n - 1) : 1
        const tall = i % 5 === 4 || i === n - 1
        const h = b.ok ? (tall ? 100 : 62) : 88
        const a = (0.22 + 0.78 * Math.pow(t, 1.15)).toFixed(2)
        const c = b.ok ? rgb : dangerRgb
        return (
          <div
            key={i}
            title={b.tip}
            style={{
              width: "2.5px",
              height: `${h}%`,
              borderRadius: "999px",
              backgroundColor: `rgba(${c},${a})`,
            }}
          />
        )
      })}
    </div>
  )
}

function StudioSparkline({
  samples,
  strokeHex,
  fillRgb,
  height = 28,
}: {
  samples: BarSample[]
  strokeHex: string
  fillRgb: string
  height?: number
}) {
  const w = 240
  const n = Math.max(2, samples.length)
  const pts = samples
    .map((b, i) => {
      const x = (i / (n - 1)) * w
      const y = height - (b.pct / 100) * (height - 4) - 2
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(" ")
  return (
    <svg
      viewBox={`0 0 ${w} ${height}`}
      width="100%"
      height={height}
      preserveAspectRatio="none"
      className="block"
      aria-hidden="true"
    >
      <polygon points={`0,${height} ${pts} ${w},${height}`} fill={`rgba(${fillRgb},0.14)`} />
      <polyline
        points={pts}
        fill="none"
        stroke={strokeHex}
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function StudioRing({
  pctVal,
  size = 44,
  stroke = 4,
  track,
  fill,
  fg,
  label,
}: {
  pctVal: number | null
  size?: number
  stroke?: number
  track: string
  fill: string
  fg: string
  label: string
}) {
  const v = pctVal === null ? 0 : Math.min(100, Math.max(0, Math.round(pctVal)))
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const off = c * (1 - v / 100)
  return (
    <div className="flex flex-col items-center gap-1">
      <div className="relative flex items-center justify-center" style={{ width: size, height: size }}>
        <svg width={size} height={size} style={{ transform: "rotate(-90deg)" }} aria-hidden="true">
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={track} strokeWidth={stroke} />
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke={fill}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={c.toFixed(1)}
            strokeDashoffset={off.toFixed(1)}
          />
        </svg>
        <span className="tnum absolute text-[10.5px] font-bold" style={{ color: fg }}>
          {pctVal === null ? "—" : `${v}%`}
        </span>
      </div>
      <span className="text-[10px] font-medium opacity-75" style={{ color: fg }}>
        {label}
      </span>
    </div>
  )
}

function StudioHalfArc({
  pctVal,
  size = 56,
  track,
  fill,
  fg,
  label,
}: {
  pctVal: number | null
  size?: number
  track: string
  fill: string
  fg: string
  label: string
}) {
  const v = pctVal === null ? 0 : Math.min(100, Math.max(0, Math.round(pctVal)))
  const r = size * 0.4
  const c = Math.PI * r
  const off = c * (1 - v / 100)
  return (
    <div className="flex flex-col items-center">
      <svg width={size} height={size * 0.58} viewBox={`0 0 ${size} ${size * 0.58}`} aria-hidden="true">
        <path
          d={`M ${size * 0.1} ${size * 0.5} A ${r} ${r} 0 0 1 ${size * 0.9} ${size * 0.5}`}
          fill="none"
          stroke={track}
          strokeWidth="4.2"
          strokeLinecap="round"
        />
        <path
          d={`M ${size * 0.1} ${size * 0.5} A ${r} ${r} 0 0 1 ${size * 0.9} ${size * 0.5}`}
          fill="none"
          stroke={fill}
          strokeWidth="4.2"
          strokeLinecap="round"
          strokeDasharray={c.toFixed(1)}
          strokeDashoffset={off.toFixed(1)}
        />
      </svg>
      <span className="tnum -mt-2.5 text-[11px] font-bold" style={{ color: fg }}>
        {pctVal === null ? "—" : `${v}%`}
      </span>
      <span className="text-[9.5px] opacity-65" style={{ color: fg }}>
        {label}
      </span>
    </div>
  )
}

function asciiProgress(val: number | null): string {
  const v = val === null ? 0 : Math.min(100, Math.max(0, Math.round(val)))
  const filled = Math.max(v > 0 ? 1 : 0, Math.round(v / 10))
  return "█".repeat(filled) + "░".repeat(Math.max(0, 10 - filled))
}

export const StudioNodeCard = memo(function StudioNodeCard({
  node,
  skin,
  showBilling,
  showCardRoutes = false,
  showCardUnlocks = false,
  showSla = true,
  slaStripBars = 30,
  targetCurrency,
  focusProbes,
  pushMonitors,
  probeStripBars = 24,
  pushStripBars = 24,
  probePlaceholder,
  onOpen,
  onShare,
  onWarmDetail,
  onHoverEnter,
  onHoverLeave,
}: {
  node: Node
  skin: StudioSkinDef
  showBilling: boolean
  showCardRoutes?: boolean
  showCardUnlocks?: boolean
  showSla?: boolean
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
  const m = node.metrics
  const isDep = deployed(node)
  const inMaint = isInMaintenance(node)
  const isDown = isDep && !node.online
  const base = baseOf(node)
  const mUsed = monthUsage(node)

  const cpuPct = m ? m.cpu : null
  const memUsedPct = m ? percent(m.mem_used, m.mem_total) : null
  const diskPct = m ? percent(m.disk_used, m.disk_total) : null
  const trafficPct = node.traffic_limit > 0 ? percent(mUsed, node.traffic_limit) : null
  const remainPct =
    node.traffic_limit > 0 && trafficPct !== null
      ? Math.max(0, Math.min(100, Math.round(100 - trafficPct)))
      : cpuPct !== null
        ? Math.max(0, Math.min(100, Math.round(100 - cpuPct)))
        : null
  const resetDays = trafficResetCountdown(node.traffic_reset_day)
  const resetBadge = resetDays !== null ? `${resetDays}天重置` : "月度重置"

  const daysLeft = expiresIn(node)
  const remVal = showBilling ? remainingValue(node, targetCurrency) : null
  const priceTag = showBilling && node.price > 0 ? `${money(node.price, node.currency)}/${cycleShort(node.billing_cycle)}` : null
  const remTag = remVal !== null && remVal > 0 ? `剩 ${shortMoney(remVal, targetCurrency)}` : null
  const expiryTag = daysLeft === null ? "∞" : daysLeft < 0 ? "已到期" : `${daysLeft}天`
  const uptimeText = node.online && m ? uptime(m.uptime) : inMaint ? "维护中" : isDown ? "离线" : "待接入"
  const statusColor = node.online ? skin.okHex : inMaint ? "#38bdf8" : skin.offHex
  const statusRgb = node.online ? skin.okRgb : inMaint ? "56,189,248" : skin.offRgb

  // Build real 3-row telemetry data:
  // Row 1: Primary push monitor (or first focus probe)
  // Row 2: Secondary focus probe (or OpenAI placeholder when enabled)
  // Row 3: 30d SLA uptime strip
  const primaryPush = pushMonitors?.[0]
  const primaryProbe = !primaryPush ? focusProbes?.[0] : undefined
  const secondaryProbe = primaryPush ? focusProbes?.[0] : focusProbes?.[1]

  const linkSlots = Math.max(12, Math.min(36, primaryPush ? pushStripBars : probeStripBars))
  const row1HasData = Boolean(primaryPush || primaryProbe)
  const row1Name = primaryPush?.name || primaryProbe?.name || "链路监控"
  const row1MsText = primaryPush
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
  const row1LossText = primaryPush
    ? `请求失败率 ${(primaryPush.fail_rate_1h ?? 0).toFixed(1)}%`
    : primaryProbe
      ? `请求失败率 ${(primaryProbe.fail_rate ?? 0).toFixed(1)}%`
      : "无数据"
  const row1Samples: BarSample[] = primaryPush
    ? normalizeSamples(
        (primaryPush.samples ?? []).map((s) => ({ ms: s.ping_ms ?? null, ok: s.ok })),
        linkSlots,
      )
    : primaryProbe
      ? normalizeSamples(
          (primaryProbe.bars ?? []).map((b) => ({ ms: b.ms, ok: b.ok })),
          linkSlots,
        )
      : Array.from({ length: linkSlots }, () => ({ pct: 18, ok: true, tip: "无数据" }))

  const phEnabled = probePlaceholder?.probe_placeholder_enabled ?? true
  const phTitle = probePlaceholder?.probe_placeholder_title?.trim() || "OpenAI 响应"
  const phLabel = probePlaceholder?.probe_placeholder_label?.trim() || "关闭"
  const phTone = PLACEHOLDER_RGB[probePlaceholder?.probe_placeholder_color || "red"] ?? {
    hex: skin.offHex,
    rgb: skin.offRgb,
  }
  const showRow2 = Boolean(secondaryProbe) || phEnabled
  const row2Active = Boolean(secondaryProbe && secondaryProbe.latest_ms != null && secondaryProbe.latest_ms >= 0)
  const row2Name = secondaryProbe?.name || phTitle
  const row2MsText = row2Active ? `${secondaryProbe!.latest_ms} ms` : ""
  const row2RightText = row2Active ? `请求失败率 ${(secondaryProbe!.fail_rate ?? 0).toFixed(1)}%` : phLabel
  const row2Slots = Math.max(12, Math.min(36, probeStripBars))
  const row2Samples: BarSample[] = secondaryProbe
    ? normalizeSamples(
        (secondaryProbe.bars ?? []).map((b) => ({ ms: b.ms, ok: b.ok })),
        row2Slots,
      )
    : Array.from({ length: row2Slots }, (_, i) => ({
        pct: 22 + (i % 3) * 8,
        ok: true,
        tip: phLabel,
      }))
  const row2Rgb = row2Active ? skin.okRgb : phTone.rgb
  const row2Hex = row2Active ? skin.okHex : phTone.hex

  const slaSlots = Math.max(12, Math.min(36, slaStripBars))
  const slaVal = node.sla_30d ?? (node.online ? 100 : 0)
  const slaSamples = buildSlaSamples(node.uptime_bars ?? undefined, slaSlots, slaVal)

  const renderTripleTelemetry = () => {
    const mode = skin.telMode
    const renderG1 = () => {
      if (mode === "m1") return <StudioNeedles samples={row1Samples} rgbTop={skin.barTopRgb} rgbBot={skin.barBotRgb} glowRgb={skin.glowRgb} height={32} widthPx={3} sharp={skin.sharp} />
      if (mode === "m2") return <StudioNeedles samples={row1Samples} rgbTop={skin.barTopRgb} rgbBot={skin.barBotRgb} glowRgb={skin.glowRgb} height={34} widthPx={2.8} sharp={skin.sharp} />
      if (mode === "m4") return <StudioBoldBars samples={row1Samples} rgbTop={skin.barTopRgb} rgbBot={skin.barBotRgb} glowRgb={skin.glowRgb} height={28} sharp={skin.sharp} />
      if (mode === "m5") return <StudioSparkline samples={row1Samples} strokeHex={skin.accent} fillRgb={skin.barTopRgb} height={28} />
      return <StudioNeedles samples={row1Samples} rgbTop={skin.barTopRgb} rgbBot={skin.barBotRgb} glowRgb={skin.glowRgb} height={32} widthPx={3.2} sharp />
    }
    const renderG2 = () => {
      if (mode === "m2") return <StudioNeedles samples={row2Samples} rgbTop={row2Rgb} rgbBot={row2Rgb} glowRgb={row2Active ? row2Rgb : null} height={18} widthPx={2.6} sharp={skin.sharp} />
      if (mode === "m5") return <StudioNeedles samples={row2Samples} rgbTop={row2Rgb} rgbBot={row2Rgb} glowRgb={null} height={18} widthPx={2.5} sharp={skin.sharp} />
      if (mode === "m7") return <StudioBoldBars samples={row2Samples} rgbTop={row2Rgb} rgbBot={row2Rgb} glowRgb={null} height={15} sharp />
      return <StudioCapsules samples={row2Samples} rgb={row2Rgb} height={10} sharp={skin.sharp} ramp={row2Active} />
    }
    const renderG3 = () => {
      if (mode === "m1" || mode === "m5") return <StudioRulerTicks samples={slaSamples} rgb={skin.slaRgb} height={13} />
      if (mode === "m2") return <StudioNeedles samples={slaSamples} rgbTop={skin.slaRgb} rgbBot={skin.slaRgb} glowRgb={skin.slaRgb} height={15} widthPx={2.5} sharp={skin.sharp} />
      if (mode === "m7") return <StudioCapsules samples={slaSamples} rgb={skin.slaRgb} height={9} sharp ramp />
      return <StudioCapsules samples={slaSamples} rgb={skin.slaRgb} height={10} sharp={skin.sharp} ramp />
    }

    return (
      <div
        className="flex flex-col gap-2"
        onPointerEnter={(e) => {
          if (e.pointerType === "mouse") onHoverLeave?.()
        }}
      >
        {row1HasData && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-[10.5px]">
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  className="size-[6px] shrink-0 rounded-full"
                  style={{ backgroundColor: skin.accent, boxShadow: `0 0 6px ${skin.accent}` }}
                />
                <span className="truncate font-semibold" style={{ color: skin.fg }} title={row1Name}>
                  {row1Name}
                </span>
                <span className="tnum shrink-0 font-bold" style={{ color: skin.accent }}>
                  {row1MsText}
                </span>
              </span>
              <span className="tnum shrink-0 text-[10px]" style={{ color: skin.okHex }}>
                {row1LossText}
              </span>
            </div>
            {renderG1()}
          </div>
        )}

        {showRow2 && (
          <div
            className="flex flex-col gap-1.5"
            style={row1HasData ? { paddingTop: "7px", borderTop: `1px solid ${skin.rowBorder}` } : undefined}
          >
            <div className="flex items-center justify-between gap-2 text-[10.5px]">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="size-[6px] shrink-0 rounded-full" style={{ backgroundColor: row2Hex }} />
                <span className="truncate font-semibold" style={{ color: skin.fg }} title={row2Name}>
                  {row2Name}
                </span>
                {row2MsText && (
                  <span className="tnum shrink-0 font-bold" style={{ color: row2Hex }}>
                    {row2MsText}
                  </span>
                )}
              </span>
              {row2Active ? (
                <span className="tnum shrink-0 text-[10px]" style={{ color: skin.okHex }}>
                  {row2RightText}
                </span>
              ) : (
                <span
                  className="tnum shrink-0 px-2 py-px text-[9.5px] font-bold"
                  style={{
                    borderRadius: skin.sharp ? "3px" : "999px",
                    backgroundColor: `rgba(${row2Rgb},0.14)`,
                    color: row2Hex,
                    border: `1px solid rgba(${row2Rgb},0.3)`,
                  }}
                >
                  {row2RightText}
                </span>
              )}
            </div>
            {renderG2()}
          </div>
        )}

        {showSla && (
          <div
            className="flex flex-col gap-1.5"
            style={
              row1HasData || showRow2
                ? { paddingTop: "7px", borderTop: `1px solid ${skin.rowBorder}` }
                : undefined
            }
          >
            <div className="flex items-center justify-between gap-2 text-[10.5px]">
              <span className="flex items-center gap-1.5">
                <span className="size-[6px] shrink-0 rounded-full" style={{ backgroundColor: skin.slaHex }} />
                <span className="font-semibold" style={{ color: skin.fg }}>
                  30 天在线率
                </span>
              </span>
              <span className="tnum font-bold" style={{ color: skin.slaHex }}>
                {slaVal.toFixed(2)}%
              </span>
            </div>
            {renderG3()}
          </div>
        )}
      </div>
    )
  }

  const shareBtn = (
    <button
      type="button"
      title="生成节点卡片分享"
      aria-label="分享节点"
      onClick={(e) => {
        e.stopPropagation()
        onShare(node)
      }}
      className="inline-flex size-6 items-center justify-center rounded-md opacity-0 transition-opacity group-hover:opacity-80 hover:!opacity-100"
      style={{ color: skin.muted }}
    >
      <IconShare className="size-3.5" />
    </button>
  )

  const billingRow = showBilling ? (
    <div
      className="tnum mt-auto flex items-center justify-between gap-2 pt-2 text-[10px]"
      style={{ borderTop: `1px solid ${skin.rowBorder}` }}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {priceTag && (
          <span
            className="px-1.5 py-0.5"
            style={{
              borderRadius: skin.sharp ? "3px" : "6px",
              backgroundColor: skin.subBg,
              color: skin.muted,
            }}
          >
            {priceTag}
          </span>
        )}
        {remTag && (
          <span
            className="px-1.5 py-0.5 font-bold"
            style={{
              borderRadius: skin.sharp ? "3px" : "6px",
              backgroundColor: `rgba(${skin.okRgb},0.13)`,
              color: skin.okHex,
            }}
          >
            {remTag}
          </span>
        )}
      </div>
      <span
        className="shrink-0 px-1.5 py-0.5"
        style={{
          borderRadius: skin.sharp ? "3px" : "6px",
          backgroundColor: skin.subBg,
          color: skin.fg,
        }}
      >
        {expiryTag}
      </span>
    </div>
  ) : null

  const offlineOverlay = isDown ? (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <span
        className="rounded-full px-3 py-1 text-xs font-semibold"
        style={{
          backgroundColor: skin.dark ? "rgba(0,0,0,0.75)" : "rgba(255,255,255,0.88)",
          color: inMaint ? "#38bdf8" : skin.offHex,
          border: `1px solid ${inMaint ? "rgba(56,189,248,0.4)" : `rgba(${skin.offRgb},0.4)`}`,
        }}
      >
        {inMaint ? muteRemainingText(node.mute_until) : "节点离线"}
      </span>
    </div>
  ) : null

  const cardRadius = skin.arch === "linear-cell" ? "0px" : skin.sharp ? "6px" : skin.glass ? "22px" : "16px"
  const cardStyle: Record<string, string | undefined> = {
    background: skin.cardBg,
    color: skin.fg,
    border: skin.arch === "linear-cell" ? "none" : `1px solid ${skin.border}`,
    borderTopColor: skin.topHighlight ?? undefined,
    borderRadius: cardRadius,
    backdropFilter: skin.glass ? "blur(22px)" : undefined,
    WebkitBackdropFilter: skin.glass ? "blur(22px)" : undefined,
    borderLeft: skin.arch === "noc-rail" ? `3px solid ${skin.accent}` : undefined,
    boxShadow:
      skin.arch === "linear-cell"
        ? "none"
        : skin.dark
          ? "0 12px 30px rgba(0,0,0,0.36)"
          : "0 6px 20px rgba(15,23,42,0.055)",
  }

  const interactiveProps = {
    role: "button" as const,
    tabIndex: 0,
    onPointerEnter: (e: PointerEvent) => {
      onWarmDetail()
      if (e.pointerType === "mouse" && onHoverEnter) {
        onHoverEnter(node, (e.currentTarget as HTMLElement).getBoundingClientRect())
      }
    },
    onPointerLeave: (e: PointerEvent) => {
      if (e.pointerType === "mouse" && onHoverLeave) onHoverLeave()
    },
    onClick: () => {
      onHoverLeave?.()
      onOpen(node.id)
    },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault()
        onOpen(node.id)
      }
    },
  }

  const routeUnlockBlock =
    m && (showCardRoutes || showCardUnlocks) ? (
      <RouteUnlockPills
        routes={showCardRoutes ? m.routes : undefined}
        unlocks={showCardUnlocks ? m.unlocks : undefined}
        compact
      />
    ) : null

  // ===== 1. blade-wide (#29) =====
  if (skin.arch === "blade-wide") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-3 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <CountryFlag code={node.country} />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h3 className="truncate text-[15px] font-bold tracking-tight" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
                {m?.temp && <TempBadge temp={m.temp} />}
              </div>
              <div className="tnum flex items-center gap-1.5 text-[10.5px]" style={{ color: skin.muted }}>
                <span>{node.os ? distroShort(node.os) : "等待上报"}</span>
                {node.virt && node.virt !== "none" && <span>· {node.virt.toUpperCase()}</span>}
                <span>· {node.cpu_cores}C</span>
                <EdgeTelemetryPills node={node} />
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span
              className="tnum inline-flex items-center gap-1.5 px-2.5 py-0.5 text-[10.5px] font-semibold"
              style={{
                borderRadius: skin.sharp ? "4px" : "999px",
                backgroundColor: `rgba(${statusRgb},0.13)`,
                color: statusColor,
                border: `1px solid rgba(${statusRgb},0.3)`,
              }}
            >
              <span className="size-1.5 rounded-full" style={{ backgroundColor: statusColor }} />
              {uptimeText}
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div className={cn("grid grid-cols-1 gap-4 md:grid-cols-[1fr_1.42fr]", isDown && "opacity-35 blur-[2px]")}>
          <div
            className="flex flex-col justify-between gap-2.5 p-3"
            style={{
              backgroundColor: skin.subBg,
              border: `1px solid ${skin.rowBorder}`,
              borderRadius: skin.sharp ? "4px" : "12px",
            }}
          >
            <div>
              <div className="flex justify-between text-[10px]" style={{ color: skin.muted }}>
                <span>{node.traffic_limit > 0 ? "月流量余量" : "算力余量"}</span>
                <span className="tnum">{node.traffic_limit > 0 ? resetBadge : `${node.cpu_cores} 核`}</span>
              </div>
              <div className="tnum mt-1 text-[26px] font-extrabold leading-none" style={{ color: skin.fg }}>
                {remainPct !== null ? `${remainPct}%` : "—"}
              </div>
              <div className="mt-2 h-[5px] w-full overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                <div
                  className="h-full transition-all duration-300"
                  style={{
                    width: `${Math.max(4, remainPct ?? 0)}%`,
                    backgroundColor: skin.accent,
                    boxShadow: `0 0 8px ${skin.accent}`,
                  }}
                />
              </div>
            </div>
            <div className="tnum grid grid-cols-3 gap-2">
              <div>
                <div className="text-[9.5px]" style={{ color: skin.muted }}>CPU</div>
                <div className="text-[13px] font-bold">{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</div>
              </div>
              <div>
                <div className="text-[9.5px]" style={{ color: skin.muted }}>内存</div>
                <div className="text-[13px] font-bold">{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</div>
              </div>
              <div>
                <div className="text-[9.5px]" style={{ color: skin.muted }}>磁盘</div>
                <div className="text-[13px] font-bold">{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</div>
              </div>
            </div>
            <div
              className="tnum flex items-center justify-between pt-1.5 text-[10.5px]"
              style={{ borderTop: `1px solid ${skin.rowBorder}` }}
            >
              <span style={{ color: skin.okHex }}>↓ {m ? rate(m.net_rx) : "—"}</span>
              <span style={{ color: skin.accent }}>↑ {m ? rate(m.net_tx) : "—"}</span>
            </div>
          </div>

          <div className="flex flex-col justify-center">{renderTripleTelemetry()}</div>
        </div>

        {billingRow}
        {offlineOverlay}
      </article>
    )
  }

  // ===== 2. noc-rail (#15, #81, #82) =====
  if (skin.arch === "noc-rail") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 items-center gap-4 p-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5 lg:grid-cols-[1.05fr_1.05fr_1.55fr]"
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <CountryFlag code={node.country} />
              <h3 className="truncate text-[14.5px] font-bold" style={{ color: skin.fg }}>
                {node.name}
              </h3>
              <span
                className="tnum shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                style={{ backgroundColor: `rgba(${statusRgb},0.14)`, color: statusColor }}
              >
                ● {uptimeText}
              </span>
            </div>
            {shareBtn}
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div className="tnum flex flex-wrap items-center gap-2 text-[10.5px]" style={{ color: skin.muted }}>
            <span>{node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C</span>
            {priceTag && <span>{priceTag}</span>}
            {remTag && <strong style={{ color: skin.okHex }}>{remTag}</strong>}
            {showBilling && <span>{expiryTag}</span>}
          </div>
        </div>

        <div className={cn("tnum flex flex-col gap-1.5", isDown && "opacity-35 blur-[2px]")}>
          {(
            [
              ["CPU", cpuPct, skin.okHex],
              ["MEM", memUsedPct, skin.accent],
              ["DSK", diskPct, "#a78bfa"],
              ["REM", remainPct, skin.accent],
            ] as [string, number | null, string][]
          ).map(([k, v, c]) => (
            <div key={k} className="grid grid-cols-[32px_1fr_36px] items-center gap-2 text-[10.5px]">
              <span style={{ color: skin.muted }}>{k}</span>
              <div className="h-[5px] overflow-hidden rounded-sm" style={{ backgroundColor: skin.trackBg }}>
                <div className="h-full" style={{ width: `${Math.max(3, v ?? 0)}%`, backgroundColor: c }} />
              </div>
              <span className="text-right font-bold">{v !== null ? `${Math.round(v)}%` : "—"}</span>
            </div>
          ))}
          <div className="flex items-center justify-between pt-0.5 text-[10.5px]" style={{ color: skin.muted }}>
            <span>↓ {m ? rate(m.net_rx) : "—"} / ↑ {m ? rate(m.net_tx) : "—"}</span>
            <span>月 {compactBytes(mUsed, base)}</span>
          </div>
        </div>

        <div
          className={cn("min-w-0 lg:border-l lg:pl-4", isDown && "opacity-35 blur-[2px]")}
          style={{ borderColor: skin.rowBorder }}
        >
          {renderTripleTelemetry()}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // ===== 3. sonar-dual (#80, #97) =====
  if (skin.arch === "sonar-dual") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 gap-4 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5 md:grid-cols-[0.9fr_1.35fr]"
      >
        <div className="flex min-w-0 flex-col justify-between gap-2.5">
          <div>
            <div className="flex items-center justify-between gap-1">
              <div className="flex min-w-0 items-center gap-2">
                <CountryFlag code={node.country} />
                <h3 className="truncate text-[14.5px] font-bold" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {shareBtn}
                <span className="tnum text-[10px] font-semibold" style={{ color: statusColor }}>
                  ● {uptimeText}
                </span>
              </div>
            </div>
            <div className="tnum mt-0.5 text-[10px]" style={{ color: skin.muted }}>
              {node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C
            </div>
            <div className="mt-1">
              <RemarkPills node={node} />
              {routeUnlockBlock}
            </div>
          </div>

          <div
            className={cn("grid h-[78px] grid-cols-4 items-end gap-1.5 p-2", isDown && "opacity-35 blur-[2px]")}
            style={{
              backgroundColor: skin.subBg,
              border: `1px solid ${skin.rowBorder}`,
              borderRadius: skin.sharp ? "4px" : "11px",
            }}
          >
            {(
              [
                ["CPU", cpuPct, skin.accent],
                ["MEM", memUsedPct, skin.okHex],
                ["DSK", diskPct, "#818cf8"],
                ["REM", remainPct, skin.accent],
              ] as [string, number | null, string][]
            ).map(([k, v, c]) => (
              <div key={k} className="flex h-full flex-col items-center justify-end gap-1">
                <span className="tnum text-[9px] font-bold">{v !== null ? `${Math.round(v)}%` : "—"}</span>
                <div
                  style={{
                    width: "14px",
                    height: `${Math.max(8, Math.round((v ?? 0) * 0.4))}px`,
                    borderRadius: skin.sharp ? "2px" : "4px 4px 2px 2px",
                    backgroundColor: c,
                  }}
                />
                <span className="tnum text-[8.5px]" style={{ color: skin.muted }}>
                  {k}
                </span>
              </div>
            ))}
          </div>

          <div className="tnum flex items-center justify-between text-[10.5px]" style={{ color: skin.muted }}>
            <span>↓{m ? rate(m.net_rx) : "—"} / ↑{m ? rate(m.net_tx) : "—"}</span>
            {remTag && <strong style={{ color: skin.okHex }}>{remTag}</strong>}
          </div>
          {showBilling && (
            <div className="tnum flex items-center justify-between text-[10px]" style={{ color: skin.muted }}>
              <span>{priceTag ?? "免费/未设"}</span>
              <span>{expiryTag}</span>
            </div>
          )}
        </div>

        <div
          className={cn("flex min-w-0 flex-col justify-center md:border-l md:pl-4", isDown && "opacity-35 blur-[2px]")}
          style={{ borderColor: skin.rowBorder }}
        >
          {renderTripleTelemetry()}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // ===== 4. terminal-hud (#91, #92, #94) =====
  if (skin.arch === "terminal-hud") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-3.5 font-mono select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="flex items-center justify-between gap-2 pb-2"
          style={{ borderBottom: `1px dashed ${skin.border}` }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span style={{ color: skin.accent }}>&gt;</span>
            <CountryFlag code={node.country} />
            <h3 className="truncate text-[13px] font-bold" style={{ color: skin.fg }}>
              {node.name}
            </h3>
            <span className="text-[9.5px]" style={{ color: skin.muted }}>
              [{node.cpu_cores}C]
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span className="tnum text-[10px] font-semibold" style={{ color: statusColor }}>
              [{node.online ? `OK ${uptimeText}` : uptimeText}]
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div
          className={cn("tnum rounded-xs p-2 text-[10.5px] leading-relaxed", isDown && "opacity-35 blur-[2px]")}
          style={{ backgroundColor: skin.subBg, color: skin.fg }}
        >
          <div className="flex justify-between gap-2">
            <span>CPU {asciiProgress(cpuPct)} {cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</span>
            <span>MEM {asciiProgress(memUsedPct)} {memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span>DSK {asciiProgress(diskPct)} {diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</span>
            <span>REM {asciiProgress(remainPct)} {remainPct !== null ? `${Math.round(remainPct)}%` : "—"}</span>
          </div>
          <div className="mt-1 flex justify-between text-[10px]" style={{ color: skin.muted }}>
            <span>RX {m ? rate(m.net_rx) : "—"} · TX {m ? rate(m.net_tx) : "—"}</span>
            <span>MO {compactBytes(mUsed, base)}</span>
          </div>
        </div>

        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {billingRow}
        {offlineOverlay}
      </article>
    )
  }

  // ===== 5. linear-cell (#09, #51, #52) =====
  if (skin.arch === "linear-cell") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-4 select-none transition-colors duration-150"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <CountryFlag code={node.country} />
            <h3 className="truncate text-[13.5px] font-bold" style={{ color: skin.fg }}>
              {node.name}
            </h3>
            <span className="tnum text-[10px]" style={{ color: skin.muted }}>
              {node.cpu_cores}C
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span className="tnum text-[10.5px] font-medium" style={{ color: statusColor }}>
              {uptimeText}
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div className={cn("tnum flex flex-col gap-1.5", isDown && "opacity-35 blur-[2px]")}>
          {(
            [
              ["CPU", cpuPct, skin.accent],
              ["MEM", memUsedPct, skin.okHex],
              ["DSK", diskPct, "#94a3b8"],
              ["REM", remainPct, skin.accent],
            ] as [string, number | null, string][]
          ).map(([k, v, c]) => (
            <div key={k} className="grid grid-cols-[32px_1fr_34px] items-center gap-2 text-[10px]">
              <span style={{ color: skin.muted }}>{k}</span>
              <div className="h-[3.5px] overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                <div className="h-full rounded-full" style={{ width: `${Math.max(4, v ?? 0)}%`, backgroundColor: c }} />
              </div>
              <span className="text-right font-bold">{v !== null ? `${Math.round(v)}%` : "—"}</span>
            </div>
          ))}
          <div className="flex justify-between pt-0.5 text-[10px]" style={{ color: skin.muted }}>
            <span>↓ {m ? rate(m.net_rx) : "—"} · ↑ {m ? rate(m.net_tx) : "—"}</span>
            <span>月 {compactBytes(mUsed, base)}</span>
          </div>
        </div>

        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {billingRow}
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6. vision-glass (#61, #69) =====
  if (skin.arch === "vision-glass") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-3 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="flex size-8 shrink-0 items-center justify-center rounded-full"
              style={{ backgroundColor: skin.subBg }}
            >
              <CountryFlag code={node.country} />
            </span>
            <div className="min-w-0">
              <h3 className="truncate text-[14px] font-bold" style={{ color: skin.fg }}>
                {node.name}
              </h3>
              <div className="tnum truncate text-[10px]" style={{ color: skin.muted }}>
                {node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span
              className="tnum rounded-full px-2.5 py-0.5 text-[10px] font-semibold"
              style={{ backgroundColor: skin.subBg, border: `1px solid ${skin.border}`, color: skin.fg }}
            >
              {uptimeText}
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div className={cn("grid grid-cols-[1fr_1.15fr] gap-2", isDown && "opacity-35 blur-[2px]")}>
          <div className="rounded-[15px] p-2.5" style={{ backgroundColor: skin.subBg }}>
            <div className="text-[9.5px]" style={{ color: skin.muted }}>
              {node.traffic_limit > 0 ? "月流量余量" : "算力余量"}
            </div>
            <div className="tnum mt-0.5 text-[23px] font-extrabold leading-tight">
              {remainPct !== null ? `${remainPct}%` : "—"}
            </div>
            <div className="tnum text-[9.5px]" style={{ color: skin.muted }}>
              已用 {compactBytes(mUsed, base)}
            </div>
          </div>
          <div
            className="tnum flex flex-col justify-between rounded-[15px] p-2.5 text-[10.5px]"
            style={{ backgroundColor: skin.subBg }}
          >
            <div className="flex justify-between">
              <span style={{ color: skin.muted }}>CPU/MEM</span>
              <strong>
                {cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}/
                {memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}
              </strong>
            </div>
            <div className="flex justify-between">
              <span style={{ color: skin.muted }}>DISK</span>
              <strong>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong>
            </div>
            <div className="flex justify-between text-[10px]">
              <span style={{ color: skin.okHex }}>↓{m ? rate(m.net_rx) : "—"}</span>
              <span style={{ color: skin.accent }}>↑{m ? rate(m.net_tx) : "—"}</span>
            </div>
          </div>
        </div>

        <div
          className={cn("rounded-[15px] p-2.5", isDown && "opacity-35 blur-[2px]")}
          style={{ backgroundColor: skin.subBg, border: `1px solid ${skin.rowBorder}` }}
        >
          {renderTripleTelemetry()}
        </div>

        {billingRow}
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6b. braun-dial (#129) =====
  if (skin.arch === "braun-dial") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="flex items-center justify-between gap-2 pb-2"
          style={{ borderBottom: `1px solid ${skin.rowBorder}` }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <CountryFlag code={node.country} />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h3 className="truncate text-[14px] font-bold" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
                {m?.temp && <TempBadge temp={m.temp} />}
              </div>
              <div className="tnum text-[10px]" style={{ color: skin.muted }}>
                {node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span className="tnum text-[10px] font-semibold" style={{ color: statusColor }}>
              ● {uptimeText}
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div
          className={cn("grid grid-cols-4 gap-1.5 rounded-[11px] px-1 py-2", isDown && "opacity-35 blur-[2px]")}
          style={{ backgroundColor: skin.subBg }}
        >
          <StudioHalfArc pctVal={cpuPct} track={skin.trackBg} fill={skin.okHex} fg={skin.fg} label="CPU" />
          <StudioHalfArc pctVal={memUsedPct} track={skin.trackBg} fill={skin.accent} fg={skin.fg} label="MEM" />
          <StudioHalfArc pctVal={diskPct} track={skin.trackBg} fill="#a8a29e" fg={skin.fg} label="DSK" />
          <StudioHalfArc pctVal={remainPct} track={skin.trackBg} fill={skin.accent} fg={skin.fg} label="REM" />
        </div>

        <div className="tnum flex items-center justify-between text-[10.5px]" style={{ color: skin.muted }}>
          <span>↓ {m ? rate(m.net_rx) : "—"} · ↑ {m ? rate(m.net_tx) : "—"}</span>
          <span>月 {compactBytes(mUsed, base)}</span>
        </div>

        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {billingRow}
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6c. soft-arc (#201 frameless airy 4 half-arcs + smooth curve) =====
  if (skin.arch === "soft-arc") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <CountryFlag code={node.country} />
            <h3 className="truncate text-[14px] font-bold" style={{ color: skin.fg }}>
              {node.name}
            </h3>
            <span className="tnum text-[10px]" style={{ color: skin.muted }}>
              {node.cpu_cores}C
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span className="tnum text-[10px] font-semibold" style={{ color: statusColor }}>
              ● {uptimeText}
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div className={cn("grid grid-cols-4 gap-1 py-1", isDown && "opacity-35 blur-[2px]")}>
          <StudioHalfArc pctVal={cpuPct} track={skin.trackBg} fill={skin.okHex} fg={skin.fg} label="CPU" />
          <StudioHalfArc pctVal={memUsedPct} track={skin.trackBg} fill={skin.accent} fg={skin.fg} label="MEM" />
          <StudioHalfArc pctVal={diskPct} track={skin.trackBg} fill="#c9a86e" fg={skin.fg} label="DSK" />
          <StudioHalfArc pctVal={remainPct} track={skin.trackBg} fill={skin.okHex} fg={skin.fg} label="REM" />
        </div>

        <div
          className="tnum flex items-center justify-between py-1.5 text-[10px]"
          style={{
            color: skin.muted,
            borderTop: `1px solid ${skin.rowBorder}`,
            borderBottom: `1px solid ${skin.rowBorder}`,
          }}
        >
          <span>↓ {m ? rate(m.net_rx) : "—"} · ↑ {m ? rate(m.net_tx) : "—"}</span>
          <span>月 {compactBytes(mUsed, base)}</span>
        </div>

        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {billingRow}
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6d. compact-4col (#256 4-column one-screen overview) =====
  if (skin.arch === "compact-4col") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2 p-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <CountryFlag code={node.country} />
            <h3 className="truncate text-[13px] font-bold" style={{ color: skin.fg }}>
              {node.name}
            </h3>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {shareBtn}
            <span className="tnum text-[9.5px] font-semibold" style={{ color: statusColor }}>
              ● {uptimeText}
            </span>
          </div>
        </div>
        {routeUnlockBlock}

        <div
          className={cn(
            "tnum flex items-baseline justify-between gap-2 rounded-[9px] px-2.5 py-1.5",
            isDown && "opacity-35 blur-[2px]",
          )}
          style={{ backgroundColor: skin.subBg }}
        >
          <div className="flex items-baseline gap-1">
            <span className="text-[18px] font-bold leading-none" style={{ color: skin.fg }}>
              {remainPct !== null ? `${remainPct}%` : "—"}
            </span>
            <span className="text-[9.5px]" style={{ color: skin.muted }}>
              余量
            </span>
          </div>
          <div className="text-[10px]" style={{ color: skin.muted }}>
            C{cpuPct !== null ? Math.round(cpuPct) : "—"} M{memUsedPct !== null ? Math.round(memUsedPct) : "—"} D
            {diskPct !== null ? Math.round(diskPct) : "—"}
          </div>
        </div>

        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>

        <div
          className="tnum mt-auto flex items-center justify-between pt-1.5 text-[9.5px]"
          style={{ borderTop: `1px solid ${skin.rowBorder}`, color: skin.muted }}
        >
          <span>↓{m ? rate(m.net_rx) : "—"}</span>
          {showBilling && (
            <span className="font-semibold" style={{ color: skin.okHex }}>
              {remTag ?? priceTag ?? expiryTag}
            </span>
          )}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6e. two-tone-folder (#313 distinct tinted folder top cap + crisp body) =====
  if (skin.arch === "two-tone-folder") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col overflow-hidden select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="flex items-center justify-between gap-2 px-4 py-2.5"
          style={{ backgroundColor: skin.subBg, borderBottom: `1px solid ${skin.rowBorder}` }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <CountryFlag code={node.country} />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h3 className="truncate text-[14px] font-bold" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
                {m?.temp && <TempBadge temp={m.temp} />}
              </div>
              <div className="tnum text-[10px]" style={{ color: skin.muted }}>
                {node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span
              className="tnum rounded-full px-2 py-0.5 text-[10px] font-semibold"
              style={{ backgroundColor: skin.cardBg, color: statusColor, border: `1px solid ${skin.rowBorder}` }}
            >
              ● {uptimeText}
            </span>
          </div>
        </div>

        <div className="flex flex-1 flex-col gap-2.5 p-4">
          <RemarkPills node={node} />
          {routeUnlockBlock}

          <div className={cn("tnum grid grid-cols-4 gap-1.5", isDown && "opacity-35 blur-[2px]")}>
            {(
              [
                ["CPU", cpuPct, skin.okHex],
                ["内存", memUsedPct, skin.accent],
                ["磁盘", diskPct, "#0d9488"],
                ["余量", remainPct, skin.okHex],
              ] as [string, number | null, string][]
            ).map(([k, v, c]) => (
              <div key={k} className="rounded-[9px] px-2 py-1.5" style={{ backgroundColor: skin.subBg }}>
                <div className="text-[9.5px]" style={{ color: skin.muted }}>{k}</div>
                <div className="mt-0.5 text-[13px] font-bold" style={{ color: skin.fg }}>
                  {v !== null ? `${Math.round(v)}%` : "—"}
                </div>
                <div className="mt-1 h-[3.5px] overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                  <div className="h-full rounded-full" style={{ width: `${Math.max(4, v ?? 0)}%`, backgroundColor: c }} />
                </div>
              </div>
            ))}
          </div>

          <div className="tnum flex items-center justify-between text-[10.5px]" style={{ color: skin.muted }}>
            <span>↓ {m ? rate(m.net_rx) : "—"} · ↑ {m ? rate(m.net_tx) : "—"}</span>
            <span>月 {compactBytes(mUsed, base)}</span>
          </div>

          <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
          {billingRow}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6f. segmented-16 (#317 16-segment precision engineering ticks) =====
  if (skin.arch === "segmented-16") {
    const renderSeg16 = (val: number | null, color: string) => {
      const filled = val === null ? 0 : Math.round((Math.min(100, Math.max(0, val)) / 100) * 16)
      return (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(16, minmax(0, 1fr))", gap: "2px" }}>
          {Array.from({ length: 16 }, (_, idx) => (
            <span
              key={idx}
              className="h-[7px]"
              style={{
                borderRadius: "1px",
                backgroundColor: idx < filled ? color : skin.trackBg,
                opacity: idx < filled ? 0.55 + (idx / 16) * 0.45 : 1,
              }}
            />
          ))}
        </div>
      )
    }
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderTopWidth: skin.topHighlight ? "2px" : "1px" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="flex items-center justify-between gap-2 pb-2"
          style={{ borderBottom: `1px solid ${skin.rowBorder}` }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <CountryFlag code={node.country} />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h3 className="truncate text-[14px] font-bold tracking-tight" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
                {m?.temp && <TempBadge temp={m.temp} />}
              </div>
              <div className="tnum text-[10px]" style={{ color: skin.muted }}>
                {node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C · 月 {compactBytes(mUsed, base)}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span className="tnum text-[10px] font-bold" style={{ color: statusColor }}>
              ● {uptimeText}
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div className={cn("tnum flex flex-col gap-2", isDown && "opacity-35 blur-[2px]")}>
          {(
            [
              ["CPU", cpuPct, skin.okHex],
              ["MEM", memUsedPct, skin.accent],
              ["DSK", diskPct, "#0284c7"],
              ["REM", remainPct, skin.accent],
            ] as [string, number | null, string][]
          ).map(([k, v, c]) => (
            <div key={k} className="grid grid-cols-[30px_1fr_34px] items-center gap-2 text-[10px]">
              <span className="font-semibold" style={{ color: skin.muted }}>{k}</span>
              {renderSeg16(v, c)}
              <span className="text-right font-bold" style={{ color: skin.fg }}>
                {v !== null ? `${Math.round(v)}%` : "—"}
              </span>
            </div>
          ))}
        </div>

        <div
          className="tnum flex items-center justify-between py-1 text-[10px]"
          style={{ borderTop: `1px solid ${skin.rowBorder}`, color: skin.muted }}
        >
          <span>↓ {m ? rate(m.net_rx) : "—"}</span>
          <span>↑ {m ? rate(m.net_tx) : "—"}</span>
        </div>

        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {billingRow}
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6g. raycast-2col (#356 airy titanium 2-column horizontal split card) =====
  if (skin.arch === "raycast-2col") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 gap-4 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5 md:grid-cols-[0.95fr_1.25fr]"
      >
        <div className="flex min-w-0 flex-col justify-between gap-2.5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <CountryFlag code={node.country} />
                <h3 className="truncate text-[14.5px] font-bold tracking-tight" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {shareBtn}
                <span className="tnum text-[10px] font-semibold" style={{ color: statusColor }}>
                  ● {uptimeText}
                </span>
              </div>
            </div>
            <div className="tnum mt-0.5 text-[10px]" style={{ color: skin.muted }}>
              {node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C
            </div>
            <div className="mt-1">
              <RemarkPills node={node} />
              {routeUnlockBlock}
            </div>
          </div>

          <div
            className={cn("tnum rounded-[11px] p-2.5", isDown && "opacity-35 blur-[2px]")}
            style={{ backgroundColor: skin.subBg, border: `1px solid ${skin.rowBorder}` }}
          >
            <div className="flex items-baseline justify-between">
              <span className="text-[10px]" style={{ color: skin.muted }}>
                {node.traffic_limit > 0 ? "月流量余量" : "可用余量"}
              </span>
              <span className="text-[20px] font-bold leading-none" style={{ color: skin.fg }}>
                {remainPct !== null ? `${remainPct}%` : "—"}
              </span>
            </div>
            <div className="mt-2 grid grid-cols-3 gap-2 text-[10px]">
              <div>
                <span style={{ color: skin.muted }}>CPU </span>
                <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong>
              </div>
              <div>
                <span style={{ color: skin.muted }}>MEM </span>
                <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong>
              </div>
              <div>
                <span style={{ color: skin.muted }}>DSK </span>
                <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong>
              </div>
            </div>
            <div className="mt-1.5 flex items-center justify-between pt-1.5 text-[10px]" style={{ borderTop: `1px solid ${skin.rowBorder}`, color: skin.muted }}>
              <span style={{ color: skin.okHex }}>↓ {m ? rate(m.net_rx) : "—"}</span>
              <span>↑ {m ? rate(m.net_tx) : "—"}</span>
              <span>月 {compactBytes(mUsed, base)}</span>
            </div>
          </div>

          {billingRow}
        </div>

        <div
          className={cn("flex min-w-0 flex-col justify-center md:border-l md:pl-4", isDown && "opacity-35 blur-[2px]")}
          style={{ borderColor: skin.rowBorder }}
        >
          {renderTripleTelemetry()}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6h. tailscale-wide (#374 & #396 breathable single-column full-width row) =====
  if (skin.arch === "tailscale-wide") {
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 items-center gap-4 px-5 py-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5 lg:grid-cols-[1.1fr_1.15fr_1.45fr]"
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <CountryFlag code={node.country} />
              <h3 className="truncate text-[15px] font-bold tracking-tight" style={{ color: skin.fg }}>
                {node.name}
              </h3>
              <span
                className="tnum shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                style={{ backgroundColor: `rgba(${statusRgb},0.13)`, color: statusColor }}
              >
                ● {uptimeText}
              </span>
            </div>
            {shareBtn}
          </div>
          <div className="tnum flex flex-wrap items-center gap-2 text-[10.5px]" style={{ color: skin.muted }}>
            <span>{node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C</span>
            {priceTag && <span>{priceTag}</span>}
            {remTag && <strong style={{ color: skin.okHex }}>{remTag}</strong>}
            {showBilling && <span>{expiryTag}</span>}
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
        </div>

        <div className={cn("tnum flex flex-col gap-2", isDown && "opacity-35 blur-[2px]")}>
          <div className="grid grid-cols-4 gap-2">
            {(
              [
                ["CPU", cpuPct, skin.okHex],
                ["MEM", memUsedPct, skin.accent],
                ["DSK", diskPct, "#94a3b8"],
                ["REM", remainPct, skin.accent],
              ] as [string, number | null, string][]
            ).map(([k, v, c]) => (
              <div
                key={k}
                className="px-2 py-1.5"
                style={{
                  backgroundColor: skin.subBg,
                  borderRadius: skin.sharp ? "3px" : "8px",
                  border: `1px solid ${skin.rowBorder}`,
                }}
              >
                <div className="text-[9.5px]" style={{ color: skin.muted }}>{k}</div>
                <div className="mt-0.5 text-[13px] font-bold" style={{ color: skin.fg }}>
                  {v !== null ? `${Math.round(v)}%` : "—"}
                </div>
                <div className="mt-1 h-[3px] overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                  <div className="h-full" style={{ width: `${Math.max(4, v ?? 0)}%`, backgroundColor: c }} />
                </div>
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between text-[10.5px]" style={{ color: skin.muted }}>
            <span>↓ {m ? rate(m.net_rx) : "—"} · ↑ {m ? rate(m.net_tx) : "—"}</span>
            <span>月用 {compactBytes(mUsed, base)}</span>
          </div>
        </div>

        <div
          className={cn("min-w-0 lg:border-l lg:pl-4", isDown && "opacity-35 blur-[2px]")}
          style={{ borderColor: skin.rowBorder }}
        >
          {renderTripleTelemetry()}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6i. porcelain-rings-grad (#401 luminous aurora porcelain card with gradient top bar + gradient rings) =====
  if (skin.arch === "porcelain-rings-grad") {
    const gradBar = `linear-gradient(90deg, rgb(${skin.barTopRgb}) 0%, rgb(${skin.barBotRgb}) 100%)`
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 overflow-hidden p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[2.5px]" style={{ background: gradBar }} />
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <CountryFlag code={node.country} />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h3 className="truncate text-[14px] font-bold" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
                {m?.temp && <TempBadge temp={m.temp} />}
              </div>
              <div className="tnum text-[10px]" style={{ color: skin.muted }}>
                {node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C · 月 {compactBytes(mUsed, base)}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span
              className="tnum inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-semibold"
              style={{
                backgroundColor: `rgba(${statusRgb},0.12)`,
                color: statusColor,
                border: `1px solid rgba(${statusRgb},0.25)`,
              }}
            >
              ● {uptimeText}
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div
          className={cn("grid grid-cols-4 gap-1.5 rounded-[12px] px-1 py-2", isDown && "opacity-35 blur-[2px]")}
          style={{ backgroundColor: skin.subBg, border: `1px solid ${skin.rowBorder}` }}
        >
          <StudioRing pctVal={cpuPct} track={skin.trackBg} fill={skin.okHex} fg={skin.fg} label="CPU" />
          <StudioRing pctVal={memUsedPct} track={skin.trackBg} fill={skin.accent} fg={skin.fg} label="内存" />
          <StudioRing pctVal={diskPct} track={skin.trackBg} fill={`rgb(${skin.barBotRgb})`} fg={skin.fg} label="磁盘" />
          <StudioRing pctVal={remainPct} track={skin.trackBg} fill={skin.okHex} fg={skin.fg} label="余量" />
        </div>

        <div className="tnum flex items-center justify-between text-[10.5px]" style={{ color: skin.muted }}>
          <span>
            <strong style={{ color: skin.okHex }}>↓</strong> {m ? rate(m.net_rx) : "—"} ·{" "}
            <strong style={{ color: skin.accent }}>↑</strong> {m ? rate(m.net_tx) : "—"}
          </span>
          <span
            className="font-extrabold"
            style={{
              backgroundImage: gradBar,
              WebkitBackgroundClip: "text",
              backgroundClip: "text",
              color: "transparent",
            }}
          >
            余量 {remainPct !== null ? `${remainPct}%` : "—"}
          </span>
        </div>

        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {billingRow}
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6j. quad-aurora (#437 4-column luminous one-screen overview with top gradient bar & gradient hero %) =====
  if (skin.arch === "quad-aurora") {
    const gradBar = `linear-gradient(90deg, rgb(${skin.barTopRgb}) 0%, rgb(${skin.barBotRgb}) 100%)`
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2 overflow-hidden p-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[2.5px]" style={{ background: gradBar }} />
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <CountryFlag code={node.country} />
            <h3 className="truncate text-[13px] font-bold" style={{ color: skin.fg }}>
              {node.name}
            </h3>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {shareBtn}
            <span className="tnum text-[9.5px] font-semibold" style={{ color: statusColor }}>
              ● {uptimeText}
            </span>
          </div>
        </div>
        {routeUnlockBlock}

        <div
          className={cn(
            "tnum flex items-center justify-between gap-2 rounded-[10px] px-2.5 py-2",
            isDown && "opacity-35 blur-[2px]",
          )}
          style={{ backgroundColor: skin.subBg, border: `1px solid ${skin.rowBorder}` }}
        >
          <div>
            <div className="text-[9px]" style={{ color: skin.muted }}>
              流量余量
            </div>
            <div
              className="text-[19px] font-extrabold leading-none"
              style={{
                backgroundImage: gradBar,
                WebkitBackgroundClip: "text",
                backgroundClip: "text",
                color: "transparent",
              }}
            >
              {remainPct !== null ? `${remainPct}%` : "—"}
            </div>
          </div>
          <div className="text-right text-[10px] leading-snug" style={{ color: skin.muted }}>
            <div>
              C <strong style={{ color: skin.fg }}>{cpuPct !== null ? Math.round(cpuPct) : "—"}%</strong> · M{" "}
              <strong style={{ color: skin.fg }}>{memUsedPct !== null ? Math.round(memUsedPct) : "—"}%</strong>
            </div>
            <div>
              D <strong style={{ color: skin.fg }}>{diskPct !== null ? Math.round(diskPct) : "—"}%</strong> ·{" "}
              {compactBytes(mUsed, base)}
            </div>
          </div>
        </div>

        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>

        <div
          className="tnum mt-auto flex items-center justify-between pt-1.5 text-[9.5px]"
          style={{ borderTop: `1px solid ${skin.rowBorder}`, color: skin.muted }}
        >
          <span>↓{m ? rate(m.net_rx) : "—"}</span>
          {showBilling && (
            <span className="font-semibold" style={{ color: skin.okHex }}>
              {remTag ?? priceTag ?? expiryTag}
            </span>
          )}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6k. float-header (#475 breathable dark titanium card with floating pill header) =====
  if (skin.arch === "float-header") {
    const gradBar = `linear-gradient(90deg, rgba(${skin.barTopRgb},0.16) 0%, rgba(${skin.barBotRgb},0.06) 100%)`
    const gradText = `linear-gradient(135deg, #ffffff 0%, rgb(${skin.barTopRgb}) 100%)`
    return (
      <article
        {...interactiveProps}
        style={cardStyle}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="flex items-center justify-between gap-2 rounded-full px-3 py-1.5"
          style={{ background: gradBar, border: `1px solid ${skin.rowBorder}` }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <CountryFlag code={node.country} />
            <h3 className="truncate text-[13.5px] font-bold" style={{ color: skin.fg }}>
              {node.name}
            </h3>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span className="tnum text-[10px] font-semibold" style={{ color: statusColor }}>
              ● {uptimeText}
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div className={cn("tnum grid grid-cols-4 gap-1.5 text-center", isDown && "opacity-35 blur-[2px]")}>
          {(
            [
              ["CPU", cpuPct, false],
              ["MEM", memUsedPct, false],
              ["DSK", diskPct, false],
              ["REM", remainPct, true],
            ] as [string, number | null, boolean][]
          ).map(([k, v, hi]) => (
            <div key={k} className="rounded-[10px] px-1.5 py-2" style={{ backgroundColor: skin.subBg }}>
              <div className="text-[9px]" style={{ color: skin.muted }}>
                {k}
              </div>
              <div
                className="mt-0.5 text-[13.5px] font-extrabold"
                style={
                  hi
                    ? {
                        backgroundImage: gradText,
                        WebkitBackgroundClip: "text",
                        backgroundClip: "text",
                        color: "transparent",
                      }
                    : { color: skin.fg }
                }
              >
                {v !== null ? `${Math.round(v)}%` : "—"}
              </div>
            </div>
          ))}
        </div>

        <div className="tnum flex items-center justify-between px-0.5 text-[10px]" style={{ color: skin.muted }}>
          <span>↓ {m ? rate(m.net_rx) : "—"} · ↑ {m ? rate(m.net_tx) : "—"}</span>
          <span>月 {compactBytes(mUsed, base)}</span>
        </div>

        <div className={cn("px-0.5", isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        <div className="mt-auto px-0.5">{billingRow}</div>
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6l. Atelier Polished Architectures (#506, #516-#520, #537, #547, #556, #567/#570, #587) =====
  const isoCode = (node.country || "GL").toUpperCase().slice(0, 2)
  const etchedIso = (
    <span
      className="tnum shrink-0 rounded-[4px] px-1.5 py-0.5 text-[9.5px] font-bold tracking-wider"
      style={{
        backgroundColor: "rgba(255,255,255,0.06)",
        border: "1px solid rgba(255,255,255,0.14)",
        color: skin.fg,
      }}
    >
      {isoCode}
    </span>
  )
  const gradPrimary = `linear-gradient(135deg, #ffffff 0%, rgb(${skin.barTopRgb}) 100%)`
  const gradBar = `linear-gradient(90deg, rgb(${skin.barTopRgb}) 0%, rgb(${skin.barBotRgb}) 100%)`
  const quietAtelierFoot = showBilling ? (
    <div
      className="tnum mt-auto flex items-center justify-between pt-2 text-[10px]"
      style={{ borderTop: `1px solid ${skin.rowBorder}`, color: skin.muted }}
    >
      <div className="flex items-center gap-2">
        {priceTag && <span>{priceTag}</span>}
        {priceTag && remTag && <span className="opacity-35">/</span>}
        {remTag && (
          <span className="font-bold" style={{ color: skin.okHex }}>
            {remTag}
          </span>
        )}
      </div>
      <span>{expiryTag}</span>
    </div>
  ) : null

  // #506 double-bezel
  if (skin.arch === "double-bezel") {
    return (
      <article
        {...interactiveProps}
        className="group relative flex flex-1 min-w-0 cursor-pointer rounded-[22px] p-[5px] select-none transition-transform duration-150 hover:-translate-y-0.5"
        style={{
          background: "linear-gradient(180deg, rgba(255,255,255,0.065) 0%, rgba(255,255,255,0.015) 100%)",
          border: "1px solid rgba(255,255,255,0.09)",
          boxShadow: "0 20px 44px -16px rgba(0,0,0,0.72)",
          color: skin.fg,
        }}
      >
        <div
          className="flex flex-1 min-w-0 flex-col gap-3 rounded-[17px] p-4"
          style={{
            background: skin.cardBg,
            border: `1px solid ${skin.border}`,
            boxShadow: "inset 0 1px 0 rgba(255,255,255,0.12)",
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {etchedIso}
              <div className="min-w-0">
                <h3 className="truncate text-[14px] font-bold tracking-tight" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
                <div className="tnum text-[9.5px]" style={{ color: skin.muted }}>
                  {node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C · {compactBytes(mUsed, base)}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[10px] font-semibold" style={{ color: statusColor }}>
                ● {uptimeText}
              </span>
            </div>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div
            className={cn("grid grid-cols-4 gap-1 rounded-[13px] px-1.5 py-2.5", isDown && "opacity-35 blur-[2px]")}
            style={{
              backgroundColor: skin.subBg,
              border: "1px solid rgba(255,255,255,0.06)",
              boxShadow: "inset 0 2px 5px rgba(0,0,0,0.45)",
            }}
          >
            <StudioRing pctVal={cpuPct} size={44} stroke={2.8} track={skin.trackBg} fill={skin.okHex} fg={skin.fg} label="CPU" />
            <StudioRing pctVal={memUsedPct} size={44} stroke={2.8} track={skin.trackBg} fill={skin.accent} fg={skin.fg} label="MEM" />
            <StudioRing pctVal={diskPct} size={44} stroke={2.8} track={skin.trackBg} fill="#94a3b8" fg={skin.fg} label="DSK" />
            <StudioRing pctVal={remainPct} size={44} stroke={2.8} track={skin.trackBg} fill={`rgb(${skin.barBotRgb})`} fg={skin.fg} label="REM" />
          </div>
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
          {quietAtelierFoot}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #516 / #517 / #518 flighty-pass (3-col boarding pass with circular punch notches)
  if (skin.arch === "flighty-pass") {
    const isRadar = skin.id === "s517"
    const isStealth = skin.id === "s518"
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: isStealth ? "12px" : "18px" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col overflow-hidden select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="px-4 py-3"
          style={{
            background: isRadar
              ? "radial-gradient(circle at 86% 20%, rgba(56,189,248,0.16), transparent 55%), repeating-linear-gradient(90deg, rgba(125,211,252,0.035) 0 1px, transparent 1px 18px), linear-gradient(135deg,#0f1a2d 0%,#0b1322 100%)"
              : isStealth
                ? "linear-gradient(180deg,#111318 0%,#0b0d11 100%)"
                : "linear-gradient(135deg,#1d212b 0%,#14171f 100%)",
            borderBottom: `1px solid ${skin.rowBorder}`,
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <span className="tnum text-[20px] font-extrabold leading-none tracking-wider" style={{ color: skin.fg }}>
                {isoCode}
              </span>
              <span className="tnum text-[9.5px] tracking-widest" style={{ color: skin.muted }}>
                LP-{String(node.id).padStart(2, "0")} · {node.cpu_cores}C
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[9.5px] font-bold tracking-wider" style={{ color: statusColor }}>
                ● {isDown ? "OFFLINE" : "ON TIME"}
              </span>
            </div>
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <h3 className="truncate text-[13.5px] font-bold" style={{ color: skin.fg }}>
              {node.name}
            </h3>
            <span className="tnum shrink-0 text-[9.5px]" style={{ color: skin.muted }}>
              {uptimeText}
            </span>
          </div>
        </div>

        <div className={cn("flex flex-col gap-2.5 px-4 pt-3 pb-2", isDown && "opacity-35 blur-[2px]")}>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div className="flex items-center gap-3">
            <div>
              <div className="tnum text-[8.5px] tracking-widest" style={{ color: skin.muted }}>
                RESERVE
              </div>
              <div
                className="tnum text-[23px] font-extrabold leading-tight"
                style={{ backgroundImage: gradPrimary, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}
              >
                {remainPct !== null ? `${remainPct}%` : "—"}
              </div>
            </div>
            <div className="min-w-0 flex-1">
              <div className="tnum mb-1 flex items-center justify-between text-[9px]" style={{ color: skin.muted }}>
                <span>HOME</span>
                <span className="font-bold" style={{ color: skin.accent }}>
                  ↓{m ? rate(m.net_rx) : "—"}
                </span>
                <span>{isoCode}</span>
              </div>
              <div className="h-[3px] overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                <div className="h-full" style={{ width: `${Math.max(5, remainPct ?? 0)}%`, background: gradBar }} />
              </div>
            </div>
          </div>
          <div className="tnum grid grid-cols-4 gap-1.5 text-[9.8px]" style={{ color: skin.muted }}>
            <div>CPU <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong></div>
            <div>MEM <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong></div>
            <div>DSK <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong></div>
            <div className="text-right">{compactBytes(mUsed, base)}</div>
          </div>
        </div>

        <div className="relative flex h-[14px] items-center">
          <span
            className="absolute -left-[7px] h-[14px] w-[14px] rounded-full"
            style={{ backgroundColor: skin.pageBg, borderRight: `1px solid ${skin.border}` }}
          />
          <div className="mx-3 w-full border-t border-dashed" style={{ borderColor: skin.rowBorder }} />
          <span
            className="absolute -right-[7px] h-[14px] w-[14px] rounded-full"
            style={{ backgroundColor: skin.pageBg, borderLeft: `1px solid ${skin.border}` }}
          />
        </div>

        <div className={cn("flex flex-1 flex-col gap-2.5 px-4 pt-1.5 pb-3.5", isDown && "opacity-35 blur-[2px]")}>
          {renderTripleTelemetry()}
          {quietAtelierFoot}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #520 flighty-first-2col (Wide 2-col First-Class Boarding Pass with vertical perforated tear-line!)
  if (skin.arch === "flighty-first-2col") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "18px" }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 overflow-hidden select-none transition-transform duration-150 hover:-translate-y-0.5 md:grid-cols-[1fr_16px_1.22fr]"
      >
        <div className="flex flex-col justify-between gap-3 p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="tnum text-[9px] font-bold tracking-widest" style={{ color: skin.accent }}>
                FIRST · LP-{String(node.id).padStart(2, "0")}
              </div>
              <div className="mt-0.5 flex items-baseline gap-2">
                <span className="tnum text-[20px] font-extrabold tracking-wider" style={{ color: skin.fg }}>
                  {isoCode}
                </span>
                <h3 className="truncate text-[14px] font-bold" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[9.5px] font-semibold" style={{ color: statusColor }}>
                ● {uptimeText}
              </span>
            </div>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div className={cn("flex items-center gap-3", isDown && "opacity-35 blur-[2px]")}>
            <div
              className="tnum text-[26px] font-extrabold leading-none"
              style={{ backgroundImage: gradPrimary, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}
            >
              {remainPct !== null ? `${remainPct}%` : "—"}
            </div>
            <div className="min-w-0 flex-1">
              <div className="tnum mb-1 flex justify-between text-[9px]" style={{ color: skin.muted }}>
                <span>↓{m ? rate(m.net_rx) : "—"}</span>
                <span>↑{m ? rate(m.net_tx) : "—"}</span>
              </div>
              <div className="h-[3px] overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                <div className="h-full" style={{ width: `${Math.max(5, remainPct ?? 0)}%`, background: gradBar }} />
              </div>
            </div>
          </div>
          <div
            className="tnum flex items-center justify-between pt-2 text-[10px]"
            style={{ borderTop: `1px solid ${skin.rowBorder}`, color: skin.muted }}
          >
            <span>
              C <strong style={{ color: skin.fg }}>{cpuPct !== null ? Math.round(cpuPct) : "—"}%</strong> · M{" "}
              <strong style={{ color: skin.fg }}>{memUsedPct !== null ? Math.round(memUsedPct) : "—"}%</strong> · D{" "}
              <strong style={{ color: skin.fg }}>{diskPct !== null ? Math.round(diskPct) : "—"}%</strong>
            </span>
            {showBilling && <strong style={{ color: skin.okHex }}>{remTag ?? priceTag ?? expiryTag}</strong>}
          </div>
        </div>

        <div className="relative hidden justify-center md:flex">
          <span
            className="absolute -top-[8px] h-[16px] w-[16px] rounded-full"
            style={{ backgroundColor: skin.pageBg, borderBottom: `1px solid ${skin.border}` }}
          />
          <div className="my-3 h-full border-l border-dashed" style={{ borderColor: skin.rowBorder }} />
          <span
            className="absolute -bottom-[8px] h-[16px] w-[16px] rounded-full"
            style={{ backgroundColor: skin.pageBg, borderTop: `1px solid ${skin.border}` }}
          />
        </div>

        <div className={cn("flex min-w-0 flex-col justify-center p-4 md:pl-2.5", isDown && "opacity-35 blur-[2px]")}>
          {renderTripleTelemetry()}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #537 border-beam-2col (Linear 1px diagonal specular border + airy uncluttered 2-col split)
  if (skin.arch === "border-beam-2col") {
    return (
      <article
        {...interactiveProps}
        className="group relative flex flex-1 min-w-0 cursor-pointer rounded-[18px] p-px select-none transition-transform duration-150 hover:-translate-y-0.5"
        style={{
          background:
            "linear-gradient(135deg, rgba(255,255,255,0.28) 0%, rgba(255,255,255,0.06) 35%, rgba(255,255,255,0.04) 70%, rgba(148,163,184,0.22) 100%)",
          boxShadow: "0 22px 44px -18px rgba(0,0,0,0.8)",
          color: skin.fg,
        }}
      >
        <div
          className="grid flex-1 min-w-0 grid-cols-1 items-center gap-5 rounded-[17px] p-5 md:grid-cols-[0.95fr_1.25fr]"
          style={{ background: skin.cardBg }}
        >
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {etchedIso}
                <h3 className="truncate text-[15px] font-bold tracking-tight" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {shareBtn}
                <span className="tnum text-[10px] font-semibold" style={{ color: statusColor }}>
                  ● {uptimeText}
                </span>
              </div>
            </div>
            <RemarkPills node={node} />
            {routeUnlockBlock}
            <div className={cn("flex items-baseline justify-between", isDown && "opacity-35 blur-[2px]")}>
              <div className="flex items-baseline gap-1.5">
                <span
                  className="tnum text-[28px] font-bold leading-none"
                  style={{ backgroundImage: gradPrimary, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}
                >
                  {remainPct !== null ? `${remainPct}%` : "—"}
                </span>
                <span className="tnum text-[9.5px]" style={{ color: skin.muted }}>
                  QUOTA
                </span>
              </div>
              <span className="tnum text-[10px]" style={{ color: skin.muted }}>
                月 {compactBytes(mUsed, base)}
              </span>
            </div>
            <div className={cn("tnum flex flex-col gap-1.5", isDown && "opacity-35 blur-[2px]")}>
              {(
                [
                  ["CPU", cpuPct],
                  ["MEM", memUsedPct],
                  ["DSK", diskPct],
                ] as [string, number | null][]
              ).map(([k, v]) => (
                <div key={k} className="grid grid-cols-[30px_1fr_32px] items-center gap-2 text-[9.8px]">
                  <span style={{ color: skin.muted }}>{k}</span>
                  <div className="h-[2.5px] overflow-hidden rounded-full" style={{ backgroundColor: "rgba(255,255,255,0.08)" }}>
                    <div
                      className="h-full"
                      style={{ width: `${Math.max(4, v ?? 0)}%`, background: "linear-gradient(90deg,#94a3b8,#f8fafc)" }}
                    />
                  </div>
                  <span className="text-right font-semibold" style={{ color: skin.fg }}>
                    {v !== null ? `${Math.round(v)}%` : "—"}
                  </span>
                </div>
              ))}
            </div>
            {quietAtelierFoot}
          </div>
          <div
            className={cn("min-w-0 md:border-l md:pl-5", isDown && "opacity-35 blur-[2px]")}
            style={{ borderColor: skin.rowBorder }}
          >
            {renderTripleTelemetry()}
          </div>
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #547 te-hardware (Anodized dot-grid chassis + corner pins + recessed OLED scanline readout)
  if (skin.arch === "te-hardware") {
    const screw = (
      <span
        className="h-[6px] w-[6px] shrink-0 rounded-full"
        style={{
          background: "radial-gradient(circle at 35% 35%, #3f4756, #161922)",
          border: "0.5px solid rgba(255,255,255,0.12)",
          boxShadow: "inset 0 1px 1px rgba(0,0,0,0.7)",
        }}
      />
    )
    return (
      <article
        {...interactiveProps}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 rounded-[12px] p-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5"
        style={{
          backgroundImage:
            "radial-gradient(rgba(255,255,255,0.055) 1px, transparent 1px), linear-gradient(180deg, #1a1e28 0%, #13161f 100%)",
          backgroundSize: "10px 10px, 100% 100%",
          border: `1px solid ${skin.border}`,
          boxShadow: "inset 0 1px 0 rgba(255,255,255,0.12), 0 18px 36px -14px rgba(0,0,0,0.75)",
          color: skin.fg,
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {screw}
            <span className="tnum text-[9px] tracking-widest" style={{ color: skin.muted }}>
              U{String(node.id).padStart(2, "0")}
            </span>
            <h3 className="tnum truncate text-[13px] font-extrabold tracking-wide" style={{ color: skin.fg }}>
              {node.name}
            </h3>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {shareBtn}
            <span className="tnum text-[9.5px]" style={{ color: skin.muted }}>
              {isoCode} · {uptimeText}
            </span>
            <span
              className="h-[8px] w-[8px] rounded-full"
              style={{
                background: `radial-gradient(circle at 30% 30%, #ecfdf5, ${statusColor} 52%, #064e3b 100%)`,
                boxShadow: `0 0 8px ${statusColor}`,
              }}
            />
            {screw}
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div
          className={cn("tnum grid grid-cols-4 gap-1.5 rounded-[8px] px-2.5 py-2.5 text-center", isDown && "opacity-35 blur-[2px]")}
          style={{
            background: "repeating-linear-gradient(0deg, rgba(255,255,255,0.022) 0 1px, transparent 1px 3px), #07090e",
            border: "1px solid rgba(255,255,255,0.08)",
            boxShadow: "inset 0 2px 8px rgba(0,0,0,0.82), 0 1px 0 rgba(255,255,255,0.07)",
          }}
        >
          <div>
            <div className="text-[8px] tracking-widest text-slate-500">CPU</div>
            <div className="mt-0.5 text-[14.5px] font-extrabold text-emerald-400">{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</div>
          </div>
          <div className="border-l border-white/5">
            <div className="text-[8px] tracking-widest text-slate-500">MEM</div>
            <div className="mt-0.5 text-[14.5px] font-extrabold text-sky-400">{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</div>
          </div>
          <div className="border-l border-white/5">
            <div className="text-[8px] tracking-widest text-slate-500">DSK</div>
            <div className="mt-0.5 text-[14.5px] font-extrabold text-amber-400">{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</div>
          </div>
          <div className="border-l border-white/5">
            <div className="text-[8px] tracking-widest text-slate-500">REM</div>
            <div className="mt-0.5 text-[14.5px] font-extrabold text-slate-50">{remainPct !== null ? `${remainPct}%` : "—"}</div>
          </div>
        </div>

        <div
          className={cn("rounded-[8px] p-2.5", isDown && "opacity-35 blur-[2px]")}
          style={{ backgroundColor: skin.subBg, border: "1px solid rgba(255,255,255,0.06)" }}
        >
          {renderTripleTelemetry()}
        </div>

        <div className="tnum mt-auto flex items-center justify-between text-[9.5px]" style={{ color: skin.muted }}>
          <div className="flex items-center gap-1.5">
            {screw}
            <span>
              {priceTag ?? `↓${m ? rate(m.net_rx) : "—"}`}{" "}
              {remTag && <strong style={{ color: skin.okHex }}>· {remTag}</strong>}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span>{showBilling ? expiryTag : compactBytes(mUsed, base)}</span>
            {screw}
          </div>
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #556 folio-spine-2col (84px brushed dark-platinum architectural left spine + 2-col breathable canvas)
  if (skin.arch === "folio-spine-2col") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "18px" }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-[80px_1fr] overflow-hidden select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="flex flex-col items-center justify-between px-2 py-4 text-center"
          style={{
            background: "linear-gradient(180deg, rgba(226,232,240,0.09) 0%, rgba(148,163,184,0.02) 100%)",
            borderRight: `1px solid ${skin.rowBorder}`,
          }}
        >
          <span className="tnum text-[10px] font-extrabold tracking-widest" style={{ color: skin.accent }}>
            {isoCode}
          </span>
          <div>
            <div
              className="tnum text-[22px] font-extrabold leading-none"
              style={{ backgroundImage: gradPrimary, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}
            >
              {remainPct !== null ? `${remainPct}%` : "—"}
            </div>
            <div className="tnum mt-1 text-[8px] tracking-widest" style={{ color: skin.muted }}>
              QUOTA
            </div>
          </div>
          <div className="flex flex-col items-center gap-1">
            <span className="h-[6px] w-[6px] rounded-full" style={{ backgroundColor: statusColor, boxShadow: `0 0 6px ${statusColor}` }} />
            <span className="tnum text-[9px] font-bold" style={{ color: skin.muted }}>
              {node.cpu_cores}C
            </span>
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-2.5 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h3 className="truncate text-[14.5px] font-bold tracking-tight" style={{ color: skin.fg }}>
                {node.name}
              </h3>
              <div className="tnum text-[9.5px]" style={{ color: skin.muted }}>
                {node.os ? distroShort(node.os) : "等待上报"} · ↓{m ? rate(m.net_rx) : "—"} ↑{m ? rate(m.net_tx) : "—"}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[10px] font-semibold" style={{ color: statusColor }}>
                {uptimeText}
              </span>
            </div>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div
            className={cn("tnum grid grid-cols-3 gap-2.5 py-2 text-[10px]", isDown && "opacity-35 blur-[2px]")}
            style={{ borderTop: `1px solid ${skin.rowBorder}`, borderBottom: `1px solid ${skin.rowBorder}` }}
          >
            {(
              [
                ["CPU", cpuPct, skin.okHex],
                ["MEM", memUsedPct, skin.accent],
                ["DSK", diskPct, "#94a3b8"],
              ] as [string, number | null, string][]
            ).map(([k, v, c]) => (
              <div key={k}>
                <div className="flex justify-between">
                  <span style={{ color: skin.muted }}>{k}</span>
                  <strong>{v !== null ? `${Math.round(v)}%` : "—"}</strong>
                </div>
                <div className="mt-1 h-[2.5px] overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                  <div className="h-full" style={{ width: `${Math.max(4, v ?? 0)}%`, backgroundColor: c }} />
                </div>
              </div>
            ))}
          </div>
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
          {quietAtelierFoot}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #567 / #570 copilot-sculpt (24px sculpted dark-velvet card + 3D recessed matte wells)
  if (skin.arch === "copilot-sculpt") {
    const wellStyle = {
      backgroundColor: skin.subBg,
      border: "1px solid rgba(255,255,255,0.06)",
      boxShadow: "inset 0 2px 5px rgba(0,0,0,0.45)",
    }
    return (
      <article
        {...interactiveProps}
        style={{
          ...cardStyle,
          borderRadius: "24px",
          boxShadow: "inset 0 1px 0 rgba(255,255,255,0.12), 0 18px 40px -14px rgba(0,0,0,0.7)",
        }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-3 p-[18px] select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              {etchedIso}
              <h3 className="truncate text-[15px] font-bold tracking-tight" style={{ color: skin.fg }}>
                {node.name}
              </h3>
            </div>
            <div className="tnum mt-1 text-[9.8px]" style={{ color: skin.muted }}>
              {node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C · 月 {compactBytes(mUsed, base)}
            </div>
          </div>
          <div className="shrink-0 text-right">
            <div className="flex items-center justify-end gap-1">
              {shareBtn}
              <span
                className="tnum text-[28px] font-bold leading-none"
                style={{ backgroundImage: gradPrimary, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}
              >
                {remainPct !== null ? `${remainPct}%` : "—"}
              </span>
            </div>
            <div className="tnum mt-1 text-[9.5px] font-semibold" style={{ color: statusColor }}>
              ● {uptimeText}
            </div>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}

        <div
          className={cn("tnum grid grid-cols-3 gap-2.5 rounded-[16px] px-3 py-2.5", isDown && "opacity-35 blur-[2px]")}
          style={wellStyle}
        >
          {(
            [
              ["CPU", cpuPct, skin.okHex],
              ["MEM", memUsedPct, skin.accent],
              ["DSK", diskPct, "#94a3b8"],
            ] as [string, number | null, string][]
          ).map(([k, v, c]) => (
            <div key={k}>
              <div className="mb-1 flex justify-between text-[9.5px]">
                <span style={{ color: skin.muted }}>{k}</span>
                <strong>{v !== null ? `${Math.round(v)}%` : "—"}</strong>
              </div>
              <div className="h-[5px] overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                <div
                  className="h-full rounded-full"
                  style={{ width: `${Math.max(5, v ?? 0)}%`, backgroundColor: c, boxShadow: "inset 0 1px 0 rgba(255,255,255,0.4)" }}
                />
              </div>
            </div>
          ))}
        </div>

        <div className={cn("rounded-[16px] px-3.5 py-3", isDown && "opacity-35 blur-[2px]")} style={wellStyle}>
          {renderTripleTelemetry()}
        </div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // #587 exec-monolith-1col (Stealth obsidian 1-col executive row with top silver rim + 2.8px white orbital ring)
  if (skin.arch === "exec-monolith-1col") {
    return (
      <article
        {...interactiveProps}
        style={{
          ...cardStyle,
          borderRadius: "14px",
          borderTopColor: "rgba(255,255,255,0.22)",
          boxShadow: "0 14px 32px -14px rgba(0,0,0,0.85)",
        }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 items-center gap-4 overflow-hidden px-5 py-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5 lg:grid-cols-[52px_1.1fr_1.1fr_1.55fr]"
      >
        <div
          className="pointer-events-none absolute top-4 bottom-4 left-0 w-[2.5px] rounded-r-full"
          style={{ background: "linear-gradient(180deg, #ffffff, #64748b)" }}
        />
        <div className={cn("hidden lg:flex lg:justify-center", isDown && "opacity-35 blur-[2px]")}>
          <StudioRing pctVal={remainPct} size={46} stroke={2.8} track={skin.trackBg} fill="#ffffff" fg="#ffffff" label="" />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {etchedIso}
              <h3 className="truncate text-[15px] font-bold tracking-tight text-white">{node.name}</h3>
              <span className="tnum shrink-0 text-[10px] font-semibold" style={{ color: statusColor }}>
                ● {uptimeText}
              </span>
            </div>
            {shareBtn}
          </div>
          <div className="tnum flex flex-wrap items-center gap-2 text-[10px]" style={{ color: skin.muted }}>
            <span>{node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C</span>
            {priceTag && <span>{priceTag}</span>}
            {remTag && <strong className="text-slate-200">{remTag}</strong>}
            {showBilling && <span>{expiryTag}</span>}
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
        </div>
        <div className={cn("tnum grid grid-cols-3 gap-3", isDown && "opacity-35 blur-[2px]")}>
          {(
            [
              ["CPU", cpuPct],
              ["MEM", memUsedPct],
              ["DSK", diskPct],
            ] as [string, number | null][]
          ).map(([k, v]) => (
            <div key={k}>
              <div className="flex justify-between text-[9.5px]">
                <span style={{ color: skin.muted }}>{k}</span>
                <strong className="text-white">{v !== null ? `${Math.round(v)}%` : "—"}</strong>
              </div>
              <div className="mt-1.5 h-[2.5px] overflow-hidden rounded-full" style={{ backgroundColor: "rgba(255,255,255,0.10)" }}>
                <div className="h-full bg-white" style={{ width: `${Math.max(4, v ?? 0)}%` }} />
              </div>
            </div>
          ))}
        </div>
        <div
          className={cn("min-w-0 lg:border-l lg:pl-5", isDown && "opacity-35 blur-[2px]")}
          style={{ borderColor: skin.rowBorder }}
        >
          {renderTripleTelemetry()}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6m. Batch-6 Master Architectures (#602, #604, #605, #613, #619, #621, #624, #634/#684, #636, #645, #646, #647) =====
  // #602 f1-pitwall
  if (skin.arch === "f1-pitwall") {
    const revOn = Math.round(((remainPct ?? 0) / 100) * 15)
    return (
      <article
        {...interactiveProps}
        style={{
          ...cardStyle,
          borderRadius: "12px",
          borderTopWidth: "2.5px",
          borderTopColor: skin.accent,
          backgroundImage: `repeating-linear-gradient(45deg, rgba(255,255,255,0.022) 0 2px, transparent 2px 6px), ${skin.cardBg}`,
        }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="tnum text-[11px] font-black" style={{ color: skin.accent }}>
              P{String(node.id).padStart(2, "0")}
            </span>
            <h3 className="truncate text-[14.5px] font-bold tracking-tight" style={{ color: skin.fg }}>
              {node.name}
            </h3>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <div className="tnum flex gap-1 text-[8.5px] font-extrabold">
              <span className="rounded-[3px] px-1.5 py-0.5" style={{ backgroundColor: `rgba(${skin.okRgb},0.16)`, color: skin.okHex }}>S1</span>
              <span className="rounded-[3px] px-1.5 py-0.5" style={{ backgroundColor: `rgba(${skin.barTopRgb},0.18)`, color: skin.accent }}>S2</span>
              <span className="rounded-[3px] px-1.5 py-0.5" style={{ backgroundColor: `rgba(${skin.okRgb},0.16)`, color: skin.okHex }}>S3</span>
            </div>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}
        <div className={cn("flex items-center gap-2.5", isDown && "opacity-35 blur-[2px]")}>
          <span
            className="tnum text-[22px] font-extrabold leading-none"
            style={{ backgroundImage: gradPrimary, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}
          >
            {remainPct !== null ? `${remainPct}%` : "—"}
          </span>
          <div className="flex-1" style={{ display: "grid", gridTemplateColumns: "repeat(15, minmax(0, 1fr))", gap: "2px" }}>
            {Array.from({ length: 15 }, (_, i) => {
              const col = i > 11 ? `rgb(${skin.barBotRgb})` : i > 7 ? skin.accent : skin.okHex
              return (
                <span
                  key={i}
                  className="h-[8px] rounded-[1.5px]"
                  style={{
                    backgroundColor: i < revOn ? col : skin.trackBg,
                    transform: "skewX(-14deg)",
                  }}
                />
              )
            })}
          </div>
        </div>
        <div
          className="tnum flex items-center justify-between py-1.5 text-[9.8px]"
          style={{ borderTop: `1px solid ${skin.rowBorder}`, borderBottom: `1px solid ${skin.rowBorder}`, color: skin.muted }}
        >
          <span>
            C <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong> · M{" "}
            <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong> · D{" "}
            <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong>
          </span>
          <span style={{ color: statusColor }}>LAP {uptimeText}</span>
        </div>
        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // #604 tek-scope (Tektronix recessed graticule lab scope)
  if (skin.arch === "tek-scope") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "10px" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="flex items-center justify-between gap-2 pb-2"
          style={{ borderBottom: `1px solid ${skin.rowBorder}` }}
        >
          <div className="tnum flex min-w-0 items-center gap-1.5 text-[12.5px] font-extrabold tracking-wide">
            <span style={{ color: skin.accent }}>CH{String(node.id).padStart(2, "0")}</span>
            <span className="opacity-35">//</span>
            <h3 className="truncate" style={{ color: skin.fg }}>{node.name}</h3>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span className="tnum text-[9.5px] font-bold" style={{ color: statusColor }}>
              ● {uptimeText}
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}
        <div
          className={cn("rounded-[7px] p-2.5", isDown && "opacity-35 blur-[2px]")}
          style={{
            backgroundColor: skin.subBg,
            backgroundImage:
              "linear-gradient(rgba(56,189,248,0.06) 1px, transparent 1px), linear-gradient(90deg, rgba(56,189,248,0.06) 1px, transparent 1px)",
            backgroundSize: "18px 14px",
            border: `1px solid ${skin.rowBorder}`,
            boxShadow: "inset 0 2px 7px rgba(0,0,0,0.65)",
          }}
        >
          <div className="tnum mb-2 flex justify-between text-[9.5px]" style={{ color: skin.muted }}>
            <span>CPU <strong style={{ color: skin.okHex }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong></span>
            <span>MEM <strong style={{ color: skin.accent }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong></span>
            <span>DSK <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong></span>
            <span>REM <strong style={{ color: `rgb(${skin.barBotRgb})` }}>{remainPct !== null ? `${remainPct}%` : "—"}</strong></span>
          </div>
          {renderTripleTelemetry()}
        </div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // #605 seismo-drum (Pure black ruled ledger seismograph + razor needles)
  if (skin.arch === "seismo-drum") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "12px" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-baseline justify-between gap-2">
          <div className="min-w-0">
            <div className="tnum text-[9px] tracking-widest" style={{ color: skin.muted }}>
              STATION {isoCode} · {node.cpu_cores}C
            </div>
            <h3 className="truncate text-[15px] font-bold" style={{ color: skin.fg }}>
              {node.name}
            </h3>
          </div>
          <div className="shrink-0 text-right">
            <div className="flex items-center justify-end gap-1">
              {shareBtn}
              <span
                className="tnum text-[22px] font-extrabold leading-none"
                style={{ backgroundImage: gradPrimary, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}
              >
                {remainPct !== null ? `${remainPct}%` : "—"}
              </span>
            </div>
            <div className="tnum mt-0.5 text-[9px] font-semibold" style={{ color: statusColor }}>
              {uptimeText}
            </div>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}
        <div
          className={cn("tnum grid grid-cols-4 py-1.5 text-center text-[9.8px]", isDown && "opacity-35 blur-[2px]")}
          style={{ borderTop: `1px solid ${skin.rowBorder}`, borderBottom: `1px solid ${skin.rowBorder}` }}
        >
          <div><span style={{ color: skin.muted }}>C </span><strong>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong></div>
          <div style={{ borderLeft: `1px solid ${skin.rowBorder}` }}><span style={{ color: skin.muted }}>M </span><strong>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong></div>
          <div style={{ borderLeft: `1px solid ${skin.rowBorder}` }}><span style={{ color: skin.muted }}>D </span><strong>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong></div>
          <div style={{ borderLeft: `1px solid ${skin.rowBorder}`, color: skin.muted }}>{compactBytes(mUsed, base)}</div>
        </div>
        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // #613 mixer-fader-2col (4 vertical analog metal fader tracks + right telemetry)
  if (skin.arch === "mixer-fader-2col") {
    const faders: [string, number | null, string][] = [
      ["CPU", cpuPct, skin.okHex],
      ["MEM", memUsedPct, skin.accent],
      ["DSK", diskPct, "#94a3b8"],
      ["REM", remainPct, `rgb(${skin.barBotRgb})`],
    ]
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "14px" }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 items-center gap-4 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5 md:grid-cols-[132px_1fr]"
      >
        <div
          className={cn("grid grid-cols-4 gap-1 pb-3 md:border-r md:pr-3.5 md:pb-0", isDown && "opacity-35 blur-[2px]")}
          style={{ borderColor: skin.rowBorder }}
        >
          {faders.map(([k, v, c]) => {
            const pct = v === null ? 0 : Math.min(100, Math.max(0, Math.round(v)))
            return (
              <div key={k} className="flex flex-col items-center gap-1.5">
                <span className="tnum text-[9px] font-bold">{v !== null ? `${pct}%` : "—"}</span>
                <div className="relative flex h-[68px] w-[16px] justify-center">
                  <div
                    className="h-full w-[3px] rounded-full"
                    style={{ backgroundColor: skin.trackBg, boxShadow: "inset 0 1px 2px rgba(0,0,0,0.45)" }}
                  />
                  <div className="absolute bottom-0 w-[3px] rounded-full" style={{ height: `${pct}%`, backgroundColor: c }} />
                  <div
                    className="absolute h-[10px] w-[16px] rounded-[3px]"
                    style={{
                      bottom: `calc(${Math.min(86, Math.max(4, pct))}% - 5px)`,
                      background: "linear-gradient(180deg, #cbd5e1, #64748b)",
                      border: "1px solid rgba(0,0,0,0.45)",
                      boxShadow: "0 2px 4px rgba(0,0,0,0.35)",
                    }}
                  />
                </div>
                <span className="tnum text-[8.5px]" style={{ color: skin.muted }}>
                  {k}
                </span>
              </div>
            )
          })}
        </div>
        <div className="flex min-w-0 flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {etchedIso}
              <h3 className="truncate text-[14.5px] font-bold" style={{ color: skin.fg }}>
                {node.name}
              </h3>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[9.8px] font-semibold" style={{ color: statusColor }}>
                ● {uptimeText}
              </span>
            </div>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
          {quietAtelierFoot}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #619 rack-1u (1U Rackmount Server Blade with physical left/right rack ears!)
  if (skin.arch === "rack-1u") {
    const rackEar = (
      <div
        className="hidden w-[22px] flex-col items-center justify-between py-3 lg:flex"
        style={{ backgroundColor: skin.subBg }}
      >
        <span className="h-[7px] w-[7px] rounded-full" style={{ backgroundColor: skin.pageBg, border: `1px solid ${skin.border}` }} />
        <span className="h-[18px] w-[3px] rounded-full" style={{ backgroundColor: skin.trackBg }} />
        <span className="h-[7px] w-[7px] rounded-full" style={{ backgroundColor: skin.pageBg, border: `1px solid ${skin.border}` }} />
      </div>
    )
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "8px" }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 overflow-hidden select-none transition-transform duration-150 hover:-translate-y-0.5 lg:grid-cols-[22px_1fr_22px]"
      >
        {rackEar}
        <div
          className="grid grid-cols-1 items-center gap-4 px-4 py-3 lg:grid-cols-[1.05fr_1.1fr_1.5fr] lg:border-x"
          style={{ borderColor: skin.rowBorder }}
        >
          <div className="min-w-0">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ backgroundColor: statusColor, boxShadow: `0 0 6px ${statusColor}` }} />
                <h3 className="tnum truncate text-[14px] font-bold" style={{ color: skin.fg }}>{node.name}</h3>
                {etchedIso}
              </div>
              {shareBtn}
            </div>
            <div className="tnum mt-1 flex flex-wrap gap-2 text-[9.5px]" style={{ color: skin.muted }}>
              <span>1U · {node.cpu_cores}C · {uptimeText}</span>
              {remTag && <strong style={{ color: skin.okHex }}>{remTag}</strong>}
              {showBilling && <span>{expiryTag}</span>}
            </div>
            <RemarkPills node={node} />
            {routeUnlockBlock}
          </div>
          <div className={cn("tnum grid grid-cols-4 gap-2 text-center text-[10px]", isDown && "opacity-35 blur-[2px]")}>
            {(
              [
                ["CPU", cpuPct, skin.okHex],
                ["MEM", memUsedPct, skin.accent],
                ["DSK", diskPct, "#94a3b8"],
                ["REM", remainPct, `rgb(${skin.barBotRgb})`],
              ] as [string, number | null, string][]
            ).map(([k, v, c]) => (
              <div key={k} className="rounded-[5px] px-1 py-1.5" style={{ backgroundColor: skin.subBg }}>
                <div className="text-[8px]" style={{ color: skin.muted }}>{k}</div>
                <strong className="text-[12.5px]" style={{ color: c }}>{v !== null ? `${Math.round(v)}%` : "—"}</strong>
              </div>
            ))}
          </div>
          <div
            className={cn("min-w-0 lg:border-l lg:pl-4", isDown && "opacity-35 blur-[2px]")}
            style={{ borderColor: skin.rowBorder }}
          >
            {renderTripleTelemetry()}
          </div>
        </div>
        {rackEar}
        {offlineOverlay}
      </article>
    )
  }

  // #621 swiss-poster (1:2 mathematical Swiss poster grid)
  if (skin.arch === "swiss-poster") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "4px" }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-[54px_1fr] gap-3.5 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="flex flex-col justify-between pr-2.5"
          style={{ borderRight: `1.5px solid ${skin.fg}` }}
        >
          <span className="tnum text-[24px] font-black leading-none" style={{ color: skin.accent }}>
            {String(node.id).padStart(2, "0")}
          </span>
          <span
            className="tnum text-[9px] tracking-widest"
            style={{ color: skin.muted, writingMode: "vertical-rl", transform: "rotate(180deg)" }}
          >
            {isoCode} · {node.cpu_cores}C
          </span>
        </div>
        <div className="flex min-w-0 flex-col gap-2.5">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="truncate text-[15px] font-bold tracking-tight" style={{ color: skin.fg }}>
              {node.name}
            </h3>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[14px] font-extrabold">{remainPct !== null ? `${remainPct}%` : "—"}</span>
            </div>
          </div>
          <div className="tnum flex items-center gap-2.5 text-[9.5px]" style={{ color: skin.muted }}>
            <span>C {cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</span>
            <span>M {memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</span>
            <span>D {diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</span>
            <span className="ml-auto font-semibold" style={{ color: statusColor }}>{uptimeText}</span>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
          {quietAtelierFoot}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #624 blueprint-arch (Architectural coordinate blueprint + dimension callout arrows)
  if (skin.arch === "blueprint-arch") {
    return (
      <article
        {...interactiveProps}
        style={{
          ...cardStyle,
          borderRadius: "8px",
          backgroundImage: `linear-gradient(rgba(56,189,248,0.055) 1px, transparent 1px), linear-gradient(90deg, rgba(56,189,248,0.055) 1px, transparent 1px), ${skin.cardBg}`,
          backgroundSize: "20px 20px, 20px 20px, 100% 100%",
        }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="tnum truncate text-[13.5px] font-extrabold" style={{ color: skin.fg }}>
            {node.name}
          </h3>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span className="tnum px-1.5 py-0.5 text-[9px] font-bold" style={{ border: `1px solid ${skin.accent}`, color: skin.accent }}>
              DWG-{isoCode}
            </span>
          </div>
        </div>
        <div className="tnum flex items-center gap-1.5 text-[10px]" style={{ color: skin.accent }}>
          <span className="h-[8px]" style={{ borderLeft: `1.5px solid ${skin.accent}` }} />
          <span className="h-px flex-1 opacity-50" style={{ backgroundColor: skin.accent }} />
          <strong className="text-[14px]">{remainPct !== null ? `${remainPct}%` : "—"}</strong>
          <span className="h-px flex-1 opacity-50" style={{ backgroundColor: skin.accent }} />
          <span className="h-[8px]" style={{ borderRight: `1.5px solid ${skin.accent}` }} />
        </div>
        <div className={cn("tnum grid grid-cols-3 gap-1.5 text-center text-[9.5px]", isDown && "opacity-35 blur-[2px]")}>
          <div className="border border-dashed py-1" style={{ borderColor: skin.rowBorder, color: skin.muted }}>
            CPU <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong>
          </div>
          <div className="border border-dashed py-1" style={{ borderColor: skin.rowBorder, color: skin.muted }}>
            MEM <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong>
          </div>
          <div className="border border-dashed py-1" style={{ borderColor: skin.rowBorder, color: skin.muted }}>
            DSK <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}
        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // #634 & #684 linear-cycle-2col (Open negative-space 2-col Linear cycle ring card)
  if (skin.arch === "linear-cycle-2col") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "16px" }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 items-center gap-5 p-5 select-none transition-transform duration-150 hover:-translate-y-0.5 md:grid-cols-[1fr_1.25fr]"
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <StudioRing pctVal={remainPct} size={36} stroke={2.8} track={skin.trackBg} fill={skin.accent} fg={skin.fg} label="" />
              <div className="min-w-0">
                <h3 className="truncate text-[14.5px] font-bold tracking-tight" style={{ color: skin.fg }}>
                  {node.name}
                </h3>
                <div className="tnum text-[9.5px]" style={{ color: skin.muted }}>
                  {isoCode} · {node.cpu_cores}C · 月 {compactBytes(mUsed, base)}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[9.5px] font-semibold" style={{ color: statusColor }}>
                {uptimeText}
              </span>
            </div>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div className={cn("tnum flex flex-col gap-1.5 text-[9.8px]", isDown && "opacity-35 blur-[2px]")}>
            {(
              [
                ["CPU", cpuPct, skin.okHex],
                ["MEM", memUsedPct, skin.accent],
                ["DSK", diskPct, "#94a3b8"],
              ] as [string, number | null, string][]
            ).map(([k, v, c]) => (
              <div key={k} className="grid grid-cols-[28px_1fr_30px] items-center gap-2">
                <span style={{ color: skin.muted }}>{k}</span>
                <div className="h-[2.5px] overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                  <div className="h-full" style={{ width: `${Math.max(4, v ?? 0)}%`, backgroundColor: c }} />
                </div>
                <strong className="text-right" style={{ color: skin.fg }}>
                  {v !== null ? `${Math.round(v)}%` : "—"}
                </strong>
              </div>
            ))}
          </div>
          {quietAtelierFoot}
        </div>
        <div
          className={cn("min-w-0 md:border-l md:pl-5", isDown && "opacity-35 blur-[2px]")}
          style={{ borderColor: skin.rowBorder }}
        >
          {renderTripleTelemetry()}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #636 vercel-edge (Pure black Vercel edge deployment card with HOME -> ISO branch pill)
  if (skin.arch === "vercel-edge") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "12px" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="truncate text-[14.5px] font-bold tracking-tight" style={{ color: skin.fg }}>
            {node.name}
          </h3>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span
              className="tnum rounded-full px-2 py-0.5 text-[9px] font-semibold"
              style={{ backgroundColor: skin.subBg, border: `1px solid ${skin.rowBorder}`, color: skin.fg }}
            >
              HOME → {isoCode}
            </span>
          </div>
        </div>
        <div className={cn("tnum flex items-baseline justify-between", isDown && "opacity-35 blur-[2px]")}>
          <div>
            <span className="text-[23px] font-extrabold">{remainPct !== null ? `${remainPct}%` : "—"}</span>
            <span className="ml-1 text-[9.5px]" style={{ color: skin.muted }}>quota</span>
          </div>
          <div className="text-[9.8px]" style={{ color: skin.muted }}>
            C <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong> · M{" "}
            <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong> · D{" "}
            <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}
        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // #645 stealth-chamfer-2col (45° chamfered stealth chassis)
  if (skin.arch === "stealth-chamfer-2col") {
    const clip = "polygon(0 0, calc(100% - 14px) 0, 100% 14px, 100% 100%, 14px 100%, 0 calc(100% - 14px))"
    return (
      <article
        {...interactiveProps}
        className="group relative flex flex-1 min-w-0 cursor-pointer p-px select-none transition-transform duration-150 hover:-translate-y-0.5"
        style={{ backgroundColor: skin.border, clipPath: clip, color: skin.fg }}
      >
        <div
          className="grid flex-1 min-w-0 grid-cols-1 items-center gap-4 p-4 md:grid-cols-[0.95fr_1.25fr]"
          style={{ background: skin.cardBg, clipPath: clip }}
        >
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="tnum truncate text-[14.5px] font-bold tracking-wide">{node.name}</h3>
              <div className="flex shrink-0 items-center gap-1">
                {shareBtn}
                {etchedIso}
              </div>
            </div>
            <div className="flex items-baseline justify-between">
              <span
                className="tnum text-[26px] font-extrabold leading-none"
                style={{ backgroundImage: gradPrimary, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}
              >
                {remainPct !== null ? `${remainPct}%` : "—"}
              </span>
              <span className="tnum text-[9.5px] font-semibold" style={{ color: statusColor }}>
                {uptimeText}
              </span>
            </div>
            <div className="tnum flex justify-between text-[9.8px]" style={{ color: skin.muted }}>
              <span>CPU <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong></span>
              <span>MEM <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong></span>
              <span>DSK <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong></span>
            </div>
            <RemarkPills node={node} />
            {routeUnlockBlock}
            {quietAtelierFoot}
          </div>
          <div
            className={cn("min-w-0 md:border-l md:pl-4", isDown && "opacity-35 blur-[2px]")}
            style={{ borderColor: skin.rowBorder }}
          >
            {renderTripleTelemetry()}
          </div>
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #646 overlap-cap (Detached floating header pill overlapping top card border!)
  if (skin.arch === "overlap-cap") {
    return (
      <div className="flex flex-1 min-w-0 pt-3">
        <article
          {...interactiveProps}
          style={{ ...cardStyle, borderRadius: "18px" }}
          className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 px-4 pt-5 pb-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5"
        >
          <div
            className="absolute inset-x-3.5 -top-[13px] flex items-center justify-between gap-2 rounded-full px-3 py-1"
            style={{
              backgroundColor: "#112228",
              border: `1px solid ${skin.border}`,
              boxShadow: "0 4px 12px rgba(0,0,0,0.4)",
            }}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ backgroundColor: statusColor, boxShadow: `0 0 6px ${statusColor}` }} />
              <h3 className="truncate text-[12.5px] font-bold" style={{ color: skin.fg }}>
                {node.name}
              </h3>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[9.5px]" style={{ color: skin.muted }}>
                {isoCode} · {uptimeText}
              </span>
            </div>
          </div>
          <div className={cn("mt-1 flex items-baseline justify-between", isDown && "opacity-35 blur-[2px]")}>
            <span
              className="tnum text-[24px] font-extrabold leading-none"
              style={{ backgroundImage: gradPrimary, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}
            >
              {remainPct !== null ? `${remainPct}%` : "—"}
            </span>
            <div className="tnum text-[10px]" style={{ color: skin.muted }}>
              C <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong> · M{" "}
              <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong> · D{" "}
              <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong>
            </div>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
          {quietAtelierFoot}
          {offlineOverlay}
        </article>
      </div>
    )
  }

  // #647 stadium-capsule-1col (Sculpted 30px stadium capsule wide row)
  if (skin.arch === "stadium-capsule-1col") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "28px" }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 items-center gap-4 px-5 py-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5 lg:grid-cols-[52px_1.05fr_1fr_1.55fr]"
      >
        <div className={cn("hidden lg:flex lg:justify-center", isDown && "opacity-35 blur-[2px]")}>
          <StudioRing pctVal={remainPct} size={46} stroke={3} track={skin.trackBg} fill={skin.accent} fg={skin.fg} label="" />
        </div>
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <h3 className="truncate text-[15px] font-bold" style={{ color: skin.fg }}>{node.name}</h3>
              {etchedIso}
              <span className="tnum shrink-0 text-[9.5px] font-semibold" style={{ color: statusColor }}>{uptimeText}</span>
            </div>
            {shareBtn}
          </div>
          <div className="tnum mt-1 flex flex-wrap gap-2 text-[9.8px]" style={{ color: skin.muted }}>
            <span>{node.os ? distroShort(node.os) : "等待上报"} · {node.cpu_cores}C</span>
            {priceTag && <span>{priceTag}</span>}
            {remTag && <strong style={{ color: skin.okHex }}>{remTag}</strong>}
            {showBilling && <span>{expiryTag}</span>}
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
        </div>
        <div className={cn("tnum flex items-center gap-4 text-[10px]", isDown && "opacity-35 blur-[2px]")}>
          <div><div style={{ color: skin.muted }}>CPU</div><div className="text-[13px] font-extrabold">{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</div></div>
          <div><div style={{ color: skin.muted }}>MEM</div><div className="text-[13px] font-extrabold">{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</div></div>
          <div><div style={{ color: skin.muted }}>DSK</div><div className="text-[13px] font-extrabold">{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</div></div>
        </div>
        <div
          className={cn("min-w-0 lg:border-l lg:pl-4", isDown && "opacity-35 blur-[2px]")}
          style={{ borderColor: skin.rowBorder }}
        >
          {renderTripleTelemetry()}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // ===== 6n. Batch-7 Master Architectures (#723, #727, #730, #737/#787, #739, #742, #788) =====
  // #723 fukasawa-dish (Naoto Fukasawa tactile concave lacquer dish tray)
  if (skin.arch === "fukasawa-dish") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "22px" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-3 p-[18px] select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="truncate text-[14.5px] font-semibold" style={{ color: skin.fg }}>
            {node.name}
          </h3>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span className="tnum text-[9.5px] font-semibold" style={{ color: statusColor }}>
              ● {uptimeText}
            </span>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}
        <div
          className={cn("tnum grid grid-cols-4 gap-1.5 rounded-[16px] px-3 py-3 text-center", isDown && "opacity-35 blur-[2px]")}
          style={{
            backgroundColor: skin.subBg,
            boxShadow: "inset 0 3px 8px rgba(0,0,0,0.48), inset 0 -1px 0 rgba(255,255,255,0.06)",
          }}
        >
          <div><div className="text-[8px]" style={{ color: skin.muted }}>CPU</div><strong className="text-[13.5px]">{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong></div>
          <div><div className="text-[8px]" style={{ color: skin.muted }}>MEM</div><strong className="text-[13.5px]">{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong></div>
          <div><div className="text-[8px]" style={{ color: skin.muted }}>DSK</div><strong className="text-[13.5px]">{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong></div>
          <div><div className="text-[8px]" style={{ color: skin.muted }}>REM</div><strong className="text-[13.5px]" style={{ color: skin.accent }}>{remainPct !== null ? `${remainPct}%` : "—"}</strong></div>
        </div>
        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // #727 aalto-curve (Alvar Aalto asymmetric 44px architectural corner curve)
  if (skin.arch === "aalto-curve") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "14px 44px 14px 14px" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-3 p-[18px] select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-end justify-between gap-2 pr-2.5">
          <div className="min-w-0">
            <div className="tnum text-[9px] tracking-widest" style={{ color: skin.muted }}>
              {isoCode} · {node.cpu_cores}C
            </div>
            <h3 className="mt-0.5 truncate text-[15.5px] font-semibold" style={{ color: skin.fg }}>
              {node.name}
            </h3>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span
              className="tnum text-[26px] font-light leading-none"
              style={{ backgroundImage: gradPrimary, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}
            >
              {remainPct !== null ? `${remainPct}%` : "—"}
            </span>
          </div>
        </div>
        <div
          className="tnum flex items-center justify-between py-1.5 text-[9.8px]"
          style={{ borderTop: `1px solid ${skin.rowBorder}`, borderBottom: `1px solid ${skin.rowBorder}`, color: skin.muted }}
        >
          <span>CPU <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong></span>
          <span>MEM <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong></span>
          <span>DSK <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong></span>
          <span style={{ color: statusColor }}>{uptimeText}</span>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}
        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // #730 nordic-plinth (Floating gallery plinth card resting over recessed bottom billing lip)
  if (skin.arch === "nordic-plinth") {
    return (
      <div className="flex flex-1 min-w-0 flex-col">
        <article
          {...interactiveProps}
          style={{ ...cardStyle, borderRadius: "16px 16px 8px 8px" }}
          className="group relative z-10 flex flex-1 min-w-0 cursor-pointer flex-col gap-3 p-[18px] select-none transition-transform duration-150 hover:-translate-y-0.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h3 className="truncate text-[15px] font-semibold" style={{ color: skin.fg }}>{node.name}</h3>
              <div className="tnum text-[9.3px]" style={{ color: skin.muted }}>
                {isoCode} · {node.cpu_cores}C · {compactBytes(mUsed, base)}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[26px] font-extralight leading-none" style={{ color: skin.fg }}>
                {remainPct !== null ? `${remainPct}%` : "—"}
              </span>
            </div>
          </div>
          <div className="tnum flex items-center justify-between text-[9.6px]" style={{ color: skin.muted }}>
            <span>C <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong></span>
            <span>M <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong></span>
            <span>D <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong></span>
            <span style={{ color: statusColor }}>{uptimeText}</span>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
          {offlineOverlay}
        </article>
        <div
          className="tnum mx-2.5 -mt-0.5 flex items-center justify-between rounded-b-[12px] px-3.5 py-1.5 text-[9.5px]"
          style={{
            backgroundColor: skin.subBg,
            border: `1px solid ${skin.rowBorder}`,
            borderTop: "none",
            color: skin.muted,
          }}
        >
          <span>
            {priceTag ?? `↓${m ? rate(m.net_rx) : "—"}`}{" "}
            {remTag && <strong style={{ color: skin.okHex }}>· {remTag}</strong>}
          </span>
          <span>{showBilling ? expiryTag : `↑${m ? rate(m.net_tx) : "—"}`}</span>
        </div>
      </div>
    )
  }

  // #737 & #787 bo-rotary-2col (B&O Beosound conic-gradient brushed metallic rotary wheel + 2-col telemetry)
  if (skin.arch === "bo-rotary-2col") {
    const wheelBg = skin.dark
      ? "conic-gradient(from 0deg, #262a34, #12151c, #2c313d, #12151c, #262a34)"
      : "conic-gradient(from 0deg, #eef2f6, #ffffff, #e2e8f0, #ffffff, #eef2f6)"
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "22px" }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 items-center gap-5 p-5 select-none transition-transform duration-150 hover:-translate-y-0.5 md:grid-cols-[124px_1fr]"
      >
        <div className={cn("flex flex-col items-center gap-2", isDown && "opacity-35 blur-[2px]")}>
          <div
            className="relative flex h-[92px] w-[92px] items-center justify-center rounded-full"
            style={{
              background: wheelBg,
              border: `1px solid ${skin.border}`,
              boxShadow: skin.dark
                ? "inset 0 1px 0 rgba(255,255,255,0.16), 0 8px 20px rgba(0,0,0,0.45)"
                : "inset 0 1px 0 #ffffff, 0 8px 20px rgba(15,23,42,0.08)",
            }}
          >
            <span
              className="absolute top-[7px] h-[4px] w-[4px] rounded-full"
              style={{ backgroundColor: skin.accent, boxShadow: `0 0 6px ${skin.accent}` }}
            />
            <div className="text-center">
              <div className="tnum text-[20px] font-light leading-none" style={{ color: skin.fg }}>
                {remainPct !== null ? `${remainPct}%` : "—"}
              </div>
              <div className="tnum mt-0.5 text-[8.5px]" style={{ color: skin.muted }}>
                {isoCode}
              </div>
            </div>
          </div>
          <span className="tnum text-[9.2px]" style={{ color: skin.muted }}>
            C{cpuPct !== null ? Math.round(cpuPct) : "—"} · M{memUsedPct !== null ? Math.round(memUsedPct) : "—"} · D
            {diskPct !== null ? Math.round(diskPct) : "—"}
          </span>
        </div>
        <div
          className="flex min-w-0 flex-col gap-2.5 md:border-l md:pl-5"
          style={{ borderColor: skin.rowBorder }}
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="truncate text-[15px] font-bold" style={{ color: skin.fg }}>{node.name}</h3>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[9.5px] font-semibold" style={{ color: statusColor }}>
                {uptimeText}
              </span>
            </div>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
          {quietAtelierFoot}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #739 zaratsu-polish (Grand Seiko Zaratsu mirror-polished top rim + vertical faceted steel index)
  if (skin.arch === "zaratsu-polish") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "16px", borderTopColor: "rgba(255,255,255,0.38)" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-3 p-[18px] select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="h-[16px] w-[2.5px] shrink-0 rounded-full"
              style={{ background: "linear-gradient(180deg, #ffffff, #64748b)" }}
            />
            <div className="min-w-0">
              <h3 className="truncate text-[14.5px] font-bold tracking-wide" style={{ color: skin.fg }}>{node.name}</h3>
              <div className="tnum text-[8.8px] tracking-widest" style={{ color: skin.muted }}>
                ZARATSU · {isoCode} · {node.cpu_cores}C
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {shareBtn}
            <span className="tnum text-[24px] font-light leading-none" style={{ color: skin.fg }}>
              {remainPct !== null ? `${remainPct}%` : "—"}
            </span>
          </div>
        </div>
        <div
          className="tnum flex items-center justify-between py-1.5 text-[9.8px]"
          style={{ borderTop: `1px solid ${skin.rowBorder}`, borderBottom: `1px solid ${skin.rowBorder}`, color: skin.muted }}
        >
          <span>CPU <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong></span>
          <span>MEM <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong></span>
          <span>DSK <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong></span>
          <span style={{ color: statusColor }}>{uptimeText}</span>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}
        <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // #742 crouwel-grid (Wim Crouwel modular square-cell header grid)
  if (skin.arch === "crouwel-grid") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "4px" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col overflow-hidden select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="tnum grid grid-cols-[1fr_52px_56px] text-[10px]"
          style={{ borderBottom: `1px solid ${skin.rowBorder}` }}
        >
          <div className="flex min-w-0 items-center justify-between gap-1 px-3.5 py-2.5">
            <h3 className="truncate text-[13.5px] font-extrabold" style={{ color: skin.fg }}>{node.name}</h3>
            {shareBtn}
          </div>
          <div
            className="flex items-center justify-center px-1 py-2.5"
            style={{ borderLeft: `1px solid ${skin.rowBorder}`, color: skin.muted }}
          >
            {isoCode}
          </div>
          <div
            className="flex items-center justify-center px-1 py-2.5 font-extrabold"
            style={{ borderLeft: `1px solid ${skin.rowBorder}`, color: skin.accent }}
          >
            {remainPct !== null ? `${remainPct}%` : "—"}
          </div>
        </div>
        <div className="flex flex-1 flex-col gap-2.5 p-3.5">
          <div className="tnum flex items-center justify-between text-[9.6px]" style={{ color: skin.muted }}>
            <span>CPU <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong></span>
            <span>MEM <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong></span>
            <span>DSK <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong></span>
            <span style={{ color: statusColor }}>{uptimeText}</span>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          <div className={cn(isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
          {quietAtelierFoot}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #788 mclaren-mono-2col (McLaren Monocoque 2-col light cobalt left structural spine)
  if (skin.arch === "mclaren-mono-2col") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "12px", borderLeft: `3px solid ${skin.accent}` }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 items-center gap-4 p-[18px] select-none transition-transform duration-150 hover:-translate-y-0.5 md:grid-cols-[0.95fr_1.25fr]"
      >
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="tnum truncate text-[14.5px] font-bold tracking-wide" style={{ color: skin.fg }}>{node.name}</h3>
            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span className="tnum text-[9px] font-extrabold tracking-wider" style={{ color: skin.accent }}>
                MONO · {isoCode}
              </span>
            </div>
          </div>
          <div className="flex items-baseline justify-between">
            <span
              className="tnum text-[26px] font-extrabold leading-none"
              style={{
                backgroundImage: `linear-gradient(135deg, ${skin.fg} 0%, ${skin.accent} 100%)`,
                WebkitBackgroundClip: "text",
                backgroundClip: "text",
                color: "transparent",
              }}
            >
              {remainPct !== null ? `${remainPct}%` : "—"}
            </span>
            <span className="tnum text-[9.5px] font-semibold" style={{ color: statusColor }}>
              {uptimeText}
            </span>
          </div>
          <div className={cn("tnum grid grid-cols-3 gap-1.5 text-[9.6px]", isDown && "opacity-35 blur-[2px]")}>
            <div className="rounded-[4px] px-2 py-1" style={{ backgroundColor: skin.subBg }}>
              <span style={{ color: skin.muted }}>C </span><strong>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong>
            </div>
            <div className="rounded-[4px] px-2 py-1" style={{ backgroundColor: skin.subBg }}>
              <span style={{ color: skin.muted }}>M </span><strong>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong>
            </div>
            <div className="rounded-[4px] px-2 py-1" style={{ backgroundColor: skin.subBg }}>
              <span style={{ color: skin.muted }}>D </span><strong>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong>
            </div>
          </div>
          <RemarkPills node={node} />
          {routeUnlockBlock}
          {quietAtelierFoot}
        </div>
        <div
          className={cn("min-w-0 md:border-l md:pl-4", isDown && "opacity-35 blur-[2px]")}
          style={{ borderColor: skin.rowBorder }}
        >
          {renderTripleTelemetry()}
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #1010 apple-pro-1col (Apple Pro narrow 1-col horizontal studio strip with 3 vertical mini-bar gauges)
  if (skin.arch === "apple-pro-1col") {
    const vBar = (label: string, val: number | null, color: string) => (
      <div className="flex flex-col items-center gap-1">
        <div
          className="flex h-[38px] w-[7px] items-end overflow-hidden rounded-full"
          style={{ backgroundColor: skin.trackBg }}
        >
          <div
            className="w-full rounded-full"
            style={{ height: `${Math.max(16, Math.round(val ?? 0))}%`, backgroundColor: color }}
          />
        </div>
        <span className="tnum text-[8.2px] font-semibold" style={{ color: skin.muted }}>
          {label}
        </span>
      </div>
    )
    return (
      <article
        {...interactiveProps}
        style={{
          ...cardStyle,
          borderRadius: "20px",
          boxShadow: `${cardStyle.boxShadow ?? ""}, inset 0 1px 0 rgba(255,255,255,0.12)`,
        }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 items-center gap-4 px-5 py-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5 md:grid-cols-[195px_104px_1fr_126px]"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className="tnum shrink-0 rounded-md px-1.5 py-0.5 text-[9px] font-bold tracking-wider"
            style={{ backgroundColor: skin.subBg, border: `1px solid ${skin.rowBorder}`, color: skin.fg }}
          >
            {isoCode}
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h3 className="truncate text-[14.5px] font-bold tracking-tight" style={{ color: skin.fg }}>
                {node.name}
              </h3>
              {shareBtn}
            </div>
            <div className="tnum truncate text-[9.2px]" style={{ color: skin.muted }}>
              {node.cpu_cores}C · {uptimeText}
            </div>
          </div>
        </div>
        <div
          className={cn(
            "flex items-center justify-center gap-3.5 px-2.5 md:border-x",
            isDown && "opacity-35 blur-[2px]",
          )}
          style={{ borderColor: skin.rowBorder }}
        >
          {vBar("C", cpuPct, skin.okHex)}
          {vBar("M", memUsedPct, skin.accent)}
          {vBar("D", diskPct, `rgb(${skin.barBotRgb})`)}
        </div>
        <div className={cn("min-w-0", isDown && "opacity-35 blur-[2px]")}>
          {renderTripleTelemetry()}
        </div>
        <div className="flex flex-col items-end justify-center text-right">
          <span
            className="tnum text-[25px] font-semibold leading-none tracking-tight"
            style={{
              backgroundImage: `linear-gradient(135deg, ${skin.fg} 0%, rgb(${skin.barBotRgb}) 100%)`,
              WebkitBackgroundClip: "text",
              backgroundClip: "text",
              color: "transparent",
            }}
          >
            {remainPct !== null ? `${remainPct}%` : "—"}
          </span>
          <div className="tnum mt-1 text-[9.2px] font-bold" style={{ color: statusColor }}>
            {uptimeText}
          </div>
        </div>
        {offlineOverlay}
      </article>
    )
  }

  // #1024 volvo-thor-blade (Volvo Thor's Hammer luminous T-blade horizontal divider)
  if (skin.arch === "volvo-thor-blade") {
    return (
      <article
        {...interactiveProps}
        style={{
          ...cardStyle,
          borderRadius: "18px",
          boxShadow: `${cardStyle.boxShadow ?? ""}, inset 0 1px 0 rgba(255,255,255,0.11)`,
        }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-3 p-[18px] select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h3 className="truncate text-[15px] font-bold tracking-tight" style={{ color: skin.fg }}>
                {node.name}
              </h3>
              {shareBtn}
            </div>
            <div className="tnum mt-0.5 text-[9.2px]" style={{ color: skin.muted }}>
              {isoCode} · {node.cpu_cores}C · {uptimeText}
            </div>
          </div>
          <span
            className="tnum text-[23px] font-bold leading-none tracking-tight"
            style={{
              backgroundImage: `linear-gradient(135deg, ${skin.fg} 0%, ${skin.accent} 100%)`,
              WebkitBackgroundClip: "text",
              backgroundClip: "text",
              color: "transparent",
            }}
          >
            {remainPct !== null ? `${remainPct}%` : "—"}
          </span>
        </div>
        <div className={cn("flex items-center gap-2", isDown && "opacity-35 blur-[2px]")}>
          <span
            className="size-2 shrink-0 rounded-l-[2px]"
            style={{
              borderLeft: `2px solid ${skin.accent}`,
              borderTop: `2px solid ${skin.accent}`,
              borderBottom: `2px solid ${skin.accent}`,
            }}
          />
          <div
            className="h-[2px] flex-1"
            style={{
              background: `linear-gradient(90deg, ${skin.accent}, rgb(${skin.barBotRgb}) 60%, transparent)`,
              boxShadow: `0 0 8px rgba(${skin.barTopRgb},0.45)`,
            }}
          />
          <span className="tnum shrink-0 text-[9.2px]" style={{ color: skin.muted }}>
            C {cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"} · M{" "}
            {memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"} · D{" "}
            {diskPct !== null ? `${Math.round(diskPct)}%` : "—"}
          </span>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}
        <div className={cn("min-w-0", isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // #1083 muji-4col-table (MUJI 4-column one-screen ultra-clean hairline ledger table)
  if (skin.arch === "muji-4col-table") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "12px" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-3.5 select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <h3 className="truncate text-[13.5px] font-bold" style={{ color: skin.fg }}>
              {node.name}
            </h3>
            {shareBtn}
          </div>
          <span
            className="tnum shrink-0 text-[16px] font-bold leading-none"
            style={{
              backgroundImage: `linear-gradient(135deg, ${skin.fg} 0%, rgb(${skin.barBotRgb}) 100%)`,
              WebkitBackgroundClip: "text",
              backgroundClip: "text",
              color: "transparent",
            }}
          >
            {remainPct !== null ? `${remainPct}%` : "—"}
          </span>
        </div>
        <div
          className={cn(
            "tnum grid grid-cols-3 border-y py-1.5 text-center text-[9.2px]",
            isDown && "opacity-35 blur-[2px]",
          )}
          style={{ borderColor: skin.rowBorder }}
        >
          <div>
            <span style={{ color: skin.muted }}>C </span>
            <strong style={{ color: skin.fg }}>{cpuPct !== null ? `${Math.round(cpuPct)}%` : "—"}</strong>
          </div>
          <div className="border-l" style={{ borderColor: skin.rowBorder }}>
            <span style={{ color: skin.muted }}>M </span>
            <strong style={{ color: skin.fg }}>{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</strong>
          </div>
          <div className="border-l" style={{ borderColor: skin.rowBorder }}>
            <span style={{ color: skin.muted }}>D </span>
            <strong style={{ color: skin.fg }}>{diskPct !== null ? `${Math.round(diskPct)}%` : "—"}</strong>
          </div>
        </div>
        <RemarkPills node={node} />
        {routeUnlockBlock}
        <div className={cn("min-w-0", isDown && "opacity-35 blur-[2px]")}>{renderTripleTelemetry()}</div>
        {quietAtelierFoot}
        {offlineOverlay}
      </article>
    )
  }

  // ===== 7. capsule-rings (#06, #47) & 8. capsule-bars (#39, #43) =====
  const isRings = skin.arch === "capsule-rings"
  return (
    <article
      {...interactiveProps}
      style={cardStyle}
      className="group relative flex flex-1 min-w-0 cursor-pointer flex-col gap-2.5 p-4 select-none transition-transform duration-150 hover:-translate-y-0.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <CountryFlag code={node.country} />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h3 className="truncate text-[14px] font-bold" style={{ color: skin.fg }}>
                {node.name}
              </h3>
              {m?.temp && <TempBadge temp={m.temp} />}
            </div>
            <div className="tnum flex items-center gap-1 text-[10px]" style={{ color: skin.muted }}>
              <span>{node.os ? distroShort(node.os) : "等待上报"}</span>
              {node.virt && node.virt !== "none" && <span>· {node.virt.toUpperCase()}</span>}
              <span>· {node.cpu_cores}C</span>
              <WorkloadBadges node={node} />
              <EdgeTelemetryPills node={node} />
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {shareBtn}
          <span
            className="tnum inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-semibold"
            style={{
              backgroundColor: `rgba(${statusRgb},0.13)`,
              color: statusColor,
              border: `1px solid rgba(${statusRgb},0.28)`,
            }}
          >
            ● {uptimeText}
          </span>
        </div>
      </div>

      <RemarkPills node={node} />
      {routeUnlockBlock}

      <div className={cn("flex flex-col gap-2.5", isDown && "opacity-35 blur-[2px]")}>
        {isRings ? (
          <div className="grid grid-cols-4 gap-1.5">
            <div className="rounded-[11px] py-1.5" style={{ backgroundColor: skin.subBg }}>
              <StudioRing pctVal={cpuPct} track={skin.trackBg} fill={skin.okHex} fg={skin.fg} label="CPU" />
            </div>
            <div className="rounded-[11px] py-1.5" style={{ backgroundColor: skin.subBg }}>
              <StudioRing pctVal={memUsedPct} track={skin.trackBg} fill={skin.accent} fg={skin.fg} label="内存" />
            </div>
            <div className="rounded-[11px] py-1.5" style={{ backgroundColor: skin.subBg }}>
              <StudioRing pctVal={diskPct} track={skin.trackBg} fill="#8b5cf6" fg={skin.fg} label="磁盘" />
            </div>
            <div className="rounded-[11px] py-1.5" style={{ backgroundColor: skin.subBg }}>
              <StudioRing
                pctVal={trafficPct}
                track={skin.trackBg}
                fill="#f59e0b"
                fg={skin.fg}
                label="流量"
              />
            </div>
          </div>
        ) : (
          <div className="tnum grid grid-cols-2 gap-1.5">
            {(
              [
                ["CPU", cpuPct, skin.okHex],
                ["内存", memUsedPct, skin.accent],
                ["磁盘", diskPct, "#8b5cf6"],
                ["剩余", remainPct, skin.accent],
              ] as [string, number | null, string][]
            ).map(([k, v, c]) => (
              <div key={k} className="rounded-[9px] px-2.5 py-1.5" style={{ backgroundColor: skin.subBg }}>
                <div className="mb-1 flex justify-between text-[10px]">
                  <span style={{ color: skin.muted }}>{k}</span>
                  <strong style={{ color: skin.fg }}>{v !== null ? `${Math.round(v)}%` : "—"}</strong>
                </div>
                <div className="h-[4.5px] overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                  <div className="h-full rounded-full" style={{ width: `${Math.max(4, v ?? 0)}%`, backgroundColor: c }} />
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="tnum grid grid-cols-2 gap-2 text-[10.5px] font-semibold">
          <div
            className="flex items-center justify-between rounded-full px-2.5 py-1"
            style={{
              backgroundColor: `rgba(${skin.okRgb},0.10)`,
              border: `1px solid rgba(${skin.okRgb},0.22)`,
              color: skin.okHex,
            }}
          >
            <span>↓</span>
            <span className="truncate">{m ? rate(m.net_rx) : "—"}</span>
          </div>
          <div
            className="flex items-center justify-between rounded-full px-2.5 py-1"
            style={{
              backgroundColor: skin.subBg,
              border: `1px solid ${skin.rowBorder}`,
              color: skin.fg,
            }}
          >
            <span>↑</span>
            <span className="truncate">{m ? rate(m.net_tx) : "—"}</span>
          </div>
        </div>

        {renderTripleTelemetry()}
      </div>

      {billingRow}
      {offlineOverlay}
    </article>
  )
})
