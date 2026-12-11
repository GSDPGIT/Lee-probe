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

export function CountryFlag({ code, className }: { code?: string; className?: string }) {
  const [failed, setFailed] = useState(false)
  if (!code) return null
  const upper = code.trim().toUpperCase()
  if (failed || !/^[A-Z]{2}(?:-[A-Z]{2,3})?$/.test(upper)) {
    return (
      <span className="inline-flex shrink-0 items-center rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
        {upper}
      </span>
    )
  }
  return (
    <img
      src={`/assets/flags/${upper}.svg`}
      alt={upper}
      title={upper}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className={cn("h-3.5 w-[21px] shrink-0 rounded-[3px] object-cover ring-1 ring-black/10 dark:ring-white/15", className)}
    />
  )
}

export function LangSwitcher() {
  const { lang, setLang } = useI18n()
  const opts: readonly [LangCode, string, string][] = [
    ["zh-CN", "中", "简体中文"],
    ["en-US", "EN", "English"],
    ["ja-JP", "JP", "日本語"],
  ]
  return (
    <div
      role="group"
      aria-label="Language"
      className="inline-flex h-8 items-center rounded-lg border bg-muted/60 p-0.5 text-[11px]"
    >
      {opts.map(([code, label, tip]) => (
        <button
          key={code}
          type="button"
          title={tip}
          aria-pressed={lang === code}
          onClick={() => void setLang(code)}
          className={cn(
            "inline-flex h-full items-center justify-center rounded-md px-2 font-semibold leading-none transition-all",
            lang === code
              ? "bg-card text-foreground shadow-2xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

export function StatusBadge({ node, compact = false }: { node: Node; compact?: boolean }) {
  const { t, lang } = useI18n()
  const inMaint = isInMaintenance(node)
  const isUp = node.online
  const isDep = deployed(node)
  const downSec = sinceSeen(node)

  if (inMaint) {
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

  const text = isUp
    ? compact || lang !== "zh-CN"
      ? t("online")
      : `${t("online")} ${node.metrics ? uptime(node.metrics.uptime) : ""}`.trim()
    : isDep
      ? compact || lang !== "zh-CN"
        ? t("offline")
        : `${t("offline")} ${downSec >= 60 ? uptime(downSec) : "刚刚"}`
      : t("pending")

  return (
    <span
      className={cn(
        "tnum inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-[11px] leading-none font-medium ring-1 ring-inset",
        isUp
          ? "bg-online/10 text-online ring-online/25"
          : isDep
            ? "bg-danger/10 text-danger ring-danger/25"
            : "bg-muted text-muted-foreground ring-border",
      )}
    >
      <span
        className={cn(
          "size-1.5 rounded-full",
          isUp ? "bg-online dot-pulse" : isDep ? "bg-danger" : "bg-muted-foreground/50",
        )}
      />
      {text}
    </span>
  )
}

export type EdgePillItem = {
  key: string
  label: string
  title: string
  tone: "danger" | "warn" | "ok" | "info"
}

/**
 * Pure progressive-disclosure pill builder (UI Iron Rule #1):
 * Returns `[]` on ordinary VPS nodes with no `net_diag`, empty `rbl_hits`, and no Homelab telemetry.
 */
export function collectEdgePills(node: Node, compact = false): EdgePillItem[] {
  const pills: EdgePillItem[] = []

  if (node.net_diag === "ip_blocked") {
    pills.push({
      key: "diag-ip",
      label: translate("ipBlocked"),
      title: `${translate("ipBlocked")} (ICMP & TCP cross-border unreachable while agent/global ok)`,
      tone: "danger",
    })
  } else if (node.net_diag === "port_blocked") {
    pills.push({
      key: "diag-port",
      label: translate("portBlocked"),
      title: `${translate("portBlocked")} (ICMP reachable, service TCP port blocked)`,
      tone: "warn",
    })
  }

  if (node.rbl_hits && node.rbl_hits.length > 0) {
    pills.push({
      key: "rbl",
      label: `RBL ×${node.rbl_hits.length}`,
      title: `RBL DNSBL: ${node.rbl_hits.join(", ")}`,
      tone: "danger",
    })
  }

  const m = node.online ? node.metrics : null
  if (m) {
    const homelab: { prio: number; item: EdgePillItem }[] = []

    if (m.zfs && m.zfs.length > 0) {
      const bad = m.zfs.find((z) => (z.health || "").toUpperCase() !== "ONLINE")
      const status = bad ? bad.health.toUpperCase() : "ONLINE"
      homelab.push({
        prio: bad ? 0 : 2,
        item: {
          key: "zfs",
          label: compact && !bad ? "ZFS" : `ZFS ${status}`,
          title: m.zfs.map((z) => `zpool ${z.name}: ${z.health} (${pair(z.alloc, z.size)})`).join("\n"),
          tone: bad ? (status === "DEGRADED" ? "warn" : "danger") : "ok",
        },
      })
    }

    if (m.ups && m.ups.status) {
      const st = m.ups.status.toUpperCase()
      const onBat = st.includes("OB") || st.includes("LB")
      const charge = m.ups.charge_pct != null ? `${Math.round(m.ups.charge_pct)}%` : st
      homelab.push({
        prio: onBat ? 0 : 2,
        item: {
          key: "ups",
          label: onBat ? translate("upsOnBattery") : `UPS ${charge}`,
          title: [
            `UPS: ${m.ups.status}`,
            m.ups.charge_pct != null ? `${Math.round(m.ups.charge_pct)}%` : "",
            m.ups.power_w != null ? `${Math.round(m.ups.power_w)}W` : "",
            m.ups.runtime_secs != null ? `续航 ${Math.round(m.ups.runtime_secs / 60)}m` : "",
          ]
            .filter(Boolean)
            .join(" · "),
          tone: st.includes("LB") ? "danger" : onBat ? "warn" : "ok",
        },
      })
    }

    if (m.pve && m.pve.lxc_total + m.pve.qemu_total > 0) {
      const run = m.pve.lxc_running + m.pve.qemu_running
      const tot = m.pve.lxc_total + m.pve.qemu_total
      homelab.push({
        prio: 1,
        item: {
          key: "pve",
          label: `PVE ${run}/${tot}`,
          title: `Proxmox VE: LXC ${m.pve.lxc_running}/${m.pve.lxc_total} · QEMU ${m.pve.qemu_running}/${m.pve.qemu_total}`,
          tone: "info",
        },
      })
    }

    homelab.sort((a, b) => a.prio - b.prio)
    for (const h of homelab.slice(0, 2)) {
      pills.push(h.item)
    }
  }

  return pills
}

export function EdgeTelemetryPills({ node, compact = false }: { node: Node; compact?: boolean }) {
  useI18n()
  const pills = collectEdgePills(node, compact)
  if (pills.length === 0) return null

  return (
    <>
      {pills.map((p) => (
        <span
          key={p.key}
          title={p.title}
          className={cn(
            "tnum inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset",
            p.tone === "danger"
              ? "bg-danger/14 text-danger ring-danger/32"
              : p.tone === "warn"
                ? "bg-warn/15 text-warn ring-warn/32"
                : p.tone === "ok"
                  ? "bg-online/12 text-online ring-online/26"
                  : "bg-brand/12 text-brand ring-brand/26",
          )}
        >
          {p.label}
        </span>
      ))}
    </>
  )
}

export function TempBadge({ temp }: { temp?: number }) {
  if (!temp || temp <= 0) return null
  const hot = temp >= 80
  const warm = temp >= 65
  return (
    <span
      title={`处理器温度 ${temp.toFixed(1)}°C`}
      className={cn(
        "tnum inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset",
        hot
          ? "bg-danger/12 text-danger ring-danger/30"
          : warm
            ? "bg-warn/12 text-warn ring-warn/30"
            : "bg-muted/80 text-muted-foreground ring-border/70",
      )}
    >
      {Math.round(temp)}°C
    </span>
  )
}

/** Compact GPU, Docker container, Service Watch & OOM micro-badges for cards and list rows. */
export function WorkloadBadges({ node, compact = false }: { node: Node; compact?: boolean }) {
  const m = node.online ? node.metrics : null
  if (!m) return null
  const gpus = m.gpus
  const hasGpu = !!(gpus && gpus.length > 0)
  const cTotal = m.containers_total ?? m.containers?.length ?? 0
  const cRun = m.containers_running ?? m.containers?.filter((c) => c.state === "running").length ?? 0
  const hasContainers = cTotal > 0 || m.containers_running !== undefined
  const services = m.services ?? []
  const hasServices = services.length > 0
  const downSvcs = hasServices ? services.filter((s) => !s.ok) : []
  const oomKills = m.oom_kills ?? 0

  if (!hasGpu && !hasContainers && !hasServices && oomKills <= 0) return null

  const maxGpuUtil = hasGpu ? Math.round(Math.max(...gpus!.map((g) => g.util))) : 0
  const gpuTitle = hasGpu
    ? gpus!.map((g) => `${g.name}: ${g.util.toFixed(1)}% · ${Math.round(g.temp)}°C`).join("\n")
    : undefined
  const svcTitle = hasServices
    ? services.map((s) => `${s.ok ? "✓" : "✕"} ${s.name} (${s.target}): ${s.detail}`).join("\n")
    : undefined

  return (
    <>
      {oomKills > 0 && (
        <span
          title={`内核/容器自启动以来累计触发 ${oomKills} 次 OOM Kill`}
          className="tnum inline-flex shrink-0 items-center gap-0.5 rounded bg-danger/14 px-1.5 py-0.5 text-[10px] font-semibold text-danger ring-1 ring-inset ring-danger/32"
        >
          OOM ×{oomKills}
        </span>
      )}
      {hasServices && (
        <span
          title={svcTitle}
          className={cn(
            "tnum inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset",
            downSvcs.length > 0
              ? "bg-danger/14 font-semibold text-danger ring-danger/32"
              : "bg-online/11 text-online ring-online/25",
          )}
        >
          {downSvcs.length > 0 ? (
            <span>{compact ? `⚠${downSvcs.length}异常` : `${downSvcs.length} 服务异常`}</span>
          ) : (
            <span>{compact ? `✓${services.length}` : `${services.length}/${services.length} 守护正常`}</span>
          )}
        </span>
      )}
      {hasGpu && (
        <span
          title={gpuTitle}
          className="tnum inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium bg-[oklch(0.62_0.20_300/0.13)] text-[oklch(0.48_0.19_300)] ring-1 ring-inset ring-[oklch(0.62_0.20_300/0.28)] dark:text-[oklch(0.78_0.16_300)]"
        >
          <span>{gpus!.length > 1 && !compact ? `${gpus!.length}×GPU` : "GPU"}</span>
          <span>{maxGpuUtil}%</span>
        </span>
      )}
      {hasContainers && (
        <span
          title={`容器运行中 ${cRun} / 总计 ${cTotal || cRun}`}
          className={cn(
            "tnum inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset",
            cTotal > 0 && cRun < cTotal
              ? "bg-warn/14 text-warn ring-warn/30"
              : "bg-[oklch(0.68_0.14_205/0.13)] text-[oklch(0.46_0.13_210)] ring-[oklch(0.68_0.14_205/0.28)] dark:text-[oklch(0.78_0.13_205)]",
          )}
        >
          <span className="text-[9px] leading-none">🐳</span>
          <span>{cTotal > 0 ? `${cRun}/${cTotal}` : cRun}</span>
        </span>
      )}
    </>
  )
}

export function carrierName(carrier: string): string {
  switch (carrier.toUpperCase()) {
    case "CT":
      return "电信"
    case "CU":
      return "联通"
    case "CM":
      return "移动"
    case "INTL":
      return "国际"
    default:
      return carrier
  }
}

export function routePillClass(line: string): string {
  const upper = line.toUpperCase()
  if (upper.includes("GIA") || upper.includes("CN2")) {
    return "bg-[oklch(0.76_0.15_80/0.16)] text-[oklch(0.45_0.14_75)] ring-[oklch(0.76_0.15_80/0.34)] dark:text-[oklch(0.85_0.13_82)]"
  }
  if (upper.includes("9929") || upper.includes("CUII")) {
    return "bg-[oklch(0.68_0.15_225/0.14)] text-[oklch(0.45_0.14_230)] ring-[oklch(0.68_0.15_225/0.30)] dark:text-[oklch(0.81_0.13_225)]"
  }
  if (upper.includes("CMIN2") || upper.includes("CMI")) {
    return "bg-[oklch(0.62_0.18_275/0.14)] text-[oklch(0.46_0.17_275)] ring-[oklch(0.62_0.18_275/0.30)] dark:text-[oklch(0.81_0.14_275)]"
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

/** Compares WHOIS registration country with node's effective region (NQ / IPQuality standard); domestic CN nodes always display 国内 IP. */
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
  if (!/^[A-Z]{2}$/.test(rir) || !/^[A-Z]{2}$/.test(geo)) return null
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
  u: Pick<UnlockInfo, "service" | "status" | "region">,
): boolean {
  if (u.status !== "ok") return false
  if (u.service === "Bilibili 港澳台" || u.service === "Bahamut") return false
  const geo = (node.country ?? "").trim().toUpperCase()
  const reg = (u.region ?? "").trim().toUpperCase()
  return /^[A-Z]{2}$/.test(geo) && /^[A-Z]{2}$/.test(reg) && reg !== geo
}

export function hasDnsCrossRegionUnlock(
  node: Pick<Node, "country">,
  unlocks?: UnlockInfo[],
): boolean {
  return (unlocks ?? []).some((u) => isCrossRegionUnlock(node, u))
}

export function IpNativeBadge({
  node,
  compact = false,
}: {
  node: Pick<Node, "country" | "ip_rir_country">
  compact?: boolean
}) {
  const info = ipNativeStatus(node)
  if (!info) return null
  const isNative = info.kind === "native"
  const isDomestic = info.kind === "domestic"
  return (
    <span
      title={info.detail}
      className={cn(
        "inline-flex items-center gap-1 rounded-full font-semibold ring-1 ring-inset",
        compact ? "px-1.5 py-px text-[10px]" : "px-2 py-0.5 text-[10.5px]",
        isDomestic
          ? "bg-brand/12 text-brand ring-brand/28"
          : isNative
            ? "bg-online/12 text-online ring-online/30"
            : "bg-warn/12 text-warn ring-warn/30",
      )}
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          isDomestic ? "bg-brand" : isNative ? "bg-online" : "bg-warn",
        )}
      />
      {compact ? info.shortLabel : info.label}
    </span>
  )
}

export function unlockShortLabel(u: UnlockInfo): string {
  const isEn = getLang().startsWith("en")
  const svc =
    u.service === "Netflix"
      ? "NF"
      : u.service === "Disney+"
        ? "Disney+"
        : u.service === "YouTube"
          ? "YT"
          : u.service === "ChatGPT"
            ? "GPT"
            : u.service === "TikTok"
              ? "TikTok"
              : u.service === "Prime Video"
                ? "Prime"
                : u.service === "Bilibili 港澳台"
                  ? isEn
                    ? "Bilibili HKTW"
                    : "B站港澳台"
                  : u.service === "Bahamut"
                    ? isEn
                      ? "Bahamut"
                      : "动画疯"
                    : u.service
  return u.region ? `${svc} ${u.region}` : svc
}

/** Jewel-toned carrier return-route & streaming/AI unlock micro-pills. */
export function RouteUnlockPills({
  routes,
  unlocks,
  compact = false,
}: {
  routes?: RouteInfo[]
  unlocks?: UnlockInfo[]
  compact?: boolean
}) {
  const rList = routes ?? []
  const uList = (unlocks ?? []).filter((u) => u.status === "ok" || u.status === "org")
  if (rList.length === 0 && uList.length === 0) return null

  const maxR = compact ? 2 : 3
  const maxU = compact ? 2 : 4
  const shownR = rList.slice(0, maxR)
  const shownU = uList.slice(0, maxU)
  const extra = Math.max(0, rList.length - shownR.length) + Math.max(0, uList.length - shownU.length)

  return (
    <div className="flex flex-wrap items-center gap-1">
      {shownR.map((r, i) => {
        const cLabel = carrierName(r.carrier)
        const text = compact ? r.line : `${cLabel} ${r.line}`
        return (
          <span
            key={`r-${r.carrier}-${i}`}
            title={`${cLabel}回程: ${r.line} (${r.detail})${r.rtt_ms != null ? ` · ${r.rtt_ms}ms` : ""}`}
            className={cn(
              "tnum inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset",
              routePillClass(r.line),
            )}
          >
            {text}
          </span>
        )
      })}
      {shownU.map((u, i) => {
        const isOrg = u.status === "org"
        return (
          <span
            key={`u-${u.service}-${i}`}
            title={`${u.service}${u.region ? ` (${u.region})` : ""}: ${isOrg ? "仅解锁自制剧" : "原生全量解锁"}`}
            className={cn(
              "inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset",
              isOrg
                ? "bg-warn/12 text-warn ring-warn/28"
                : "bg-[oklch(0.66_0.16_165/0.12)] text-[oklch(0.44_0.14_165)] ring-[oklch(0.66_0.16_165/0.26)] dark:text-[oklch(0.80_0.14_165)]",
            )}
          >
            <span>{unlockShortLabel(u)}</span>
            {isOrg && <span className="text-[9px] opacity-80">自制</span>}
          </span>
        )
      })}
      {extra > 0 && <span className="tnum text-[10px] text-muted-foreground">+{extra}</span>}
    </div>
  )
}

export function RemarkPills({ node, max }: { node: Pick<Node, "public_remark" | "remark">; max?: number }) {
  const tags = splitRemarks(node.public_remark || node.remark)
  if (tags.length === 0) return null
  const shown = max ? tags.slice(0, max) : tags
  return (
    <div className="flex flex-wrap items-center gap-1">
      {shown.map((tag, i) => (
        <span
          key={`${tag}-${i}`}
          className="inline-flex max-w-44 truncate rounded-md bg-brand/8 px-1.5 py-0.5 text-[10px] font-medium text-brand ring-1 ring-inset ring-brand/18 dark:bg-brand/12 dark:ring-brand/25"
          title={tag}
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
  const annualTarget = monthlyCost(node, targetCurrency) * 12
  const hasPrice = node.price > 0
  const billingTip = [
    hasPrice ? `原价: ${money(node.price, node.currency)}/${cycleShort(node.billing_cycle)}` : "免费 / 未定价",
    annualTarget > 0 ? `折算年费: ${shortMoney(annualTarget, targetCurrency)}/年` : "",
    rem !== null && rem > 0 ? `剩余价值: ${shortMoney(rem, targetCurrency)}` : "",
  ]
    .filter(Boolean)
    .join(" · ")

  const expiryEl =
    days === null ? (
      <span
        className="inline-flex h-5 items-center rounded bg-muted/50 px-1.5 leading-none text-muted-foreground"
        title="长期有效 / 永不到期"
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

  if (fullRow) {
    return (
      <div
        className="tnum flex w-full items-center justify-between gap-1.5 text-[11px]"
        title={billingTip || undefined}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {hasPrice ? (
            <span className="inline-flex h-5 items-center rounded bg-muted/75 px-1.5 leading-none text-muted-foreground">
              {shortMoney(node.price, node.currency)}/{cycleShort(node.billing_cycle)}
            </span>
          ) : showFreeBadge ? (
            <span className="inline-flex h-5 items-center rounded bg-muted/65 px-1.5 leading-none text-muted-foreground/85">
              免费
            </span>
          ) : null}
          {rem !== null && rem > 0 && (
            <span
              title={billingTip || `按当前周期剩余天数折算为 ${targetCurrency} 的剩余价值`}
              className="inline-flex h-5 items-center rounded bg-online/10 px-1.5 leading-none font-medium text-online ring-1 ring-inset ring-online/20"
            >
              剩 {shortMoney(rem, targetCurrency)}
            </span>
          )}
        </div>
        <div className="shrink-0">{expiryEl}</div>
      </div>
    )
  }

  return (
    <div className="tnum flex flex-wrap items-center justify-end gap-1 text-[11px]" title={billingTip || undefined}>
      {!compact && hasPrice && (
        <span className="inline-flex h-5 items-center rounded bg-muted/75 px-1.5 leading-none text-muted-foreground">
          {shortMoney(node.price, node.currency)}/{cycleShort(node.billing_cycle)}
        </span>
      )}
      {!compact && !hasPrice && showFreeBadge && (
        <span className="inline-flex h-5 items-center rounded bg-muted/65 px-1.5 leading-none text-muted-foreground/85">
          免费
        </span>
      )}
      {rem !== null && rem > 0 && (
        <span
          title={billingTip || `按当前周期剩余天数折算为 ${targetCurrency} 的剩余价值`}
          className="inline-flex h-5 items-center rounded bg-online/10 px-1.5 leading-none font-medium text-online ring-1 ring-inset ring-online/20"
        >
          剩 {shortMoney(rem, targetCurrency)}
        </span>
      )}
      {expiryEl}
    </div>
  )
}
