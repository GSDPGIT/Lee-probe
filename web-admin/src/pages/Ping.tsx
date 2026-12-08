import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Copy, GlobeLock, HeartPulse, Pencil, Play, Plus, RefreshCw, Sparkles, Terminal, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { AdvancedFold, Command, ConfirmDialog, copy, Field, OptionRow, Segments } from "@/components/common"
import { DragHandle, useDragOrder } from "@/components/drag"
import { CountryBadge } from "@/components/Flag"
import { GroupFilter, nameText, NodePicker, NodeSearch, ProbePicker, searchNodes, useGroupFilter } from "@/components/pickers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  api,
  checkDomainWatch,
  createDomainWatch,
  createPushMonitor,
  deleteDomainWatch,
  deletePushMonitor,
  type DomainWatch,
  fetchLatencyMatrix,
  inGroup,
  isDomesticOrHkNode,
  type LatencyMatrixResponse,
  listDomainWatches,
  listPushMonitors,
  type Node,
  summarizeLatencyHealth,
  type PingKind,
  type PingTask,
  type PushMonitor,
  pushMonitorCurl,
  pushMonitorE2EScript,
  updateDomainWatch,
  updatePushMonitor,
  type UserRole,
} from "@/lib/api"

const KIND_OPTIONS: { key: PingKind; label: string }[] = [
  { key: "tcp", label: "TCP 端口" },
  { key: "icmp", label: "ICMP Ping" },
  { key: "http", label: "HTTP(S) 服务与证书" },
]

function normalizeIcmpTarget(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]")
    return close > 1 ? trimmed.slice(1, close) : trimmed
  }
  const firstColon = trimmed.indexOf(":")
  const lastColon = trimmed.lastIndexOf(":")
  // Pure IPv6 has multiple colons; host:port has a single colon followed by digits.
  if (firstColon > 0 && firstColon === lastColon && /^\d+$/.test(trimmed.slice(firstColon + 1))) {
    return trimmed.slice(0, firstColon)
  }
  return trimmed
}

function JitterBadge({ ms }: { ms: number }) {
  const high = ms >= 30
  return (
    <Badge
      variant="outline"
      title="近期往返延迟抖动 (RFC 3550 Jitter)"
      className={`tnum font-normal ${high ? "border-near/40 bg-near/10 text-near" : "text-muted-foreground"}`}
    >
      ±{Math.round(ms)}ms
    </Badge>
  )
}

function CertDaysBadge({ days }: { days: number }) {
  const tone =
    days < 7
      ? "border-over/40 bg-over/10 text-over"
      : days < 14
        ? "border-near/40 bg-near/10 text-near"
        : "border-border text-muted-foreground"
  const text = days < 0 ? `🔒 已过期 ${Math.abs(days)} 天` : `🔒 剩余 ${days} 天`
  return (
    <Badge variant="outline" className={`tnum font-normal ${tone}`}>
      {text}
    </Badge>
  )
}

function StatusBadge({ code, expectCode = 0 }: { code: number; expectCode?: number }) {
  const ok = expectCode > 0 ? code === expectCode : code >= 200 && code < 400
  return (
    <Badge
      variant="outline"
      className={`tnum font-normal ${
        ok ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : "border-over/40 bg-over/10 text-over"
      }`}
    >
      HTTP {code}
    </Badge>
  )
}

type HttpProbePreset = {
  label: string
  name: string
  url: string
  expectCode: number
  chain: string
}

const HTTP_PROBE_PRESETS: readonly HttpProbePreset[] = [
  {
    label: "Cloudflare 204（通用直出）",
    name: "Cloudflare 响应",
    url: "https://cp.cloudflare.com/generate_204",
    expectCode: 204,
    chain: "通用连通探测 (cp.cloudflare.com/generate_204)，不触发 Google/AI 分流",
  },
  {
    label: "OpenAI API (401)",
    name: "OpenAI 响应",
    url: "https://api.openai.com/v1/models",
    expectCode: 401,
    chain: "节点直连 OpenAI API (/v1/models)，校验 401 非区域封锁",
  },
  {
    label: "Google 204",
    name: "Google 响应",
    url: "https://www.gstatic.com/generate_204",
    expectCode: 204,
    chain: "Google 连通探测 (gstatic.com/generate_204)",
  },
  {
    label: "Claude API (401)",
    name: "Claude 响应",
    url: "https://api.anthropic.com/v1/messages",
    expectCode: 401,
    chain: "Anthropic Claude API 连通探测 (/v1/messages)，校验 401",
  },
  {
    label: "GitHub API",
    name: "GitHub 响应",
    url: "https://api.github.com",
    expectCode: 200,
    chain: "GitHub API 连通探测 (api.github.com)",
  },
  {
    label: "YouTube 204",
    name: "YouTube 响应",
    url: "https://www.youtube.com/generate_204",
    expectCode: 204,
    chain: "YouTube 连通探测 (youtube.com/generate_204)",
  },
  {
    label: "Apple 200",
    name: "Apple 响应",
    url: "https://captive.apple.com/hotspot-detect.html",
    expectCode: 200,
    chain: "Apple 连通探测 (captive.apple.com)",
  },
]

const NET_PROBE_PRESETS: readonly { label: string; name: string; tcp: string; icmp: string }[] = [
  { label: "Cloudflare 1.1.1.1", name: "Cloudflare DNS", tcp: "1.1.1.1:443", icmp: "1.1.1.1" },
  { label: "Google 8.8.8.8", name: "Google DNS", tcp: "8.8.8.8:443", icmp: "8.8.8.8" },
  { label: "阿里 DNS 223.5.5.5", name: "阿里公共 DNS", tcp: "223.5.5.5:443", icmp: "223.5.5.5" },
  { label: "腾讯 DNSPod 119.29.29.29", name: "腾讯公共 DNS", tcp: "119.29.29.29:53", icmp: "119.29.29.29" },
]

function PingForm({
  task,
  nodes,
  onClose,
  onSaved,
}: {
  task: Partial<PingTask>
  nodes: Node[]
  onClose: () => void
  onSaved: () => void
}) {
  const [form, setForm] = useState(task)
  const kind: PingKind = form.kind === "http" ? "http" : form.kind === "icmp" ? "icmp" : "tcp"
  const [every, setEvery] = useState(String(task.interval ?? 60))
  const [expectCode, setExpectCode] = useState(task.expect_code ? String(task.expect_code) : "")
  const [saving, setSaving] = useState(false)

  const base = useRef(task.nodes ?? [])
  const seen = useRef(new Set(nodes.map((n) => n.id)))
  useEffect(() => {
    const fresh = nodes.filter((n) => !seen.current.has(n.id)).map((n) => n.id)
    for (const id of fresh) seen.current.add(id)
    if (!task.auto_join || !fresh.length) return
    base.current = [...base.current, ...fresh]
    setForm((f) => ({ ...f, nodes: [...(f.nodes ?? []), ...fresh] }))
  }, [nodes, task.auto_join])

  const chosen = new Set(form.nodes)
  const ticked = nodes.filter((n) => chosen.has(n.id)).map((n) => n.id)
  const hasKnownCountry = (n: Pick<Node, "country" | "country_pin">) => !!(n.country_pin?.trim() || n.country?.trim())
  const overseasIds = useMemo(
    () => nodes.filter((n) => hasKnownCountry(n) && !isDomesticOrHkNode(n)).map((n) => n.id),
    [nodes],
  )
  const domesticIds = useMemo(() => nodes.filter((n) => isDomesticOrHkNode(n)).map((n) => n.id), [nodes])
  const unknownCount = useMemo(() => nodes.filter((n) => !hasKnownCountry(n)).length, [nodes])
  const matchesIds = (ids: number[]) => ids.length === ticked.length && ids.every((id) => chosen.has(id))

  const pick = (list: Node[], on: boolean) =>
    setForm((f) => {
      const next = new Set(f.nodes)
      for (const n of list) {
        if (on) next.add(n.id)
        else next.delete(n.id)
      }
      return { ...f, nodes: [...next] }
    })

  async function save() {
    const name = form.name?.trim() ?? ""
    const rawTarget = form.target?.trim() ?? ""
    const target = kind === "icmp" ? normalizeIcmpTarget(rawTarget) : rawTarget
    if (!name || !target) return toast.error("请填写名称和探测目标")
    if (kind === "http" && !/^https?:\/\/.+/i.test(target)) {
      return toast.error("HTTP / HTTPS 监控目标须以 https:// 或 http:// 开头")
    }
    const interval = Number(every)
    if (!Number.isInteger(interval) || interval < 5 || interval > 3600) {
      return toast.error("探测间隔要填 5–3600 之间的整数秒")
    }
    const codeNum = expectCode.trim() === "" ? 0 : Number(expectCode.trim())
    if (kind === "http" && (!Number.isInteger(codeNum) || (codeNum !== 0 && (codeNum < 100 || codeNum > 599)))) {
      return toast.error("期望状态码请填 0（或留空）表示 2xx/3xx，或 100–599 之间的 HTTP 状态码")
    }

    setSaving(true)
    try {
      const body = {
        ...(task.id ? { id: task.id, base: base.current } : {}),
        name,
        target,
        interval,
        kind,
        expect_code: kind === "http" ? codeNum : 0,
        expect_keyword: kind === "http" ? (form.expect_keyword ?? "") : "",
        nodes: ticked,
        auto_join: !!form.auto_join,
        card_pin: !!form.card_pin,
        chain: (form.chain ?? "").trim(),
      }
      await api("/ping-tasks", { method: "POST", body: JSON.stringify(body) })
      toast.success("已保存，正在向节点下发")
      onClose()
      onSaved()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{task.id ? "编辑探测任务" : "添加探测任务"}</DialogTitle>
        </DialogHeader>
        <form noValidate className="contents" onSubmit={(e) => { e.preventDefault(); save() }}>
          <div className="space-y-5">
            <Field label="探测协议">
              <Segments
                label="探测协议类型"
                value={kind}
                onPick={(next) => setForm((f) => ({ ...f, kind: next }))}
                options={KIND_OPTIONS}
              />
            </Field>

            <section className="grid grid-cols-[1fr_6.5rem] gap-4 sm:grid-cols-[1fr_1.5fr_6.5rem]">
              <Field label="名称" className="col-span-full sm:col-span-1">
                <Input
                  autoFocus={!task.id}
                  maxLength={64}
                  value={form.name ?? ""}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder={kind === "http" ? "主站 HTTPS" : kind === "icmp" ? "骨干网网关" : "上海电信"}
                />
              </Field>
              <Field
                label={kind === "http" ? "请求 URL" : kind === "icmp" ? "目标主机 (IP / 域名)" : "目标地址"}
                hint={
                  kind === "http"
                    ? "输入 https:// 或 http:// 地址；HTTPS 自动检测 SSL 证书有效期"
                    : kind === "icmp"
                      ? "填纯 IP 或域名（若含 :port 保存时自动剥离端口），测量真实 ICMP 往返与抖动"
                      : "host:port，各节点独立发起 TCP 握手测速"
                }
              >
                <Input
                  maxLength={260}
                  spellCheck={false}
                  value={form.target ?? ""}
                  onChange={(e) => setForm({ ...form, target: e.target.value })}
                  placeholder={kind === "http" ? "https://cp.cloudflare.com/generate_204" : kind === "icmp" ? "1.1.1.1" : "1.1.1.1:443"}
                />
              </Field>
              <Field label="间隔（秒）" hint="5–3600">
                <Input
                  type="number"
                  min="5"
                  max="3600"
                  className="tnum"
                  value={every}
                  onChange={(e) => setEvery(e.target.value)}
                />
              </Field>
            </section>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">
                常见探测地址一键填入（也可在上方输入框自由自定义）：
              </div>
              <div className="flex flex-wrap gap-1.5">
                {kind === "http"
                  ? HTTP_PROBE_PRESETS.map((p) => {
                      const active = (form.target ?? "").trim() === p.url
                      return (
                        <button
                          key={p.url}
                          type="button"
                          onClick={() => {
                            setForm((f) => ({
                              ...f,
                              target: p.url,
                              name: f.name?.trim() ? f.name : p.name,
                              chain: f.chain?.trim() ? f.chain : p.chain,
                            }))
                            setExpectCode(String(p.expectCode))
                          }}
                          className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${
                            active
                              ? "border-primary bg-primary/10 font-medium text-primary"
                              : "border-border bg-muted/35 text-muted-foreground hover:bg-muted hover:text-foreground"
                          }`}
                        >
                          {p.label}
                        </button>
                      )
                    })
                  : NET_PROBE_PRESETS.map((p) => {
                      const nextTarget = kind === "icmp" ? p.icmp : p.tcp
                      const active = (form.target ?? "").trim() === nextTarget
                      return (
                        <button
                          key={p.tcp}
                          type="button"
                          onClick={() => {
                            setForm((f) => ({
                              ...f,
                              target: nextTarget,
                              name: f.name?.trim() ? f.name : p.name,
                            }))
                          }}
                          className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${
                            active
                              ? "border-primary bg-primary/10 font-medium text-primary"
                              : "border-border bg-muted/35 text-muted-foreground hover:bg-muted hover:text-foreground"
                          }`}
                        >
                          {p.label}
                        </button>
                      )
                    })}
              </div>
            </div>

            {kind === "http" && (
              <section className="grid gap-4 rounded-xl border bg-muted/25 p-4 sm:grid-cols-2">
                <Field
                  label="期望状态码"
                  hint="留空或填 0 表示 2xx / 3xx（200–399）均正常；填具体码（如 200）精确匹配"
                >
                  <Input
                    type="number"
                    min="0"
                    max="599"
                    className="tnum bg-background"
                    value={expectCode}
                    onChange={(e) => setExpectCode(e.target.value)}
                    placeholder="0（2xx / 3xx 均通过）"
                  />
                </Field>
                <Field
                  label="响应关键词断言"
                  hint="非空时要求响应体前 16 KiB 包含此子串，不匹配则判定探测失败"
                >
                  <Input
                    maxLength={128}
                    spellCheck={false}
                    className="bg-background"
                    value={form.expect_keyword ?? ""}
                    onChange={(e) => setForm({ ...form, expect_keyword: e.target.value })}
                    placeholder="可选，例如 ok 或 healthy"
                  />
                </Field>
              </section>
            )}

            <Field
              label="链路说明（可选）"
              hint="可选，用于首页卡片悬停说明与详情页 Ping 顶部链路注解"
            >
              <Input
                maxLength={200}
                value={form.chain ?? ""}
                onChange={(e) => setForm({ ...form, chain: e.target.value })}
                placeholder="OVH → PROWEE → ATT5 → OpenAI API"
              />
            </Field>

            <section className="space-y-3 border-t pt-4">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-sm font-medium">运行节点</h3>
                <span className="tnum text-xs text-muted-foreground">
                  已选 {ticked.length} / {nodes.length}
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-muted-foreground">按区域快选：</span>
                  <button
                    type="button"
                    disabled={!overseasIds.length}
                    title="排除中国大陆 / 香港 / 澳门及尚未识别地区的节点"
                    onClick={() => setForm((f) => ({ ...f, nodes: overseasIds }))}
                    className={`rounded-md border px-2 py-1 text-[11px] transition-colors disabled:pointer-events-none disabled:opacity-50 ${
                      overseasIds.length > 0 && matchesIds(overseasIds)
                        ? "border-primary bg-primary/10 font-medium text-primary"
                        : "border-border bg-muted/35 text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    仅海外节点 ({overseasIds.length})
                  </button>
                  <button
                    type="button"
                    disabled={!domesticIds.length}
                    onClick={() => setForm((f) => ({ ...f, nodes: domesticIds }))}
                    className={`rounded-md border px-2 py-1 text-[11px] transition-colors disabled:pointer-events-none disabled:opacity-50 ${
                      domesticIds.length > 0 && matchesIds(domesticIds)
                        ? "border-primary bg-primary/10 font-medium text-primary"
                        : "border-border bg-muted/35 text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    仅国内/港澳 ({domesticIds.length})
                  </button>
                  <button
                    type="button"
                    disabled={!nodes.length}
                    onClick={() => setForm((f) => ({ ...f, nodes: nodes.map((n) => n.id) }))}
                    className={`rounded-md border px-2 py-1 text-[11px] transition-colors disabled:pointer-events-none disabled:opacity-50 ${
                      nodes.length > 0 && ticked.length === nodes.length
                        ? "border-primary bg-primary/10 font-medium text-primary"
                        : "border-border bg-muted/35 text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    disabled={!ticked.length}
                    onClick={() => setForm((f) => ({ ...f, nodes: [] }))}
                    className="rounded-md border border-border bg-muted/35 px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                  >
                    清空
                  </button>
                </div>
                {unknownCount > 0 && (
                  <p className="text-[11px] text-near">
                    另有 {unknownCount} 台尚未识别地区的节点未自动勾选，请手动确认
                  </p>
                )}
                <p className="text-[11px] text-muted-foreground">
                  未勾选探测的节点在前台卡片将自动显示主题中配置的占位微条（如「OpenAI 响应 · 关闭」），可在「外观 → 主题设置」自定义文案与颜色。
                </p>
              </div>
              <NodePicker nodes={nodes} chosen={chosen} onPick={pick} />
              <OptionRow title="新节点自动加入" hint="以后添加的节点自动运行此探测任务" toggle>
                <Switch checked={!!form.auto_join} onCheckedChange={(v) => setForm({ ...form, auto_join: v })} />
              </OptionRow>
              <OptionRow
                title="置顶到首页卡片"
                hint="开启后，在对应节点首页卡片底部直接展示该任务的近期响应微柱（如 OpenAI 响应、三网主线路）"
                toggle
              >
                <Switch checked={!!form.card_pin} onCheckedChange={(v) => setForm({ ...form, card_pin: v })} />
              </OptionRow>
            </section>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function NodeProbesForm({
  node,
  tasks,
  onClose,
  onSaved,
}: {
  node: Node
  tasks: PingTask[]
  onClose: () => void
  onSaved: () => void
}) {
  const [base] = useState(() => tasks.filter((t) => t.nodes.includes(node.id)).map((t) => t.id))
  const [chosen, setChosen] = useState(() => new Set(base))
  const [saving, setSaving] = useState(false)
  const ticked = tasks.filter((t) => chosen.has(t.id)).map((t) => t.id)

  const pick = (list: PingTask[], on: boolean) =>
    setChosen((c) => {
      const next = new Set(c)
      for (const t of list) {
        if (on) next.add(t.id)
        else next.delete(t.id)
      }
      return next
    })

  async function save() {
    setSaving(true)
    try {
      await api(`/nodes/${node.id}/ping-tasks`, { method: "PUT", body: JSON.stringify({ tasks: ticked, base }) })
      toast.success("已保存，正在下发")
      onClose()
      onSaved()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>「{nameText(node.name)}」的探测任务</DialogTitle>
        </DialogHeader>
        <form noValidate className="contents" onSubmit={(e) => { e.preventDefault(); save() }}>
          <section className="min-w-0 space-y-3">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-medium">运行的监控</h3>
              <span className="tnum text-xs text-muted-foreground">
                已选 {ticked.length} / {tasks.length}
              </span>
            </div>
            <ProbePicker tasks={tasks} chosen={chosen} onPick={pick} />
          </section>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function PingByNode({
  nodes,
  tasks,
  isAdmin,
  reload,
}: {
  nodes: Node[]
  tasks: PingTask[]
  isAdmin: boolean
  reload: () => void
}) {
  const [query, setQuery] = useState("")
  const [group, setGroup] = useGroupFilter(nodes)
  const [editing, setEditing] = useState<Node | null>(null)
  const visible = inGroup(searchNodes(nodes, query), group)
  const owned = new Map(nodes.map((n) => [n.id, [] as PingTask[]]))
  for (const t of tasks) for (const id of t.nodes) owned.get(id)?.push(t)

  return (
    <>
      <div className="flex gap-2">
        <NodeSearch className="min-w-0 flex-1 sm:w-64 sm:flex-none" value={query} onChange={setQuery} />
        <GroupFilter nodes={nodes} value={group} onChange={setGroup} className="w-32" />
      </div>
      <Card className="overflow-x-auto p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-[32%]">节点</TableHead>
              <TableHead>探测任务</TableHead>
              {isAdmin && <TableHead className="w-13 text-right">操作</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((n) => {
              const mine = owned.get(n.id) ?? []
              const names = mine.map((t) => t.name).join("、")
              return (
                <TableRow key={n.id}>
                  <TableCell className="whitespace-normal">
                    <div className="font-medium text-balance break-keep">
                      {nameText(n.name)}
                      {n.country && "\u2007"}
                      {n.country && <CountryBadge code={n.country} pinned={!!n.country_pin} />}
                    </div>
                    {n.group && <div className="text-xs text-balance text-muted-foreground">{n.group}</div>}
                  </TableCell>
                  <TableCell className="max-w-0 text-sm">
                    {mine.length ? (
                      <div className="truncate" title={names}>
                        <span className="tnum">{mine.length} 个</span>
                        <span className="text-muted-foreground"> · {names}</span>
                      </div>
                    ) : (
                      <span className="text-muted-foreground">未配置</span>
                    )}
                  </TableCell>
                  {isAdmin && (
                    <TableCell className="text-right">
                      <Button variant="ghost" size="icon" onClick={() => setEditing(n)} title="选择监控" aria-label="选择监控">
                        <Pencil />
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
              )
            })}
            {!visible.length && (
              <TableRow>
                <TableCell colSpan={isAdmin ? 3 : 2} className="py-10 text-center text-sm text-muted-foreground">
                  {nodes.length ? "没有匹配的节点" : "还没有节点"}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      {isAdmin && editing && <NodeProbesForm node={editing} tasks={tasks} onClose={() => setEditing(null)} onSaved={reload} />}
    </>
  )
}

function DomainDaysBadge({ days, alertDays = 14 }: { days: number; alertDays?: number }) {
  const tone =
    days < 0
      ? "border-over/40 bg-over/10 text-over"
      : days <= alertDays
        ? "border-near/40 bg-near/10 text-near"
        : "border-border text-muted-foreground"
  const text = days < 0 ? `域名过期 ${Math.abs(days)} 天` : `域名剩 ${days} 天`
  return (
    <Badge variant="outline" className={`tnum font-normal ${tone}`}>
      {text}
    </Badge>
  )
}

function BoolStatusBadge({
  val,
  okLabel,
  badLabel,
}: {
  val: boolean | number | null | undefined
  okLabel: string
  badLabel: string
}) {
  if (val === null || val === undefined) return null
  const ok = val === true || val === 1
  return (
    <Badge
      variant="outline"
      className={`font-normal ${
        ok
          ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          : "border-over/40 bg-over/10 text-over"
      }`}
    >
      {ok ? okLabel : badLabel}
    </Badge>
  )
}

function DomainWatchDialog({
  initial,
  onClose,
  onSaved,
}: {
  initial: Partial<DomainWatch>
  onClose: () => void
  onSaved: () => void
}) {
  const isEdit = typeof initial.id === "number"
  const [name, setName] = useState(initial.name ?? "")
  const [domain, setDomain] = useState(initial.domain ?? "")
  const [port, setPort] = useState(String(initial.port ?? 443))
  const [expectDns, setExpectDns] = useState(initial.expect_dns ?? "")
  const [intervalSecs, setIntervalSecs] = useState(String(initial.interval_secs ?? 3600))
  const [alertDays, setAlertDays] = useState(String(initial.alert_days ?? 14))
  const [saving, setSaving] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const cleanName = name.trim()
    const cleanDomain = domain.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "")
    if (!cleanName || !cleanDomain) return toast.error("请填写监控名称和域名")
    const p = Number(port)
    if (!Number.isInteger(p) || p < 1 || p > 65535) return toast.error("TLS 端口请填 1–65535 之间的整数")
    const iv = Number(intervalSecs)
    if (!Number.isInteger(iv) || iv < 60 || iv > 86400) return toast.error("巡检间隔请填 60–86400 秒之间的整数")
    const ad = Number(alertDays)
    if (!Number.isInteger(ad) || ad < 1 || ad > 365) return toast.error("提前预警天数请填 1–365 之间的整数")

    const payload = {
      name: cleanName,
      domain: cleanDomain,
      port: p,
      expect_dns: expectDns.trim(),
      interval_secs: iv,
      alert_days: ad,
    }
    setSaving(true)
    try {
      if (isEdit) {
        await updateDomainWatch(initial.id!, payload)
        toast.success(`域名监控「${cleanName}」已更新`)
      } else {
        await createDomainWatch(payload)
        toast.success(`域名监控「${cleanName}」已添加`)
      }
      onClose()
      onSaved()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{isEdit ? "编辑域名与证书链监控" : "添加域名与证书链监控"}</DialogTitle>
          <DialogDescription>
            自动查询 RDAP 注册到期日、TLS 证书有效期与中间证书链完整性，并校验权威 DNS 解析防止劫持。
          </DialogDescription>
        </DialogHeader>
        <form noValidate onSubmit={submit} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="监控名称">
              <Input
                autoFocus={!isEdit}
                maxLength={64}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：主站核心域名"
              />
            </Field>
            <Field label="域名 (Domain)" hint="不含协议头，如 example.com">
              <Input
                maxLength={190}
                spellCheck={false}
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                placeholder="example.com"
              />
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="TLS 端口">
              <Input
                type="number"
                min={1}
                max={65535}
                className="tnum"
                value={port}
                onChange={(e) => setPort(e.target.value)}
              />
            </Field>
            <Field label="巡检间隔（秒）">
              <Input
                type="number"
                min={60}
                max={86400}
                className="tnum"
                value={intervalSecs}
                onChange={(e) => setIntervalSecs(e.target.value)}
              />
            </Field>
            <Field label="预警阈值（天）">
              <Input
                type="number"
                min={1}
                max={365}
                className="tnum"
                value={alertDays}
                onChange={(e) => setAlertDays(e.target.value)}
              />
            </Field>
          </div>

          <Field
            label="期望 DNS 解析 IP（可选，防劫持断言）"
            hint="逗号分隔期望的 A / AAAA 解析结果；非空时若实际解析偏离将立即触发 DNS 劫持告警"
          >
            <Input
              spellCheck={false}
              className="font-mono text-xs"
              value={expectDns}
              onChange={(e) => setExpectDns(e.target.value)}
              placeholder="例如：203.0.113.10, 2001:db8::1（留空则不校验固定 IP）"
            />
          </Field>

          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "保存中…" : "保存"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function DomainWatchesFold({ isAdmin }: { isAdmin: boolean }) {
  const [watches, setWatches] = useState<DomainWatch[]>([])
  const [editing, setEditing] = useState<Partial<DomainWatch> | null>(null)
  const [deleting, setDeleting] = useState<DomainWatch | null>(null)
  const [checkingId, setCheckingId] = useState<number | null>(null)
  const [removing, setRemoving] = useState(false)

  const load = useCallback(() => {
    listDomainWatches()
      .then(setWatches)
      .catch(() => {})
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function runCheck(w: DomainWatch) {
    setCheckingId(w.id)
    try {
      await checkDomainWatch(w.id)
      toast.success(`已完成「${w.domain}」即时巡检`)
      load()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setCheckingId(null)
    }
  }

  async function confirmRemove() {
    if (!deleting) return
    setRemoving(true)
    try {
      await deleteDomainWatch(deleting.id)
      toast.success(`已删除域名监控「${deleting.name}」`)
      setDeleting(null)
      load()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setRemoving(false)
    }
  }

  const issueCount = watches.filter(
    (w) =>
      w.chain_ok === false
      || w.chain_ok === 0
      || w.dns_ok === false
      || w.dns_ok === 0
      || (typeof w.domain_days === "number" && w.domain_days <= w.alert_days)
      || (typeof w.cert_days === "number" && w.cert_days <= w.alert_days),
  ).length

  return (
    <AdvancedFold
      title="域名到期 (RDAP) · DNS 防劫持 · 证书链监控"
      summary="由 Hub 定期巡检域名注册到期天数、SSL 证书及中间证书链完整性与权威 DNS 解析一致性"
      badge={
        <div className="flex items-center gap-1.5">
          {issueCount > 0 && (
            <Badge variant="outline" className="tnum border-over/40 bg-over/10 font-normal text-over">
              {issueCount} 项预警
            </Badge>
          )}
          <Badge variant={watches.length > 0 ? "secondary" : "outline"} className="tnum font-normal">
            {watches.length} 个域名
          </Badge>
        </div>
      }
      onOpen={load}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <GlobeLock className="size-3.5 shrink-0" />
          <span>防止因忘记续费域名、缺少中间证书导致移动端报错或上游 DNS 污染劫持。</span>
        </span>
        {isAdmin && (
          <Button
            size="sm"
            onClick={() =>
              setEditing({
                name: "",
                domain: "",
                port: 443,
                expect_dns: "",
                interval_secs: 3600,
                alert_days: 14,
              })
            }
          >
            <Plus className="size-4" /> 添加域名监控
          </Button>
        )}
      </div>

      {watches.length > 0 ? (
        <div className="divide-y rounded-xl border bg-muted/15 px-3.5">
          {watches.map((w) => {
            const hasDomainDays = typeof w.domain_days === "number"
            const hasCertDays = typeof w.cert_days === "number"
            return (
              <div key={w.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{w.name}</span>
                    <code className="tnum rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                      {w.domain}:{w.port}
                    </code>
                    {w.expect_dns && (
                      <span className="tnum text-muted-foreground">期望 IP: {w.expect_dns}</span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {hasDomainDays && <DomainDaysBadge days={w.domain_days!} alertDays={w.alert_days} />}
                    {hasCertDays && <CertDaysBadge days={w.cert_days!} />}
                    <BoolStatusBadge val={w.chain_ok} okLabel="证书链完整" badLabel="证书链缺失/异常" />
                    <BoolStatusBadge val={w.dns_ok} okLabel="DNS 正常" badLabel="DNS 偏离/劫持" />
                    {!hasDomainDays && !hasCertDays && w.chain_ok == null && w.dns_ok == null && (
                      <span className="text-muted-foreground">等待首次检测</span>
                    )}
                  </div>

                  {(w.resolved_ips || w.last_error) && (
                    <div className="tnum flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      {w.resolved_ips && <span>解析结果: {w.resolved_ips}</span>}
                      {w.last_error && <span className="text-over">异常: {w.last_error}</span>}
                    </div>
                  )}
                </div>

                {isAdmin && (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={checkingId === w.id}
                      onClick={() => runCheck(w)}
                    >
                      <Play className="size-3" /> {checkingId === w.id ? "检测中…" : "立即检测"}
                    </Button>
                    <Button size="icon" variant="ghost" title="编辑" aria-label="编辑域名监控" onClick={() => setEditing(w)}>
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      title="删除"
                      aria-label="删除域名监控"
                      onClick={() => setDeleting(w)}
                    >
                      <Trash2 className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed py-6 text-center text-xs text-muted-foreground">
          暂未配置域名监控。点击「添加域名监控」即可开启 RDAP 注册期、SSL 证书链与权威 DNS 巡检。
        </div>
      )}

      {isAdmin && editing && (
        <DomainWatchDialog initial={editing} onClose={() => setEditing(null)} onSaved={load} />
      )}

      {isAdmin && deleting && (
        <ConfirmDialog
          title={`删除域名监控「${deleting.name}」？`}
          description={`将停止对 ${deleting.domain} 的 RDAP、DNS 与证书链巡检。`}
          confirmLabel="确认删除"
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={confirmRemove}
        />
      )}
    </AdvancedFold>
  )
}

function PushMonitorSnippetPanel({
  origin,
  monitor,
  defaultMode = "curl",
}: {
  origin: string
  monitor: PushMonitor
  defaultMode?: "curl" | "e2e"
}) {
  const [mode, setMode] = useState<"curl" | "e2e">(defaultMode)
  const [targetUrl, setTargetUrl] = useState("https://www.google.com/generate_204")
  const curlCmd = pushMonitorCurl(origin, monitor)
  const tokenOrUrl = monitor.token?.trim() || monitor.push_url?.trim() || monitor.url?.trim() || ""
  const e2eScript = pushMonitorE2EScript(origin, tokenOrUrl, targetUrl)
  const activeText = mode === "curl" ? curlCmd : e2eScript

  return (
    <div className="space-y-2.5 rounded-lg border bg-background/80 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments
          label="上报脚本模式"
          value={mode}
          onPick={setMode}
          options={[
            { key: "curl", label: "一行 curl 心跳" },
            { key: "e2e", label: "家庭→中转→落地 E2E 探测脚本" },
          ]}
        />
        <Button
          size="xs"
          variant="outline"
          onClick={() => copy(activeText, mode === "curl" ? "已复制打卡 curl 命令" : "已复制 E2E 探测脚本")}
        >
          <Copy className="size-3" /> {mode === "curl" ? "一键复制 curl" : "一键复制 E2E 脚本"}
        </Button>
      </div>
      {mode === "e2e" && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="shrink-0 text-muted-foreground">探测目标 URL：</span>
            <Input
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              spellCheck={false}
              className="h-7 min-w-48 flex-1 font-mono text-xs"
              placeholder="https://cp.cloudflare.com/generate_204"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">常用预设：</span>
            {HTTP_PROBE_PRESETS.map((p) => {
              const active = targetUrl.trim() === p.url
              return (
                <button
                  key={p.url}
                  type="button"
                  onClick={() => setTargetUrl(p.url)}
                  className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                    active
                      ? "border-primary bg-primary/10 font-medium text-primary"
                      : "border-border bg-muted/35 text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  {p.label}
                </button>
              )
            })}
          </div>
        </div>
      )}
      <Command className="max-h-64 bg-muted/35 font-mono">{activeText}</Command>
    </div>
  )
}

type PushDisplayMode = "standard" | "card" | "active" | "exit"

function parsePushDisplayMode(groupName?: string): { mode: PushDisplayMode; exitTag: string } {
  const raw = (groupName || "").trim()
  const lower = raw.toLowerCase()
  if (lower === "card") return { mode: "card", exitTag: "" }
  if (lower === "active") return { mode: "active", exitTag: "" }
  if (lower.startsWith("exit:")) return { mode: "exit", exitTag: raw.slice(5).trim() }
  return { mode: "standard", exitTag: "" }
}

function formatPushGroupName(mode: PushDisplayMode, exitTag: string): string {
  if (mode === "card") return "card"
  if (mode === "active") return "active"
  if (mode === "exit") {
    const tag = exitTag.trim()
    return tag ? `exit:${tag}` : ""
  }
  return ""
}

function pushPlacementBadge(groupName?: string, nodeId?: number | null): { label: string; cls: string } | null {
  const { mode, exitTag } = parsePushDisplayMode(groupName)
  if (mode === "card") {
    return { label: "仅卡片展示", cls: "border-violet-500/35 bg-violet-500/10 text-violet-700 dark:text-violet-300" }
  }
  if (mode === "active") {
    return { label: "顶栏动态主出口", cls: "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300" }
  }
  if (mode === "exit") {
    return {
      label: exitTag ? `顶栏备用 (${exitTag})` : "顶栏备用出口",
      cls: "border-cyan-500/35 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
    }
  }
  if (nodeId != null) {
    return { label: "顶栏 + 卡片", cls: "border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300" }
  }
  return { label: "仅顶栏展示", cls: "border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300" }
}

function PushMonitorDialog({
  initial,
  nodes,
  onClose,
  onSaved,
}: {
  initial: Partial<PushMonitor>
  nodes: Node[]
  onClose: () => void
  onSaved: (created?: PushMonitor) => void
}) {
  const isEdit = typeof initial.id === "number"
  const parsedMode = parsePushDisplayMode(initial.group_name)
  const [name, setName] = useState(initial.name ?? "")
  const [intervalSecs, setIntervalSecs] = useState(String(initial.interval_secs ?? 60))
  const [graceSecs, setGraceSecs] = useState(String(initial.grace_secs ?? 60))
  const [alertAfter, setAlertAfter] = useState(String(initial.alert_after ?? 3))
  const [isPublic, setIsPublic] = useState(isEdit ? Boolean(initial.public) : true)
  const [displayMode, setDisplayMode] = useState<PushDisplayMode>(parsedMode.mode)
  const [exitTag, setExitTag] = useState(parsedMode.exitTag)
  const [nodeId, setNodeId] = useState<number | null>(initial.node_id ?? null)
  const [chain, setChain] = useState(initial.chain ?? "")
  const [saving, setSaving] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const cleanName = name.trim()
    if (!cleanName) return toast.error("请填写看门狗任务名称")
    const iv = Number(intervalSecs)
    const gr = Number(graceSecs)
    const aa = Number(alertAfter)
    if (!Number.isInteger(iv) || iv < 15 || iv > 604800) {
      return toast.error("期望打卡周期需填 15–604800 秒之间的整数")
    }
    if (!Number.isInteger(gr) || gr < 5 || gr > 86400) {
      return toast.error("超时宽限期需填 5–86400 秒之间的整数")
    }
    if (!Number.isInteger(aa) || aa < 1 || aa > 20) {
      return toast.error("连续失败告警阈值需填 1–20 之间的整数")
    }
    if (displayMode === "card" && nodeId === null) {
      return toast.error("「仅节点卡片展示」模式必须选择一个关联节点")
    }
    if (displayMode === "exit" && !exitTag.trim()) {
      return toast.error("「顶栏备用出口」模式请填写出口匹配标签（如 PO0-HK 或 DMIT-MALIBU）")
    }
    const cleanChain = chain.trim()
    const nextGroupName = formatPushGroupName(displayMode, exitTag)

    setSaving(true)
    try {
      if (isEdit) {
        await updatePushMonitor(initial.id!, {
          name: cleanName,
          group_name: nextGroupName,
          interval_secs: iv,
          grace_secs: gr,
          ...(initial.notify !== undefined ? { notify: initial.notify } : {}),
          public: isPublic,
          node_id: nodeId,
          chain: cleanChain,
          alert_after: aa,
        })
        toast.success(`心跳监控「${cleanName}」已更新`)
        onClose()
        onSaved()
      } else {
        const created = await createPushMonitor({
          name: cleanName,
          group_name: nextGroupName,
          interval_secs: iv,
          grace_secs: gr,
          public: isPublic,
          node_id: nodeId,
          chain: cleanChain,
          alert_after: aa,
        })
        toast.success(`被动心跳「${cleanName}」已创建`)
        onClose()
        onSaved({
          ...created,
          name: created.name || cleanName,
          group_name: created.group_name ?? nextGroupName,
          interval_secs: created.interval_secs ?? iv,
          grace_secs: created.grace_secs ?? gr,
          public: created.public ?? isPublic,
          node_id: created.node_id !== undefined ? created.node_id : nodeId,
          chain: created.chain ?? cleanChain,
          alert_after: created.alert_after ?? aa,
          last_push_at: created.last_push_at ?? 0,
          last_status: created.last_status ?? "pending",
        })
      }
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{isEdit ? "编辑被动心跳 / 端到端链路监控" : "新建被动心跳 / 端到端链路监控"}</DialogTitle>
          <DialogDescription>
            生成专属 Webhook 打卡地址，适合 Cron 定时任务、内网服务存活或家庭→中转→落地端到端链路延迟上报。
          </DialogDescription>
        </DialogHeader>
        <form noValidate onSubmit={submit} className="space-y-4">
          <Field label="任务名称">
            <Input
              autoFocus={!isEdit}
              maxLength={64}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：家中→品川→落地 E2E 或 每日数据库备份 Cron"
            />
          </Field>

          <div className="grid grid-cols-2 gap-4">
            <Field label="期望周期（秒）" hint="如 60 = 每分钟，300 = 每 5 分钟">
              <Input
                type="number"
                min={15}
                max={604800}
                className="tnum"
                value={intervalSecs}
                onChange={(e) => setIntervalSecs(e.target.value)}
              />
            </Field>
            <Field label="宽限缓冲（秒）" hint="超出周期+缓冲判为失联">
              <Input
                type="number"
                min={5}
                max={86400}
                className="tnum"
                value={graceSecs}
                onChange={(e) => setGraceSecs(e.target.value)}
              />
            </Field>
          </div>

          <Field
            label="连续失败告警阈值（次）"
            hint="连续失败达到指定次数才触发告警，恢复后通知 1 次，避免瞬时抖动误报（范围 1–20，默认 3）"
          >
            <Input
              type="number"
              min={1}
              max={20}
              className="tnum"
              value={alertAfter}
              onChange={(e) => setAlertAfter(e.target.value)}
            />
          </Field>

          <OptionRow
            title="公开展示到首页"
            hint="开启后按下方「展示位置」呈现在首页顶部「关键链路监控」栏或对应节点卡片"
            toggle
          >
            <Switch checked={isPublic} onCheckedChange={setIsPublic} />
          </OptionRow>

          <Field
            label="首页展示位置与模式"
            hint="自由控制显示在顶部关键链路栏、仅显示在某张节点卡片，或开启顶栏活跃出口自动去重"
          >
            <Select value={displayMode} onValueChange={(v) => setDisplayMode(v as PushDisplayMode)}>
              <SelectTrigger className="w-full" aria-label="展示位置与模式">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                <SelectItem value="standard">常驻顶部关键链路栏（若绑定节点则卡片同步显示）</SelectItem>
                <SelectItem value="card">仅显示在关联节点卡片（不占顶部栏位置 · 推荐）</SelectItem>
                <SelectItem value="active">顶部动态主出口（配合 ?title= 括号内标签自动去重备用出口）</SelectItem>
                <SelectItem value="exit">顶部备用出口（主出口切到同标签时自动隐身）</SelectItem>
              </SelectContent>
            </Select>
          </Field>

          {displayMode === "exit" && (
            <Field
              label="备用出口匹配标签"
              hint="需与动态主出口标题括号内文字一致，例如 PO0-HK、KFC-JP、PO0-US、DMIT-MALIBU"
            >
              <Input
                maxLength={48}
                value={exitTag}
                onChange={(e) => setExitTag(e.target.value)}
                placeholder="例如：PO0-HK 或 DMIT-MALIBU"
              />
            </Field>
          )}

          <Field label="关联节点（可选）" hint="绑定到特定节点后，微柱与 E2E 详情曲线将呈现在该节点卡片上">
            <Select
              value={nodeId === null ? "none" : String(nodeId)}
              onValueChange={(v) => setNodeId(v === "none" ? null : Number(v))}
            >
              <SelectTrigger className="w-full" aria-label="关联节点">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                <SelectItem value="none">不关联节点（仅顶部全局状态灯）</SelectItem>
                {nodes.map((n) => (
                  <SelectItem key={n.id} value={String(n.id)}>
                    <span className="flex items-center gap-1.5">
                      {n.country && <CountryBadge code={n.country} compact />}
                      <span>{n.name}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field label="多跳链路路径（可选）">
            <Input
              maxLength={200}
              value={chain}
              onChange={(e) => setChain(e.target.value)}
              placeholder="家中 Debian → 品川 HTTPS → WireGuard → 落地服务"
            />
          </Field>

          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "保存中…" : isEdit ? "保存修改" : "创建并生成打卡地址"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function PushMonitorsFold({ site, nodes, isAdmin }: { site: string; nodes: Node[]; isAdmin: boolean }) {
  const origin = (site || location.origin).replace(/\/$/, "")
  const [monitors, setMonitors] = useState<PushMonitor[]>([])
  const [editing, setEditing] = useState<Partial<PushMonitor> | null>(null)
  const [latestIssued, setLatestIssued] = useState<PushMonitor | null>(null)
  const [issuedById, setIssuedById] = useState<Record<number, PushMonitor>>({})
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [deleting, setDeleting] = useState<PushMonitor | null>(null)
  const [removing, setRemoving] = useState(false)

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])

  const load = useCallback(() => {
    listPushMonitors()
      .then(setMonitors)
      .catch(() => {})
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function confirmRemove() {
    if (!deleting) return
    setRemoving(true)
    try {
      await deletePushMonitor(deleting.id)
      toast.success(`已删除心跳看门狗「${deleting.name}」`)
      if (latestIssued?.id === deleting.id) setLatestIssued(null)
      if (expandedId === deleting.id) setExpandedId(null)
      setDeleting(null)
      load()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setRemoving(false)
    }
  }

  const downCount = monitors.filter((m) => m.last_status === "down" || m.last_status === "fail").length

  return (
    <AdvancedFold
      title="被动心跳看门狗 · 端到端链路监控 (Push Monitor / E2E)"
      summary="反向心跳探活与家庭→中转→落地 E2E 链路拨测：脚本定时上报延迟与状态，支持公开状态灯、节点 60 格 E2E 细柱与连续失败防抖告警"
      badge={
        <div className="flex items-center gap-1.5">
          {downCount > 0 && (
            <Badge variant="outline" className="tnum border-over/40 bg-over/10 font-normal text-over">
              {downCount} 项失联
            </Badge>
          )}
          <Badge variant={monitors.length > 0 ? "secondary" : "outline"} className="tnum font-normal">
            {monitors.length} 个看门狗
          </Badge>
        </div>
      }
      onOpen={load}
    >
      <div className="rounded-xl border border-sky-500/25 bg-sky-500/[0.04] p-3.5 text-xs leading-relaxed">
        <div className="mb-2 flex items-center gap-1.5 font-semibold text-foreground">
          <Sparkles className="size-3.5 text-sky-600 dark:text-sky-400" />
          <span>配置指南：如何自助添加「顶部关键链路监控」与「节点卡片专属监控」</span>
        </div>
        <div className="grid gap-2.5 md:grid-cols-2">
          <div className="space-y-1 rounded-lg border bg-background/70 p-2.5">
            <div className="font-medium text-foreground">① 添加首页顶部「关键链路监控」</div>
            <p className="text-muted-foreground">
              点击右上角「新建心跳看门狗」→ 开启<strong>公开展示到首页</strong> → 展示位置选
              <strong>常驻顶部关键链路栏</strong>（不绑节点）。复制生成的 Webhook 地址，在软路由/本机用 Cron 每分钟执行：
            </p>
            <code className="block overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
              curl -fsS &quot;{origin}/api/push/&lt;TOKEN&gt;?status=ok&amp;ping=85&amp;msg=OK&quot;
            </code>
            <p className="text-[11px] text-muted-foreground">
              进阶去重：将第 1 条设为<strong>顶部动态主出口</strong>并在请求附加{" "}
              <code>&amp;title=家庭→当前出口(PO0-HK)</code>，其余出口设为<strong>顶部备用出口</strong>并填相同标签{" "}
              <code>PO0-HK</code>，切换出口时顶栏自动去重不重复显示。
            </p>
          </div>
          <div className="space-y-1 rounded-lg border bg-background/70 p-2.5">
            <div className="font-medium text-foreground">② 添加「节点卡片专属监控」（不占顶部栏）</div>
            <p className="text-muted-foreground">
              新建看门狗 → 开启<strong>公开展示到首页</strong> → 展示位置选
              <strong>仅显示在关联节点卡片</strong> → 在「关联节点」选择目标 VPS（如 <code>PO0-HK</code>）。
            </p>
            <p className="text-muted-foreground">
              <strong>免脚本节点互测玩法（如中转机 → 落地机）</strong>：建好卡片监控后记住左侧编号（如{" "}
              <code>#12</code>），回到上方「新建探测任务」选择 ICMP/TCP、目标填落地机 IP、勾选来源中转机、在「链路路径」填{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">push:12</code>
              ，主控端会自动把实测延迟同步到目标卡片且不污染三网矩阵。
            </p>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <HeartPulse className="size-3.5 shrink-0" />
          <span>
            上报参数：<code>?status=ok|fail&amp;ping=85&amp;msg=摘要&amp;title=动态标题&amp;node=节点名|none</code>
          </span>
        </span>
        <div className="flex items-center gap-2">
          <Button size="xs" variant="outline" onClick={load}>
            <RefreshCw className="size-3" /> 刷新打卡状态
          </Button>
          {isAdmin && (
            <Button
              size="sm"
              onClick={() =>
                setEditing({
                  name: "",
                  interval_secs: 60,
                  grace_secs: 60,
                  alert_after: 3,
                  public: false,
                  node_id: null,
                  chain: "",
                })
              }
            >
              <Plus className="size-4" /> 新建心跳看门狗
            </Button>
          )}
        </div>
      </div>

      {latestIssued && (
        <div className="space-y-2.5 rounded-xl border border-emerald-500/35 bg-emerald-500/5 p-3.5 text-xs">
          <div className="font-medium text-emerald-700 dark:text-emerald-300">
            「{latestIssued.name}」专属上报凭证已生成，可直接复制一行 curl 或端到端探测脚本：
          </div>
          <PushMonitorSnippetPanel origin={origin} monitor={latestIssued} />
        </div>
      )}

      {monitors.length > 0 ? (
        <div className="divide-y rounded-xl border bg-muted/15 px-3.5">
          {monitors.map((raw) => {
            const m = {
              ...issuedById[raw.id],
              ...raw,
              token: raw.token || issuedById[raw.id]?.token,
              push_url: raw.push_url || issuedById[raw.id]?.push_url,
            }
            const isOk = m.last_status === "ok" || m.last_status === "up"
            const isDown = m.last_status === "down" || m.last_status === "fail"
            const statusTone = isOk
              ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : isDown
                ? "border-over/40 bg-over/10 text-over"
                : "border-border text-muted-foreground"
            const statusLabel = isOk ? "正常在线" : isDown ? "超时/失败" : "等待首次打卡"
            const hasToken = Boolean(m.token || m.push_url || m.url)
            const boundNode = m.node_id != null ? nodeById.get(m.node_id) : undefined
            const threshold = typeof m.alert_after === "number" && m.alert_after > 0 ? m.alert_after : 3
            const isExpanded = expandedId === m.id

            return (
              <div key={m.id} className="space-y-2.5 py-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="tnum rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                        #{m.id}
                      </span>
                      <span className="text-sm font-medium">{m.name}</span>
                      <Badge variant="outline" className={`font-normal ${statusTone}`}>
                        {statusLabel}
                      </Badge>
                      {m.public &&
                        (() => {
                          const pb = pushPlacementBadge(m.group_name, m.node_id)
                          return pb ? (
                            <Badge variant="outline" className={`font-normal ${pb.cls}`}>
                              {pb.label}
                            </Badge>
                          ) : null
                        })()}
                      {m.node_id != null && (
                        <Badge variant="secondary" className="font-normal">
                          已绑节点: {boundNode ? boundNode.name : `#${m.node_id}`}
                        </Badge>
                      )}
                      <Badge variant="outline" className="tnum font-normal text-muted-foreground">
                        失败阈值 {threshold} 次
                      </Badge>
                      {typeof m.fail_streak === "number" && m.fail_streak > 0 && (
                        <Badge variant="outline" className="tnum border-near/40 bg-near/10 font-normal text-near">
                          连败 {m.fail_streak} 次
                        </Badge>
                      )}
                      <span className="tnum text-muted-foreground">
                        周期 {m.interval_secs}s（宽限 +{m.grace_secs}s）
                      </span>
                    </div>
                    {m.chain && (
                      <div className="truncate text-xs text-muted-foreground" title={m.chain}>
                        链路: {m.chain}
                      </div>
                    )}
                    <div className="tnum flex flex-wrap items-center gap-2 text-muted-foreground">
                      <span>
                        {m.last_push_at > 0
                          ? `最近打卡 ${new Date(m.last_push_at * 1000).toLocaleString("zh-CN")}`
                          : "尚未收到打卡请求"}
                      </span>
                      {typeof m.last_ping_ms === "number" && <span>· 耗时 {m.last_ping_ms} ms</span>}
                      {m.last_msg && <span>· 备注: {m.last_msg}</span>}
                    </div>
                  </div>

                  {isAdmin && (
                    <div className="flex shrink-0 items-center gap-1">
                      {hasToken && (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => copy(pushMonitorCurl(origin, m), "已复制打卡 curl 命令")}
                        >
                          <Copy className="size-3" /> 复制 curl
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant={isExpanded ? "secondary" : "outline"}
                        onClick={() => setExpandedId(isExpanded ? null : m.id)}
                      >
                        <Terminal className="size-3" /> {isExpanded ? "收起脚本" : "E2E 脚本"}
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        title="编辑看门狗"
                        aria-label="编辑看门狗"
                        onClick={() => setEditing(m)}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        title="删除看门狗"
                        aria-label="删除看门狗"
                        onClick={() => setDeleting(m)}
                      >
                        <Trash2 className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  )}
                </div>

                {isAdmin && isExpanded && (
                  <PushMonitorSnippetPanel origin={origin} monitor={m} defaultMode="e2e" />
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed py-6 text-center text-xs text-muted-foreground">
          暂未创建被动心跳看门狗。点击「新建心跳看门狗」可获取一行式 curl 打卡命令与家庭→中转→落地 E2E 探测脚本。
        </div>
      )}

      {isAdmin && editing && (
        <PushMonitorDialog
          initial={editing}
          nodes={nodes}
          onClose={() => setEditing(null)}
          onSaved={(created) => {
            if (created) {
              setLatestIssued(created)
              if (typeof created.id === "number") {
                setIssuedById((prev) => ({ ...prev, [created.id]: created }))
              }
            }
            load()
          }}
        />
      )}

      {isAdmin && deleting && (
        <ConfirmDialog
          title={`删除心跳看门狗「${deleting.name}」？`}
          description="删除后对应的 /api/push/<token> 地址将立即失效。"
          confirmLabel="确认删除"
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={confirmRemove}
        />
      )}
    </AdvancedFold>
  )
}

const PathProbes = lazy(() => import("@/pages/PathProbes").then(({ PathProbes }) => ({ default: PathProbes })))

export function Ping({
  nodes,
  site = "",
  role = "admin",
  initialTab = "probe",
  onTabChange,
}: {
  nodes: Node[]
  site?: string
  role?: UserRole
  initialTab?: "probe" | "path"
  onTabChange?: (next: "probe" | "path") => void
}) {
  const isAdmin = role === "admin"
  const [tabChoice, setTabChoice] = useState<{ base: "probe" | "path"; value: "probe" | "path" } | null>(null)
  const tab: "probe" | "path" = !isAdmin
    ? "probe"
    : tabChoice?.base === initialTab
      ? tabChoice.value
      : initialTab
  const [tasks, setTasks] = useState<PingTask[] | null>(null)
  const [matrix24h, setMatrix24h] = useState<LatencyMatrixResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [editing, setEditing] = useState<Partial<PingTask> | null>(null)
  const [deleting, setDeleting] = useState<PingTask | null>(null)
  const [removing, setRemoving] = useState(false)
  const [view, setView] = useState<"task" | "node">("task")
  const loadSeqRef = useRef(0)

  const pickTab = (next: "probe" | "path") => {
    setTabChoice({ base: initialTab, value: next })
    onTabChange?.(next)
  }

  const load = () => {
    const seq = ++loadSeqRef.current
    void fetchLatencyMatrix(24)
      .then((res) => {
        if (seq === loadSeqRef.current) setMatrix24h(res)
      })
      .catch(() => {})
    return api<{ tasks: PingTask[] }>("/ping-tasks")
      .then((d) => {
        if (seq === loadSeqRef.current) setTasks(d.tasks)
      })
      .catch((e: Error) => {
        if (seq !== loadSeqRef.current) return
        toast.error(e.message)
        setTasks((prev) => prev ?? [])
      })
      .finally(() => {
        if (seq === loadSeqRef.current) setLoading(false)
      })
  }

  const healthSummary = useMemo(() => summarizeLatencyHealth(nodes, matrix24h), [nodes, matrix24h])

  const manualRefresh = () => {
    setLoading(true)
    load()
  }

  useEffect(() => {
    load()
    return () => {
      loadSeqRef.current++
    }
  }, [nodes.length])

  const drag = useDragOrder(tasks ?? [], "ping-tasks", load)

  async function remove() {
    if (!deleting) return
    setRemoving(true)
    try {
      await api(`/ping-tasks/${deleting.id}`, { method: "DELETE" })
      toast.success("监控已删除")
      setDeleting(null)
      load()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setRemoving(false)
    }
  }

  if (!isAdmin && !tasks) return null
  return (
    <div className="space-y-4">
      {isAdmin && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segments
            label="探测模块"
            value={tab}
            onPick={pickTab}
            options={[
              { key: "probe", label: "主动拨测" },
              { key: "path", label: "链路测速" },
            ]}
          />
        </div>
      )}

      {isAdmin && tab === "path" ? (
        <Suspense fallback={<Skeleton className="h-48 w-full" aria-label="加载链路测速" />}>
          <PathProbes />
        </Suspense>
      ) : tasks ? (
        <>
          {tasks.length > 0 && healthSummary.items.length > 0 && healthSummary.fleetAvgScore !== null && (
            <Card className="gap-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HeartPulse className="size-4 text-primary" />
                  <h3 className="text-sm font-medium">24h 线路健康评分与劣化预警</h3>
                  <Badge
                    variant="secondary"
                    className={`tnum font-semibold ${
                      healthSummary.fleetAvgScore >= 85
                        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                        : healthSummary.fleetAvgScore >= 65
                          ? "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                          : healthSummary.fleetAvgScore >= 45
                            ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                            : "bg-destructive/15 text-destructive"
                    }`}
                  >
                    全网均分 {healthSummary.fleetAvgScore}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-1" title="各节点 24h 健康热力条（点击切换按节点查看）">
                  {healthSummary.items.map(({ node, health }) => (
                    <button
                      key={node.id}
                      type="button"
                      onClick={() => setView("node")}
                      title={`${node.name} · 健康分 ${health.score}/100${health.avgMs !== null ? ` · 均延迟 ${Math.round(health.avgMs)}ms` : " · 全超时"} · 抖动 ±${Math.round(health.avgJitter)}ms · 丢包 ${health.avgLoss.toFixed(1)}%`}
                      className={`h-4 w-2.5 rounded-[3px] transition-transform hover:scale-125 ${
                        health.score >= 85
                          ? "bg-emerald-500"
                          : health.score >= 65
                            ? "bg-sky-500"
                            : health.score >= 45
                              ? "bg-amber-500"
                              : "bg-destructive"
                      }`}
                      aria-label={`${node.name} 健康分 ${health.score}`}
                    />
                  ))}
                </div>
              </div>
              {(healthSummary.lowestScore.length > 0 ||
                healthSummary.topJitter.length > 0 ||
                healthSummary.topLoss.length > 0) && (
                <div className="grid gap-2 border-t pt-2.5 text-xs sm:grid-cols-3">
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-muted-foreground">健康分最低 Top 3</div>
                    {healthSummary.lowestScore.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {healthSummary.lowestScore.map(({ node, health }) => (
                          <Badge key={`low-${node.id}`} variant="secondary" className="tnum font-normal">
                            {node.name} · {health.score}分
                          </Badge>
                        ))}
                      </div>
                    ) : (
                      <span className="text-[11px] text-emerald-600 dark:text-emerald-400">全部节点表现良好 (≥85)</span>
                    )}
                  </div>
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-muted-foreground">抖动最大 Top 3</div>
                    {healthSummary.topJitter.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {healthSummary.topJitter.map(({ node, health }) => (
                          <Badge
                            key={`jit-${node.id}`}
                            variant="secondary"
                            className="tnum bg-amber-500/12 font-normal text-amber-700 dark:text-amber-300"
                          >
                            {node.name} · ±{Math.round(health.avgJitter)}ms
                          </Badge>
                        ))}
                      </div>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">暂无明显抖动 (&lt;5ms)</span>
                    )}
                  </div>
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-muted-foreground">丢包偏高 Top 3</div>
                    {healthSummary.topLoss.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {healthSummary.topLoss.map(({ node, health }) => (
                          <Badge
                            key={`loss-${node.id}`}
                            variant="secondary"
                            className="tnum bg-destructive/12 font-normal text-destructive"
                          >
                            {node.name} · {health.avgLoss.toFixed(1)}%
                          </Badge>
                        ))}
                      </div>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">暂无异常丢包 (&lt;0.5%)</span>
                    )}
                  </div>
                </div>
              )}
            </Card>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments
          label="视图"
          value={view}
          onPick={setView}
          options={[
            { key: "task", label: "按探测任务" },
            { key: "node", label: "按节点分配" },
          ]}
        />
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="icon"
            disabled={loading}
            onClick={manualRefresh}
            title="刷新状态与证书天数"
            aria-label="刷新状态与证书天数"
          >
            <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
          </Button>
          {isAdmin && (
            <Button
              onClick={() =>
                setEditing({
                  name: "",
                  target: "",
                  interval: 60,
                  kind: "tcp",
                  expect_code: 0,
                  expect_keyword: "",
                  nodes: nodes.map((n) => n.id),
                  auto_join: true,
                  card_pin: false,
                  chain: "",
                })
              }
            >
              <Plus /> 添加监控
            </Button>
          )}
        </div>
      </div>

      {view === "node" ? (
        <PingByNode nodes={nodes} tasks={tasks} isAdmin={isAdmin} reload={load} />
      ) : (
        <Card className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-[19%]">名称</TableHead>
                <TableHead className="w-[29%]">协议 / 目标</TableHead>
                <TableHead className="w-[22%]">状态 / 抖动 / 证书</TableHead>
                <TableHead className="w-[9%]">间隔</TableHead>
                <TableHead className="w-[13%]">运行节点</TableHead>
                {isAdmin && <TableHead className="text-right">操作</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {drag.order.map((t) => {
                const isHttp = t.kind === "http"
                const isIcmp = t.kind === "icmp"
                const hasStatus = t.last_status !== undefined && t.last_status !== null
                const hasCert = t.last_cert_days !== undefined && t.last_cert_days !== null
                const hasJitter = t.last_jitter !== undefined && t.last_jitter !== null
                const assertions = [
                  isHttp && (t.expect_code ?? 0) > 0 ? `期望 ${t.expect_code}` : "",
                  isHttp && t.expect_keyword ? `含「${t.expect_keyword}」` : "",
                ].filter(Boolean)

                return (
                  <TableRow key={t.id} {...(isAdmin ? drag.row(t.id) : {})}>
                    <TableCell className="font-medium whitespace-normal">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {isAdmin && <DragHandle {...drag.handle(t.id)} name={t.name} />}
                        <span className="text-balance break-keep">{t.name}</span>
                        {t.card_pin && (
                          <Badge
                            variant="outline"
                            className="border-amber-500/35 bg-amber-500/10 px-1.5 py-0 text-[11px] font-normal text-amber-700 dark:text-amber-300"
                          >
                            置顶卡片
                          </Badge>
                        )}
                      </div>
                      {t.chain && (
                        <div
                          className={`mt-0.5 truncate text-xs font-normal text-muted-foreground ${isAdmin ? "pl-6" : ""}`}
                          title={t.chain}
                        >
                          {t.chain}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant={isHttp ? "secondary" : "outline"}
                          className={`px-1.5 py-0 text-[11px] font-medium uppercase ${
                            isIcmp ? "border-cyan-500/35 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300" : ""
                          }`}
                        >
                          {isHttp ? "HTTP" : isIcmp ? "ICMP" : "TCP"}
                        </Badge>
                        <span className="tnum text-sm break-all">{t.target}</span>
                      </div>
                      {assertions.length > 0 && (
                        <div className="tnum mt-0.5 text-xs text-muted-foreground">{assertions.join(" · ")}</div>
                      )}
                    </TableCell>
                    <TableCell>
                      {hasStatus || hasCert || hasJitter ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {isHttp && hasStatus && <StatusBadge code={t.last_status!} expectCode={t.expect_code} />}
                          {isHttp && hasCert && <CertDaysBadge days={t.last_cert_days!} />}
                          {hasJitter && <JitterBadge ms={t.last_jitter!} />}
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {isHttp ? "等待上报" : isIcmp ? "ICMP 真 Ping" : "TCP 握手测速"}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="tnum text-sm">{t.interval}s</TableCell>
                    <TableCell className="tnum text-sm whitespace-nowrap text-muted-foreground">
                      {t.nodes.length > 0 && t.nodes.length === nodes.length ? "全部" : `${t.nodes.length} 个`}
                      {t.auto_join && (
                        <Badge variant="outline" className="ml-1.5 font-normal">
                          自动加入
                        </Badge>
                      )}
                    </TableCell>
                    {isAdmin && (
                      <TableCell className="text-right whitespace-nowrap">
                        <Button variant="ghost" size="icon" onClick={() => setEditing(t)} title="编辑监控" aria-label="编辑监控">
                          <Pencil />
                        </Button>
                        <Button variant="ghost" size="icon" onClick={() => setDeleting(t)} title="删除监控" aria-label="删除监控">
                          <Trash2 className="text-destructive" />
                        </Button>
                      </TableCell>
                    )}
                  </TableRow>
                )
              })}
              {tasks.length === 0 && (
                <TableRow>
                  <TableCell colSpan={isAdmin ? 6 : 5} className="py-10 text-center text-sm text-muted-foreground">
                    还没有服务拨测任务。支持各节点独立发起 TCP 端口握手或 HTTP / HTTPS 状态码、关键词与 SSL 证书到期监控。
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </Card>
      )}

      {isAdmin && <DomainWatchesFold isAdmin />}
      <PushMonitorsFold site={site} nodes={nodes} isAdmin={isAdmin} />

      {isAdmin && editing && <PingForm task={editing} nodes={nodes} onClose={() => setEditing(null)} onSaved={load} />}
      {isAdmin && deleting && (
        <ConfirmDialog
          title={`删除监控「${deleting.name}」？`}
          description="该监控及其历史延迟与证书记录一并删除，不可恢复。"
          confirmLabel="删除监控"
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={remove}
        />
      )}
        </>
      ) : null}
    </div>
  )
}
