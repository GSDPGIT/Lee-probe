import { useEffect, useMemo, useRef, useState } from "preact/hooks"
import { api, type LatencyMatrixResponse, type Node } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
import { carrierName, ipNativeStatus, unlockShortLabel } from "@/components/Badges"
import { IconCheck, IconCopy, IconDownload, IconShare, IconX } from "@/components/Icons"
import { cn } from "@/lib/cn"
import {
  baseOf,
  bytes,
  cpuName,
  cycle,
  expiresIn,
  FOREVER,
  isInMaintenance,
  money,
  monthlyCost,
  monthUsage,
  osName,
  pair,
  compactRate,
  remainingValue,
  shortMoney,
  splitRemarks,
  useLiveRates,
} from "@/lib/format"

const CURRENCY_CHOICES: TargetCurrency[] = ["CNY", "USD", "HKD", "EUR", "GBP", "JPY"]

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text
  let s = text
  while (s.length > 1 && ctx.measureText(`${s}…`).width > maxW) {
    s = s.slice(0, -1)
  }
  return `${s}…`
}

type ProbeSnap = { name: string; ms: number | null; jitter?: number | null; loss: number }

export function ShareModal({
  node,
  siteName,
  defaultCurrency,
  onClose,
}: {
  /** `null` opens the Fleet Summary SVG Badge modal; a `Node` opens the Node Poster + SVG Badge modal. */
  node: Node | null
  siteName: string
  defaultCurrency: TargetCurrency
  onClose: () => void
}) {
  const ratesMeta = useLiveRates()
  const [posterNode, setPosterNode] = useState<Node | null>(node)
  const [tab, setTab] = useState<"poster" | "badge">(node ? "poster" : "badge")
  const [currency, setCurrency] = useState<TargetCurrency>(defaultCurrency)
  const [badgeTheme, setBadgeTheme] = useState<"dark" | "light">("dark")
  const [includeWatermark, setIncludeWatermark] = useState(true)
  const [copiedKey, setCopiedKey] = useState<string>("")
  const [probes, setProbes] = useState<ProbeSnap[]>([])
  const [svgPreviewUrl, setSvgPreviewUrl] = useState<string>("")
  const canvasRef = useRef<HTMLCanvasElement>(null)

  // Freeze one snapshot per opened node so 2s live WebSocket ticks do not continuously redraw the 2x canvas.
  useEffect(() => {
    setPosterNode(node)
  }, [node?.id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    addEventListener("keydown", onKey)
    return () => removeEventListener("keydown", onKey)
  }, [onClose])

  // Fetch live carrier latency snapshot for this node's poster
  useEffect(() => {
    if (!node) return
    let active = true
    api<LatencyMatrixResponse>("/latency-matrix?hours=24")
      .then((res) => {
        if (!active) return
        const row = res.nodes.find((r) => r.node_id === node.id)
        if (!row) return
        const list: ProbeSnap[] = res.tasks.slice(0, 4).map((t) => {
          const c = row.cells[String(t.id)]
          return {
            name: t.name,
            ms: c && c.latest !== null && c.latest >= 0 && c.loss < 100 ? Math.round(c.latest) : null,
            jitter: c?.jitter ?? null,
            loss: c?.loss ?? 0,
          }
        })
        setProbes(list)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [node?.id])

  // Badge endpoint URL
  const badgePath = node
    ? `/api/badge/node/${node.id}.svg?theme=${badgeTheme}`
    : `/api/badge/summary.svg?theme=${badgeTheme}`
  const fullBadgeUrl = `${location.origin}${badgePath}`

  // Fetch SVG via `window.fetch` so both live Hub and standalone `preview/hub.js` render crisp previews
  useEffect(() => {
    if (tab !== "badge") return
    let active = true
    let objectUrl = ""
    fetch(badgePath)
      .then((r) => (r.ok ? r.text() : Promise.reject()))
      .then((svgText) => {
        if (!active) return
        objectUrl = URL.createObjectURL(new Blob([svgText], { type: "image/svg+xml" }))
        setSvgPreviewUrl(objectUrl)
      })
      .catch(() => {
        if (active) setSvgPreviewUrl("")
      })
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [tab, badgePath])

  // Render 2x Retina Obsidian-Gold Trading & Health Poster onto <canvas>
  useEffect(() => {
    const node = posterNode
    if (!node || tab !== "poster") return
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    let cancelled = false

    const draw = (flagImg: HTMLImageElement | null) => {
      if (cancelled) return
      const m = node.online ? node.metrics : null
      const routes = m?.routes ?? []
      const unlocks = (m?.unlocks ?? []).filter((u) => u.status === "ok" || u.status === "org")
      const hasNetRibbon = routes.length > 0 || unlocks.length > 0

      const scale = 2
      const W = 660
      const H = hasNetRibbon ? 444 : 400
      const targetW = W * scale
      const targetH = H * scale
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW
        canvas.height = targetH
      } else {
        ctx.clearRect(0, 0, targetW, targetH)
      }
      ctx.save()
      ctx.scale(scale, scale)

      const fontSans = `"Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`

      // 1. Deep Obsidian Background
      const bgGrad = ctx.createLinearGradient(0, 0, W, H)
      bgGrad.addColorStop(0, "#0b0e17")
      bgGrad.addColorStop(0.55, "#111624")
      bgGrad.addColorStop(1, "#0d121d")
      roundRectPath(ctx, 0, 0, W, H, 18)
      ctx.fillStyle = bgGrad
      ctx.fill()

      // Subtle radial aurora glows
      const glow1 = ctx.createRadialGradient(110, 50, 10, 110, 50, 260)
      glow1.addColorStop(0, "rgba(59, 130, 246, 0.18)")
      glow1.addColorStop(1, "rgba(59, 130, 246, 0)")
      ctx.fillStyle = glow1
      ctx.fillRect(0, 0, W, H)

      const glow2 = ctx.createRadialGradient(W - 120, 160, 10, W - 120, 160, 250)
      glow2.addColorStop(0, "rgba(16, 185, 129, 0.16)")
      glow2.addColorStop(1, "rgba(16, 185, 129, 0)")
      ctx.fillStyle = glow2
      ctx.fillRect(0, 0, W, H)

      // Subtle 24px engineering grid
      ctx.strokeStyle = "rgba(255, 255, 255, 0.026)"
      ctx.lineWidth = 1
      for (let gx = 24; gx < W; gx += 24) {
        ctx.beginPath()
        ctx.moveTo(gx, 0)
        ctx.lineTo(gx, H)
        ctx.stroke()
      }
      for (let gy = 24; gy < H; gy += 24) {
        ctx.beginPath()
        ctx.moveTo(0, gy)
        ctx.lineTo(W, gy)
        ctx.stroke()
      }

      // Metallic Champagne-Emerald Outer Border
      const borderGrad = ctx.createLinearGradient(0, 0, W, H)
      borderGrad.addColorStop(0, "rgba(255, 255, 255, 0.22)")
      borderGrad.addColorStop(0.5, "rgba(59, 130, 246, 0.32)")
      borderGrad.addColorStop(1, "rgba(16, 185, 129, 0.35)")
      roundRectPath(ctx, 0.75, 0.75, W - 1.5, H - 1.5, 17.5)
      ctx.strokeStyle = borderGrad
      ctx.lineWidth = 1.5
      ctx.stroke()

      // 2. Header Identity Row
      const padX = 26
      let curX = padX
      if (flagImg) {
        ctx.save()
        roundRectPath(ctx, curX, 24, 27, 18, 3.5)
        ctx.clip()
        ctx.drawImage(flagImg, curX, 24, 27, 18)
        ctx.restore()
        roundRectPath(ctx, curX, 24, 27, 18, 3.5)
        ctx.strokeStyle = "rgba(255,255,255,0.2)"
        ctx.lineWidth = 1
        ctx.stroke()
        curX += 35
      } else if (node.country) {
        roundRectPath(ctx, curX, 24, 28, 18, 4)
        ctx.fillStyle = "rgba(255,255,255,0.1)"
        ctx.fill()
        ctx.fillStyle = "#cbd5e1"
        ctx.font = `600 10px ${fontSans}`
        ctx.fillText(node.country.toUpperCase(), curX + 6, 36.5)
        curX += 36
      }

      ctx.fillStyle = "#f8fafc"
      ctx.font = `700 19px ${fontSans}`
      const titleStr = truncateText(ctx, node.name, 370)
      ctx.fillText(titleStr, curX, 39.5)

      // Status Pill (Top Right)
      const inMaint = isInMaintenance(node)
      const statusText = inMaint ? "维护中" : node.online ? "在线运行" : "当前离线"
      const statusColor = inMaint ? "#38bdf8" : node.online ? "#10b981" : "#f43f5e"
      const statusBg = inMaint
        ? "rgba(56, 189, 248, 0.14)"
        : node.online
          ? "rgba(16, 185, 129, 0.14)"
          : "rgba(244, 63, 94, 0.15)"
      ctx.font = `600 11px ${fontSans}`
      const stW = ctx.measureText(statusText).width + 26
      roundRectPath(ctx, W - padX - stW, 22, stW, 22, 11)
      ctx.fillStyle = statusBg
      ctx.fill()
      ctx.strokeStyle = statusColor
      ctx.lineWidth = 0.8
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(W - padX - stW + 11, 33, 3.2, 0, Math.PI * 2)
      ctx.fillStyle = statusColor
      ctx.fill()
      ctx.fillStyle = statusColor
      ctx.fillText(statusText, W - padX - stW + 19, 37)

      // Public Remark Capsules
      const tags = splitRemarks(node.public_remark || node.remark).slice(0, 4)
      let tagX = padX
      if (tags.length > 0) {
        ctx.font = `600 10.5px ${fontSans}`
        for (const t of tags) {
          const tw = ctx.measureText(t).width + 16
          if (tagX + tw > W - padX) break
          roundRectPath(ctx, tagX, 52, tw, 19, 5)
          ctx.fillStyle = "rgba(59, 130, 246, 0.14)"
          ctx.fill()
          ctx.strokeStyle = "rgba(96, 165, 250, 0.3)"
          ctx.lineWidth = 0.8
          ctx.stroke()
          ctx.fillStyle = "#93c5fd"
          ctx.fillText(t, tagX + 8, 65)
          tagX += tw + 6
        }
      } else if (node.group) {
        ctx.font = `500 11px ${fontSans}`
        ctx.fillStyle = "#94a3b8"
        ctx.fillText(`分组: ${node.group}`, padX, 65)
      }

      // 3. Left Panel: Hardware & Resource Telemetry Spec Box
      const boxY = 82
      const boxH = 192
      const leftW = 368
      roundRectPath(ctx, padX, boxY, leftW, boxH, 12)
      ctx.fillStyle = "rgba(255, 255, 255, 0.035)"
      ctx.fill()
      ctx.strokeStyle = "rgba(255, 255, 255, 0.08)"
      ctx.lineWidth = 1
      ctx.stroke()

      const base = baseOf(node)
      const mUsed = monthUsage(node)

      const specRows: [string, string][] = [
        [
          "系统架构",
          [osName(node.os) || "Linux", node.virt && node.virt !== "none" ? node.virt.toUpperCase() : "", node.arch]
            .filter(Boolean)
            .join(" · "),
        ],
        [
          "处理器",
          node.cpu_name ? `${cpuName(node.cpu_name)} × ${node.cpu_cores}核` : `${node.cpu_cores} 核处理器`,
        ],
        [
          "内存 / 交换",
          `${m ? pair(m.mem_used, m.mem_total) : bytes(node.mem_total)}${node.swap_total > 0 ? ` (Swap ${bytes(node.swap_total)})` : ""}`,
        ],
        [
          "存储池",
          `${m ? pair(m.disk_used, m.disk_total) : bytes(node.disk_total)}${
            m?.smart?.[0] ? ` · SMART ${m.smart[0].health.toUpperCase()}` : m?.gpus?.[0] ? ` · ${m.gpus[0].name}` : ""
          }`,
        ],
        [
          "实时负载",
          m
            ? `CPU ${m.cpu.toFixed(1)}% · Load ${m.load[0].toFixed(2)}${m.temp ? ` · ${Math.round(m.temp)}°C` : ""}`
            : "等待实时遥测",
        ],
        [
          "月度流量",
          node.traffic_limit > 0
            ? `${pair(mUsed, node.traffic_limit, base)}${node.traffic_reset_day > 0 ? ` (${node.traffic_reset_day}日重置)` : ""}`
            : `${bytes(mUsed, undefined, base)} / ${FOREVER}`,
        ],
      ]

      specRows.forEach(([label, val], idx) => {
        const ry = boxY + 25 + idx * 28.5
        ctx.font = `500 11.5px ${fontSans}`
        ctx.fillStyle = "#94a3b8"
        ctx.fillText(label, padX + 14, ry)

        ctx.font = `600 11.5px ${fontSans}`
        ctx.fillStyle = "#f1f5f9"
        ctx.fillText(truncateText(ctx, val, leftW - 96), padX + 82, ry)
      })

      // 4. Right Panel: Asset & Remaining Value Spotlight Card
      const rightX = padX + leftW + 14
      const rightW = W - rightX - padX
      const valGrad = ctx.createLinearGradient(rightX, boxY, rightX + rightW, boxY + boxH)
      valGrad.addColorStop(0, "rgba(16, 185, 129, 0.11)")
      valGrad.addColorStop(0.6, "rgba(59, 130, 246, 0.07)")
      valGrad.addColorStop(1, "rgba(245, 158, 11, 0.09)")
      roundRectPath(ctx, rightX, boxY, rightW, boxH, 12)
      ctx.fillStyle = valGrad
      ctx.fill()
      ctx.strokeStyle = "rgba(16, 185, 129, 0.28)"
      ctx.lineWidth = 1
      ctx.stroke()

      ctx.font = `600 10.5px ${fontSans}`
      ctx.fillStyle = "#6ee7b7"
      ctx.fillText(`ASSET VALUATION · 剩余价值 (${currency})`, rightX + 16, boxY + 25)

      const rem = remainingValue(node, currency)
      const mCost = monthlyCost(node, currency)
      const days = expiresIn(node)

      ctx.font = `800 30px ${fontSans}`
      ctx.fillStyle = "#ecfdf5"
      const bigVal =
        rem !== null
          ? shortMoney(rem, currency)
          : node.billing_cycle === "once" && node.price > 0
            ? "买断传家宝"
            : node.price > 0
              ? money(node.price, node.currency)
              : "免费 / 自持"
      ctx.fillText(truncateText(ctx, bigVal, rightW - 32), rightX + 16, boxY + 66)

      // Billing metadata lines
      const billRows: [string, string][] = [
        ["续费方案", node.price > 0 ? `${money(node.price, node.currency)} / ${cycle(node.billing_cycle)}` : "免费节点"],
        ["折算月均", mCost > 0 ? `${shortMoney(mCost, currency)} / 月` : "—"],
        [
          "到期时间",
          node.expires_at
            ? `${node.expires_at} (${days !== null ? (days < 0 ? `过期${-days}天` : `剩 ${days} 天`) : ""})`
            : "永久有效 (∞)",
        ],
        ["实时速率", m ? `↓ ${compactRate(m.net_rx)} · ↑ ${compactRate(m.net_tx)}` : "—"],
      ]

      billRows.forEach(([k, v], idx) => {
        const ry = boxY + 98 + idx * 23
        ctx.font = `500 11px ${fontSans}`
        ctx.fillStyle = "#94a3b8"
        ctx.fillText(k, rightX + 16, ry)
        ctx.font = `600 11px ${fontSans}`
        ctx.fillStyle = "#e2e8f0"
        ctx.fillText(truncateText(ctx, v, rightW - 82), rightX + 70, ry)
      })

      // 5. Optional v4.0 Carrier Return-Route & Streaming/AI Unlock Ribbon
      if (hasNetRibbon) {
        const ribY = 285
        const ribH = 38
        roundRectPath(ctx, padX, ribY, W - padX * 2, ribH, 10)
        ctx.fillStyle = "rgba(255, 255, 255, 0.032)"
        ctx.fill()
        ctx.strokeStyle = "rgba(255, 255, 255, 0.08)"
        ctx.lineWidth = 1
        ctx.stroke()

        let rx = padX + 12
        ctx.font = `600 10.5px ${fontSans}`
        ctx.fillStyle = "#94a3b8"
        ctx.fillText("线路与解锁", rx, ribY + 23)
        rx += ctx.measureText("线路与解锁").width + 10

        for (const r of routes.slice(0, 3)) {
          const rLabel = `${carrierName(r.carrier)} ${r.line}${r.rtt_ms != null ? ` ${r.rtt_ms}ms` : ""}`
          ctx.font = `600 10.5px ${fontSans}`
          const pw = ctx.measureText(rLabel).width + 14
          if (rx + pw > W - padX - 10) break
          const upper = r.line.toUpperCase()
          const isGia = upper.includes("GIA") || upper.includes("CN2")
          const is9929 = upper.includes("9929") || upper.includes("CUII")
          roundRectPath(ctx, rx, ribY + 8.5, pw, 21, 5.5)
          ctx.fillStyle = isGia
            ? "rgba(245, 158, 11, 0.17)"
            : is9929
              ? "rgba(56, 189, 248, 0.16)"
              : "rgba(129, 140, 248, 0.16)"
          ctx.fill()
          ctx.fillStyle = isGia ? "#fcd34d" : is9929 ? "#7dd3fc" : "#c7d2fe"
          ctx.fillText(rLabel, rx + 7, ribY + 22.5)
          rx += pw + 6
        }

        for (const u of unlocks.slice(0, 5)) {
          const isOrg = u.status === "org"
          const uLabel = `✓ ${unlockShortLabel(u)}${isOrg ? " 自制" : ""}`
          ctx.font = `600 10.5px ${fontSans}`
          const pw = ctx.measureText(uLabel).width + 14
          if (rx + pw > W - padX - 10) break
          roundRectPath(ctx, rx, ribY + 8.5, pw, 21, 5.5)
          ctx.fillStyle = isOrg ? "rgba(245, 158, 11, 0.15)" : "rgba(16, 185, 129, 0.15)"
          ctx.fill()
          ctx.fillStyle = isOrg ? "#fcd34d" : "#6ee7b7"
          ctx.fillText(uLabel, rx + 7, ribY + 22.5)
          rx += pw + 6
        }
      }

      // 6. Bottom Banner: 30-Day SLA Strip & Carrier Latency Pills
      const slaY = hasNetRibbon ? 332 : 286
      const slaH = 68
      roundRectPath(ctx, padX, slaY, W - padX * 2, slaH, 12)
      ctx.fillStyle = "rgba(255, 255, 255, 0.03)"
      ctx.fill()
      ctx.strokeStyle = "rgba(255, 255, 255, 0.075)"
      ctx.lineWidth = 1
      ctx.stroke()

      ctx.font = `600 11px ${fontSans}`
      ctx.fillStyle = "#cbd5e1"
      ctx.fillText("近 30 天 SLA 可用性", padX + 14, slaY + 21)

      const slaText = node.sla_30d != null ? `${node.sla_30d.toFixed(2)}%` : "统计中"
      ctx.font = `700 13px ${fontSans}`
      ctx.fillStyle = "#34d399"
      ctx.fillText(slaText, padX + 132, slaY + 21.5)

      // 30 SLA Bars
      const bars =
        node.uptime_bars && node.uptime_bars.length === 30
          ? node.uptime_bars
          : Array.from({ length: 30 }, (_, i) => (i === 29 ? (node.online ? 100 : 0) : 255))
      bars.forEach((v, idx) => {
        const bx = padX + 14 + idx * 6.2
        const by = slaY + 32
        roundRectPath(ctx, bx, by, 4.2, 22, 1.5)
        ctx.fillStyle =
          v === 255
            ? "rgba(148,163,184,0.22)"
            : v >= 99
              ? "#10b981"
              : v >= 95
                ? "rgba(16,185,129,0.72)"
                : v >= 80
                  ? "#f59e0b"
                  : "#ef4444"
        ctx.fill()
      })

      // Carrier Latency Snapshot Pills (Right half of SLA banner)
      const probeStartX = padX + 216
      ctx.font = `600 10.5px ${fontSans}`
      ctx.fillStyle = "#94a3b8"
      ctx.fillText("多网实时拨测延迟", probeStartX, slaY + 21)

      if (probes.length > 0) {
        let px = probeStartX
        for (const p of probes) {
          const text =
            p.ms !== null
              ? `${p.name} ${p.ms}ms${p.jitter != null ? ` ±${Math.round(p.jitter)}` : ""}`
              : `${p.name} 超时`
          ctx.font = `600 10.5px ${fontSans}`
          const pw = ctx.measureText(text).width + 16
          if (px + pw > W - padX - 8) break
          roundRectPath(ctx, px, slaY + 31, pw, 23, 6)
          const good = p.ms !== null && p.ms < 80
          const mid = p.ms !== null && p.ms < 180
          ctx.fillStyle =
            p.ms === null
              ? "rgba(239,68,68,0.16)"
              : good
                ? "rgba(16,185,129,0.15)"
                : mid
                  ? "rgba(56,189,248,0.15)"
                  : "rgba(245,158,11,0.16)"
          ctx.fill()
          ctx.fillStyle = p.ms === null ? "#fca5a5" : good ? "#6ee7b7" : mid ? "#7dd3fc" : "#fcd34d"
          ctx.fillText(text, px + 8, slaY + 46)
          px += pw + 6
        }
      } else {
        ctx.font = `500 11px ${fontSans}`
        ctx.fillStyle = "#64748b"
        ctx.fillText(
          `累计流量: ↓ ${bytes(node.total_rx, undefined, base)} · ↑ ${bytes(node.total_tx, undefined, base)}`,
          probeStartX,
          slaY + 47,
        )
      }

      // 6. Footer Anti-tamper Timestamp & Watermark
      ctx.font = `500 10.5px ${fontSans}`
      ctx.fillStyle = "#64748b"
      ctx.fillText(`${siteName || "Aurora Monitor"} · 实时节点体检报告`, padX, H - 16)

      if (includeWatermark) {
        const stamp = "Powered by RustProbe · rustprobe.com"
        const sw = ctx.measureText(stamp).width
        ctx.fillText(stamp, W - padX - sw, H - 16)
      }

      ctx.restore()
    }

    if (node.country && /^[A-Za-z]{2}$/.test(node.country.trim())) {
      const img = new Image()
      img.crossOrigin = "anonymous"
      img.onload = () => draw(img)
      img.onerror = () => draw(null)
      img.src = `/assets/flags/${node.country.trim().toUpperCase()}.svg`
    } else {
      draw(null)
    }

    return () => {
      cancelled = true
    }
  }, [posterNode, tab, currency, probes, siteName, includeWatermark, ratesMeta.updatedAt])

  const copyText = async (key: string, val: string) => {
    try {
      await navigator.clipboard.writeText(val)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey((k) => (k === key ? "" : k)), 2000)
    } catch {}
  }

  const downloadPoster = () => {
    const canvas = canvasRef.current
    if (!canvas || !node) return
    const link = document.createElement("a")
    link.download = `${node.name.replace(/[^\w\u4e00-\u9fa5-]+/g, "_")}-card.png`
    link.href = canvas.toDataURL("image/png")
    link.click()
  }

  const copyPosterImage = () => {
    const canvas = canvasRef.current
    if (!canvas || typeof ClipboardItem === "undefined") return
    canvas.toBlob(async (blob) => {
      if (!blob) return
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])
        setCopiedKey("poster-img")
        setTimeout(() => setCopiedKey((k) => (k === "poster-img" ? "" : k)), 2200)
      } catch {}
    }, "image/png")
  }

  const copyNodeMarkdown = () => {
    const node = posterNode
    if (!node) return
    const m = node.online ? node.metrics : null
    const safe = (value: string | number) => String(value).replace(/[\r\n]+/g, " ").trim()
    const ipStatus = ipNativeStatus(node)
    const days = expiresIn(node)
    const remaining = remainingValue(node, currency)
    const unlocks = (m?.unlocks ?? []).map((u) => {
      const state = u.status === "ok" ? "解锁" : u.status === "org" ? "仅自制内容" : "未解锁"
      return `- ${safe(unlockShortLabel(u))}: ${state}`
    })
    const latency = probes.map((p) =>
      p.ms !== null
        ? `- ${safe(p.name)}: ${p.ms} ms · 丢包 ${p.loss}%${p.jitter != null ? ` · 抖动 ${Math.round(p.jitter)} ms` : ""}`
        : `- ${safe(p.name)}: 超时 · 丢包 ${p.loss}%`,
    )
    const markdown = [
      `# ${safe(node.name)}`,
      "",
      `- 地区：${safe(node.country || "未知")}`,
      `- 状态：${node.online ? "在线" : "离线"}`,
      "",
      "## 节点配置",
      `- CPU：${safe(cpuName(node.cpu_name) || "未知")} × ${node.cpu_cores} 核`,
      `- 内存：${m ? pair(m.mem_used, m.mem_total) : bytes(node.mem_total)}`,
      `- 磁盘：${m ? pair(m.disk_used, m.disk_total) : bytes(node.disk_total)}`,
      `- 系统：${safe([osName(node.os), node.virt && node.virt !== "none" ? node.virt.toUpperCase() : "", node.arch].filter(Boolean).join(" · ") || "未知")}`,
      "",
      "## 三网延迟",
      ...(latency.length ? latency : ["- 暂无近期探测数据"]),
      "",
      "## 流媒体 / AI 解锁",
      ...(unlocks.length ? unlocks : ["- 暂无解锁数据"]),
      `- IP 属性：${safe(ipStatus?.label ?? "未知")}`,
      "",
      "## 到期与剩余价值",
      `- 续费：${node.price > 0 ? `${money(node.price, node.currency)} / ${cycle(node.billing_cycle)}` : "免费 / 自持"}`,
      `- 到期：${safe(node.expires_at ? `${node.expires_at}${days !== null ? `（${days < 0 ? `已过期 ${-days} 天` : `剩余 ${days} 天`}）` : ""}` : "永久有效")}`,
      `- 剩余价值：${remaining !== null ? shortMoney(remaining, currency) : node.billing_cycle === "once" && node.price > 0 ? "买断" : "—"}`,
      ...(includeWatermark ? ["", "---", "Powered by RustProbe · rustprobe.com"] : []),
    ].join("\n")
    void copyText("node-markdown", markdown)
  }

  const snippets = useMemo(() => {
    const title = node ? `${node.name} 状态` : `${siteName || "Server"} 状态总览`
    return [
      { key: "md", label: "Markdown (GitHub / 博客)", code: `![${title}](${fullBadgeUrl})` },
      { key: "bb", label: "BBCode (NodeSeek / HostLoc 论坛签名档)", code: `[img]${fullBadgeUrl}[/img]` },
      { key: "html", label: "HTML 嵌入代码", code: `<img src="${fullBadgeUrl}" alt="${title}" />` },
    ]
  }, [node, siteName, fullBadgeUrl])

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="surface w-full max-w-[710px] space-y-4 overflow-hidden p-5 shadow-2xl"
      >
        {/* Modal Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-3">
          <div className="flex items-center gap-2">
            <IconShare className="size-4 text-brand" />
            <h3 className="text-sm font-semibold text-foreground">
              {node ? `${node.name} · 体检海报与状态徽章` : "全站动态 SVG 状态徽章"}
            </h3>
          </div>

          <div className="flex items-center gap-2">
            {node && (
              <div className="inline-flex rounded-lg bg-muted p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setTab("poster")}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-medium transition-colors",
                    tab === "poster" ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  出鸡体检海报
                </button>
                <button
                  type="button"
                  onClick={() => setTab("badge")}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-medium transition-colors",
                    tab === "badge" ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  动态 SVG 徽章
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭弹窗"
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <IconX className="size-4" />
            </button>
          </div>
        </div>

        {/* Tab 1: 2x Retina Trading & Health Poster */}
        {node && tab === "poster" ? (
          <div className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">2x Retina 超清渲染 · 适用于论坛剩余价值交易与主机体检分享</span>
              <div className="inline-flex items-center gap-1.5">
                <span className="text-muted-foreground">折算币种:</span>
                <div className="inline-flex rounded-lg border bg-muted/50 p-0.5 text-[11px]">
                  {CURRENCY_CHOICES.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setCurrency(c)}
                      className={cn(
                        "rounded px-1.5 py-0.5 font-medium transition-colors",
                        currency === c ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {c}
                    </button>
                  ))}
                </div>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-muted-foreground">
                <input
                  type="checkbox"
                  checked={includeWatermark}
                  onChange={(e) => setIncludeWatermark((e.target as HTMLInputElement).checked)}
                  className="size-3.5 accent-brand"
                />
                <span>保留 RustProbe 水印</span>
              </label>
            </div>

            <div className="overflow-hidden rounded-2xl border border-border/80 bg-[#0b0e17] shadow-inner">
              <canvas ref={canvasRef} className="block h-auto w-full" />
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                onClick={copyNodeMarkdown}
                className="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3.5 py-2 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-accent"
              >
                {copiedKey === "node-markdown" ? (
                  <>
                    <IconCheck className="size-3.5 text-online" />
                    <span className="text-online">Markdown 已复制</span>
                  </>
                ) : (
                  <>
                    <IconCopy className="size-3.5 text-muted-foreground" />
                    <span>一键复制 NodeSeek 格式 (Markdown)</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={copyPosterImage}
                className="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3.5 py-2 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-accent"
              >
                {copiedKey === "poster-img" ? (
                  <>
                    <IconCheck className="size-3.5 text-online" />
                    <span className="text-online">已复制图片到剪贴板</span>
                  </>
                ) : (
                  <>
                    <IconCopy className="size-3.5 text-muted-foreground" />
                    <span>一键复制海报图片</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={downloadPoster}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-xs font-medium text-primary-foreground shadow-xs transition-opacity hover:opacity-90"
              >
                <IconDownload className="size-3.5" />
                下载高清 PNG 海报
              </button>
            </div>
          </div>
        ) : (
          /* Tab 2: Live Dynamic SVG Status Badge */
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">
                实时服务端 SVG 矢量状态卡（15 秒缓存刷新），可嵌入论坛签名档或 GitHub README
              </span>
              <div className="inline-flex rounded-lg border bg-muted/50 p-0.5 text-[11px]">
                {(
                  [
                    ["dark", "曜石暗色"],
                    ["light", "清透亮色"],
                  ] as const
                ).map(([t, label]) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setBadgeTheme(t)}
                    className={cn(
                      "rounded px-2 py-0.5 font-medium transition-colors",
                      badgeTheme === t ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Live SVG Badge Preview Box */}
            <div
              className={cn(
                "grid min-h-24 place-items-center rounded-xl border p-5 transition-colors",
                badgeTheme === "dark" ? "bg-[#0d1117]" : "bg-[#f8fafc]",
              )}
            >
              {svgPreviewUrl ? (
                <img src={svgPreviewUrl} alt="Live SVG Status Badge" className="max-h-16 w-auto" />
              ) : (
                <img src={badgePath} alt="Live SVG Status Badge" className="max-h-16 w-auto" />
              )}
            </div>

            {/* Copyable Snippets */}
            <div className="space-y-2.5">
              {snippets.map((s) => (
                <div key={s.key} className="space-y-1">
                  <div className="text-[11px] font-medium text-muted-foreground">{s.label}</div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      readOnly
                      value={s.code}
                      onFocus={(e) => (e.target as HTMLInputElement).select()}
                      className="h-8 flex-1 rounded-lg border bg-muted/40 px-2.5 font-mono text-[11px] text-foreground focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => copyText(s.key, s.code)}
                      className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border bg-card px-3 text-xs font-medium text-foreground hover:bg-accent"
                    >
                      {copiedKey === s.key ? (
                        <>
                          <IconCheck className="size-3.5 text-online" />
                          <span className="text-online">已复制</span>
                        </>
                      ) : (
                        <>
                          <IconCopy className="size-3.5 text-muted-foreground" />
                          <span>复制</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
