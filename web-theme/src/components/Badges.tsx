import { useState } from "preact/hooks"
import type { Node } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
import { cn } from "@/lib/cn"
import {
  cycleShort,
  deployed,
  expiresIn,
  FOREVER,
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
  const isUp = node.online
  const isDep = deployed(node)
  const downSec = sinceSeen(node)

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
