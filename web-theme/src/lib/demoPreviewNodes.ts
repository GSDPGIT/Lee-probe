import type { Node } from "./wsMerge"

const NOW = () => Math.floor(Date.now() / 1000)

function isEnglishDemo(): boolean {
  try {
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

function makeBars(base = 100, dipIdx = -1): number[] {
  return Array.from({ length: 30 }, (_, i) => (i === dipIdx ? 98.4 : base))
}

export function buildDemoPreviewNodes(): Node[] {
  const en = isEnglishDemo()
  const now = NOW()
  const giB = 1024 ** 3
  const miB = 1024 ** 2
  const specs = [
    {
      id: 1, name: "US-LAX · CN2 GIA Pro", country: "US", group: "北美优化",
      cpu: 18.4, cores: 4, memG: 6, memPct: 0.34, diskG: 80, diskPct: 0.28,
      rxM: 42.6, txM: 38.2, monthG: 612, limitG: 2000, price: 49.9, cur: "USD", cycle: "yearly", days: 248,
      os: "Debian 12.8", cpuName: "AMD EPYC 9654", sla: 99.98, dip: -1,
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
      routes: [
        { carrier: "CT", line: "CN2 GIA", detail: "阿姆斯特丹", rtt_ms: 171 },
        { carrier: "CU", line: "AS9929", detail: "阿姆斯特丹", rtt_ms: 163 },
        { carrier: "CM", line: "CMIN2", detail: "阿姆斯特丹", rtt_ms: 176 },
      ],
    },
  ]

  return specs.map((s) => {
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
              line: r.line.replace(/直连/g, "Direct"),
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

export function buildDemoNodeHistory(nodeId: number, hours: number) {
  const now = Math.floor(Date.now() / 1000)
  const count = 36
  const step = Math.max(60, Math.floor((hours * 3600) / count))
  const seed = (nodeId * 17) % 13
  const baseCpu = 12 + (nodeId % 5) * 4
  const memTotal = 4 * 1024 ** 3
  const diskTotal = 80 * 1024 ** 3
  const metrics = Array.from({ length: count }, (_, i) => {
    const wave = Math.sin((i + seed) * 0.45) * 4.5 + Math.cos(i * 0.9) * 1.8
    return {
      ts: now - (count - 1 - i) * step,
      cpu: Number(Math.max(3, Math.min(92, baseCpu + wave)).toFixed(1)),
      mem_used: Math.round(memTotal * (0.34 + Math.sin((i + seed) * 0.25) * 0.04)),
      disk_used: Math.round(diskTotal * 0.32),
      net_rx: Math.round((18 + Math.abs(wave) * 3) * 1024 * 1024),
      net_tx: Math.round((15 + Math.abs(wave) * 2.5) * 1024 * 1024),
    }
  })
  const baseMs = 32 + (nodeId % 6) * 24
  const ping = metrics.flatMap((pt, i) => [
    { task_id: 1, ts: pt.ts, latency: Number((baseMs + Math.sin(i * 0.5 + seed) * 3.5).toFixed(1)), loss: 0 },
    { task_id: 2, ts: pt.ts, latency: Number((baseMs + 9 + Math.cos(i * 0.4 + seed) * 4.2).toFixed(1)), loss: 0 },
    { task_id: 3, ts: pt.ts, latency: Number((baseMs + 14 + Math.sin(i * 0.35) * 5.1).toFixed(1)), loss: 0 },
  ])
  const en = isEnglishDemo()
  return {
    metrics,
    ping,
    step,
    probes: en
      ? { "1": "Shanghai CT", "2": "Guangzhou CU", "3": "Shenzhen CM" }
      : { "1": "上海电信", "2": "广州联通", "3": "深圳移动" },
    loss: { "1": 0, "2": 0, "3": 0 },
  }
}
