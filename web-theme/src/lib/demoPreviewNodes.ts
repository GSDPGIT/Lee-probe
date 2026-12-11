import type {
  FocusProbesMap,
  LatencyMatrixResponse,
  MatrixCell,
  PublicPushMonitor,
  PushMonitorSample,
} from "./api"
import { getLang } from "./i18n"
import type { Node } from "./wsMerge"

const NOW = () => Math.floor(Date.now() / 1000)

function isEnglishDemo(): boolean {
  try {
    const cur = getLang()
    if (cur) return cur.toLowerCase().startsWith("en")
    const q = new URLSearchParams(location.search).get("lang")
    if (q) return q.toLowerCase().startsWith("en")
    const saved = localStorage.getItem("lp_lang")
    if (saved) return saved.toLowerCase().startsWith("en")
  } catch {}
  return false
}

const EN_GROUPS: Record<string, string> = {
  "北美优化": "North America",
  "亚太精品": "Asia-Pacific",
  "欧洲骨干": "Europe Core",
}

const ZH_GROUPS: Record<string, string> = {
  "North America": "北美优化",
  "Asia-Pacific": "亚太精品",
  "Europe Core": "欧洲骨干",
}

function makeBars(base = 100, dipIdx = -1): number[] {
  return Array.from({ length: 30 }, (_, i) => (i === dipIdx ? 98.4 : base))
}

type DemoSpec = {
  id: number
  name: string
  country: string
  group: string
  cpu: number
  cores: number
  memG: number
  memPct: number
  diskG: number
  diskPct: number
  rxM: number
  txM: number
  monthG: number
  limitG: number
  price: number
  cur: string
  cycle: string
  days: number
  os: string
  cpuName: string
  sla: number
  dip: number
  homeMs: number
  relayMs: number
  openaiMs: number
  cfMs: number
  routes: { carrier: string; line: string; detail: string; rtt_ms: number }[]
}

const DEMO_SPECS: DemoSpec[] = [
  {
    id: 1, name: "US-LAX · CN2 GIA Pro", country: "US", group: "北美优化",
    cpu: 18.4, cores: 4, memG: 6, memPct: 0.34, diskG: 80, diskPct: 0.28,
    rxM: 42.6, txM: 38.2, monthG: 612, limitG: 2000, price: 49.9, cur: "USD", cycle: "yearly", days: 248,
    os: "Debian 12.8", cpuName: "AMD EPYC 9654", sla: 99.98, dip: -1,
    homeMs: 134, relayMs: 116, openaiMs: 24, cfMs: 8,
    routes: [
      { carrier: "CT", line: "CN2 GIA", detail: "AS4809 直连", rtt_ms: 132 },
      { carrier: "CU", line: "AS9929", detail: "联通精品", rtt_ms: 141 },
      { carrier: "CM", line: "CMIN2", detail: "移动高端", rtt_ms: 148 },
    ],
  },
  {
    id: 2, name: "JP-TYO · IIJ Edge", country: "JP", group: "亚太精品",
    cpu: 24.1, cores: 2, memG: 4, memPct: 0.46, diskG: 60, diskPct: 0.35,
    rxM: 28.4, txM: 25.9, monthG: 428, limitG: 1500, price: 88, cur: "CNY", cycle: "monthly", days: 21,
    os: "Ubuntu 24.04", cpuName: "Intel Xeon Gold 6338", sla: 99.96, dip: 12,
    homeMs: 58, relayMs: 39, openaiMs: 96, cfMs: 6,
    routes: [
      { carrier: "CT", line: "163 直连", detail: "上海出口", rtt_ms: 68 },
      { carrier: "CU", line: "IIJ 直连", detail: "东京节点", rtt_ms: 54 },
      { carrier: "CM", line: "CMI 直连", detail: "广州出口", rtt_ms: 61 },
    ],
  },
  {
    id: 3, name: "HK-HKG · CMI Direct", country: "HK", group: "亚太精品",
    cpu: 31.8, cores: 2, memG: 2, memPct: 0.58, diskG: 40, diskPct: 0.41,
    rxM: 64.2, txM: 59.1, monthG: 790, limitG: 1000, price: 6.9, cur: "USD", cycle: "monthly", days: 18,
    os: "Alpine 3.21", cpuName: "AMD EPYC 7763", sla: 99.99, dip: -1,
    homeMs: 32, relayMs: 11, openaiMs: 148, cfMs: 5,
    routes: [
      { carrier: "CT", line: "CN2 GT", detail: "香港直连", rtt_ms: 34 },
      { carrier: "CU", line: "AS4837", detail: "香港直连", rtt_ms: 36 },
      { carrier: "CM", line: "CMI 直连", detail: "深港直连", rtt_ms: 28 },
    ],
  },
  {
    id: 4, name: "SG-SIN · BGP Native", country: "SG", group: "亚太精品",
    cpu: 14.2, cores: 2, memG: 4, memPct: 0.29, diskG: 50, diskPct: 0.22,
    rxM: 19.8, txM: 17.5, monthG: 310, limitG: 2000, price: 36, cur: "USD", cycle: "yearly", days: 312,
    os: "Debian 12.8", cpuName: "AMD EPYC 7443P", sla: 99.95, dip: 7,
    homeMs: 76, relayMs: 34, openaiMs: 112, cfMs: 7,
    routes: [
      { carrier: "CT", line: "CN2 GIA", detail: "新加坡直连", rtt_ms: 78 },
      { carrier: "CU", line: "AS9929", detail: "新加坡直连", rtt_ms: 82 },
      { carrier: "CM", line: "CMI 直连", detail: "新加坡直连", rtt_ms: 74 },
    ],
  },
  {
    id: 5, name: "DE-FRA · 9929 Core", country: "DE", group: "欧洲骨干",
    cpu: 11.6, cores: 4, memG: 8, memPct: 0.31, diskG: 120, diskPct: 0.39,
    rxM: 22.1, txM: 18.4, monthG: 540, limitG: 4000, price: 5.5, cur: "EUR", cycle: "monthly", days: 26,
    os: "Ubuntu 24.04", cpuName: "AMD EPYC 7543", sla: 99.97, dip: -1,
    homeMs: 162, relayMs: 149, openaiMs: 78, cfMs: 9,
    routes: [
      { carrier: "CT", line: "CN2 GIA", detail: "法兰克福", rtt_ms: 164 },
      { carrier: "CU", line: "AS9929", detail: "法兰克福", rtt_ms: 158 },
      { carrier: "CM", line: "CMIN2", detail: "法兰克福", rtt_ms: 172 },
    ],
  },
  {
    id: 6, name: "US-SJC · 4837 Storage", country: "US", group: "北美优化",
    cpu: 9.3, cores: 2, memG: 2, memPct: 0.42, diskG: 200, diskPct: 0.54,
    rxM: 15.2, txM: 12.8, monthG: 268, limitG: 3000, price: 24.9, cur: "USD", cycle: "yearly", days: 194,
    os: "Debian 12.8", cpuName: "Intel Xeon E5-2699", sla: 99.92, dip: 19,
    homeMs: 146, relayMs: 124, openaiMs: 19, cfMs: 6,
    routes: [
      { carrier: "CT", line: "AS4837", detail: "圣何塞", rtt_ms: 151 },
      { carrier: "CU", line: "AS4837", detail: "圣何塞", rtt_ms: 138 },
      { carrier: "CM", line: "CMI", detail: "圣何塞", rtt_ms: 156 },
    ],
  },
  {
    id: 7, name: "UK-LON · Tier-1 Edge", country: "GB", group: "欧洲骨干",
    cpu: 16.9, cores: 2, memG: 4, memPct: 0.38, diskG: 60, diskPct: 0.27,
    rxM: 12.4, txM: 10.9, monthG: 195, limitG: 2000, price: 4.9, cur: "GBP", cycle: "monthly", days: 14,
    os: "Rocky 9.5", cpuName: "AMD EPYC 7713", sla: 99.99, dip: -1,
    homeMs: 178, relayMs: 16, openaiMs: 72, cfMs: 8,
    routes: [
      { carrier: "CT", line: "163 BGP", detail: "伦敦节点", rtt_ms: 186 },
      { carrier: "CU", line: "AS9929", detail: "伦敦直连", rtt_ms: 169 },
      { carrier: "CM", line: "CMI", detail: "伦敦直连", rtt_ms: 181 },
    ],
  },
  {
    id: 8, name: "KR-SEL · KT Direct", country: "KR", group: "亚太精品",
    cpu: 22.5, cores: 2, memG: 4, memPct: 0.49, diskG: 50, diskPct: 0.33,
    rxM: 31.5, txM: 29.0, monthG: 472, limitG: 1500, price: 7.5, cur: "USD", cycle: "monthly", days: 23,
    os: "Ubuntu 24.04", cpuName: "AMD EPYC 7313", sla: 99.94, dip: 4,
    homeMs: 49, relayMs: 29, openaiMs: 104, cfMs: 11,
    routes: [
      { carrier: "CT", line: "CN2 GIA", detail: "首尔直连", rtt_ms: 48 },
      { carrier: "CU", line: "AS4837", detail: "首尔直连", rtt_ms: 45 },
      { carrier: "CM", line: "CMI", detail: "首尔直连", rtt_ms: 52 },
    ],
  },
  {
    id: 9, name: "NL-AMS · NVMe Hub", country: "NL", group: "欧洲骨干",
    cpu: 13.7, cores: 4, memG: 8, memPct: 0.36, diskG: 160, diskPct: 0.44,
    rxM: 27.3, txM: 24.1, monthG: 685, limitG: 5000, price: 39.9, cur: "EUR", cycle: "yearly", days: 281,
    os: "Debian 12.8", cpuName: "AMD EPYC 9354P", sla: 99.98, dip: -1,
    homeMs: 169, relayMs: 9, openaiMs: 74, cfMs: 7,
    routes: [
      { carrier: "CT", line: "CN2 GIA", detail: "阿姆斯特丹", rtt_ms: 171 },
      { carrier: "CU", line: "AS9929", detail: "阿姆斯特丹", rtt_ms: 163 },
      { carrier: "CM", line: "CMIN2", detail: "阿姆斯特丹", rtt_ms: 176 },
    ],
  },
  {
    id: 10, name: "TW-TPE · HiNet Native", country: "TW", group: "亚太精品",
    cpu: 19.6, cores: 2, memG: 4, memPct: 0.41, diskG: 50, diskPct: 0.31,
    rxM: 35.8, txM: 33.4, monthG: 518, limitG: 2000, price: 9.9, cur: "USD", cycle: "monthly", days: 19,
    os: "Debian 12.8", cpuName: "AMD EPYC 7R13", sla: 99.97, dip: -1,
    homeMs: 46, relayMs: 18, openaiMs: 108, cfMs: 6,
    routes: [
      { carrier: "CT", line: "HiNet 直连", detail: "厦门海缆", rtt_ms: 42 },
      { carrier: "CU", line: "AS4837", detail: "台北直连", rtt_ms: 49 },
      { carrier: "CM", line: "CMI 直连", detail: "台北直连", rtt_ms: 44 },
    ],
  },
  {
    id: 11, name: "US-NYC · 9929 East", country: "US", group: "北美优化",
    cpu: 15.1, cores: 4, memG: 4, memPct: 0.37, diskG: 80, diskPct: 0.29,
    rxM: 21.6, txM: 19.2, monthG: 392, limitG: 2500, price: 32.0, cur: "USD", cycle: "yearly", days: 163,
    os: "Ubuntu 24.04", cpuName: "AMD EPYC 9654", sla: 99.96, dip: 15,
    homeMs: 184, relayMs: 64, openaiMs: 14, cfMs: 5,
    routes: [
      { carrier: "CT", line: "CN2 GIA", detail: "纽约精品", rtt_ms: 188 },
      { carrier: "CU", line: "AS9929", detail: "纽约直连", rtt_ms: 179 },
      { carrier: "CM", line: "CMIN2", detail: "纽约直连", rtt_ms: 191 },
    ],
  },
  {
    id: 12, name: "JP-OSA · SoftBank BBTEC", country: "JP", group: "亚太精品",
    cpu: 20.8, cores: 2, memG: 4, memPct: 0.44, diskG: 60, diskPct: 0.36,
    rxM: 29.5, txM: 27.1, monthG: 446, limitG: 1500, price: 78, cur: "CNY", cycle: "monthly", days: 25,
    os: "Alpine 3.21", cpuName: "Intel Xeon Platinum 8358", sla: 99.98, dip: -1,
    homeMs: 52, relayMs: 38, openaiMs: 92, cfMs: 7,
    routes: [
      { carrier: "CT", line: "CN2 GIA", detail: "大阪直连", rtt_ms: 56 },
      { carrier: "CU", line: "BBTEC 软银", detail: "大阪精品", rtt_ms: 48 },
      { carrier: "CM", line: "CMI 直连", detail: "大阪直连", rtt_ms: 53 },
    ],
  },
]

export function localizeDemoNodes(nodes: Node[], isEn: boolean): Node[] {
  return nodes.map((n) => {
    const spec = DEMO_SPECS.find((s) => s.id === n.id)
    const group = isEn
      ? (EN_GROUPS[n.group ?? ""] ?? n.group)
      : (ZH_GROUPS[n.group ?? ""] ?? n.group)
    if (!spec || !n.metrics) return { ...n, group }
    const routes = isEn
      ? spec.routes.map((r) => ({
          carrier: r.carrier,
          line: r.line.replace(/直连/g, "Direct").replace(/软银/g, "SoftBank"),
          detail: `${r.carrier} Direct`,
          rtt_ms: r.rtt_ms,
        }))
      : spec.routes
    return { ...n, group, metrics: { ...n.metrics, routes } }
  })
}

export function buildDemoPreviewNodes(): Node[] {
  const en = isEnglishDemo()
  const now = NOW()
  const giB = 1024 ** 3
  const miB = 1024 ** 2

  return DEMO_SPECS.map((s) => {
    const memTotal = s.memG * giB
    const diskTotal = s.diskG * giB
    const monthBytes = Math.round(s.monthG * giB)
    const expDate = new Date(Date.now() + s.days * 86400_000).toISOString().slice(0, 10)
    return {
      id: s.id,
      name: s.name,
      sort: s.id,
      public: true,
      online: true,
      country: s.country,
      ip_rir_country: s.country,
      group: en ? (EN_GROUPS[s.group] ?? s.group) : s.group,
      sla_30d: s.sla,
      uptime_bars: makeBars(100, s.dip),
      net_diag: "ok",
      last_seen: now,
      last_seen_ago: 1,
      os: s.os,
      kernel: "6.8.0-rustprobe",
      arch: "x86_64",
      virt: "kvm",
      cpu_name: s.cpuName,
      cpu_cores: s.cores,
      mem_total: memTotal,
      swap_total: 2 * giB,
      disk_total: diskTotal,
      agent_version: "5.9.0",
      price: s.price,
      currency: s.cur,
      billing_cycle: s.cycle,
      expires_at: expDate,
      expires_in: s.days,
      traffic_limit: s.limitG * giB,
      traffic_mode: "both",
      traffic_reset_day: 1,
      total_rx: monthBytes * 4,
      total_tx: Math.round(monthBytes * 3.6),
      month_rx: Math.round(monthBytes * 0.52),
      month_tx: Math.round(monthBytes * 0.48),
      month_used: monthBytes,
      month_start: new Date().toISOString().slice(0, 7) + "-01",
      day_rx: Math.round(monthBytes * 0.04),
      day_tx: Math.round(monthBytes * 0.038),
      metrics: {
        uptime: 86400 * (38 + s.id * 9),
        cpu: s.cpu,
        load: [Number((s.cpu / 40).toFixed(2)), Number((s.cpu / 44).toFixed(2)), Number((s.cpu / 50).toFixed(2))],
        mem_total: memTotal,
        mem_used: Math.round(memTotal * s.memPct),
        mem_cached: Math.round(memTotal * 0.14),
        swap_total: 2 * giB,
        swap_used: Math.round(128 * miB),
        disk_total: diskTotal,
        disk_used: Math.round(diskTotal * s.diskPct),
        net_rx: Math.round(s.rxM * miB),
        net_tx: Math.round(s.txM * miB),
        total_rx: monthBytes * 4,
        total_tx: Math.round(monthBytes * 3.6),
        month_rx: Math.round(monthBytes * 0.52),
        month_tx: Math.round(monthBytes * 0.48),
        tcp: 140 + s.id * 29,
        udp: 18 + s.id * 5,
        procs: 96 + s.id * 7,
        routes: en
          ? s.routes.map((r) => ({
              carrier: r.carrier,
              line: r.line.replace(/直连/g, "Direct").replace(/软银/g, "SoftBank"),
              detail: `${r.carrier} Direct`,
              rtt_ms: r.rtt_ms,
            }))
          : s.routes,
        unlocks: [
          { service: "ChatGPT", region: s.country, status: "ok" },
          { service: "Claude", region: s.country, status: s.country === "HK" ? "no" : "ok" },
          { service: "Netflix", region: s.country, status: "ok" },
          { service: "YouTube", region: s.country, status: "ok" },
        ],
      },
    }
  })
}

export function isDemoShowcaseHost(): boolean {
  try {
    if (location.hostname === "demo.rustprobe.com") return true
    const p = new URLSearchParams(location.search)
    return p.get("demo") === "1"
  } catch {
    return false
  }
}

function makePushSamples(baseMs: number, seed: number, count = 24, stepSec = 180): PushMonitorSample[] {
  const now = NOW()
  return Array.from({ length: count }, (_, i) => {
    const jitter = Math.sin((i + seed) * 0.6) * Math.max(1.8, baseMs * 0.06) + Math.cos(i * 0.9) * 1.4
    const ms = Number(Math.max(4, baseMs + jitter).toFixed(1))
    return {
      ts: now - (count - 1 - i) * stepSec,
      ok: true,
      ping_ms: ms,
      msg: "ok",
    }
  })
}

/** Realistic direct + relay-to-landing monitors:
 *  - 6 top-bar key-link monitors (`active` + `exit:*`) covering direct home exits and IEPL/HK relay chains
 *  - 6 card-only (`group_name: "card"`) relay-to-landing hop monitors so EVERY one of the 12 cards shows
 *    real E2E / Relay→Landing telemetry on Row 1 + OpenAI API on Row 2 (zero red offline placeholder bars). */
export function buildDemoPublicPushMonitors(): PublicPushMonitor[] {
  const en = isEnglishDemo()
  const now = NOW()
  const defs = [
    // --- Top bar key links (also bound to nodes 3, 1, 2, 4, 10, 5) ---
    {
      id: 901,
      nameZh: "家里→当前出口(HK-CMI)",
      nameEn: "Home→Active Exit (HK-CMI)",
      group: "active",
      nodeId: 3,
      chainZh: "家里宽带 → 深港直连 → HK-CMI",
      chainEn: "Home → Direct → HK-CMI",
      baseMs: 32,
    },
    {
      id: 902,
      nameZh: "家里→港中转→美西落地",
      nameEn: "Home→HK Relay→US-LAX",
      group: "exit:us-lax",
      nodeId: 1,
      chainZh: "家里宽带 → HK-CMI 中转 → US-LAX CN2 落地",
      chainEn: "Home → HK-CMI Relay → US-LAX Landing",
      baseMs: 148,
    },
    {
      id: 903,
      nameZh: "家里→沪日IEPL→东京落地",
      nameEn: "Home→SH IEPL→JP-TYO",
      group: "exit:jp-tyo",
      nodeId: 2,
      chainZh: "家里宽带 → 沪日 IEPL 中转 → JP-TYO IIJ 落地",
      chainEn: "Home → SH-JP IEPL Relay → JP-TYO Landing",
      baseMs: 42,
    },
    {
      id: 904,
      nameZh: "家里→深港IEPL→新加落地",
      nameEn: "Home→SZ IEPL→SG-SIN",
      group: "exit:sg-sin",
      nodeId: 4,
      chainZh: "家里宽带 → 深港 IEPL 中转 → SG-SIN BGP 落地",
      chainEn: "Home → SZ-HK IEPL Relay → SG-SIN Landing",
      baseMs: 54,
    },
    {
      id: 905,
      nameZh: "家里→台湾 HiNet",
      nameEn: "Home→Taipei HiNet",
      group: "exit:tw-hinet",
      nodeId: 10,
      chainZh: "家里宽带 → 厦门海缆直连 → TW-HiNet 落地",
      chainEn: "Home → Subsea Direct → TW-HiNet",
      baseMs: 46,
    },
    {
      id: 906,
      nameZh: "家里→德中转→欧洲落地",
      nameEn: "Home→DE 9929→EU Core",
      group: "exit:de-fra",
      nodeId: 5,
      chainZh: "家里宽带 → 联通 9929 中转 → DE-FRA 落地",
      chainEn: "Home → AS9929 Relay → DE-FRA Landing",
      baseMs: 166,
    },

    // --- Card-only Relay → Landing monitors (bound to remaining nodes 6, 7, 8, 9, 11, 12) ---
    {
      id: 911,
      nameZh: "港中转→圣何塞落地",
      nameEn: "HK Relay→US-SJC",
      group: "card",
      nodeId: 6,
      chainZh: "HK-CMI 中转 → 跨洋海缆 → US-SJC 落地",
      chainEn: "HK-CMI Relay → Trans-Pacific → US-SJC",
      baseMs: 124,
    },
    {
      id: 912,
      nameZh: "德9929中转→伦敦落地",
      nameEn: "DE 9929 Relay→UK-LON",
      group: "card",
      nodeId: 7,
      chainZh: "DE-FRA 9929 中转 → 欧陆内网 → UK-LON 落地",
      chainEn: "DE-FRA 9929 Relay → EU Backbone → UK-LON",
      baseMs: 16,
    },
    {
      id: 913,
      nameZh: "鲁韩CN2中转→首尔落地",
      nameEn: "CN2 Relay→KR-SEL",
      group: "card",
      nodeId: 8,
      chainZh: "青岛 CN2 中转 → 中韩海缆 → KR-SEL 落地",
      chainEn: "Qingdao CN2 Relay → Subsea → KR-SEL",
      baseMs: 29,
    },
    {
      id: 914,
      nameZh: "德9929中转→阿姆落地",
      nameEn: "DE 9929 Relay→NL-AMS",
      group: "card",
      nodeId: 9,
      chainZh: "DE-FRA 9929 中转 → 德荷骨干 → NL-AMS 落地",
      chainEn: "DE-FRA 9929 Relay → DE-NL Core → NL-AMS",
      baseMs: 9,
    },
    {
      id: 915,
      nameZh: "美西GIA中转→纽约落地",
      nameEn: "LAX GIA Relay→US-NYC",
      group: "card",
      nodeId: 11,
      chainZh: "US-LAX CN2 GIA 中转 → 美东骨干 → US-NYC 落地",
      chainEn: "US-LAX CN2 GIA Relay → US Core → US-NYC",
      baseMs: 64,
    },
    {
      id: 916,
      nameZh: "沪日IEPL中转→大阪落地",
      nameEn: "SH IEPL Relay→JP-OSA",
      group: "card",
      nodeId: 12,
      chainZh: "沪日 IEPL 专线中转 → 软银 BBTEC → JP-OSA 落地",
      chainEn: "SH-JP IEPL Relay → SoftBank → JP-OSA",
      baseMs: 38,
    },
  ]

  return defs.map((d, idx) => {
    const samples = makePushSamples(d.baseMs, idx * 3 + 1, 24, 150)
    const latest = samples[samples.length - 1]?.ping_ms ?? d.baseMs
    return {
      id: d.id,
      name: en ? d.nameEn : d.nameZh,
      group_name: d.group,
      node_id: d.nodeId,
      chain: en ? d.chainEn : d.chainZh,
      interval_secs: 60,
      grace_secs: 30,
      last_push_at: now - 10 - (idx % 6) * 3,
      last_status: "ok",
      last_ping_ms: latest,
      last_msg: "ok",
      stale: false,
      alert_after: 3,
      fail_rate_1h: 0,
      avg_ms_1h: d.baseMs,
      p99_ms_1h: Number((d.baseMs * 1.12).toFixed(1)),
      samples,
    }
  })
}

export function buildDemoPushMonitorHistory(id: number, hours: number): PushMonitorSample[] {
  const baseMap: Record<number, number> = {
    901: 32, 902: 148, 903: 42, 904: 54, 905: 46, 906: 166,
    911: 124, 912: 16, 913: 29, 914: 9, 915: 64, 916: 38,
  }
  const base = baseMap[id] ?? 65
  const count = Math.min(60, Math.max(24, hours * 2))
  const step = Math.max(60, Math.floor((hours * 3600) / count))
  return makePushSamples(base, id % 11, count, step)
}

/** Per-node OpenAI API focus strip (Row 2 on every card, paired with Row 1 Home/Relay→Landing push monitor) */
export function buildDemoFocusProbes(limit = 24): FocusProbesMap {
  const en = isEnglishDemo()
  const now = NOW()
  const count = Math.min(60, Math.max(12, limit))
  const out: FocusProbesMap = {}

  for (const s of DEMO_SPECS) {
    const bars = Array.from({ length: count }, (_, i) => {
      const wave = Math.sin((i + s.id * 2) * 0.55) * Math.max(2, s.openaiMs * 0.08)
      const ms = Number(Math.max(8, s.openaiMs + wave).toFixed(1))
      return {
        ts: now - (count - 1 - i) * 180,
        ms,
        ok: true,
      }
    })
    out[String(s.id)] = [
      {
        source: "ping",
        task_id: 5,
        name: en ? "OpenAI API RTT" : "OpenAI 响应",
        kind: "http",
        chain: "",
        interval: 60,
        latest_ms: bars[bars.length - 1]?.ms ?? s.openaiMs,
        fail_rate: 0,
        bars,
      },
    ]
  }
  return out
}

/** 12-node x 7-probe latency matrix (3-carrier + Home Direct + Relay→Landing + OpenAI + Cloudflare HTTPS/SSL) */
export function buildDemoLatencyMatrix(hours: number): LatencyMatrixResponse {
  const en = isEnglishDemo()
  const tasks: LatencyMatrixResponse["tasks"] = [
    { id: 1, name: en ? "Shanghai CT" : "上海电信", kind: "tcp", cert_days: null, last_status: null, last_jitter: 1.4 },
    { id: 2, name: en ? "Guangzhou CU" : "广州联通", kind: "tcp", cert_days: null, last_status: null, last_jitter: 1.7 },
    { id: 3, name: en ? "Shenzhen CM" : "深圳移动", kind: "tcp", cert_days: null, last_status: null, last_jitter: 1.9 },
    { id: 4, name: en ? "Home Direct" : "家里宽带直连", kind: "icmp", cert_days: null, last_status: null, last_jitter: 1.2 },
    { id: 7, name: en ? "Relay→Landing" : "中转→落地", kind: "tcp", cert_days: null, last_status: null, last_jitter: 0.8 },
    { id: 5, name: en ? "OpenAI API" : "OpenAI 响应", kind: "http", cert_days: 78, last_status: 200, last_jitter: 2.3 },
    { id: 6, name: en ? "Cloudflare Edge" : "Cloudflare 节点", kind: "http", cert_days: 64, last_status: 200, last_jitter: 0.9 },
  ]

  const nodes = DEMO_SPECS.map((s) => {
    const ct = s.routes[0]?.rtt_ms ?? 80
    const cu = s.routes[1]?.rtt_ms ?? 85
    const cm = s.routes[2]?.rtt_ms ?? 90
    const makeCell = (ms: number, loss = 0): MatrixCell => ({
      latest: Number(ms.toFixed(1)),
      avg: Number((ms * 1.03).toFixed(1)),
      loss,
      jitter: Number((1.1 + (s.id % 4) * 0.4).toFixed(1)),
    })
    return {
      node_id: s.id,
      cells: {
        "1": makeCell(ct, s.id === 6 ? 0.4 : 0),
        "2": makeCell(cu, 0),
        "3": makeCell(cm, s.id === 4 ? 0.3 : 0),
        "4": makeCell(s.homeMs, 0),
        "7": makeCell(s.relayMs, 0),
        "5": makeCell(s.openaiMs, 0),
        "6": makeCell(s.cfMs, 0),
      },
    }
  })

  return { hours, tasks, nodes }
}

export function buildDemoNodeHistory(nodeId: number, hours: number) {
  const now = NOW()
  const spec = DEMO_SPECS.find((s) => s.id === nodeId) ?? DEMO_SPECS[0]
  const count = 36
  const step = Math.max(60, Math.floor((hours * 3600) / count))
  const seed = (nodeId * 17) % 13
  const memTotal = spec.memG * 1024 ** 3
  const diskTotal = spec.diskG * 1024 ** 3
  const metrics = Array.from({ length: count }, (_, i) => {
    const wave = Math.sin((i + seed) * 0.45) * 4.5 + Math.cos(i * 0.9) * 1.8
    return {
      ts: now - (count - 1 - i) * step,
      cpu: Number(Math.max(3, Math.min(92, spec.cpu + wave)).toFixed(1)),
      mem_used: Math.round(memTotal * (spec.memPct + Math.sin((i + seed) * 0.25) * 0.03)),
      disk_used: Math.round(diskTotal * spec.diskPct),
      net_rx: Math.round((spec.rxM + Math.abs(wave) * 1.6) * 1024 * 1024),
      net_tx: Math.round((spec.txM + Math.abs(wave) * 1.4) * 1024 * 1024),
    }
  })
  const ct = spec.routes[0]?.rtt_ms ?? 80
  const cu = spec.routes[1]?.rtt_ms ?? 85
  const cm = spec.routes[2]?.rtt_ms ?? 90
  const ping = metrics.flatMap((pt, i) => [
    { task_id: 1, ts: pt.ts, latency: Number((ct + Math.sin(i * 0.5 + seed) * 3.1).toFixed(1)), loss: 0 },
    { task_id: 2, ts: pt.ts, latency: Number((cu + Math.cos(i * 0.4 + seed) * 3.5).toFixed(1)), loss: 0 },
    { task_id: 3, ts: pt.ts, latency: Number((cm + Math.sin(i * 0.35) * 4.0).toFixed(1)), loss: 0 },
    { task_id: 4, ts: pt.ts, latency: Number((spec.homeMs + Math.cos(i * 0.45) * 2.4).toFixed(1)), loss: 0 },
    { task_id: 7, ts: pt.ts, latency: Number((spec.relayMs + Math.sin(i * 0.55) * 1.8).toFixed(1)), loss: 0 },
    { task_id: 5, ts: pt.ts, latency: Number((spec.openaiMs + Math.sin(i * 0.6) * 3.8).toFixed(1)), loss: 0 },
  ])
  const en = isEnglishDemo()
  return {
    metrics,
    ping,
    step,
    probes: en
      ? { "1": "Shanghai CT", "2": "Guangzhou CU", "3": "Shenzhen CM", "4": "Home Direct", "7": "Relay→Landing", "5": "OpenAI API" }
      : { "1": "上海电信", "2": "广州联通", "3": "深圳移动", "4": "家里宽带直连", "7": "中转→落地", "5": "OpenAI 响应" },
    loss: { "1": 0, "2": 0, "3": 0, "4": 0, "7": 0, "5": 0 },
  }
}
