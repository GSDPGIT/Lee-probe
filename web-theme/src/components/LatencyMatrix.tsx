import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks"
import { api, type LatencyMatrixResponse, type MatrixCell, type Node } from "@/lib/api"
import { buildDemoLatencyMatrix, isDemoShowcaseHost } from "@/lib/demoPreviewNodes"
import { CountryFlag } from "@/components/Badges"
import { IconDownload, IconLock, IconRefresh } from "@/components/Glyphs"
import { cn } from "@/lib/cn"
import { isInMaintenance } from "@/lib/format"

const MATRIX_WINDOWS = [
  { hours: 1, label: "1 小时" },
  { hours: 6, label: "6 小时" },
  { hours: 24, label: "24 小时" },
  { hours: 168, label: "7 天" },
]

export type MatrixCarrierCategory = "all" | "ct" | "cu" | "cm" | "ai" | "other"

const CARRIER_FILTER_META: readonly { key: MatrixCarrierCategory; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "ct", label: "电信" },
  { key: "cu", label: "联通" },
  { key: "cm", label: "移动" },
  { key: "ai", label: "AI / 服务" },
  { key: "other", label: "其他" },
]

export function classifyMatrixTask(task: {
  name: string
  target?: string
  kind?: string
}): Exclude<MatrixCarrierCategory, "all"> {
  const text = `${task.name ?? ""} ${task.target ?? ""}`.toLowerCase()
  if (/电信|chinanet|chinatelecom|cn2|(?:^|[^a-z0-9])ct(?:[^a-z0-9]|$)/i.test(text)) return "ct"
  if (/联通|unicom|9929|4837|(?:^|[^a-z0-9])cu(?:[^a-z0-9]|$)/i.test(text)) return "cu"
  if (/移动|cmcc|cmin2|(?:^|[^a-z0-9])cmi?(?:[^a-z0-9]|$)/i.test(text)) return "cm"
  if (
    /openai|chatgpt|claude|anthropic|gemini|grok|perplexity|copilot|youtube|netflix|disney|tiktok|spotify|(?:^|[^a-z0-9])ai(?:[^a-z0-9]|$)/i.test(
      text,
    ) ||
    task.kind === "http"
  ) {
    return "ai"
  }
  return "other"
}

function cellTone(cell?: MatrixCell): string {
  if (!cell || cell.latest === null || cell.latest < 0 || cell.loss >= 100) {
    return "bg-danger/16 text-danger ring-danger/30"
  }
  const ms = cell.latest
  if (ms >= 220 || cell.loss >= 10) {
    return "bg-danger/14 text-danger ring-danger/28"
  }
  if (ms >= 120 || cell.loss >= 3) {
    return "bg-warn/15 text-warn ring-warn/30"
  }
  if (ms >= 50) {
    return "bg-[oklch(0.68_0.14_205/0.14)] text-[oklch(0.46_0.13_210)] dark:text-[oklch(0.78_0.13_205)] ring-[oklch(0.68_0.14_205/0.28)]"
  }
  return "bg-online/14 text-online ring-online/28"
}

function statusBadgeTone(code: number): string {
  if (code >= 200 && code < 300) return "bg-online/14 text-online ring-online/25"
  if (code >= 300 && code < 400) return "bg-brand/14 text-brand ring-brand/25"
  return "bg-danger/14 text-danger ring-danger/25"
}

function kindBadgeTone(kind: string): string {
  if (kind === "icmp") return "bg-[oklch(0.68_0.16_165/0.14)] text-online ring-1 ring-inset ring-online/25"
  if (kind === "http") return "bg-brand/12 text-brand ring-1 ring-inset ring-brand/25"
  return "bg-muted text-muted-foreground"
}

export type MatrixSortKey = "default" | "health" | "avg" | number
export type MatrixSortDir = "asc" | "desc"

export type RowAverageSummary = {
  avg: number
  loss: number
  validCount: number
  totalCount: number
}

export type NodeHealthSummary = {
  score: number
  avgMs: number | null
  avgJitter: number
  avgLoss: number
  validCount: number
  totalCount: number
}

export function healthTone(score: number): string {
  if (score >= 85) return "bg-online/14 text-online ring-online/28"
  if (score >= 65) {
    return "bg-[oklch(0.68_0.14_205/0.14)] text-[oklch(0.46_0.13_210)] dark:text-[oklch(0.78_0.13_205)] ring-[oklch(0.68_0.14_205/0.28)]"
  }
  if (score >= 45) return "bg-warn/15 text-warn ring-warn/30"
  return "bg-danger/16 text-danger ring-danger/30"
}

function healthSwatchBg(score: number): string {
  if (score >= 85) return "bg-online"
  if (score >= 65) return "bg-[oklch(0.68_0.14_205)]"
  if (score >= 45) return "bg-warn"
  return "bg-danger"
}

export function computeNodeHealth(
  cells: Record<string, MatrixCell> | undefined,
  taskIds: readonly number[],
): NodeHealthSummary | null {
  if (!cells || taskIds.length === 0) return null
  let sumMs = 0
  let sumJitter = 0
  let jitterCount = 0
  let sumLoss = 0
  let validCount = 0
  let totalCount = 0
  for (const tid of taskIds) {
    const c = cells[String(tid)]
    if (!c) continue
    totalCount++
    const loss = Number.isFinite(c.loss) ? Math.max(0, Math.min(100, c.loss)) : 100
    sumLoss += loss
    if (c.latest !== null && Number.isFinite(c.latest) && c.latest >= 0 && loss < 100) {
      const rtt = c.avg !== null && Number.isFinite(c.avg) && c.avg >= 0 ? c.avg : c.latest
      sumMs += rtt
      validCount++
      if (c.jitter != null && Number.isFinite(c.jitter) && c.jitter >= 0) {
        sumJitter += c.jitter
        jitterCount++
      }
    }
  }
  if (totalCount === 0) return null
  const avgLoss = sumLoss / totalCount
  const avgMs = validCount > 0 ? sumMs / validCount : null
  const avgJitter = jitterCount > 0 ? sumJitter / jitterCount : 0
  if (validCount === 0) {
    return { score: 0, avgMs: null, avgJitter: 0, avgLoss, validCount: 0, totalCount }
  }
  const timeoutPenalty = ((totalCount - validCount) / totalCount) * 55
  const lossPenalty = Math.min(45, avgLoss * 2.2)
  const latencyPenalty = avgMs !== null ? Math.min(30, Math.max(0, avgMs - 50) * 0.12) : 0
  const jitterPenalty = Math.min(20, Math.max(0, avgJitter - 8) * 0.45)
  const score = Math.round(
    Math.max(0, Math.min(100, 100 - timeoutPenalty - lossPenalty - latencyPenalty - jitterPenalty)),
  )
  return { score, avgMs, avgJitter, avgLoss, validCount, totalCount }
}

export function computeDegradationHighlights<T extends { id: number; name: string }>(
  nodes: readonly T[],
  cellMap: ReadonlyMap<number, Record<string, MatrixCell>>,
  taskIds: readonly number[],
) {
  const items: { node: T; health: NodeHealthSummary }[] = []
  for (const node of nodes) {
    const health = computeNodeHealth(cellMap.get(node.id), taskIds)
    if (health) items.push({ node, health })
  }
  const fleetAvgScore =
    items.length > 0 ? Math.round(items.reduce((acc, it) => acc + it.health.score, 0) / items.length) : null
  const topJitter = [...items]
    .filter((it) => it.health.avgJitter >= 5)
    .sort((a, b) => b.health.avgJitter - a.health.avgJitter)
    .slice(0, 3)
  const topLoss = [...items]
    .filter((it) => it.health.avgLoss >= 0.5 || it.health.validCount < it.health.totalCount)
    .sort((a, b) => b.health.avgLoss - a.health.avgLoss || a.health.score - b.health.score)
    .slice(0, 3)
  return { fleetAvgScore, items, topJitter, topLoss }
}

export function computeRowAverage(
  cells: Record<string, MatrixCell> | undefined,
  taskIds: readonly number[],
): RowAverageSummary | null {
  if (!cells || taskIds.length === 0) return null
  let sumMs = 0
  let validCount = 0
  let sumLoss = 0
  let totalCount = 0
  for (const tid of taskIds) {
    const c = cells[String(tid)]
    if (!c) continue
    totalCount++
    const loss = Number.isFinite(c.loss) ? Math.max(0, Math.min(100, c.loss)) : 100
    sumLoss += loss
    if (c.latest !== null && Number.isFinite(c.latest) && c.latest >= 0 && loss < 100) {
      sumMs += c.latest
      validCount++
    }
  }
  if (totalCount === 0) return null
  return {
    avg: validCount > 0 ? sumMs / validCount : -1,
    loss: sumLoss / totalCount,
    validCount,
    totalCount,
  }
}

export function sortMatrixNodes<T extends { id: number }>(
  nodes: readonly T[],
  cellMap: ReadonlyMap<number, Record<string, MatrixCell>>,
  taskIds: readonly number[],
  sortKey: MatrixSortKey,
  sortDir: MatrixSortDir,
): T[] {
  if (sortKey === "default") return [...nodes]
  if (sortKey === "health") {
    const scoreOf = (nodeId: number): number | null => computeNodeHealth(cellMap.get(nodeId), taskIds)?.score ?? null
    return [...nodes].sort((a, b) => {
      const sa = scoreOf(a.id)
      const sb = scoreOf(b.id)
      if (sa === null && sb === null) return 0
      if (sa === null) return 1
      if (sb === null) return -1
      return sortDir === "desc" ? sb - sa : sa - sb
    })
  }
  if (sortKey === "avg") {
    const scoreOf = (nodeId: number): { degraded: number; ms: number | null } => {
      const s = computeRowAverage(cellMap.get(nodeId), taskIds)
      if (!s || s.validCount === 0) return { degraded: 2, ms: null }
      return { degraded: s.validCount < s.totalCount ? 1 : 0, ms: s.avg }
    }
    return [...nodes].sort((a, b) => {
      const sa = scoreOf(a.id)
      const sb = scoreOf(b.id)
      // On asc (fastest/healthiest first), fully reachable nodes rank ahead of partially timed-out nodes.
      if (sa.degraded !== sb.degraded) {
        return sortDir === "asc" ? sa.degraded - sb.degraded : sb.degraded - sa.degraded
      }
      if (sa.ms === null && sb.ms === null) return 0
      if (sa.ms === null) return sortDir === "asc" ? 1 : -1
      if (sb.ms === null) return sortDir === "asc" ? -1 : 1
      return sortDir === "asc" ? sa.ms - sb.ms : sb.ms - sa.ms
    })
  }
  const valueOf = (nodeId: number): number | null => {
    const c = cellMap.get(nodeId)?.[String(sortKey)]
    if (!c || c.latest === null || c.latest < 0 || c.loss >= 100) return null
    return c.latest
  }
  return [...nodes].sort((a, b) => {
    const va = valueOf(a.id)
    const vb = valueOf(b.id)
    if (va === null && vb === null) return 0
    if (va === null) return sortDir === "asc" ? 1 : -1
    if (vb === null) return sortDir === "asc" ? -1 : 1
    return sortDir === "asc" ? va - vb : vb - va
  })
}

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.arcTo(x + w, y, x + w, y + h, rad)
  ctx.arcTo(x + w, y + h, x, y + h, rad)
  ctx.arcTo(x, y + h, x, y, rad)
  ctx.arcTo(x, y, x + w, y, rad)
  ctx.closePath()
}

function truncateCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text
  let end = text.length
  while (end > 1 && ctx.measureText(`${text.slice(0, end)}…`).width > maxWidth) end--
  return `${text.slice(0, end)}…`
}

function exportMatrixPng(opts: {
  nodes: readonly Node[]
  tasks: readonly LatencyMatrixResponse["tasks"][number][]
  cellMap: ReadonlyMap<number, Record<string, MatrixCell>>
  taskIds: readonly number[]
  hoursLabel: string
  carrierLabel: string
  fleetAvgScore: number | null
}) {
  if (typeof document === "undefined") return
  const root = document.documentElement
  const dark = root.dataset.studioTone ? root.dataset.studioTone === "dark" : root.classList.contains("dark")
  const pal = dark
    ? {
        bg: "#0b1120",
        surface: "#111a2e",
        headerBg: "#162238",
        rowAlt: "#0f182a",
        border: "#23324d",
        text: "#f1f5f9",
        muted: "#94a3b8",
        greenBg: "rgba(16,185,129,0.18)",
        greenFg: "#34d399",
        cyanBg: "rgba(14,165,233,0.18)",
        cyanFg: "#38bdf8",
        amberBg: "rgba(245,158,11,0.20)",
        amberFg: "#fbbf24",
        redBg: "rgba(244,63,94,0.20)",
        redFg: "#fb7185",
      }
    : {
        bg: "#f4f7fb",
        surface: "#ffffff",
        headerBg: "#f1f5f9",
        rowAlt: "#f8fafc",
        border: "#e2e8f0",
        text: "#0f172a",
        muted: "#64748b",
        greenBg: "rgba(16,185,129,0.13)",
        greenFg: "#047857",
        cyanBg: "rgba(14,165,233,0.13)",
        cyanFg: "#0369a1",
        amberBg: "rgba(245,158,11,0.15)",
        amberFg: "#b45309",
        redBg: "rgba(239,68,68,0.14)",
        redFg: "#be123c",
      }

  const pad = 24
  const headerH = 66
  const theadH = 42
  const rowH = 38
  const footerH = 34
  const nodeColW = 196
  const healthColW = 78
  const avgColW = 92
  const maxCols = 16
  const drawTasks = opts.tasks.slice(0, maxCols)
  const taskColW = drawTasks.length <= 6 ? 138 : 118
  const tableW = nodeColW + healthColW + avgColW + drawTasks.length * taskColW
  const width = Math.max(760, tableW + pad * 2)
  const height = pad + headerH + theadH + opts.nodes.length * rowH + footerH + pad

  const dpr = Math.max(
    0.5,
    Math.min(2, 16000 / width, 16000 / height, Math.sqrt(16_000_000 / (width * height))),
  )
  const canvas = document.createElement("canvas")
  canvas.width = Math.round(width * dpr)
  canvas.height = Math.round(height * dpr)
  const ctx = canvas.getContext("2d")
  if (!ctx) return
  ctx.scale(dpr, dpr)

  const fontSans = 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
  const fontMono = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

  // Background
  ctx.fillStyle = pal.bg
  ctx.fillRect(0, 0, width, height)

  // Card Container
  const cardX = pad
  const cardY = pad
  const cardW = width - pad * 2
  const cardH = height - pad * 2
  drawRoundRect(ctx, cardX, cardY, cardW, cardH, 14)
  ctx.fillStyle = pal.surface
  ctx.fill()
  ctx.strokeStyle = pal.border
  ctx.lineWidth = 1
  ctx.stroke()

  // Header
  ctx.fillStyle = pal.text
  ctx.font = `700 17px ${fontSans}`
  ctx.textBaseline = "middle"
  ctx.textAlign = "left"
  ctx.fillText("三网延迟与节点健康评分对比图", cardX + 20, cardY + 26)

  const subtitleParts = [
    `筛选: ${opts.carrierLabel}`,
    `窗口: ${opts.hoursLabel}`,
    `${opts.nodes.length} 节点 · ${opts.tasks.length} 线路`,
    opts.fleetAvgScore !== null ? `全网健康均分 ${opts.fleetAvgScore}` : "",
    opts.tasks.length > maxCols ? `(展示前 ${maxCols} 列)` : "",
  ].filter(Boolean)
  ctx.fillStyle = pal.muted
  ctx.font = `500 11.5px ${fontSans}`
  ctx.fillText(subtitleParts.join("  ·  "), cardX + 20, cardY + 48)

  const nowStr = new Date().toLocaleString("zh-CN", { hour12: false })
  ctx.textAlign = "right"
  ctx.font = `500 11px ${fontMono}`
  ctx.fillText(nowStr, cardX + cardW - 20, cardY + 26)

  // Table header band
  const tblTop = cardY + headerH
  ctx.fillStyle = pal.headerBg
  ctx.fillRect(cardX + 1, tblTop, cardW - 2, theadH)
  ctx.strokeStyle = pal.border
  ctx.beginPath()
  ctx.moveTo(cardX, tblTop)
  ctx.lineTo(cardX + cardW, tblTop)
  ctx.moveTo(cardX, tblTop + theadH)
  ctx.lineTo(cardX + cardW, tblTop + theadH)
  ctx.stroke()

  const colX = {
    node: cardX,
    health: cardX + nodeColW,
    avg: cardX + nodeColW + healthColW,
    tasks: cardX + nodeColW + healthColW + avgColW,
  }

  ctx.fillStyle = pal.text
  ctx.font = `600 12px ${fontSans}`
  ctx.textAlign = "left"
  ctx.fillText(`监控节点 (${opts.nodes.length})`, colX.node + 16, tblTop + theadH / 2)
  ctx.textAlign = "center"
  ctx.fillText("健康分", colX.health + healthColW / 2, tblTop + theadH / 2)
  ctx.fillText("综合均值", colX.avg + avgColW / 2, tblTop + theadH / 2)

  drawTasks.forEach((task, idx) => {
    const cx = colX.tasks + idx * taskColW + taskColW / 2
    ctx.fillStyle = pal.text
    ctx.font = `600 11.5px ${fontSans}`
    ctx.fillText(truncateCanvasText(ctx, String(task.name ?? ""), taskColW - 14), cx, tblTop + 15)
    ctx.fillStyle = pal.muted
    ctx.font = `500 10px ${fontMono}`
    ctx.fillText(String(task.kind ?? "tcp").toUpperCase(), cx, tblTop + 30)
  })

  const cellPalette = (cell?: MatrixCell) => {
    if (!cell || cell.latest === null || cell.latest < 0 || cell.loss >= 100) {
      return { bg: pal.redBg, fg: pal.redFg }
    }
    if (cell.latest >= 220 || cell.loss >= 10) return { bg: pal.redBg, fg: pal.redFg }
    if (cell.latest >= 120 || cell.loss >= 3) return { bg: pal.amberBg, fg: pal.amberFg }
    if (cell.latest >= 50) return { bg: pal.cyanBg, fg: pal.cyanFg }
    return { bg: pal.greenBg, fg: pal.greenFg }
  }

  const scorePalette = (score: number) => {
    if (score >= 85) return { bg: pal.greenBg, fg: pal.greenFg }
    if (score >= 65) return { bg: pal.cyanBg, fg: pal.cyanFg }
    if (score >= 45) return { bg: pal.amberBg, fg: pal.amberFg }
    return { bg: pal.redBg, fg: pal.redFg }
  }

  const drawPill = (x: number, y: number, w: number, h: number, bg: string, fg: string, label: string, bold = false) => {
    drawRoundRect(ctx, x, y, w, h, 6)
    ctx.fillStyle = bg
    ctx.fill()
    ctx.fillStyle = fg
    ctx.font = `${bold ? 700 : 600} 11px ${fontMono}`
    ctx.textAlign = "center"
    ctx.fillText(label, x + w / 2, y + h / 2 + 0.5)
  }

  // Rows
  opts.nodes.forEach((node, rIdx) => {
    const ry = tblTop + theadH + rIdx * rowH
    if (rIdx % 2 === 1) {
      ctx.fillStyle = pal.rowAlt
      ctx.fillRect(cardX + 1, ry, cardW - 2, rowH)
    }
    ctx.strokeStyle = pal.border
    ctx.beginPath()
    ctx.moveTo(cardX, ry + rowH)
    ctx.lineTo(cardX + cardW, ry + rowH)
    ctx.stroke()

    const cells = opts.cellMap.get(node.id) ?? {}
    const health = computeNodeHealth(cells, opts.taskIds)
    const rowAvg = computeRowAverage(cells, opts.taskIds)

    // Online dot + country + name
    ctx.beginPath()
    ctx.arc(colX.node + 18, ry + rowH / 2, 3.5, 0, Math.PI * 2)
    ctx.fillStyle = node.online ? pal.greenFg : pal.redFg
    ctx.fill()

    const cc = (node.country ?? "").trim().toUpperCase()
    const safeName = String(node.name ?? "")
    const nodeLabel = cc ? `[${cc}] ${safeName}` : safeName
    ctx.fillStyle = pal.text
    ctx.font = `600 12px ${fontSans}`
    ctx.textAlign = "left"
    ctx.fillText(truncateCanvasText(ctx, nodeLabel, nodeColW - 34), colX.node + 28, ry + rowH / 2 + 0.5)

    // Health score pill
    if (health) {
      const sp = scorePalette(health.score)
      drawPill(colX.health + 12, ry + 7, healthColW - 24, rowH - 14, sp.bg, sp.fg, `${health.score}`, true)
    } else {
      ctx.fillStyle = pal.muted
      ctx.textAlign = "center"
      ctx.fillText("—", colX.health + healthColW / 2, ry + rowH / 2)
    }

    // Row avg pill
    if (rowAvg) {
      const avgCell: MatrixCell = {
        latest: rowAvg.validCount > 0 ? rowAvg.avg : null,
        avg: rowAvg.validCount > 0 ? rowAvg.avg : null,
        loss: rowAvg.validCount > 0 ? rowAvg.loss : 100,
        jitter: null,
      }
      const ap = cellPalette(avgCell)
      const label = rowAvg.validCount > 0 ? `${Math.round(rowAvg.avg)}ms` : "超时"
      drawPill(colX.avg + 10, ry + 7, avgColW - 20, rowH - 14, ap.bg, ap.fg, label, true)
    } else {
      ctx.fillStyle = pal.muted
      ctx.textAlign = "center"
      ctx.fillText("—", colX.avg + avgColW / 2, ry + rowH / 2)
    }

    // Per-task pills
    drawTasks.forEach((task, cIdx) => {
      const c = cells[String(task.id)]
      const cx = colX.tasks + cIdx * taskColW
      if (!c) {
        ctx.fillStyle = pal.muted
        ctx.textAlign = "center"
        ctx.font = `500 11px ${fontMono}`
        ctx.fillText("—", cx + taskColW / 2, ry + rowH / 2)
        return
      }
      const valid = c.latest !== null && c.latest >= 0 && c.loss < 100
      const cp = cellPalette(c)
      let txt = valid ? `${Math.round(c.latest!)}ms` : "超时"
      if (valid && c.loss >= 0.1) txt += ` ${c.loss.toFixed(0)}%`
      else if (valid && c.jitter != null && c.jitter >= 1) txt += ` ±${Math.round(c.jitter)}`
      drawPill(cx + 6, ry + 7, taskColW - 12, rowH - 14, cp.bg, cp.fg, txt, false)
    })
  })

  // Footer
  const footerY = cardY + cardH - footerH / 2
  const host = typeof location !== "undefined" && location.host ? ` · ${location.host}` : ""
  ctx.fillStyle = pal.muted
  ctx.font = `500 11px ${fontSans}`
  ctx.textAlign = "left"
  ctx.fillText(`RustProbe · © ${Math.max(2026, new Date().getFullYear())} GSDP${host}`, cardX + 20, footerY)
  ctx.textAlign = "right"
  ctx.fillText("健康分 0-100 综合评估延迟 / 抖动 / 丢包率", cardX + cardW - 20, footerY)

  const fileName = `rustprobe-matrix-${opts.hoursLabel.replace(/\s+/g, "")}.png`
  const triggerDownload = (url: string, revoke: boolean) => {
    const a = document.createElement("a")
    a.href = url
    a.download = fileName
    a.click()
    if (revoke) setTimeout(() => URL.revokeObjectURL(url), 5000)
  }
  if (typeof canvas.toBlob === "function") {
    canvas.toBlob((blob) => {
      if (blob) {
        triggerDownload(URL.createObjectURL(blob), true)
      } else {
        try {
          triggerDownload(canvas.toDataURL("image/png"), false)
        } catch {}
      }
    }, "image/png")
  } else {
    try {
      triggerDownload(canvas.toDataURL("image/png"), false)
    } catch {}
  }
}

export function LatencyMatrix({
  nodes,
  onOpen,
  onWarmDetail,
}: {
  nodes: Node[]
  onOpen: (id: number) => void
  onWarmDetail: () => void
}) {
  const [hours, setHours] = useState(24)
  const [carrier, setCarrier] = useState<MatrixCarrierCategory>("all")
  const [data, setData] = useState<LatencyMatrixResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState("")
  const [sortKey, setSortKey] = useState<MatrixSortKey>("default")
  const [sortDir, setSortDir] = useState<MatrixSortDir>("asc")
  const [isOverflowing, setIsOverflowing] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)
  const reqSeqRef = useRef(0)
  const scrollWrapRef = useRef<HTMLDivElement | null>(null)

  const fetchMatrix = useCallback((h: number, silent = false) => {
    const seq = ++reqSeqRef.current
    if (!silent) setLoading(true)
    setErr("")
    api<LatencyMatrixResponse>(`/latency-matrix?hours=${h}`)
      .then((res) => {
        if (seq !== reqSeqRef.current) return
        if ((!res.tasks || res.tasks.length === 0) && isDemoShowcaseHost()) {
          setData(buildDemoLatencyMatrix(h))
        } else {
          setData(res)
        }
        setLoading(false)
      })
      .catch((e: Error) => {
        if (seq !== reqSeqRef.current) return
        if (isDemoShowcaseHost()) {
          setData(buildDemoLatencyMatrix(h))
          setLoading(false)
          return
        }
        setErr(e.message)
        setLoading(false)
      })
  }, [])

  useEffect(() => {
    fetchMatrix(hours, false)
    const timer = setInterval(() => fetchMatrix(hours, true), 30_000)
    return () => {
      reqSeqRef.current++
      clearInterval(timer)
    }
  }, [hours, fetchMatrix])

  const cellMap = useMemo(() => {
    const map = new Map<number, Record<string, MatrixCell>>()
    for (const row of data?.nodes ?? []) {
      map.set(row.node_id, row.cells)
    }
    return map
  }, [data])

  const allMonitoredNodes = useMemo(
    () => nodes.filter((node) => Object.keys(cellMap.get(node.id) ?? {}).length > 0),
    [nodes, cellMap],
  )

  const allVisibleTasks = useMemo(() => {
    if (!data?.tasks.length || allMonitoredNodes.length === 0) return []
    return data.tasks.filter((task) => {
      const key = String(task.id)
      return allMonitoredNodes.some((node) => Boolean(cellMap.get(node.id)?.[key]))
    })
  }, [data, allMonitoredNodes, cellMap])

  const carrierCounts = useMemo(() => {
    const counts: Record<MatrixCarrierCategory, number> = {
      all: allVisibleTasks.length,
      ct: 0,
      cu: 0,
      cm: 0,
      ai: 0,
      other: 0,
    }
    for (const task of allVisibleTasks) {
      counts[classifyMatrixTask(task)]++
    }
    return counts
  }, [allVisibleTasks])

  const effectiveCarrier: MatrixCarrierCategory =
    carrier === "all" || carrierCounts[carrier] > 0 ? carrier : "all"

  const visibleTasks = useMemo(
    () =>
      effectiveCarrier === "all"
        ? allVisibleTasks
        : allVisibleTasks.filter((t) => classifyMatrixTask(t) === effectiveCarrier),
    [allVisibleTasks, effectiveCarrier],
  )

  const visibleTaskIds = useMemo(() => visibleTasks.map((t) => t.id), [visibleTasks])

  const monitoredNodes = useMemo(() => {
    if (visibleTaskIds.length === 0) return []
    return allMonitoredNodes.filter((node) => {
      const cells = cellMap.get(node.id)
      if (!cells) return false
      return visibleTaskIds.some((tid) => Boolean(cells[String(tid)]))
    })
  }, [allMonitoredNodes, cellMap, visibleTaskIds])

  const effectiveSortKey: MatrixSortKey = useMemo(() => {
    if (typeof sortKey === "number" && !visibleTaskIds.includes(sortKey)) return "default"
    return sortKey
  }, [sortKey, visibleTaskIds])

  const sortedNodes = useMemo(
    () => sortMatrixNodes(monitoredNodes, cellMap, visibleTaskIds, effectiveSortKey, sortDir),
    [monitoredNodes, cellMap, visibleTaskIds, effectiveSortKey, sortDir],
  )

  const healthOverview = useMemo(
    () => computeDegradationHighlights(monitoredNodes, cellMap, visibleTaskIds),
    [monitoredNodes, cellMap, visibleTaskIds],
  )

  const toggleSort = useCallback(
    (key: "health" | "avg" | number) => {
      const firstDir: MatrixSortDir = key === "health" ? "desc" : "asc"
      const secondDir: MatrixSortDir = key === "health" ? "asc" : "desc"
      if (effectiveSortKey !== key) {
        setSortKey(key)
        setSortDir(firstDir)
      } else if (sortDir === firstDir) {
        setSortDir(secondDir)
      } else {
        setSortKey("default")
        setSortDir("asc")
      }
    },
    [effectiveSortKey, sortDir],
  )

  const showTable = !err && Boolean(data) && monitoredNodes.length > 0 && visibleTasks.length > 0

  const syncScrollHint = useCallback(() => {
    const el = scrollWrapRef.current
    if (!el) {
      setIsOverflowing(false)
      setCanScrollRight(false)
      return
    }
    setIsOverflowing(el.scrollWidth - el.clientWidth > 8)
    setCanScrollRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 8)
  }, [])

  useEffect(() => {
    if (!showTable) {
      setIsOverflowing(false)
      setCanScrollRight(false)
      return
    }
    syncScrollHint()
    const el = scrollWrapRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(syncScrollHint)
    ro.observe(el)
    return () => ro.disconnect()
  }, [showTable, syncScrollHint, visibleTasks.length, sortedNodes.length])

  return (
    <div className="space-y-3">
      {/* Matrix Toolbar & Legend */}
      <div className="surface flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-semibold text-foreground">三网延迟与服务可用性矩阵</span>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-xs bg-online" /> &lt;50ms 极速
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-xs bg-[oklch(0.68_0.14_205)]" /> 50–120ms 良好
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-xs bg-warn" /> 120–220ms 偏高
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-xs bg-danger" /> &ge;220ms / 丢包
            </span>
            <span className="text-muted-foreground/75">· ±ms 为往返抖动 · 点击列头排序</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {showTable && (
            <button
              type="button"
              onClick={() => {
                const winLabel = MATRIX_WINDOWS.find((w) => w.hours === hours)?.label ?? `${hours}小时`
                const carrierLabel =
                  CARRIER_FILTER_META.find((c) => c.key === effectiveCarrier)?.label ?? "全部"
                exportMatrixPng({
                  nodes: sortedNodes,
                  tasks: visibleTasks,
                  cellMap,
                  taskIds: visibleTaskIds,
                  hoursLabel: winLabel,
                  carrierLabel,
                  fleetAvgScore: healthOverview.fleetAvgScore,
                })
              }}
              title="导出当前矩阵为高清对比图 (PNG)"
              className="inline-flex h-7 items-center gap-1.5 rounded-lg border bg-card px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-brand/50 hover:text-brand"
            >
              <IconDownload className="size-3.5" />
              <span>导出对比图</span>
            </button>
          )}
          <div role="group" aria-label="统计时间窗口" className="inline-flex rounded-lg bg-muted p-0.5">
            {MATRIX_WINDOWS.map((w) => (
              <button
                key={w.hours}
                type="button"
                aria-pressed={hours === w.hours}
                onClick={() => setHours(w.hours)}
                className={cn(
                  "rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                  hours === w.hours ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {w.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => fetchMatrix(hours)}
            title="刷新矩阵"
            className="inline-flex size-7 items-center justify-center rounded-lg border bg-card text-muted-foreground transition-colors hover:text-foreground"
          >
            <IconRefresh className={cn("size-3.5", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {/* Carrier Filter Pills + Fleet Health & Degradation Top 3 Strip */}
      {showTable && (
        <div className="surface flex flex-col gap-2.5 px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* Carrier Quick Filter Pills */}
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="线路运营商筛选">
              {CARRIER_FILTER_META.filter((c) => c.key === "all" || carrierCounts[c.key] > 0).map((c) => {
                const active = effectiveCarrier === c.key
                return (
                  <button
                    key={c.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setCarrier(c.key)}
                    className={cn(
                      "inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition-colors",
                      active
                        ? "bg-primary text-primary-foreground shadow-2xs"
                        : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    <span>{c.label}</span>
                    <span className={cn("tnum text-[10.5px]", active ? "opacity-85" : "opacity-65")}>
                      {carrierCounts[c.key]}
                    </span>
                  </button>
                )
              })}
            </div>

            {/* Fleet Avg Health + 24h Node Health Heatmap Strip */}
            {healthOverview.fleetAvgScore !== null && (
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={cn(
                    "tnum inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset",
                    healthTone(healthOverview.fleetAvgScore),
                  )}
                >
                  <span>全网健康均分</span>
                  <span>{healthOverview.fleetAvgScore}</span>
                </span>
                <div className="flex flex-wrap items-center gap-1" title="节点健康热力条（点击直达详情）">
                  {healthOverview.items.map(({ node, health }) => (
                    <button
                      key={node.id}
                      type="button"
                      onPointerEnter={onWarmDetail}
                      onClick={() => onOpen(node.id)}
                      title={`${node.name} · 健康分 ${health.score}/100${health.avgMs !== null ? ` · 均延迟 ${Math.round(health.avgMs)}ms` : " · 全超时"} · 抖动 ±${Math.round(health.avgJitter)}ms · 丢包 ${health.avgLoss.toFixed(1)}%`}
                      className={cn(
                        "h-4 w-2.5 rounded-[3px] transition-transform hover:scale-125",
                        healthSwatchBg(health.score),
                      )}
                      aria-label={`${node.name} 健康分 ${health.score}`}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Degradation Top 3 Warnings (Jitter / Loss) */}
          {(healthOverview.topJitter.length > 0 || healthOverview.topLoss.length > 0) && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border/60 pt-2 text-[11px]">
              {healthOverview.topJitter.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-muted-foreground">抖动最大 Top {healthOverview.topJitter.length}:</span>
                  {healthOverview.topJitter.map(({ node, health }) => (
                    <button
                      key={`jit-${node.id}`}
                      type="button"
                      onPointerEnter={onWarmDetail}
                      onClick={() => onOpen(node.id)}
                      className="tnum inline-flex items-center gap-1 rounded-md bg-warn/12 px-1.5 py-0.5 font-medium text-warn ring-1 ring-inset ring-warn/25 transition-colors hover:bg-warn/20"
                    >
                      <span className="max-w-28 truncate">{node.name}</span>
                      <span>±{Math.round(health.avgJitter)}ms</span>
                    </button>
                  ))}
                </div>
              )}
              {healthOverview.topLoss.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-muted-foreground">丢包偏高 Top {healthOverview.topLoss.length}:</span>
                  {healthOverview.topLoss.map(({ node, health }) => (
                    <button
                      key={`loss-${node.id}`}
                      type="button"
                      onPointerEnter={onWarmDetail}
                      onClick={() => onOpen(node.id)}
                      className="tnum inline-flex items-center gap-1 rounded-md bg-danger/12 px-1.5 py-0.5 font-medium text-danger ring-1 ring-inset ring-danger/25 transition-colors hover:bg-danger/20"
                    >
                      <span className="max-w-28 truncate">{node.name}</span>
                      <span>{health.avgLoss.toFixed(1)}%</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Matrix Table */}
      {err ? (
        <div className="surface py-12 text-center text-sm text-danger">
          获取延迟矩阵失败：{err}
          <button type="button" onClick={() => fetchMatrix(hours)} className="ml-2 underline">
            重试
          </button>
        </div>
      ) : !data && loading ? (
        <div className="surface h-64 animate-pulse bg-muted/40" />
      ) : !data || data.tasks.length === 0 ? (
        <div className="surface py-14 text-center text-sm text-muted-foreground">
          暂未配置探测任务，可在管理后台「探测任务」中添加三网 TCP / ICMP 或 HTTPS 服务监控。
        </div>
      ) : monitoredNodes.length === 0 || visibleTasks.length === 0 ? (
        <div className="surface py-14 text-center text-sm text-muted-foreground">
          当前筛选节点暂未绑定探测任务，可在管理后台「探测任务」中为节点勾选监控项。
        </div>
      ) : (
        <div className="surface relative overflow-hidden">
          {isOverflowing && (
            <div className="flex items-center justify-between border-b border-border/60 bg-muted/25 px-3 py-1.5 text-[11px] text-muted-foreground sm:hidden">
              <span>共 {visibleTasks.length} 条线路 · 点击列头可排序</span>
              <span className="font-medium text-brand">{canScrollRight ? "左右滑动 →" : "已滑到底"}</span>
            </div>
          )}
          <div
            ref={scrollWrapRef}
            onScroll={syncScrollHint}
            className="overflow-x-auto"
          >
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-border/80 bg-muted/35">
                  <th className="sticky left-0 z-10 bg-card/95 px-3.5 py-3 text-left font-semibold text-foreground backdrop-blur-xs">
                    监控节点 ({sortedNodes.length})
                  </th>
                  <th
                    aria-sort={effectiveSortKey === "health" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    className="min-w-20 bg-muted/45 px-2 py-2.5 text-center align-top"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort("health")}
                      title="点击按节点综合健康评分 (0–100) 排序"
                      className={cn(
                        "group mx-auto flex w-full flex-col items-center gap-0.5 rounded-md px-1 py-0.5 transition-colors hover:bg-accent/70",
                        effectiveSortKey === "health" && "bg-brand/10 ring-1 ring-inset ring-brand/25",
                      )}
                    >
                      <span className="flex items-center gap-1 font-semibold text-foreground">
                        <span>健康分</span>
                        <span
                          aria-hidden="true"
                          className={cn(
                            "text-[10px] leading-none transition-opacity",
                            effectiveSortKey === "health"
                              ? "font-bold text-brand opacity-100"
                              : "text-muted-foreground/45 opacity-0 group-hover:opacity-100",
                          )}
                        >
                          {effectiveSortKey === "health" ? (sortDir === "asc" ? "↑" : "↓") : "↕"}
                        </span>
                      </span>
                      <span className="text-[10px] font-normal text-muted-foreground">0–100</span>
                    </button>
                  </th>
                  <th
                    aria-sort={effectiveSortKey === "avg" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    className="min-w-26 border-r border-border/60 bg-muted/45 px-2.5 py-2.5 text-center align-top"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort("avg")}
                      title="点击按各节点综合均延迟排序"
                      className={cn(
                        "group mx-auto flex w-full flex-col items-center gap-0.5 rounded-md px-1 py-0.5 transition-colors hover:bg-accent/70",
                        effectiveSortKey === "avg" && "bg-brand/10 ring-1 ring-inset ring-brand/25",
                      )}
                    >
                      <span className="flex items-center gap-1 font-semibold text-foreground">
                        <span>综合均值</span>
                        <span
                          aria-hidden="true"
                          className={cn(
                            "text-[10px] leading-none transition-opacity",
                            effectiveSortKey === "avg"
                              ? "font-bold text-brand opacity-100"
                              : "text-muted-foreground/45 opacity-0 group-hover:opacity-100",
                          )}
                        >
                          {effectiveSortKey === "avg" ? (sortDir === "asc" ? "↑" : "↓") : "↕"}
                        </span>
                      </span>
                      <span className="text-[10px] font-normal text-muted-foreground">跨线路平均</span>
                    </button>
                  </th>
                  {visibleTasks.map((task) => {
                    const isSorted = effectiveSortKey === task.id
                    return (
                      <th
                        key={task.id}
                        aria-sort={isSorted ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                        className="min-w-34 px-2 py-2 text-center align-top sm:min-w-36 sm:px-2.5 sm:py-2.5"
                      >
                        <button
                          type="button"
                          onClick={() => toggleSort(task.id)}
                          title={`点击按「${task.name}」延迟排序`}
                          className={cn(
                            "group mx-auto flex w-full flex-col items-center gap-1 rounded-md px-1 py-0.5 transition-colors hover:bg-accent/70",
                            isSorted && "bg-brand/10 ring-1 ring-inset ring-brand/25",
                          )}
                        >
                          <div className="flex items-center gap-1 font-semibold text-foreground">
                            <span>{task.name}</span>
                            <span
                              className={cn(
                                "rounded px-1.5 py-px text-[9px] font-semibold uppercase",
                                kindBadgeTone(task.kind),
                              )}
                            >
                              {task.kind}
                            </span>
                            <span
                              aria-hidden="true"
                              className={cn(
                                "text-[10px] leading-none transition-opacity",
                                isSorted ? "font-bold text-brand opacity-100" : "text-muted-foreground/45 opacity-0 group-hover:opacity-100",
                              )}
                            >
                              {isSorted ? (sortDir === "asc" ? "↑" : "↓") : "↕"}
                            </span>
                          </div>
                          {/* HTTP Status Code, SSL Cert Expiry & Task Jitter Badges */}
                          {(task.last_status !== null || task.cert_days !== null || task.last_jitter != null) && (
                            <div className="tnum flex flex-wrap items-center justify-center gap-1 text-[10px]">
                              {task.last_status !== null && (
                                <span
                                  className={cn(
                                    "rounded px-1.5 py-px font-medium ring-1 ring-inset",
                                    statusBadgeTone(task.last_status),
                                  )}
                                >
                                  {task.last_status} {task.last_status >= 200 && task.last_status < 300 ? "OK" : ""}
                                </span>
                              )}
                              {task.cert_days !== null && (
                                <span
                                  title={`HTTPS TLS 证书剩余有效期 ${task.cert_days} 天`}
                                  className={cn(
                                    "inline-flex items-center gap-0.5 rounded px-1.5 py-px font-medium ring-1 ring-inset",
                                    task.cert_days < 0
                                      ? "bg-danger/15 text-danger ring-danger/30"
                                      : task.cert_days < 14
                                        ? "bg-warn/18 text-warn ring-warn/35"
                                        : "bg-muted/80 text-muted-foreground ring-border",
                                  )}
                                >
                                  <IconLock className="size-2.5" />
                                  {task.cert_days < 0 ? `过期${-task.cert_days}天` : `${task.cert_days}天`}
                                </span>
                              )}
                              {task.last_jitter != null && task.last_status === null && (
                                <span className="text-muted-foreground">均值抖动 ±{Math.round(task.last_jitter)}ms</span>
                              )}
                            </div>
                          )}
                        </button>
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {sortedNodes.map((node) => {
                  const cells = cellMap.get(node.id) ?? {}
                  const inMaint = isInMaintenance(node)
                  const rowHealth = computeNodeHealth(cells, visibleTaskIds)
                  const rowAvg = computeRowAverage(cells, visibleTaskIds)
                  const avgToneCell: MatrixCell | undefined = rowAvg
                    ? {
                        latest: rowAvg.validCount > 0 ? rowAvg.avg : null,
                        avg: rowAvg.validCount > 0 ? rowAvg.avg : null,
                        loss: rowAvg.validCount > 0 ? rowAvg.loss : 100,
                        jitter: null,
                      }
                    : undefined
                  return (
                    <tr key={node.id} className="transition-colors hover:bg-accent/40">
                      <td
                        onPointerEnter={onWarmDetail}
                        onClick={() => onOpen(node.id)}
                        className="sticky left-0 z-1 cursor-pointer bg-card/95 px-3.5 py-2.5 font-medium text-foreground backdrop-blur-xs hover:text-brand"
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className={cn(
                              "size-2 shrink-0 rounded-full",
                              inMaint ? "bg-maint" : node.online ? "bg-online" : "bg-danger",
                            )}
                          />
                          <CountryFlag code={node.country} />
                          <span className="max-w-32 truncate sm:max-w-44" title={node.name}>
                            {node.name}
                          </span>
                        </div>
                      </td>

                      <td className="bg-muted/15 p-1.5 text-center">
                        {rowHealth ? (
                          <div
                            onClick={() => onOpen(node.id)}
                            title={`${node.name} 健康评分: ${rowHealth.score}/100${rowHealth.avgMs !== null ? ` · 均值 ${Math.round(rowHealth.avgMs)}ms` : " · 全超时"} · 抖动 ±${Math.round(rowHealth.avgJitter)}ms · 丢包 ${rowHealth.avgLoss.toFixed(1)}%`}
                            className={cn(
                              "tnum mx-auto flex cursor-pointer items-center justify-center rounded-md px-2 py-1.5 font-bold ring-1 ring-inset transition-transform hover:scale-[1.03]",
                              healthTone(rowHealth.score),
                            )}
                          >
                            {rowHealth.score}
                          </div>
                        ) : (
                          <span className="text-muted-foreground/45">—</span>
                        )}
                      </td>

                      <td className="border-r border-border/60 bg-muted/15 p-1.5 text-center">
                        {rowAvg ? (
                          <div
                            onClick={() => onOpen(node.id)}
                            title={
                              rowAvg.validCount > 0
                                ? `${node.name} 综合均延迟: ${Math.round(rowAvg.avg)} ms (${rowAvg.validCount}/${rowAvg.totalCount} 条有效线路 · 平均丢包 ${rowAvg.loss.toFixed(1)}%)`
                                : `${node.name} 所有已绑定线路均超时`
                            }
                            className={cn(
                              "tnum mx-auto flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1.5 font-semibold ring-1 ring-inset transition-transform hover:scale-[1.02]",
                              cellTone(avgToneCell),
                            )}
                          >
                            <span>{rowAvg.validCount > 0 ? `${Math.round(rowAvg.avg)} ms` : "超时"}</span>
                          </div>
                        ) : (
                          <span className="text-muted-foreground/45">—</span>
                        )}
                      </td>

                      {visibleTasks.map((task) => {
                        const c = cells[String(task.id)]
                        const hasValid = c && c.latest !== null && c.latest >= 0 && c.loss < 100
                        return (
                          <td key={task.id} className="p-1.5 text-center">
                            {c ? (
                              <div
                                onClick={() => onOpen(node.id)}
                                title={
                                  hasValid
                                    ? `${node.name} → ${task.name} (${task.kind.toUpperCase()})\n最新: ${c.latest} ms · 均值: ${c.avg ?? "—"} ms${c.jitter != null ? ` · 抖动: ±${c.jitter} ms` : ""} · 丢包: ${c.loss.toFixed(1)}%`
                                    : `${node.name} → ${task.name}\n探测超时或节点离线 (丢包 ${c.loss.toFixed(0)}%)`
                                }
                                className={cn(
                                  "tnum mx-auto flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1.5 font-medium ring-1 ring-inset transition-transform hover:scale-[1.02]",
                                  cellTone(c),
                                )}
                              >
                                <span>{hasValid ? `${Math.round(c.latest!)} ms` : "超时"}</span>
                                {hasValid && c.jitter != null && c.jitter >= 0 && (
                                  <span className="text-[10px] opacity-75">±{Math.round(c.jitter)}</span>
                                )}
                                {c.loss >= 0.05 && hasValid && (
                                  <span className="text-[10px] font-semibold opacity-90">· {c.loss.toFixed(1)}%</span>
                                )}
                              </div>
                            ) : (
                              <span className="text-muted-foreground/45">—</span>
                            )}
                          </td>
                        )
                      })}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {canScrollRight && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-gradient-to-l from-card/90 to-transparent sm:hidden"
            />
          )}
        </div>
      )}
    </div>
  )
}
