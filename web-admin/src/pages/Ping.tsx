import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { HeartPulse, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog, Segments } from "@/components/common"
import { DragHandle, useDragOrder } from "@/components/drag"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { api, fetchLatencyMatrix, summarizeLatencyHealth } from "@/lib/api"
import type { LatencyMatrixResponse, Node, PingTask, UserRole } from "@/lib/api"
import { DomainWatchesFold } from "./probes/DomainWatchesPanel"
import { CertDaysBadge, JitterBadge, PingByNode, PingForm, StatusBadge } from "./probes/ProbeDialogs"
import { PushMonitorsFold } from "./probes/PushMonitorsPanel"

const PathProbes = lazy(() => import("@/pages/PathProbes").then(({ PathProbes }) => ({ default: PathProbes })))

function scoreColor(score: number, bgOnly = false) {
  if (score >= 85) return bgOnly ? "bg-emerald-500" : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
  if (score >= 65) return bgOnly ? "bg-sky-500" : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
  if (score >= 45) return bgOnly ? "bg-amber-500" : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
  return bgOnly ? "bg-destructive" : "bg-destructive/15 text-destructive"
}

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
  const [tabState, setTabState] = useState<{ base: "probe" | "path"; value: "probe" | "path" } | null>(null)
  const activeTab: "probe" | "path" = !isAdmin ? "probe" : tabState?.base === initialTab ? tabState.value : initialTab

  const [tasks, setTasks] = useState<PingTask[] | null>(null)
  const [matrix, setMatrix] = useState<LatencyMatrixResponse | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [draft, setDraft] = useState<Partial<PingTask> | null>(null)
  const [toDelete, setToDelete] = useState<PingTask | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [viewMode, setViewMode] = useState<"task" | "node">("task")
  const seqRef = useRef(0)

  const switchTab = (next: "probe" | "path") => {
    setTabState({ base: initialTab, value: next })
    onTabChange?.(next)
  }

  const loadTasks = useCallback(() => {
    const seq = ++seqRef.current
    void fetchLatencyMatrix(24)
      .then((res) => { if (seq === seqRef.current) setMatrix(res) })
      .catch(() => {})
    return api<{ tasks: PingTask[] }>("/ping-tasks")
      .then((res) => { if (seq === seqRef.current) setTasks(res.tasks) })
      .catch((err: Error) => {
        if (seq !== seqRef.current) return
        toast.error(err.message)
        setTasks((prev) => prev ?? [])
      })
      .finally(() => { if (seq === seqRef.current) setRefreshing(false) })
  }, [])

  useEffect(() => {
    void loadTasks()
    const refObj = seqRef
    return () => { refObj.current++ }
  }, [nodes.length, loadTasks])

  const summary = useMemo(() => summarizeLatencyHealth(nodes, matrix), [nodes, matrix])
  const drag = useDragOrder(tasks ?? [], "ping-tasks", loadTasks)

  async function confirmDelete() {
    if (!toDelete) return
    setDeleteBusy(true)
    try {
      await api(`/ping-tasks/${toDelete.id}`, { method: "DELETE" })
      toast.success("监控已删除")
      setToDelete(null)
      void loadTasks()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setDeleteBusy(false)
    }
  }

  if (!isAdmin && !tasks) return null

  return (
    <div className="space-y-4">
      {isAdmin && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segments label="探测模块" value={activeTab} onPick={switchTab} options={[{ key: "probe", label: "主动拨测" }, { key: "path", label: "链路测速" }]} />
        </div>
      )}

      {isAdmin && activeTab === "path" ? (
        <Suspense fallback={<Skeleton className="h-48 w-full" aria-label="加载链路测速" />}>
          <PathProbes />
        </Suspense>
      ) : tasks ? (
        <>
          {tasks.length > 0 && summary.items.length > 0 && summary.fleetAvgScore !== null && (
            <Card className="gap-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HeartPulse className="size-4 text-primary" />
                  <h3 className="text-sm font-medium">24h 线路健康评分与劣化预警</h3>
                  <Badge variant="secondary" className={`tnum font-semibold ${scoreColor(summary.fleetAvgScore)}`}>
                    全网均分 {summary.fleetAvgScore}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-1" title="各节点 24h 健康热力条（点击切换按节点查看）">
                  {summary.items.map(({ node, health }) => (
                    <button
                      key={node.id}
                      type="button"
                      onClick={() => setViewMode("node")}
                      title={`${node.name} · 健康分 ${health.score}/100${health.avgMs !== null ? ` · 均延迟 ${Math.round(health.avgMs)}ms` : " · 全超时"} · 抖动 ±${Math.round(health.avgJitter)}ms · 丢包 ${health.avgLoss.toFixed(1)}%`}
                      className={`h-4 w-2.5 rounded-[3px] transition-transform hover:scale-125 ${scoreColor(health.score, true)}`}
                      aria-label={`${node.name} 健康分 ${health.score}`}
                    />
                  ))}
                </div>
              </div>
              {(summary.lowestScore.length > 0 || summary.topJitter.length > 0 || summary.topLoss.length > 0) && (
                <div className="grid gap-2 border-t pt-2.5 text-xs sm:grid-cols-3">
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-muted-foreground">健康分最低 Top 3</div>
                    {summary.lowestScore.length ? (
                      <div className="flex flex-wrap gap-1.5">
                        {summary.lowestScore.map(({ node, health }) => <Badge key={`low-${node.id}`} variant="secondary" className="tnum font-normal">{node.name} · {health.score}分</Badge>)}
                      </div>
                    ) : <span className="text-[11px] text-emerald-600 dark:text-emerald-400">全部节点表现良好 (≥85)</span>}
                  </div>
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-muted-foreground">抖动最大 Top 3</div>
                    {summary.topJitter.length ? (
                      <div className="flex flex-wrap gap-1.5">
                        {summary.topJitter.map(({ node, health }) => <Badge key={`jit-${node.id}`} variant="secondary" className="tnum bg-amber-500/12 font-normal text-amber-700 dark:text-amber-300">{node.name} · ±{Math.round(health.avgJitter)}ms</Badge>)}
                      </div>
                    ) : <span className="text-[11px] text-muted-foreground">暂无明显抖动 (&lt;5ms)</span>}
                  </div>
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-muted-foreground">丢包偏高 Top 3</div>
                    {summary.topLoss.length ? (
                      <div className="flex flex-wrap gap-1.5">
                        {summary.topLoss.map(({ node, health }) => <Badge key={`loss-${node.id}`} variant="secondary" className="tnum bg-destructive/12 font-normal text-destructive">{node.name} · {health.avgLoss.toFixed(1)}%</Badge>)}
                      </div>
                    ) : <span className="text-[11px] text-muted-foreground">暂无异常丢包 (&lt;0.5%)</span>}
                  </div>
                </div>
              )}
            </Card>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Segments label="视图" value={viewMode} onPick={setViewMode} options={[{ key: "task", label: "按探测任务" }, { key: "node", label: "按节点分配" }]} />
            <div className="flex items-center gap-2">
              <Button variant="outline" size="icon" disabled={refreshing} onClick={() => { setRefreshing(true); void loadTasks() }} title="刷新状态与证书天数" aria-label="刷新状态与证书天数">
                <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} />
              </Button>
              {isAdmin && (
                <Button onClick={() => setDraft({ name: "", target: "", interval: 60, kind: "tcp", expect_code: 0, expect_keyword: "", nodes: nodes.map((n) => n.id), auto_join: true, card_pin: false, chain: "" })}>
                  <Plus /> 添加监控
                </Button>
              )}
            </div>
          </div>

          {viewMode === "node" ? (
            <PingByNode nodes={nodes} tasks={tasks} isAdmin={isAdmin} reload={() => void loadTasks()} />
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
                  {drag.order.map((task) => {
                    const isHttp = task.kind === "http"
                    const isIcmp = task.kind === "icmp"
                    const hasStatus = task.last_status != null
                    const hasCert = task.last_cert_days != null
                    const hasJitter = task.last_jitter != null
                    const checks = [
                      isHttp && (task.expect_code ?? 0) > 0 ? `期望 ${task.expect_code}` : "",
                      isHttp && task.expect_keyword ? `含「${task.expect_keyword}」` : "",
                    ].filter(Boolean)

                    return (
                      <TableRow key={task.id} {...(isAdmin ? drag.row(task.id) : {})}>
                        <TableCell className="font-medium whitespace-normal">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {isAdmin && <DragHandle {...drag.handle(task.id)} name={task.name} />}
                            <span className="text-balance break-keep">{task.name}</span>
                            {task.card_pin && (
                              <Badge variant="outline" className="border-amber-500/35 bg-amber-500/10 px-1.5 py-0 text-[11px] font-normal text-amber-700 dark:text-amber-300">
                                置顶卡片
                              </Badge>
                            )}
                          </div>
                          {task.chain && <div className={`mt-0.5 truncate text-xs font-normal text-muted-foreground ${isAdmin ? "pl-6" : ""}`} title={task.chain}>{task.chain}</div>}
                        </TableCell>
                        <TableCell className="whitespace-normal">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={isHttp ? "secondary" : "outline"} className={`px-1.5 py-0 text-[11px] font-medium uppercase ${isIcmp ? "border-cyan-500/35 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300" : ""}`}>
                              {isHttp ? "HTTP" : isIcmp ? "ICMP" : "TCP"}
                            </Badge>
                            <span className="tnum text-sm break-all">{task.target}</span>
                          </div>
                          {checks.length > 0 && <div className="tnum mt-0.5 text-xs text-muted-foreground">{checks.join(" · ")}</div>}
                        </TableCell>
                        <TableCell>
                          {hasStatus || hasCert || hasJitter ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {isHttp && hasStatus && <StatusBadge code={task.last_status!} expectCode={task.expect_code} />}
                              {isHttp && hasCert && <CertDaysBadge days={task.last_cert_days!} />}
                              {hasJitter && <JitterBadge ms={task.last_jitter!} />}
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">{isHttp ? "等待上报" : isIcmp ? "ICMP 真 Ping" : "TCP 握手测速"}</span>
                          )}
                        </TableCell>
                        <TableCell className="tnum text-sm">{task.interval}s</TableCell>
                        <TableCell className="tnum text-sm whitespace-nowrap text-muted-foreground">
                          {task.nodes.length > 0 && task.nodes.length === nodes.length ? "全部" : `${task.nodes.length} 个`}
                          {task.auto_join && <Badge variant="outline" className="ml-1.5 font-normal">自动加入</Badge>}
                        </TableCell>
                        {isAdmin && (
                          <TableCell className="text-right whitespace-nowrap">
                            <Button variant="ghost" size="icon" onClick={() => setDraft(task)} title="编辑监控" aria-label="编辑监控"><Pencil /></Button>
                            <Button variant="ghost" size="icon" onClick={() => setToDelete(task)} title="删除监控" aria-label="删除监控"><Trash2 className="text-destructive" /></Button>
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
          {isAdmin && draft && <PingForm task={draft} nodes={nodes} onClose={() => setDraft(null)} onSaved={() => void loadTasks()} />}
          {isAdmin && toDelete && (
            <ConfirmDialog
              title={`删除监控「${toDelete.name}」？`}
              description="该监控及其历史延迟与证书记录一并删除，不可恢复。"
              confirmLabel="删除监控"
              busy={deleteBusy}
              onClose={() => setToDelete(null)}
              onConfirm={confirmDelete}
            />
          )}
        </>
      ) : null}
    </div>
  )
}
