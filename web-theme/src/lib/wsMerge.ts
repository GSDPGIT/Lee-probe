export type DiskMount = {
  mount: string
  fs: string
  total: number
  used: number
}

export type ContainerInfo = {
  name: string
  image?: string
  state: string
  status?: string
  cpu: number
  mem: number
}

export type GpuInfo = {
  name: string
  util: number
  mem_used: number
  mem_total: number
  temp: number
  power_w?: number
}

export type SmartInfo = {
  device: string
  model: string
  health: "ok" | "warn" | "crit" | string
  temp?: number
  wear_pct?: number
  power_hours?: number
}

export type RouteInfo = {
  carrier: "CT" | "CU" | "CM" | "INTL" | string
  detail: string
  line: string
  rtt_ms?: number | null
}

export type ServiceStatus = {
  detail: string
  kind: "systemd" | "proc" | "port" | "win_svc" | string
  name: string
  ok: boolean
  target: string
}

export type UnlockInfo = {
  region: string
  service: "Netflix" | "YouTube" | "ChatGPT" | "Claude" | "Disney+" | "TikTok" | string
  status: "ok" | "org" | "no" | string
}

export type NetDiagState = "port_blocked" | "ip_blocked" | "true_down" | "ok" | ""

export type PveInfo = {
  lxc_running: number
  lxc_total: number
  qemu_running: number
  qemu_total: number
}

export type UpsInfo = {
  status: string
  charge_pct?: number
  runtime_secs?: number
  load_pct?: number
  power_w?: number
}

export type ZfsPool = {
  name: string
  health: string
  size: number
  alloc: number
}

export type Metrics = {
  uptime: number
  cpu: number
  cpu_steal?: number
  cpu_iowait?: number
  load: [number, number, number]
  mem_total: number
  mem_used: number
  mem_cached?: number
  swap_total: number
  swap_used: number
  disk_total: number
  disk_used: number
  disk_read?: number
  disk_write?: number
  disks?: DiskMount[]
  net_rx: number
  net_tx: number
  total_rx: number
  total_tx: number
  month_rx: number
  month_tx: number
  tcp: number
  udp: number
  procs: number
  temp?: number
  oom_kills?: number
  containers_running?: number
  containers_total?: number
  containers?: ContainerInfo[]
  gpus?: GpuInfo[]
  routes?: RouteInfo[]
  services?: ServiceStatus[]
  smart?: SmartInfo[]
  unlocks?: UnlockInfo[]
  ssh_failed?: number
  pve?: PveInfo
  ups?: UpsInfo
  zfs?: ZfsPool[]
}

export type Node = {
  id: number
  name: string
  sort: number
  public: boolean
  online: boolean
  country: string
  ip_rir_country?: string
  group?: string
  public_remark?: string
  remark?: string
  mute_until?: number
  sla_30d?: number | null
  uptime_bars?: number[] | null
  net_diag?: NetDiagState
  rbl_hits?: string[]
  last_seen: number
  last_seen_ago?: number | null
  metrics: Metrics | null
  os: string
  kernel: string
  arch: string
  virt: string
  cpu_name: string
  cpu_cores: number
  mem_total: number
  swap_total: number
  disk_total: number
  agent_version: string
  price: number
  currency: string
  billing_cycle: string
  expires_at: string | null
  expires_in?: number | null
  traffic_limit: number
  traffic_base?: number
  traffic_mode: string
  traffic_reset_day: number
  total_rx: number
  total_tx: number
  month_rx: number
  month_tx: number
  month_used?: number
  month_start: string
  day_rx: number
  day_tx: number
}

export type NodeData = Node

export type Incident = {
  id: number
  title: string
  status: "investigating" | "identified" | "monitoring" | "resolved" | "maintenance" | string
  severity?: "minor" | "major" | "critical" | "maintenance" | "info" | string
  message?: string
  body?: string
  summary?: string
  created_at: number | string
  updated_at?: number | string | null
  resolved_at?: number | string | null
  active?: boolean
}

export type FastMetrics = {
  uptime: number
  cpu: number
  cpu_steal?: number
  cpu_iowait?: number
  load?: [number, number, number]
  mem_used: number
  mem_cached?: number
  net_rx: number
  net_tx: number
  disk_used: number
  disk_read?: number
  disk_write?: number
  swap_used: number
  tcp: number
  udp: number
  procs: number
  temp?: number
  oom_kills?: number
}

export type NodeDelta = {
  id: number
  online: boolean
  last_seen: number
  last_seen_ago?: number | null
  mute_until?: number
  net_diag?: NetDiagState
  rbl_hits?: string[]
  day_rx: number
  day_tx: number
  month_rx: number
  month_tx: number
  month_used?: number
  total_rx: number
  total_tx: number
  fast?: FastMetrics | null
  node?: Node
}

export type WsFrame =
  | { type: "snapshot"; nodes: Node[]; incidents?: Incident[] }
  | { type: "delta"; ts: number; upserts?: NodeDelta[]; removed?: number[]; incidents?: Incident[] }
  | { type?: undefined; nodes: Node[]; incidents?: Incident[] }

export function isStreamFrame(raw: unknown, hasBaseline: boolean): raw is WsFrame {
  if (!raw || typeof raw !== "object") return false
  const frame = raw as Record<string, unknown>
  if (frame.type === "delta") return hasBaseline && Number.isFinite(frame.ts)
  return (frame.type === "snapshot" || frame.type === undefined) && Array.isArray(frame.nodes)
}

export const WS_QUERY = typeof DecompressionStream === "function" ? "?delta=1&gzip=1" : "?delta=1"

export const frameText = (data: string | Blob | ArrayBuffer): Promise<string> => {
  if (typeof data === "string") return Promise.resolve(data)
  const blob = data instanceof Blob ? data : new Blob([data])
  return new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).text()
}

export function safeNodes(nodes: Node[]): Node[] {
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0
  const coreFields = [
    "uptime", "cpu", "mem_total", "mem_used", "swap_total", "swap_used",
    "disk_total", "disk_used", "net_rx", "net_tx", "total_rx", "total_tx",
    "month_rx", "month_tx", "tcp", "udp", "procs",
  ] as const
  return nodes.map((node) => {
    const m = node.metrics
    const valid =
      !m ||
      (coreFields.every((k) => num(m[k])) &&
        Array.isArray(m.load) &&
        m.load.length === 3 &&
        m.load.every(num))
    return valid ? node : { ...node, metrics: null }
  })
}

export function applyWsFrame(
  prevNodes: Node[] | null,
  rawFrame: unknown,
): { nodes: Node[]; incidents?: Incident[] } {
  const frame = (rawFrame && typeof rawFrame === "object" ? rawFrame : {}) as Record<string, unknown>
  const nextIncidents = Array.isArray(frame.incidents) ? (frame.incidents as Incident[]) : undefined

  if (frame.type !== "delta") {
    const rawList = Array.isArray(frame.nodes) ? (frame.nodes as Node[]) : (prevNodes ?? [])
    return { nodes: safeNodes(rawList), incidents: nextIncidents }
  }

  const removed = new Set<number>(Array.isArray(frame.removed) ? (frame.removed as number[]) : [])
  const list = (prevNodes ?? []).filter((n) => !removed.has(n.id))
  const indexById = new Map<number, number>()
  list.forEach((n, idx) => indexById.set(n.id, idx))

  const upserts = Array.isArray(frame.upserts) ? (frame.upserts as NodeDelta[]) : []
  for (const d of upserts) {
    if (!d || typeof d.id !== "number" || removed.has(d.id)) continue
    const existingIdx = indexById.get(d.id)

    if (d.node && typeof d.node === "object") {
      const clean = safeNodes([d.node])[0]
      if (existingIdx !== undefined) {
        list[existingIdx] = clean
      } else {
        indexById.set(clean.id, list.length)
        list.push(clean)
      }
      continue
    }

    if (existingIdx === undefined) continue
    const prev = list[existingIdx]

    let nextMetrics: Metrics | null
    if (!d.online || d.fast === null) {
      nextMetrics = null
    } else if (d.fast && typeof d.fast === "object") {
      const baseMetrics: Metrics = prev.metrics ?? {
        uptime: 0,
        cpu: 0,
        load: [0, 0, 0],
        mem_total: prev.mem_total,
        mem_used: 0,
        swap_total: prev.swap_total,
        swap_used: 0,
        disk_total: prev.disk_total,
        disk_used: 0,
        net_rx: 0,
        net_tx: 0,
        total_rx: d.total_rx ?? prev.total_rx,
        total_tx: d.total_tx ?? prev.total_tx,
        month_rx: d.month_rx ?? prev.month_rx,
        month_tx: d.month_tx ?? prev.month_tx,
        tcp: 0,
        udp: 0,
        procs: 0,
      }
      nextMetrics = {
        ...baseMetrics,
        ...d.fast,
        load:
          Array.isArray(d.fast.load) && d.fast.load.length === 3
            ? d.fast.load
            : baseMetrics.load,
        mem_total: baseMetrics.mem_total || prev.mem_total,
        swap_total: baseMetrics.swap_total ?? prev.swap_total,
        disk_total: baseMetrics.disk_total || prev.disk_total,
        total_rx: d.total_rx ?? baseMetrics.total_rx,
        total_tx: d.total_tx ?? baseMetrics.total_tx,
        month_rx: d.month_rx ?? baseMetrics.month_rx,
        month_tx: d.month_tx ?? baseMetrics.month_tx,
      }
    } else {
      nextMetrics = prev.metrics
    }

    const updated: Node = {
      ...prev,
      online: d.online,
      last_seen: d.last_seen ?? prev.last_seen,
      last_seen_ago: d.last_seen_ago !== undefined ? d.last_seen_ago : prev.last_seen_ago,
      mute_until: d.mute_until !== undefined ? d.mute_until : prev.mute_until,
      net_diag: d.net_diag !== undefined ? d.net_diag : prev.net_diag,
      rbl_hits: d.rbl_hits !== undefined ? d.rbl_hits : prev.rbl_hits,
      day_rx: d.day_rx ?? prev.day_rx,
      day_tx: d.day_tx ?? prev.day_tx,
      month_rx: d.month_rx ?? prev.month_rx,
      month_tx: d.month_tx ?? prev.month_tx,
      month_used: d.month_used !== undefined ? d.month_used : prev.month_used,
      total_rx: d.total_rx ?? prev.total_rx,
      total_tx: d.total_tx ?? prev.total_tx,
      metrics: nextMetrics,
    }
    list[existingIdx] = safeNodes([updated])[0]
  }

  return { nodes: list, incidents: nextIncidents }
}
