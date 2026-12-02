import { useEffect, useRef, useState } from "react"
import { ArrowDown, ArrowUp, Download, Network, Play, RefreshCw, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ApiError, listPathProbeNodes, runPathProbe, type PathProbeNode } from "@/lib/api"
import {
  addPathNode,
  executePathProbePlan,
  formatProbeRtt,
  formatProbeSpeed,
  MAX_PATH_NODES,
  measurementError,
  movePathNode,
  nodeLabel,
  pathProbePlan,
  targetLabel,
  type PathProbeAction,
  type PathProbeOutcome,
  type PathProbeStep,
} from "@/lib/path-probes"

type Run = {
  target: string
  action: PathProbeAction
  plan: PathProbeStep[]
  outcomes: PathProbeOutcome[]
}
type ResultKind = "download" | "latency"

function rowStatus(step: PathProbeStep, outcome: PathProbeOutcome) {
  if (step.unsupported) return { text: step.unsupported, failed: false }
  switch (outcome.kind) {
    case "queued": return { text: "等待前一条链路", failed: false }
    case "running": return { text: "测速中…", failed: false }
    case "stopped": return { text: "已跳过", failed: false }
    case "failed": return { text: outcome.message, failed: true }
    case "result": {
      const { measurement } = outcome
      const error = measurementError(measurement.error)
      if (error) return { text: error, failed: true }
      const present = step.request.mode === "download"
        ? formatProbeSpeed(measurement) !== "—"
        : formatProbeRtt(measurement.end_to_end_us) !== "—" && formatProbeRtt(measurement.exit_rtt_us) !== "—"
      return present ? { text: "已完成", failed: false } : { text: "未取得完整测量值", failed: true }
    }
  }
}

function ProbeResults({ run, busy }: { run: Run; busy: boolean }) {
  const download = run.action === "download"
  const id = download ? "path-download-results" : "path-latency-results"

  return (
    <Card className="gap-3 px-4 sm:px-6" aria-labelledby={id}>
      <header className="space-y-1">
        <h2 id={id} className="font-semibold">{download ? "下载结果" : "延迟结果"}</h2>
        <p className="text-sm text-muted-foreground">
          {download && run.target === "cloudflare" ? "Cloudflare 下载（speed.cloudflare.com）" : targetLabel(run.target)}
        </p>
      </header>
      <div role="status" className="sr-only">
        {busy ? `已结束 ${run.outcomes.filter((outcome) => outcome.kind === "result" || outcome.kind === "failed").length} 条链路测试` : "链路测速结束"}
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">链路</TableHead>
            {download ? (
              <><TableHead scope="col">下载速率</TableHead><TableHead scope="col">样本 / 耗时</TableHead></>
            ) : (
              <><TableHead scope="col">整条链路 RTT</TableHead><TableHead scope="col">出口 ICMP RTT</TableHead></>
            )}
            <TableHead scope="col">状态</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {run.plan.map((step, index) => {
            const outcome = run.outcomes[index]
            const measurement = outcome.kind === "result" ? outcome.measurement : null
            const status = rowStatus(step, outcome)
            const sample = measurement?.bytes != null && measurement.elapsed_us != null
              ? `${(measurement.bytes / 1024 / 1024).toFixed(2)} MiB / ${(measurement.elapsed_us / 1_000_000).toFixed(2)} s`
              : "—"
            return (
              <TableRow key={step.path.length}>
                <TableCell className="min-w-36 font-medium whitespace-normal break-words" title={step.path.map((node) => node.alias).join(" → ")}>
                  {step.path.map(nodeLabel).join(" → ")}
                </TableCell>
                {download ? (
                  <>
                    <TableCell className="tnum font-medium">{measurement ? formatProbeSpeed(measurement) : "—"}</TableCell>
                    <TableCell className="tnum text-muted-foreground">{sample}</TableCell>
                  </>
                ) : (
                  <>
                    <TableCell className="tnum font-medium">{formatProbeRtt(measurement?.end_to_end_us ?? null)}</TableCell>
                    <TableCell className="tnum">{formatProbeRtt(measurement?.exit_rtt_us ?? null)}</TableCell>
                  </>
                )}
                <TableCell className={`min-w-32 whitespace-normal ${status.failed ? "text-destructive" : "text-muted-foreground"}`}>
                  {status.text}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </Card>
  )
}

export function PathProbes() {
  const [nodes, setNodes] = useState<PathProbeNode[]>([])
  const [routeIds, setRouteIds] = useState<number[]>([])
  const [targetId, setTargetId] = useState("")
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState("")
  const [runningKind, setRunningKind] = useState<ResultKind | null>(null)
  const [results, setResults] = useState<Partial<Record<ResultKind, Run>>>({})
  const inFlight = useRef<AbortController | null>(null)
  const busy = runningKind !== null

  useEffect(() => {
    const controller = new AbortController()
    listPathProbeNodes(controller.signal).then((readyNodes) => {
      if (controller.signal.aborted) return
      const available = new Set(readyNodes.map((node) => node.id))
      setNodes(readyNodes)
      setRouteIds((current) => current.filter((id) => available.has(id)))
      setLoadError("")
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      setLoadError(error instanceof ApiError && error.status === 404
        ? "当前 Hub 版本尚未提供链路测速"
        : error instanceof Error ? error.message : "无法读取测速节点")
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [refresh])

  useEffect(() => () => inFlight.current?.abort(), [])

  const nodesById = new Map(nodes.map((node) => [node.id, node]))
  const route = routeIds.map((id) => nodesById.get(id)).filter((node) => node !== undefined)
  const exit = route.at(-1)
  const targets = new Set(route.flatMap((node) => node.targets.map(({ id }) => id)))
  const target = targets.has(targetId) ? targetId : exit?.targets[0]?.id ?? targets.values().next().value ?? ""
  const selectable = nodes.filter((node) => !routeIds.includes(node.id))
  const latencyPlan = pathProbePlan(route, target, "latency")
  const comparePlan = pathProbePlan(route, target, "compare")
  const downloadPlan = pathProbePlan(route, target, "download")
  const canRun = (plan: PathProbeStep[]) => !busy && !loading && !loadError && plan.some((step) => !step.unsupported)

  async function launch(action: PathProbeAction, plan: PathProbeStep[]) {
    if (inFlight.current || !canRun(plan)) return
    const controller = new AbortController()
    inFlight.current = controller
    const kind = action === "download" ? "download" : "latency"
    setResults((current) => ({ ...current, [kind]: { target, action, plan, outcomes: plan.map(() => ({ kind: "queued" })) } }))
    setRunningKind(kind)
    try {
      await executePathProbePlan(plan, runPathProbe, controller.signal, (index, outcome) => {
        setResults((current) => {
          const result = current[kind]
          if (!result) return current
          const outcomes = result.outcomes.map((value, position) => position === index ? outcome : value)
          return { ...current, [kind]: { ...result, outcomes } }
        })
      })
    } finally {
      inFlight.current = null
      if (!controller.signal.aborted) setRunningKind(null)
    }
  }

  function refreshNodes() {
    setLoading(true)
    setRefresh((previous) => previous + 1)
  }

  const locked = busy || loading || !!loadError

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <header className="space-y-1.5">
          <h1 className="text-xl font-semibold tracking-tight">链路测速</h1>
          <p className="text-sm text-muted-foreground">按顺序选择 1–4 个在线测速节点，由最后一个节点访问测试目标。</p>
        </header>
        <Button type="button" variant="outline" size="sm" disabled={busy || loading} onClick={refreshNodes}>
          <RefreshCw /> 刷新节点
        </Button>
      </div>

      {loading ? <Skeleton className="h-48" aria-label="加载测速节点" /> : loadError ? (
        <p role="alert" className="rounded-xl border px-4 py-5 text-sm text-destructive">{loadError}</p>
      ) : !nodes.length ? (
        <Card className="gap-2 px-4 sm:px-6">
          <h2 className="font-medium">没有可用测速节点</h2>
          <p className="text-sm text-muted-foreground">请确认 Agent 在线，并在节点本机配置测速别名和相邻节点。</p>
        </Card>
      ) : (
        <Card className="gap-5 px-4 sm:px-6">
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
            <fieldset disabled={locked} className="min-w-0 space-y-3">
              <legend className="mb-2 text-sm font-semibold">节点顺序</legend>
              <p className="text-xs leading-relaxed text-muted-foreground">
                每一跳优先尝试节点本机配置的内网连接。内网不可达时，再按候选顺序尝试公网或 TCP 转发；认证失败后不会改走备用地址。
              </p>
              {route.length > 0 && (
                <ol className="space-y-2">
                  {route.map((node, index) => (
                    <li key={node.id} className="flex min-w-0 items-center gap-2 rounded-lg border px-2 py-1.5 sm:gap-3 sm:px-3">
                      <span className="tnum w-5 shrink-0 text-center text-xs text-muted-foreground" aria-hidden="true">{index + 1}</span>
                      <span className="min-w-0 flex-1 break-words text-sm font-medium">
                        {nodeLabel(node)}
                        {node.alias && node.name !== node.alias && (
                          <span className="ml-2 text-xs font-normal text-muted-foreground">{node.alias}</span>
                        )}
                      </span>
                      <div className="flex shrink-0 items-center">
                        <Button type="button" size="icon" className="size-8" variant="ghost" disabled={locked || index === 0}
                          aria-label={`上移 ${nodeLabel(node)}`} onClick={() => setRouteIds((current) => movePathNode(current, index, -1))}><ArrowUp /></Button>
                        <Button type="button" size="icon" className="size-8" variant="ghost" disabled={locked || index === route.length - 1}
                          aria-label={`下移 ${nodeLabel(node)}`} onClick={() => setRouteIds((current) => movePathNode(current, index, 1))}><ArrowDown /></Button>
                        <Button type="button" size="icon" className="size-8" variant="ghost" disabled={locked}
                          aria-label={`移除 ${nodeLabel(node)}`} onClick={() => setRouteIds((current) => current.filter((id) => id !== node.id))}><X /></Button>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
              {route.length < MAX_PATH_NODES && selectable.length > 0 && (
                <Select value="" disabled={locked} onValueChange={(value) => {
                  const id = Number(value)
                  if (nodesById.has(id)) setRouteIds((current) => addPathNode(current, id))
                }}>
                  <SelectTrigger aria-label="按别名添加节点" className="w-full">
                    <SelectValue placeholder="按别名添加节点" />
                  </SelectTrigger>
                  <SelectContent position="popper" align="start">
                    {selectable.map((node) => (
                      <SelectItem key={node.id} value={String(node.id)} textValue={node.alias || node.name}>
                        {nodeLabel(node)}{node.alias && node.name !== node.alias ? ` · ${node.alias}` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </fieldset>

            <fieldset disabled={locked} className="min-w-0 space-y-2.5">
              <legend className="mb-2 text-sm font-semibold">测试目标</legend>
              <Select value={target} disabled={locked || !targets.size} onValueChange={setTargetId}>
                <SelectTrigger aria-label="测试目标" className="w-full">
                  <SelectValue placeholder={route.length ? "所选节点暂无可用目标" : "先添加测速节点"} />
                </SelectTrigger>
                <SelectContent position="popper" align="start">
                  {[...targets].map((id) => <SelectItem key={id} value={id}>{targetLabel(id)}</SelectItem>)}
                </SelectContent>
              </Select>
              <p className="text-xs leading-relaxed text-muted-foreground">
                DNS 预设向公开解析器的任播 IP 发 ICMP。自定义目标由各节点本机配置。
              </p>
              {target && (latencyPlan[0]?.unsupported || downloadPlan[0]?.unsupported) && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {latencyPlan[0]?.unsupported ?? downloadPlan[0]?.unsupported}。
                </p>
              )}
            </fieldset>
          </div>

          <div className="space-y-3 border-t pt-4">
            <div className="flex flex-wrap gap-2">
              <Button type="button" disabled={!canRun(latencyPlan)} onClick={() => void launch("latency", latencyPlan)}>
                <Play /> 测试所选链路
              </Button>
              <Button type="button" variant="outline" disabled={route.length < 3 || !canRun(comparePlan)}
                onClick={() => void launch("compare", comparePlan)}>
                <Network /> 逐段对比
              </Button>
              <Button type="button" variant="outline" disabled={!canRun(downloadPlan)} onClick={() => void launch("download", downloadPlan)}>
                <Download /> 测试下载
              </Button>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              选 3–4 个节点可逐段对比。从前两个节点开始，每次加一个节点，按顺序单独测试。每次下载样本最多 2 MiB，下载测速间隔至少 30 秒。
            </p>
          </div>
        </Card>
      )}

      {results.latency && <ProbeResults run={results.latency} busy={runningKind === "latency"} />}
      {results.download && <ProbeResults run={results.download} busy={runningKind === "download"} />}
      <dl className="grid gap-x-5 gap-y-3 px-1 text-xs leading-relaxed text-muted-foreground sm:grid-cols-3">
        <div><dt className="font-medium text-foreground">整条链路 RTT</dt><dd>实测请求沿所选节点往返的时间，包括节点间新建连接、认证和出口探测。</dd></div>
        <div><dt className="font-medium text-foreground">出口 ICMP RTT</dt><dd>最后一个节点实测到目标的 ICMP 往返时间。</dd></div>
        <div><dt className="font-medium text-foreground">下载速率</dt><dd>从首节点收到链路返回的下载响应头开始，按收到的样本大小与耗时计算。</dd></div>
      </dl>
    </div>
  )
}
