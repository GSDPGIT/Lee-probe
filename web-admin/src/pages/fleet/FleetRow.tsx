import { memo, useRef, useState } from "react"
import { Activity, Bell, Copy, Download, Pencil, Terminal, Trash2 } from "lucide-react"

import { copy } from "@/components/common"
import { DragHandle } from "@/components/drag"
import { CountryBadge } from "@/components/Flag"
import { nameText, QuickFlagPicker } from "@/components/pickers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { TableCell, TableRow } from "@/components/ui/table"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { type Node, shortAddress, type Source, type UserRole } from "@/lib/api"
import { bytes, cycleLabel, FOREVER, money, rate, uptime } from "@/lib/format"
import { levelTextClass, RowMuteButton } from "@/pages/fleet/fleetUi"

export interface FleetThresholds {
  warnAt: number
  expiryDays: number
  cpuWarn: number
  memWarn: number
  diskWarn: number
  nowSec: number
}

export type FleetRowAction = "monitor" | "ops" | "install" | "edit" | "delete"

export interface FleetRowHandlers {
  dragHandle: (id: number) => Pick<React.ComponentProps<"button">, "onPointerDown" | "onKeyDown">
  changeRank: (id: number, targetRank: number) => void
  triggerAction: (action: FleetRowAction, id: number) => void
  selectRow: (id: number, checked: boolean, shiftKey: boolean) => void
  applyMute: (id: number, hours: number) => void
  pinCountry: (id: number, countryPin: string) => void
}

export interface FleetRowModel {
  id: number
  rank: number
  totalCount: number
  selected: boolean
  name: string
  country: string
  countryAuto: string
  countryPinned: boolean
  group: string
  addresses: NonNullable<Node["addresses"]>
  online: boolean
  isPublic: boolean
  notifyOn: boolean
  mutedFor: string
  offlineFor: string
  hasMetrics: boolean
  cpuPct: number
  memPct: number
  diskPct: number
  tempText: string
  tempTone: string
  stealWarn: boolean
  gpuTag: string
  containerTag: string
  containerWarn: boolean
  warnings: { text: string; tone: "crit" | "warn" }[]
  txRate: string
  rxRate: string
  usedText: string
  quotaTone: string
  limitText: string
  priceText: string
  cycleText: string
  expiryText: string
  expiryTone: string
  rowClass: string
  dragged: true | undefined
  filtering: boolean
  refused: boolean
  role: UserRole
  handlers: FleetRowHandlers
}

const ADDR_ORIGIN_LABEL: Record<Source, string> = {
  manual: "手动填写",
  interface: "网卡地址",
  exit: "hub 看到的出口，不在节点网卡上（NAT 或代理）",
  connection: "hub 看到的连接地址",
}

export function highestDiskUsage(node: Node): number {
  const m = node.metrics
  if (!m) return 0
  const base = m.disk_total > 0 ? (m.disk_used / m.disk_total) * 100 : 0
  const mountMax = (m.disks ?? []).reduce(
    (peak, d) => (d.total > 0 ? Math.max(peak, (d.used / d.total) * 100) : peak),
    base,
  )
  return Math.min(100, mountMax)
}

export function quotaToneClass(node: Node, warnAt: number): string {
  if (node.traffic_limit <= 0) return ""
  if (node.month_used >= node.traffic_limit) return "text-over"
  return node.month_used * 100 >= node.traffic_limit * warnAt ? "text-near" : ""
}

export function isNodeHighLoad(node: Node, cpuWarn: number, memWarn: number, diskWarn: number): boolean {
  if (!node.online || !node.metrics) return false
  const m = node.metrics
  const memPct = m.mem_total > 0 ? (m.mem_used / m.mem_total) * 100 : 0
  return m.cpu >= (cpuWarn || 90) || memPct >= (memWarn || 90) || highestDiskUsage(node) >= (diskWarn || 90)
}

export const ATTENTION_FILTERS: readonly {
  key: string
  label: string
  match: (node: Node, t: FleetThresholds) => boolean
}[] = [
  { key: "offline", label: "离线", match: (n) => !n.online },
  { key: "muted", label: "维护中", match: (n, t) => (n.mute_until ?? 0) > t.nowSec },
  { key: "load", label: "高负载", match: (n, t) => isNodeHighLoad(n, t.cpuWarn, t.memWarn, t.diskWarn) },
  { key: "traffic", label: "流量预警", match: (n, t) => quotaToneClass(n, t.warnAt) !== "" },
  { key: "expiring", label: "即将到期", match: (n, t) => n.expires_in !== null && n.expires_in <= t.expiryDays },
  { key: "private", label: "不公开", match: (n) => !n.public },
]

export function buildRowModel(params: {
  node: Node
  rank: number
  totalCount: number
  selected: boolean
  thresholds: FleetThresholds
  rowClass: string
  dragged: true | undefined
  filtering: boolean
  refused: boolean
  role: UserRole
  handlers: FleetRowHandlers
}): FleetRowModel {
  const { node: n, thresholds } = params
  const m = n.metrics
  const memTotal = m?.mem_total || n.mem_total || 0
  const tempVal = m?.temp && m.temp > 0 ? Math.round(m.temp) : 0
  const muteRemaining = (n.mute_until ?? 0) > thresholds.nowSec ? (n.mute_until ?? 0) - thresholds.nowSec : 0

  const gpus = m?.gpus ?? []
  const gpuTag = gpus.length ? `GPU ${Math.round(Math.max(...gpus.map((g) => g.util)))}%` : ""

  const cTotal = m?.containers_total ?? m?.containers?.length ?? 0
  const cRun = m?.containers_running ?? (m?.containers ? m.containers.filter((c) => c.state === "running").length : 0)

  const warnings: { text: string; tone: "crit" | "warn" }[] = []
  const downSvc = m?.services?.filter((s) => !s.ok).length ?? 0
  if (downSvc > 0) warnings.push({ text: `服务异常 ${downSvc}`, tone: "crit" })
  else if ((m?.oom_kills ?? 0) > 0) warnings.push({ text: `OOM ${m!.oom_kills}`, tone: "crit" })

  const badSmart = m?.smart?.find((s) => s.health === "crit" || s.health === "warn")
  if (badSmart) warnings.push({ text: badSmart.health === "crit" ? "SMART 危险" : "SMART 预警", tone: "crit" })
  if (n.rbl_hits?.length) warnings.push({ text: `RBL ${n.rbl_hits.length}`, tone: "crit" })
  if (n.net_diag === "ip_blocked") warnings.push({ text: "疑似被墙", tone: "warn" })
  else if (n.net_diag === "port_blocked") warnings.push({ text: "端口阻断", tone: "warn" })

  const expiryTone =
    n.expires_in === null
      ? ""
      : n.expires_in <= 0
        ? "text-over font-medium"
        : n.expires_in <= thresholds.expiryDays
          ? "text-near"
          : ""
  const expiryText = n.expires_at
    ? n.expires_in !== null && n.expires_in < 0
      ? `${n.expires_at}（已过期）`
      : n.expires_at
    : FOREVER

  return {
    id: n.id,
    rank: params.rank,
    totalCount: params.totalCount,
    selected: params.selected,
    name: n.name,
    country: n.country,
    countryAuto: n.country_auto ?? "",
    countryPinned: Boolean(n.country_pin),
    group: n.group ?? "",
    addresses: n.addresses ?? [],
    online: n.online,
    isPublic: n.public,
    notifyOn: Boolean(n.notify),
    mutedFor: muteRemaining > 0 ? uptime(muteRemaining) : "",
    offlineFor: !n.online && n.last_seen_ago !== null && n.last_seen_ago >= 60 ? uptime(n.last_seen_ago) : "",
    hasMetrics: Boolean(m),
    cpuPct: m ? Math.round(m.cpu) : 0,
    memPct: m && memTotal > 0 ? Math.round((m.mem_used / memTotal) * 100) : 0,
    diskPct: Math.round(highestDiskUsage(n)),
    tempText: tempVal > 0 ? `${tempVal}°C` : "",
    tempTone: tempVal >= 85 ? "text-over font-medium" : tempVal >= 72 ? "text-near" : "",
    stealWarn: (m?.cpu_steal ?? 0) >= 15,
    gpuTag,
    containerTag: cTotal > 0 ? `${cRun}/${cTotal}` : "",
    containerWarn: cTotal > 0 && cRun < cTotal,
    warnings,
    txRate: m ? rate(m.net_tx) : "0 B/s",
    rxRate: m ? rate(m.net_rx) : "0 B/s",
    usedText: bytes(n.month_used, undefined, n.traffic_base),
    quotaTone: quotaToneClass(n, thresholds.warnAt),
    limitText: n.traffic_limit > 0 ? bytes(n.traffic_limit, undefined, n.traffic_base) : FOREVER,
    priceText: n.price > 0 ? money(n.price, n.currency) : "免费",
    cycleText: n.price > 0 ? cycleLabel(n.billing_cycle) : "",
    expiryText,
    expiryTone,
    rowClass: params.rowClass,
    dragged: params.dragged,
    filtering: params.filtering,
    refused: params.refused,
    role: params.role,
    handlers: params.handlers,
  }
}

const AddressList = memo(
  function AddressList({ items }: { items: NonNullable<Node["addresses"]> }) {
    if (!items.length) return <span className="text-sm text-muted-foreground">—</span>
    return (
      <div className="grid w-fit gap-y-0.5">
        {items.map(({ address, source }) => (
          <Tooltip key={address} disableHoverableContent>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={() => copy(address, `已复制 ${address}`)}
                aria-label={`复制 ${address}`}
                className="tnum group inline-flex items-center gap-1 text-sm hover:text-foreground"
              >
                {shortAddress(address)}
                <Copy className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right" sideOffset={6} className="max-w-xs">
              <div className="tnum">{address}</div>
              <div className="opacity-70">{ADDR_ORIGIN_LABEL[source]}，点击复制</div>
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
    )
  },
  (prev, next) => JSON.stringify(prev.items) === JSON.stringify(next.items),
)

function RankEditor({
  id,
  rank,
  max,
  name,
  onCommit,
}: {
  id: number
  rank: number
  max: number
  name: string
  onCommit: (id: number, targetRank: number) => void
}) {
  const [text, setText] = useState(String(rank))
  const [editing, setEditing] = useState(false)
  const aborted = useRef(false)

  function apply(raw: string) {
    const val = Number.parseInt(raw.trim(), 10)
    if (!Number.isFinite(val) || val < 1) {
      setText(String(rank))
      return
    }
    const clamped = Math.max(1, Math.min(max, val))
    setText(String(clamped))
    if (clamped !== rank) onCommit(id, clamped)
  }

  return (
    <input
      type="text"
      inputMode="numeric"
      pattern="[0-9]*"
      value={editing ? text : String(rank)}
      aria-label={`${name} 排序编号（1-${max}）`}
      title={`默认排序编号 ${rank}（点击输入 1-${max} 后回车或失焦即可调整）`}
      onFocus={(e) => {
        aborted.current = false
        setText(String(rank))
        setEditing(true)
        e.currentTarget.select()
      }}
      onChange={(e) => setText(e.target.value.replace(/[^\d]/g, ""))}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault()
          e.currentTarget.blur()
        } else if (e.key === "Escape") {
          e.preventDefault()
          aborted.current = true
          setText(String(rank))
          setEditing(false)
          e.currentTarget.blur()
        }
      }}
      onBlur={(e) => {
        setEditing(false)
        if (aborted.current) {
          aborted.current = false
          setText(String(rank))
          return
        }
        apply(e.currentTarget.value)
      }}
      className="tnum h-7 w-10 rounded-md border border-transparent bg-muted/60 px-1 text-center text-xs font-medium text-foreground transition-colors hover:border-border focus:border-primary focus:bg-background focus:ring-2 focus:ring-primary/20 focus:outline-none"
    />
  )
}

function sameRow(a: FleetRowModel, b: FleetRowModel): boolean {
  const keys = Object.keys(a) as (keyof FleetRowModel)[]
  return keys.every((k) => {
    if (k === "addresses" || k === "warnings") return JSON.stringify(a[k]) === JSON.stringify(b[k])
    return a[k] === b[k]
  })
}

export const FleetRow = memo(function FleetRow(row: FleetRowModel) {
  const [muteOpen, setMuteOpen] = useState(false)
  const isAdmin = row.role === "admin"
  const canOperate = isAdmin || row.role === "operator"

  const telemetryBadges = row.warnings.map((w) => (
    <span
      key={w.text}
      className={`rounded px-1 text-[10px] font-medium ${w.tone === "crit" ? "bg-over/15 text-over" : "bg-near/15 text-near"}`}
    >
      {w.text}
    </span>
  ))

  const offlineWarnings = row.warnings.filter((w) => w.text.startsWith("RBL") || w.tone === "warn")

  return (
    <TableRow
      data-id={row.id}
      data-dragging={row.dragged}
      data-selected={row.selected || undefined}
      className={`${row.rowClass} ${row.selected ? "bg-primary/[0.03] dark:bg-primary/[0.06]" : ""}`}
    >
      {canOperate && (
        <TableCell className="w-9 pr-0">
          <input
            type="checkbox"
            checked={row.selected}
            aria-label={`选择 ${row.name}`}
            onChange={() => {}}
            onClick={(e) => row.handlers.selectRow(row.id, e.currentTarget.checked, e.shiftKey)}
            className="size-3.5 rounded accent-primary align-middle"
          />
        </TableCell>
      )}
      {isAdmin && (
        <TableCell className="w-[86px] pr-1 whitespace-nowrap">
          <div className="flex items-center gap-1">
            <DragHandle
              {...row.handlers.dragHandle(row.id)}
              name={row.name}
              disabled={row.filtering}
              title={row.filtering ? "清空搜索和筛选后可拖动排序（可直接改右侧编号）" : "按住拖动调整默认排序"}
            />
            <RankEditor
              id={row.id}
              rank={row.rank}
              max={row.totalCount}
              name={row.name}
              onCommit={row.handlers.changeRank}
            />
          </div>
        </TableCell>
      )}
      <TableCell className="whitespace-normal">
        <div className="min-w-24">
          <div className="font-medium text-balance break-keep">
            {nameText(row.name)}
            {(row.country || isAdmin) && "\u2007"}
            {isAdmin ? (
              <QuickFlagPicker
                code={row.country}
                pinned={row.countryPinned}
                auto={row.countryAuto}
                onPick={(pin) => row.handlers.pinCountry(row.id, pin)}
              />
            ) : (
              row.country && <CountryBadge code={row.country} pinned={row.countryPinned} />
            )}
          </div>
          {(row.group || row.notifyOn) && (
            <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              {row.group && <span className="text-balance">{row.group}</span>}
              {row.notifyOn && (
                <span title="已开启离线与资源告警" className="inline-flex items-center">
                  <Bell className="size-3 opacity-70" />
                </span>
              )}
            </div>
          )}
        </div>
      </TableCell>
      <TableCell>
        <AddressList items={row.addresses} />
      </TableCell>
      <TableCell>
        <div className="flex w-fit min-w-14 flex-col items-center gap-1">
          {row.mutedFor ? (
            <Badge
              variant="outline"
              title={`计划维护中，剩余 ${row.mutedFor}`}
              className="border-cyan-500/40 bg-cyan-500/10 font-normal text-cyan-700 dark:text-cyan-300"
            >
              维护中
            </Badge>
          ) : (
            <Badge variant={row.online ? "default" : "secondary"} className="font-normal">
              {row.online ? "在线" : "离线"}
            </Badge>
          )}
          {!row.isPublic && (
            <Badge variant="outline" className="font-normal">
              不公开
            </Badge>
          )}
          {(row.mutedFor || row.offlineFor) && (
            <div className="flex w-14 justify-center">
              <span
                className={`tnum text-xs whitespace-nowrap ${
                  row.mutedFor ? "text-cyan-700 dark:text-cyan-300" : "text-muted-foreground"
                }`}
              >
                {row.mutedFor || row.offlineFor}
              </span>
            </div>
          )}
        </div>
      </TableCell>
      <TableCell className="tnum">
        {row.online && row.hasMetrics ? (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
              <span title={row.stealWarn ? "CPU 使用率（存在较高超售 Steal，点击右侧监控查看明细）" : "CPU 使用率"}>
                <span className="text-muted-foreground">C </span>
                <span className={levelTextClass(row.cpuPct, 75, 90, true)}>{row.cpuPct}%</span>
                {row.stealWarn && <span className="ml-0.5 text-near">*</span>}
              </span>
              <span title="内存使用率">
                <span className="text-muted-foreground">M </span>
                <span className={levelTextClass(row.memPct, 80, 92, true)}>{row.memPct}%</span>
              </span>
              <span title="磁盘最高使用率">
                <span className="text-muted-foreground">D </span>
                <span className={levelTextClass(row.diskPct, 80, 92, true)}>{row.diskPct}%</span>
              </span>
              {row.tempText && (
                <span title="CPU / SoC 温度" className={row.tempTone || "text-muted-foreground"}>
                  {row.tempText}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] whitespace-nowrap text-muted-foreground">
              <span>↑ {row.txRate}</span>
              <span>↓ {row.rxRate}</span>
              {row.gpuTag && (
                <span className="rounded bg-violet-500/10 px-1 text-[10px] text-violet-700 dark:text-violet-300">
                  {row.gpuTag}
                </span>
              )}
              {row.containerTag && (
                <span
                  className={`rounded px-1 text-[10px] ${
                    row.containerWarn ? "bg-near/15 font-medium text-near" : "bg-muted text-muted-foreground"
                  }`}
                  title="运行中容器 / 总容器数"
                >
                  🐳 {row.containerTag}
                </span>
              )}
              {telemetryBadges}
            </div>
          </div>
        ) : offlineWarnings.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            {offlineWarnings.map((w) => (
              <span
                key={w.text}
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${w.tone === "crit" ? "bg-over/15 text-over" : "bg-near/15 text-near"}`}
              >
                {w.text}
              </span>
            ))}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">—</span>
        )}
      </TableCell>
      <TableCell className="tnum text-sm whitespace-normal">
        <span className={`whitespace-nowrap ${row.quotaTone}`}>{row.usedText}</span>{" "}
        <span className="whitespace-nowrap text-muted-foreground">/ {row.limitText}</span>
      </TableCell>
      <TableCell className="tnum text-sm">
        <div className="whitespace-nowrap">
          {row.priceText}
          {row.cycleText && <span className="ml-0.5 text-xs text-muted-foreground">/{row.cycleText}</span>}
        </div>
        <div className={`text-xs whitespace-nowrap ${row.expiryTone || "text-muted-foreground"}`}>{row.expiryText}</div>
      </TableCell>
      <TableCell className="text-right whitespace-nowrap">
        <Button
          variant="ghost"
          size="icon"
          onClick={() => row.handlers.triggerAction("monitor", row.id)}
          title="实时监控与硬件/容器抽屉"
          aria-label="实时监控与硬件/容器抽屉"
        >
          <Activity />
        </Button>
        {isAdmin && (
          <Button
            variant="ghost"
            size="icon"
            disabled={!row.online}
            onClick={() => row.handlers.triggerAction("ops", row.id)}
            title={row.online ? "安全轻运维 (Zero-Trust Ops)" : "节点离线，无法执行实时轻运维"}
            aria-label="安全轻运维"
          >
            <Terminal />
          </Button>
        )}
        {canOperate && (
          <RowMuteButton
            muted={Boolean(row.mutedFor)}
            open={muteOpen}
            onOpenChange={setMuteOpen}
            onPick={(hrs) => row.handlers.applyMute(row.id, hrs)}
          />
        )}
        {isAdmin && (
          <>
            <Button
              variant="ghost"
              size="icon"
              disabled={row.refused}
              onClick={() => row.handlers.triggerAction("install", row.id)}
              title="安装 Agent"
              aria-label="安装 Agent"
            >
              <Download />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => row.handlers.triggerAction("edit", row.id)}
              title="编辑节点"
              aria-label="编辑节点"
            >
              <Pencil />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => row.handlers.triggerAction("delete", row.id)}
              title="删除节点"
              aria-label="删除节点"
            >
              <Trash2 className="text-destructive" />
            </Button>
          </>
        )}
      </TableCell>
    </TableRow>
  )
}, sameRow)
