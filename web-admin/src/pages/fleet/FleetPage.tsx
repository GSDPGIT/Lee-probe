import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  Activity,
  AlertTriangle,
  ArrowDownAZ,
  Bell,
  BellOff,
  Copy,
  CreditCard,
  Download,
  Eye,
  EyeOff,
  FolderInput,
  Layers,
  Link2,
  Pencil,
  Plus,
  Server,
  Share2,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Wallet,
  Wrench,
  X,
} from "lucide-react"
import { toast } from "sonner"

import { Command, ConfirmDialog, copy, Segments } from "@/components/common"
import { DragHandle, useDragOrder } from "@/components/drag"
import { CountryBadge, regionName } from "@/components/Flag"
import { GroupFilter, nameText, NodeSearch, QuickFlagPicker, searchNodes, useGroupFilter } from "@/components/pickers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { api, batchNodes, byName, fetchFxRates, type FxRates, groupsOf, inGroup, keepOrder, moveIdToRank, type Node, shortAddress, type Source, type UserRole } from "@/lib/api"
import { type CommandPlatform, uninstallCommand } from "@/lib/commands"
import { bytes, cycleLabel, estimateMonthlySpend, FOREVER, money, rate, uptime } from "@/lib/format"
import { useSettings } from "@/lib/settings"
import { InstallDialog, RegisterDialog, useRegisterWindow } from "@/pages/Install"
import { CreateNode, GroupDialog, NodeForm } from "@/pages/fleet/FleetDialogs"
import { BatchBillingModal, BatchGroupModal, BatchPingBindModal } from "@/pages/fleet/BatchActions"
import { FleetDetailDrawer } from "@/pages/fleet/FleetDetailDrawer"
import { BatchOpsUpgradeModal, OpsModal } from "@/pages/OpsModal"

const SOURCES: Record<Source, string> = {
  manual: "手动填写",
  interface: "网卡地址",
  exit: "hub 看到的出口，不在节点网卡上（NAT 或代理）",
  connection: "hub 看到的连接地址",
}

const MUTE_OPTIONS: [hours: number, label: string][] = [
  [1, "维护 1 小时"],
  [4, "维护 4 小时"],
  [24, "维护 24 小时"],
  [0, "取消维护"],
]

const Addresses = memo(
  function Addresses({ list }: { list: NonNullable<Node["addresses"]> }) {
    if (!list.length) return <span className="text-sm text-muted-foreground">—</span>
    return (
      <div className="grid w-fit gap-y-0.5">
        {list.map(({ address, source }) => (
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
              <div className="opacity-70">{SOURCES[source]}，点击复制</div>
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
    )
  },
  (a, b) => JSON.stringify(a.list) === JSON.stringify(b.list),
)

function maxDiskPct(n: Node): number {
  const m = n.metrics
  if (!m) return 0
  let max = m.disk_total > 0 ? (m.disk_used / m.disk_total) * 100 : 0
  if (m.disks) {
    for (const d of m.disks) {
      if (d.total > 0) {
        const p = (d.used / d.total) * 100
        if (p > max) max = p
      }
    }
  }
  return Math.min(100, max)
}

function highLoad(n: Node, cpuWarn: number, memWarn: number, diskWarn: number): boolean {
  if (!n.online || !n.metrics) return false
  const m = n.metrics
  const memPct = m.mem_total > 0 ? (m.mem_used / m.mem_total) * 100 : 0
  const diskPct = maxDiskPct(n)
  return m.cpu >= (cpuWarn || 90) || memPct >= (memWarn || 90) || diskPct >= (diskWarn || 90)
}

type Thresholds = {
  warnAt: number
  expiryDays: number
  cpuWarn: number
  memWarn: number
  diskWarn: number
  nowSec: number
}

const ATTENTION: [key: string, label: string, test: (n: Node, t: Thresholds) => boolean][] = [
  ["offline", "离线", (n) => !n.online],
  ["muted", "维护中", (n, t) => (n.mute_until ?? 0) > t.nowSec],
  ["load", "高负载", (n, t) => highLoad(n, t.cpuWarn, t.memWarn, t.diskWarn)],
  ["traffic", "流量预警", (n, t) => trafficTone(n, t.warnAt) !== ""],
  ["expiring", "即将到期", (n, t) => n.expires_in !== null && n.expires_in <= t.expiryDays],
  ["private", "不公开", (n) => !n.public],
]

function trafficTone(n: Node, warnAt: number) {
  if (n.traffic_limit <= 0) return ""
  if (n.month_used >= n.traffic_limit) return "text-over"
  return n.month_used * 100 >= n.traffic_limit * warnAt ? "text-near" : ""
}

function metricTone(val: number, warn = 80, crit = 92) {
  if (val >= crit) return "text-over font-medium"
  if (val >= warn) return "text-near font-medium"
  return ""
}

function RowMuteMenu({ id, muted, onSetMute }: { id: number; muted: boolean; onSetMute: (id: number, hours: number) => void }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          title={muted ? "维护静默中（点击调整或取消）" : "设置计划维护静默窗口"}
          aria-label="设置计划维护静默窗口"
          className={muted ? "text-cyan-600 dark:text-cyan-400" : ""}
        >
          <Wrench />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-36 p-1">
        {MUTE_OPTIONS.filter(([hrs]) => hrs > 0 || muted).map(([hrs, label]) => (
          <button
            key={hrs}
            type="button"
            onClick={() => {
              setOpen(false)
              onSetMute(id, hrs)
            }}
            className="flex w-full items-center rounded-sm px-2.5 py-1.5 text-left text-xs hover:bg-accent"
          >
            {label}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  )
}

function OrderRankInput({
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
  const [draft, setDraft] = useState(String(rank))
  const [focused, setFocused] = useState(false)
  const cancelledRef = useRef(false)

  useEffect(() => {
    if (!focused) setDraft(String(rank))
  }, [rank, focused])

  function submit(raw: string) {
    const parsed = Number.parseInt(raw.trim(), 10)
    if (!Number.isFinite(parsed) || parsed < 1) {
      setDraft(String(rank))
      return
    }
    const clamped = Math.max(1, Math.min(max, parsed))
    setDraft(String(clamped))
    if (clamped !== rank) onCommit(id, clamped)
  }

  return (
    <input
      type="text"
      inputMode="numeric"
      pattern="[0-9]*"
      value={draft}
      aria-label={`${name} 排序编号（1-${max}）`}
      title={`默认排序编号 ${rank}（点击输入 1-${max} 后回车或失焦即可调整）`}
      onFocus={(e) => {
        cancelledRef.current = false
        setFocused(true)
        e.currentTarget.select()
      }}
      onChange={(e) => setDraft(e.target.value.replace(/[^\d]/g, ""))}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault()
          e.currentTarget.blur()
        } else if (e.key === "Escape") {
          e.preventDefault()
          cancelledRef.current = true
          setDraft(String(rank))
          setFocused(false)
          e.currentTarget.blur()
        }
      }}
      onBlur={(e) => {
        setFocused(false)
        if (cancelledRef.current) {
          cancelledRef.current = false
          setDraft(String(rank))
          return
        }
        submit(e.currentTarget.value)
      }}
      className="tnum h-7 w-10 rounded-md border border-transparent bg-muted/60 px-1 text-center text-xs font-medium text-foreground transition-colors hover:border-border focus:border-primary focus:bg-background focus:ring-2 focus:ring-primary/20 focus:outline-none"
    />
  )
}

type RowAction = "monitor" | "ops" | "install" | "edit" | "delete"
type RowEvents = {
  handle: (id: number) => Pick<React.ComponentProps<"button">, "onPointerDown" | "onKeyDown">
  setRank: (id: number, targetRank: number) => void
  open: (action: RowAction, id: number) => void
  toggleSelect: (id: number, checked: boolean, shiftKey: boolean) => void
  setMute: (id: number, hours: number) => void
  setCountry: (id: number, countryPin: string) => void
}
type RowProps = {
  id: number
  rank: number
  totalCount: number
  selected: boolean
  name: string
  country: string
  countryAuto: string
  countryPin: boolean
  group: string
  addresses: NonNullable<Node["addresses"]>
  online: boolean
  isPublic: boolean
  notifyOn: boolean
  mutedFor: string
  silentFor: string
  hasMetrics: boolean
  cpuPct: number
  memPct: number
  diskPct: number
  tempText: string
  tempTone: string
  stealWarn: boolean
  gpuBadge: string
  containerBadge: string
  containerWarn: boolean
  serviceWarn: string
  smartWarn: string
  rblWarn: string
  netDiagWarn: string
  txRate: string
  rxRate: string
  used: string
  tone: string
  limit: string
  price: string
  cycle: string
  expires: string
  expiryTone: string
  rowClass: string
  dragged: true | undefined
  searching: boolean
  refused: boolean
  role: UserRole
  events: RowEvents
}

const NodeRow = memo(
  function NodeRow(p: RowProps) {
    const isAdmin = p.role === "admin"
    const canOperate = isAdmin || p.role === "operator"
    return (
      <TableRow
        data-id={p.id}
        data-dragging={p.dragged}
        data-selected={p.selected || undefined}
        className={`${p.rowClass} ${p.selected ? "bg-primary/[0.03] dark:bg-primary/[0.06]" : ""}`}
      >
        {canOperate && (
          <TableCell className="w-9 pr-0">
            <input
              type="checkbox"
              checked={p.selected}
              aria-label={`选择 ${p.name}`}
              onChange={() => {}}
              onClick={(e) => p.events.toggleSelect(p.id, e.currentTarget.checked, e.shiftKey)}
              className="size-3.5 rounded accent-primary align-middle"
            />
          </TableCell>
        )}
        {isAdmin && (
          <TableCell className="w-[86px] pr-1 whitespace-nowrap">
            <div className="flex items-center gap-1">
              <DragHandle
                {...p.events.handle(p.id)}
                name={p.name}
                disabled={p.searching}
                title={p.searching ? "清空搜索和筛选后可拖动排序（可直接改右侧编号）" : "按住拖动调整默认排序"}
              />
              <OrderRankInput
                id={p.id}
                rank={p.rank}
                max={p.totalCount}
                name={p.name}
                onCommit={p.events.setRank}
              />
            </div>
          </TableCell>
        )}
        <TableCell className="whitespace-normal">
          <div className="flex items-center gap-2">
            <div className="min-w-24">
              <div className="font-medium text-balance break-keep">
                {nameText(p.name)}
                {(p.country || isAdmin) && "\u2007"}
                {isAdmin ? (
                  <QuickFlagPicker
                    code={p.country}
                    pinned={p.countryPin}
                    auto={p.countryAuto}
                    onPick={(nextPin) => p.events.setCountry(p.id, nextPin)}
                  />
                ) : (
                  p.country && <CountryBadge code={p.country} pinned={p.countryPin} />
                )}
              </div>
              {(p.group || p.notifyOn) && (
                <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                  {p.group && <span className="text-balance">{p.group}</span>}
                  {p.notifyOn && (
                    <span title="已开启离线与资源告警" className="inline-flex items-center">
                      <Bell className="size-3 opacity-70" />
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </TableCell>
        <TableCell>
          <Addresses list={p.addresses} />
        </TableCell>
        <TableCell>
          <div className="flex w-fit min-w-14 flex-col items-center gap-1">
            {p.mutedFor ? (
              <Badge
                variant="outline"
                title={`计划维护中，剩余 ${p.mutedFor}`}
                className="border-cyan-500/40 bg-cyan-500/10 font-normal text-cyan-700 dark:text-cyan-300"
              >
                维护中
              </Badge>
            ) : (
              <Badge variant={p.online ? "default" : "secondary"} className="font-normal">
                {p.online ? "在线" : "离线"}
              </Badge>
            )}
            {!p.isPublic && (
              <Badge variant="outline" className="font-normal">
                不公开
              </Badge>
            )}
            {(p.mutedFor || p.silentFor) && (
              <div className="flex w-14 justify-center">
                <span
                  className={`tnum text-xs whitespace-nowrap ${
                    p.mutedFor ? "text-cyan-700 dark:text-cyan-300" : "text-muted-foreground"
                  }`}
                >
                  {p.mutedFor || p.silentFor}
                </span>
              </div>
            )}
          </div>
        </TableCell>
        {/* Real-time load, throughput, GPU, containers & SMART summary */}
        <TableCell className="tnum">
          {p.online && p.hasMetrics ? (
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
                <span title={p.stealWarn ? "CPU 使用率（存在较高超售 Steal，点击右侧监控查看明细）" : "CPU 使用率"}>
                  <span className="text-muted-foreground">C </span>
                  <span className={metricTone(p.cpuPct, 75, 90)}>{p.cpuPct}%</span>
                  {p.stealWarn && <span className="ml-0.5 text-near">*</span>}
                </span>
                <span title="内存使用率">
                  <span className="text-muted-foreground">M </span>
                  <span className={metricTone(p.memPct, 80, 92)}>{p.memPct}%</span>
                </span>
                <span title="磁盘最高使用率">
                  <span className="text-muted-foreground">D </span>
                  <span className={metricTone(p.diskPct, 80, 92)}>{p.diskPct}%</span>
                </span>
                {p.tempText && (
                  <span title="CPU / SoC 温度" className={p.tempTone || "text-muted-foreground"}>
                    {p.tempText}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] whitespace-nowrap text-muted-foreground">
                <span>↑ {p.txRate}</span>
                <span>↓ {p.rxRate}</span>
                {p.gpuBadge && (
                  <span className="rounded bg-violet-500/10 px-1 text-[10px] text-violet-700 dark:text-violet-300">
                    {p.gpuBadge}
                  </span>
                )}
                {p.containerBadge && (
                  <span
                    className={`rounded px-1 text-[10px] ${
                      p.containerWarn
                        ? "bg-near/15 text-near font-medium"
                        : "bg-muted text-muted-foreground"
                    }`}
                    title="运行中容器 / 总容器数"
                  >
                    🐳 {p.containerBadge}
                  </span>
                )}
                {p.serviceWarn && (
                  <span className="rounded bg-over/15 px-1 text-[10px] font-medium text-over">
                    {p.serviceWarn}
                  </span>
                )}
                {p.smartWarn && (
                  <span className="rounded bg-over/15 px-1 text-[10px] font-medium text-over">
                    {p.smartWarn}
                  </span>
                )}
                {p.rblWarn && (
                  <span className="rounded bg-over/15 px-1 text-[10px] font-medium text-over">
                    {p.rblWarn}
                  </span>
                )}
                {p.netDiagWarn && (
                  <span className="rounded bg-near/15 px-1 text-[10px] font-medium text-near">
                    {p.netDiagWarn}
                  </span>
                )}
              </div>
            </div>
          ) : p.rblWarn || p.netDiagWarn ? (
            <div className="flex flex-wrap items-center gap-1">
              {p.netDiagWarn && (
                <span className="rounded bg-near/15 px-1.5 py-0.5 text-[10px] font-medium text-near">
                  {p.netDiagWarn}
                </span>
              )}
              {p.rblWarn && (
                <span className="rounded bg-over/15 px-1.5 py-0.5 text-[10px] font-medium text-over">
                  {p.rblWarn}
                </span>
              )}
            </div>
          ) : (
            <span className="text-sm text-muted-foreground">—</span>
          )}
        </TableCell>
        <TableCell className="tnum text-sm whitespace-normal">
          <span className={`whitespace-nowrap ${p.tone}`}>{p.used}</span>{" "}
          <span className="whitespace-nowrap text-muted-foreground">/ {p.limit}</span>
        </TableCell>
        <TableCell className="tnum text-sm">
          <div className="whitespace-nowrap">
            {p.price}
            {p.cycle && <span className="ml-0.5 text-xs text-muted-foreground">/{p.cycle}</span>}
          </div>
          <div className={`text-xs whitespace-nowrap ${p.expiryTone || "text-muted-foreground"}`}>{p.expires}</div>
        </TableCell>
        <TableCell className="text-right whitespace-nowrap">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => p.events.open("monitor", p.id)}
            title="实时监控与硬件/容器抽屉"
            aria-label="实时监控与硬件/容器抽屉"
          >
            <Activity />
          </Button>
          {isAdmin && (
            <Button
              variant="ghost"
              size="icon"
              disabled={!p.online}
              onClick={() => p.events.open("ops", p.id)}
              title={p.online ? "安全轻运维 (Zero-Trust Ops)" : "节点离线，无法执行实时轻运维"}
              aria-label="安全轻运维"
            >
              <Terminal />
            </Button>
          )}
          {canOperate && <RowMuteMenu id={p.id} muted={!!p.mutedFor} onSetMute={p.events.setMute} />}
          {isAdmin && (
            <>
              <Button
                variant="ghost"
                size="icon"
                disabled={p.refused}
                onClick={() => p.events.open("install", p.id)}
                title="安装 Agent"
                aria-label="安装 Agent"
              >
                <Download />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => p.events.open("edit", p.id)}
                title="编辑节点"
                aria-label="编辑节点"
              >
                <Pencil />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => p.events.open("delete", p.id)}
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
  },
  (a, b) =>
    (Object.keys(a) as (keyof RowProps)[]).every((k) =>
      k === "addresses" ? JSON.stringify(a.addresses) === JSON.stringify(b.addresses) : a[k] === b[k],
    ),
)

export function FleetPage({
  nodes,
  refresh,
  site,
  refusal,
  role = "admin",
}: {
  nodes: Node[]
  refresh: () => void
  site: string
  refusal: string
  role?: UserRole
}) {
  const isAdmin = role === "admin"
  const canOperate = isAdmin || role === "operator"
  const settings = useSettings(true, isAdmin).s
  const nowSec = Math.floor(Date.now() / 1000)
  const thresholds: Thresholds = {
    warnAt: Number(settings?.notify_traffic) || 80,
    expiryDays: Number(settings?.notify_expiry) || 7,
    cpuWarn: Number(settings?.notify_cpu) || 90,
    memWarn: Number(settings?.notify_mem) || 90,
    diskWarn: Number(settings?.notify_disk) || 90,
    nowSec,
  }

  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<Node | null>(null)
  const [monitoring, setMonitoring] = useState<Node | null>(null)
  const [opsTarget, setOpsTarget] = useState<Node | null>(null)
  const [installing, setInstalling] = useState<Node | null>(null)
  const [registering, setRegistering] = useState(false)
  const reg = useRegisterWindow(isAdmin)
  const [deleting, setDeleting] = useState<Node | null>(null)
  const [removing, setRemoving] = useState(false)
  const [uninstallPlat, setUninstallPlat] = useState<CommandPlatform>("unix")

  const [selected, setSelected] = useState<Set<number>>(new Set())
  const lastClickedId = useRef<number | null>(null)
  const [batchModal, setBatchModal] = useState<"group" | "billing" | "ping-bind" | "delete" | "ops-upgrade" | null>(null)
  const [batchMuteOpen, setBatchMuteOpen] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)

  const [query, setQuery] = useState("")
  const [group, setGroup] = useGroupFilter(nodes)
  const [status, setStatus] = useState("all")
  const [grouping, setGrouping] = useState(false)
  const [sorting, setSorting] = useState(false)
  const [fxRates, setFxRates] = useState<FxRates | null>(null)

  useEffect(() => {
    let cancelled = false
    fetchFxRates().then((data) => {
      if (!cancelled && data) setFxRates(data)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const reveal = useRef<{ id: number; group?: string } | null>(null)
  const drag = useDragOrder(nodes, "nodes", refresh)
  const latest = useRef(drag.order)
  useEffect(() => {
    latest.current = drag.order
  })

  const found = inGroup(searchNodes(drag.order, query), group)
  const attention = ATTENTION.map(([key, label, test]) => ({
    key,
    label,
    rows: found.filter((n) => test(n, thresholds)),
  }))
  const picked = attention.find((a) => a.key === status)
  const showChips = status !== "all" || ATTENTION.some(([, , test]) => nodes.some((n) => test(n, thresholds)))
  const chips = attention
    .filter((a) => a.key === status || a.rows.length)
    .map((a) => ({
      key: a.key,
      label: (
        <>
          {a.label}{" "}
          <span className={`tnum ml-0.5 text-xs font-normal ${a.key === status ? "text-muted-foreground" : ""}`}>
            {a.rows.length}
          </span>
        </>
      ),
    }))
  const visible = picked?.rows ?? found

  const nodeIdSet = useMemo(() => new Set(nodes.map((n) => n.id)), [nodes])
  const selectedIds = useMemo(() => [...selected].filter((id) => nodeIdSet.has(id)), [selected, nodeIdSet])
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const visibleIds = useMemo(() => visible.map((n) => n.id), [visible])
  const visibleSelectedCount = visibleIds.filter((id) => selectedSet.has(id)).length
  const allVisibleSelected = visibleIds.length > 0 && visibleSelectedCount === visibleIds.length
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected

  const headerCheckboxRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (headerCheckboxRef.current) {
      headerCheckboxRef.current.indeterminate = someVisibleSelected
    }
  }, [someVisibleSelected])

  const summary = useMemo(() => {
    let onlineCount = 0
    let publicCount = 0
    let mutedCount = 0
    let totalRx = 0
    let totalTx = 0
    let monthRx = 0
    let monthTx = 0
    let alertCount = 0
    let expiringCount = 0

    for (const n of nodes) {
      if (n.online) {
        onlineCount++
        if (n.metrics) {
          totalRx += n.metrics.net_rx
          totalTx += n.metrics.net_tx
        }
      }
      if (n.public) publicCount++
      const isMuted = (n.mute_until ?? 0) > nowSec
      if (isMuted) mutedCount++
      monthRx += n.month_rx
      monthTx += n.month_tx
      const isAlert =
        !isMuted
        && (!n.online
          || trafficTone(n, thresholds.warnAt) !== ""
          || highLoad(n, thresholds.cpuWarn, thresholds.memWarn, thresholds.diskWarn))
      if (isAlert) alertCount++
      if (n.expires_in !== null && n.expires_in <= thresholds.expiryDays) expiringCount++
    }

    const spend = estimateMonthlySpend(nodes, "CNY", fxRates?.rates, fxRates?.source)
    return {
      onlineCount,
      publicCount,
      privateCount: nodes.length - publicCount,
      mutedCount,
      totalRx,
      totalTx,
      monthRx,
      monthTx,
      alertCount,
      expiringCount,
      spend,
    }
  }, [nodes, fxRates, nowSec, thresholds.warnAt, thresholds.expiryDays, thresholds.cpuWarn, thresholds.memWarn, thresholds.diskWarn])

  useEffect(() => {
    if (!reveal.current) return
    const { id, group: joined } = reveal.current
    const node = nodes.find((n) => n.id === id)
    if (!node || (joined !== undefined && node.group !== joined)) return
    document.querySelector(`tbody tr[data-id="${id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" })
    reveal.current = null
  })

  const searching = query.trim() !== "" || group !== "all" || status !== "all"

  const head = useRef<HTMLTableRowElement>(null)
  const [layout, setLayout] = useState<{ width: number; shares: number[] } | null>(null)
  function narrow<T>(set: (v: T) => void) {
    return (v: T) => {
      const row = head.current
      if (!searching && row) {
        const width = row.getBoundingClientRect().width
        setLayout({ width, shares: [...row.cells].map((c) => c.getBoundingClientRect().width / width) })
      }
      set(v)
    }
  }
  const frozen = searching ? layout : null
  useEffect(() => {
    if (!frozen) return
    const width = innerWidth
    const thaw = () => innerWidth !== width && setLayout(null)
    addEventListener("resize", thaw)
    return () => removeEventListener("resize", thaw)
  }, [frozen])
  const col = (i: number) => (frozen?.shares[i] ? { width: `${frozen.shares[i] * 100}%` } : undefined)
  const uninstall = refusal ? "" : uninstallCommand(site, uninstallPlat)

  const locked = {
    onPointerDown: (e: React.PointerEvent) => e.button === 0 && hintLocked(),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return
      e.preventDefault()
      hintLocked()
    },
  }

  const setSingleMute = async (id: number, hours: number) => {
    const mute_until = hours > 0 ? Math.floor(Date.now() / 1000) + hours * 3600 : 0
    try {
      if (isAdmin) {
        await api(`/nodes/${id}`, { method: "PUT", body: JSON.stringify({ mute_until }) })
      } else {
        await batchNodes({ ids: [id], action: "set_mute", mute_until }).catch(() =>
          api(`/nodes/${id}`, { method: "PUT", body: JSON.stringify({ mute_until }) }),
        )
      }
      toast.success(hours > 0 ? `已开启 ${hours} 小时计划维护静默` : "已取消维护窗口")
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  const setSingleCountry = async (id: number, countryPin: string) => {
    const clean = countryPin.trim().toUpperCase()
    try {
      await api(`/nodes/${id}`, { method: "PUT", body: JSON.stringify({ country_pin: clean }) })
      toast.success(clean ? `已修改国旗为 ${regionName(clean)} (${clean})` : "已恢复按 IP 自动识别国旗")
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  const live = useRef({ drag, searching, locked, nodes, visibleIds, setSingleMute, setSingleCountry })
  useLayoutEffect(() => {
    live.current = { drag, searching, locked, nodes, visibleIds, setSingleMute, setSingleCountry }
  })

  const [events] = useState<RowEvents>(() => {
    const target = (id: number) => (live.current.searching ? live.current.locked : live.current.drag.handle(id))
    const open = {
      monitor: setMonitoring,
      ops: setOpsTarget,
      install: setInstalling,
      edit: setEditing,
      delete: setDeleting,
    }
    return {
      handle: (id) => ({
        onPointerDown: (e) => target(id).onPointerDown(e),
        onKeyDown: (e) => target(id).onKeyDown(e),
      }),
      setRank: (id, targetRank) => {
        const orderedIds = live.current.drag.order.map((n) => n.id)
        const next = moveIdToRank(orderedIds, id, targetRank)
        if (!next) return
        const clamped = Math.max(1, Math.min(orderedIds.length, Math.round(targetRank)))
        const rows = head.current?.closest("table")?.tBodies[0] ?? null
        live.current.drag.arrange(next, rows).then((ok) => {
          if (ok) toast.success(`默认排序已更新（第 ${clamped} 位）`, { id: "order-saved", duration: 2000 })
        })
      },
      open: (action, id) => {
        const node = live.current.nodes.find((n) => n.id === id)
        if (node) open[action](node)
      },
      setMute: (id, hours) => live.current.setSingleMute(id, hours),
      setCountry: (id, countryPin) => live.current.setSingleCountry(id, countryPin),
      toggleSelect: (id, checked, shiftKey) => {
        setSelected((prev) => {
          const next = new Set(prev)
          const list = live.current.visibleIds
          const anchor = lastClickedId.current
          if (shiftKey && anchor !== null) {
            const a = list.indexOf(anchor)
            const b = list.indexOf(id)
            if (a >= 0 && b >= 0) {
              const [start, end] = a < b ? [a, b] : [b, a]
              for (let i = start; i <= end; i++) {
                if (checked) next.add(list[i])
                else next.delete(list[i])
              }
              lastClickedId.current = id
              return next
            }
          }
          if (checked) next.add(id)
          else next.delete(id)
          lastClickedId.current = id
          return next
        })
      },
    }
  })

  function hintLocked() {
    toast("筛选时不能拖动排序", {
      id: "drag-locked",
      action: {
        label: "清除筛选",
        onClick: () => {
          scrollTo(0, 0)
          setQuery("")
          setGroup("all")
          setStatus("all")
        },
      },
    })
  }

  function followGroup(id: number, group?: string) {
    if (group) reveal.current = { id, group }
    refresh()
  }

  async function sortByName() {
    setSorting(false)
    const rows = head.current!.closest("table")!.tBodies[0]
    const before = drag.order.map((n) => n.id)
    if (!(await drag.arrange(byName(drag.order).map((n) => n.id), rows))) return
    const undo = () => drag.arrange(keepOrder(before, latest.current).map((n) => n.id), rows)
    toast.success("已按名称排序", { duration: 15_000, action: { label: "撤销", onClick: undo } })
  }

  async function remove() {
    if (!deleting) return
    setRemoving(true)
    try {
      await api(`/nodes/${deleting.id}`, { method: "DELETE" })
      toast.success("已删除")
      setDeleting(null)
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setRemoving(false)
    }
  }

  async function runQuickBatch(
    request: Parameters<typeof batchNodes>[0],
    successText: string,
    clearSelection = false,
  ) {
    if (!selectedIds.length || batchBusy) return
    setBatchBusy(true)
    try {
      await batchNodes(request)
      toast.success(successText)
      if (clearSelection) setSelected(new Set())
      setBatchModal(null)
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBatchBusy(false)
    }
  }

  const selectedNames = useMemo(() => {
    const names = nodes.filter((n) => selectedSet.has(n.id)).map((n) => n.name)
    if (names.length <= 4) return names.join("、")
    return `${names.slice(0, 4).join("、")} 等 ${names.length} 台`
  }, [nodes, selectedSet])

  const summaryBadgeMd = `![Fleet Status](${site.replace(/\/$/, "")}/api/badge/summary.svg)`

  return (
    <div className={`space-y-4 ${selectedIds.length > 0 ? "pb-20" : ""}`}>
      {refusal && <p className="text-sm text-muted-foreground">{refusal}</p>}

      {/* Fleet-wide compact summary bar */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card className="gap-1.5 px-4 py-3.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>在线节点</span>
            <button
              type="button"
              onClick={() => copy(summaryBadgeMd, "已复制全站状态 SVG 徽章 Markdown")}
              title="复制全站状态 SVG 徽章 Markdown"
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] hover:bg-muted hover:text-foreground"
            >
              <Share2 className="size-3" /> 徽章
            </button>
          </div>
          <div className="tnum text-lg font-semibold tracking-tight">
            {summary.onlineCount} <span className="text-sm font-normal text-muted-foreground">/ {nodes.length}</span>
          </div>
          <div className="tnum text-xs text-muted-foreground">
            公开 {summary.publicCount} · 私有 {summary.privateCount}
            {summary.mutedCount > 0 && <span className="text-cyan-600 dark:text-cyan-400"> · 维护 {summary.mutedCount}</span>}
          </div>
        </Card>

        <Card className="gap-1.5 px-4 py-3.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>实时总速率</span>
            <Activity className="size-3.5 opacity-70" />
          </div>
          <div className="tnum flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-sm font-semibold">
            <span>↑ {rate(summary.totalTx)}</span>
            <span className="text-muted-foreground">·</span>
            <span>↓ {rate(summary.totalRx)}</span>
          </div>
          <div className="tnum truncate text-xs text-muted-foreground">
            本月 ↑ {bytes(summary.monthTx)} · ↓ {bytes(summary.monthRx)}
          </div>
        </Card>

        <Card className="gap-1.5 px-4 py-3.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>异常与到期预警</span>
            <AlertTriangle
              className={`size-3.5 ${
                summary.alertCount > 0 || summary.expiringCount > 0 ? "text-near" : "opacity-60"
              }`}
            />
          </div>
          <div className="tnum flex items-baseline gap-3 text-lg font-semibold tracking-tight">
            <span className={summary.alertCount > 0 ? "text-over" : ""}>{summary.alertCount} 异常</span>
            <span className="text-sm font-normal text-muted-foreground">·</span>
            <span className={summary.expiringCount > 0 ? "text-near" : ""}>{summary.expiringCount} 到期</span>
          </div>
          <div className="tnum text-xs text-muted-foreground">
            {summary.alertCount === 0 && summary.expiringCount === 0
              ? "全站节点负载与账单正常"
              : `${thresholds.expiryDays} 天内到期自动汇总提醒`}
          </div>
        </Card>

        <Card className="gap-1.5 px-4 py-3.5" title={summary.spend.rateHint}>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>月度总支出估算</span>
            <Wallet className="size-3.5 opacity-70" />
          </div>
          <div
            className="tnum truncate text-lg font-semibold tracking-tight"
            title={summary.spend.rateHint ? `${summary.spend.totalText}（${summary.spend.rateHint}）` : summary.spend.totalText}
          >
            {summary.spend.totalText}
          </div>
          <div className="tnum truncate text-xs text-muted-foreground" title={summary.spend.breakdownText}>
            {summary.spend.breakdownText}
          </div>
        </Card>
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <div className={`mr-auto flex w-full gap-2 sm:w-auto ${showChips ? "xl:mr-0" : ""}`}>
          <NodeSearch className="min-w-0 flex-1 sm:w-64 sm:flex-none xl:w-48" value={query} onChange={narrow(setQuery)} />
          <GroupFilter nodes={nodes} value={group} onChange={narrow(setGroup)} className="w-32" />
        </div>
        {showChips && (
          <div className="order-last min-h-8 w-full xl:order-none xl:mr-auto xl:w-auto">
            {chips.length > 0 && (
              <Segments
                label="按状态筛选"
                value={status}
                onPick={(key) => narrow(setStatus)(status === key ? "all" : key)}
                options={chips}
              />
            )}
          </div>
        )}
        {isAdmin && (
          <>
            <Button variant="outline" disabled={!nodes.length} onClick={() => setGrouping(true)}>
              <Layers /> 分组
            </Button>
            <Button variant="outline" disabled={!!refusal} onClick={() => { reg.sync(); setRegistering(true) }} className="tnum">
              <Server /> 批量添加{reg.left > 0 && ` · ${Math.ceil(reg.left / 60)} 分`}
            </Button>
            <Button disabled={!!refusal} onClick={() => setCreating(true)}>
              <Plus /> 添加节点
            </Button>
          </>
        )}
      </div>

      {/* Main Node Table */}
      <Card className="overflow-x-auto p-0">
        <Table className={frozen ? "table-fixed" : ""} style={frozen ? { minWidth: frozen.width } : undefined}>
          <TableHeader>
            <TableRow ref={head}>
              {canOperate && (
                <TableHead className="w-9 pr-0" style={col(0)}>
                  <input
                    ref={headerCheckboxRef}
                    type="checkbox"
                    checked={allVisibleSelected}
                    disabled={!visible.length}
                    aria-label="全选当前列表节点"
                    onChange={(e) => {
                      const checked = e.target.checked
                      setSelected((prev) => {
                        const next = new Set(prev)
                        for (const id of visibleIds) {
                          if (checked) next.add(id)
                          else next.delete(id)
                        }
                        return next
                      })
                    }}
                    className="size-3.5 rounded accent-primary align-middle"
                  />
                </TableHead>
              )}
              {isAdmin && (
                <TableHead
                  className="w-[86px] pr-1 whitespace-nowrap"
                  style={col(canOperate ? 1 : 0)}
                  title="拖动或手动输入编号调整默认排序，最上方为 1"
                >
                  排序
                </TableHead>
              )}
              <TableHead className="w-[19%]" style={col((canOperate ? 1 : 0) + (isAdmin ? 1 : 0))}>
                {isAdmin && nodes.length > 1 ? (
                  <button
                    type="button"
                    className="-mx-1 inline-flex items-center gap-1 rounded px-1 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    title={groupsOf(nodes).length ? "按分组名、再按名称排序" : "按名称排序"}
                    onClick={() => {
                      const ids = drag.order.map((n) => n.id).join()
                      if (byName(drag.order).map((n) => n.id).join() === ids) toast("已经是按名称排的顺序")
                      else setSorting(true)
                    }}
                  >
                    名称 <ArrowDownAZ className="size-3.5" />
                  </button>
                ) : (
                  "名称"
                )}
              </TableHead>
              <TableHead className="w-[14%]" style={col((canOperate ? 1 : 0) + (isAdmin ? 1 : 0) + 1)}>IP</TableHead>
              <TableHead className="w-[8%]" style={col((canOperate ? 1 : 0) + (isAdmin ? 1 : 0) + 2)}>状态</TableHead>
              <TableHead className="w-[21%]" style={col((canOperate ? 1 : 0) + (isAdmin ? 1 : 0) + 3)}>实时负载 / 容器 / GPU</TableHead>
              <TableHead className="w-[12%]" style={col((canOperate ? 1 : 0) + (isAdmin ? 1 : 0) + 4)}>流量</TableHead>
              <TableHead className="w-[11%]" style={col((canOperate ? 1 : 0) + (isAdmin ? 1 : 0) + 5)}>价格 / 到期</TableHead>
              <TableHead className="text-right" style={col((canOperate ? 1 : 0) + (isAdmin ? 1 : 0) + 6)}>操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((n) => {
              const row = drag.row(n.id)
              const rank = drag.order.findIndex((item) => item.id === n.id) + 1
              const m = n.metrics
              const memTotal = m?.mem_total || n.mem_total || 0
              const cpuPct = m ? Math.round(m.cpu) : 0
              const memPct = m && memTotal > 0 ? Math.round((m.mem_used / memTotal) * 100) : 0
              const diskPct = Math.round(maxDiskPct(n))
              const tempVal = m?.temp && m.temp > 0 ? Math.round(m.temp) : 0
              const mutedLeft = (n.mute_until ?? 0) > nowSec ? (n.mute_until ?? 0) - nowSec : 0

              const gpus = m?.gpus ?? []
              const gpuBadge = gpus.length
                ? `GPU ${Math.round(Math.max(...gpus.map((g) => g.util)))}%`
                : ""

              const cTotal = m?.containers_total ?? m?.containers?.length ?? 0
              const cRun = m?.containers_running ?? (m?.containers ? m.containers.filter((c) => c.state === "running").length : 0)
              const containerBadge = cTotal > 0 ? `${cRun}/${cTotal}` : ""
              const containerWarn = cTotal > 0 && cRun < cTotal

              const downServices = m?.services?.filter((sv) => !sv.ok).length ?? 0
              const serviceWarn = downServices > 0 ? `服务异常 ${downServices}` : (m?.oom_kills ?? 0) > 0 ? `OOM ${m!.oom_kills}` : ""
              const smartBad = m?.smart?.find((s) => s.health === "crit" || s.health === "warn")
              const smartWarn = smartBad ? (smartBad.health === "crit" ? "SMART 危险" : "SMART 预警") : ""
              const rblWarn = n.rbl_hits && n.rbl_hits.length > 0 ? `RBL ${n.rbl_hits.length}` : ""
              const netDiagWarn =
                n.net_diag === "ip_blocked" ? "疑似被墙" : n.net_diag === "port_blocked" ? "端口阻断" : ""

              const expiryTone =
                n.expires_in !== null
                  ? n.expires_in <= 0
                    ? "text-over font-medium"
                    : n.expires_in <= thresholds.expiryDays
                      ? "text-near"
                      : ""
                  : ""
              const expiresLabel = n.expires_at
                ? n.expires_in !== null && n.expires_in < 0
                  ? `${n.expires_at}（已过期）`
                  : n.expires_at
                : FOREVER

              return (
                <NodeRow
                  key={n.id}
                  id={n.id}
                  rank={rank}
                  totalCount={drag.order.length}
                  selected={selectedSet.has(n.id)}
                  name={n.name}
                  country={n.country}
                  countryAuto={n.country_auto ?? ""}
                  countryPin={!!n.country_pin}
                  group={n.group ?? ""}
                  addresses={n.addresses ?? []}
                  online={n.online}
                  isPublic={n.public}
                  notifyOn={!!n.notify}
                  mutedFor={mutedLeft > 0 ? uptime(mutedLeft) : ""}
                  silentFor={!n.online && n.last_seen_ago !== null && n.last_seen_ago >= 60 ? uptime(n.last_seen_ago) : ""}
                  hasMetrics={!!m}
                  cpuPct={cpuPct}
                  memPct={memPct}
                  diskPct={diskPct}
                  tempText={tempVal > 0 ? `${tempVal}°C` : ""}
                  tempTone={tempVal >= 85 ? "text-over font-medium" : tempVal >= 72 ? "text-near" : ""}
                  stealWarn={(m?.cpu_steal ?? 0) >= 15}
                  gpuBadge={gpuBadge}
                  containerBadge={containerBadge}
                  containerWarn={containerWarn}
                  serviceWarn={serviceWarn}
                  smartWarn={smartWarn}
                  rblWarn={rblWarn}
                  netDiagWarn={netDiagWarn}
                  txRate={m ? rate(m.net_tx) : "0 B/s"}
                  rxRate={m ? rate(m.net_rx) : "0 B/s"}
                  used={bytes(n.month_used, undefined, n.traffic_base)}
                  tone={trafficTone(n, thresholds.warnAt)}
                  limit={n.traffic_limit > 0 ? bytes(n.traffic_limit, undefined, n.traffic_base) : FOREVER}
                  price={n.price > 0 ? money(n.price, n.currency) : "免费"}
                  cycle={n.price > 0 ? cycleLabel(n.billing_cycle) : ""}
                  expires={expiresLabel}
                  expiryTone={expiryTone}
                  rowClass={row.className}
                  dragged={row["data-dragging"]}
                  searching={searching}
                  refused={!!refusal}
                  role={role}
                  events={events}
                />
              )
            })}
          </TableBody>
        </Table>
        {!visible.length && (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {!nodes.length
              ? "还没有节点，右上角添加"
              : picked && found.length
                ? `当前没有${picked.label}的节点`
                : "没有匹配的节点"}
          </p>
        )}
      </Card>

      {/* Floating Batch Action Bar */}
      {canOperate && selectedIds.length > 0 && (
        <div
          role="region"
          aria-label="批量操作栏"
          className="fixed inset-x-4 bottom-4 z-30 mx-auto flex w-fit max-w-full flex-wrap items-center gap-1.5 rounded-xl border bg-background/95 px-3 py-2 shadow-xl backdrop-blur-md animate-in fade-in slide-in-from-bottom-3 duration-150 dark:border-white/15"
        >
          <span className="tnum px-1.5 text-xs font-medium">已选 {selectedIds.length} 台</span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setSelected(new Set())}
            title="取消选择"
            className="text-muted-foreground"
          >
            <X className="size-3.5" /> 取消
          </Button>
          <span className="mx-0.5 h-4 w-px bg-border" />
          {isAdmin && (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={batchBusy}
                onClick={() =>
                  runQuickBatch(
                    { ids: selectedIds, action: "set_public", public: true },
                    `已将 ${selectedIds.length} 台设为公开`,
                  )
                }
              >
                <Eye className="size-3.5" /> 公开
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={batchBusy}
                onClick={() =>
                  runQuickBatch(
                    { ids: selectedIds, action: "set_public", public: false },
                    `已将 ${selectedIds.length} 台设为私有`,
                  )
                }
              >
                <EyeOff className="size-3.5" /> 私有
              </Button>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => setBatchModal("group")}>
                <FolderInput className="size-3.5" /> 分组
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={batchBusy}
                onClick={() =>
                  runQuickBatch(
                    { ids: selectedIds, action: "set_notify", notify: true },
                    `已开启 ${selectedIds.length} 台节点的告警通知`,
                  )
                }
              >
                <Bell className="size-3.5" /> 开告警
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={batchBusy}
                onClick={() =>
                  runQuickBatch(
                    { ids: selectedIds, action: "set_notify", notify: false },
                    `已关闭 ${selectedIds.length} 台节点的告警通知`,
                  )
                }
              >
                <BellOff className="size-3.5" /> 关告警
              </Button>
            </>
          )}

          <Popover open={batchMuteOpen} onOpenChange={setBatchMuteOpen}>
            <PopoverTrigger asChild>
              <Button size="xs" variant="outline" disabled={batchBusy}>
                <Wrench className="size-3.5" /> 维护静默
              </Button>
            </PopoverTrigger>
            <PopoverContent align="center" side="top" className="w-40 p-1">
              {MUTE_OPTIONS.map(([hrs, label]) => (
                <button
                  key={hrs}
                  type="button"
                  onClick={() => {
                    setBatchMuteOpen(false)
                    const mute_until = hrs > 0 ? Math.floor(Date.now() / 1000) + hrs * 3600 : 0
                    runQuickBatch(
                      { ids: selectedIds, action: "set_mute", mute_until },
                      hrs > 0
                        ? `已为 ${selectedIds.length} 台节点开启 ${hrs} 小时维护静默`
                        : `已取消 ${selectedIds.length} 台节点的维护窗口`,
                    )
                  }}
                  className="flex w-full items-center rounded-sm px-2.5 py-1.5 text-left text-xs hover:bg-accent"
                >
                  {label}
                </button>
              ))}
            </PopoverContent>
          </Popover>

          {isAdmin && (
            <>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => setBatchModal("ping-bind")}>
                <Link2 className="size-3.5" /> 绑定探测
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={batchBusy}
                onClick={() =>
                  runQuickBatch(
                    { ids: selectedIds, action: "reprobe" },
                    `已触发 ${selectedIds.length} 台节点的 IP 原生归属与流媒体解锁重测`,
                  )
                }
              >
                <Sparkles className="size-3.5" /> 重测 IP/解锁
              </Button>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => setBatchModal("billing")}>
                <CreditCard className="size-3.5" /> 计费/币种
              </Button>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => setBatchModal("ops-upgrade")}>
                <ShieldCheck className="size-3.5" /> 滚动升级 Agent
              </Button>
              <Button size="xs" variant="destructive" disabled={batchBusy} onClick={() => setBatchModal("delete")}>
                <Trash2 className="size-3.5" /> 删除
              </Button>
            </>
          )}
        </div>
      )}

      {/* Dialogs & Drawers */}
      {monitoring && (
        <FleetDetailDrawer
          nodeId={monitoring.id}
          initialNode={monitoring}
          nodes={nodes}
          site={site}
          onOpenOps={
            isAdmin
              ? (n) => {
                  setMonitoring(null)
                  setOpsTarget(n)
                }
              : undefined
          }
          onRefresh={refresh}
          onClose={() => setMonitoring(null)}
        />
      )}

      {isAdmin && opsTarget && <OpsModal node={nodes.find((n) => n.id === opsTarget.id) ?? opsTarget} onClose={() => setOpsTarget(null)} />}

      {batchModal === "ops-upgrade" && (
        <BatchOpsUpgradeModal
          nodes={nodes.filter((n) => selectedSet.has(n.id))}
          onClose={() => setBatchModal(null)}
          onDone={refresh}
        />
      )}

      {batchModal === "ping-bind" && (
        <BatchPingBindModal
          ids={selectedIds}
          onClose={() => setBatchModal(null)}
          onDone={() => {
            setBatchModal(null)
            refresh()
          }}
        />
      )}

      {batchModal === "group" && (
        <BatchGroupModal
          ids={selectedIds}
          nodes={nodes}
          onClose={() => setBatchModal(null)}
          onDone={() => {
            setBatchModal(null)
            refresh()
          }}
        />
      )}

      {batchModal === "billing" && (
        <BatchBillingModal
          ids={selectedIds}
          onClose={() => setBatchModal(null)}
          onDone={() => {
            setBatchModal(null)
            refresh()
          }}
        />
      )}

      {batchModal === "delete" && (
        <ConfirmDialog
          title={`批量删除 ${selectedIds.length} 台节点？`}
          description={`将删除「${selectedNames}」及其全部历史监控指标、流量记录与连接凭证，操作不可撤销。`}
          confirmLabel={batchBusy ? "删除中…" : `确认删除 (${selectedIds.length} 台)`}
          busy={batchBusy}
          onClose={() => setBatchModal(null)}
          onConfirm={() =>
            runQuickBatch(
              { ids: selectedIds, action: "delete" },
              `已批量删除 ${selectedIds.length} 台节点`,
              true,
            )
          }
        >
          {uninstall && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label className="text-sm font-medium">卸载各机器上的 agent</Label>
                <div className="flex items-center gap-1.5">
                  <Segments
                    label="卸载平台"
                    value={uninstallPlat}
                    onPick={setUninstallPlat}
                    options={[
                      { key: "unix", label: "Linux/BSD" },
                      { key: "windows", label: "Windows" },
                    ]}
                  />
                  <Button variant="ghost" size="sm" onClick={() => copy(uninstall)}>
                    <Copy className="size-4" /> 复制
                  </Button>
                </div>
              </div>
              <Command>{uninstall}</Command>
            </div>
          )}
        </ConfirmDialog>
      )}

      {creating && (
        <CreateNode
          onClose={() => setCreating(false)}
          onSaved={(id) => {
            reveal.current = { id }
            refresh()
          }}
        />
      )}
      {editing && (
        <NodeForm
          node={editing}
          nodes={nodes}
          onClose={() => setEditing(null)}
          onSaved={(group) => followGroup(editing.id, group)}
        />
      )}
      {sorting && (
        <ConfirmDialog
          title="按名称重新排序？"
          description={`全部 ${nodes.length} 台节点将${groupsOf(nodes).length ? "先按分组名、组内再按名称" : "按名称"}重排${groupsOf(nodes).length ? "，未分组的排在最后" : ""}。当前的顺序会被替换，公开页同步变化；排序后 15 秒内可在提示里撤销。`}
          confirmLabel="排序"
          onClose={() => setSorting(false)}
          onConfirm={sortByName}
        />
      )}
      {grouping && <GroupDialog nodes={drag.order} onClose={() => setGrouping(false)} onSaved={followGroup} />}
      {registering && <RegisterDialog site={site} reg={reg} onClose={() => { setRegistering(false); refresh() }} />}

      {installing && (
        <InstallDialog
          node={installing}
          site={site}
          onClose={() => setInstalling(null)}
          onRotated={refresh}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`删除节点「${deleting.name}」？`}
          description="历史指标、流量记录和凭证一并删除，不可恢复。"
          confirmLabel="删除节点"
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={remove}
        >
          {uninstall && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label className="text-sm font-medium">卸载 agent</Label>
                <div className="flex items-center gap-1.5">
                  <Segments
                    label="卸载平台"
                    value={uninstallPlat}
                    onPick={setUninstallPlat}
                    options={[
                      { key: "unix", label: "Linux/BSD" },
                      { key: "windows", label: "Windows" },
                    ]}
                  />
                  <Button variant="ghost" size="sm" onClick={() => copy(uninstall)}>
                    <Copy className="size-4" /> 复制
                  </Button>
                </div>
              </div>
              <Command>{uninstall}</Command>
              <p className="text-xs text-muted-foreground">
                {uninstallPlat === "windows"
                  ? "在管理员 PowerShell 执行，停止并移除 Windows 服务与二进制文件。"
                  : "在这台机器上以 root 执行，停止 agent，删除二进制、env 文件和服务文件。"}
              </p>
            </div>
          )}
        </ConfirmDialog>
      )}
    </div>
  )
}
