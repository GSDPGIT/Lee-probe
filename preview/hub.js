// A stand-in hub for theme previews, run in the visitor's browser: loaded first
// in the theme's own page, it answers the public API reads a theme may make from
// deterministic generated data through fetch, XMLHttpRequest and WebSocket.
// Values follow the clock, so a theme polling or listening on the socket sees
// them move. Updated for Lee-probe v5.2.0 (Web Worker Delta WS, i18n, Wallpaper
// Workshop, PWA/WebPush, Homelab PVE/UPS/ZFS, NetDiag/RBL & SSH Shield).

(() => {
  "use strict"

  window.__LP_PREVIEW_HUB__ = true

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

    // v4.0 Carrier Return-Route Fingerprints (`routes`)
    if (id === 1) {
      extras.routes = [
        { carrier: "CT", detail: "221.111.* SoftBank Direct", line: "SoftBank", rtt_ms: 46 },
        { carrier: "CU", detail: "221.111.* SoftBank Direct", line: "SoftBank", rtt_ms: 51 },
        { carrier: "CM", detail: "223.120.* HK-TYO CMI", line: "CMI", rtt_ms: 58 },
      ]
    } else if (id === 2) {
      extras.routes = [
        { carrier: "CT", detail: "223.120.* CMI Direct", line: "CMI", rtt_ms: 32 },
        { carrier: "CU", detail: "219.158.* AS4837 Direct", line: "4837", rtt_ms: 38 },
        { carrier: "CM", detail: "223.120.* AS58453 Direct", line: "CMI", rtt_ms: 19 },
      ]
    } else if (id === 4) {
      extras.routes = [
        { carrier: "CT", detail: "112.174.* KT Kornet", line: "KT Direct", rtt_ms: 44 },
        { carrier: "CU", detail: "218.105.* AS9929", line: "9929", rtt_ms: 49 },
      ]
    } else if (id === 5 || id === 17) {
      extras.routes = [
        { carrier: "CT", detail: "59.43.* AS4809 Direct", line: "CN2 GIA", rtt_ms: 132 },
        { carrier: "CU", detail: "218.105.* AS9929 Direct", line: "9929", rtt_ms: 139 },
        { carrier: "CM", detail: "223.120.* AS58807 Direct", line: "CMIN2", rtt_ms: 144 },
      ]
    } else if (id === 6 || id === 10) {
      extras.routes = [
        { carrier: "CT", detail: "59.43.* AS4809 Direct", line: id === 10 ? "CN2 GIA" : "9929", rtt_ms: id === 10 ? 158 : 141 },
        { carrier: "CU", detail: "218.105.* AS9929 Direct", line: "9929", rtt_ms: id === 10 ? 162 : 136 },
        { carrier: "CM", detail: "223.120.* AS58807", line: "CMIN2", rtt_ms: id === 10 ? 168 : 151 },
      ]
    }

    // v4.0 Streaming & AI Unlocks (`unlocks`)
    if (id === 1) {
      extras.unlocks = [
        { region: "JP", service: "Netflix", status: "ok" },
        { region: "JP", service: "ChatGPT", status: "ok" },
        { region: "JP", service: "Claude", status: "ok" },
        { region: "JP", service: "Disney+", status: "ok" },
        { region: "JP", service: "YouTube", status: "ok" },
        { region: "JP", service: "TikTok", status: "ok" },
      ]
    } else if (id === 2) {
      extras.unlocks = [
        { region: "HK", service: "Netflix", status: "org" },
        { region: "HK", service: "Disney+", status: "ok" },
        { region: "HK", service: "YouTube", status: "ok" },
        { region: "", service: "ChatGPT", status: "no" },
      ]
    } else if (id === 4) {
      extras.unlocks = [
        { region: "KR", service: "Netflix", status: "ok" },
        { region: "KR", service: "ChatGPT", status: "ok" },
        { region: "KR", service: "Claude", status: "ok" },
        { region: "KR", service: "YouTube", status: "ok" },
      ]
    } else if (id === 5 || id === 6 || id === 10) {
      const reg = id === 10 ? "GB" : "US"
      extras.unlocks = [
        { region: reg, service: "Netflix", status: "ok" },
        { region: reg, service: "ChatGPT", status: "ok" },
        { region: reg, service: "Claude", status: "ok" },
        { region: reg, service: "Disney+", status: id === 6 ? "org" : "ok" },
        { region: reg, service: "YouTube", status: "ok" },
        { region: reg, service: "TikTok", status: "ok" },
      ]
    }

    // v4.0 Watched Services (`services`) & Kernel OOM Kills (`oom_kills`)
    if (id === 1) {
      extras.oom_kills = 0
      extras.services = [
        { detail: "active", kind: "systemd", name: "vllm", ok: true, target: "systemd:vllm" },
        { detail: "active", kind: "systemd", name: "caddy", ok: true, target: "systemd:caddy" },
        { detail: "listening", kind: "port", name: "443", ok: true, target: "port:443" },
      ]
    } else if (id === 2 || id === 5) {
      extras.oom_kills = 0
      extras.services = [
        { detail: "active", kind: "systemd", name: "nginx", ok: true, target: "systemd:nginx" },
        { detail: "running", kind: "proc", name: "xray", ok: true, target: "proc:xray" },
        { detail: "listening", kind: "port", name: "443", ok: true, target: "port:443" },
      ]
    } else if (id === 7) {
      extras.oom_kills = 2
      extras.services = [
        { detail: "active", kind: "systemd", name: "docker", ok: true, target: "systemd:docker" },
        { detail: "running", kind: "proc", name: "nvidia-persistenced", ok: true, target: "proc:nvidia-persistenced" },
        { detail: "closed", kind: "port", name: "9100", ok: false, target: "port:9100" },
      ]
    } else if (id === 10) {
      extras.oom_kills = 0
      extras.services = [
        { detail: "active", kind: "systemd", name: "haproxy", ok: true, target: "systemd:haproxy" },
        { detail: "active", kind: "systemd", name: "keepalived", ok: true, target: "systemd:keepalived" },
      ]
    }

    // SSH Brute-Force Audit (`ssh_failed`) & Homelab Deep Telemetry (`pve`, `ups`, `zfs`)
    // Strict UI Iron Rule #1: ordinary cloud VPS nodes omit all of these!
    if (id === 2) {
      extras.ssh_failed = 386
    } else if (id === 12) {
      extras.ssh_failed = 1428
      extras.pve = { lxc_running: 6, lxc_total: 7, qemu_running: 2, qemu_total: 2 }
      extras.ups = { charge_pct: 100, load_pct: 22, power_w: 96, runtime_secs: 2640, status: "OL" }
      extras.zfs = [
        { alloc: Math.round(3.4 * 1024 * GiB), health: "ONLINE", name: "tank", size: 8 * 1024 * GiB },
        { alloc: 620 * GiB, health: "ONLINE", name: "nvme-vm", size: 1024 * GiB },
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
      ...(n.id === 2 ? { net_diag: "port_blocked", rbl_hits: ["bl.spamcop.net"] } : {}),
      ...(n.id === 3 ? { net_diag: "ip_blocked" } : {}),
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
      agent_version: "5.2.0",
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

  function buildIncidents(now) {
    return [
      {
        id: 2,
        title: "法兰克福可用区 (DE-CIX) 9929 回程路由演练观察",
        status: "monitoring",
        severity: "maintenance",
        message: "法兰克福节点正在执行例行 BGP / 9929 回程收敛优化演练，亚太与北美主力可用区流量零受影响。",
        created_at: now - 2400,
        updated_at: now - 480,
        resolved_at: null,
      },
      {
        id: 1,
        title: "新加坡 Equinix SG1 上游海缆波分倒换已恢复",
        status: "resolved",
        severity: "minor",
        message: "上游运营商已完成主备波分路由倒换，跨洲往返延迟与丢包率均已恢复基线水平。",
        created_at: now - 4 * 86400,
        updated_at: now - 4 * 86400 + 1950,
        resolved_at: now - 4 * 86400 + 1950,
      },
    ]
  }

  function stripNodeHardware(n) {
    const m = n.metrics
      ? {
          ...n.metrics,
          containers: undefined,
          containers_running: undefined,
          containers_total: undefined,
          gpus: undefined,
          smart: undefined,
          disks: undefined,
          pve: undefined,
          ups: undefined,
          zfs: undefined,
          ssh_failed: undefined,
        }
      : null
    return {
      ...n,
      rbl_hits: undefined,
      price: 0,
      currency: "",
      expires_at: null,
      expires_in: null,
      billing_months: 0,
      cpu_name: "",
      os: "",
      kernel: "",
      virt: "",
      metrics: m,
    }
  }

  function buildStatusPage(slug, url) {
    const now = Math.floor(Date.now() / 1000)
    const showHardware = slug === "hw-lab" || url.searchParams.get("hw") === "1"
    const rawNodes = NODES.slice(0, 10).map((n) => node(n, now))
    const nodes = showHardware ? rawNodes : rawNodes.map(stripNodeHardware)
    const slaVals = nodes.filter((n) => typeof n.sla_30d === "number")
    const fleet_sla_30d = slaVals.length
      ? +(slaVals.reduce((a, b) => a + b.sla_30d, 0) / slaVals.length).toFixed(2)
      : 99.96
    const fullMatrix = latencyMatrix(url)
    const allowedIds = new Set(nodes.map((n) => n.id))
    const matrix = {
      ...fullMatrix,
      nodes: fullMatrix.nodes.filter((r) => allowedIds.has(r.node_id)),
    }
    return {
      page: {
        id: 1,
        slug,
        title: slug === "prod-cloud" ? "Aurora Cloud 全球核心基础设施状态" : `Aurora Status · ${slug}`,
        subtitle: "核心生产可用区 SLA、三网连通性与实时服务事件追踪",
        logo_url: "",
        show_hardware: showHardware,
        show_matrix: true,
      },
      fleet_sla_30d,
      nodes,
      incidents: buildIncidents(now),
      matrix,
    }
  }

  function buildStatusPageRss(slug, url) {
    const sp = buildStatusPage(slug, url)
    const pageUrl = `${url.origin}/s/${encodeURIComponent(slug)}`
    const items = sp.incidents
      .map(
        (inc) => `    <item>
      <guid isPermaLink="false">${escXml(slug)}-incident-${inc.id}</guid>
      <title>[${escXml(inc.status.toUpperCase())}] ${escXml(inc.title)}</title>
      <link>${escXml(pageUrl)}</link>
      <pubDate>${new Date(inc.created_at * 1000).toUTCString()}</pubDate>
      <description>${escXml(inc.message || "")}</description>
    </item>`,
      )
      .join("\n")
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escXml(sp.page.title)}</title>
    <link>${escXml(pageUrl)}</link>
    <description>${escXml(sp.page.subtitle || "Service Status RSS Feed")}</description>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items}
  </channel>
</rss>`
    return { status: 200, type: "application/rss+xml; charset=utf-8", body: xml }
  }

  const snapshot = () => {
    const now = Math.floor(Date.now() / 1000)
    return { admin: false, nodes: NODES.map((n) => node(n, now)), incidents: buildIncidents(now) }
  }

  function deltaFrame(includeFullNode) {
    const now = Math.floor(Date.now() / 1000)
    const upserts = NODES.map((n) => {
      const full = node(n, now)
      if (includeFullNode) {
        return {
          id: full.id,
          online: full.online,
          last_seen: full.last_seen,
          last_seen_ago: full.last_seen_ago,
          mute_until: full.mute_until,
          day_rx: full.day_rx,
          day_tx: full.day_tx,
          month_rx: full.month_rx,
          month_tx: full.month_tx,
          month_used: full.month_used,
          total_rx: full.total_rx,
          total_tx: full.total_tx,
          node: full,
        }
      }
      const m = full.metrics
      return {
        id: full.id,
        online: full.online,
        last_seen: full.last_seen,
        last_seen_ago: full.last_seen_ago,
        mute_until: full.mute_until,
        day_rx: full.day_rx,
        day_tx: full.day_tx,
        month_rx: full.month_rx,
        month_tx: full.month_tx,
        month_used: full.month_used,
        total_rx: full.total_rx,
        total_tx: full.total_tx,
        fast: m
          ? {
              uptime: m.uptime,
              cpu: m.cpu,
              cpu_steal: m.cpu_steal,
              cpu_iowait: m.cpu_iowait,
              load: m.load,
              mem_used: m.mem_used,
              mem_cached: m.mem_cached,
              net_rx: m.net_rx,
              net_tx: m.net_tx,
              disk_used: m.disk_used,
              disk_read: m.disk_read,
              disk_write: m.disk_write,
              swap_used: m.swap_used,
              tcp: m.tcp,
              udp: m.udp,
              procs: m.procs,
              temp: m.temp,
              oom_kills: m.oom_kills,
            }
          : null,
      }
    })
    return { type: "delta", ts: now, upserts, removed: [] }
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

    const probe_meta =
      series === "metrics"
        ? {}
        : Object.fromEntries(
            PROBE_TASKS.slice(0, 4).map((t) => [
              String(t.id),
              {
                kind: t.kind,
                chain:
                  t.id === 4
                    ? "完整线路从节点发起，经核心骨干网探测主站 HTTPS 与 OpenAI API，每 60 秒采样并校验状态码。"
                    : "",
                interval: 60,
                card_pin: t.id === 4,
              },
            ]),
          )

    return { metrics, ping, step, probes, probe_meta, loss }
  }

  function buildFocusProbes(limit) {
    const now = Math.floor(Date.now() / 1000)
    const nBars = Math.max(12, Math.min(60, limit || 24))
    const makeBars = (seedId, baseMs) =>
      Array.from({ length: nBars }, (_, i) => {
        const ts = now - (nBars - 1 - i) * 60
        const ok = noise(seedId, 401, i) > 0.04
        const ms = ok ? Math.round(baseMs + (noise(seedId, 402, i) - 0.5) * baseMs * 0.25) : null
        return { ts, ms, ok }
      })
    const b1 = makeBars(1, 215)
    const b2 = makeBars(2, 48)
    const calc = (bars) => {
      const okBars = bars.filter((b) => b.ok && b.ms != null)
      const latest_ms = okBars.length ? okBars[okBars.length - 1].ms : null
      const fail_rate = +(((bars.length - okBars.length) * 100) / Math.max(1, bars.length)).toFixed(1)
      return { latest_ms, fail_rate }
    }
    return {
      probes: {
        "1": {
          source: "ping",
          task_id: 4,
          name: "OpenAI 响应",
          kind: "http",
          chain: "东京软银 → 核心落地 → OpenAI API HTTPS 探测",
          interval: 60,
          ...calc(b1),
          bars: b1,
        },
        "2": {
          source: "ping",
          task_id: 4,
          name: "主站 HTTPS",
          kind: "http",
          chain: "香港 CMI → 主站 HTTPS TLS 探测",
          interval: 60,
          ...calc(b2),
          bars: b2,
        },
      },
    }
  }

  function buildPushSamples(monId, count, stepSec, baseMs) {
    const now = Math.floor(Date.now() / 1000)
    const samples = []
    for (let i = 0; i < count; i++) {
      const ts = now - (count - 1 - i) * stepSec
      const ok = noise(monId, 501, Math.floor(ts / stepSec)) > 0.03
      const ping_ms = ok ? Math.round(baseMs + (noise(monId, 502, i) - 0.5) * baseMs * 0.35) : null
      samples.push({ ts, ok, ping_ms, msg: ok ? "HTTP 200 OK" : "TLS handshake timeout" })
    }
    return samples
  }

  function buildPublicPushMonitors() {
    const now = Math.floor(Date.now() / 1000)
    const s1 = buildPushSamples(1, 60, 60, 185)
    const s2 = buildPushSamples(2, 60, 60, 268)
    const summarize = (samples) => {
      const valid = samples.filter((s) => s.ok && s.ping_ms != null).map((s) => s.ping_ms).sort((a, b) => a - b)
      const fail = samples.filter((s) => !s.ok).length
      return {
        fail_rate_1h: +((fail * 100) / Math.max(1, samples.length)).toFixed(1),
        avg_ms_1h: valid.length ? Math.round(valid.reduce((a, b) => a + b, 0) / valid.length) : null,
        p99_ms_1h: valid.length ? valid[Math.min(valid.length - 1, Math.ceil(valid.length * 0.99) - 1)] : null,
      }
    }
    return {
      monitors: [
        {
          id: 1,
          name: "SNI/TLS 握手",
          group_name: "",
          node_id: null,
          chain: "家庭软路由 → 入口 SNI/TLS 1.3 + HTTP/2 探测",
          interval_secs: 60,
          grace_secs: 60,
          last_push_at: now - 15,
          last_status: "ok",
          last_ping_ms: 42,
          last_msg: "SNI/TLS 1.3 + HTTP2 正常",
          stale: false,
          alert_after: 3,
          ...summarize(s1),
          samples: s1,
          bars: s1,
        },
        {
          id: 2,
          name: "家庭→东京→OpenAI",
          group_name: "亚太主力",
          node_id: 1,
          chain: "家中 Debian → 东京软银 Reality → WireGuard → OpenAI API",
          interval_secs: 60,
          grace_secs: 60,
          last_push_at: now - 12,
          last_status: "ok",
          last_ping_ms: s2[s2.length - 1]?.ping_ms ?? 265,
          last_msg: "HTTPS 200 出口校验通过",
          stale: false,
          alert_after: 3,
          ...summarize(s2),
          samples: s2,
          bars: s2,
        },
        {
          id: 3,
          name: "家庭→洛杉矶备用",
          group_name: "北美核心",
          node_id: 5,
          chain: "家中 Debian → 洛杉矶 CN2 GIA 备用隧道",
          interval_secs: 60,
          grace_secs: 60,
          last_push_at: now - 240,
          last_status: "ok",
          last_ping_ms: 176,
          last_msg: "上次心跳已超时",
          stale: true,
          alert_after: 3,
          fail_rate_1h: 0,
          avg_ms_1h: 176,
          p99_ms_1h: 192,
          samples: buildPushSamples(3, 40, 60, 176),
          bars: buildPushSamples(3, 40, 60, 176),
        },
      ],
    }
  }

  function buildPushHistory(id, hours) {
    const mons = buildPublicPushMonitors().monitors
    const mon = mons.find((m) => m.id === id)
    if (!mon) return null
    const h = Math.max(1, Math.min(168, hours || 24))
    const stepSec = h <= 6 ? 60 : h <= 24 ? 300 : 1800
    const count = Math.min(360, Math.max(24, Math.floor((h * 3600) / stepSec)))
    const samples = buildPushSamples(id, count, stepSec, id === 2 ? 268 : 176)
    const valid = samples.filter((s) => s.ok && s.ping_ms != null).map((s) => s.ping_ms).sort((a, b) => a - b)
    const fail = samples.filter((s) => !s.ok).length
    return {
      monitor: mon,
      hours: h,
      stats: {
        count: samples.length,
        latest_ms: valid.length ? valid[valid.length - 1] : null,
        avg_ms: valid.length ? Math.round(valid.reduce((a, b) => a + b, 0) / valid.length) : null,
        p99_ms: valid.length ? valid[Math.min(valid.length - 1, Math.ceil(valid.length * 0.99) - 1)] : null,
        min_ms: valid.length ? valid[0] : null,
        max_ms: valid.length ? valid[valid.length - 1] : null,
        fail_rate: +((fail * 100) / Math.max(1, samples.length)).toFixed(1),
      },
      samples,
    }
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
    if (url.origin !== location.origin) return null
    const path = url.pathname
    const upper = method.toUpperCase()

    if (upper === "GET" && path === "/manifest.webmanifest") {
      return {
        status: 200,
        type: "application/manifest+json; charset=utf-8",
        body: JSON.stringify({
          name: "Aurora Monitor",
          short_name: "Monitor",
          start_url: "/",
          display: "standalone",
          background_color: "#0b0f19",
          theme_color: "#2563eb",
          icons: [{ src: "/favicon.svg", sizes: "any", type: "image/svg+xml" }],
        }),
      }
    }
    if (upper === "GET" && path === "/sw.js") {
      return {
        status: 200,
        type: "application/javascript; charset=utf-8",
        body: "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));",
      }
    }

    if (!path.startsWith("/api/")) return null

    if (upper === "POST" && (/^\/api\/status-pages\/([a-z0-9-]+)\/subscribe$/i.test(path) || path === "/api/webpush/subscribe")) {
      return json({ ok: true })
    }

    if (upper !== "GET") return text(403, "这是主题预览站，不能修改设置")
    if (path === "/api/webpush/vapid-public-key") {
      return json({
        public_key: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
      })
    }
    if (path === "/api/me") {
      return json({
        authed: false,
        github: false,
        history_days: HISTORY_DAYS,
        public_page: true,
        site: url.origin,
        site_name: "Aurora Flagship · 预览站",
        totp_enabled: true,
        passkey_enabled: true,
        oidc_enabled: false,
        oidc_name: "",
      })
    }
    if (path === "/api/nodes") return json(snapshot())
    if (path === "/api/nodes/focus-probes") return json(buildFocusProbes(+(url.searchParams.get("limit") || 24)))
    if (path === "/api/push-monitors/public") return json(buildPublicPushMonitors())
    const pmHist = /^\/api\/push-monitors\/(\d+)\/history$/.exec(path)
    if (pmHist) {
      const data = buildPushHistory(+pmHist[1], +(url.searchParams.get("hours") || 24))
      return data ? json(data) : text(404, "被动心跳监控不存在")
    }
    if (path === "/api/rates") {
      return json({
        base: "USD",
        updated_at: Math.floor(Date.now() / 1000) - 1800,
        source: "live",
        rates: { USD: 1.0, CNY: 7.24, EUR: 0.922, HKD: 7.78, JPY: 153.6, GBP: 0.788 },
      })
    }
    if (path === "/api/incidents") return json({ incidents: buildIncidents(Math.floor(Date.now() / 1000)) })
    const spRss = /^\/api\/status-pages\/([a-z0-9-]+)\/rss\.xml$/i.exec(path)
    if (spRss) return buildStatusPageRss(spRss[1], url)
    const spJson = /^\/api\/status-pages\/([a-z0-9-]+)$/i.exec(path)
    if (spJson) return json(buildStatusPage(spJson[1], url))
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
        wallpaper_url: "",
        wallpaper_blur: 16,
        card_opacity: 0.82,
        notice: "Lee-probe v5.2.0 旗舰预览：支持 Web Worker 独立流解码、三语动态切换 (中/EN/JP)、毛玻璃壁纸工坊、Homelab 宿主机深采 (PVE/UPS/ZFS)、跨境网络诊断/RBL 信誉与状态页故障通知订阅！",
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
    constructor(url, gzip, deltaMode) {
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
      this._delta = deltaMode
      this._tick = 0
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
      let payload
      if (this._delta) {
        if (this._tick === 0) {
          const snap = snapshot()
          payload = { type: "snapshot", nodes: snap.nodes, incidents: snap.incidents }
        } else {
          payload = deltaFrame(this._tick % 15 === 0)
        }
        this._tick++
      } else {
        payload = snapshot()
      }
      let data = JSON.stringify(payload)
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
      return hub
        ? new PreviewSocket(url, url.searchParams.has("gzip"), url.searchParams.get("delta") === "1")
        : Reflect.construct(Native, args, newTarget)
    },
  })

  if (/^\/admin(\/|$)/.test(location.pathname)) {
    window.stop()
    document.documentElement.innerHTML =
      "<head><meta charset=utf-8><meta name=viewport content='width=device-width'></head>" +
      "<body style='font:15px/1.6 system-ui,sans-serif;padding:16px'>这是主题预览站，没有后台。把主题装到你自己的 hub 上，再在那里登录。</body>"
  }
})()
