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
  muteRemainingText,
  remainingValue,
  shortMoney,
  sinceSeen,
  splitRemarks,
  uptime,
} from "@/lib/format"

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

export function StatusBadge({ node, compact = false }: { node: Node; compact?: boolean }) {
  const inMaint = isInMaintenance(node)
  const isUp = node.online
  const isDep = deployed(node)
  const downSec = sinceSeen(node)

  if (inMaint) {
    return (
      <span
        title={muteRemainingText(node.mute_until)}
        className="tnum inline-flex shrink-0 items-center gap-1 rounded-full bg-maint/14 px-2 py-0.5 text-[11px] font-medium text-maint ring-1 ring-inset ring-maint/30"
      >
        <span className="text-[10px] leading-none">🛠️</span>
        <span>维护中</span>
      </span>
    )
  }

  const text = isUp
    ? compact
      ? "在线"
      : `在线 ${node.metrics ? uptime(node.metrics.uptime) : ""}`.trim()
    : isDep
      ? compact
        ? "离线"
        : `离线 ${downSec >= 60 ? uptime(downSec) : "刚刚"}`
      : "未接入"

  return (
    <span
      className={cn(
        "tnum inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset",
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

export function unlockShortLabel(u: UnlockInfo): string {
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
}: {
  node: Node
  targetCurrency: TargetCurrency
  compact?: boolean
}) {
  const days = expiresIn(node)
  const rem = remainingValue(node, targetCurrency)
  const hasPrice = node.price > 0

  return (
    <div className="tnum flex flex-wrap items-center justify-end gap-1 text-[11px]">
      {!compact && hasPrice && (
        <span className="rounded bg-muted/75 px-1.5 py-0.5 text-muted-foreground">
          {shortMoney(node.price, node.currency)}/{cycleShort(node.billing_cycle)}
        </span>
      )}
      {rem !== null && rem > 0 && (
        <span
          title={`按当前周期剩余天数折算为 ${targetCurrency} 的剩余价值`}
          className="rounded bg-online/10 px-1.5 py-0.5 font-medium text-online ring-1 ring-inset ring-online/20"
        >
          剩 {shortMoney(rem, targetCurrency)}
        </span>
      )}
      {days === null ? (
        <span className="px-1 text-muted-foreground" title="长期有效 / 永不到期">
          {FOREVER}
        </span>
      ) : days < 0 ? (
        <span className="rounded bg-danger/12 px-1.5 py-0.5 font-medium text-danger ring-1 ring-inset ring-danger/25">
          已过期 {-days}天
        </span>
      ) : (
        <span
          className={cn(
            "rounded px-1.5 py-0.5",
            days <= 7
              ? "bg-warn/14 font-medium text-warn ring-1 ring-inset ring-warn/30"
              : "text-muted-foreground",
          )}
        >
          {days === 0 ? "今日到期" : `${days}天`}
        </span>
      )}
    </div>
  )
}
