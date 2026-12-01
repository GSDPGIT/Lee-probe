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
  containers_running?: number
  containers_total?: number
  containers?: ContainerInfo[]
  gpus?: GpuInfo[]
  smart?: SmartInfo[]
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

const GZIP = typeof DecompressionStream === "function" ? "?gzip" : ""

const frameText = (data: string | Blob) =>
  typeof data === "string"
    ? Promise.resolve(data)
    : new Response(data.stream().pipeThrough(new DecompressionStream("gzip"))).text()

export function useNodes() {
  const [nodes, setNodes] = useState<Node[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [closed, setClosed] = useState(false)

  useEffect(() => {
    let socket: WebSocket | null = null
    let poll: ReturnType<typeof setInterval> | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    let silent: ReturnType<typeof setTimeout> | null = null
    let gap = false

    const receive = (list: Node[]) => {
      const safe = safeNodes(list)
      if (gap) speedHistory.clear()
      gap = false
      sample(safe)
      setNodes(safe)
      setError(null)
      setClosed(false)
    }

    let epoch = 0
    const fetchOnce = () => {
      const started = epoch
      return api<{ nodes: Node[] }>("/nodes")
        .then((d) => {
          if (started === epoch) receive(d.nodes)
        })
        .catch((e: Error) => {
          if (started !== epoch) return
          if (e instanceof ApiError && e.status === 0 && socket?.readyState === WebSocket.OPEN) return
          setError(e.message)
          if (e instanceof ApiError && e.status === 401) setClosed(true)
        })
    }

    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws${GZIP}`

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
            receive(parsed.nodes)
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
  }, [])

  return { nodes, error, closed }
}
