// A stand-in hub for theme previews, run in the visitor's browser: loaded first
// in the theme's own page, it answers the public API reads a theme may make from
// deterministic generated data through fetch, XMLHttpRequest and WebSocket.
// Values follow the clock, so a theme polling or listening on the socket sees
// them move. When the hub's public API changes, this file changes with it.

(() => {
  "use strict"

  const HISTORY_DAYS = 365
  const GiB = 1 << 30

  // Deterministic noise in [0, 1) from integers, so a metric at a given second is
  // the same for every request.
  function noise(...xs) {
    let h = 2166136261
    for (const x of xs) h = Math.imul(h ^ (x | 0), 16777619) ^ (h >>> 13)
    return ((h >>> 0) % 100000) / 100000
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
    ["东京 · 软银旗舰", "JP", "亚太主力", "monthly", "CNY", 29.9, 12, "SoftBank | 2.5Gbps · 低延迟", "ok"],
    ["香港 · CMI 直连", "HK", "亚太主力", "quarterly", "HKD", 120, 3, "CMI 优化 | BGP · 即将到期", "ok"],
    ["新加坡 · BGP", "SG", "亚太主力", "yearly", "USD", 49.99, -3, "Equinix SG1 | 三网直连", "offline"],
    ["首尔 · KT 原生", "KR", "亚太主力", "60m", "KRW", 150000, 900, "KT 独享 | 原生解锁", "ok"],
    ["洛杉矶 · CN2 GIA", "US", "北美核心", "yearly", "USD", 39.9, 285, "CN2 GIA | DMIT · 晚高峰零丢包", "ok"],
    ["圣何塞 · 9929", "US", "北美核心", "once", "USD", 120, null, "CUII 9929 | 买断传家宝", "ok"],
    ["达拉斯 · 大盘存储节点", "US", "北美核心", "monthly", "USD", 7, 22, "RAID10 存储 | 10Gbps", "ok"],
    ["法兰克福 · 欧洲互联", "DE", "欧洲互联", "biennial", "EUR", 79, 500, "9929 回程 | DE-CIX", "ok"],
    ["阿姆斯特丹 · 新上架", "NL", "欧洲互联", "semiannual", "EUR", 18, 160, "AMS-IX | 待接入", "fresh"],
    ["伦敦 · 金融专线", "GB", "欧洲互联", "triennial", "GBP", 99, 820, "LINX | 超低抖动", "ok"],
    ["悉尼 · 南太节点", "AU", "", "monthly", "AUD", 8.5, 20, "Telstra 直连", "ok"],
    ["家里 NAS 存储池", "CN", "", "once", "CNY", 0, null, "ZFS 存储池 | 万兆内网", "ok"],
  ]

  const PROBE_TASKS = [
    { id: 1, name: "上海电信", kind: "tcp", cert_days: null, last_status: null },
    { id: 2, name: "北京联通", kind: "tcp", cert_days: null, last_status: null },
    { id: 3, name: "广州移动", kind: "tcp", cert_days: null, last_status: null },
    { id: 4, name: "主站 HTTPS", kind: "http", cert_days: 58, last_status: 200 },
    { id: 5, name: "API 网关", kind: "http", cert_days: 9, last_status: 200 },
  ]

  // Thirty nodes: the seed list, then numbered copies to show a rich fleet.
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
      memTotal: (1 + Math.floor(noise(id, 6) * 15)) * GiB,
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
    const online = state !== "offline"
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

    const metrics =
      state === "ok"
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
          }
        : null

    return {
      id: n.id,
      name: n.name,
      sort: n.id,
      public: true,
      online,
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
      cpu_cores: 1 + (n.id % 8),
      mem_total: memTotal,
      swap_total: GiB,
      disk_total: diskTotal,
      agent_version: "2.0.0",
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
      const cells = {}
      for (const task of PROBE_TASKS) {
        if (state !== "ok") {
          cells[task.id] = { latest: -1, avg: null, loss: 100 }
          continue
        }
        const baseLat = regionBaseLatency(country, task.id)
        const jitter = Math.round(18 * noise(n.id, task.id, nowBucket) - 6)
        const latest = Math.max(4, Math.round(baseLat + jitter + 22 * noise(n.id, task.id)))
        const avg = Math.max(4, Math.round(baseLat + 18 * noise(n.id, task.id)))
        const rawLoss = noise(n.id, task.id, 77)
        const loss = rawLoss > 0.82 ? +((rawLoss - 0.8) * 28).toFixed(1) : 0
        cells[task.id] = { latest, avg, loss }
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
    const until = state === "fresh" ? since - 1 : state === "offline" ? now - OFFLINE_FOR : now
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
          // Inject occasional isolated outlier spikes to showcase Hampel despike filter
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

  // ---- routing ----

  const json = (body) => ({ status: 200, type: "application/json", body: JSON.stringify(body) })
  const text = (status, body) => ({ status, type: "text/plain; charset=utf-8", body })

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
        site_name: "Aurora Flagship · 预览站",
      })
    }
    if (path === "/api/nodes") return json(snapshot())
    if (path === "/api/latency-matrix") return json(latencyMatrix(url))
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
        notice: "欢迎体验新一代 Aurora Flagship 旗舰主题：支持四视图无缝切换、四图十字准星联动与多币种资产剩余价值折算。",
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
