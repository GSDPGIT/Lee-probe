import { useCallback, useEffect, useId, useMemo, useState } from "react"
import {
  Activity,
  Box,
  CheckCircle2,
  Copy,
  Cpu,
  Disc,
  Gauge,
  HardDrive,
  Lock,
  MemoryStick,
  Network,
  RefreshCw,
  Route,
  Share2,
  ShieldAlert,
  Sparkles,
  Terminal,
  Thermometer,
  XIcon,
} from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"
import { toast } from "sonner"

import { copy, Field, Segments } from "@/components/common"
import { CountryBadge } from "@/components/Flag"
import { nameText } from "@/components/pickers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  api,
  batchNodes,
  type ContainerInfo,
  type DiskMount,
  type GpuInfo,
  type LatencyMatrixResponse,
  type MetricPoint,
  type Node,
  type NodeMetricsResponse,
  normalizePingSeries,
  type PingSeries,
  type PingTask,
  type PveInfo,
  reprobeNode,
  type RouteInfo,
  type ServiceStatus,
  type SmartInfo,
  type UnlockInfo,
  type UpsInfo,
  type ZfsPool,
} from "@/lib/api"
import { bytes, rate, uptime } from "@/lib/format"
import { GroupInput } from "@/pages/NodeDialogs"

type RangeKey = "1h" | "6h" | "24h" | "7d"

const RANGES: { key: RangeKey; label: string; hours: number; points: number }[] = [
  { key: "1h", label: "1 小时", hours: 1, points: 120 },
  { key: "6h", label: "6 小时", hours: 6, points: 360 },
  { key: "24h", label: "24 小时", hours: 24, points: 360 },
  { key: "7d", label: "7 天", hours: 168, points: 336 },
]

const PALETTE = ["#3b82f6", "#10b981", "#f59e0b", "#8b5cf6", "#f43f5e", "#06b6d4"]

function pctTone(pct: number, warn = 80, crit = 92) {
  if (pct >= crit) return "text-over"
  if (pct >= warn) return "text-near"
  return ""
}

function barTone(pct: number, warn = 80, crit = 92) {
  if (pct >= crit) return "bg-over"
  if (pct >= warn) return "bg-near"
  return "bg-primary"
}

function formatChartTime(ts: number, hours: number) {
  const d = new Date(ts * 1000)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  if (hours <= 24) return `${hh}:${mm}`
  const mo = String(d.getMonth() + 1).padStart(2, "0")
  const da = String(d.getDate()).padStart(2, "0")
  return `${mo}-${da} ${hh}:${mm}`
}

type SeriesSpec = {
  label: string
  color: string
  fill?: boolean
  values: (number | null)[]
}

function SvgTrendChart({
  title,
  subtitle,
  timestamps,
  series,
  hours,
  fixedMax,
  formatValue,
  emptyText = "暂无该时段历史采样",
}: {
  title: string
  subtitle?: React.ReactNode
  timestamps: number[]
  series: SeriesSpec[]
  hours: number
  fixedMax?: number
  formatValue: (v: number) => string
  emptyText?: string
}) {
  const uid = useId().replace(/:/g, "")
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  const W = 600
  const H = 140
  const PAD_TOP = 10
  const PAD_BOTTOM = 10
  const plotH = H - PAD_TOP - PAD_BOTTOM

  const computed = useMemo(() => {
    if (!timestamps.length || !series.some((s) => s.values.some((v) => v !== null && Number.isFinite(v)))) {
      return null
    }
    const minTs = timestamps[0]
    const maxTs = timestamps[timestamps.length - 1]
    const spanTs = Math.max(60, maxTs - minTs)
    let peak = fixedMax ?? 0
    if (fixedMax === undefined) {
      for (const s of series) {
        for (const v of s.values) {
          if (v !== null && Number.isFinite(v) && v > peak) peak = v
        }
      }
    }
    const maxVal = peak > 0 ? (fixedMax ?? peak * 1.12) : 100
    const gapLimit = Math.max(600, (hours * 3600) / 36)

    const xOf = (ts: number, i: number) =>
      timestamps.length === 1 ? W / 2 : ((ts - minTs) / spanTs) * W || (i / (timestamps.length - 1)) * W
    const yOf = (v: number) => PAD_TOP + plotH - Math.max(0, Math.min(1, v / maxVal)) * plotH
    const baseY = PAD_TOP + plotH

    const paths = series.map((s) => {
      const lineParts: string[] = []
      const areaParts: string[] = []
      let seg: { x: number; y: number }[] = []

      const flush = () => {
        if (!seg.length) return
        if (seg.length === 1) {
          const p = seg[0]
          lineParts.push(`M ${(p.x - 1).toFixed(1)} ${p.y.toFixed(1)} L ${(p.x + 1).toFixed(1)} ${p.y.toFixed(1)}`)
        } else {
          const d = seg.map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ")
          lineParts.push(d)
          if (s.fill) {
            areaParts.push(
              `${d} L ${seg[seg.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L ${seg[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`,
            )
          }
        }
        seg = []
      }

      for (let i = 0; i < timestamps.length; i++) {
        const v = s.values[i]
        if (v === null || !Number.isFinite(v) || v < 0) {
          flush()
          continue
        }
        if (seg.length > 0 && i > 0 && timestamps[i] - timestamps[i - 1] > gapLimit) {
          flush()
        }
        seg.push({ x: xOf(timestamps[i], i), y: yOf(v) })
      }
      flush()
      return { ...s, line: lineParts.join(" "), area: areaParts.join(" ") }
    })

    return { maxVal, paths, xOf, yOf }
  }, [timestamps, series, fixedMax, hours, plotH])

  const activeIdx = hoverIdx !== null && hoverIdx < timestamps.length ? hoverIdx : timestamps.length - 1

  return (
    <div className="rounded-xl border bg-muted/20 p-3.5">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h4 className="text-xs font-medium">{title}</h4>
          {subtitle && <span className="tnum text-[11px] text-muted-foreground">{subtitle}</span>}
        </div>
        {computed && activeIdx >= 0 && (
          <div className="tnum flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
            {hoverIdx !== null && (
              <span className="text-muted-foreground">{formatChartTime(timestamps[activeIdx], hours)}</span>
            )}
            {series.map((s) => {
              const val = s.values[activeIdx]
              return (
                <span key={s.label} className="inline-flex items-center gap-1">
                  <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} />
                  <span className="text-muted-foreground">{s.label}</span>
                  <span className="font-medium">{val !== null && val >= 0 ? formatValue(val) : "—"}</span>
                </span>
              )
            })}
          </div>
        )}
      </div>

      {!computed ? (
        <div className="grid h-32 place-items-center text-xs text-muted-foreground">{emptyText}</div>
      ) : (
        <div className="relative select-none">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            className="h-32 w-full overflow-visible"
            onPointerMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              if (!rect.width) return
              const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
              const targetTs = timestamps[0] + ratio * (timestamps[timestamps.length - 1] - timestamps[0])
              let best = 0
              let bestDist = Infinity
              for (let i = 0; i < timestamps.length; i++) {
                const dist = Math.abs(timestamps[i] - targetTs)
                if (dist < bestDist) {
                  bestDist = dist
                  best = i
                }
              }
              setHoverIdx(best)
            }}
            onPointerLeave={() => setHoverIdx(null)}
          >
            <defs>
              {computed.paths.map((p, idx) =>
                p.fill ? (
                  <linearGradient key={p.label} id={`${uid}-g-${idx}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={p.color} stopOpacity="0.24" />
                    <stop offset="100%" stopColor={p.color} stopOpacity="0.01" />
                  </linearGradient>
                ) : null,
              )}
            </defs>

            {[0, 0.5, 1].map((step) => {
              const y = PAD_TOP + plotH * step
              return (
                <line
                  key={step}
                  x1={0}
                  x2={W}
                  y1={y}
                  y2={y}
                  stroke="currentColor"
                  strokeDasharray={step === 1 ? undefined : "3 3"}
                  className="text-border"
                  vectorEffect="non-scaling-stroke"
                />
              )
            })}

            {computed.paths.map((p, idx) => (
              <g key={p.label}>
                {p.fill && p.area && <path d={p.area} fill={`url(#${uid}-g-${idx})`} />}
                {p.line && (
                  <path
                    d={p.line}
                    fill="none"
                    stroke={p.color}
                    strokeWidth={1.75}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
              </g>
            ))}

            {hoverIdx !== null && hoverIdx < timestamps.length && (
              <g>
                <line
                  x1={computed.xOf(timestamps[hoverIdx], hoverIdx)}
                  x2={computed.xOf(timestamps[hoverIdx], hoverIdx)}
                  y1={PAD_TOP}
                  y2={PAD_TOP + plotH}
                  stroke="currentColor"
                  strokeDasharray="2 2"
                  className="text-muted-foreground/60"
                  vectorEffect="non-scaling-stroke"
                />
                {computed.paths.map((p) => {
                  const val = p.values[hoverIdx]
                  if (val === null || val < 0) return null
                  return (
                    <circle
                      key={p.label}
                      cx={computed.xOf(timestamps[hoverIdx], hoverIdx)}
                      cy={computed.yOf(val)}
                      r={3.5}
                      fill={p.color}
                      stroke="var(--background)"
                      strokeWidth={1.5}
                      vectorEffect="non-scaling-stroke"
                    />
                  )
                })}
              </g>
            )}
          </svg>
          <div className="tnum mt-1 flex justify-between text-[10px] text-muted-foreground">
            <span>{formatChartTime(timestamps[0], hours)}</span>
            <span>峰值 {formatValue(computed.maxVal / (fixedMax !== undefined ? 1 : 1.12))}</span>
            <span>{formatChartTime(timestamps[timestamps.length - 1], hours)}</span>
          </div>
        </div>
      )}
    </div>
  )
}

function DiskList({ disks, totalUsed, totalSize }: { disks?: DiskMount[]; totalUsed: number; totalSize: number }) {
  const items: DiskMount[] =
    disks && disks.length > 0
      ? disks
      : totalSize > 0
        ? [{ mount: "/", fs: "总磁盘", total: totalSize, used: totalUsed }]
        : []

  if (!items.length) return null

  return (
    <section className="space-y-2.5">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <HardDrive className="size-3.5" /> 磁盘与挂载分区 ({items.length})
        </h3>
        {totalSize > 0 && (
          <span className="tnum text-xs text-muted-foreground">
            总计 {bytes(totalUsed)} / {bytes(totalSize)}
          </span>
        )}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {items.map((d) => {
          const pct = d.total > 0 ? Math.min(100, (d.used / d.total) * 100) : 0
          return (
            <div key={`${d.mount}-${d.fs}`} className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex min-w-0 items-center gap-1.5">
                  <code className="truncate font-mono font-medium">{d.mount}</code>
                  {d.fs && (
                    <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal text-muted-foreground">
                      {d.fs}
                    </Badge>
                  )}
                </div>
                <span className={`tnum shrink-0 font-medium ${pctTone(pct, 80, 90)}`}>{pct.toFixed(1)}%</span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted">
                <div className={`h-full rounded-full transition-all ${barTone(pct, 80, 90)}`} style={{ width: `${pct}%` }} />
              </div>
              <div className="tnum mt-1 text-[11px] text-muted-foreground">
                {bytes(d.used)} / {bytes(d.total)}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function GpuSection({ gpus }: { gpus?: GpuInfo[] }) {
  if (!gpus?.length) return null
  return (
    <section className="space-y-2.5">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Gauge className="size-3.5" /> GPU 算力与显存状态 ({gpus.length})
      </h3>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {gpus.map((g, i) => {
          const vramPct = g.mem_total > 0 ? Math.min(100, (g.mem_used / g.mem_total) * 100) : 0
          return (
            <div key={`${g.name}-${i}`} className="space-y-2 rounded-lg border bg-muted/20 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium" title={g.name}>
                  {g.name}
                </span>
                <div className="tnum flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
                  {g.temp !== undefined && g.temp > 0 && (
                    <span className={pctTone(g.temp, 78, 88)}>{g.temp.toFixed(0)}°C</span>
                  )}
                  {g.power_w !== undefined && g.power_w > 0 && <span>{g.power_w.toFixed(0)}W</span>}
                </div>
              </div>
              <div className="space-y-1">
                <div className="tnum flex justify-between text-[11px]">
                  <span className="text-muted-foreground">核心利用率</span>
                  <span className={`font-medium ${pctTone(g.util, 85, 95)}`}>{g.util.toFixed(1)}%</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div className={`h-full rounded-full transition-all ${barTone(g.util, 85, 95)}`} style={{ width: `${Math.min(100, g.util)}%` }} />
                </div>
              </div>
              {g.mem_total > 0 && (
                <div className="space-y-1">
                  <div className="tnum flex justify-between text-[11px]">
                    <span className="text-muted-foreground">显存 {bytes(g.mem_used)} / {bytes(g.mem_total)}</span>
                    <span className={`font-medium ${pctTone(vramPct, 85, 95)}`}>{vramPct.toFixed(1)}%</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div className={`h-full rounded-full transition-all ${barTone(vramPct, 85, 95)}`} style={{ width: `${vramPct}%` }} />
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

function SmartSection({ smart }: { smart?: SmartInfo[] }) {
  if (!smart?.length) return null
  return (
    <section className="space-y-2.5">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Disc className="size-3.5" /> 硬盘 S.M.A.R.T. 健康与磨损寿命 ({smart.length})
      </h3>
      <div className="grid gap-2 sm:grid-cols-2">
        {smart.map((s) => {
          const healthTone =
            s.health === "crit"
              ? "border-over/40 bg-over/10 text-over"
              : s.health === "warn"
                ? "border-near/40 bg-near/10 text-near"
                : s.health === "ok"
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "text-muted-foreground"
          const healthLabel = s.health === "crit" ? "危险" : s.health === "warn" ? "预警" : s.health === "ok" ? "健康" : "未知"
          const lifeLeft = s.wear_pct !== undefined ? Math.max(0, 100 - s.wear_pct) : null
          return (
            <div key={s.device} className="space-y-1.5 rounded-lg border bg-muted/20 px-3 py-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <code className="font-mono font-medium">{s.device}</code>
                  {s.model && <span className="ml-1.5 truncate text-muted-foreground">{s.model}</span>}
                </div>
                <Badge variant="outline" className={`shrink-0 px-1.5 py-0 text-[10px] font-normal ${healthTone}`}>
                  {healthLabel}
                </Badge>
              </div>
              <div className="tnum flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                {s.temp !== undefined && s.temp > 0 && (
                  <span className={pctTone(s.temp, 55, 65)}>温度 {s.temp.toFixed(0)}°C</span>
                )}
                {s.wear_pct !== undefined && (
                  <span className={pctTone(s.wear_pct, 80, 92)}>已磨损 {s.wear_pct}%（寿命 {lifeLeft}%）</span>
                )}
                {s.power_hours !== undefined && <span>通电 {s.power_hours.toLocaleString()} h</span>}
              </div>
              {lifeLeft !== null && (
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full rounded-full ${s.wear_pct! >= 90 ? "bg-over" : s.wear_pct! >= 75 ? "bg-near" : "bg-emerald-500"}`}
                    style={{ width: `${lifeLeft}%` }}
                  />
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

function ContainersSection({
  containers,
  running,
  total,
}: {
  containers?: ContainerInfo[]
  running?: number
  total?: number
}) {
  const list = containers ?? []
  const totalCount = total ?? list.length
  const runningCount = running ?? list.filter((c) => c.state === "running").length
  if (!list.length && !totalCount) return null

  return (
    <section className="space-y-2.5">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Box className="size-3.5" /> Docker / Podman 容器
        </h3>
        <span className="tnum text-xs text-muted-foreground">
          运行中 <span className="font-medium text-foreground">{runningCount}</span> / {totalCount}
        </span>
      </div>
      {list.length > 0 && (
        <div className="max-h-56 divide-y overflow-y-auto rounded-lg border bg-muted/20 px-3 [scrollbar-gutter:stable]">
          {list.map((c) => {
            const isRunning = c.state === "running"
            const stateTone = isRunning
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : c.state === "paused"
                ? "border-near/40 bg-near/10 text-near"
                : "border-over/40 bg-over/10 text-over"
            return (
              <div key={c.name} className="flex items-center justify-between gap-2 py-2 text-xs">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <Badge variant="outline" className={`px-1.5 py-0 text-[10px] font-normal ${stateTone}`}>
                      {c.state}
                    </Badge>
                    <code className="truncate font-mono font-medium">{c.name}</code>
                  </div>
                  {(c.image || c.status) && (
                    <div className="truncate text-[11px] text-muted-foreground">
                      {[c.image, c.status].filter(Boolean).join(" · ")}
                    </div>
                  )}
                </div>
                <div className="tnum shrink-0 text-right text-[11px] text-muted-foreground">
                  {c.cpu !== undefined && <div>CPU {c.cpu.toFixed(1)}%</div>}
                  {c.mem !== undefined && c.mem > 0 && <div>{bytes(c.mem)}</div>}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

function NodeBadgeSection({ node, site }: { node: Node; site: string }) {
  const [badgeTheme, setBadgeTheme] = useState<"dark" | "light">("dark")
  const origin = site.replace(/\/$/, "")
  const svgUrl = `${origin}/api/badge/node/${node.id}.svg?theme=${badgeTheme}`
  const mdCode = `![${node.name}](${svgUrl})`

  return (
    <section className="space-y-2.5 rounded-xl border bg-muted/20 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium">
          <Share2 className="size-3.5 text-muted-foreground" /> 单节点公开状态 SVG 徽章
        </span>
        {node.public && (
          <Segments
            label="徽章配色"
            value={badgeTheme}
            onPick={setBadgeTheme}
            options={[
              { key: "dark", label: "暗色" },
              { key: "light", label: "亮色" },
            ]}
          />
        )}
      </div>

      {node.public ? (
        <div className="space-y-2.5">
          <div className="overflow-x-auto rounded-lg border bg-background/60 p-2.5">
            <img src={`/api/badge/node/${node.id}.svg?theme=${badgeTheme}`} alt={`${node.name} 状态徽章`} className="h-5" />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="xs" variant="outline" onClick={() => copy(mdCode, "已复制 Markdown 徽章代码")}>
              <Copy className="size-3" /> 复制 Markdown
            </Button>
            <Button size="xs" variant="ghost" onClick={() => copy(svgUrl, "已复制 SVG 徽章直链")}>
              复制 SVG 链接
            </Button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          当前为私有节点（外部访问返回 404）。将节点设为「公开显示」并开放公开页后，可在此一键复制实时 SVG 状态徽章嵌入 README 或监控页。
        </p>
      )}
    </section>
  )
}

function UptimeStrip({ sla, bars }: { sla?: number | null; bars?: number[] | null }) {
  if ((sla === undefined || sla === null) && !bars?.length) return null
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border bg-muted/20 px-3 py-2">
      <div className="text-xs">
        <span className="text-muted-foreground">近 30 天可用率</span>
        {sla !== undefined && sla !== null && (
          <span className={`tnum ml-2 font-semibold ${sla < 95 ? "text-over" : sla < 99 ? "text-near" : "text-foreground"}`}>
            {sla.toFixed(2)}%
          </span>
        )}
      </div>
      {bars && bars.length > 0 && (
        <div className="flex items-center gap-0.5" title="过去 30 天每日在线健康度（右端为今日）">
          {bars.map((v, i) => {
            const color =
              v === 255
                ? "bg-muted-foreground/20"
                : v >= 99
                  ? "bg-emerald-500"
                  : v >= 90
                    ? "bg-amber-500"
                    : "bg-rose-500"
            const tip = v === 255 ? "未建档" : `${v}%`
            return <span key={i} title={tip} className={`h-4 w-1.5 rounded-[1px] ${color}`} />
          })}
        </div>
      )}
    </div>
  )
}

function ServicesSection({ services }: { services?: ServiceStatus[] }) {
  if (!services?.length) return null
  const okCount = services.filter((s) => s.ok).length
  return (
    <section className="space-y-2.5">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <CheckCircle2 className="size-3.5" /> 关键服务 / 进程 / 端口守护
        </h3>
        <span className="tnum text-xs text-muted-foreground">
          正常 <span className="font-medium text-foreground">{okCount}</span> / {services.length}
        </span>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {services.map((s) => (
          <div
            key={s.target}
            className="flex items-center justify-between gap-2 rounded-lg border bg-muted/20 px-3 py-2 text-xs"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <Badge variant="outline" className="px-1 py-0 text-[10px] font-normal uppercase text-muted-foreground">
                  {s.kind}
                </Badge>
                <code className="truncate font-mono font-medium">{s.name}</code>
              </div>
              {s.detail && <div className="truncate text-[11px] text-muted-foreground">{s.detail}</div>}
            </div>
            <Badge
              variant="outline"
              className={`shrink-0 px-1.5 py-0 text-[10px] font-normal ${
                s.ok
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "border-over/40 bg-over/10 text-over"
              }`}
            >
              {s.ok ? "正常" : "异常"}
            </Badge>
          </div>
        ))}
      </div>
    </section>
  )
}

function RoutesAndUnlocksSection({ routes, unlocks }: { routes?: RouteInfo[]; unlocks?: UnlockInfo[] }) {
  if (!routes?.length && !unlocks?.length) return null
  const carrierLabel: Record<string, string> = { CT: "电信", CU: "联通", CM: "移动", INTL: "国际" }
  return (
    <section className="space-y-3">
      {routes && routes.length > 0 && (
        <div className="space-y-2">
          <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Route className="size-3.5" /> 三网回程路由指纹
          </h3>
          <div className="flex flex-wrap gap-2">
            {routes.map((r, i) => (
              <div
                key={`${r.carrier}-${i}`}
                title={r.detail}
                className="inline-flex items-center gap-1.5 rounded-lg border bg-muted/20 px-2.5 py-1.5 text-xs"
              >
                <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
                  {carrierLabel[r.carrier] ?? r.carrier}
                </Badge>
                <span className="font-medium">{r.line}</span>
                {r.rtt_ms !== undefined && r.rtt_ms !== null && (
                  <span className="tnum text-[11px] text-muted-foreground">{r.rtt_ms}ms</span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {unlocks && unlocks.length > 0 && (
        <div className="space-y-2">
          <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Sparkles className="size-3.5" /> 流媒体与 AI 解锁检测
          </h3>
          <div className="flex flex-wrap gap-1.5">
            {unlocks.map((u) => {
              const tone =
                u.status === "ok"
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : u.status === "org"
                    ? "border-near/40 bg-near/10 text-near"
                    : "border-border text-muted-foreground opacity-70"
              const tag = u.status === "ok" ? (u.region || "解锁") : u.status === "org" ? "自制" : "未解锁"
              return (
                <Badge key={u.service} variant="outline" className={`gap-1 px-2 py-0.5 text-xs font-normal ${tone}`}>
                  <span>{u.service}</span>
                  <span className="tnum font-medium">{tag}</span>
                </Badge>
              )
            })}
          </div>
        </div>
      )}
    </section>
  )
}

function SecurityPostureSection({
  netDiag,
  rblHits,
  sshFailed,
  sshStatus,
}: {
  netDiag?: string
  rblHits?: string[]
  sshFailed?: number | null
  sshStatus?: "file" | "journal" | "unavailable"
}) {
  const hasDiag = Boolean(netDiag && netDiag !== "ok")
  const hasRbl = Boolean(rblHits && rblHits.length > 0)
  const hasSsh = Boolean(sshStatus) || (typeof sshFailed === "number" && sshFailed > 0)
  if (!hasDiag && !hasRbl && !hasSsh) return null

  const diagLabel =
    netDiag === "ip_blocked"
      ? "出口阻断 / 疑似被墙"
      : netDiag === "port_blocked"
        ? "服务端口阻断"
        : netDiag === "true_down"
          ? "全网不可达 (宕机)"
          : netDiag

  return (
    <section className="space-y-2">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <ShieldAlert className="size-3.5" /> 网络安全态势与审计
      </h3>
      <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/20 p-3 text-xs">
        {hasDiag && (
          <Badge variant="outline" className="border-near/40 bg-near/10 font-normal text-near">
            网络诊断：{diagLabel}
          </Badge>
        )}
        {hasSsh && (
          <Badge variant="outline" className="tnum font-normal">
            {sshStatus === "unavailable" ? "SSH 日志读取不可用" :
              "SSH 日志中观察到的失败登录：" + (sshFailed ?? 0).toLocaleString() + " 次"}
          </Badge>
        )}
        {hasRbl &&
          rblHits!.map((hit) => (
            <Badge key={hit} variant="outline" className="border-over/40 bg-over/10 font-mono text-[11px] font-normal text-over">
              RBL: {hit}
            </Badge>
          ))}
      </div>
    </section>
  )
}

function HomelabSection({ pve, zfs, ups }: { pve?: PveInfo | null; zfs?: ZfsPool[]; ups?: UpsInfo | null }) {
  const hasPve = Boolean(pve && (pve.lxc_total > 0 || pve.qemu_total > 0))
  const hasZfs = Boolean(zfs && zfs.length > 0)
  const hasUps = Boolean(ups)
  if (!hasPve && !hasZfs && !hasUps) return null

  return (
    <section className="space-y-2.5">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <MemoryStick className="size-3.5" /> Homelab 宿主机遥测 (PVE / ZFS / UPS)
      </h3>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {hasPve && pve && (
          <div className="space-y-1 rounded-lg border bg-muted/20 p-3 text-xs">
            <div className="font-medium">Proxmox VE 虚拟化</div>
            <div className="tnum text-muted-foreground">
              QEMU 虚拟机：<span className="font-medium text-foreground">{pve.qemu_running}</span> / {pve.qemu_total}
              {" · "}
              LXC 容器：<span className="font-medium text-foreground">{pve.lxc_running}</span> / {pve.lxc_total}
            </div>
          </div>
        )}
        {hasUps && ups && (
          <div className="space-y-1 rounded-lg border bg-muted/20 p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">UPS 不间断电源</span>
              <Badge
                variant="outline"
                className={`px-1.5 py-0 text-[10px] font-normal ${
                  ups.status.startsWith("OL")
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                    : "border-over/40 bg-over/10 text-over"
                }`}
              >
                {ups.status}
              </Badge>
            </div>
            <div className="tnum text-muted-foreground">
              电量 {ups.charge_pct}% · 负载 {ups.load_pct}%
              {ups.power_w > 0 ? ` (${ups.power_w}W)` : ""}
              {ups.runtime_secs > 0 ? ` · 续航 ${uptime(ups.runtime_secs)}` : ""}
            </div>
          </div>
        )}
        {hasZfs &&
          zfs!.map((pool) => {
            const pct = pool.size > 0 ? Math.min(100, (pool.alloc / pool.size) * 100) : 0
            const healthy = pool.health === "ONLINE"
            return (
              <div key={pool.name} className="space-y-1.5 rounded-lg border bg-muted/20 p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <code className="font-mono font-medium">ZFS: {pool.name}</code>
                  <Badge
                    variant="outline"
                    className={`px-1.5 py-0 text-[10px] font-normal ${
                      healthy
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : "border-over/40 bg-over/10 text-over"
                    }`}
                  >
                    {pool.health}
                  </Badge>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div className={`h-full rounded-full ${barTone(pct, 80, 90)}`} style={{ width: `${pct}%` }} />
                </div>
                <div className="tnum text-[11px] text-muted-foreground">
                  {bytes(pool.alloc)} / {bytes(pool.size)} ({pct.toFixed(1)}%)
                </div>
              </div>
            )
          })}
      </div>
    </section>
  )
}

export function NodeMonitorDrawer({
  nodeId,
  initialNode,
  nodes,
  site,
  onOpenOps,
  onRefresh,
  onClose,
}: {
  nodeId: number
  initialNode: Node
  nodes: Node[]
  site: string
  onOpenOps?: (node: Node) => void
  onRefresh?: () => void
  onClose: () => void
}) {
  const node = nodes.find((n) => n.id === nodeId) ?? initialNode
  const m = node.metrics
  const nowSec = Math.floor(Date.now() / 1000)
  const mutedLeft = (node.mute_until ?? 0) > nowSec ? (node.mute_until ?? 0) - nowSec : 0

  const [range, setRange] = useState<RangeKey>("24h")
  const [reprobing, setReprobing] = useState(false)
  const [history, setHistory] = useState<MetricPoint[]>([])
  const [pingSeries, setPingSeries] = useState<PingSeries[]>([])
  const [matrix, setMatrix] = useState<LatencyMatrixResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState("")
  const [reloadSeq, setReloadSeq] = useState(0)

  const currentRange = RANGES.find((r) => r.key === range) ?? RANGES[2]

  const pickRange = useCallback((next: RangeKey) => {
    setRange(next)
    setLoading(true)
    setErr("")
  }, [])

  const triggerRefresh = useCallback(() => {
    setLoading(true)
    setErr("")
    setReloadSeq((n) => n + 1)
  }, [])

  useEffect(() => {
    let cancelled = false
    const { hours, points } = currentRange
    Promise.all([
      api<NodeMetricsResponse>(`/nodes/${nodeId}/metrics?hours=${hours}&points=${points}`),
      api<LatencyMatrixResponse>(`/latency-matrix?hours=${hours}`).catch(() => null),
    ])
      .then(([res, mat]) => {
        if (cancelled) return
        setHistory(Array.isArray(res.metrics) ? res.metrics : [])
        setPingSeries(normalizePingSeries(res))
        setMatrix(mat)
        setErr("")
      })
      .catch((e: Error) => {
        if (!cancelled) setErr(e.message)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [nodeId, currentRange, reloadSeq])

  const timestamps = useMemo(() => history.map((p) => p.ts), [history])
  const hasSteal = useMemo(() => history.some((p) => (p.cpu_steal ?? 0) > 0.05), [history])
  const peakTemp = useMemo(() => {
    let max = 0
    for (const p of history) if (p.temp && p.temp > max) max = p.temp
    return max
  }, [history])

  const memTotal = m?.mem_total || node.mem_total || 0
  const swapTotal = m?.swap_total || node.swap_total || 0
  const memPct = m && memTotal > 0 ? Math.min(100, (m.mem_used / memTotal) * 100) : 0
  const swapPct = m && swapTotal > 0 ? Math.min(100, (m.swap_used / swapTotal) * 100) : 0

  const nodeMatrixRow = matrix?.nodes.find((r) => r.node_id === node.id)
  const matrixTasks = (matrix?.tasks ?? []).filter((t) => nodeMatrixRow?.cells[String(t.id)] !== undefined)

  const pingChart = useMemo(() => {
    if (!pingSeries.length) return null
    const allTs = new Set<number>()
    const rawMaps = pingSeries.map((s) => {
      const list = s.points ?? s.records ?? []
      const map = new Map<number, number | null>()
      for (const pt of list) {
        const val = pt.latency ?? pt.avg ?? pt.ms ?? null
        allTs.add(pt.ts)
        map.set(pt.ts, val !== null && val >= 0 ? val : null)
      }
      return { name: s.name, map }
    })
    const ts = [...allTs].sort((a, b) => a - b)
    if (!ts.length) return null
    return {
      ts,
      series: rawMaps.map((r, i) => ({
        label: r.name,
        color: PALETTE[i % PALETTE.length],
        values: ts.map((t) => r.map.get(t) ?? null),
      })),
    }
  }, [pingSeries])

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px] data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="fixed inset-y-0 right-0 z-50 flex h-dvh w-full max-w-2xl flex-col border-l bg-background shadow-2xl duration-200 outline-none data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=open]:animate-in data-[state=open]:slide-in-from-right"
        >
          <div className="flex items-start justify-between gap-4 border-b px-6 py-4">
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <DialogPrimitive.Title className="text-base font-semibold">
                  {nameText(node.name)}
                </DialogPrimitive.Title>
                {node.country && <CountryBadge code={node.country} pinned={!!node.country_pin} />}
                <Badge variant={node.online ? "default" : "secondary"} className="font-normal">
                  {node.online ? "在线" : "离线"}
                </Badge>
                {mutedLeft > 0 && (
                  <Badge
                    variant="outline"
                    className="tnum border-cyan-500/40 bg-cyan-500/10 font-normal text-cyan-700 dark:text-cyan-300"
                  >
                    维护中 · 剩 {uptime(mutedLeft)}
                  </Badge>
                )}
                {!node.public && (
                  <Badge variant="outline" className="font-normal">
                    私有节点
                  </Badge>
                )}
                {node.group && (
                  <Badge variant="secondary" className="font-normal">
                    {node.group}
                  </Badge>
                )}
              </div>
              <DialogPrimitive.Description className="tnum text-xs text-muted-foreground">
                {[
                  node.os,
                  node.kernel,
                  node.arch,
                  node.virt,
                  node.agent_version && `Agent v${node.agent_version}`,
                  m?.uptime ? `运行 ${uptime(m.uptime)}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || "尚未收到系统规格上报"}
              </DialogPrimitive.Description>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {onOpenOps && (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={reprobing}
                  onClick={async () => {
                    setReprobing(true)
                    try {
                      const res = await reprobeNode(node.id)
                      const parts = [
                        res.ip_rir_country ? `归属 ${res.ip_rir_country}` : "已刷新归属",
                        res.agent_notified ? "已通知 Agent 立即重测路由与解锁" : "节点离线或未推送",
                      ]
                      toast.success(`重测已触发：${parts.join(" · ")}`)
                      onRefresh?.()
                    } catch (err) {
                      toast.error((err as Error).message)
                    } finally {
                      setReprobing(false)
                    }
                  }}
                  title="立即重测该节点的原生 IP 归属与流媒体/AI 解锁状态"
                >
                  <Sparkles className={`size-3.5 ${reprobing ? "animate-pulse" : ""}`} />
                  {reprobing ? "重测中…" : "重测 IP/解锁"}
                </Button>
              )}
              {onOpenOps && node.online && (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => onOpenOps(node)}
                  title="打开零信任安全轻运维"
                >
                  <Terminal className="size-3.5" /> 轻运维
                </Button>
              )}
              <DialogPrimitive.Close
                aria-label="关闭监控抽屉"
                className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <XIcon className="size-4" />
              </DialogPrimitive.Close>
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5 [scrollbar-gutter:stable]">
            <UptimeStrip sla={node.sla_30d} bars={node.uptime_bars} />

            {/* Hardware & live telemetry cards */}
            <section className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2 rounded-xl border bg-muted/20 p-3.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
                    <Cpu className="size-3.5" /> CPU 处理器
                  </span>
                  <div className="tnum flex items-center gap-2">
                    {m?.temp !== undefined && m.temp > 0 && (
                      <span className={`inline-flex items-center gap-0.5 font-medium ${pctTone(m.temp, 72, 85)}`}>
                        <Thermometer className="size-3" />
                        {m.temp.toFixed(1)}°C
                      </span>
                    )}
                    <span className={`text-sm font-semibold ${m ? pctTone(m.cpu, 75, 90) : ""}`}>
                      {m ? `${m.cpu.toFixed(1)}%` : "—"}
                    </span>
                  </div>
                </div>
                {m && (
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full rounded-full transition-all ${barTone(m.cpu, 75, 90)}`}
                      style={{ width: `${Math.min(100, m.cpu)}%` }}
                    />
                  </div>
                )}
                <div className="truncate text-xs text-muted-foreground" title={node.cpu_name}>
                  {node.cpu_name || "未知型号"}
                  {node.cpu_cores > 0 && <span className="tnum"> · {node.cpu_cores} 核</span>}
                </div>
                {m && (
                  <div className="tnum flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                    <span>负载 {m.load.map((v) => v.toFixed(2)).join(" / ")}</span>
                    {m.cpu_steal !== undefined && (
                      <span className={pctTone(m.cpu_steal, 10, 25)}>
                        超售 Steal {m.cpu_steal.toFixed(1)}%
                      </span>
                    )}
                    {m.cpu_iowait !== undefined && <span>IOWait {m.cpu_iowait.toFixed(1)}%</span>}
                  </div>
                )}
              </div>

              <div className="space-y-2 rounded-xl border bg-muted/20 p-3.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
                    <MemoryStick className="size-3.5" /> 内存与交换分区
                  </span>
                  <span className={`tnum text-sm font-semibold ${m ? pctTone(memPct, 80, 92) : ""}`}>
                    {m && memTotal > 0 ? `${memPct.toFixed(1)}%` : "—"}
                  </span>
                </div>
                {m && memTotal > 0 && (
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full rounded-full transition-all ${barTone(memPct, 80, 92)}`}
                      style={{ width: `${memPct}%` }}
                    />
                  </div>
                )}
                <div className="tnum text-xs text-muted-foreground">
                  {m ? `${bytes(m.mem_used)} / ${bytes(memTotal)}` : bytes(memTotal)}
                  {m?.mem_cached !== undefined && m.mem_cached > 0 && `（缓存 ${bytes(m.mem_cached)}）`}
                </div>
                <div className="tnum flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span>
                    Swap：{swapTotal > 0 ? `${m ? bytes(m.swap_used) : "0 B"} / ${bytes(swapTotal)} (${swapPct.toFixed(0)}%)` : "未启用"}
                  </span>
                  {(m?.oom_kills ?? 0) > 0 && (
                    <span className="inline-flex items-center gap-0.5 font-medium text-over">
                      <ShieldAlert className="size-3" /> OOM {m!.oom_kills} 次
                    </span>
                  )}
                </div>
              </div>

              <div className="space-y-1.5 rounded-xl border bg-muted/20 p-3.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
                    <Network className="size-3.5" /> 实时网络与流量
                  </span>
                  {m && (
                    <span className="tnum text-xs font-medium">
                      ↑ {rate(m.net_tx)} · ↓ {rate(m.net_rx)}
                    </span>
                  )}
                </div>
                <div className="tnum text-xs text-muted-foreground">
                  本期：↑ {bytes(node.month_tx, undefined, node.traffic_base)} · ↓ {bytes(node.month_rx, undefined, node.traffic_base)}
                </div>
                <div className="tnum text-[11px] text-muted-foreground">
                  累计：↑ {bytes(node.total_tx, undefined, node.traffic_base)} · ↓ {bytes(node.total_rx, undefined, node.traffic_base)}
                </div>
              </div>

              <div className="space-y-1.5 rounded-xl border bg-muted/20 p-3.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
                    <Activity className="size-3.5" /> 连接数与磁盘吞吐
                  </span>
                  {m && <span className="tnum text-xs font-medium">进程 {m.procs}</span>}
                </div>
                <div className="tnum text-xs text-muted-foreground">
                  {m ? `活跃连接：TCP ${m.tcp} · UDP ${m.udp}` : "节点当前离线"}
                </div>
                <div className="tnum text-[11px] text-muted-foreground">
                  {m && (m.disk_read !== undefined || m.disk_write !== undefined)
                    ? `块设备 IO：读 ${rate(m.disk_read ?? 0)} · 写 ${rate(m.disk_write ?? 0)}`
                    : `上报周期：${node.interval ? `${node.interval} 秒` : "默认"}`}
                </div>
              </div>
            </section>

            <ServicesSection services={m?.services} />

            <SecurityPostureSection
              netDiag={node.net_diag}
              rblHits={node.rbl_hits}
              sshFailed={m?.ssh_failed}
              sshStatus={m?.ssh_status}
            />

            <HomelabSection pve={m?.pve} zfs={m?.zfs} ups={m?.ups} />

            <RoutesAndUnlocksSection routes={m?.routes} unlocks={m?.unlocks} />

            <GpuSection gpus={m?.gpus} />

            <DiskList
              disks={m?.disks}
              totalUsed={m?.disk_used ?? 0}
              totalSize={m?.disk_total || node.disk_total || 0}
            />

            <SmartSection smart={m?.smart} />

            <ContainersSection
              containers={m?.containers}
              running={m?.containers_running}
              total={m?.containers_total}
            />

            <NodeBadgeSection node={node} site={site} />

            {/* Historical charts */}
            <section className="space-y-3 border-t pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium">历史趋势曲线</h3>
                <div className="flex items-center gap-2">
                  <Segments
                    label="时间范围"
                    value={range}
                    onPick={pickRange}
                    options={RANGES.map((r) => ({ key: r.key, label: r.label }))}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8"
                    disabled={loading}
                    onClick={triggerRefresh}
                    title="刷新历史数据"
                    aria-label="刷新历史数据"
                  >
                    <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
                  </Button>
                </div>
              </div>

              {err && <p className="text-xs text-destructive">读取历史数据失败：{err}</p>}

              <div className="space-y-3">
                <SvgTrendChart
                  title="CPU 使用率"
                  subtitle={peakTemp > 0 ? `最高温度 ${peakTemp.toFixed(1)}°C` : undefined}
                  timestamps={timestamps}
                  hours={currentRange.hours}
                  fixedMax={100}
                  formatValue={(v) => `${v.toFixed(1)}%`}
                  series={[
                    {
                      label: "CPU",
                      color: "#3b82f6",
                      fill: true,
                      values: history.map((p) => p.cpu),
                    },
                    ...(hasSteal
                      ? [
                          {
                            label: "Steal",
                            color: "#f59e0b",
                            values: history.map((p) => p.cpu_steal ?? 0),
                          },
                        ]
                      : []),
                  ]}
                />

                <SvgTrendChart
                  title="内存占用"
                  subtitle={memTotal > 0 ? `总量 ${bytes(memTotal)}` : undefined}
                  timestamps={timestamps}
                  hours={currentRange.hours}
                  fixedMax={memTotal > 0 ? 100 : undefined}
                  formatValue={(v) => (memTotal > 0 ? `${v.toFixed(1)}%` : bytes(v))}
                  series={[
                    {
                      label: "内存",
                      color: "#8b5cf6",
                      fill: true,
                      values: history.map((p) => (memTotal > 0 ? Math.min(100, (p.mem_used / memTotal) * 100) : p.mem_used)),
                    },
                    ...(swapTotal > 0
                      ? [
                          {
                            label: "Swap",
                            color: "#64748b",
                            values: history.map((p) => Math.min(100, (p.swap_used / swapTotal) * 100)),
                          },
                        ]
                      : []),
                  ]}
                />

                <SvgTrendChart
                  title="网络吞吐速率"
                  timestamps={timestamps}
                  hours={currentRange.hours}
                  formatValue={(v) => rate(v)}
                  series={[
                    {
                      label: "下行",
                      color: "#06b6d4",
                      fill: true,
                      values: history.map((p) => p.net_rx),
                    },
                    {
                      label: "上行",
                      color: "#10b981",
                      fill: true,
                      values: history.map((p) => p.net_tx),
                    },
                  ]}
                />

                {pingChart && (
                  <SvgTrendChart
                    title="探测延迟曲线"
                    timestamps={pingChart.ts}
                    hours={currentRange.hours}
                    formatValue={(v) => `${Math.round(v)} ms`}
                    series={pingChart.series}
                  />
                )}

                {matrixTasks.length > 0 && (
                  <div className="rounded-xl border bg-muted/20 p-3.5">
                    <h4 className="mb-2.5 text-xs font-medium">
                      服务拨测与三网延迟（近 {currentRange.label}）
                    </h4>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {matrixTasks.map((t) => {
                        const cell = nodeMatrixRow!.cells[String(t.id)]
                        const lossHigh = cell.loss >= 10
                        const lossWarn = cell.loss > 0 && cell.loss < 10
                        const jitter = cell.jitter ?? t.last_jitter ?? null
                        return (
                          <div key={t.id} className="flex items-center justify-between gap-2 rounded-lg border bg-background/60 px-3 py-2 text-xs">
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex items-center gap-1.5">
                                <Badge variant="outline" className="px-1 py-0 text-[10px] font-normal uppercase">
                                  {t.kind}
                                </Badge>
                                <span className="truncate font-medium">{t.name}</span>
                              </div>
                              {(t.last_status !== null || t.cert_days !== null) && (
                                <div className="tnum flex items-center gap-2 text-[11px] text-muted-foreground">
                                  {t.last_status !== null && <span>HTTP {t.last_status}</span>}
                                  {t.cert_days !== null && (
                                    <span className={t.cert_days < 7 ? "text-over" : t.cert_days < 14 ? "text-near" : ""}>
                                      <Lock className="mr-0.5 inline size-2.5" />
                                      {t.cert_days < 0 ? `过期 ${Math.abs(t.cert_days)}天` : `${t.cert_days}天`}
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                            <div className="tnum shrink-0 text-right">
                              <div className="font-medium">
                                {cell.latest !== null && cell.latest >= 0 ? `${Math.round(cell.latest)} ms` : "超时"}
                                {jitter !== null && jitter >= 0 && (
                                  <span className="ml-1 text-[11px] font-normal text-muted-foreground">
                                    ±{Math.round(jitter)}ms
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                均 {cell.avg !== null ? `${Math.round(cell.avg)}ms` : "—"} ·{" "}
                                <span className={lossHigh ? "text-over font-medium" : lossWarn ? "text-near" : ""}>
                                  丢包 {cell.loss.toFixed(1)}%
                                </span>
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            </section>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

export function BatchGroupModal({
  ids,
  nodes,
  onClose,
  onDone,
}: {
  ids: number[]
  nodes: Node[]
  onClose: () => void
  onDone: () => void
}) {
  const [group, setGroup] = useState("")
  const [saving, setSaving] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const clean = group.trim()
    setSaving(true)
    try {
      await batchNodes({ ids, action: "set_group", group: clean })
      toast.success(clean ? `已将 ${ids.length} 台节点设为分组「${clean}」` : `已将 ${ids.length} 台节点移出分组`)
      onDone()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>批量修改分组</DialogTitle>
          <DialogDescription className="tnum">已选中 {ids.length} 台节点，留空保存表示移出分组。</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <Field label="目标分组" hint="公开页可见，最多 13 字">
            <GroupInput nodes={nodes} value={group} onChange={setGroup} />
          </Field>
          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {group.trim() ? `设为「${group.trim()}」` : "移出分组"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const BATCH_CYCLES = [
  { value: "monthly", label: "月付 (monthly)" },
  { value: "quarterly", label: "季付 (quarterly)" },
  { value: "semiannual", label: "半年付 (semiannual)" },
  { value: "yearly", label: "年付 (yearly)" },
  { value: "biennial", label: "两年付 (biennial)" },
  { value: "triennial", label: "三年付 (triennial)" },
  { value: "once", label: "一次性买断 (once)" },
]

export function BatchBillingModal({
  ids,
  onClose,
  onDone,
}: {
  ids: number[]
  onClose: () => void
  onDone: () => void
}) {
  const [cycle, setCycle] = useState("monthly")
  const [currency, setCurrency] = useState("CNY")
  const [saving, setSaving] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const code = currency.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(code)) return toast.error("请填写 3 个字母的 ISO 货币代码，如 CNY、USD、HKD")
    setSaving(true)
    try {
      await batchNodes({ ids, action: "set_billing", billing_cycle: cycle, currency: code })
      toast.success(`已批量更新 ${ids.length} 台节点的计费周期与币种`)
      onDone()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>批量修改计费周期与币种</DialogTitle>
          <DialogDescription className="tnum">统一设置已选中的 {ids.length} 台节点的计费周期与结算货币。</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="计费周期">
              <Select value={cycle} onValueChange={setCycle}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {BATCH_CYCLES.map((c) => (
                    <SelectItem key={c.value} value={c.value}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="结算币种" hint="如 CNY、USD、EUR、HKD、JPY">
              <Input
                maxLength={3}
                spellCheck={false}
                className="uppercase"
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
                placeholder="CNY"
              />
            </Field>
          </div>
          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              应用到 {ids.length} 台
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function BatchPingBindModal({
  ids,
  onClose,
  onDone,
}: {
  ids: number[]
  onClose: () => void
  onDone: () => void
}) {
  const [tasks, setTasks] = useState<PingTask[] | null>(null)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [mode, setMode] = useState<"bind_ping_tasks" | "unbind_ping_tasks">("bind_ping_tasks")
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    api<{ tasks?: PingTask[] } | PingTask[]>("/ping-tasks")
      .then((res) => {
        if (!active) return
        const list = Array.isArray(res) ? res : (res.tasks ?? [])
        setTasks(list)
      })
      .catch((err: Error) => {
        if (active) {
          toast.error(err.message)
          setTasks([])
        }
      })
    return () => {
      active = false
    }
  }, [])

  function toggleTask(id: number) {
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const task_ids = [...picked]
    if (!task_ids.length) return toast.error("请至少勾选一个探测任务")
    setSaving(true)
    try {
      const res = await batchNodes({ ids, action: mode, task_ids })
      toast.success(
        mode === "bind_ping_tasks"
          ? `已为 ${ids.length} 台节点批量绑定 ${task_ids.length} 项探测任务（新增 ${res.affected ?? 0} 条绑定）`
          : `已为 ${ids.length} 台节点批量解除 ${task_ids.length} 项探测任务（移除 ${res.affected ?? 0} 条绑定）`,
      )
      onDone()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>批量绑定 / 解绑探测任务</DialogTitle>
          <DialogDescription className="tnum">
            为已选中的 {ids.length} 台节点一键追加或解除三网 TCP / ICMP / HTTP 监控项，下发后实时生效。
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Segments
              label="绑定模式"
              value={mode}
              onPick={setMode}
              options={[
                { key: "bind_ping_tasks", label: "批量追加绑定" },
                { key: "unbind_ping_tasks", label: "批量解除绑定" },
              ]}
            />
            {tasks && tasks.length > 0 && (
              <div className="flex items-center gap-1.5 text-xs">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setPicked(new Set(tasks.map((t) => t.id)))}
                >
                  全选
                </Button>
                <Button type="button" size="xs" variant="ghost" onClick={() => setPicked(new Set())}>
                  清空
                </Button>
              </div>
            )}
          </div>

          <div className="max-h-64 space-y-1.5 overflow-y-auto rounded-lg border p-2">
            {tasks === null ? (
              <p className="py-6 text-center text-xs text-muted-foreground">正在加载探测任务列表…</p>
            ) : tasks.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">暂无可用探测任务，请先在「网络拨测」中添加</p>
            ) : (
              tasks.map((task) => {
                const checked = picked.has(task.id)
                return (
                  <label
                    key={task.id}
                    className={`flex cursor-pointer items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs transition-colors ${
                      checked ? "border-primary/40 bg-primary/8" : "border-transparent hover:bg-muted/50"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleTask(task.id)}
                        className="size-3.5 accent-primary"
                      />
                      <span className="truncate font-medium text-foreground">{task.name}</span>
                      <Badge variant="outline" className="px-1 py-0 text-[10px] font-normal uppercase">
                        {task.kind}
                      </Badge>
                    </span>
                    <span className="tnum shrink-0 font-mono text-[11px] text-muted-foreground">{task.target}</span>
                  </label>
                )
              })
            )}
          </div>

          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving || picked.size === 0}>
              {saving
                ? "处理中…"
                : mode === "bind_ping_tasks"
                  ? `绑定 ${picked.size} 项到 ${ids.length} 台`
                  : `解绑 ${picked.size} 项（${ids.length} 台）`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
