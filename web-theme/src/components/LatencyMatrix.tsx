import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks"
import { api, type LatencyMatrixResponse, type MatrixCell, type Node } from "@/lib/api"
import { CountryFlag } from "@/components/Badges"
import { IconLock, IconRefresh } from "@/components/Icons"
import { cn } from "@/lib/cn"
import { isInMaintenance } from "@/lib/format"

const MATRIX_WINDOWS = [
  { hours: 1, label: "1 小时" },
  { hours: 6, label: "6 小时" },
  { hours: 24, label: "24 小时" },
  { hours: 168, label: "7 天" },
]

function cellTone(cell?: MatrixCell): string {
  if (!cell || cell.latest === null || cell.latest < 0 || cell.loss >= 100) {
    return "bg-danger/16 text-danger ring-danger/30"
  }
  const ms = cell.latest
  if (ms >= 220 || cell.loss >= 10) {
    return "bg-danger/14 text-danger ring-danger/28"
  }
  if (ms >= 120 || cell.loss >= 3) {
    return "bg-warn/15 text-warn ring-warn/30"
  }
  if (ms >= 50) {
    return "bg-[oklch(0.68_0.14_205/0.14)] text-[oklch(0.46_0.13_210)] dark:text-[oklch(0.78_0.13_205)] ring-[oklch(0.68_0.14_205/0.28)]"
  }
  return "bg-online/14 text-online ring-online/28"
}

function statusBadgeTone(code: number): string {
  if (code >= 200 && code < 300) return "bg-online/14 text-online ring-online/25"
  if (code >= 300 && code < 400) return "bg-brand/14 text-brand ring-brand/25"
  return "bg-danger/14 text-danger ring-danger/25"
}

function kindBadgeTone(kind: string): string {
  if (kind === "icmp") return "bg-[oklch(0.68_0.16_165/0.14)] text-online ring-1 ring-inset ring-online/25"
  if (kind === "http") return "bg-brand/12 text-brand ring-1 ring-inset ring-brand/25"
  return "bg-muted text-muted-foreground"
}

export function LatencyMatrix({
  nodes,
  onOpen,
  onWarmDetail,
}: {
  nodes: Node[]
  onOpen: (id: number) => void
  onWarmDetail: () => void
}) {
  const [hours, setHours] = useState(24)
  const [data, setData] = useState<LatencyMatrixResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState("")
  const reqSeqRef = useRef(0)

  const fetchMatrix = useCallback((h: number, silent = false) => {
    const seq = ++reqSeqRef.current
    if (!silent) setLoading(true)
    setErr("")
    api<LatencyMatrixResponse>(`/latency-matrix?hours=${h}`)
      .then((res) => {
        if (seq !== reqSeqRef.current) return
        setData(res)
        setLoading(false)
      })
      .catch((e: Error) => {
        if (seq !== reqSeqRef.current) return
        setErr(e.message)
        setLoading(false)
      })
  }, [])

  useEffect(() => {
    fetchMatrix(hours, false)
    const timer = setInterval(() => fetchMatrix(hours, true), 30_000)
    return () => {
      reqSeqRef.current++
      clearInterval(timer)
    }
  }, [hours, fetchMatrix])

  const cellMap = useMemo(() => {
    const map = new Map<number, Record<string, MatrixCell>>()
    for (const row of data?.nodes ?? []) {
      map.set(row.node_id, row.cells)
    }
    return map
  }, [data])

  const monitoredNodes = useMemo(
    () => nodes.filter((node) => Object.keys(cellMap.get(node.id) ?? {}).length > 0),
    [nodes, cellMap],
  )

  const visibleTasks = useMemo(() => {
    if (!data?.tasks.length || monitoredNodes.length === 0) return []
    return data.tasks.filter((task) => {
      const key = String(task.id)
      return monitoredNodes.some((node) => Boolean(cellMap.get(node.id)?.[key]))
    })
  }, [data, monitoredNodes, cellMap])

  return (
    <div className="space-y-3">
      {/* Matrix Toolbar & Legend */}
      <div className="surface flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-semibold text-foreground">三网延迟与服务可用性矩阵</span>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-xs bg-online" /> &lt;50ms 极速
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-xs bg-[oklch(0.68_0.14_205)]" /> 50–120ms 良好
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-xs bg-warn" /> 120–220ms 偏高
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-xs bg-danger" /> &ge;220ms / 丢包
            </span>
            <span className="text-muted-foreground/75">· ±ms 为往返抖动 (Jitter)</span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg bg-muted p-0.5">
            {MATRIX_WINDOWS.map((w) => (
              <button
                key={w.hours}
                type="button"
                onClick={() => setHours(w.hours)}
                className={cn(
                  "rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                  hours === w.hours ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {w.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => fetchMatrix(hours)}
            title="刷新矩阵"
            className="inline-flex size-7 items-center justify-center rounded-lg border bg-card text-muted-foreground transition-colors hover:text-foreground"
          >
            <IconRefresh className={cn("size-3.5", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {/* Matrix Table */}
      {err ? (
        <div className="surface py-12 text-center text-sm text-danger">
          获取延迟矩阵失败：{err}
          <button type="button" onClick={() => fetchMatrix(hours)} className="ml-2 underline">
            重试
          </button>
        </div>
      ) : !data && loading ? (
        <div className="surface h-64 animate-pulse bg-muted/40" />
      ) : !data || data.tasks.length === 0 ? (
        <div className="surface py-14 text-center text-sm text-muted-foreground">
          暂未配置探测任务，可在管理后台「探测任务」中添加三网 TCP / ICMP 或 HTTPS 服务监控。
        </div>
      ) : monitoredNodes.length === 0 || visibleTasks.length === 0 ? (
        <div className="surface py-14 text-center text-sm text-muted-foreground">
          当前筛选节点暂未绑定探测任务，可在管理后台「探测任务」中为节点勾选监控项。
        </div>
      ) : (
        <div className="surface overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-border/80 bg-muted/35">
                <th className="sticky left-0 z-10 bg-card/95 px-3.5 py-3 text-left font-semibold text-foreground backdrop-blur-xs">
                  监控节点 ({monitoredNodes.length})
                </th>
                {visibleTasks.map((task) => (
                  <th key={task.id} className="min-w-36 px-2.5 py-2.5 text-center align-top">
                    <div className="flex flex-col items-center gap-1">
                      <div className="flex items-center gap-1.5 font-semibold text-foreground">
                        <span>{task.name}</span>
                        <span
                          className={cn(
                            "rounded px-1.5 py-px text-[9px] font-semibold uppercase",
                            kindBadgeTone(task.kind),
                          )}
                        >
                          {task.kind}
                        </span>
                      </div>
                      {/* HTTP Status Code, SSL Cert Expiry & Task Jitter Badges */}
                      {(task.last_status !== null || task.cert_days !== null || task.last_jitter != null) && (
                        <div className="tnum flex flex-wrap items-center justify-center gap-1 text-[10px]">
                          {task.last_status !== null && (
                            <span
                              className={cn(
                                "rounded px-1.5 py-px font-medium ring-1 ring-inset",
                                statusBadgeTone(task.last_status),
                              )}
                            >
                              {task.last_status} {task.last_status >= 200 && task.last_status < 300 ? "OK" : ""}
                            </span>
                          )}
                          {task.cert_days !== null && (
                            <span
                              title={`HTTPS TLS 证书剩余有效期 ${task.cert_days} 天`}
                              className={cn(
                                "inline-flex items-center gap-0.5 rounded px-1.5 py-px font-medium ring-1 ring-inset",
                                task.cert_days < 0
                                  ? "bg-danger/15 text-danger ring-danger/30"
                                  : task.cert_days < 14
                                    ? "bg-warn/18 text-warn ring-warn/35"
                                    : "bg-muted/80 text-muted-foreground ring-border",
                              )}
                            >
                              <IconLock className="size-2.5" />
                              {task.cert_days < 0 ? `过期${-task.cert_days}天` : `${task.cert_days}天`}
                            </span>
                          )}
                          {task.last_jitter != null && task.last_status === null && (
                            <span className="text-muted-foreground">均值抖动 ±{Math.round(task.last_jitter)}ms</span>
                          )}
                        </div>
                      )}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {monitoredNodes.map((node) => {
                const cells = cellMap.get(node.id) ?? {}
                const inMaint = isInMaintenance(node)
                return (
                  <tr key={node.id} className="transition-colors hover:bg-accent/40">
                    <td
                      onPointerEnter={onWarmDetail}
                      onClick={() => onOpen(node.id)}
                      className="sticky left-0 z-1 cursor-pointer bg-card/95 px-3.5 py-2.5 font-medium text-foreground backdrop-blur-xs hover:text-brand"
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            "size-2 shrink-0 rounded-full",
                            inMaint ? "bg-maint" : node.online ? "bg-online" : "bg-danger",
                          )}
                        />
                        <CountryFlag code={node.country} />
                        <span className="max-w-44 truncate" title={node.name}>
                          {node.name}
                        </span>
                      </div>
                    </td>

                    {visibleTasks.map((task) => {
                      const c = cells[String(task.id)]
                      const hasValid = c && c.latest !== null && c.latest >= 0 && c.loss < 100
                      return (
                        <td key={task.id} className="p-1.5 text-center">
                          {c ? (
                            <div
                              onClick={() => onOpen(node.id)}
                              title={
                                hasValid
                                  ? `${node.name} → ${task.name} (${task.kind.toUpperCase()})\n最新: ${c.latest} ms · 均值: ${c.avg ?? "—"} ms${c.jitter != null ? ` · 抖动: ±${c.jitter} ms` : ""} · 丢包: ${c.loss.toFixed(1)}%`
                                  : `${node.name} → ${task.name}\n探测超时或节点离线 (丢包 ${c.loss.toFixed(0)}%)`
                              }
                              className={cn(
                                "tnum mx-auto flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1.5 font-medium ring-1 ring-inset transition-transform hover:scale-[1.02]",
                                cellTone(c),
                              )}
                            >
                              <span>{hasValid ? `${Math.round(c.latest!)} ms` : "超时"}</span>
                              {hasValid && c.jitter != null && c.jitter >= 0 && (
                                <span className="text-[10px] opacity-75">±{Math.round(c.jitter)}</span>
                              )}
                              {c.loss >= 0.05 && hasValid && (
                                <span className="text-[10px] font-semibold opacity-90">· {c.loss.toFixed(1)}%</span>
                              )}
                            </div>
                          ) : (
                            <span className="text-muted-foreground/45">—</span>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
