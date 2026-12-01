// A stand-in hub for theme previews, run in the visitor's browser: loaded first
// in the theme's own page, it answers the public API reads a theme may make from
// deterministic generated data through fetch, XMLHttpRequest and WebSocket.
// Values follow the clock, so a theme polling or listening on the socket sees
// them move. Updated for Lee-probe v3.0 (GPUs, Containers, SMART, Maintenance,
// ICMP/Jitter & live SVG Status Badges).

(() => {
  "use strict"

  const HISTORY_DAYS = 365
  const GiB = 1 << 30
  const MiB = 1 << 20

  function noise(...xs) {
    let h = 2166136261
    for (const x of xs) h = Math.imul(h ^ (x | 0), 16777619) ^ (h >>> 13)
    return ((h >>> 0) % 100000) / 100000
  }

  function escXml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
  }

  function fmtRate(b) {
    if (!b || b < 1024) return "0 KB/s"
    if (b < MiB) return `${(b / 1024).toFixed(1)} KB/s`
    return `${(b / MiB).toFixed(1)} MB/s`
  }

  const DISTRO_LIST = [
    ["Debian GNU/Linux 13 (trixie)", "6.12.6-amd64", "x86_64", "kvm"],
    ["Ubuntu 24.04.2 LTS (Noble Numbat)", "6.8.0-51-generic", "x86_64", "kvm"],
    ["Alpine Linux v3.21", "6.12.4-lts", "aarch64", "lxc"],
    ["Rocky Linux 9.5 (Blue Onyx)", "5.14.0-503.el9", "x86_64", "kvm"],
    ["Arch Linux", "6.12.7-arch1-1", "x86_64", "kvm"],
    ["AlmaLinux 9.5 (Teal Serval)", "5.14.0-503.el9", "x86_64", "dedicated"],
  ]

  // name, country, group, cycle, currency, price, expires (days from today or null), public_remark, state
  const SEED = [
    ["东京 · 软银 AI 旗舰", "JP", "亚太主力", "monthly", "CNY", 89.9, 18, "SoftBank | RTX 4090 · 2.5Gbps", "ok"],
    ["香港 · CMI 直连", "HK", "亚太主力", "quarterly", "HKD", 120, 3, "CMI 优化 | BGP · 即将到期", "ok"],
    ["新加坡 · BGP", "SG", "亚太主力", "yearly", "USD", 49.99, -3, "Equinix SG1 | 三网直连", "offline"],
    ["首尔 · KT 原生", "KR", "亚太主力", "60m", "KRW", 150000, 900, "KT 独享 | 原生解锁", "ok"],
    ["洛杉矶 · CN2 GIA", "US", "北美核心", "yearly", "USD", 39.9, 285, "CN2 GIA | DMIT · 晚高峰零丢包", "ok"],
    ["圣何塞 · 9929", "US", "北美核心", "once", "USD", 120, null, "CUII 9929 | 买断传家宝", "ok"],
    ["达拉斯 · GPU 存储节点", "US", "北美核心", "monthly", "USD", 24, 22, "Dual T4 | RAID10 · 10Gbps", "ok"],
    ["法兰克福 · 欧洲互联", "DE", "欧洲互联", "biennial", "EUR", 79, 500, "9929 回程 | DE-CIX · 维护演练", "maint"],
    ["阿姆斯特丹 · 新上架", "NL", "欧洲互联", "semiannual", "EUR", 18, 160, "AMS-IX | 待接入", "fresh"],
    ["伦敦 · 金融专线", "GB", "欧洲互联", "triennial", "GBP", 99, 820, "LINX | 超低抖动", "ok"],
    ["悉尼 · 南太节点", "AU", "", "monthly", "AUD", 8.5, 20, "Telstra 直连", "ok"],
    ["家里 NAS 存储池", "CN", "", "once", "CNY", 0, null, "ZFS 存储池 | Docker 全家桶", "ok"],
  ]

  const PROBE_TASKS = [
    { id: 1, name: "上海电信", kind: "tcp", cert_days: null, last_status: null, last_jitter: 2 },
    { id: 2, name: "北京联通", kind: "tcp", cert_days: null, last_status: null, last_jitter: 3 },
    { id: 3, name: "广州移动", kind: "icmp", cert_days: null, last_status: null, last_jitter: 2 },
    { id: 4, name: "主站 HTTPS", kind: "http", cert_days: 58, last_status: 200, last_jitter: 4 },
    { id: 5, name: "API 网关", kind: "http", cert_days: 9, last_status: 200, last_jitter: 5 },
  ]

  const NODES = Array.from({ length: 30 }, (_, i) => {
    const s = SEED[i % SEED.length]
    return {
      id: i + 1,
      seed: s,
      name: i < SEED.length ? s[0] : `${s[0]} #${Math.floor(i / SEED.length) + 1}`,
    }
  })

  function today() {
    return new Date().toISOString().slice(0, 10)
  }
  function plusDays(days) {
    return new Date(Date.now() + days * 86400e3).toISOString().slice(0, 10)
  }

  // A metric sample for node `id` at second `t` across minute, daily, weekly & seasonal scales.
  function sample(id, t) {
    const day = Math.sin(((t % 86400) / 86400) * 2 * Math.PI)
    const week = Math.cos(((t % 604800) / 604800) * 2 * Math.PI) * 0.45
    const season = Math.sin(((t % 7776000) / 7776000) * 2 * Math.PI) * 0.35
    const wave = Math.max(0.1, 1 + 0.65 * day + week + season)
    const n = (k) => noise(id, k, Math.floor(t / 2))
    const cpu = +(Math.min(100, 5 + 18 * wave * noise(id, 1) + 14 * n(2))).toFixed(2)
    const stealBase = id % 7 === 0 ? 6.2 + 4.5 * n(21) : 0.1 + 0.8 * n(21)
    const cpu_steal = +(Math.min(35, stealBase)).toFixed(2)
    const cpu_iowait = +(0.15 + 2.8 * n(22)).toFixed(2)
    const temp = +(36 + cpu * 0.38 + 6 * noise(id, 23) + 2 * n(24)).toFixed(2)
    const rx = Math.round((2e5 + 3.2e6 * noise(id, 3) * wave) * (0.5 + n(4)))
    const tx = Math.round(rx * (0.35 + noise(id, 5)))
    const disk_read = Math.round(4096 + 8e5 * noise(id, 25) * n(26))
    const disk_write = Math.round(8192 + 1.4e6 * noise(id, 27) * n(28))
    return { cpu, cpu_steal, cpu_iowait, temp, rx, tx, disk_read, disk_write }
  }

  function sizes(id) {
    return {
      memTotal: (2 + Math.floor(noise(id, 6) * 30)) * GiB,
      diskTotal: (40 + Math.floor(noise(id, 7) * 460)) * GiB,
    }
  }

  function buildSla(id, state) {
    if (state === "fresh") return { sla_30d: null, uptime_bars: null }
    const unrecordedDays = id === 4 || id === 16 ? 8 : 0
    const bars = Array.from({ length: 30 }, (_, dayIdx) => {
      if (dayIdx < unrecordedDays) return 255
      if (state === "offline" && dayIdx === 29) return 68
      const r = noise(id, 90, dayIdx)
      if (r < 0.04) return 86 + Math.floor(r * 200)
      if (r < 0.14) return 97 + Math.floor(r * 20)
      return 100
    })
    const valid = bars.filter((b) => b !== 255)
    const avg = valid.reduce((a, b) => a + b, 0) / Math.max(valid.length, 1)
    const sla_30d = +(Math.min(100, avg - noise(id, 91) * 0.06)).toFixed(2)
    return { sla_30d, uptime_bars: bars }
  }

  function buildHardwareExtras(id, now) {
    const tick = Math.floor(now / 2)
    const extras = {}

    // GPUs on node #1 (RTX 4090), #7 (Dual Tesla T4), #13
    if (id === 1 || id === 13) {
      const util = +(62 + 26 * noise(id, 201, tick)).toFixed(1)
      extras.gpus = [
        {
          name: "NVIDIA GeForce RTX 4090",
          util,
          mem_used: Math.round(18.4 * GiB),
          mem_total: 24 * GiB,
          temp: +(56 + util * 0.22).toFixed(1),
          power_w: +(265 + util * 1.1).toFixed(0),
        },
      ]
    } else if (id === 7) {
      const u1 = +(45 + 35 * noise(id, 202, tick)).toFixed(1)
      const u2 = +(38 + 30 * noise(id, 203, tick)).toFixed(1)
      extras.gpus = [
        {
          name: "NVIDIA Tesla T4 #0",
          util: u1,
          mem_used: Math.round(11.2 * GiB),
          mem_total: 16 * GiB,
          temp: +(52 + u1 * 0.2).toFixed(1),
          power_w: 58,
        },
        {
          name: "NVIDIA Tesla T4 #1",
          util: u2,
          mem_used: Math.round(9.6 * GiB),
          mem_total: 16 * GiB,
          temp: +(49 + u2 * 0.2).toFixed(1),
          power_w: 52,
        },
      ]
    }

    // Containers on #1, #2, #5, #12
    if (id === 1) {
      extras.containers_running = 3
      extras.containers_total = 3
      extras.containers = [
        { name: "vllm-qwen-engine", image: "vllm/vllm-openai:latest", state: "running", status: "Up 9 days", cpu: 24.5, mem: 4200 * MiB },
        { name: "caddy-gateway", image: "caddy:2-alpine", state: "running", status: "Up 28 days", cpu: 0.8, mem: 42 * MiB },
        { name: "node-exporter", image: "prom/node-exporter:latest", state: "running", status: "Up 28 days", cpu: 0.3, mem: 24 * MiB },
      ]
    } else if (id === 2 || id === 5) {
      extras.containers_running = 4
      extras.containers_total = 4
      extras.containers = [
        { name: "nginx-proxy", image: "nginx:1.27-alpine", state: "running", status: "Up 16 days", cpu: 1.4, mem: 36 * MiB },
        { name: "postgres-16", image: "postgres:16-alpine", state: "running", status: "Up 16 days", cpu: 3.2, mem: 312 * MiB },
        { name: "redis-cache", image: "redis:7-alpine", state: "running", status: "Up 16 days", cpu: 0.5, mem: 28 * MiB },
        { name: "uptime-agent", image: "alpine:3.21", state: "running", status: "Up 5 days", cpu: 0.2, mem: 14 * MiB },
      ]
    } else if (id === 12) {
      extras.containers_running = 5
      extras.containers_total = 6
      extras.containers = [
        { name: "immich-server", image: "ghcr.io/immich-app/immich:release", state: "running", status: "Up 41 days", cpu: 6.8, mem: 1180 * MiB },
        { name: "jellyfin-media", image: "jellyfin/jellyfin:latest", state: "running", status: "Up 41 days", cpu: 12.4, mem: 860 * MiB },
        { name: "qbittorrent-nox", image: "linuxserver/qbittorrent:latest", state: "running", status: "Up 19 days", cpu: 4.1, mem: 540 * MiB },
        { name: "home-assistant", image: "ghcr.io/home-assistant/home-assistant:stable", state: "running", status: "Up 41 days", cpu: 2.3, mem: 490 * MiB },
        { name: "vaultwarden", image: "vaultwarden/server:latest", state: "running", status: "Up 41 days", cpu: 0.2, mem: 48 * MiB },
        { name: "backup-restic", image: "restic/restic:latest", state: "exited", status: "Exited (0) 3 hours ago", cpu: 0.0, mem: 0 },
      ]
    }

    // S.M.A.R.T. health & lifespan on #1, #5, #7, #10, #12
    if (id === 1 || id === 5 || id === 10) {
      extras.smart = [
        {
          device: "nvme0n1",
          model: "Samsung SSD 990 PRO 2TB",
          health: "ok",
          temp: 41,
          wear_pct: 3,
          power_hours: 4280 + id * 120,
        },
      ]
    } else if (id === 7 || id === 12) {
      extras.smart = [
        {
          device: "nvme0n1",
          model: "WD Black SN850X 2TB",
          health: "ok",
          temp: 39,
          wear_pct: 6,
          power_hours: 9420,
        },
        {
          device: "sda",
          model: "Seagate Exos X18 16TB",
          health: id === 12 ? "warn" : "ok",
          temp: 44,
          wear_pct: id === 12 ? 84 : 18,
          power_hours: 36850,
        },
      ]
    }

    return extras
  }

  function regionBaseLatency(country, taskId) {
    if (taskId >= 4) {
      return country === "US" ? 45 : country === "HK" || country === "JP" || country === "SG" ? 78 : 110
    }
    if (country === "CN" || country === "HK") return 18 + taskId * 8
    if (country === "JP" || country === "KR" || country === "SG") return 42 + taskId * 12
    if (country === "US") return 138 + taskId * 14
    if (country === "AU") return 155 + taskId * 15
    return 195 + taskId * 18
  }

  const OFFLINE_FOR = 5 * 3600

  function node(n, now) {
    const [, country, group, cycle, currency, price, expires, remark, state] = n.seed
    const [os, kernel, arch, virt] = DISTRO_LIST[(n.id - 1) % DISTRO_LIST.length]
    const base = n.id % 3 === 0 ? 1000 : 1024
    const { memTotal, diskTotal } = sizes(n.id)
    const month = 2 * Math.round(noise(n.id, 8) * 400) * GiB
    const total = month * 6
    const s = sample(n.id, now)
    const inMaint = state === "maint" && n.id === 8
    const online = state === "ok" || (state === "maint" && n.id !== 8)
    const { sla_30d, uptime_bars } = buildSla(n.id, state)

    const memUsed = Math.round(memTotal * (0.22 + 0.48 * noise(n.id, 9)))
    const memCached = Math.round((memTotal - memUsed) * (0.35 + 0.35 * noise(n.id, 31)))
    const diskUsed = Math.round(diskTotal * (0.14 + 0.78 * noise(n.id, 10)))

    const disks =
      diskTotal >= 200 * GiB
        ? [
            {
              mount: "/",
              fs: "ext4",
              total: 40 * GiB,
              used: Math.round(40 * GiB * (0.25 + 0.35 * noise(n.id, 32))),
            },
            {
              mount: country === "CN" ? "/mnt/zfs-pool" : "/data",
              fs: country === "CN" ? "zfs" : "xfs",
              total: diskTotal - 40 * GiB,
              used: Math.max(0, diskUsed - Math.round(40 * GiB * 0.3)),
            },
          ]
        : [{ mount: "/", fs: "ext4", total: diskTotal, used: diskUsed }]

    const metrics = online
      ? {
          cpu: s.cpu,
          cpu_steal: s.cpu_steal,
          cpu_iowait: s.cpu_iowait,
          disk_read: s.disk_read,
          disk_write: s.disk_write,
          disk_total: diskTotal,
          disk_used: diskUsed,
          disks,
          load: [+(s.cpu / 45).toFixed(2), +(s.cpu / 55).toFixed(2), +(s.cpu / 65).toFixed(2)],
          mem_cached: memCached,
          mem_total: memTotal,
          mem_used: memUsed,
          month_rx: month,
          month_tx: month / 2,
          net_rx: s.rx,
          net_tx: s.tx,
          procs: 90 + n.id,
          swap_total: GiB,
          swap_used: Math.round(GiB * 0.12),
          tcp: 24 + n.id * 2,
          temp: s.temp,
          total_rx: total,
          total_tx: total / 2,
          udp: 6 + (n.id % 9),
          uptime: 86400 * (12 + n.id) + (now % 86400),
          ...buildHardwareExtras(n.id, now),
        }
      : null

    return {
      id: n.id,
      name: n.name,
      sort: n.id,
      public: true,
      online,
      mute_until: inMaint ? now + 7200 : 0,
      metrics,
      country,
      group,
      public_remark: remark,
      sla_30d,
      uptime_bars,
      os,
      kernel,
      arch,
      virt,
      cpu_name: n.id % 2 === 0 ? "AMD EPYC 9654 96-Core Processor" : "Intel(R) Xeon(R) Gold 6430",
      cpu_cores: 2 + (n.id % 8),
      mem_total: memTotal,
      swap_total: GiB,
      disk_total: diskTotal,
      agent_version: "3.0.0",
      ...(state === "fresh"
        ? { last_seen: 0, last_seen_ago: null }
        : { last_seen: online ? now : now - OFFLINE_FOR, last_seen_ago: online ? 0 : OFFLINE_FOR }),
      billing_cycle: cycle,
      currency,
      price,
      expires_at: expires === null ? null : plusDays(expires),
      expires_in: expires,
      traffic_limit: n.id === 12 ? 0 : base === 1000 ? 1e12 : 1024 * GiB,
      traffic_base: base,
      traffic_mode: "sum",
      traffic_reset_day: (n.id % 28) + 1,
      month_start: today().slice(0, 8) + "01",
      month_rx: month,
      month_tx: month / 2,
      month_used: month * 1.5,
      day_rx: Math.round(month / 20),
      day_tx: Math.round(month / 40),
      total_rx: total,
      total_tx: total / 2,
    }
  }

  const snapshot = () => {
    const now = Math.floor(Date.now() / 1000)
    return { admin: false, nodes: NODES.map((n) => node(n, now)) }
  }

  function latencyMatrix(url) {
    const hours = Math.min(Math.max(Number(url.searchParams.get("hours")) || 24, 1), HISTORY_DAYS * 24)
    const nowBucket = Math.floor(Date.now() / 10000)
    const nodes = NODES.map((n) => {
      const [, country, , , , , , , state] = n.seed
      const online = state === "ok" || (state === "maint" && n.id !== 8)
      const cells = {}
      for (const task of PROBE_TASKS) {
        if (!online) {
          cells[task.id] = { latest: -1, avg: null, loss: 100, jitter: null }
          continue
        }
        const baseLat = regionBaseLatency(country, task.id)
        const jitterVal = 1 + Math.round(5 * noise(n.id, task.id, 66))
        const delta = Math.round(16 * noise(n.id, task.id, nowBucket) - 5)
        const latest = Math.max(4, Math.round(baseLat + delta + 20 * noise(n.id, task.id)))
        const avg = Math.max(4, Math.round(baseLat + 18 * noise(n.id, task.id)))
        const rawLoss = noise(n.id, task.id, 77)
        const loss = rawLoss > 0.84 ? +((rawLoss - 0.82) * 24).toFixed(1) : 0
        cells[task.id] = { latest, avg, loss, jitter: jitterVal }
      }
      return { node_id: n.id, cells }
    })
    return { hours, tasks: PROBE_TASKS, nodes }
  }

  function history(n, url) {
    const q = url.searchParams
    const hours = Math.min(Math.max(Number(q.get("hours")) || 24, 1), HISTORY_DAYS * 24)
    const budget = Math.min(Math.max(Number(q.get("points")) || 1440, 60), 1440)
    const unit = hours > 7 * 24 ? 3600 : 60
    const step = unit * Math.max(1, Math.ceil((hours * 3600) / unit / budget))
    const now = Math.floor(Date.now() / 1000)
    const since = Math.floor((now - hours * 3600) / step) * step
    const [, country, , , , , , , state] = n.seed
    const isOff = state === "offline" || (state === "maint" && n.id === 8)
    const until = state === "fresh" ? since - 1 : isOff ? now - OFFLINE_FOR : now
    const { memTotal, diskTotal } = sizes(n.id)
    const series = q.get("series")
    const metrics = []
    const ping = []
    const loss = {}

    if (series !== "ping") {
      const baseDiskRatio = 0.14 + 0.78 * noise(n.id, 10)
      for (let ts = since; ts <= until; ts += step) {
        const minutes = ts + step > until ? Math.max(1, Math.floor((until - ts) / 60)) : step / 60
        const s = sample(n.id, ts)
        const peak = 1 + 1.8 * noise(n.id, ts, 11)
        const ageDays = Math.max(0, (now - ts) / 86400)
        const diskRatio = Math.max(0.05, baseDiskRatio - Math.min(0.18, ageDays * 0.0004))
        metrics.push({
          ts,
          minutes,
          cpu: s.cpu,
          cpu_max: +Math.min(100, s.cpu * peak).toFixed(2),
          cpu_steal: s.cpu_steal,
          mem_used: Math.round(memTotal * (0.3 + 0.22 * noise(n.id, ts, 12))),
          disk_used: Math.round(diskTotal * diskRatio),
          disk_read: s.disk_read,
          disk_write: s.disk_write,
          net_rx: s.rx,
          net_tx: s.tx,
          net_rx_max: Math.round(s.rx * peak),
          net_tx_max: Math.round(s.tx * peak),
          swap_used: Math.round(GiB * (0.08 + 0.04 * noise(n.id, ts, 13))),
          tcp: Math.round(18 + n.id + 4 * noise(n.id, ts, 14)),
          udp: Math.round(4 + 2 * noise(n.id, ts, 15)),
          procs: Math.round(88 + n.id + 4 * noise(n.id, ts, 16)),
          temp: s.temp,
        })
      }
    }

    if (series !== "metrics") {
      for (const task of PROBE_TASKS.slice(0, 4)) {
        const task_id = task.id
        let lost = 0
        let rows = 0
        const baseLat = regionBaseLatency(country, task_id)
        for (let ts = since; ts <= until; ts += step, rows++) {
          const dropChance = noise(n.id, ts, task_id)
          if (dropChance < 0.022) {
            lost++
            ping.push({ ts, task_id, latency: null, loss: 100 })
            continue
          }
          const spike = dropChance > 0.988 ? 160 + Math.round(180 * noise(n.id, ts, 99)) : 0
          const latency = Math.round(baseLat + 22 * noise(n.id, task_id) + 12 * noise(n.id, ts, task_id, 1) + spike)
          const spread = Math.round(3 + 14 * noise(n.id, ts, task_id, 2))
          const partialLoss = dropChance < 0.05 ? Math.round(10 + 35 * noise(n.id, ts, 71)) : 0
          const row = { ts, task_id, latency }
          if (partialLoss > 0) row.loss = partialLoss
          if (step > 60) row.band = [Math.max(2, latency - spread), latency + spread]
          ping.push(row)
        }
        if (lost) loss[task_id] = +((100 * lost) / rows).toFixed(2)
      }
    }

    const probes =
      series === "metrics"
        ? {}
        : Object.fromEntries(PROBE_TASKS.slice(0, 4).map((t) => [t.id, t.name]))

    return { metrics, ping, step, probes, loss }
  }

  // ---- v3.0 Live SVG Status Badges ----

  function renderBadgeSvg(leftText, rightText, dotColor, isDark) {
    const bgLeft = isDark ? "#161b26" : "#f1f5f9"
    const bgRight = isDark ? "#0d1117" : "#ffffff"
    const border = isDark ? "#2d3748" : "#cbd5e1"
    const fgLeft = isDark ? "#e2e8f0" : "#1e293b"
    const fgRight = isDark ? "#94a3b8" : "#475569"
    const lw = Math.max(90, leftText.length * 8.2 + 28)
    const rw = Math.max(160, rightText.length * 7.1 + 24)
    const w = Math.round(lw + rw)
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="32" viewBox="0 0 ${w} 32">
  <rect x="0.5" y="0.5" width="${w - 1}" height="31" rx="7" fill="${bgRight}" stroke="${border}"/>
  <path d="M8 0.5H${lw}V31.5H8A7.5 7.5 0 0 1 0.5 24V8A7.5 7.5 0 0 1 8 0.5Z" fill="${bgLeft}"/>
  <circle cx="14" cy="16" r="4" fill="${dotColor}"/>
  <text x="24" y="20" fill="${fgLeft}" font-family="system-ui,-apple-system,sans-serif" font-size="12" font-weight="600">${escXml(leftText)}</text>
  <text x="${lw + 12}" y="20" fill="${fgRight}" font-family="ui-monospace,SFMono-Regular,monospace" font-size="11.5" font-weight="500">${escXml(rightText)}</text>
</svg>`
  }

  function summaryBadge(url) {
    const isDark = url.searchParams.get("theme") !== "light"
    const label = url.searchParams.get("label") || "Aurora Fleet"
    const snap = snapshot().nodes
    const online = snap.filter((n) => n.online)
    const slaList = snap.filter((n) => typeof n.sla_30d === "number")
    const avgSla = slaList.length ? (slaList.reduce((a, b) => a + b.sla_30d, 0) / slaList.length).toFixed(2) : "99.9"
    const rx = online.reduce((a, n) => a + (n.metrics?.net_rx || 0), 0)
    const tx = online.reduce((a, n) => a + (n.metrics?.net_tx || 0), 0)
    const right = `在线 ${online.length}/${snap.length} · SLA ${avgSla}% · ↓${fmtRate(rx)} ↑${fmtRate(tx)}`
    return {
      status: 200,
      type: "image/svg+xml; charset=utf-8",
      body: renderBadgeSvg(label, right, "#10b981", isDark),
    }
  }

  function nodeBadge(target, url) {
    const isDark = url.searchParams.get("theme") !== "light"
    const now = Math.floor(Date.now() / 1000)
    const n = node(target, now)
    const inMaint = n.mute_until > now
    const dot = inMaint ? "#38bdf8" : n.online ? "#10b981" : "#f43f5e"
    const left = `${n.country ? `[${n.country}] ` : ""}${n.name}`
    const m = n.metrics
    const memPct = m ? ((m.mem_used / m.mem_total) * 100).toFixed(0) : "—"
    const right = inMaint
      ? `维护中 · SLA ${n.sla_30d ?? "—"}%`
      : n.online && m
        ? `在线 · CPU ${m.cpu.toFixed(0)}% · MEM ${memPct}% · SLA ${n.sla_30d ?? "—"}%`
        : `离线 · SLA ${n.sla_30d ?? "—"}%`
    return {
      status: 200,
      type: "image/svg+xml; charset=utf-8",
      body: renderBadgeSvg(left, right, dot, isDark),
    }
  }

  // ---- routing ----

  const json = (body) => ({ status: 200, type: "application/json", body: JSON.stringify(body) })
  const text = (status, body) => ({ status: status, type: "text/plain; charset=utf-8", body })

  function answer(method, url) {
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return null
    const path = url.pathname
    if (method.toUpperCase() !== "GET") return text(403, "这是主题预览站，不能修改设置")
    if (path === "/api/me") {
      return json({
        authed: false,
        github: false,
        history_days: HISTORY_DAYS,
        public_page: true,
        site: url.origin,
        site_name: "Aurora Flagship v3.0 · 预览站",
        totp_enabled: true,
        passkey_enabled: true,
        oidc_enabled: false,
        oidc_name: "",
      })
    }
    if (path === "/api/nodes") return json(snapshot())
    if (path === "/api/latency-matrix") return json(latencyMatrix(url))
    if (path === "/api/badge/summary.svg") return summaryBadge(url)
    const bm = /^\/api\/badge\/node\/(\d+)\.svg$/.exec(path)
    if (bm) {
      const t = NODES.find((x) => x.id === +bm[1])
      return t ? nodeBadge(t, url) : text(404, "节点不存在")
    }
    if (path === "/api/ws") return text(426, "需要 WebSocket")
    const m = /^\/api\/nodes\/(\d+)\/metrics$/.exec(path)
    const target = m && NODES.find((n) => n.id === +m[1])
    if (target) return json(history(target, url))
    if (/^\/api\/themes\/[^/]+\/config$/.test(path)) {
      return json({
        show_summary: true,
        default_view: "grid",
        show_billing: true,
        target_currency: "CNY",
        notice: "Lee-probe v3.0 旗舰升级：新增全球脉冲世界地图、一键生成 2x 超清剩余价值出鸡海报、GPU / Docker 容器 / S.M.A.R.T. 硬盘寿命全景监控！",
      })
    }
    return text(404, "主题预览站没有这个接口")
  }

  const resolve = (url) => new URL(url, document.baseURI)

  const nativeFetch = window.fetch
  window.fetch = function fetch(input, init) {
    let a = null
    try {
      const request = input instanceof Request ? input : null
      a = answer(init?.method ?? request?.method ?? "GET", resolve(request ? request.url : String(input)))
    } catch {}
    if (!a) return nativeFetch.call(this, input, init)
    return Promise.resolve(new Response(a.body, { status: a.status, headers: { "content-type": a.type } }))
  }

  const NativeXHR = window.XMLHttpRequest
  window.XMLHttpRequest = class XMLHttpRequest extends NativeXHR {
    open(method, url, ...rest) {
      const a = answer(method, resolve(url))
      if (!a) return super.open(method, url, ...rest)
      const blob = URL.createObjectURL(new Blob([a.body], { type: a.type }))
      super.open("GET", blob, ...rest)
      URL.revokeObjectURL(blob)
    }
  }

  // ---- the socket ----

  class PreviewSocket extends EventTarget {
    constructor(url, gzip) {
      super()
      Object.assign(this, {
        url: url.href.replace(/^http/, "ws"),
        readyState: 0,
        binaryType: "blob",
        protocol: "",
        extensions: "",
        bufferedAmount: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
      })
      this._gzip = gzip
      setTimeout(() => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this._emit(new Event("open"))
        this._push()
        this._timer = setInterval(() => this._push(), 2000)
      })
    }
    _emit(event) {
      this.dispatchEvent(event)
      this[`on${event.type}`]?.call(this, event)
    }
    async _push() {
      let data = JSON.stringify(snapshot())
      if (this._gzip) {
        const packed = new Response(new Blob([data]).stream().pipeThrough(new CompressionStream("gzip")))
        data = this.binaryType === "arraybuffer" ? await packed.arrayBuffer() : await packed.blob()
      }
      if (this.readyState === 1) {
        this._emit(new MessageEvent("message", { data, origin: new URL(this.url).origin }))
      }
    }
    send() {
      if (this.readyState === 0) throw new DOMException("Still in CONNECTING state.", "InvalidStateError")
    }
    close(code = 1000, reason = "") {
      if (this.readyState >= 2) return
      this.readyState = 2
      clearInterval(this._timer)
      setTimeout(() => {
        this.readyState = 3
        this._emit(new CloseEvent("close", { code, reason, wasClean: true }))
      })
    }
  }
  for (const [i, name] of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].entries()) {
    PreviewSocket.prototype[name] = i
  }

  window.WebSocket = new Proxy(window.WebSocket, {
    get(Native, key) {
      if (key === Symbol.hasInstance) return (v) => v instanceof PreviewSocket || v instanceof Native
      return Reflect.get(Native, key)
    },
    construct(Native, args, newTarget) {
      const url = resolve(args[0])
      const hub = url.host === location.host && url.pathname === "/api/ws"
      return hub ? new PreviewSocket(url, url.searchParams.has("gzip")) : Reflect.construct(Native, args, newTarget)
    },
  })

  if (/^\/admin(\/|$)/.test(location.pathname)) {
    window.stop()
    document.documentElement.innerHTML =
      "<head><meta charset=utf-8><meta name=viewport content='width=device-width'></head>" +
      "<body style='font:15px/1.6 system-ui,sans-serif;padding:16px'>这是主题预览站，没有后台。把主题装到你自己的 hub 上，再在那里登录。</body>"
  }
})()
