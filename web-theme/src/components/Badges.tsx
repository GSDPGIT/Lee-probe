import { useState } from "preact/hooks"
import type { Node, RouteInfo, UnlockInfo } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
import { cn } from "@/lib/cn"
import {
  cycleShort,
  deployed,
  expiresIn,
  FOREVER,
  isInMaintenance,
  money,
  monthlyCost,
  muteRemainingText,
  pair,
  remainingValue,
  shortMoney,
  sinceSeen,
  splitRemarks,
  uptime,
  useLiveRates,
} from "@/lib/format"
import { getLang, t as translate, useI18n, type LangCode } from "@/lib/i18n"

const ISO_FLAG_RE = /^[A-Z]{2}(?:-[A-Z]{2,3})?$/
const ISO2_RE = /^[A-Z]{2}$/

const LANG_OPTIONS: readonly [LangCode, string, string][] = [
  ["zh-CN", "中", "简体中文"],
  ["en-US", "EN", "English"],
  ["ja-JP", "JP", "日本語"],
]

const CARRIER_LABELS: Record<string, string> = {
  CT: "电信",
  CU: "联通",
  CM: "移动",
  INTL: "国际",
}

const EDGE_TONE_CLASS = {
  danger: "bg-danger/14 text-danger ring-danger/32",
  warn: "bg-warn/15 text-warn ring-warn/32",
  ok: "bg-online/12 text-online ring-online/26",
  info: "bg-brand/12 text-brand ring-brand/26",
} as const

const UNLOCK_SHORT_NAMES: Record<string, string> = {
  Netflix: "NF",
  "Disney+": "Disney+",
  YouTube: "YT",
  ChatGPT: "GPT",
  TikTok: "TikTok",
  "Prime Video": "Prime",
}

const ROUTE_STYLE_RULES: readonly [RegExp, string][] = [
  [
    /GIA|CN2/i,
    "bg-[oklch(0.76_0.15_80/0.16)] text-[oklch(0.45_0.14_75)] ring-[oklch(0.76_0.15_80/0.34)] dark:text-[oklch(0.85_0.13_82)]",
  ],
  [
    /9929|CUII/i,
    "bg-[oklch(0.68_0.15_225/0.14)] text-[oklch(0.45_0.14_230)] ring-[oklch(0.68_0.15_225/0.30)] dark:text-[oklch(0.81_0.13_225)]",
  ],
  [
    /CMIN2|CMI/i,
    "bg-[oklch(0.62_0.18_275/0.14)] text-[oklch(0.46_0.17_275)] ring-[oklch(0.62_0.18_275/0.30)] dark:text-[oklch(0.81_0.14_275)]",
  ],
]

export function CountryFlag({ code, className }: { code?: string; className?: string }) {
  const [broken, setBroken] = useState(false)
  const region = (code ?? "").trim().toUpperCase()
  if (!region) return null
  if (broken || !ISO_FLAG_RE.test(region)) {
    return (
      <span className="inline-flex shrink-0 items-center rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
        {region}
      </span>
    )
  }
  return (
    <img
      src={`/assets/flags/${region}.svg`}
      alt={region}
      title={region}
      loading="lazy"
      decoding="async"
      onError={() => setBroken(true)}
      className={cn(
        "h-3.5 w-[21px] shrink-0 rounded-[3px] object-cover ring-1 ring-black/10 dark:ring-white/15",
        className,
      )}
    />
  )
}

export function LangSwitcher() {
  const { lang, setLang } = useI18n()
  return (
    <div
      role="group"
      aria-label="Language"
      className="inline-flex h-8 items-center rounded-lg border bg-muted/60 p-0.5 text-[11px]"
    >
      {LANG_OPTIONS.map(([code, short, title]) => {
        const active = lang === code
        return (
          <button
            key={code}
            type="button"
            title={title}
            aria-pressed={active}
            onClick={() => void setLang(code)}
            className={cn(
              "inline-flex h-full items-center justify-center rounded-md px-2 font-semibold leading-none transition-all",
              active ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {short}
          </button>
        )
      })}
    </div>
  )
}

export function StatusBadge({ node, compact = false }: { node: Node; compact?: boolean }) {
  const { t, lang } = useI18n()

  if (isInMaintenance(node)) {
    return (
      <span
        title={muteRemainingText(node.mute_until)}
        className="tnum inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-maint/14 px-2 text-[11px] leading-none font-medium text-maint ring-1 ring-inset ring-maint/30"
      >
        <span className="text-[10px] leading-none">🛠️</span>
        <span>{t("maint")}</span>
      </span>
    )
  }

  const online = node.online
  const active = deployed(node)
  const verboseZh = !compact && lang === "zh-CN"

  let label = t("pending")
  if (online) {
    label = verboseZh && node.metrics ? `${t("online")} ${uptime(node.metrics.uptime)}` : t("online")
  } else if (active) {
    const downFor = sinceSeen(node)
    label = verboseZh ? `${t("offline")} ${downFor >= 60 ? uptime(downFor) : "刚刚"}` : t("offline")
  }

  const badgeTone = online
    ? "bg-online/10 text-online ring-online/25"
    : active
      ? "bg-danger/10 text-danger ring-danger/25"
      : "bg-muted text-muted-foreground ring-border"
  const dotTone = online ? "bg-online dot-pulse" : active ? "bg-danger" : "bg-muted-foreground/50"

  return (
    <span
      className={cn(
        "tnum inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-[11px] leading-none font-medium ring-1 ring-inset",
        badgeTone,
      )}
    >
      <span className={cn("size-1.5 rounded-full", dotTone)} />
      {label}
    </span>
  )
}

export type EdgePillItem = {
  key: string
  label: string
  title: string
  tone: "danger" | "warn" | "ok" | "info"
}

/** Progressive-disclosure telemetry pills; returns `[]` for healthy standard VPS nodes. */
export function collectEdgePills(node: Node, compact = false): EdgePillItem[] {
  const out: EdgePillItem[] = []

  if (node.net_diag === "ip_blocked") {
    out.push({
      key: "diag-ip",
      label: translate("ipBlocked"),
      title: `${translate("ipBlocked")} (ICMP & TCP cross-border unreachable while agent/global ok)`,
      tone: "danger",
    })
  } else if (node.net_diag === "port_blocked") {
    out.push({
      key: "diag-port",
      label: translate("portBlocked"),
      title: `${translate("portBlocked")} (ICMP reachable, service TCP port blocked)`,
      tone: "warn",
    })
  }

  if (node.rbl_hits?.length) {
    out.push({
      key: "rbl",
      label: `RBL ×${node.rbl_hits.length}`,
      title: `RBL DNSBL: ${node.rbl_hits.join(", ")}`,
      tone: "danger",
    })
  }

  const m = node.online ? node.metrics : null
  if (!m) return out

  const homelab: { rank: number; item: EdgePillItem }[] = []

  if (m.zfs?.length) {
    const fault = m.zfs.find((pool) => (pool.health || "").toUpperCase() !== "ONLINE")
    const state = fault ? fault.health.toUpperCase() : "ONLINE"
    homelab.push({
      rank: fault ? 0 : 2,
      item: {
        key: "zfs",
        label: compact && !fault ? "ZFS" : `ZFS ${state}`,
        title: m.zfs.map((z) => `zpool ${z.name}: ${z.health} (${pair(z.alloc, z.size)})`).join("\n"),
        tone: fault ? (state === "DEGRADED" ? "warn" : "danger") : "ok",
      },
    })
  }

  if (m.ups?.status) {
    const status = m.ups.status.toUpperCase()
    const onBattery = status.includes("OB") || status.includes("LB")
    const charge = m.ups.charge_pct != null ? `${Math.round(m.ups.charge_pct)}%` : status
    const parts = [
      `UPS: ${m.ups.status}`,
      m.ups.charge_pct != null ? `${Math.round(m.ups.charge_pct)}%` : "",
      m.ups.power_w != null ? `${Math.round(m.ups.power_w)}W` : "",
      m.ups.runtime_secs != null ? `续航 ${Math.round(m.ups.runtime_secs / 60)}m` : "",
    ]
    homelab.push({
      rank: onBattery ? 0 : 2,
      item: {
        key: "ups",
        label: onBattery ? translate("upsOnBattery") : `UPS ${charge}`,
        title: parts.filter(Boolean).join(" · "),
        tone: status.includes("LB") ? "danger" : onBattery ? "warn" : "ok",
      },
    })
  }

  if (m.pve && m.pve.lxc_total + m.pve.qemu_total > 0) {
    const running = m.pve.lxc_running + m.pve.qemu_running
    const total = m.pve.lxc_total + m.pve.qemu_total
    homelab.push({
      rank: 1,
      item: {
        key: "pve",
        label: `PVE ${running}/${total}`,
        title: `Proxmox VE: LXC ${m.pve.lxc_running}/${m.pve.lxc_total} · QEMU ${m.pve.qemu_running}/${m.pve.qemu_total}`,
        tone: "info",
      },
    })
  }

  homelab.sort((a, b) => a.rank - b.rank)
  for (const entry of homelab.slice(0, 2)) out.push(entry.item)
  return out
}

export function EdgeTelemetryPills({ node, compact = false }: { node: Node; compact?: boolean }) {
  useI18n()
  const items = collectEdgePills(node, compact)
  if (!items.length) return null
  return (
    <>
      {items.map((item) => (
        <span
          key={item.key}
          title={item.title}
          className={cn(
            "tnum inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset",
            EDGE_TONE_CLASS[item.tone],
          )}
        >
          {item.label}
        </span>
      ))}
    </>
  )
}

export function TempBadge({ temp }: { temp?: number }) {
  if (!temp || temp <= 0) return null
  const cls =
    temp >= 80
      ? "bg-danger/12 text-danger ring-danger/30"
      : temp >= 65
        ? "bg-warn/12 text-warn ring-warn/30"
        : "bg-muted/80 text-muted-foreground ring-border/70"

  return (
    <span
      title={`处理器温度 ${temp.toFixed(1)}°C`}
      className={cn("tnum inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset", cls)}
    >
      {Math.round(temp)}°C
    </span>
  )
}

/** Inline OOM, service-watch, GPU, and container telemetry micro-badges. */
export function WorkloadBadges({ node, compact = false }: { node: Node; compact?: boolean }) {
  const m = node.online ? node.metrics : null
  if (!m) return null

  const gpus = m.gpus ?? []
  const services = m.services ?? []
  const cTotal = m.containers_total ?? m.containers?.length ?? 0
  const cRunning = m.containers_running ?? m.containers?.filter((c) => c.state === "running").length ?? 0
  const showContainers = cTotal > 0 || m.containers_running !== undefined
  const oomCount = m.oom_kills ?? 0

  if (!gpus.length && !showContainers && !services.length && oomCount <= 0) return null

  const failedServices = services.filter((s) => !s.ok)
  const peakGpu = gpus.length ? Math.round(Math.max(...gpus.map((g) => g.util))) : 0

  return (
    <>
      {oomCount > 0 && (
        <span
          title={`内核/容器自启动以来累计触发 ${oomCount} 次 OOM Kill`}
          className="tnum inline-flex shrink-0 items-center gap-0.5 rounded bg-danger/14 px-1.5 py-0.5 text-[10px] font-semibold text-danger ring-1 ring-inset ring-danger/32"
        >
          OOM ×{oomCount}
        </span>
      )}
      {services.length > 0 && (
        <span
          title={services.map((s) => `${s.ok ? "✓" : "✕"} ${s.name} (${s.target}): ${s.detail}`).join("\n")}
          className={cn(
            "tnum inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset",
            failedServices.length
              ? "bg-danger/14 font-semibold text-danger ring-danger/32"
              : "bg-online/11 text-online ring-online/25",
          )}
        >
          <span>
            {failedServices.length
              ? compact
                ? `⚠${failedServices.length}异常`
                : `${failedServices.length} 服务异常`
              : compact
                ? `✓${services.length}`
                : `${services.length}/${services.length} 守护正常`}
          </span>
        </span>
      )}
      {gpus.length > 0 && (
        <span
          title={gpus.map((g) => `${g.name}: ${g.util.toFixed(1)}% · ${Math.round(g.temp)}°C`).join("\n")}
          className="tnum inline-flex shrink-0 items-center gap-1 rounded bg-[oklch(0.62_0.20_300/0.13)] px-1.5 py-0.5 text-[10px] font-medium text-[oklch(0.48_0.19_300)] ring-1 ring-inset ring-[oklch(0.62_0.20_300/0.28)] dark:text-[oklch(0.78_0.16_300)]"
        >
          <span>{gpus.length > 1 && !compact ? `${gpus.length}×GPU` : "GPU"}</span>
          <span>{peakGpu}%</span>
        </span>
      )}
      {showContainers && (
        <span
          title={`容器运行中 ${cRunning} / 总计 ${cTotal || cRunning}`}
          className={cn(
            "tnum inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset",
            cTotal > 0 && cRunning < cTotal
              ? "bg-warn/14 text-warn ring-warn/30"
              : "bg-[oklch(0.68_0.14_205/0.13)] text-[oklch(0.46_0.13_210)] ring-[oklch(0.68_0.14_205/0.28)] dark:text-[oklch(0.78_0.13_205)]",
          )}
        >
          <span className="text-[9px] leading-none">🐳</span>
          <span>{cTotal > 0 ? `${cRunning}/${cTotal}` : cRunning}</span>
        </span>
      )}
    </>
  )
}

export function carrierName(carrier: string): string {
  return CARRIER_LABELS[carrier.toUpperCase()] ?? carrier
}

export function routePillClass(line: string): string {
  for (const [pattern, cls] of ROUTE_STYLE_RULES) {
    if (pattern.test(line)) return cls
  }
  return "bg-muted/85 text-foreground/85 ring-border"
}

export type IpNativeInfo = {
  kind: "native" | "non_native" | "domestic"
  rirCountry: string
  nodeCountry: string
  label: string
  shortLabel: string
  detail: string
}

export function ipNativeStatus(node: Pick<Node, "country" | "ip_rir_country">): IpNativeInfo | null {
  const geo = (node.country ?? "").trim().toUpperCase()
  if (geo === "CN") {
    return {
      kind: "domestic",
      rirCountry: "CN",
      nodeCountry: "CN",
      label: "国内 IP · CN",
      shortLabel: "国内 IP",
      detail: "中国大陆国内服务器 IP",
    }
  }
  const rir = (node.ip_rir_country ?? "").trim().toUpperCase()
  if (!ISO2_RE.test(rir) || !ISO2_RE.test(geo)) return null
  if (rir === geo) {
    return {
      kind: "native",
      rirCountry: rir,
      nodeCountry: geo,
      label: `原生 IP · ${geo}`,
      shortLabel: "原生 IP",
      detail: `WHOIS 注册地与当前节点地区一致 (${geo})，属于原生 IP`,
    }
  }
  return {
    kind: "non_native",
    rirCountry: rir,
    nodeCountry: geo,
    label: `非原生 IP · 注册 ${rir}`,
    shortLabel: `非原生 · ${rir}`,
    detail: `WHOIS 注册地 (${rir}) ≠ 当前地区 (${geo})，属于广播 / 非原生 IP`,
  }
}

export function isCrossRegionUnlock(
  node: Pick<Node, "country">,
  unlock: Pick<UnlockInfo, "service" | "status" | "region">,
): boolean {
  if (unlock.status !== "ok") return false
  if (unlock.service === "Bilibili 港澳台" || unlock.service === "Bahamut") return false
  const geo = (node.country ?? "").trim().toUpperCase()
  const reg = (unlock.region ?? "").trim().toUpperCase()
  return ISO2_RE.test(geo) && ISO2_RE.test(reg) && reg !== geo
}

export function hasDnsCrossRegionUnlock(node: Pick<Node, "country">, unlocks?: UnlockInfo[]): boolean {
  return (unlocks ?? []).some((item) => isCrossRegionUnlock(node, item))
}

const IP_NATIVE_STYLES = {
  domestic: { pill: "bg-brand/12 text-brand ring-brand/28", dot: "bg-brand" },
  native: { pill: "bg-online/12 text-online ring-online/30", dot: "bg-online" },
  non_native: { pill: "bg-warn/12 text-warn ring-warn/30", dot: "bg-warn" },
} as const

export function IpNativeBadge({
  node,
  compact = false,
}: {
  node: Pick<Node, "country" | "ip_rir_country">
  compact?: boolean
}) {
  const status = ipNativeStatus(node)
  if (!status) return null
  const style = IP_NATIVE_STYLES[status.kind]
  return (
    <span
      title={status.detail}
      className={cn(
        "inline-flex items-center gap-1 rounded-full font-semibold ring-1 ring-inset",
        compact ? "px-1.5 py-px text-[10px]" : "px-2 py-0.5 text-[10.5px]",
        style.pill,
      )}
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", style.dot)} />
      {compact ? status.shortLabel : status.label}
    </span>
  )
}

export function unlockShortLabel(u: UnlockInfo): string {
  const en = getLang().startsWith("en")
  let name = UNLOCK_SHORT_NAMES[u.service]
  if (!name) {
    if (u.service === "Bilibili 港澳台") name = en ? "Bilibili HKTW" : "B站港澳台"
    else if (u.service === "Bahamut") name = en ? "Bahamut" : "动画疯"
    else name = u.service
  }
  return u.region ? `${name} ${u.region}` : name
}

export function RouteUnlockPills({
  routes,
  unlocks,
  compact = false,
}: {
  routes?: RouteInfo[]
  unlocks?: UnlockInfo[]
  compact?: boolean
}) {
  const allRoutes = routes ?? []
  const okUnlocks = (unlocks ?? []).filter((u) => u.status === "ok" || u.status === "org")
  if (!allRoutes.length && !okUnlocks.length) return null

  const visibleRoutes = allRoutes.slice(0, compact ? 2 : 3)
  const visibleUnlocks = okUnlocks.slice(0, compact ? 2 : 4)
  const hiddenCount =
    allRoutes.length - visibleRoutes.length + (okUnlocks.length - visibleUnlocks.length)

  return (
    <div className="flex flex-wrap items-center gap-1">
      {visibleRoutes.map((route, i) => {
        const carrier = carrierName(route.carrier)
        const rtt = route.rtt_ms != null ? ` · ${route.rtt_ms}ms` : ""
        return (
          <span
            key={`r-${route.carrier}-${i}`}
            title={`${carrier}回程: ${route.line} (${route.detail})${rtt}`}
            className={cn(
              "tnum inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset",
              routePillClass(route.line),
            )}
          >
            {compact ? route.line : `${carrier} ${route.line}`}
          </span>
        )
      })}
      {visibleUnlocks.map((u, i) => {
        const orgOnly = u.status === "org"
        return (
          <span
            key={`u-${u.service}-${i}`}
            title={`${u.service}${u.region ? ` (${u.region})` : ""}: ${orgOnly ? "仅解锁自制剧" : "原生全量解锁"}`}
            className={cn(
              "inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset",
              orgOnly
                ? "bg-warn/12 text-warn ring-warn/28"
                : "bg-[oklch(0.66_0.16_165/0.12)] text-[oklch(0.44_0.14_165)] ring-[oklch(0.66_0.16_165/0.26)] dark:text-[oklch(0.80_0.14_165)]",
            )}
          >
            <span>{unlockShortLabel(u)}</span>
            {orgOnly && <span className="text-[9px] opacity-80">自制</span>}
          </span>
        )
      })}
      {hiddenCount > 0 && <span className="tnum text-[10px] text-muted-foreground">+{hiddenCount}</span>}
    </div>
  )
}

export function RemarkPills({
  node,
  max,
}: {
  node: Pick<Node, "public_remark" | "remark">
  max?: number
}) {
  const tags = splitRemarks(node.public_remark || node.remark)
  if (!tags.length) return null
  const shown = max ? tags.slice(0, max) : tags
  return (
    <div className="flex flex-wrap items-center gap-1">
      {shown.map((tag, i) => (
        <span
          key={`${tag}-${i}`}
          title={tag}
          className="inline-flex max-w-44 truncate rounded-md bg-brand/8 px-1.5 py-0.5 text-[10px] font-medium text-brand ring-1 ring-inset ring-brand/18 dark:bg-brand/12 dark:ring-brand/25"
        >
          {tag}
        </span>
      ))}
      {max && tags.length > max && (
        <span className="tnum text-[10px] text-muted-foreground">+{tags.length - max}</span>
      )}
    </div>
  )
}

export function BillingBadges({
  node,
  targetCurrency,
  compact = false,
  showFreeBadge = false,
  fullRow = false,
}: {
  node: Node
  targetCurrency: TargetCurrency
  compact?: boolean
  showFreeBadge?: boolean
  fullRow?: boolean
}) {
  useLiveRates()
  const days = expiresIn(node)
  const rem = remainingValue(node, targetCurrency)
  const annual = monthlyCost(node, targetCurrency) * 12
  const priced = node.price > 0

  const tooltip = [
    priced ? `原价: ${money(node.price, node.currency)}/${cycleShort(node.billing_cycle)}` : "免费 / 未定价",
    annual > 0 ? `折算年费: ${shortMoney(annual, targetCurrency)}/年` : "",
    rem !== null && rem > 0 ? `剩余价值: ${shortMoney(rem, targetCurrency)}` : "",
  ]
    .filter(Boolean)
    .join(" · ")

  const expiryPill =
    days === null ? (
      <span
        title="长期有效 / 永不到期"
        className="inline-flex h-5 items-center rounded bg-muted/50 px-1.5 leading-none text-muted-foreground"
      >
        {FOREVER}
      </span>
    ) : days < 0 ? (
      <span className="inline-flex h-5 items-center rounded bg-danger/12 px-1.5 leading-none font-medium text-danger ring-1 ring-inset ring-danger/25">
        已过期 {-days}天
      </span>
    ) : (
      <span
        className={cn(
          "inline-flex h-5 items-center rounded px-1.5 leading-none",
          days <= 7
            ? "bg-warn/14 font-medium text-warn ring-1 ring-inset ring-warn/30"
            : "bg-muted/50 text-muted-foreground",
        )}
      >
        {days === 0 ? "今日到期" : `${days}天`}
      </span>
    )

  const showPriceBlock = fullRow || !compact
  const priceTag = showPriceBlock ? (
    priced ? (
      <span className="inline-flex h-5 items-center rounded bg-muted/75 px-1.5 leading-none text-muted-foreground">
        {shortMoney(node.price, node.currency)}/{cycleShort(node.billing_cycle)}
      </span>
    ) : showFreeBadge ? (
      <span className="inline-flex h-5 items-center rounded bg-muted/65 px-1.5 leading-none text-muted-foreground/85">
        免费
      </span>
    ) : null
  ) : null

  const remTag =
    rem !== null && rem > 0 ? (
      <span
        title={tooltip || `按当前周期剩余天数折算为 ${targetCurrency} 的剩余价值`}
        className="inline-flex h-5 items-center rounded bg-online/10 px-1.5 leading-none font-medium text-online ring-1 ring-inset ring-online/20"
      >
        剩 {shortMoney(rem, targetCurrency)}
      </span>
    ) : null

  if (fullRow) {
    return (
      <div className="tnum flex w-full items-center justify-between gap-1.5 text-[11px]" title={tooltip || undefined}>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {priceTag}
          {remTag}
        </div>
        <div className="shrink-0">{expiryPill}</div>
      </div>
    )
  }

  return (
    <div className="tnum flex flex-wrap items-center justify-end gap-1 text-[11px]" title={tooltip || undefined}>
      {priceTag}
      {remTag}
      {expiryPill}
    </div>
  )
}
