import { useEffect, useRef, useState } from "react"
import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog, Field, OptionRow, Segments } from "@/components/common"
import { DragHandle, useDragOrder } from "@/components/drag"
import { CountryBadge } from "@/components/Flag"
import { GroupFilter, nameText, NodePicker, NodeSearch, ProbePicker, searchNodes, useGroupFilter } from "@/components/pickers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { api, inGroup, type Node, type PingKind, type PingTask } from "@/lib/api"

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
                  placeholder={kind === "http" ? "https://example.com" : kind === "icmp" ? "203.0.113.1" : "203.0.113.1:443"}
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

            <section className="space-y-3 border-t pt-4">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-sm font-medium">运行节点</h3>
                <span className="tnum text-xs text-muted-foreground">
                  已选 {ticked.length} / {nodes.length}
                </span>
              </div>
              <NodePicker nodes={nodes} chosen={chosen} onPick={pick} />
              <OptionRow title="新节点自动加入" hint="以后添加的节点自动运行此探测任务" toggle>
                <Switch checked={!!form.auto_join} onCheckedChange={(v) => setForm({ ...form, auto_join: v })} />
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

function PingByNode({ nodes, tasks, reload }: { nodes: Node[]; tasks: PingTask[]; reload: () => void }) {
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
              <TableHead className="w-13 text-right">操作</TableHead>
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
                  <TableCell className="text-right">
                    <Button variant="ghost" size="icon" onClick={() => setEditing(n)} title="选择监控" aria-label="选择监控">
                      <Pencil />
                    </Button>
                  </TableCell>
                </TableRow>
              )
            })}
            {!visible.length && (
              <TableRow>
                <TableCell colSpan={3} className="py-10 text-center text-sm text-muted-foreground">
                  {nodes.length ? "没有匹配的节点" : "还没有节点"}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      {editing && <NodeProbesForm node={editing} tasks={tasks} onClose={() => setEditing(null)} onSaved={reload} />}
    </>
  )
}

export function Ping({ nodes }: { nodes: Node[] }) {
  const [tasks, setTasks] = useState<PingTask[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [editing, setEditing] = useState<Partial<PingTask> | null>(null)
  const [deleting, setDeleting] = useState<PingTask | null>(null)
  const [removing, setRemoving] = useState(false)
  const [view, setView] = useState<"task" | "node">("task")

  const load = () =>
    api<{ tasks: PingTask[] }>("/ping-tasks")
      .then((d) => setTasks(d.tasks))
      .catch((e: Error) => {
        toast.error(e.message)
        setTasks((prev) => prev ?? [])
      })
      .finally(() => setLoading(false))

  const manualRefresh = () => {
    setLoading(true)
    load()
  }

  useEffect(() => {
    load()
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

  if (!tasks) return null
  return (
    <div className="space-y-4">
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
              })
            }
          >
            <Plus /> 添加监控
          </Button>
        </div>
      </div>

      {view === "node" ? (
        <PingByNode nodes={nodes} tasks={tasks} reload={load} />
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
                <TableHead className="text-right">操作</TableHead>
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
                  <TableRow key={t.id} {...drag.row(t.id)}>
                    <TableCell className="font-medium whitespace-normal">
                      <div className="flex items-center gap-2">
                        <DragHandle {...drag.handle(t.id)} name={t.name} />
                        <span className="text-balance break-keep">{t.name}</span>
                      </div>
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
                    <TableCell className="text-right whitespace-nowrap">
                      <Button variant="ghost" size="icon" onClick={() => setEditing(t)} title="编辑监控" aria-label="编辑监控">
                        <Pencil />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => setDeleting(t)} title="删除监控" aria-label="删除监控">
                        <Trash2 className="text-destructive" />
                      </Button>
                    </TableCell>
                  </TableRow>
                )
              })}
              {tasks.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                    还没有服务拨测任务。支持各节点独立发起 TCP 端口握手或 HTTP / HTTPS 状态码、关键词与 SSL 证书到期监控。
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </Card>
      )}

      {editing && <PingForm task={editing} nodes={nodes} onClose={() => setEditing(null)} onSaved={load} />}
      {deleting && (
        <ConfirmDialog
          title={`删除监控「${deleting.name}」？`}
          description="该监控及其历史延迟与证书记录一并删除，不可恢复。"
          confirmLabel="删除监控"
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={remove}
        />
      )}
    </div>
  )
}
