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
import { useI18n } from "@/lib/i18n"
import {
  buildSlaSamples,
  latencyGradientFor,
  normalizeLatencySamples,
  slaBarStyle,
  type TelemetryBarSample as BarSample,
} from "@/lib/telemetryBars"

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
      ms: b.ms,
      tip: b.ok ? `${b.ms} ms` : "失败",
    }
  })
}

function StudioNeedles({
  samples,
  rgbTop,
  rgbBot,
  glowRgb,
  height = 34,
  widthPx = 3,
  sharp = false,
  latencyColored = false,
  dangerRgb = "248,113,113",
}: {
  samples: BarSample[]
  rgbTop: string
  rgbBot: string
  glowRgb: string | null
  height?: number
  widthPx?: number
  sharp?: boolean
  latencyColored?: boolean
  dangerRgb?: string
}) {
  const n = Math.max(1, samples.length)
  return (
    <div className="flex w-full items-end justify-between gap-[2px]" style={{ height: `${height}px` }}>
      {samples.map((b, i) => {
        const t = n > 1 ? i / (n - 1) : 1
        const ease = Math.pow(t, 1.35)
        const a1 = (0.2 + 0.8 * ease).toFixed(2)
        const a2 = (0.08 + 0.48 * ease).toFixed(2)
        const tone = latencyColored ? latencyGradientFor(b.ms, b.ok, rgbTop, rgbBot, dangerRgb) : null
        const top = tone ? tone.topRgb : b.ok ? rgbTop : dangerRgb
        const bot = tone ? tone.botRgb : b.ok ? rgbBot : dangerRgb
        const glow =
          b.ok && glowRgb && t > 0.62 && b.pct > 44
            ? `0 0 ${Math.round(5 + t * 8)}px rgba(${tone ? tone.topRgb : glowRgb},${(0.22 + t * 0.42).toFixed(2)})`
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
  latencyColored = false,
  dangerRgb = "248,113,113",
}: {
  samples: BarSample[]
  rgbTop: string
  rgbBot: string
  glowRgb: string | null
  height?: number
  sharp?: boolean
  latencyColored?: boolean
  dangerRgb?: string
}) {
  const n = Math.max(1, samples.length)
  return (
    <div className="flex w-full items-end gap-[2.5px]" style={{ height: `${height}px` }}>
      {samples.map((b, i) => {
        const t = n > 1 ? i / (n - 1) : 1
        const ease = Math.pow(t, 1.3)
        const a1 = (0.22 + 0.78 * ease).toFixed(2)
        const a2 = (0.1 + 0.54 * ease).toFixed(2)
        const tone = latencyColored ? latencyGradientFor(b.ms, b.ok, rgbTop, rgbBot, dangerRgb) : null
        const top = tone ? tone.topRgb : b.ok ? rgbTop : dangerRgb
        const bot = tone ? tone.botRgb : b.ok ? rgbBot : dangerRgb
        const glow =
          b.ok && glowRgb && t > 0.68 && b.pct > 48
            ? `0 0 8px rgba(${tone ? tone.topRgb : glowRgb},${(0.2 + t * 0.34).toFixed(2)})`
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

function StudioSlaBars({
  samples,
  rgbTop,
  rgbBot,
  height = 13,
  sharp = false,
  dangerRgb = "248,113,113",
}: {
  samples: BarSample[]
  rgbTop: string
  rgbBot: string
  height?: number
  sharp?: boolean
  dangerRgb?: string
}) {
  const n = Math.max(1, samples.length)
  return (
    <div className="flex w-full items-end gap-[2.5px]" style={{ height: `${height}px` }}>
      {samples.map((b, i) => {
        const t = n > 1 ? i / (n - 1) : 1
        const ease = Math.pow(t, 1.15)
        const st = slaBarStyle(b.sla, rgbTop, rgbBot, dangerRgb)
        const isPartialOrDown = st.ghostBg !== null
        const a1 = isPartialOrDown ? "0.96" : (0.38 + 0.62 * ease).toFixed(2)
        const a2 = isPartialOrDown ? "0.78" : (0.22 + 0.56 * ease).toFixed(2)
        const rad = sharp ? "1.5px" : "3px"
        return (
          <div
            key={i}
            title={b.tip}
            className="flex h-full flex-1 items-end overflow-hidden"
            style={{
              borderRadius: rad,
              backgroundColor: st.ghostBg ?? "transparent",
            }}
          >
            <div
              className="w-full transition-transform duration-150 hover:scale-y-105"
              style={{
                height: `${b.pct}%`,
                borderRadius: rad,
                background: `linear-gradient(180deg, rgba(${st.topRgb},${a1}) 0%, rgba(${st.botRgb},${a2}) 100%)`,
              }}
            />
          </div>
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
  onHoverEnter?: (node: Node, el: HTMLElement, clientY: number) => void
  onHoverLeave?: (nodeId: number, clientX: number, clientY: number, relatedTarget: EventTarget | null) => void
}) {
  const { lang } = useI18n()
  const isEn = lang.startsWith("en")
  const m = node.metrics
  const isDep = deployed(node)
  const inMaint = isInMaintenance(node)
  const isDown = isDep && !node.online
  const base = baseOf(node)
  const mUsed = monthUsage(node)

  const formatUptimeLoc = (secs: number) => {
    if (!isEn) return uptime(secs)
    if (!secs || secs < 1) return "—"
    const d = Math.floor(secs / 86400)
    const h = Math.floor((secs % 86400) / 3600)
    const mins = Math.floor((secs % 3600) / 60)
    return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${mins}m` : `${Math.max(1, mins)}m`
  }
  const formatCycleLoc = (billing: string) => {
    if (!isEn) return cycleShort(billing)
    const c = (billing || "").toLowerCase()
    if (c === "once") return "once"
    if (c === "yearly" || c === "annual") return "yr"
    if (c === "quarterly") return "qtr"
    if (c === "semiannually" || c === "halfyear") return "6m"
    return "mo"
  }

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
  const resetBadge = isEn
    ? (resetDays !== null ? `Reset ${resetDays}d` : "Monthly")
    : (resetDays !== null ? `${resetDays}天重置` : "月度重置")

  const daysLeft = expiresIn(node)
  const remVal = showBilling ? remainingValue(node, targetCurrency) : null
  const priceTag = showBilling && node.price > 0 ? `${money(node.price, node.currency)}/${formatCycleLoc(node.billing_cycle)}` : null
  const remTag = remVal !== null && remVal > 0 ? `${isEn ? "Rem" : "剩"} ${shortMoney(remVal, targetCurrency)}` : null
  const expiryTag = daysLeft === null ? "∞" : daysLeft < 0 ? (isEn ? "Expired" : "已到期") : (isEn ? `${daysLeft}d` : `${daysLeft}天`)
  const uptimeText = node.online && m
    ? formatUptimeLoc(m.uptime)
    : inMaint
      ? (isEn ? "Maint" : "维护中")
      : isDown
        ? (isEn ? "Offline" : "离线")
        : (isEn ? "Pending" : "待接入")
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
  const row1Name = primaryPush?.name || primaryProbe?.name || (isEn ? "Link Monitor" : "链路监控")
  const row1MsText = primaryPush
    ? primaryPush.last_ping_ms != null
      ? `${primaryPush.last_ping_ms} ms`
      : primaryPush.last_status === "ok"
        ? (isEn ? "OK" : "正常")
        : (isEn ? "Timeout" : "超时")
    : primaryProbe
      ? primaryProbe.latest_ms != null && primaryProbe.latest_ms >= 0
        ? `${primaryProbe.latest_ms} ms`
        : (isEn ? "Offline" : "离线")
      : "—"
  const failWord = isEn ? "Fail" : "请求失败率"
  const row1LossText = primaryPush
    ? `${failWord} ${(primaryPush.fail_rate_1h ?? 0).toFixed(1)}%`
    : primaryProbe
      ? `${failWord} ${(primaryProbe.fail_rate ?? 0).toFixed(1)}%`
      : (isEn ? "No data" : "无数据")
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
      : Array.from({ length: linkSlots }, () => ({ pct: 18, ok: true, tip: isEn ? "No data" : "无数据" }))

  const phEnabled = probePlaceholder?.probe_placeholder_enabled ?? true
  const phTitle = isEn ? "OpenAI API" : (probePlaceholder?.probe_placeholder_title?.trim() || "OpenAI 响应")
  const phLabel = isEn ? "Off" : (probePlaceholder?.probe_placeholder_label?.trim() || "关闭")
  const phTone = PLACEHOLDER_RGB[probePlaceholder?.probe_placeholder_color || "red"] ?? {
    hex: skin.offHex,
    rgb: skin.offRgb,
  }
  const showRow2 = Boolean(secondaryProbe) || phEnabled
  const row2Bound = Boolean(secondaryProbe)
  const row2HasLatest = Boolean(secondaryProbe && secondaryProbe.latest_ms != null && secondaryProbe.latest_ms >= 0)
  const row2Name = secondaryProbe?.name || phTitle
  const row2MsText = row2Bound ? (row2HasLatest ? `${secondaryProbe!.latest_ms} ms` : (isEn ? "Timeout" : "超时")) : ""
  const row2FailRate = secondaryProbe?.fail_rate ?? 0
  const row2RightText = row2Bound ? `${failWord} ${row2FailRate.toFixed(1)}%` : phLabel
  const row2RightColor =
    row2Bound && row2FailRate >= 20 ? (skin.dark ? "#fbbf24" : "#d97706") : skin.okHex
  const row2Slots = Math.max(12, Math.min(36, probeStripBars))
  const row2Samples: BarSample[] = secondaryProbe
    ? normalizeLatencySamples(
        (secondaryProbe.bars ?? []).map((b) => ({ ms: b.ms, ok: b.ok })),
        row2Slots,
      )
    : Array.from({ length: row2Slots }, (_, i) => ({
        pct: 22 + (i % 3) * 8,
        ok: true,
        tip: phLabel,
      }))
  const row2LatestTone = row2Bound
    ? latencyGradientFor(secondaryProbe!.latest_ms, row2HasLatest, skin.barTopRgb, skin.barBotRgb, "248,113,113", skin.dark)
    : null
  const row2Rgb = row2LatestTone ? row2LatestTone.topRgb : phTone.rgb
  const row2Hex = row2LatestTone ? row2LatestTone.hex : phTone.hex

  const slaSlots = Math.max(12, Math.min(36, slaStripBars))
  const slaVal = node.sla_30d ?? null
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
      if (!row2Bound) {
        return <StudioCapsules samples={row2Samples} rgb={row2Rgb} height={10} sharp={skin.sharp} ramp={false} />
      }
      if (mode === "m2") return <StudioNeedles samples={row2Samples} rgbTop={skin.barTopRgb} rgbBot={skin.barBotRgb} glowRgb={skin.glowRgb} height={22} widthPx={2.6} sharp={skin.sharp} latencyColored />
      if (mode === "m5") return <StudioNeedles samples={row2Samples} rgbTop={skin.barTopRgb} rgbBot={skin.barBotRgb} glowRgb={null} height={20} widthPx={2.5} sharp={skin.sharp} latencyColored />
      if (mode === "m7") return <StudioBoldBars samples={row2Samples} rgbTop={skin.barTopRgb} rgbBot={skin.barBotRgb} glowRgb={skin.glowRgb} height={20} sharp latencyColored />
      return <StudioBoldBars samples={row2Samples} rgbTop={skin.barTopRgb} rgbBot={skin.barBotRgb} glowRgb={skin.glowRgb} height={22} sharp={skin.sharp} latencyColored />
    }
    const renderG3 = () => {
      if (mode === "m1" || mode === "m5") return <StudioSlaBars samples={slaSamples} rgbTop={skin.barTopRgb} rgbBot={skin.slaRgb} height={14} sharp={skin.sharp} />
      if (mode === "m2") return <StudioSlaBars samples={slaSamples} rgbTop={skin.barTopRgb} rgbBot={skin.slaRgb} height={14} sharp={skin.sharp} />
      if (mode === "m7") return <StudioSlaBars samples={slaSamples} rgbTop={skin.barTopRgb} rgbBot={skin.slaRgb} height={11} sharp />
      return <StudioSlaBars samples={slaSamples} rgbTop={skin.barTopRgb} rgbBot={skin.slaRgb} height={13} sharp={skin.sharp} />
    }

    return (
      <div className="flex flex-col gap-2">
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
              {row2Bound ? (
                <span className="tnum shrink-0 text-[10px]" style={{ color: row2RightColor }}>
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
                  {isEn ? "30d Uptime" : "30 天在线率"}
                </span>
              </span>
              <span className="tnum font-bold" style={{ color: skin.slaHex }}>
                {slaVal != null ? `${slaVal.toFixed(2)}%` : "—"}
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
      title={isEn ? "Share node card" : "生成节点卡片分享"}
      aria-label={isEn ? "Share node" : "分享节点"}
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

  const cardRadius = skin.sharp ? "6px" : skin.glass ? "22px" : "16px"
  const cardStyle: Record<string, string | undefined> = {
    background: skin.cardBg,
    color: skin.fg,
    border: `1px solid ${skin.border}`,
    borderTopColor: skin.topHighlight ?? undefined,
    borderRadius: cardRadius,
    backdropFilter: skin.glass ? "blur(22px)" : undefined,
    WebkitBackdropFilter: skin.glass ? "blur(22px)" : undefined,
    boxShadow: skin.dark
      ? "inset 0 1px 0 rgba(255,255,255,0.08), 0 14px 34px -10px rgba(0,0,0,0.48)"
      : "0 1px 2px rgba(15,23,42,0.045), 0 10px 26px -12px rgba(15,23,42,0.10)",
    "--fx-rgb": skin.barTopRgb,
    "--fx-bot-rgb": skin.barBotRgb,
    "--fx-ok-rgb": skin.okRgb,
    "--fx-accent": skin.accent,
  }

  const updateCursorVars = (e: MouseEvent) => {
    const el = e.currentTarget as HTMLElement
    const rect = el.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    const px = (x / rect.width) * 100
    const py = (y / rect.height) * 100
    el.style.setProperty("--mx", `${x.toFixed(1)}px`)
    el.style.setProperty("--my", `${y.toFixed(1)}px`)
    el.style.setProperty("--mpx", `${px.toFixed(1)}%`)
    el.style.setProperty("--mpy", `${py.toFixed(1)}%`)
    if (skin.id === "s788") {
      // Subtle Apple Silicon M4 anodized 3D tilt (±1.35 deg max)
      const rx = ((0.5 - y / rect.height) * 2.7).toFixed(2)
      const ry = ((x / rect.width - 0.5) * 2.7).toFixed(2)
      el.style.setProperty("--rx", `${rx}deg`)
      el.style.setProperty("--ry", `${ry}deg`)
    }
  }

  const interactiveProps = {
    role: "button" as const,
    tabIndex: 0,
    "data-skin-fx": skin.id,
    "data-skin-tone": skin.dark ? "dark" : "light",
    onMouseEnter: (e: MouseEvent) => {
      updateCursorVars(e)
      onWarmDetail()
      onHoverEnter?.(node, e.currentTarget as HTMLElement, e.clientY)
    },
    onMouseMove: (e: MouseEvent) => {
      updateCursorVars(e)
      onHoverEnter?.(node, e.currentTarget as HTMLElement, e.clientY)
    },
    onMouseLeave: (e: MouseEvent) => {
      const el = e.currentTarget as HTMLElement
      el.style.setProperty("--rx", "0deg")
      el.style.setProperty("--ry", "0deg")
      onHoverLeave?.(node.id, e.clientX, e.clientY, e.relatedTarget)
    },
    onClick: () => {
      onHoverLeave?.(node.id, -9999, -9999, null)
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
                <span>{node.traffic_limit > 0 ? (isEn ? "Monthly Quota" : "月流量余量") : (isEn ? "CPU Headroom" : "算力余量")}</span>
                <span className="tnum">{node.traffic_limit > 0 ? resetBadge : `${node.cpu_cores}${isEn ? "C" : " 核"}`}</span>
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
                <div className="text-[9.5px]" style={{ color: skin.muted }}>{isEn ? "MEM" : "内存"}</div>
                <div className="text-[13px] font-bold">{memUsedPct !== null ? `${Math.round(memUsedPct)}%` : "—"}</div>
              </div>
              <div>
                <div className="text-[9.5px]" style={{ color: skin.muted }}>{isEn ? "DISK" : "磁盘"}</div>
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
          className={cn("tnum flex flex-col gap-2 rounded-[4px] p-2.5 text-[10px]", isDown && "opacity-35 blur-[2px]")}
          style={{ backgroundColor: skin.subBg, border: `1px solid ${skin.rowBorder}`, color: skin.fg }}
        >
          <div className="grid grid-cols-2 gap-x-3 gap-y-2">
            {(
              [
                ["CPU", cpuPct, false],
                ["MEM", memUsedPct, false],
                ["DSK", diskPct, false],
                ["REM", remainPct, true],
              ] as [string, number | null, boolean][]
            ).map(([label, val, isRemain]) => {
              const clamped = val === null ? 0 : Math.min(100, Math.max(0, Math.round(val)))
              const warnHigh = !isRemain && clamped >= 75
              const critHigh = !isRemain && clamped >= 90
              const barGrad = critHigh
                ? "linear-gradient(90deg, rgba(251,113,133,0.42) 0%, #fb7185 68%, #ffe4e6 100%)"
                : warnHigh
                  ? "linear-gradient(90deg, rgba(251,191,36,0.40) 0%, #fbbf24 68%, #fef3c7 100%)"
                  : isRemain
                    ? skin.dark
                      ? `linear-gradient(90deg, rgba(${skin.okRgb},0.30) 0%, rgba(${skin.okRgb},0.86) 68%, #ecfdf5 100%)`
                      : `linear-gradient(90deg, rgba(${skin.okRgb},0.55) 0%, ${skin.okHex} 100%)`
                    : skin.dark
                      ? `linear-gradient(90deg, rgba(${skin.barBotRgb},0.30) 0%, rgba(${skin.barTopRgb},0.88) 68%, #ffffff 100%)`
                      : `linear-gradient(90deg, rgba(${skin.barBotRgb},0.55) 0%, rgb(${skin.barTopRgb}) 100%)`
              const barGlow = skin.dark
                ? critHigh
                  ? "0 0 10px rgba(251,113,133,0.52)"
                  : warnHigh
                    ? "0 0 10px rgba(251,191,36,0.45)"
                    : isRemain
                      ? `0 0 10px rgba(${skin.okRgb},0.46)`
                      : `0 0 10px rgba(${skin.barTopRgb},0.46)`
                : "none"
              return (
                <div key={label} className="grid grid-cols-[26px_1fr_28px] items-center gap-1.5">
                  <span className="font-semibold tracking-wider" style={{ color: skin.muted }}>
                    {label}
                  </span>
                  <div
                    className="relative h-[6px] overflow-hidden rounded-[2px]"
                    style={{
                      backgroundColor: skin.trackBg,
                      boxShadow: skin.dark ? "inset 0 1px 2px rgba(0,0,0,0.55)" : "inset 0 1px 2px rgba(15,23,42,0.12)",
                    }}
                  >
                    {clamped > 0 && (
                      <div
                        className="relative h-full rounded-[2px] transition-all duration-300"
                        style={{
                          width: `${Math.max(5, clamped)}%`,
                          background: barGrad,
                          boxShadow: barGlow,
                        }}
                      >
                        {skin.dark && (
                          <span
                            aria-hidden="true"
                            className="absolute inset-y-0 right-0 w-[2px]"
                            style={{ backgroundColor: "#ffffff", boxShadow: "0 0 6px #ffffff" }}
                          />
                        )}
                      </div>
                    )}
                  </div>
                  <span className="text-right font-bold" style={{ color: skin.fg }}>
                    {val !== null ? `${clamped}%` : "—"}
                  </span>
                </div>
              )
            })}
          </div>
          <div
            className="flex items-center justify-between pt-1.5 text-[10px]"
            style={{ borderTop: `1px dashed ${skin.rowBorder}`, color: skin.muted }}
          >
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
              {isEn ? "REM" : "余量"}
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
                {node.os ? distroShort(node.os) : (isEn ? "Pending" : "等待上报")} · {node.cpu_cores}C · {isEn ? "Mo" : "月"} {compactBytes(mUsed, base)}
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
                {node.traffic_limit > 0 ? (isEn ? "Monthly Quota" : "月流量余量") : (isEn ? "Headroom" : "可用余量")}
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
              <span>{isEn ? "Mo" : "月"} {compactBytes(mUsed, base)}</span>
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

  // ===== tailscale-wide (s374 graphite / s396 editorial jet-black / s495 platinum rail) =====
  if (skin.arch === "tailscale-wide") {
    const leftRailStyle =
      skin.id === "s396"
        ? { borderLeft: skin.dark ? "3px solid rgba(248,250,252,0.52)" : "3px solid rgba(24,24,27,0.42)" }
        : skin.id === "s495"
          ? { borderLeft: `3px solid ${skin.accent}` }
          : {}
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, ...leftRailStyle }}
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
            <span>{isEn ? "Mo" : "月用"} {compactBytes(mUsed, base)}</span>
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

  // ===== 6l. Atelier Polished Architectures (#506, #516-#520, #537, #547, #556, #567/#570, #587) =====
  const isoCode = (node.country || "GL").toUpperCase().slice(0, 2)
  const etchedIso = (
    <span
      className="tnum shrink-0 rounded-[4px] px-1.5 py-0.5 text-[9.5px] font-bold tracking-wider"
      style={{
        backgroundColor: skin.subBg,
        border: `1px solid ${skin.border}`,
        color: skin.fg,
      }}
    >
      {isoCode}
    </span>
  )
  const gradPrimary = skin.dark
    ? `linear-gradient(135deg, #ffffff 0%, rgb(${skin.barTopRgb}) 100%)`
    : `linear-gradient(135deg, ${skin.fg} 0%, rgb(${skin.barTopRgb}) 100%)`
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

  // flighty-pass (3-col titanium cockpit boarding pass with circular punch notches)
  if (skin.arch === "flighty-pass") {
    return (
      <article
        {...interactiveProps}
        style={{ ...cardStyle, borderRadius: "18px" }}
        className="group relative flex flex-1 min-w-0 cursor-pointer flex-col overflow-hidden select-none transition-transform duration-150 hover:-translate-y-0.5"
      >
        <div
          className="px-4 py-3"
          style={{
            background: skin.dark
              ? "linear-gradient(135deg,#1d212b 0%,#14171f 100%)"
              : "linear-gradient(135deg,#eef2f7 0%,#e5ebf3 100%)",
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

  // #537 border-beam-2col (Linear 1px diagonal specular border + airy uncluttered 2-col split)
  if (skin.arch === "border-beam-2col") {
    return (
      <article
        {...interactiveProps}
        className="group relative flex flex-1 min-w-0 cursor-pointer rounded-[18px] p-px select-none transition-transform duration-150 hover:-translate-y-0.5"
        style={{
          background: skin.dark
            ? "linear-gradient(135deg, rgba(255,255,255,0.28) 0%, rgba(255,255,255,0.06) 35%, rgba(255,255,255,0.04) 70%, rgba(148,163,184,0.22) 100%)"
            : "linear-gradient(135deg, rgba(15,23,42,0.16) 0%, rgba(15,23,42,0.06) 45%, rgba(14,165,233,0.18) 100%)",
          boxShadow: skin.dark ? "0 22px 44px -18px rgba(0,0,0,0.8)" : "0 10px 26px -14px rgba(15,23,42,0.12)",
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
                {isEn ? "Mo" : "月"} {compactBytes(mUsed, base)}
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
                  <div className="h-[2.5px] overflow-hidden rounded-full" style={{ backgroundColor: skin.trackBg }}>
                    <div
                      className="h-full"
                      style={{
                        width: `${Math.max(4, v ?? 0)}%`,
                        background: skin.dark ? "linear-gradient(90deg,#94a3b8,#f8fafc)" : gradBar,
                      }}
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
                  {isoCode} · {node.cpu_cores}C · {isEn ? "Mo" : "月"} {compactBytes(mUsed, base)}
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

  // #788 Apple Silicon M4 Die-Bento 2-col (anodized silver / obsidian keynote titanium aesthetic)
  if (skin.arch === "mclaren-mono-2col") {
    const m4Shadow = skin.dark
      ? "inset 0 1px 0 rgba(255,255,255,0.18), 0 22px 54px -28px rgba(0,0,0,0.92)"
      : "inset 0 1px 0 rgba(255,255,255,0.98), 0 2px 6px rgba(15,23,42,0.04), 0 22px 48px -28px rgba(15,23,42,0.16)"
    const metalGrad = skin.dark
      ? "linear-gradient(180deg, #ffffff 0%, #d2d6e0 58%, #7c8394 100%)"
      : "linear-gradient(180deg, #111318 0%, #3d4350 70%, #6c7382 100%)"
    const waferDot = skin.dark ? "rgba(255,255,255,0.075)" : "rgba(15,23,42,0.065)"

    return (
      <article
        {...interactiveProps}
        style={{
          ...cardStyle,
          borderRadius: "22px",
          boxShadow: m4Shadow,
        }}
        className="group relative grid flex-1 min-w-0 cursor-pointer grid-cols-1 items-center gap-5 overflow-hidden p-5 select-none transition-all duration-300 hover:-translate-y-0.5 md:grid-cols-[1.02fr_1.18fr]"
      >
        {/* Subtle Apple Silicon wafer dot-matrix accent in top-right corner */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 right-0 h-28 w-40"
          style={{
            backgroundImage: `radial-gradient(${waferDot} 1.2px, transparent 1.2px)`,
            backgroundSize: "10px 10px",
            WebkitMaskImage: "radial-gradient(circle at 100% 0%, #000 18%, transparent 74%)",
            maskImage: "radial-gradient(circle at 100% 0%, #000 18%, transparent 74%)",
          }}
        />

        <div className="relative z-10 flex flex-col gap-3">
          {/* Header: Flag + SF Pro Title + Live Status Pill */}
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <CountryFlag code={node.country} />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <h3
                    className="truncate text-[14.5px] font-semibold tracking-[-0.02em]"
                    style={{ color: skin.fg }}
                  >
                    {node.name}
                  </h3>
                  {m?.temp && <TempBadge temp={m.temp} />}
                </div>
                <div className="tnum mt-0.5 flex items-center gap-1.5 text-[10.5px]" style={{ color: skin.muted }}>
                  <span>{node.os ? distroShort(node.os) : (isEn ? "Pending" : "等待上报")}</span>
                  <span className="opacity-40">·</span>
                  <span>{node.cpu_cores}C</span>
                  <span className="opacity-40">·</span>
                  <span>{isEn ? "Mo" : "月"} {compactBytes(mUsed, base)}</span>
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {shareBtn}
              <span
                className="tnum inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-semibold"
                style={{
                  backgroundColor: `rgba(${statusRgb},0.12)`,
                  color: statusColor,
                  border: `1px solid rgba(${statusRgb},0.26)`,
                }}
              >
                <span className="size-1.5 rounded-full" style={{ backgroundColor: statusColor }} />
                {uptimeText}
              </span>
            </div>
          </div>

          {/* Brushed Metallic Hero Quota Readout + Live Bandwidth */}
          <div className="flex items-end justify-between gap-3 pt-0.5">
            <div>
              <div
                className="font-mono text-[9.5px] font-semibold uppercase tracking-[0.08em]"
                style={{ color: skin.muted }}
              >
                {node.traffic_limit > 0
                  ? (isEn ? "QUOTA RESERVE" : "月流量余量")
                  : (isEn ? "HEADROOM" : "算力余量")}
              </div>
              <div
                className="tnum mt-0.5 text-[30px] font-bold leading-none tracking-[-0.04em]"
                style={{
                  backgroundImage: metalGrad,
                  WebkitBackgroundClip: "text",
                  backgroundClip: "text",
                  color: "transparent",
                }}
              >
                {remainPct !== null ? `${remainPct}%` : "—"}
              </div>
            </div>
            <div className="tnum flex flex-col items-end gap-0.5 text-[10.5px] font-medium" style={{ color: skin.muted }}>
              <span style={{ color: skin.okHex }}>↓ {m ? rate(m.net_rx) : "—"}</span>
              <span>↑ {m ? rate(m.net_tx) : "—"}</span>
            </div>
          </div>

          {/* 3 Machined Anodized Micro-Tiles (CPU / MEM / DISK) */}
          <div className={cn("tnum grid grid-cols-3 gap-2", isDown && "opacity-35 blur-[2px]")}>
            {(
              [
                ["CPU", cpuPct, skin.okHex],
                [isEn ? "MEM" : "内存", memUsedPct, skin.accent],
                [isEn ? "DISK" : "磁盘", diskPct, skin.dark ? "#a78bfa" : "#6366f1"],
              ] as [string, number | null, string][]
            ).map(([label, val, fill]) => (
              <div
                key={label}
                className="rounded-[12px] px-2.5 py-2"
                style={{
                  backgroundColor: skin.subBg,
                  border: `1px solid ${skin.rowBorder}`,
                }}
              >
                <div className="flex items-baseline justify-between gap-1">
                  <span className="font-mono text-[9.5px] font-medium" style={{ color: skin.muted }}>
                    {label}
                  </span>
                  <strong className="text-[12.5px] font-semibold tracking-[-0.02em]" style={{ color: skin.fg }}>
                    {val !== null ? `${Math.round(val)}%` : "—"}
                  </strong>
                </div>
                <div
                  className="mt-1.5 h-[3.5px] w-full overflow-hidden rounded-full"
                  style={{ backgroundColor: skin.trackBg }}
                >
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{ width: `${Math.max(4, val ?? 0)}%`, backgroundColor: fill }}
                  />
                </div>
              </div>
            ))}
          </div>

          <RemarkPills node={node} />
          {routeUnlockBlock}
          {quietAtelierFoot}
        </div>

        {/* Right Telemetry Die Module */}
        <div
          className={cn("relative z-10 min-w-0 md:border-l md:pl-5", isDown && "opacity-35 blur-[2px]")}
          style={{ borderColor: skin.rowBorder }}
        >
          {renderTripleTelemetry()}
        </div>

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
              <StudioRing pctVal={memUsedPct} track={skin.trackBg} fill={skin.accent} fg={skin.fg} label={isEn ? "MEM" : "内存"} />
            </div>
            <div className="rounded-[11px] py-1.5" style={{ backgroundColor: skin.subBg }}>
              <StudioRing pctVal={diskPct} track={skin.trackBg} fill="#8b5cf6" fg={skin.fg} label={isEn ? "DISK" : "磁盘"} />
            </div>
            <div className="rounded-[11px] py-1.5" style={{ backgroundColor: skin.subBg }}>
              <StudioRing
                pctVal={trafficPct}
                track={skin.trackBg}
                fill="#f59e0b"
                fg={skin.fg}
                label={isEn ? "NET" : "流量"}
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
