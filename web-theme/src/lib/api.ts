import { useCallback, useEffect, useRef, useState } from "preact/hooks"
import {
  applyWsFrame,
  frameText,
  isStreamFrame,
  WS_QUERY,
  type Incident,
  type Node,
} from "./wsMerge"
import type { WorkerCmd, WorkerMsg } from "./wsWorker"
import {
  buildDemoFocusProbes,
  buildDemoNodeHistory,
  buildDemoPreviewNodes,
  buildDemoPublicPushMonitors,
  buildDemoPushMonitorHistory,
  isDemoShowcaseHost,
} from "./demoPreviewNodes"

export {
  applyWsFrame,
  safeNodes,
  type ContainerInfo,
  type DiskMount,
  type FastMetrics,
  type GpuInfo,
  type Incident,
  type Metrics,
  type NetDiagState,
  type Node,
  type NodeData,
  type NodeDelta,
  type PveInfo,
  type RouteInfo,
  type ServiceStatus,
  type SmartInfo,
  type UnlockInfo,
  type UpsInfo,
  type WsFrame,
  type ZfsPool,
} from "./wsMerge"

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

export type ProbeMeta = {
  kind: string
  chain: string
  interval: number
  card_pin?: boolean
}

export type HistoryResponse = {
  metrics: MetricPoint[]
  ping: PingPoint[]
  step?: number
  probes: Record<string, string>
  loss?: Record<string, number>
  probe_meta?: Record<string, ProbeMeta>
}

export type FocusProbeBar = {
  ts: number
  ms: number | null
  ok: boolean
}

export type FocusProbeItem = {
  source: "ping"
  task_id: number
  name: string
  kind: string
  chain: string
  interval: number
  latest_ms: number | null
  fail_rate: number
  bars: FocusProbeBar[]
}

export type FocusProbesMap = Record<string, FocusProbeItem[]>

export type PushMonitorSample = {
  ts: number
  ok: boolean
  ping_ms: number | null
  msg: string
}

export type PublicPushMonitor = {
  id: number
  name: string
  group_name: string
  node_id: number | null
  chain: string
  interval_secs: number
  grace_secs: number
  last_push_at: number
  last_status: string
  last_ping_ms: number | null
  last_msg: string
  stale: boolean
  alert_after: number
  fail_rate_1h: number | null
  avg_ms_1h: number | null
  p99_ms_1h: number | null
  samples: PushMonitorSample[]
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

export type StatusPageMeta = {
  id: number
  slug: string
  title: string
  subtitle?: string
  logo_url?: string
  custom_domain?: string
  show_hardware: boolean
  show_matrix: boolean
}

export type StatusPageDomainWatch = {
  id: number
  name: string
  domain: string
  port: number
  cert_days?: number | null
  domain_days?: number | null
  chain_ok?: boolean | null
  dns_ok?: boolean | null
  ok: boolean
  last_check_at?: number
}

export type StatusPageData = {
  page: StatusPageMeta
  fleet_sla_30d?: number | null
  nodes: Node[]
  incidents: Incident[]
  domain_watches?: StatusPageDomainWatch[]
  matrix?: LatencyMatrixResponse | null
}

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
  const ct = res.headers.get("content-type") ?? ""
  let text = ""
  if (ct.startsWith("text/plain")) {
    text = (await res.text()).trim()
  } else if (ct.startsWith("application/json")) {
    const j = await res.json().catch(() => null)
    if (j && typeof j.error === "string") text = j.error.trim()
  }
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

export async function apiPost<T>(path: string, body: unknown): Promise<T> {
  try {
    const res = await fetch(`/api${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT),
    })
    if (!res.ok) throw await failure(res)
    return (await res.json().catch(() => ({}))) as T
  } catch (e) {
    if (e instanceof ApiError) throw e
    throw new ApiError(0, "网络连接失败，稍后再试")
  }
}

type HistoryCacheEntry = { at: number; data: HistoryResponse }
const historyCache = new Map<string, HistoryCacheEntry>()
const historyInFlight = new Map<string, Promise<HistoryResponse>>()
const HISTORY_TTL_MS = 90_000

/** Synchronously reads fresh cached history so hover popovers render charts on frame 0 with zero flicker. */
export function peekNodeHistory(
  nodeId: number,
  hours: number,
  series: "all" | "metrics" | "ping" = "all",
  points = 480,
): HistoryResponse | null {
  const key = `${nodeId}:${hours}:${series}:${points}`
  const hit = historyCache.get(key)
  if (hit && Date.now() - hit.at < HISTORY_TTL_MS) return hit.data
  return null
}

/** Cached & deduplicated per-node history fetcher (90s TTL, max 80 entries) for instant hover & table expansions. */
export async function fetchNodeHistory(
  nodeId: number,
  hours: number,
  series: "all" | "metrics" | "ping" = "all",
  points = 480,
  force = false,
): Promise<HistoryResponse> {
  const key = `${nodeId}:${hours}:${series}:${points}`
  const now = Date.now()
  if (!force) {
    const hit = historyCache.get(key)
    if (hit && now - hit.at < HISTORY_TTL_MS) return hit.data
    const pending = historyInFlight.get(key)
    if (pending) return pending
  }
  const seriesParam = series === "metrics" ? "&series=metrics" : series === "ping" ? "&series=ping" : ""
  const req = api<HistoryResponse>(`/nodes/${nodeId}/metrics?hours=${hours}&points=${points}${seriesParam}`)
    .catch((err) => {
      if (isDemoShowcaseHost()) return buildDemoNodeHistory(nodeId, hours) as HistoryResponse
      throw err
    })
    .then((data) => {
      historyCache.set(key, { at: Date.now(), data })
      if (historyCache.size > 80) {
        const oldest = historyCache.keys().next().value
        if (oldest !== undefined) historyCache.delete(oldest)
      }
      return data
    })
    .finally(() => {
      historyInFlight.delete(key)
    })
  historyInFlight.set(key, req)
  return req
}

export function normalizeFocusProbes(raw: unknown): FocusProbesMap {
  if (!raw || typeof raw !== "object") return {}
  const obj = raw as Record<string, unknown>
  const source =
    obj.probes && typeof obj.probes === "object" && !Array.isArray(obj.probes)
      ? (obj.probes as Record<string, unknown>)
      : obj.nodes && typeof obj.nodes === "object" && !Array.isArray(obj.nodes)
        ? (obj.nodes as Record<string, unknown>)
        : obj
  const out: FocusProbesMap = {}
  for (const [k, v] of Object.entries(source)) {
    if (Array.isArray(v)) {
      out[k] = v as FocusProbeItem[]
    } else if (v && typeof v === "object" && "bars" in (v as Record<string, unknown>)) {
      out[k] = [v as FocusProbeItem]
    }
  }
  return out
}

/** Fetches pinned per-node focus probes for home card micro-bars (`GET /api/nodes/focus-probes`).
 *  Returns `null` on transient network/503 error so callers preserve cached probes. */
export async function fetchFocusProbes(limit = 24): Promise<FocusProbesMap | null> {
  try {
    const raw = await api<Record<string, unknown>>(`/nodes/focus-probes?limit=${limit}`)
    const parsed = normalizeFocusProbes(raw)
    if (Object.keys(parsed).length === 0 && isDemoShowcaseHost()) {
      return buildDemoFocusProbes(limit)
    }
    return parsed
  } catch {
    if (isDemoShowcaseHost()) return buildDemoFocusProbes(limit)
    return null
  }
}

/** Fetches public push monitors for the global key-link strip and node E2E telemetry.
 *  Returns `null` on transient error so callers preserve cached monitors. */
export async function fetchPublicPushMonitors(): Promise<PublicPushMonitor[] | null> {
  try {
    const raw = await api<unknown>("/push-monitors/public")
    let list: PublicPushMonitor[] = []
    if (Array.isArray(raw)) list = raw as PublicPushMonitor[]
    else if (raw && typeof raw === "object") {
      const obj = raw as Record<string, unknown>
      if (Array.isArray(obj.monitors)) list = obj.monitors as PublicPushMonitor[]
      else if (Array.isArray(obj.items)) list = obj.items as PublicPushMonitor[]
    }
    if (list.length === 0 && isDemoShowcaseHost()) return buildDemoPublicPushMonitors()
    return list
  } catch {
    if (isDemoShowcaseHost()) return buildDemoPublicPushMonitors()
    return null
  }
}

/** Fetches historical samples for a specific public push monitor. */
export async function fetchPushMonitorHistory(id: number, hours: number): Promise<PushMonitorSample[]> {
  try {
    const raw = await api<unknown>(`/push-monitors/${id}/history?hours=${hours}`)
    let list: PushMonitorSample[] = []
    if (Array.isArray(raw)) list = raw as PushMonitorSample[]
    else if (raw && typeof raw === "object") {
      const obj = raw as Record<string, unknown>
      if (Array.isArray(obj.samples)) list = obj.samples as PushMonitorSample[]
      else if (Array.isArray(obj.history)) list = obj.history as PushMonitorSample[]
    }
    if (list.length === 0 && isDemoShowcaseHost()) return buildDemoPushMonitorHistory(id, hours)
    return list
  } catch (err) {
    if (isDemoShowcaseHost()) return buildDemoPushMonitorHistory(id, hours)
    throw err
  }
}

const KEEP = 60
export const speedHistory = new Map<string | null, { rx: number; tx: number }[]>()

export function sample(nodes: Node[]) {
  const totals = new Map<string | null, { rx: number; tx: number }>()
  for (const n of nodes) {
    const rawCode = (n.country ?? "").trim().toUpperCase()
    const regionKey = `__region:${rawCode === "UK" ? "GB" : rawCode}`
    for (const key of [null, n.group ?? "", regionKey]) {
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

export function useNodes(enabled = true) {
  const [nodes, setNodes] = useState<Node[] | null>(null)
  const [incidents, setIncidents] = useState<Incident[]>([])
  const [error, setError] = useState<string | null>(null)
  const [closed, setClosed] = useState(false)
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null)
  const [syncDegraded, setSyncDegraded] = useState(false)
  const retryRef = useRef<(() => void) | null>(null)

  const retryNow = useCallback(() => {
    retryRef.current?.()
  }, [])

  useEffect(() => {
    if (!enabled) return
    let socket: WebSocket | null = null
    let worker: Worker | null = null
    let workerOwnsSocket = false
    let workerPreOpenCloses = 0
    let resetMainWatch: (() => void) | null = null
    let poll: ReturnType<typeof setInterval> | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    let retryAttempt = 0
    let silent: ReturnType<typeof setTimeout> | null = null
    let gap = false
    let currentNodes: Node[] | null = null
    let epoch = 0
    let streamCurrent = false
    let streamRevision = 0

    const isPreviewMock = Boolean((globalThis as { __LP_PREVIEW_HUB__?: boolean }).__LP_PREVIEW_HUB__)

    const commitMerged = (merged: { nodes: Node[]; incidents?: Incident[] }) => {
      const effectiveNodes =
        merged.nodes.length === 0 && isDemoShowcaseHost() ? buildDemoPreviewNodes() : merged.nodes
      currentNodes = effectiveNodes
      if (gap) speedHistory.clear()
      gap = false
      sample(effectiveNodes)
      setNodes(effectiveNodes)
      if (merged.incidents !== undefined) setIncidents(merged.incidents)
      setLastSyncedAt(Date.now())
      setSyncDegraded(false)
      setError(null)
      setClosed(false)
    }

    const receiveRawOnMain = (frame: unknown) => {
      commitMerged(applyWsFrame(currentNodes, frame))
    }

    const postWorker = (cmd: WorkerCmd) => {
      try {
        worker?.postMessage({ ...cmd, epoch })
      } catch {}
    }

    if (
      typeof Worker !== "undefined" &&
      location.origin !== "null" &&
      location.protocol !== "file:"
    ) {
      try {
        worker = new Worker(new URL("./wsWorker.ts", import.meta.url), { type: "module" })
        workerOwnsSocket = !isPreviewMock
        worker.onmessage = (ev: MessageEvent<WorkerMsg>) => {
          const msg = ev.data
          if (!msg || msg.epoch !== epoch) return
          if (msg.type === "frame") {
            if (msg.source === "seed" && streamCurrent) return
            if (msg.source === "stream") {
              workerPreOpenCloses = 0
              retryAttempt = 0
              streamCurrent = true
              streamRevision++
              resetMainWatch?.()
            }
            if (msg.source === "stream" && poll) {
              clearInterval(poll)
              poll = null
            }
            commitMerged(msg)
          } else if (msg.type === "silent") {
            if (currentNodes !== null) setSyncDegraded(true)
            setError("实时数据流中断，正在重新连接…")
            resume()
          } else if (msg.type === "close") {
            streamCurrent = false
            if (currentNodes !== null) setSyncDegraded(true)
            if (msg.everOpened) {
              workerPreOpenCloses = 0
            } else if (workerOwnsSocket) {
              workerPreOpenCloses++
              if (workerPreOpenCloses >= 3) {
                workerOwnsSocket = false
                connectMain()
                return
              }
            }
            poll ??= setInterval(fetchOnce, 5000)
            scheduleReconnect()
          }
        }
        worker.onerror = () => {
          try {
            worker?.terminate()
          } catch {}
          worker = null
          if (workerOwnsSocket) {
            workerOwnsSocket = false
            connectMain()
          }
        }
      } catch {
        worker = null
        workerOwnsSocket = false
      }
    }

    const fetchIncidents = () => {
      const started = epoch
      const revision = streamRevision
      api<{ incidents: Incident[] }>("/incidents")
        .then((d) => {
          if (started === epoch && revision === streamRevision && !streamCurrent && Array.isArray(d.incidents)) setIncidents(d.incidents)
        })
        .catch(() => {})
    }

    const fetchOnce = () => {
      const started = epoch
      const revision = streamRevision
      fetchIncidents()
      return api<{ nodes: Node[]; incidents?: Incident[] }>("/nodes")
        .then((d) => {
          if (started !== epoch || revision !== streamRevision || streamCurrent) return
          if (worker) postWorker({ cmd: "seed", frame: d })
          else receiveRawOnMain(d)
        })
        .catch((e: Error) => {
          if (started !== epoch || revision !== streamRevision || streamCurrent) return
          if (e instanceof ApiError && e.status === 0 && socket?.readyState === WebSocket.OPEN) return
          if (currentNodes !== null) setSyncDegraded(true)
          setError(e.message)
          if (e instanceof ApiError && e.status === 401) setClosed(true)
        })
    }

    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws${WS_QUERY}`

    const connectMain = () => {
      let opened: WebSocket
      try {
        opened = new WebSocket(url)
      } catch {
        if (currentNodes !== null) setSyncDegraded(true)
        poll ??= setInterval(fetchOnce, 5000)
        return
      }
      socket = opened
      const watch = () => {
        if (silent) clearTimeout(silent)
        silent = setTimeout(() => {
          if (currentNodes !== null) setSyncDegraded(true)
          setError("实时数据流中断，正在重新连接…")
          resume()
        }, 10_000)
      }
      resetMainWatch = watch
      watch()

      let decoded = Promise.resolve()
      opened.onmessage = (event) => {
        if (socket !== opened || opened.readyState !== WebSocket.OPEN) return
        if (worker) {
          postWorker({ cmd: "ingest", data: event.data })
          return
        }
        decoded = decoded
          .then(async () => {
            const parsed = JSON.parse(await frameText(event.data))
            if (socket !== opened || opened.readyState !== WebSocket.OPEN || !isStreamFrame(parsed, streamCurrent)) return
            receiveRawOnMain(parsed)
            retryAttempt = 0
            streamCurrent = true
            streamRevision++
            watch()
            if (poll) {
              clearInterval(poll)
              poll = null
            }
          })
          .catch((e) => console.warn("live frame dropped:", e))
      }
      opened.onerror = () => opened.close()
      opened.onclose = () => {
        streamCurrent = false
        resetMainWatch = null
        if (currentNodes !== null) setSyncDegraded(true)
        postWorker({ cmd: "disconnect" })
        if (silent) clearTimeout(silent)
        poll ??= setInterval(fetchOnce, 5000)
        scheduleReconnect()
      }
    }

    const connect = () => {
      if (retry) {
        clearTimeout(retry)
        retry = null
      }
      if (worker && workerOwnsSocket) {
        postWorker({ cmd: "connect", url })
      } else {
        connectMain()
      }
    }

    const scheduleReconnect = () => {
      if (retry) clearTimeout(retry)
      const base = Math.min(30_000, 1000 * 2 ** Math.min(retryAttempt, 5))
      retryAttempt++
      const delay = Math.round(base * (0.5 + Math.random() * 0.5))
      retry = setTimeout(() => {
        retry = null
        connect()
      }, delay)
    }

    const pause = () => {
      epoch++
      streamCurrent = false
      resetMainWatch = null
      postWorker({ cmd: "disconnect" })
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
      retryAttempt = 0
      gap = true
      fetchOnce()
      connect()
    }

    retryRef.current = resume
    const visibility = () => (document.hidden ? pause() : resume())
    document.addEventListener("visibilitychange", visibility)
    resume()

    return () => {
      retryRef.current = null
      document.removeEventListener("visibilitychange", visibility)
      pause()
      if (worker) {
        try {
          worker.terminate()
        } catch {}
        worker = null
      }
    }
  }, [enabled])

  return { nodes, incidents, error, closed, lastSyncedAt, syncDegraded, retryNow }
}
