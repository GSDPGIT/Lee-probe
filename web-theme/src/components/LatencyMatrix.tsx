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

export type MatrixSortKey = "default" | "avg" | number
export type MatrixSortDir = "asc" | "desc"

export type RowAverageSummary = {
  avg: number
  loss: number
  validCount: number
  totalCount: number
}

export function computeRowAverage(
  cells: Record<string, MatrixCell> | undefined,
  taskIds: readonly number[],
): RowAverageSummary | null {
  if (!cells || taskIds.length === 0) return null
  let sumMs = 0
  let validCount = 0
  let sumLoss = 0
  let totalCount = 0
  for (const tid of taskIds) {
    const c = cells[String(tid)]
    if (!c) continue
    totalCount++
    sumLoss += Math.max(0, Math.min(100, c.loss))
    if (c.latest !== null && c.latest >= 0 && c.loss < 100) {
      sumMs += c.latest
      validCount++
    }
  }
  if (totalCount === 0) return null
  return {
    avg: validCount > 0 ? sumMs / validCount : -1,
    loss: sumLoss / totalCount,
    validCount,
    totalCount,
  }
}

export function sortMatrixNodes<T extends { id: number }>(
  nodes: readonly T[],
  cellMap: ReadonlyMap<number, Record<string, MatrixCell>>,
  taskIds: readonly number[],
  sortKey: MatrixSortKey,
  sortDir: MatrixSortDir,
): T[] {
  if (sortKey === "default") return [...nodes]
  if (sortKey === "avg") {
    const scoreOf = (nodeId: number): { degraded: number; ms: number | null } => {
      const s = computeRowAverage(cellMap.get(nodeId), taskIds)
      if (!s || s.validCount === 0) return { degraded: 2, ms: null }
      return { degraded: s.validCount < s.totalCount ? 1 : 0, ms: s.avg }
    }
    return [...nodes].sort((a, b) => {
      const sa = scoreOf(a.id)
      const sb = scoreOf(b.id)
      // On asc (fastest/healthiest first), fully reachable nodes rank ahead of partially timed-out nodes.
      if (sa.degraded !== sb.degraded) {
        return sortDir === "asc" ? sa.degraded - sb.degraded : sb.degraded - sa.degraded
      }
      if (sa.ms === null && sb.ms === null) return 0
      if (sa.ms === null) return sortDir === "asc" ? 1 : -1
      if (sb.ms === null) return sortDir === "asc" ? -1 : 1
      return sortDir === "asc" ? sa.ms - sb.ms : sb.ms - sa.ms
    })
  }
  const valueOf = (nodeId: number): number | null => {
    const c = cellMap.get(nodeId)?.[String(sortKey)]
    if (!c || c.latest === null || c.latest < 0 || c.loss >= 100) return null
    return c.latest
  }
  return [...nodes].sort((a, b) => {
    const va = valueOf(a.id)
    const vb = valueOf(b.id)
    if (va === null && vb === null) return 0
    if (va === null) return sortDir === "asc" ? 1 : -1
    if (vb === null) return sortDir === "asc" ? -1 : 1
    return sortDir === "asc" ? va - vb : vb - va
  })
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
  const [sortKey, setSortKey] = useState<MatrixSortKey>("default")
  const [sortDir, setSortDir] = useState<MatrixSortDir>("asc")
  const [isOverflowing, setIsOverflowing] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)
  const reqSeqRef = useRef(0)
  const scrollWrapRef = useRef<HTMLDivElement | null>(null)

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

  const visibleTaskIds = useMemo(() => visibleTasks.map((t) => t.id), [visibleTasks])

  const effectiveSortKey: MatrixSortKey = useMemo(() => {
    if (typeof sortKey === "number" && !visibleTaskIds.includes(sortKey)) return "default"
    return sortKey
  }, [sortKey, visibleTaskIds])

  const sortedNodes = useMemo(
    () => sortMatrixNodes(monitoredNodes, cellMap, visibleTaskIds, effectiveSortKey, sortDir),
    [monitoredNodes, cellMap, visibleTaskIds, effectiveSortKey, sortDir],
  )

  const toggleSort = useCallback(
    (key: "avg" | number) => {
      if (effectiveSortKey !== key) {
        setSortKey(key)
        setSortDir("asc")
      } else if (sortDir === "asc") {
        setSortDir("desc")
      } else {
        setSortKey("default")
        setSortDir("asc")
      }
    },
    [effectiveSortKey, sortDir],
  )

  const showTable = !err && Boolean(data) && monitoredNodes.length > 0 && visibleTasks.length > 0

  const syncScrollHint = useCallback(() => {
    const el = scrollWrapRef.current
    if (!el) {
      setIsOverflowing(false)
      setCanScrollRight(false)
      return
    }
    setIsOverflowing(el.scrollWidth - el.clientWidth > 8)
    setCanScrollRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 8)
  }, [])

  useEffect(() => {
    if (!showTable) {
      setIsOverflowing(false)
      setCanScrollRight(false)
      return
    }
    syncScrollHint()
    const el = scrollWrapRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(syncScrollHint)
    ro.observe(el)
    return () => ro.disconnect()
  }, [showTable, syncScrollHint, visibleTasks.length, sortedNodes.length])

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
            <span className="text-muted-foreground/75">· ±ms 为往返抖动 · 点击列头排序</span>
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
        <div className="surface relative overflow-hidden">
          {isOverflowing && (
            <div className="flex items-center justify-between border-b border-border/60 bg-muted/25 px-3 py-1.5 text-[11px] text-muted-foreground sm:hidden">
              <span>共 {visibleTasks.length} 条线路 · 点击列头可排序</span>
              <span className="font-medium text-brand">{canScrollRight ? "左右滑动 →" : "已滑到底"}</span>
            </div>
          )}
          <div
            ref={scrollWrapRef}
            onScroll={syncScrollHint}
            className="overflow-x-auto"
          >
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-border/80 bg-muted/35">
                  <th className="sticky left-0 z-10 bg-card/95 px-3.5 py-3 text-left font-semibold text-foreground backdrop-blur-xs">
                    监控节点 ({sortedNodes.length})
                  </th>
                  <th
                    aria-sort={effectiveSortKey === "avg" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    className="min-w-26 border-r border-border/60 bg-muted/45 px-2.5 py-2.5 text-center align-top"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort("avg")}
                      title="点击按各节点综合均延迟排序"
                      className={cn(
                        "group mx-auto flex w-full flex-col items-center gap-0.5 rounded-md px-1 py-0.5 transition-colors hover:bg-accent/70",
                        effectiveSortKey === "avg" && "bg-brand/10 ring-1 ring-inset ring-brand/25",
                      )}
                    >
                      <span className="flex items-center gap-1 font-semibold text-foreground">
                        <span>综合均值</span>
                        <span
                          aria-hidden="true"
                          className={cn(
                            "text-[10px] leading-none transition-opacity",
                            effectiveSortKey === "avg"
                              ? "font-bold text-brand opacity-100"
                              : "text-muted-foreground/45 opacity-0 group-hover:opacity-100",
                          )}
                        >
                          {effectiveSortKey === "avg" ? (sortDir === "asc" ? "↑" : "↓") : "↕"}
                        </span>
                      </span>
                      <span className="text-[10px] font-normal text-muted-foreground">跨线路平均</span>
                    </button>
                  </th>
                  {visibleTasks.map((task) => {
                    const isSorted = effectiveSortKey === task.id
                    return (
                      <th
                        key={task.id}
                        aria-sort={isSorted ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                        className="min-w-34 px-2 py-2 text-center align-top sm:min-w-36 sm:px-2.5 sm:py-2.5"
                      >
                        <button
                          type="button"
                          onClick={() => toggleSort(task.id)}
                          title={`点击按「${task.name}」延迟排序`}
                          className={cn(
                            "group mx-auto flex w-full flex-col items-center gap-1 rounded-md px-1 py-0.5 transition-colors hover:bg-accent/70",
                            isSorted && "bg-brand/10 ring-1 ring-inset ring-brand/25",
                          )}
                        >
                          <div className="flex items-center gap-1 font-semibold text-foreground">
                            <span>{task.name}</span>
                            <span
                              className={cn(
                                "rounded px-1.5 py-px text-[9px] font-semibold uppercase",
                                kindBadgeTone(task.kind),
                              )}
                            >
                              {task.kind}
                            </span>
                            <span
                              aria-hidden="true"
                              className={cn(
                                "text-[10px] leading-none transition-opacity",
                                isSorted ? "font-bold text-brand opacity-100" : "text-muted-foreground/45 opacity-0 group-hover:opacity-100",
                              )}
                            >
                              {isSorted ? (sortDir === "asc" ? "↑" : "↓") : "↕"}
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
                        </button>
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {sortedNodes.map((node) => {
                  const cells = cellMap.get(node.id) ?? {}
                  const inMaint = isInMaintenance(node)
                  const rowAvg = computeRowAverage(cells, visibleTaskIds)
                  const avgToneCell: MatrixCell | undefined = rowAvg
                    ? {
                        latest: rowAvg.validCount > 0 ? rowAvg.avg : null,
                        avg: rowAvg.validCount > 0 ? rowAvg.avg : null,
                        loss: rowAvg.validCount > 0 ? rowAvg.loss : 100,
                        jitter: null,
                      }
                    : undefined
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
                          <span className="max-w-32 truncate sm:max-w-44" title={node.name}>
                            {node.name}
                          </span>
                        </div>
                      </td>

                      <td className="border-r border-border/60 bg-muted/15 p-1.5 text-center">
                        {rowAvg ? (
                          <div
                            onClick={() => onOpen(node.id)}
                            title={
                              rowAvg.validCount > 0
                                ? `${node.name} 综合均延迟: ${Math.round(rowAvg.avg)} ms (${rowAvg.validCount}/${rowAvg.totalCount} 条有效线路 · 平均丢包 ${rowAvg.loss.toFixed(1)}%)`
                                : `${node.name} 所有已绑定线路均超时`
                            }
                            className={cn(
                              "tnum mx-auto flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1.5 font-semibold ring-1 ring-inset transition-transform hover:scale-[1.02]",
                              cellTone(avgToneCell),
                            )}
                          >
                            <span>{rowAvg.validCount > 0 ? `${Math.round(rowAvg.avg)} ms` : "超时"}</span>
                          </div>
                        ) : (
                          <span className="text-muted-foreground/45">—</span>
                        )}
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
          {canScrollRight && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-gradient-to-l from-card/90 to-transparent sm:hidden"
            />
          )}
        </div>
      )}
    </div>
  )
}
