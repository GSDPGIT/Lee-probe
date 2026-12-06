import { useEffect, useState } from "preact/hooks"
import { fetchNodeHistory, type HistoryResponse, type Node } from "@/lib/api"
import { CountryFlag, StatusBadge } from "@/components/Badges"
import { LatencyChart, ResourceCharts } from "@/components/Charts"
import { IconX } from "@/components/Icons"
import { cn } from "@/lib/cn"
import { cpuName, distroShort } from "@/lib/format"

const RANGES = [
  { hours: 1, label: "1小时" },
  { hours: 6, label: "6小时" },
  { hours: 24, label: "1天" },
  { hours: 168, label: "7天" },
] as const

export function HoverPanorama({
  node,
  anchorTop,
  onEnter,
  onLeave,
  onClose,
  onOpenDetail,
}: {
  node: Node
  anchorTop: boolean
  onEnter: () => void
  onLeave: () => void
  onClose: () => void
  onOpenDetail: (id: number) => void
}) {
  const [hours, setHours] = useState(24)
  const [state, setState] = useState<{ key: string; data: HistoryResponse | null; err: string }>({
    key: "",
    data: null,
    err: "",
  })

  const key = `${node.id}:${hours}`

  useEffect(() => {
    let active = true
    fetchNodeHistory(node.id, hours, "all", 480)
      .then((res) => {
        if (active) setState({ key, data: res, err: "" })
      })
      .catch((e: Error) => {
        if (active) setState({ key, data: null, err: e.message })
      })
    return () => {
      active = false
    }
  }, [node.id, hours, key])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const loading = state.key !== key

  return (
    <div
      role="dialog"
      aria-label={`${node.name} 全景视图`}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
      className={cn(
        "surface fixed left-1/2 z-40 flex max-h-[82vh] w-[min(960px,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden shadow-2xl ring-1 ring-border/80",
        anchorTop ? "top-16" : "bottom-4",
      )}
      style={{ backgroundColor: "var(--popover)" }}
    >
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/75 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <CountryFlag code={node.country} />
          <span className="truncate text-sm font-semibold text-foreground">{node.name}</span>
          <StatusBadge node={node} />
          <span className="hidden truncate text-[11px] text-muted-foreground md:inline">
            {[distroShort(node.os), node.cpu_name ? `${cpuName(node.cpu_name)} ×${node.cpu_cores}核` : `${node.cpu_cores}核`]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg bg-muted/70 p-0.5 text-[11px]">
            {RANGES.map((r) => (
              <button
                key={r.hours}
                type="button"
                onClick={() => setHours(r.hours)}
                className={cn(
                  "rounded-md px-2 py-0.5 font-medium transition-colors",
                  hours === r.hours ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {r.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => {
              onClose()
              onOpenDetail(node.id)
            }}
            className="rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground shadow-2xs transition-opacity hover:opacity-90"
          >
            完整详情 →
          </button>
          <button
            type="button"
            aria-label="关闭浮窗"
            onClick={onClose}
            className="inline-flex size-7 items-center justify-center rounded-lg border bg-card text-muted-foreground hover:text-foreground"
          >
            <IconX className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Panorama Body: 4 Synchronized Resource Charts + Smooth Multi-Probe Latency Chart */}
      <div className="space-y-3 overflow-y-auto p-3.5">
        {loading ? (
          <div className="grid gap-3 md:grid-cols-2">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-40 animate-pulse rounded-lg border border-border/60 bg-muted/40" />
            ))}
            <div className="h-56 animate-pulse rounded-lg border border-border/60 bg-muted/40 md:col-span-2" />
          </div>
        ) : state.err ? (
          <div className="py-10 text-center text-xs text-danger">读取全景数据失败：{state.err}</div>
        ) : state.data ? (
          <>
            {state.data.metrics.length > 0 && (
              <ResourceCharts
                points={state.data.metrics}
                hours={hours}
                memTotal={node.mem_total}
                diskTotal={node.disk_total}
                compact
              />
            )}
            <LatencyChart
              ping={state.data.ping}
              probes={state.data.probes}
              loss={state.data.loss}
              probeMeta={state.data.probe_meta}
              hours={hours}
              compact
              embedded
            />
          </>
        ) : null}
      </div>
    </div>
  )
}
