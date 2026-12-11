import { useRef, useSyncExternalStore } from "react"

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
  cpu?: number
  mem?: number
}

export type GpuInfo = {
  name: string
  util: number
  mem_used: number
  mem_total: number
  temp?: number
  power_w?: number
}

export type SmartInfo = {
  device: string
  model: string
  health: "ok" | "warn" | "crit"
  temp?: number
  wear_pct?: number
  power_hours?: number
}

export type RouteInfo = {
  carrier: string
  detail: string
  line: string
  rtt_ms?: number | null
}

export type ServiceStatus = {
  detail: string
  kind: string
  name: string
  ok: boolean
  target: string
}

export type UnlockInfo = {
  region: string
  service: string
  status: "ok" | "org" | "no" | string
}

export type PveInfo = {
  lxc_running: number
  lxc_total: number
  qemu_running: number
  qemu_total: number
}

export type UpsInfo = {
  charge_pct: number
  load_pct: number
  power_w: number
  runtime_secs: number
  status: string
}

export type ZfsPool = {
  alloc: number
  health: string
  name: string
  size: number
}

export type Metrics = {
  /** The agent's `--iface`, empty for the default rules; absent from an agent predating it. */
  iface?: string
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
  temp?: number
  containers_running?: number
  containers_total?: number
  containers?: ContainerInfo[]
  gpus?: GpuInfo[]
  oom_kills?: number
  pve?: PveInfo | null
  routes?: RouteInfo[]
  services?: ServiceStatus[]
  smart?: SmartInfo[]
  ssh_failed?: number | null
  ssh_status?: "file" | "journal" | "unavailable"
  unlocks?: UnlockInfo[]
  ups?: UpsInfo | null
  zfs?: ZfsPool[]
  net_rx: number
  net_tx: number
  total_rx: number
  total_tx: number
  month_rx: number
  month_tx: number
  tcp: number
  udp: number
  procs: number
}

export type Node = {
  id: number
  name: string
  public: boolean
  online: boolean
  // Seconds since the last report on the hub's clock, null for a node never
  // seen. The hub also sends the timestamp, which the panel leaves alone:
  // against this browser's clock it is off by as much as that clock is.
  last_seen_ago: number | null
  metrics: Metrics | null
  mute_until?: number
  sla_30d?: number | null
  uptime_bars?: number[] | null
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
  /** Days left on the node's billing calendar; negative once past. */
  expires_in: number | null
  traffic_limit: number
  /** How the provider counts a GB, 1000 or 1024: the allowance is entered and this node's traffic shown in it. */
  traffic_base: number
  traffic_mode: string
  traffic_reset_day: number
  /** Panel only. Seconds from midnight on the reset day, in `billing_timezone`. */
  traffic_reset_time?: number
  /** Panel only. The provider's IANA zone, which the reset and the expiry date follow; empty follows the hub's. */
  billing_timezone?: string
  total_rx: number
  total_tx: number
  month_rx: number
  month_tx: number
  /** This period's usage as the plan meters it (`traffic_mode`), computed by the hub. */
  month_used: number
  month_start: string
  /** Panel only. */
  hostname?: string
  /** ISO 3166-1 alpha-2 as shown: the one set by hand, else the one looked up from the node's address. */
  country: string
  /** Set by hand and public; empty is ungrouped. Absent from a hub predating groups. */
  group?: string
  /** Panel only. Set by hand; empty is automatic. */
  country_pin?: string
  /** Panel only. The looked-up country, which a pin hides. */
  country_auto?: string
  ip?: string
  ipv4?: string
  ipv6?: string
  /** Panel only. Set by hand, each replacing the address shown for its family. */
  ipv4_pin?: string
  ipv6_pin?: string
  /** Panel only. What the hub shows: at most one per family, v4 first. */
  addresses?: { address: string; source: Source }[]
  /** Panel only. What each family shows with its pin cleared; empty for none. */
  ipv4_auto?: string
  ipv6_auto?: string
  /** Panel only. The agent's reporting interval in seconds, read from its reports; null until two have arrived. */
  interval?: number | null
  remark?: string
  /** Set by hand and public. Absent from a hub predating it. */
  public_remark?: string
  /** Panel only. Whether going offline and returning are announced. */
  notify?: boolean
  /** v4.0: Watched services/processes/ports, e.g. "systemd:nginx, proc:xray, port:443". */
  watch_targets?: string | string[]
  /** v5.0: Bitmask 1 = route, 2 = unlock, 4 = ssh_audit, 8 = homelab. */
  probe_extra?: number
  /** v5.0: Network diagnosis state when non-empty ("port_blocked" | "ip_blocked" | "true_down"). */
  net_diag?: string
  /** v5.0: Active DNSBL / RBL blocklist hits, omitted or empty when clean. */
  rbl_hits?: string[]
  rbl_checked_at?: number
}

export type UserRole = "admin" | "operator" | "viewer"

export type Me = {
  authed: boolean
  role?: UserRole
  username?: string
  allowed_groups?: string[]
  github?: boolean
  github_enabled?: boolean
  totp_enabled?: boolean
  passkey_enabled?: boolean
  oidc_enabled?: boolean
  oidc_name?: string
  site_name: string
  public_page: boolean
  site: string
}

export type PingKind = "tcp" | "http" | "icmp"

export type PingTask = {
  id: number
  name: string
  target: string
  interval: number
  kind?: PingKind
  expect_code?: number
  expect_keyword?: string
  last_cert_days?: number | null
  last_status?: number | null
  last_jitter?: number | null
  nodes: number[]
  auto_join: boolean
  card_pin?: boolean
  chain?: string
}

export type MetricPoint = {
  ts: number
  minutes?: number
  cpu: number
  cpu_max?: number
  cpu_steal?: number
  temp?: number
  mem_used: number
  swap_used: number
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
}

export type PingSeriesPoint = {
  ts: number
  latency?: number | null
  avg?: number | null
  ms?: number | null
  loss?: number
}

export type PingSeries = {
  id?: number
  task_id?: number
  name: string
  target?: string
  kind?: PingKind
  points?: PingSeriesPoint[]
  records?: PingSeriesPoint[]
}

export type NodePingPoint = {
  ts: number
  task_id: number
  latency: number | null
  loss?: number
}

export type AdminNodeHealth = {
  score: number
  avgMs: number | null
  avgJitter: number
  avgLoss: number
  validCount: number
  totalCount: number
}

export type AdminLatencyHealthSummary = {
  fleetAvgScore: number | null
  items: { node: Node; health: AdminNodeHealth }[]
  lowestScore: { node: Node; health: AdminNodeHealth }[]
  topJitter: { node: Node; health: AdminNodeHealth }[]
  topLoss: { node: Node; health: AdminNodeHealth }[]
}

export function fetchLatencyMatrix(hours = 24): Promise<LatencyMatrixResponse> {
  return api<LatencyMatrixResponse>(`/latency-matrix?hours=${hours}`)
}

export function computeAdminNodeHealth(
  cells: Record<string, LatencyMatrixCell> | undefined,
  taskIds: readonly number[],
): AdminNodeHealth | null {
  if (!cells || taskIds.length === 0) return null
  let sumMs = 0
  let sumJitter = 0
  let jitterCount = 0
  let sumLoss = 0
  let validCount = 0
  let totalCount = 0
  for (const tid of taskIds) {
    const c = cells[String(tid)]
    if (!c) continue
    totalCount++
    const loss = Number.isFinite(c.loss) ? Math.max(0, Math.min(100, c.loss)) : 100
    sumLoss += loss
    if (c.latest !== null && Number.isFinite(c.latest) && c.latest >= 0 && loss < 100) {
      const rtt = c.avg !== null && Number.isFinite(c.avg) && c.avg >= 0 ? c.avg : c.latest
      sumMs += rtt
      validCount++
      if (c.jitter !== undefined && c.jitter !== null && Number.isFinite(c.jitter) && c.jitter >= 0) {
        sumJitter += c.jitter
        jitterCount++
      }
    }
  }
  if (totalCount === 0) return null
  const avgLoss = sumLoss / totalCount
  const avgMs = validCount > 0 ? sumMs / validCount : null
  const avgJitter = jitterCount > 0 ? sumJitter / jitterCount : 0
  if (validCount === 0) {
    return { score: 0, avgMs: null, avgJitter: 0, avgLoss, validCount: 0, totalCount }
  }
  const timeoutPenalty = ((totalCount - validCount) / totalCount) * 55
  const lossPenalty = Math.min(45, avgLoss * 2.2)
  const latencyPenalty = avgMs !== null ? Math.min(30, Math.max(0, avgMs - 50) * 0.12) : 0
  const jitterPenalty = Math.min(20, Math.max(0, avgJitter - 8) * 0.45)
  const score = Math.round(
    Math.max(0, Math.min(100, 100 - timeoutPenalty - lossPenalty - latencyPenalty - jitterPenalty)),
  )
  return { score, avgMs, avgJitter, avgLoss, validCount, totalCount }
}

export function summarizeLatencyHealth(
  nodes: readonly Node[],
  matrix: LatencyMatrixResponse | null,
): AdminLatencyHealthSummary {
  if (!matrix || matrix.tasks.length === 0 || nodes.length === 0) {
    return { fleetAvgScore: null, items: [], lowestScore: [], topJitter: [], topLoss: [] }
  }
  const taskIds = matrix.tasks.map((t) => t.id)
  const cellMap = new Map<number, Record<string, LatencyMatrixCell>>()
  for (const row of matrix.nodes) cellMap.set(row.node_id, row.cells)

  const items: { node: Node; health: AdminNodeHealth }[] = []
  for (const node of nodes) {
    const health = computeAdminNodeHealth(cellMap.get(node.id), taskIds)
    if (health) items.push({ node, health })
  }
  const fleetAvgScore =
    items.length > 0 ? Math.round(items.reduce((acc, it) => acc + it.health.score, 0) / items.length) : null
  const lowestScore = [...items]
    .filter((it) => it.health.score < 85)
    .sort((a, b) => a.health.score - b.health.score)
    .slice(0, 3)
  const topJitter = [...items]
    .filter((it) => it.health.avgJitter >= 5)
    .sort((a, b) => b.health.avgJitter - a.health.avgJitter)
    .slice(0, 3)
  const topLoss = [...items]
    .filter((it) => it.health.avgLoss >= 0.5 || it.health.validCount < it.health.totalCount)
    .sort((a, b) => b.health.avgLoss - a.health.avgLoss || a.health.score - b.health.score)
    .slice(0, 3)
  return { fleetAvgScore, items, lowestScore, topJitter, topLoss }
}

function isSafeWallpaperUrl(raw: string): boolean {
  const u = raw.trim()
  if (!u) return true
  if (u.length > 1024 || /[\s\x00-\x1f\x7f"'()\\@<>;]/.test(u)) return false
  if (u.startsWith("https://")) {
    try {
      const parsed = new URL(u)
      return (
        parsed.protocol === "https:" &&
        parsed.hostname.length > 0 &&
        !parsed.username &&
        !parsed.password
      )
    } catch {
      return false
    }
  }
  return u.startsWith("/") && !u.startsWith("//")
}

function isUnsafeCustomCss(raw: string): boolean {
  if (raw.length > 16_384 || raw.includes("<") || raw.includes("\0")) return true
  const lower = raw.toLowerCase()
  return (
    lower.includes("@import") ||
    lower.includes("@charset") ||
    lower.includes("javascript:") ||
    lower.includes("vbscript:") ||
    lower.includes("expression(") ||
    lower.includes("-moz-binding") ||
    lower.includes("behavior:")
  )
}

/** Export a sanitized theme preset JSON containing only declared fields (zero secrets/tokens). */
export function buildSanitizedThemePreset(
  themeShort: string,
  fields: readonly ConfigField[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  const config: Record<string, unknown> = {}
  for (const f of fields) {
    const raw = values[f.key]
    if (f.type === "boolean") {
      config[f.key] = Boolean(raw)
    } else if (f.type === "number") {
      const n =
        typeof raw === "number"
          ? raw
          : typeof raw === "string" && raw.trim() !== ""
            ? Number(raw)
            : NaN
      config[f.key] = fits(f, n) ? n : f.default
    } else {
      config[f.key] = typeof raw === "string" ? raw : String(f.default ?? "")
    }
  }
  return {
    schema: "lee-probe-theme-preset/v1",
    theme: themeShort,
    exported_at: new Date().toISOString(),
    theme_config: config,
  }
}

/** Validate and parse an imported standalone theme preset or GitOps JSON into form values. */
export function parseThemePresetImport(
  rawText: string,
  fields: readonly ConfigField[],
  fallbackValues: Record<string, unknown>,
):
  | { ok: true; values: Record<string, unknown>; appliedCount: number; ignoredKeys: string[]; fullReset: boolean }
  | { ok: false; error: string } {
  if (rawText.length > 64 * 1024) {
    return { ok: false, error: "配置文件体积超过 64 KiB 上限" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { ok: false, error: "JSON 格式解析失败，请检查文件内容" }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "配置内容必须为 JSON 对象" }
  }
  const root = parsed as Record<string, unknown>
  const hasWrapper = Boolean(
    root.theme_config && typeof root.theme_config === "object" && !Array.isArray(root.theme_config),
  )
  const srcObj = hasWrapper ? (root.theme_config as Record<string, unknown>) : root

  const byKey = new Map(fields.map((f) => [f.key, f]))
  // Full preset / GitOps wrapper starts cleanly from defaults so omitted fields don't leak stale overrides.
  const next: Record<string, unknown> = hasWrapper
    ? Object.fromEntries(fields.map((f) => [f.key, f.default]))
    : { ...fallbackValues }
  let appliedCount = 0
  const ignoredKeys: string[] = []

  for (const [key, val] of Object.entries(srcObj)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue
    const field = byKey.get(key)
    if (!field) {
      if (key !== "schema" && key !== "theme" && key !== "exported_at" && key !== "version") {
        ignoredKeys.push(key)
      }
      continue
    }
    if (field.type === "boolean") {
      if (typeof val !== "boolean") return { ok: false, error: `字段「${field.label || key}」需要布尔值` }
      next[key] = val
      appliedCount++
    } else if (field.type === "number") {
      const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : NaN
      if (!fits(field, n)) return { ok: false, error: `字段「${field.label || key}」数值超出有效范围` }
      next[key] = n
      appliedCount++
    } else if (field.type === "select") {
      if (typeof val !== "string" || !field.options?.some((o) => o.value === val)) {
        return { ok: false, error: `字段「${field.label || key}」包含不支持的选项值` }
      }
      next[key] = val
      appliedCount++
    } else {
      if (typeof val !== "string") return { ok: false, error: `字段「${field.label || key}」需要字符串` }
      if (key === "wallpaper_url") {
        if (!isSafeWallpaperUrl(val)) {
          return { ok: false, error: "壁纸 URL 不合法，仅允许 https:// 或站内相对路径" }
        }
        next[key] = val.trim()
        appliedCount++
        continue
      }
      if (key === "custom_css" && isUnsafeCustomCss(val)) {
        return { ok: false, error: "自定义 CSS 超出 16 KiB 上限或包含禁用规则" }
      }
      next[key] = val
      appliedCount++
    }
  }

  if (appliedCount === 0) {
    return { ok: false, error: "未在导入文件中找到任何匹配的主题外观字段" }
  }
  return { ok: true, values: next, appliedCount, ignoredKeys, fullReset: hasWrapper }
}

export type NodeMetricsResponse = {
  metrics: MetricPoint[]
  ping?: NodePingPoint[]
  probes?: Record<string, string>
  loss?: Record<string, number>
  step?: number
  pings?: PingSeries[]
}

export function normalizePingSeries(
  res: Pick<NodeMetricsResponse, "ping" | "probes" | "pings">,
): PingSeries[] {
  if (Array.isArray(res.ping) && res.ping.length > 0) {
    const grouped = new Map<number, PingSeriesPoint[]>()
    for (const pt of res.ping) {
      const list = grouped.get(pt.task_id) ?? []
      list.push({ ts: pt.ts, latency: pt.latency, loss: pt.loss })
      grouped.set(pt.task_id, list)
    }
    const series: PingSeries[] = []
    for (const [task_id, points] of grouped) {
      points.sort((a, b) => a.ts - b.ts)
      series.push({
        id: task_id,
        task_id,
        name: res.probes?.[String(task_id)] ?? `探测 ${task_id}`,
        points,
      })
    }
    return series
  }
  if (Array.isArray(res.pings)) return res.pings
  return []
}

export type LatencyMatrixCell = {
  latest: number | null
  avg: number | null
  loss: number
  jitter?: number | null
}

export type LatencyMatrixResponse = {
  hours: number
  tasks: {
    id: number
    name: string
    kind: PingKind
    cert_days: number | null
    last_status: number | null
    last_jitter?: number | null
  }[]
  nodes: {
    node_id: number
    cells: Record<string, LatencyMatrixCell>
  }[]
}

export type BatchAction =
  | "delete"
  | "set_public"
  | "set_group"
  | "set_notify"
  | "set_billing"
  | "set_mute"
  | "bind_ping_tasks"
  | "unbind_ping_tasks"
  | "reprobe"

export type BatchNodesRequest =
  | { ids: number[]; action: "delete" }
  | { ids: number[]; action: "set_public"; public: boolean }
  | { ids: number[]; action: "set_group"; group: string }
  | { ids: number[]; action: "set_notify"; notify: boolean }
  | { ids: number[]; action: "set_billing"; billing_cycle: string; currency: string }
  | { ids: number[]; action: "set_mute"; mute_until: number }
  | { ids: number[]; action: "bind_ping_tasks"; task_ids: number[] }
  | { ids: number[]; action: "unbind_ping_tasks"; task_ids: number[] }
  | { ids: number[]; action: "reprobe" }

export type BatchNodesResponse = {
  ok?: boolean
  affected?: number
  rir_updated?: number
  agent_notified?: number
}

export type ReprobeNodeResponse = {
  ok: boolean
  ip_rir_country: string
  agent_notified: boolean
}

export type NotifyChannelKind = "telegram" | "bark" | "feishu" | "dingtalk" | "wecom" | "discord" | "webhook"

export type NotifyChannel = {
  id: number
  name: string
  kind: NotifyChannelKind
  target: string
  secret_set: boolean
  groups: string
  events: string
  enabled: boolean
}

export type NotifyChannelPayload = {
  name: string
  kind: NotifyChannelKind
  target: string
  secret?: string
  clear_secret?: boolean
  groups: string
  events: string
  enabled: boolean
}

export type PasskeyItem = {
  id: number
  name: string
  created_at: number
  last_used?: number | null
}

export type OpsProcess = {
  pid: number
  name: string
  cpu: number
  mem: number
}

export type OpsPort = {
  proto: string
  local: string
  pid: number
  name: string
}

export type OpsExecResponse = {
  req_id?: string
  ok: boolean
  status?: "not_dispatched" | "unknown" | "finished" | "rejected"
  error: string
  data?: {
    processes?: OpsProcess[]
    ports?: OpsPort[]
    message?: string
  }
}

export type OpsBatchItemResult = {
  node_id: number
  ok: boolean
  error?: string
  data?: { message?: string }
}

export type StatusPageItem = {
  id: number
  slug: string
  title: string
  subtitle: string
  logo_url: string
  custom_domain?: string
  node_ids?: number[]
  nodes?: number[]
  show_hardware: boolean
  show_matrix: boolean
  created_at?: number
}

export type StatusSubscriber = {
  id: number
  page_slug: string
  kind: string
  target_mask: string
  created_at: number
}

export type IncidentSeverity = "info" | "warning" | "maintenance" | "critical"
export type IncidentStatus = "investigating" | "identified" | "monitoring" | "scheduled" | "resolved"

export type IncidentItem = {
  id: number
  page_slug: string
  title: string
  severity: IncidentSeverity
  status: IncidentStatus
  body: string
  created_at: number
  updated_at?: number
  resolved_at?: number | null
}

export type AlertLogItem = {
  id: number
  created_at: number
  event: string
  node_name: string
  channel_id: number | null
  channel_name: string
  channel_kind: string
  title: string
  message: string
  status: string
  http_code: number | null
  error_msg: string
}

export type ApiKeyItem = {
  id: number
  name: string
  prefix: string
  scopes: string
  created_at: number
  last_used_at?: number | null
}

export type PanelUser = {
  id: number
  username: string
  role: UserRole
  allowed_groups: string | string[]
  created_at: number
  last_login_at?: number
}

export type PanelUserPayload = {
  username?: string
  password?: string
  role: UserRole
  allowed_groups: string
}

export type DomainWatch = {
  id: number
  name: string
  domain: string
  port: number
  expect_dns: string
  interval_secs: number
  domain_days?: number | null
  cert_days?: number | null
  chain_ok?: boolean | number | null
  dns_ok?: boolean | number | null
  resolved_ips?: string
  last_error?: string
  last_check_at?: number
  alert_days: number
  created_at?: number
}

export type DomainWatchPayload = {
  name: string
  domain: string
  port: number
  expect_dns: string
  interval_secs: number
  alert_days: number
}

export type PushMonitor = {
  id: number
  name: string
  group_name?: string
  token?: string
  push_url?: string
  url?: string
  interval_secs: number
  grace_secs: number
  notify?: boolean
  last_push_at: number
  last_status: string
  last_ping_ms?: number | null
  last_msg?: string
  down_since?: number
  created_at?: number
  public?: boolean
  node_id?: number | null
  chain?: string
  fail_streak?: number
  alert_after?: number
}

export type PushMonitorPayload = {
  name: string
  group_name?: string
  interval_secs: number
  grace_secs: number
  notify?: boolean
  public?: boolean
  node_id?: number | null
  chain?: string
  alert_after?: number
}

export type PushMonitorUpdatePayload = {
  name: string
  group_name?: string
  interval_secs?: number
  grace_secs?: number
  notify?: boolean
  public?: boolean
  node_id?: number | null
  chain?: string
  alert_after?: number
}

export type DdnsProvider = "cloudflare" | "dnspod" | "aliyun" | "webhook"
export type DdnsIpMode = "ipv4" | "ipv6" | "both"

export type DdnsRule = {
  id: number
  node_id: number
  provider: DdnsProvider
  zone_id: string
  record_name: string
  token_set?: boolean
  ip_mode: DdnsIpMode
  last_ip: string
  last_sync_at: number
  last_error: string
  enabled: boolean | number
  created_at?: number
}

export type DdnsRulePayload = {
  node_id: number
  provider: DdnsProvider
  zone_id: string
  record_name: string
  token?: string
  ip_mode: DdnsIpMode
  enabled: boolean
}

export type GitopsFormat = "yaml" | "json"

export type GitopsImportResult = {
  ok: boolean
  applied?: Record<string, number>
}

export type DbInfo = {
  path: string
  size: number
  wal: number
  free: number
  oldest_ago: number | null
  retention: number
  rows: Record<string, number>
  metric_chunks?: number
  tsdb_compact?: boolean
}

export type RemoteBackupResult = {
  ok: boolean
  bytes?: number
  target?: string
  filename?: string
  sha256?: string
  uploaded_at?: number
  message?: string
}

/** Every group in use, in the order of the first node carrying it: the node order decides the group order. */
export function groupsOf(nodes: Pick<Node, "group">[]): string[] {
  return [...new Set(nodes.map((n) => n.group ?? "").filter(Boolean))]
}

/**
 * By group name, the ungrouped last, then by name within each group; numbers
 * by value ("HK-2" before "HK-10"), names starting in Chinese after the rest
 * and by pinyin, whatever the browser's language (the zh-CN collation alone
 * would put them before Latin); the same name by id. The result does not
 * depend on the order it starts from, so sorting twice gives the same list.
 */
export function byName<T extends Pick<Node, "id" | "name" | "group">>(nodes: T[]): T[] {
  const collator = new Intl.Collator("zh-CN", { numeric: true })
  const han = (s: string) => Number(/^\p{Script=Han}/u.test(s))
  // Spelled apart last: numeric collation calls "G01" and "G1" equal, and two
  // groups must not mix.
  const compare = (a = "", b = "") => han(a) - han(b) || collator.compare(a, b) || Number(a > b) - Number(a < b)
  return [...nodes].sort((a, b) =>
    Number(!a.group) - Number(!b.group) || compare(a.group, b.group) || compare(a.name, b.name) || a.id - b.id)
}

/**
 * The items in the order of `ids`, those no longer listed skipped. One the hub
 * has listed since keeps the place the hub gave it: first when the hub lists it
 * ahead of every ordered item, last when after every one, and otherwise right
 * after the ordered item it follows there. A new node then lands first, a new
 * probe last, and a node created in a group behind that group's last member, as
 * the hub places each, rather than wherever the next saved order would carry it.
 */
export function keepOrder<T extends { id: number }>(ids: number[], items: T[]): T[] {
  const byId = new Map(items.map((item) => [item.id, item]))
  const order = ids.flatMap((id) => byId.get(id) ?? [])
  const ordered = new Set(ids)
  const first = items.findIndex((item) => ordered.has(item.id))
  const last = items.findLastIndex((item) => ordered.has(item.id))
  if (first < 0) return items
  let previous = items[first]
  for (const item of items.slice(first + 1, last)) {
    if (!ordered.has(item.id)) order.splice(order.indexOf(previous) + 1, 0, item)
    previous = item
  }
  return [...items.slice(0, first), ...order, ...items.slice(last + 1)]
}

/**
 * Move `id` to a 1-based display rank (`1..ids.length`). Returns `null` when
 * the target rank is invalid or leaves the list unchanged.
 */
export function moveIdToRank(ids: number[], id: number, targetRank: number): number[] | null {
  if (!Number.isFinite(targetRank) || ids.length === 0) return null
  const from = ids.indexOf(id)
  if (from < 0) return null
  const to = Math.max(0, Math.min(ids.length - 1, Math.round(targetRank) - 1))
  if (to === from) return null
  const next = [...ids]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

/** A group filter as its dropdown holds it: "all", "none" for the ungrouped, or "=" and a group's name. */
export function inGroup<T extends Pick<Node, "group">>(nodes: T[], filter: string): T[] {
  if (filter === "all") return nodes
  const group = filter === "none" ? "" : filter.slice(1)
  return nodes.filter((n) => (n.group ?? "") === group)
}

const DOMESTIC_OR_HK_CODES = new Set(["CN", "HK", "MO"])

/** Whether a node sits in Mainland China, Hong Kong, or Macau (preferring manual `country_pin`). */
export function isDomesticOrHkNode(node: Pick<Node, "country" | "country_pin">): boolean {
  const raw = node.country_pin?.trim() ? node.country_pin : node.country
  const code = (raw ?? "").trim().toUpperCase()
  return DOMESTIC_OR_HK_CODES.has(code)
}

/** Form snapshots must never overwrite fields the user did not edit. */
export function changes<T extends object>(initial: T, values: Partial<T>): Partial<T> {
  return Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== initial[key as keyof T])) as Partial<T>
}

/** One field of the settings form a theme declares under `config` in its `theme.json`. */
export type ConfigField = {
  key: string
  type: "string" | "text" | "number" | "boolean" | "select"
  label?: string
  help?: string
  default: unknown
  options?: { value: string; label?: string }[]
  min?: number
  max?: number
  step?: number
}

/** A heading between fields. It holds no value. */
export type ConfigTitle = { type: "title"; label: string }

const CONFIG_TYPES = ["string", "text", "number", "boolean", "select"]

/** Whether `value` is one the field can hold, the same test a theme applies to what it reads. */
export function fits(field: ConfigField, value: unknown): boolean {
  switch (field.type) {
    case "boolean":
      return typeof value === "boolean"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        && (field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max)
    case "select":
      return !!field.options?.some((option) => option.value === value)
    default:
      return typeof value === "string"
  }
}

/**
 * The entries of a theme's form the panel can draw, headings included, in the
 * manifest's order. The manifest is the theme author's, so a malformed entry is
 * left out rather than failing the form: a heading without a label or without
 * a field under it, a duplicate key, an unknown type, a label or help that is
 * not text (rendering one would throw and blank the panel), a select whose
 * options are not all non-empty strings (the dropdown cannot hold an empty
 * value), or a default the field could not hold.
 */
export function configForm(config: unknown): (ConfigField | ConfigTitle)[] {
  if (!Array.isArray(config)) return []
  const seen = new Set<string>()
  const text = (value: unknown) => value === undefined || typeof value === "string"
  const drawable = config.filter((field): field is ConfigField | ConfigTitle => {
    if (typeof field !== "object" || field === null) return false
    if (field.type === "title") return typeof field.label === "string" && field.label !== ""
    const { key, type, label, help, options, min, max } = field
    const ok = typeof key === "string" && key !== "" && !seen.has(key) && CONFIG_TYPES.includes(type)
      && text(label) && text(help)
      && (type !== "select" || (Array.isArray(options)
        && options.every((o) => typeof o?.value === "string" && o.value !== "" && text(o.label))))
      && [min, max].every((bound) => bound === undefined || typeof bound === "number")
      && fits(field, field.default)
    if (ok) seen.add(key)
    return ok
  })
  return drawable.filter((entry, i) => {
    const next = drawable[i + 1]
    return entry.type !== "title" || (next !== undefined && next.type !== "title")
  })
}

/** The entries of the form that hold a value. */
export function configFields(config: unknown): ConfigField[] {
  return configForm(config).filter((entry): entry is ConfigField => entry.type !== "title")
}

/**
 * The form split at its headings. Fields ahead of the first heading form a
 * section of their own; `configForm` has already dropped every heading with no
 * field under it, so every section has something to show.
 */
export function configSections(form: (ConfigField | ConfigTitle)[]): { label: string; fields: ConfigField[] }[] {
  const sections: { label: string; fields: ConfigField[] }[] = []
  for (const entry of form) {
    if (entry.type === "title") sections.push({ label: entry.label, fields: [] })
    else {
      if (!sections.length) sections.push({ label: "通用", fields: [] })
      sections[sections.length - 1].fields.push(entry)
    }
  }
  return sections
}

/** Legacy `skin` -> `{ layout, palette }` migration map for the built-in `default` theme. */
export const LEGACY_SKIN_MAP: Record<string, { layout: string; palette: string }> = {
  aurora: { layout: "bento", palette: "p1" },
  crystal: { layout: "glass", palette: "p1" },
  cyber: { layout: "terminal", palette: "p3" },
  terminal: { layout: "terminal", palette: "p1" },
  bento: { layout: "bento", palette: "p2" },
  obsidian: { layout: "bento", palette: "p4" },
  lumina: { layout: "komari", palette: "p1" },
}

/** The value each field shows: the saved one while the field can still hold it, else the default. */
export function configValues(fields: ConfigField[], saved: Record<string, unknown>): Record<string, unknown> {
  const values = Object.fromEntries(fields.map((f) => [f.key, fits(f, saved[f.key]) ? saved[f.key] : f.default]))
  const layoutField = fields.find((f) => f.key === "layout")
  const paletteField = fields.find((f) => f.key === "palette")
  const hasSkinField = fields.some((f) => f.key === "skin")
  if (layoutField && paletteField && !hasSkinField && !fits(layoutField, saved.layout) && typeof saved.skin === "string") {
    const mapped = LEGACY_SKIN_MAP[saved.skin]
    if (mapped) {
      if (fits(layoutField, mapped.layout)) values.layout = mapped.layout
      if (!fits(paletteField, saved.palette) && fits(paletteField, mapped.palette)) values.palette = mapped.palette
    }
  }
  return values
}

/**
 * What the panel stores: only the fields that differ from their defaults, so a
 * default the theme changes later reaches every site that never altered it.
 * Keys in `saved` the current form does not declare are kept -- a field a
 * newer version dropped returns with a downgrade; an empty `saved` clears them.
 */
export function configOverrides(
  fields: ConfigField[],
  saved: Record<string, unknown>,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...saved }
  for (const field of fields) {
    if (values[field.key] === field.default) delete next[field.key]
    else next[field.key] = values[field.key]
  }
  if (fields.some((f) => f.key === "layout") && !fields.some((f) => f.key === "skin")) {
    delete next.skin
  }
  return next
}

export const GIB = 1024 ** 3

/** Bytes in one of the node's GB: 10⁹ for a provider counting in thousands, else 1024³. */
export const gbOf = (base: number) => (base === 1000 ? 1000 : 1024) ** 3

/**
 * The traffic fields as a `TrafficPatch`: GB of `gb` bytes entered by hand, bytes
 * on the wire, and only the counters actually given a value.
 *
 * An emptied field means the counter is left unchanged rather than set to zero.
 * The patch is entirely `Option` and `set_traffic` COALESCEs, so omitting the key
 * expresses that; sending 0 would clear a lifetime total, the one figure that may
 * never decrease and that nothing can recompute. Zeroing deliberately remains one
 * keystroke away.
 */
export function trafficCorrection(
  pristine: Record<string, string>,
  typed: Record<string, string>,
  gb: number,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(changes(pristine, typed))
      .filter(([, value]) => String(value).trim() !== "")
      .map(([key, value]) => [key, Math.round(Number(value) * gb)]),
  )
}

/**
 * An address as the node table shows it. An IPv6 longer than 22 characters --
 * a full SLAAC address runs to 39 -- keeps its first two groups and its last
 * two, which name the provider and tell machines on one prefix apart, and
 * elides the middle. The groups are cut from the text as written, so a `::`
 * inside what is kept stays intact rather than reading as a lone colon.
 */
export function shortAddress(address: string): string {
  const groups = [...address.matchAll(/[^:]+/g)]
  if (address.length <= 22 || groups.length < 5) return address
  const head = groups[1], tail = groups[groups.length - 2]
  return `${address.slice(0, head.index + head[0].length)}…${address.slice(tail.index)}`
}

/** Where a shown address comes from, which the panel gives as its tooltip. */
export type Source = "manual" | "interface" | "exit" | "connection"

/** Installation commands require a TLS origin with a domain, never an IP. */
export function provisioningSite(site: string): string {
  try {
    const u = new URL(site)
    return u.protocol === "https:" && !u.hostname.startsWith("[") && !/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname)
      && u.hostname !== "localhost" && !u.hostname.endsWith(".localhost") && !u.username && !u.password
      && u.pathname === "/" && !u.search && !u.hash ? u.origin : ""
  } catch {
    return ""
  }
}

/**
 * Whether this is the hub's own machine in the address bar, which is what a
 * tunnel into the panel leaves there. The hub applies the same test: such an
 * entry is not in the clear, but it names no address a node could reach, so it
 * provisions only alongside `--site`.
 */
export function loopbackOrigin(origin: string): boolean {
  try {
    const { protocol, hostname } = new URL(origin)
    return (protocol === "https:" || protocol === "http:")
      && (hostname === "localhost" || hostname.endsWith(".localhost")
        || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname))
  } catch {
    return false
  }
}

/**
 * Why nodes cannot be added or installed from this page, or "" when they can.
 * `origin` is the page's own, which reaches the hub as `Origin`; `site` is
 * `--site`, empty when none is set. The hub's `provisioning_allowed` applies the
 * same rule, and a GET carries no `Origin` for it to answer this in advance.
 */
export function provisionRefusal(origin: string, site: string): string {
  if (site && !provisioningSite(site)) return "hub 的 --site 不是 https 域名，改正后才能添加或安装节点。"
  if (provisioningSite(origin) || (loopbackOrigin(origin) && site)) return ""
  return loopbackOrigin(origin)
    ? "从隧道或回环地址进面板时，要给 hub 加 --site 指定节点可达的 https 域名。"
    : "请通过 HTTPS 域名访问面板后添加或安装节点。"
}

/** `1.2.3` as numbers, or null for anything else. */
const versionParts = (v: string) => (/^\d+(\.\d+)*$/.test(v) ? v.split(".").map(Number) : null)

/**
 * Whether `current` names an earlier release than `latest`; missing components
 * count as 0. An empty side is never behind: a node that has not reported
 * carries no version, and an unreachable GitHub leaves no latest. A build ahead
 * of the release -- one compiled locally -- is not behind either. Versions that
 * are not `1.2.3` can only be compared for equality.
 */
export function behind(current: string, latest: string): boolean {
  if (!current || !latest) return false
  const a = versionParts(current)
  const b = versionParts(latest)
  if (!a || !b) return current !== latest
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0)
  }
  return false
}

/** The nodes running an earlier agent than the published one. */
export function outdatedAgents<T extends { agent_version: string }>(nodes: T[], latest: string): T[] {
  return nodes.filter((n) => behind(n.agent_version, latest))
}

/** The agent's `--iface` as the install dialogs edit it: names to count alone, names to leave out. */
export type IfaceChoice = { only: string; skip: string }

// What the agent accepts as a name, less the leading `-` that marks an exclusion
// in the flag itself. Narrower than a kernel interface name, and within what
// install.sh admits into the env file OpenRC sources as shell.
const IFACE_NAME = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/

const ifaceNames = (list: string) => list.split(",").map((n) => n.trim()).filter(Boolean)

/** The first name the agent would refuse, or that would silently match nothing, and the list holding it. */
export function badIfaceName(choice: IfaceChoice): { list: keyof IfaceChoice; name: string } | undefined {
  for (const list of ["only", "skip"] as const) {
    const name = ifaceNames(choice[list]).find((n) => !IFACE_NAME.test(n))
    if (name !== undefined) return { list, name }
  }
}

/** The `--iface` value for a choice; null while [badIfaceName] finds one. */
export function ifaceSpec(choice: IfaceChoice): string | null {
  if (badIfaceName(choice)) return null
  return [...ifaceNames(choice.only), ...ifaceNames(choice.skip).map((n) => `-${n}`)].join(",")
}

export function ifaceChoice(spec: string): IfaceChoice {
  const names = ifaceNames(spec)
  return {
    only: names.filter((n) => !n.startsWith("-")).join(","),
    skip: names.filter((n) => n.startsWith("-")).map((n) => n.slice(1)).join(","),
  }
}

/**
 * The `--iface` a connected node's agent runs with. Empty means the default
 * rules, which is also what an agent predating the flag applies; undefined
 * means the node is not reporting and nothing is known.
 */
export function currentIface(node: Pick<Node, "metrics">): string | undefined {
  return node.metrics ? (node.metrics.iface ?? "") : undefined
}

export class ApiError extends Error {
  status: number
  data?: Record<string, unknown>
  constructor(status: number, message: string, data?: Record<string, unknown>) {
    super(message)
    this.status = status
    this.data = data
  }
}

/**
 * Every error the hub answers is one line of plain text written for the reader,
 * or structured JSON (such as HTTP 428 `{"totp_required": true, "error": "..."}`).
 * Anything else came from something in front of it -- a proxy's error page, a
 * CDN's challenge, an empty 502 -- and is described by its status instead.
 */
async function failure(res: Response): Promise<ApiError> {
  const ct = res.headers.get("content-type") ?? ""
  if (ct.startsWith("application/json")) {
    try {
      const data = (await res.json()) as Record<string, unknown>
      const msg = typeof data?.error === "string" ? data.error : typeof data?.message === "string" ? data.message : ""
      if (msg || data) return new ApiError(res.status, msg || `请求未通过（HTTP ${res.status}）`, data)
    } catch {
      // Fall through to status summary below.
    }
  }
  const text = ct.startsWith("text/plain") ? (await res.text()).trim() : ""
  if (text) return new ApiError(res.status, text)
  return new ApiError(
    res.status,
    res.status >= 500
      ? `hub 没有正常响应（HTTP ${res.status}），检查 hub 是否在运行、反向代理是否指向它`
      : `请求被拦截（HTTP ${res.status}），不是 hub 的回复，检查反向代理或 CDN 的设置`,
  )
}

/** `fetch`, failing with a message for the reader when nothing answers at all. */
async function send(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch (e) {
    // An abort was asked for, and the caller tells it apart by name.
    if ((e as Error).name === "AbortError") throw e
    throw new ApiError(0, "连不上 hub，检查网络后重试")
  }
}

/** A success from the hub is JSON; a 200 carrying HTML is a proxy's page. */
async function json<T>(res: Response): Promise<T> {
  try {
    return await res.json()
  } catch {
    throw new ApiError(res.status, "收到的不是 hub 的回复，检查反向代理是否把 /api 转给了 hub")
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await send(`/api${path}`, {
    ...init,
    headers: init?.body ? { "content-type": "application/json", ...init?.headers } : init?.headers,
  })
  if (!res.ok) throw await failure(res)
  return res.status === 204 ? (undefined as T) : json<T>(res)
}

export type FxRates = {
  base: "USD"
  rates: Record<string, number>
  source: "live" | "cache" | "fallback"
}

/** Fetches USD-based FX rates from `GET /api/rates`, returning `null` cleanly on failure. */
export async function fetchFxRates(): Promise<FxRates | null> {
  try {
    const raw = await api<Record<string, unknown>>("/rates")
    if (!raw || typeof raw !== "object") return null
    const rawRates = raw.rates && typeof raw.rates === "object" ? (raw.rates as Record<string, unknown>) : null
    if (!rawRates) return null
    const rates: Record<string, number> = {}
    for (const [k, v] of Object.entries(rawRates)) {
      const code = k.trim().toUpperCase()
      const num = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN
      if (code && Number.isFinite(num) && num > 0) rates[code] = num
    }
    if (Object.keys(rates).length === 0) return null
    if (!rates.USD) rates.USD = 1
    const source: FxRates["source"] =
      raw.source === "live" || raw.source === "cache" || raw.source === "fallback" ? raw.source : "live"
    return { base: "USD", rates, source }
  } catch {
    return null
  }
}

export type PathProbeTarget = { id: string; download: boolean }

export type PathProbeNode = {
  id: number
  name: string
  alias: string
  targets: PathProbeTarget[]
}

export type PathProbeRequest = {
  nodes: number[]
  target: string
  mode: "latency" | "download"
}

export type PathProbeMeasurement = {
  end_to_end_us: number | null
  exit_rtt_us: number | null
  bytes: number | null
  elapsed_us: number | null
  error: string | null
}

export async function listPathProbeNodes(signal?: AbortSignal): Promise<PathProbeNode[]> {
  return (await api<{ nodes: PathProbeNode[] }>("/path-probes", { signal })).nodes
}

export function runPathProbe(request: PathProbeRequest, signal?: AbortSignal): Promise<PathProbeMeasurement> {
  return api<PathProbeMeasurement>("/path-probes", {
    method: "POST",
    body: JSON.stringify(request),
    signal,
  })
}

/**
 * 4 MiB: the only size a reverse proxy must pass, whatever the file behind it
 * weighs. The hub accepts up to 8 MiB per request, so this can change without
 * touching the server or negotiating first.
 */
export const CHUNK = 4 * 1024 * 1024

/**
 * Uploads a file one chunk at a time. Each upload remains bound to the same ID
 * until the final chunk. The last response carries the result.
 */
export async function upload<T>(
  path: string,
  file: File,
  onProgress?: (sent: number) => void,
  signal?: AbortSignal,
): Promise<T> {
  if (file.size === 0) throw new ApiError(400, "文件是空的")
  let last: Response | null = null
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")
  for (let offset = 0; offset < file.size; offset += CHUNK) {
    // A chunk boundary is a genuine stopping point: the hub applies nothing until
    // the last piece lands, and `offset = 0` truncates whatever an abandoned
    // attempt left behind, so aborting here leaves the state unchanged.
    if (signal?.aborted) throw new DOMException("aborted", "AbortError")
    const res = await send(`/api${path}?offset=${offset}&total=${file.size}&upload_id=${id}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: file.slice(offset, offset + CHUNK),
      // Not the last: once it lands the hub applies the file whether or not
      // anyone still waits for the answer, so aborting it would report a
      // change that was made as one that was not.
      signal: offset + CHUNK < file.size ? signal : undefined,
    })
    // A 413 never reached the hub: the proxy in front answered, and only its
    // own logs record it. The message names the setting responsible.
    if (res.status === 413) {
      throw new ApiError(413, "反向代理拒收了 4 MiB 的分片，把 nginx 的 client_max_body_size 调到 8m")
    }
    if (!res.ok) throw await failure(res)
    last = res
    onProgress?.(Math.min(offset + CHUNK, file.size))
  }
  return json<T>(last!)
}

export async function batchNodes(body: BatchNodesRequest): Promise<BatchNodesResponse> {
  return api<BatchNodesResponse>("/nodes/batch", { method: "POST", body: JSON.stringify(body) })
}

export async function reprobeNode(id: number): Promise<ReprobeNodeResponse> {
  return api<ReprobeNodeResponse>(`/nodes/${id}/reprobe`, { method: "POST", body: "{}" })
}

/** v5.0: Login with primary emergency password or RBAC sub-account (`username`). */
export async function login(password: string, username?: string, totpCode?: string): Promise<void> {
  const user = username?.trim() ?? ""
  const code = totpCode?.trim() ?? ""
  await api("/auth/login", {
    method: "POST",
    body: JSON.stringify({
      password,
      ...(user ? { username: user } : {}),
      ...(code ? { totp_code: code } : {}),
    }),
  })
}

export function normalizeGroupsCsv(raw: string | string[] | undefined): string {
  const items = Array.isArray(raw) ? raw : (raw ?? "").split(",")
  return [...new Set(items.map((g) => g.trim()).filter(Boolean))].join(",")
}

export async function listUsers(): Promise<PanelUser[]> {
  const res = await api<{ users?: PanelUser[] } | PanelUser[]>("/users")
  return Array.isArray(res) ? res : (res.users ?? [])
}

export async function createUser(body: {
  username: string
  password: string
  role: UserRole
  allowed_groups: string
}): Promise<PanelUser | { id: number }> {
  return api("/users", { method: "POST", body: JSON.stringify(body) })
}

export async function updateUser(id: number, body: PanelUserPayload): Promise<void> {
  await api(`/users/${id}`, { method: "PUT", body: JSON.stringify(body) })
}

export async function deleteUser(id: number): Promise<void> {
  await api(`/users/${id}`, { method: "DELETE" })
}

export async function listDomainWatches(): Promise<DomainWatch[]> {
  const res = await api<{ watches?: DomainWatch[]; domain_watches?: DomainWatch[] } | DomainWatch[]>("/domain-watches")
  return Array.isArray(res) ? res : (res.watches ?? res.domain_watches ?? [])
}

export async function createDomainWatch(body: DomainWatchPayload): Promise<DomainWatch> {
  return api("/domain-watches", { method: "POST", body: JSON.stringify(body) })
}

export async function updateDomainWatch(id: number, body: DomainWatchPayload): Promise<DomainWatch | void> {
  return api(`/domain-watches/${id}`, { method: "PUT", body: JSON.stringify(body) })
}

export async function deleteDomainWatch(id: number): Promise<void> {
  await api(`/domain-watches/${id}`, { method: "DELETE" })
}

export async function checkDomainWatch(id: number): Promise<DomainWatch | { ok?: boolean }> {
  return api(`/domain-watches/${id}/check`, { method: "POST", body: "{}" })
}

export async function listPushMonitors(): Promise<PushMonitor[]> {
  const res = await api<{ monitors?: PushMonitor[]; push_monitors?: PushMonitor[] } | PushMonitor[]>("/push-monitors")
  return Array.isArray(res) ? res : (res.monitors ?? res.push_monitors ?? [])
}

export async function createPushMonitor(body: PushMonitorPayload): Promise<PushMonitor> {
  return api("/push-monitors", { method: "POST", body: JSON.stringify(body) })
}

export async function updatePushMonitor(id: number, body: PushMonitorUpdatePayload): Promise<PushMonitor | void> {
  return api(`/push-monitors/${id}`, { method: "PUT", body: JSON.stringify(body) })
}

export async function deletePushMonitor(id: number): Promise<void> {
  await api(`/push-monitors/${id}`, { method: "DELETE" })
}

export function pushMonitorCurl(site: string, monitor: Pick<PushMonitor, "token" | "push_url" | "url">): string {
  const origin = site.replace(/\/$/, "")
  const rawUrl =
    monitor.push_url?.trim()
    || monitor.url?.trim()
    || (monitor.token?.trim() ? `${origin}/api/push/${monitor.token.trim()}` : `${origin}/api/push/<TOKEN>`)
  const fullUrl = rawUrl.startsWith("/") ? `${origin}${rawUrl}` : rawUrl
  const withQuery = fullUrl.includes("?") ? fullUrl : `${fullUrl}?status=ok`
  return `curl -fsS "${withQuery}"`
}

export function pushMonitorE2EScript(
  origin: string,
  token: string,
  targetUrl = "https://www.google.com/generate_204",
): string {
  const base = origin.replace(/\/$/, "")
  const raw = token.trim()
  const pushEndpoint =
    raw.startsWith("http://") || raw.startsWith("https://")
      ? raw.split("?")[0]
      : raw.startsWith("/")
        ? `${base}${raw.split("?")[0]}`
        : `${base}/api/push/${raw || "<TOKEN>"}`
  const target = targetUrl.trim() || "https://www.google.com/generate_204"
  const shQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
  return [
    "#!/usr/bin/env bash",
    "# RustProbe 家庭→中转→落地 HTTP/TLS/Reality 端到端探测脚本（建议每 60s 执行）",
    `TARGET=${shQuote(target)}`,
    `PUSH_URL=${shQuote(pushEndpoint)}`,
    '# 如需经本地代理 / Reality / Clash 出站，取消下行注释：',
    '# PROXY="socks5h://127.0.0.1:10808"',
    'CURL_ARGS=(-o /dev/null -sS --max-time 8 -w "%{http_code} %{time_total}")',
    '[ -n "${PROXY:-}" ] && CURL_ARGS+=(-x "$PROXY")',
    "",
    'OUT=$(LC_ALL=C curl "${CURL_ARGS[@]}" "$TARGET" 2>/dev/null)',
    "RC=$?",
    'CODE=$(printf "%s" "$OUT" | awk \'{print $1}\')',
    'MS=$(LC_ALL=C printf "%s" "$OUT" | awk \'{printf "%.0f", ($2 + 0) * 1000}\')',
    "",
    'if [ "$RC" -eq 0 ] && [ -n "$CODE" ] && [ "$CODE" -ge 200 ] && [ "$CODE" -lt 400 ]; then',
    '  curl -fsS --max-time 6 "${PUSH_URL}?status=ok&ping=${MS}" >/dev/null',
    "else",
    '  MSG=$([ "$RC" -ne 0 ] && echo "curl_err_${RC}" || echo "http_${CODE:-0}")',
    '  curl -fsS --max-time 6 "${PUSH_URL}?status=fail&ping=${MS:-0}&msg=${MSG}" >/dev/null',
    "fi",
    "",
    "# 1) crontab 每 60s 调度: * * * * * /usr/local/bin/lee-e2e-probe.sh >/dev/null 2>&1",
    "# 2) 或使用 systemd timer (OnUnitActiveSec=60s) 定时触发上述脚本",
  ].join("\n")
}

export async function listDdnsRules(nodeId?: number): Promise<DdnsRule[]> {
  const res = await api<{ rules?: DdnsRule[]; ddns_rules?: DdnsRule[] } | DdnsRule[]>("/ddns-rules")
  const list = Array.isArray(res) ? res : (res.rules ?? res.ddns_rules ?? [])
  return nodeId !== undefined ? list.filter((r) => r.node_id === nodeId) : list
}

export async function createDdnsRule(body: DdnsRulePayload): Promise<DdnsRule> {
  return api("/ddns-rules", { method: "POST", body: JSON.stringify(body) })
}

export async function updateDdnsRule(id: number, body: Partial<DdnsRulePayload>): Promise<DdnsRule | void> {
  return api(`/ddns-rules/${id}`, { method: "PUT", body: JSON.stringify(body) })
}

export async function deleteDdnsRule(id: number): Promise<void> {
  await api(`/ddns-rules/${id}`, { method: "DELETE" })
}

export async function syncDdnsRule(id: number): Promise<{ ok?: boolean; ip?: string; last_ip?: string; error?: string }> {
  return api(`/ddns-rules/${id}/sync`, { method: "POST", body: "{}" })
}

export async function checkNodeRbl(id: number): Promise<{ ok?: boolean; rbl_hits?: string[]; hits?: string[]; checked_at?: number }> {
  return api(`/nodes/${id}/rbl-check`, { method: "POST", body: "{}" })
}

export async function listStatusSubscribers(): Promise<StatusSubscriber[]> {
  const res = await api<{ subscribers?: StatusSubscriber[]; status_subscribers?: StatusSubscriber[] } | StatusSubscriber[]>(
    "/admin/status-subscribers",
  )
  return Array.isArray(res) ? res : (res.subscribers ?? res.status_subscribers ?? [])
}

export async function deleteStatusSubscriber(id: number): Promise<void> {
  await api(`/admin/status-subscribers/${id}`, { method: "DELETE" })
}

export async function exportGitops(format: GitopsFormat): Promise<string> {
  const res = await send(`/api/admin/gitops/export?format=${encodeURIComponent(format)}`)
  if (!res.ok) throw await failure(res)
  const text = await res.text()
  if (format === "yaml" && text.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as { content?: string }
      if (typeof parsed.content === "string") return parsed.content
    } catch {
      // Keep raw text when not a JSON wrapper.
    }
  }
  return text
}

export async function importGitops(format: GitopsFormat, content: string): Promise<GitopsImportResult> {
  return api("/admin/gitops/import", {
    method: "POST",
    body: JSON.stringify({ format, content }),
  })
}

export async function getVapidPublicKey(): Promise<{ public_key: string }> {
  const res = await api<{ public_key?: string; vapid_public_key?: string; key?: string }>("/webpush/vapid-public-key")
  return { public_key: res.public_key ?? res.vapid_public_key ?? res.key ?? "" }
}

export async function subscribeWebPush(body: {
  scope?: string
  endpoint: string
  keys: { p256dh: string; auth: string }
}): Promise<{ ok?: boolean }> {
  return api("/webpush/subscribe", {
    method: "POST",
    body: JSON.stringify({ scope: "admin", ...body }),
  })
}

export async function testWebPush(): Promise<{ ok?: boolean; sent?: number }> {
  return api("/webpush/test", { method: "POST", body: "{}" })
}

export function scriptableEndpoint(site: string): string {
  const origin = site.replace(/\/$/, "")
  return origin + "/api/v1/scriptable.js"
}

export function buildScriptableWidget(
  site: string,
  apiKey = "lp_YOUR_WIDGET_KEY",
  siteTitle = "RustProbe",
): string {
  const origin = site.replace(/\/$/, "")
  const token = apiKey.trim() || "lp_YOUR_WIDGET_KEY"
  const title = siteTitle.trim() || "RustProbe"
  return [
    "// RustProbe iOS Scriptable 桌面小组件",
    `const HUB_URL = ${JSON.stringify(origin)};`,
    `const API_KEY = ${JSON.stringify(token)};`,
    `const SITE_TITLE = ${JSON.stringify(title)};`,
    "",
    "const req = new Request(`${HUB_URL}/api/v1/widget`);",
    "req.headers = { Authorization: `Bearer ${API_KEY}` };",
    "req.timeoutInterval = 8;",
    "const data = await req.loadJSON();",
    "const nodes = Array.isArray(data.nodes) ? data.nodes : [];",
    "const online = typeof data.summary?.online === 'number' ? data.summary.online : nodes.filter((n) => n.online).length;",
    "const total = typeof data.summary?.total === 'number' ? data.summary.total : nodes.length;",
    "",
    "const w = new ListWidget();",
    "w.backgroundColor = new Color('#0f172a');",
    "w.setPadding(12, 14, 12, 14);",
    "",
    "const head = w.addText(`${data.site_name || SITE_TITLE} · ${online}/${total} 在线`);",
    "head.font = Font.boldSystemFont(13);",
    "head.textColor = new Color('#f8fafc');",
    "w.addSpacer(6);",
    "",
    "for (const n of nodes.slice(0, 4)) {",
    "  const row = w.addStack();",
    "  row.layoutHorizontally();",
    "  const dot = row.addText(n.online ? '● ' : '○ ');",
    "  dot.font = Font.systemFont(11);",
    "  dot.textColor = new Color(n.online ? '#10b981' : '#ef4444');",
    "  const name = row.addText(n.name);",
    "  name.font = Font.mediumSystemFont(11);",
    "  name.textColor = new Color('#e2e8f0');",
    "  name.lineLimit = 1;",
    "  row.addSpacer();",
    "  const cpu = n.metrics && typeof n.metrics.cpu === 'number' ? `${Math.round(n.metrics.cpu)}%` : '--';",
    "  const stat = row.addText(cpu);",
    "  stat.font = Font.monospacedSystemFont(11, 'regular');",
    "  stat.textColor = new Color('#94a3b8');",
    "  w.addSpacer(3);",
    "}",
    "",
    "if (config.runsInWidget) Script.setWidget(w);",
    "else await w.presentMedium();",
    "Script.complete();",
  ].join("\n")
}

export async function triggerRemoteBackup(): Promise<RemoteBackupResult> {
  return api("/db/backup-remote", { method: "POST", body: "{}" })
}

/**
 * Stable fingerprint of a node's administrative identity, omitting live 2s telemetry
 * (`metrics`, `last_seen_ago`, `total_*`, `month_*`) so form pages (`Notify`, `Ping`,
 * `Update`) never re-render on routine metric ticks unless a node's identity, status,
 * group, version or alert flag actually changed.
 */
export function staticNodeKey(n: Pick<Node, "id" | "name" | "public" | "online" | "agent_version" | "group" | "country" | "ip" | "ipv4" | "ipv6" | "ipv4_pin" | "ipv6_pin" | "notify" | "mute_until" | "watch_targets" | "probe_extra">): string {
  const watch = Array.isArray(n.watch_targets) ? n.watch_targets.join(",") : (n.watch_targets ?? "")
  return [
    n.id,
    n.name,
    n.public ? 1 : 0,
    n.online ? 1 : 0,
    n.agent_version,
    n.group ?? "",
    n.country,
    n.ip ?? "",
    n.ipv4 ?? "",
    n.ipv6 ?? "",
    n.ipv4_pin ?? "",
    n.ipv6_pin ?? "",
    n.notify ? 1 : 0,
    n.mute_until ?? 0,
    watch,
    n.probe_extra ?? 0,
  ].join("\u001f")
}

type NodesSnapshot = {
  nodes: Node[] | null
  admin: boolean | null
  error: string | null
}

let streamSnap: NodesSnapshot = { nodes: null, admin: null, error: null }
const streamListeners = new Set<() => void>()
let streamStop: (() => void) | null = null
let streamRefresh: (() => void) | null = null

function emitStream(patch: Partial<NodesSnapshot>) {
  const next: NodesSnapshot = { ...streamSnap, ...patch }
  if (next.nodes === streamSnap.nodes && next.admin === streamSnap.admin && next.error === streamSnap.error) return
  streamSnap = next
  for (const listener of streamListeners) listener()
}

function startNodesStream() {
  let socket: WebSocket | null = null
  let poll: ReturnType<typeof setInterval> | null = null
  let retry: ReturnType<typeof setTimeout> | null = null
  let silent: ReturnType<typeof setTimeout> | null = null
  let epoch = 0

  const fetchOnce = () => {
    const started = epoch
    return api<{ nodes: Node[]; admin: boolean }>("/nodes")
      .then((d) => {
        if (started !== epoch) return
        emitStream({ nodes: d.nodes, admin: d.admin, error: null })
      })
      .catch((e: Error) => {
        if (started !== epoch) return
        emitStream({
          error: e.message,
          ...(e instanceof ApiError && e.status === 401 ? { admin: false } : {}),
        })
      })
  }

  const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws`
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
        emitStream({ error: "实时数据中断，正在重新连接" })
        resume()
      }, 10_000)
    }
    watch()
    opened.onmessage = (event) => {
      let nodes: Node[], admin: boolean
      try {
        ;({ nodes, admin } = JSON.parse(event.data))
      } catch (e) {
        console.warn("live frame dropped:", e)
        return
      }
      watch()
      emitStream({ nodes, admin, error: null })
      if (poll) {
        clearInterval(poll)
        poll = null
      }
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
    fetchOnce()
    connect()
  }
  const visibility = () => (document.hidden ? pause() : resume())
  document.addEventListener("visibilitychange", visibility)
  resume()

  streamRefresh = resume
  streamStop = () => {
    document.removeEventListener("visibilitychange", visibility)
    pause()
    streamRefresh = null
    streamStop = null
  }
}

function subscribeNodes(listener: () => void) {
  streamListeners.add(listener)
  if (streamListeners.size === 1 && !streamStop) startNodesStream()
  return () => {
    streamListeners.delete(listener)
    if (streamListeners.size === 0 && streamStop) streamStop()
  }
}

export function refreshNodes() {
  streamRefresh?.()
}

/**
 * Full live node list for real-time views (`FleetPage.tsx`, fleet detail drawer).
 * Uses a shared WebSocket pushed every two seconds, falling back to polling.
 */
export function useNodes() {
  const snap = useSyncExternalStore(subscribeNodes, () => streamSnap)
  return { ...snap, refresh: refreshNodes }
}

/**
 * Shell-level stream status (`ready`, `admin`, `error`) without subscribing to the
 * 2-second `nodes` array replacements, keeping `App`, `Admin` and form routes completely
 * immune to background telemetry pushes.
 */
export function useNodesStatus() {
  const cache = useRef<{ ready: boolean; admin: boolean | null; error: string | null } | null>(null)
  const status = useSyncExternalStore(subscribeNodes, () => {
    const ready = streamSnap.nodes !== null
    const prev = cache.current
    if (prev && prev.ready === ready && prev.admin === streamSnap.admin && prev.error === streamSnap.error) {
      return prev
    }
    const next = { ready, admin: streamSnap.admin, error: streamSnap.error }
    cache.current = next
    return next
  })
  return { ...status, refresh: refreshNodes }
}

/**
 * Node list stabilized against 2-second metric ticks: updates only when the fleet's
 * administrative fields (`id`, `name`, `online`, `group`, `country`, `agent_version`,
 * `notify`, addresses) actually change.
 */
export function useStaticNodes() {
  const cache = useRef<{ sig: string; nodes: Node[] }>({ sig: "", nodes: [] })
  const nodes = useSyncExternalStore(subscribeNodes, () => {
    const list = streamSnap.nodes ?? []
    const sig = list.map(staticNodeKey).join("\n")
    if (sig === cache.current.sig && (list.length > 0 || cache.current.nodes.length === 0)) {
      return cache.current.nodes
    }
    cache.current = { sig, nodes: list }
    return list
  })
  return { nodes, refresh: refreshNodes }
}
