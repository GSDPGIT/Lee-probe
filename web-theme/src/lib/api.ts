import { useEffect, useState } from "preact/hooks"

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
}

export type Node = {
  id: number
  name: string
  sort: number
  public: boolean
  online: boolean
  country: string
  group?: string
  public_remark?: string
  remark?: string
  mute_until?: number
  sla_30d?: number | null
  uptime_bars?: number[] | null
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

export type MetricPoint = {
  ts: number
  minutes?: number
  cpu: number
  cpu_max?: number
  cpu_steal?: number
  mem_used: number
  swap_used?: number
  disk_used: number
  disk_read?: number
  disk_write?: number
  net_rx: number
  net_tx: number
  net_rx_max?: number
  net_tx_max?: number
  tcp?: number
  udp?: number
  procs?: number
  temp?: number
}

export type PingPoint = {
  task_id: number
  ts: number
  latency: number | null
  band?: [number, number]
  loss?: number
}

export type HistoryResponse = {
  metrics: MetricPoint[]
  ping: PingPoint[]
  step?: number
  probes: Record<string, string>
  loss?: Record<string, number>
}

export type MatrixTask = {
  id: number
  name: string
  kind: "tcp" | "http" | "icmp"
  cert_days: number | null
  last_status: number | null
  last_jitter?: number | null
}

export type MatrixCell = {
  latest: number | null
  avg: number | null
  loss: number
  jitter?: number | null
}

export type LatencyMatrixResponse = {
  hours: number
  tasks: MatrixTask[]
  nodes: {
    node_id: number
    cells: Record<string, MatrixCell>
  }[]
}

export type MeResponse = {
  authed: boolean
  github: boolean
  site_name: string
  public_page: boolean
  history_days?: number
  totp_enabled?: boolean
  passkey_enabled?: boolean
  oidc_enabled?: boolean
  oidc_name?: string
}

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

export type StatusPageMeta = {
  id: number
  slug: string
  title: string
  subtitle?: string
  logo_url?: string
  show_hardware: boolean
  show_matrix: boolean
}

export type StatusPageData = {
  page: StatusPageMeta
  fleet_sla_30d?: number | null
  nodes: Node[]
  incidents: Incident[]
  matrix?: LatencyMatrixResponse | null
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

export function isIncidentActive(inc: Incident): boolean {
  if (inc.status === "resolved") return false
  if (inc.resolved_at != null && inc.resolved_at !== 0 && inc.resolved_at !== "") return false
  if (typeof inc.active === "boolean") return inc.active
  return true
}

export function incidentBody(inc: Incident): string {
  return (inc.message ?? inc.body ?? inc.summary ?? "").trim()
}

export function groupsOf(nodes: Pick<Node, "group">[]): string[] {
  return [...new Set(nodes.map((n) => n.group ?? "").filter(Boolean))]
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function failure(res: Response): Promise<ApiError> {
  const text = res.headers.get("content-type")?.startsWith("text/plain") ? (await res.text()).trim() : ""
  return new ApiError(
    res.status,
    text || (res.status >= 500 ? `服务暂时无法访问（HTTP ${res.status}），稍后再试` : `请求被拦截（HTTP ${res.status}），稍后再试`),
  )
}

const TIMEOUT = 20_000
const RETRIES = 6

export async function api<T>(path: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`/api${path}`, { signal: AbortSignal.timeout(TIMEOUT) })
      if (!res.ok) throw await failure(res)
      return await res.json().catch((e) => {
        throw e instanceof SyntaxError ? new ApiError(res.status, "收到的不是状态数据，稍后再试") : e
      })
    } catch (e) {
      if (e instanceof ApiError) throw e
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")
      if (!timedOut || attempt === RETRIES) {
        throw new ApiError(0, "网络连接失败，稍后再试")
      }
    }
  }
}

const KEEP = 60
export const speedHistory = new Map<string | null, { rx: number; tx: number }[]>()

export function sample(nodes: Node[]) {
  const totals = new Map<string | null, { rx: number; tx: number }>()
  for (const n of nodes) {
    for (const key of [null, n.group ?? ""]) {
      const total = totals.get(key) ?? { rx: 0, tx: 0 }
      if (n.online && n.metrics) {
        total.rx += n.metrics.net_rx
        total.tx += n.metrics.net_tx
      }
      totals.set(key, total)
    }
  }
  for (const key of speedHistory.keys()) if (!totals.has(key)) speedHistory.delete(key)
  for (const [key, total] of totals) {
    const series = speedHistory.get(key) ?? []
    series.push(total)
    if (series.length > KEEP) series.shift()
    speedHistory.set(key, series)
  }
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

/**
 * Pure lossless state merge for `/api/ws?delta=1` and legacy full-snapshot frames.
 * - On `snapshot` (or legacy `{ nodes }`), replaces the list with sanitized `safeNodes`.
 * - On `delta`, prunes `removed` IDs and merges each `NodeDelta`:
 *   - If `delta.node` is present, replaces or appends the full `Node` entry.
 *   - Otherwise updates scalar traffic/online fields and merges `delta.fast` into `node.metrics`
 *     while 100% preserving slow arrays (`disks`, `containers`, `gpus`, `smart`, `routes`,
 *     `unlocks`, `services`) as well as `sla_30d` and `uptime_bars`!
 */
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

const WS_QUERY = typeof DecompressionStream === "function" ? "?delta=1&gzip=1" : "?delta=1"

const frameText = (data: string | Blob | ArrayBuffer) => {
  if (typeof data === "string") return Promise.resolve(data)
  const blob = data instanceof Blob ? data : new Blob([data])
  return new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).text()
}

export function useNodes(enabled = true) {
  const [nodes, setNodes] = useState<Node[] | null>(null)
  const [incidents, setIncidents] = useState<Incident[]>([])
  const [error, setError] = useState<string | null>(null)
  const [closed, setClosed] = useState(false)

  useEffect(() => {
    if (!enabled) return
    let socket: WebSocket | null = null
    let poll: ReturnType<typeof setInterval> | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    let silent: ReturnType<typeof setTimeout> | null = null
    let gap = false
    let currentNodes: Node[] | null = null

    const receiveFrame = (frame: unknown) => {
      const merged = applyWsFrame(currentNodes, frame)
      currentNodes = merged.nodes
      if (gap) speedHistory.clear()
      gap = false
      sample(merged.nodes)
      setNodes(merged.nodes)
      if (merged.incidents !== undefined) setIncidents(merged.incidents)
      setError(null)
      setClosed(false)
    }

    let epoch = 0
    const fetchIncidents = () => {
      const started = epoch
      api<{ incidents: Incident[] }>("/incidents")
        .then((d) => {
          if (started === epoch && Array.isArray(d.incidents)) setIncidents(d.incidents)
        })
        .catch(() => {})
    }

    const fetchOnce = () => {
      const started = epoch
      fetchIncidents()
      return api<{ nodes: Node[]; incidents?: Incident[] }>("/nodes")
        .then((d) => {
          if (started === epoch) receiveFrame(d)
        })
        .catch((e: Error) => {
          if (started !== epoch) return
          if (e instanceof ApiError && e.status === 0 && socket?.readyState === WebSocket.OPEN) return
          setError(e.message)
          if (e instanceof ApiError && e.status === 401) setClosed(true)
        })
    }

    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws${WS_QUERY}`

    const connect = () => {
      let opened: WebSocket
      try {
        opened = new WebSocket(url)
      } catch {
        poll ??= setInterval(fetchOnce, 5000)
        return
      }
      socket = opened
      const watch = () => {
        if (silent) clearTimeout(silent)
        silent = setTimeout(() => {
          setError("实时数据流中断，正在重新连接…")
          resume()
        }, 10_000)
      }
      watch()

      let decoded = Promise.resolve()
      opened.onmessage = (event) => {
        decoded = decoded
          .then(async () => {
            const parsed = JSON.parse(await frameText(event.data))
            if (opened.readyState !== WebSocket.OPEN) return
            watch()
            receiveFrame(parsed)
            if (poll) {
              clearInterval(poll)
              poll = null
            }
          })
          .catch((e) => console.warn("live frame dropped:", e))
      }
      opened.onerror = () => opened.close()
      opened.onclose = () => {
        if (silent) clearTimeout(silent)
        poll ??= setInterval(fetchOnce, 5000)
        retry = setTimeout(connect, 5000)
      }
    }

    const pause = () => {
      epoch++
      if (socket) {
        socket.onclose = null
        socket.close()
        socket = null
      }
      if (poll) clearInterval(poll)
      if (retry) clearTimeout(retry)
      if (silent) clearTimeout(silent)
      poll = retry = silent = null
    }

    const resume = () => {
      pause()
      gap = true
      fetchOnce()
      connect()
    }

    const visibility = () => (document.hidden ? pause() : resume())
    document.addEventListener("visibilitychange", visibility)
    resume()

    return () => {
      document.removeEventListener("visibilitychange", visibility)
      pause()
    }
  }, [enabled])

  return { nodes, incidents, error, closed }
}
