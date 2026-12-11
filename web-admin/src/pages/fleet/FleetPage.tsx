import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ArrowDownAZ, Bell, BellOff, CreditCard, Eye, EyeOff, FolderInput, Layers, Link2, Plus, Server, ShieldCheck, Sparkles, Trash2, Wrench, X } from "lucide-react"
import { toast } from "sonner"
import { ConfirmDialog, Segments } from "@/components/common"
import { useDragOrder } from "@/components/drag"
import { regionName } from "@/components/Flag"
import { GroupFilter, NodeSearch, searchNodes, useGroupFilter } from "@/components/pickers"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { api, batchNodes, byName, fetchFxRates, groupsOf, inGroup, keepOrder, moveIdToRank, type FxRates, type Node, type UserRole } from "@/lib/api"
import { uninstallCommand, type CommandPlatform } from "@/lib/commands"
import { useSettings } from "@/lib/settings"
import { InstallDialog, RegisterDialog, useRegisterWindow } from "@/pages/Install"
import { BatchOpsUpgradeModal, OpsModal } from "@/pages/OpsModal"
import { BatchBillingModal, BatchGroupModal, BatchPingBindModal } from "@/pages/fleet/BatchActions"
import { FleetDetailDrawer } from "@/pages/fleet/FleetDetailDrawer"
import { CreateNode, GroupDialog, NodeForm } from "@/pages/fleet/FleetDialogs"
import { ATTENTION_FILTERS, buildRowModel, FleetRow, type FleetRowHandlers, type FleetThresholds } from "@/pages/fleet/FleetRow"
import { FleetSummaryBar } from "@/pages/fleet/FleetSummaryBar"
import { MuteMenuPopover, UninstallSnippet } from "@/pages/fleet/fleetUi"

type BatchDialogMode = "group" | "billing" | "ping-bind" | "delete" | "ops-upgrade" | null

export function FleetPage({
  nodes,
  refresh,
  site,
  refusal,
  role = "admin",
}: {
  nodes: Node[]
  refresh: () => void
  site: string
  refusal: string
  role?: UserRole
}) {
  const isAdmin = role === "admin"
  const canOperate = isAdmin || role === "operator"
  const settings = useSettings(true, isAdmin).s
  const nowSec = Math.floor(Date.now() / 1000)
  const thresholds: FleetThresholds = {
    warnAt: Number(settings?.notify_traffic) || 80,
    expiryDays: Number(settings?.notify_expiry) || 7,
    cpuWarn: Number(settings?.notify_cpu) || 90,
    memWarn: Number(settings?.notify_mem) || 90,
    diskWarn: Number(settings?.notify_disk) || 90,
    nowSec,
  }

  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<Node | null>(null)
  const [drawerNode, setDrawerNode] = useState<Node | null>(null)
  const [opsNode, setOpsNode] = useState<Node | null>(null)
  const [installNode, setInstallNode] = useState<Node | null>(null)
  const [deleteNode, setDeleteNode] = useState<Node | null>(null)
  const [registerOpen, setRegisterOpen] = useState(false)
  const [groupingOpen, setGroupingOpen] = useState(false)
  const [sortPromptOpen, setSortPromptOpen] = useState(false)
  const [deletingBusy, setDeletingBusy] = useState(false)
  const [uninstallPlat, setUninstallPlat] = useState<CommandPlatform>("unix")

  const reg = useRegisterWindow(isAdmin)
  const [selectedIdsRaw, setSelectedIdsRaw] = useState<Set<number>>(new Set())
  const anchorIdRef = useRef<number | null>(null)
  const [batchModal, setBatchModal] = useState<BatchDialogMode>(null)
  const [batchMuteOpen, setBatchMuteOpen] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)

  const [query, setQuery] = useState("")
  const [group, setGroup] = useGroupFilter(nodes)
  const [statusKey, setStatusKey] = useState("all")
  const [fxRates, setFxRates] = useState<FxRates | null>(null)

  useEffect(() => {
    let alive = true
    void fetchFxRates().then((res) => alive && res && setFxRates(res))
    return () => {
      alive = false
    }
  }, [])

  const scrollTargetRef = useRef<{ id: number; group?: string } | null>(null)
  const drag = useDragOrder(nodes, "nodes", refresh)
  const latestOrderRef = useRef(drag.order)
  useEffect(() => {
    latestOrderRef.current = drag.order
  })

  const groupedList = inGroup(searchNodes(drag.order, query), group)
  const buckets = ATTENTION_FILTERS.map((f) => ({ ...f, rows: groupedList.filter((n) => f.match(n, thresholds)) }))
  const activeBucket = buckets.find((b) => b.key === statusKey)
  const hasAttentionChips = statusKey !== "all" || ATTENTION_FILTERS.some((f) => nodes.some((n) => f.match(n, thresholds)))
  const chipOptions = buckets
    .filter((b) => b.key === statusKey || b.rows.length > 0)
    .map((b) => ({
      key: b.key,
      label: (
        <>
          {b.label}{" "}
          <span className={`tnum ml-0.5 text-xs font-normal ${b.key === statusKey ? "text-muted-foreground" : ""}`}>
            {b.rows.length}
          </span>
        </>
      ),
    }))
  const visible = activeBucket?.rows ?? groupedList

  const liveIdSet = useMemo(() => new Set(nodes.map((n) => n.id)), [nodes])
  const selectedIds = useMemo(() => [...selectedIdsRaw].filter((id) => liveIdSet.has(id)), [selectedIdsRaw, liveIdSet])
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const visibleIds = useMemo(() => visible.map((n) => n.id), [visible])
  const selectedVisible = visibleIds.filter((id) => selectedSet.has(id)).length
  const allVisibleChecked = visibleIds.length > 0 && selectedVisible === visibleIds.length
  const partialVisibleChecked = selectedVisible > 0 && !allVisibleChecked

  const selectAllRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = partialVisibleChecked
  }, [partialVisibleChecked])

  useEffect(() => {
    if (!scrollTargetRef.current) return
    const { id, group: joined } = scrollTargetRef.current
    const found = nodes.find((n) => n.id === id)
    if (!found || (joined !== undefined && found.group !== joined)) return
    document.querySelector(`tbody tr[data-id="${id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" })
    scrollTargetRef.current = null
  })

  const filtering = query.trim() !== "" || group !== "all" || statusKey !== "all"
  const headRowRef = useRef<HTMLTableRowElement>(null)
  const [lockedCols, setLockedCols] = useState<{ width: number; shares: number[] } | null>(null)
  const withFrozenCols = <T,>(setter: (v: T) => void) => (val: T) => {
    const tr = headRowRef.current
    if (!filtering && tr) {
      const w = tr.getBoundingClientRect().width
      setLockedCols({ width: w, shares: [...tr.cells].map((c) => c.getBoundingClientRect().width / w) })
    }
    setter(val)
  }
  const activeCols = filtering ? lockedCols : null
  useEffect(() => {
    if (!activeCols) return
    const w0 = innerWidth
    const reset = () => innerWidth !== w0 && setLockedCols(null)
    addEventListener("resize", reset)
    return () => removeEventListener("resize", reset)
  }, [activeCols])

  const colStyle = (idx: number) => (activeCols?.shares[idx] ? { width: `${activeCols.shares[idx] * 100}%` } : undefined)
  const uninstallCmd = refusal ? "" : uninstallCommand(site, uninstallPlat)

  const warnDragLocked = () =>
    toast("筛选时不能拖动排序", {
      id: "drag-locked",
      action: {
        label: "清除筛选",
        onClick: () => {
          scrollTo(0, 0)
          setQuery("")
          setGroup("all")
          setStatusKey("all")
        },
      },
    })

  const lockedHandle = {
    onPointerDown: (ev: React.PointerEvent) => ev.button === 0 && warnDragLocked(),
    onKeyDown: (ev: React.KeyboardEvent) => {
      if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
        ev.preventDefault()
        warnDragLocked()
      }
    },
  }

  const applyNodeMute = async (id: number, hours: number) => {
    const mute_until = hours > 0 ? Math.floor(Date.now() / 1000) + hours * 3600 : 0
    try {
      if (isAdmin) await api(`/nodes/${id}`, { method: "PUT", body: JSON.stringify({ mute_until }) })
      else {
        await batchNodes({ ids: [id], action: "set_mute", mute_until }).catch(() =>
          api(`/nodes/${id}`, { method: "PUT", body: JSON.stringify({ mute_until }) }),
        )
      }
      toast.success(hours > 0 ? `已开启 ${hours} 小时计划维护静默` : "已取消维护窗口")
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    }
  }

  const applyNodeCountry = async (id: number, pin: string) => {
    const iso = pin.trim().toUpperCase()
    try {
      await api(`/nodes/${id}`, { method: "PUT", body: JSON.stringify({ country_pin: iso }) })
      toast.success(iso ? `已修改国旗为 ${regionName(iso)} (${iso})` : "已恢复按 IP 自动识别国旗")
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    }
  }

  const liveRef = useRef({ drag, filtering, lockedHandle, nodes, visibleIds, applyNodeMute, applyNodeCountry })
  useLayoutEffect(() => {
    liveRef.current = { drag, filtering, lockedHandle, nodes, visibleIds, applyNodeMute, applyNodeCountry }
  })

  const [rowHandlers] = useState<FleetRowHandlers>(() => {
    const openers = {
      monitor: setDrawerNode,
      ops: setOpsNode,
      install: setInstallNode,
      edit: setEditing,
      delete: setDeleteNode,
    }
    return {
      dragHandle: (id) => ({
        onPointerDown: (e) => (liveRef.current.filtering ? liveRef.current.lockedHandle : liveRef.current.drag.handle(id)).onPointerDown(e),
        onKeyDown: (e) => (liveRef.current.filtering ? liveRef.current.lockedHandle : liveRef.current.drag.handle(id)).onKeyDown(e),
      }),
      changeRank: (id, targetRank) => {
        const ids = liveRef.current.drag.order.map((n) => n.id)
        const next = moveIdToRank(ids, id, targetRank)
        if (!next) return
        const pos = Math.max(1, Math.min(ids.length, Math.round(targetRank)))
        const tbody = headRowRef.current?.closest("table")?.tBodies[0] ?? null
        void liveRef.current.drag.arrange(next, tbody).then((ok) => {
          if (ok) toast.success(`默认排序已更新（第 ${pos} 位）`, { id: "order-saved", duration: 2000 })
        })
      },
      triggerAction: (action, id) => {
        const target = liveRef.current.nodes.find((n) => n.id === id)
        if (target) openers[action](target)
      },
      applyMute: (id, hrs) => void liveRef.current.applyNodeMute(id, hrs),
      pinCountry: (id, pin) => void liveRef.current.applyNodeCountry(id, pin),
      selectRow: (id, checked, shiftKey) => {
        setSelectedIdsRaw((prev) => {
          const next = new Set(prev)
          const list = liveRef.current.visibleIds
          const anchor = anchorIdRef.current
          if (shiftKey && anchor !== null) {
            const a = list.indexOf(anchor)
            const b = list.indexOf(id)
            if (a >= 0 && b >= 0) {
              const [lo, hi] = a < b ? [a, b] : [b, a]
              for (let i = lo; i <= hi; i++) {
                if (checked) next.add(list[i])
                else next.delete(list[i])
              }
              anchorIdRef.current = id
              return next
            }
          }
          if (checked) next.add(id)
          else next.delete(id)
          anchorIdRef.current = id
          return next
        })
      },
    }
  })

  const focusSavedNode = (id: number, joinedGroup?: string) => {
    if (joinedGroup) scrollTargetRef.current = { id, group: joinedGroup }
    refresh()
  }

  async function applyAlphaSort() {
    setSortPromptOpen(false)
    const tbody = headRowRef.current!.closest("table")!.tBodies[0]
    const prevIds = drag.order.map((n) => n.id)
    if (!(await drag.arrange(byName(drag.order).map((n) => n.id), tbody))) return
    const revert = () => drag.arrange(keepOrder(prevIds, latestOrderRef.current).map((n) => n.id), tbody)
    toast.success("已按名称排序", { duration: 15_000, action: { label: "撤销", onClick: revert } })
  }

  async function confirmDeleteSingle() {
    if (!deleteNode) return
    setDeletingBusy(true)
    try {
      await api(`/nodes/${deleteNode.id}`, { method: "DELETE" })
      toast.success("已删除")
      setDeleteNode(null)
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setDeletingBusy(false)
    }
  }

  async function executeBatch(req: Parameters<typeof batchNodes>[0], msg: string, clearSelected = false) {
    if (!selectedIds.length || batchBusy) return
    setBatchBusy(true)
    try {
      await batchNodes(req)
      toast.success(msg)
      if (clearSelected) setSelectedIdsRaw(new Set())
      setBatchModal(null)
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBatchBusy(false)
    }
  }

  const selectedLabel = useMemo(() => {
    const names = nodes.filter((n) => selectedSet.has(n.id)).map((n) => n.name)
    return names.length <= 4 ? names.join("、") : `${names.slice(0, 4).join("、")} 等 ${names.length} 台`
  }, [nodes, selectedSet])

  const rankById = useMemo(() => new Map(drag.order.map((n, i) => [n.id, i + 1])), [drag.order])
  const baseCol = (canOperate ? 1 : 0) + (isAdmin ? 1 : 0)

  return (
    <div className={`space-y-4 ${selectedIds.length > 0 ? "pb-20" : ""}`}>
      {refusal && <p className="text-sm text-muted-foreground">{refusal}</p>}

      <FleetSummaryBar nodes={nodes} site={site} fxRates={fxRates} thresholds={thresholds} />

      <div className="flex flex-wrap items-center justify-end gap-2">
        <div className={`mr-auto flex w-full gap-2 sm:w-auto ${hasAttentionChips ? "xl:mr-0" : ""}`}>
          <NodeSearch className="min-w-0 flex-1 sm:w-64 sm:flex-none xl:w-48" value={query} onChange={withFrozenCols(setQuery)} />
          <GroupFilter nodes={nodes} value={group} onChange={withFrozenCols(setGroup)} className="w-32" />
        </div>
        {hasAttentionChips && (
          <div className="order-last min-h-8 w-full xl:order-none xl:mr-auto xl:w-auto">
            {chipOptions.length > 0 && (
              <Segments
                label="按状态筛选"
                value={statusKey}
                onPick={(k) => withFrozenCols(setStatusKey)(statusKey === k ? "all" : k)}
                options={chipOptions}
              />
            )}
          </div>
        )}
        {isAdmin && (
          <>
            <Button variant="outline" disabled={!nodes.length} onClick={() => setGroupingOpen(true)}>
              <Layers /> 分组
            </Button>
            <Button
              variant="outline"
              disabled={Boolean(refusal)}
              onClick={() => {
                reg.sync()
                setRegisterOpen(true)
              }}
              className="tnum"
            >
              <Server /> 批量添加{reg.left > 0 && ` · ${Math.ceil(reg.left / 60)} 分`}
            </Button>
            <Button disabled={Boolean(refusal)} onClick={() => setCreating(true)}>
              <Plus /> 添加节点
            </Button>
          </>
        )}
      </div>

      <Card className="overflow-x-auto p-0">
        <Table className={activeCols ? "table-fixed" : ""} style={activeCols ? { minWidth: activeCols.width } : undefined}>
          <TableHeader>
            <TableRow ref={headRowRef}>
              {canOperate && (
                <TableHead className="w-9 pr-0" style={colStyle(0)}>
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    checked={allVisibleChecked}
                    disabled={!visible.length}
                    aria-label="全选当前列表节点"
                    onChange={(ev) => {
                      const on = ev.target.checked
                      setSelectedIdsRaw((prev) => {
                        const next = new Set(prev)
                        for (const id of visibleIds) {
                          if (on) next.add(id)
                          else next.delete(id)
                        }
                        return next
                      })
                    }}
                    className="size-3.5 rounded accent-primary align-middle"
                  />
                </TableHead>
              )}
              {isAdmin && (
                <TableHead className="w-[86px] pr-1 whitespace-nowrap" style={colStyle(canOperate ? 1 : 0)} title="拖动或手动输入编号调整默认排序，最上方为 1">
                  排序
                </TableHead>
              )}
              <TableHead className="w-[19%]" style={colStyle(baseCol)}>
                {isAdmin && nodes.length > 1 ? (
                  <button
                    type="button"
                    className="-mx-1 inline-flex items-center gap-1 rounded px-1 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    title={groupsOf(nodes).length ? "按分组名、再按名称排序" : "按名称排序"}
                    onClick={() => {
                      const cur = drag.order.map((n) => n.id).join()
                      if (byName(drag.order).map((n) => n.id).join() === cur) toast("已经是按名称排的顺序")
                      else setSortPromptOpen(true)
                    }}
                  >
                    名称 <ArrowDownAZ className="size-3.5" />
                  </button>
                ) : (
                  "名称"
                )}
              </TableHead>
              <TableHead className="w-[14%]" style={colStyle(baseCol + 1)}>IP</TableHead>
              <TableHead className="w-[8%]" style={colStyle(baseCol + 2)}>状态</TableHead>
              <TableHead className="w-[21%]" style={colStyle(baseCol + 3)}>实时负载 / 容器 / GPU</TableHead>
              <TableHead className="w-[12%]" style={colStyle(baseCol + 4)}>流量</TableHead>
              <TableHead className="w-[11%]" style={colStyle(baseCol + 5)}>价格 / 到期</TableHead>
              <TableHead className="text-right" style={colStyle(baseCol + 6)}>操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((node) => {
              const dragMeta = drag.row(node.id)
              return (
                <FleetRow
                  key={node.id}
                  {...buildRowModel({
                    node,
                    rank: rankById.get(node.id) ?? 1,
                    totalCount: drag.order.length,
                    selected: selectedSet.has(node.id),
                    thresholds,
                    rowClass: dragMeta.className,
                    dragged: dragMeta["data-dragging"],
                    filtering,
                    refused: Boolean(refusal),
                    role,
                    handlers: rowHandlers,
                  })}
                />
              )
            })}
          </TableBody>
        </Table>
        {!visible.length && (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {!nodes.length
              ? "还没有节点，右上角添加"
              : activeBucket && groupedList.length
                ? `当前没有${activeBucket.label}的节点`
                : "没有匹配的节点"}
          </p>
        )}
      </Card>

      {canOperate && selectedIds.length > 0 && (
        <div
          role="region"
          aria-label="批量操作栏"
          className="fixed inset-x-4 bottom-4 z-30 mx-auto flex w-fit max-w-full flex-wrap items-center gap-1.5 rounded-xl border bg-background/95 px-3 py-2 shadow-xl backdrop-blur-md animate-in fade-in slide-in-from-bottom-3 duration-150 dark:border-white/15"
        >
          <span className="tnum px-1.5 text-xs font-medium">已选 {selectedIds.length} 台</span>
          <Button size="xs" variant="ghost" onClick={() => setSelectedIdsRaw(new Set())} title="取消选择" className="text-muted-foreground">
            <X className="size-3.5" /> 取消
          </Button>
          <span className="mx-0.5 h-4 w-px bg-border" />
          {isAdmin && (
            <>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => void executeBatch({ ids: selectedIds, action: "set_public", public: true }, `已将 ${selectedIds.length} 台设为公开`)}>
                <Eye className="size-3.5" /> 公开
              </Button>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => void executeBatch({ ids: selectedIds, action: "set_public", public: false }, `已将 ${selectedIds.length} 台设为私有`)}>
                <EyeOff className="size-3.5" /> 私有
              </Button>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => setBatchModal("group")}>
                <FolderInput className="size-3.5" /> 分组
              </Button>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => void executeBatch({ ids: selectedIds, action: "set_notify", notify: true }, `已开启 ${selectedIds.length} 台节点的告警通知`)}>
                <Bell className="size-3.5" /> 开告警
              </Button>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => void executeBatch({ ids: selectedIds, action: "set_notify", notify: false }, `已关闭 ${selectedIds.length} 台节点的告警通知`)}>
                <BellOff className="size-3.5" /> 关告警
              </Button>
            </>
          )}

          <MuteMenuPopover
            open={batchMuteOpen}
            onOpenChange={setBatchMuteOpen}
            side="top"
            align="center"
            widthClass="w-40"
            includeCancel
            trigger={
              <Button size="xs" variant="outline" disabled={batchBusy}>
                <Wrench className="size-3.5" /> 维护静默
              </Button>
            }
            onSelect={(hrs) => {
              const mute_until = hrs > 0 ? Math.floor(Date.now() / 1000) + hrs * 3600 : 0
              void executeBatch(
                { ids: selectedIds, action: "set_mute", mute_until },
                hrs > 0 ? `已为 ${selectedIds.length} 台节点开启 ${hrs} 小时维护静默` : `已取消 ${selectedIds.length} 台节点的维护窗口`,
              )
            }}
          />

          {isAdmin && (
            <>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => setBatchModal("ping-bind")}>
                <Link2 className="size-3.5" /> 绑定探测
              </Button>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => void executeBatch({ ids: selectedIds, action: "reprobe" }, `已触发 ${selectedIds.length} 台节点的 IP 原生归属与流媒体解锁重测`)}>
                <Sparkles className="size-3.5" /> 重测 IP/解锁
              </Button>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => setBatchModal("billing")}>
                <CreditCard className="size-3.5" /> 计费/币种
              </Button>
              <Button size="xs" variant="outline" disabled={batchBusy} onClick={() => setBatchModal("ops-upgrade")}>
                <ShieldCheck className="size-3.5" /> 滚动升级 Agent
              </Button>
              <Button size="xs" variant="destructive" disabled={batchBusy} onClick={() => setBatchModal("delete")}>
                <Trash2 className="size-3.5" /> 删除
              </Button>
            </>
          )}
        </div>
      )}

      {drawerNode && (
        <FleetDetailDrawer
          nodeId={drawerNode.id}
          initialNode={drawerNode}
          nodes={nodes}
          site={site}
          onOpenOps={
            isAdmin
              ? (n) => {
                  setDrawerNode(null)
                  setOpsNode(n)
                }
              : undefined
          }
          onRefresh={refresh}
          onClose={() => setDrawerNode(null)}
        />
      )}

      {isAdmin && opsNode && <OpsModal node={nodes.find((n) => n.id === opsNode.id) ?? opsNode} onClose={() => setOpsNode(null)} />}
      {batchModal === "ops-upgrade" && (
        <BatchOpsUpgradeModal nodes={nodes.filter((n) => selectedSet.has(n.id))} onClose={() => setBatchModal(null)} onDone={refresh} />
      )}
      {batchModal === "ping-bind" && (
        <BatchPingBindModal ids={selectedIds} onClose={() => setBatchModal(null)} onDone={() => { setBatchModal(null); refresh() }} />
      )}
      {batchModal === "group" && (
        <BatchGroupModal ids={selectedIds} nodes={nodes} onClose={() => setBatchModal(null)} onDone={() => { setBatchModal(null); refresh() }} />
      )}
      {batchModal === "billing" && (
        <BatchBillingModal ids={selectedIds} onClose={() => setBatchModal(null)} onDone={() => { setBatchModal(null); refresh() }} />
      )}
      {batchModal === "delete" && (
        <ConfirmDialog
          title={`批量删除 ${selectedIds.length} 台节点？`}
          description={`将删除「${selectedLabel}」及其全部历史监控指标、流量记录与连接凭证，操作不可撤销。`}
          confirmLabel={batchBusy ? "删除中…" : `确认删除 (${selectedIds.length} 台)`}
          busy={batchBusy}
          onClose={() => setBatchModal(null)}
          onConfirm={() => void executeBatch({ ids: selectedIds, action: "delete" }, `已批量删除 ${selectedIds.length} 台节点`, true)}
        >
          <UninstallSnippet heading="卸载各机器上的 agent" command={uninstallCmd} platform={uninstallPlat} onPlatformChange={setUninstallPlat} />
        </ConfirmDialog>
      )}
      {creating && (
        <CreateNode
          onClose={() => setCreating(false)}
          onSaved={(id) => {
            scrollTargetRef.current = { id }
            refresh()
          }}
        />
      )}
      {editing && (
        <NodeForm node={editing} nodes={nodes} onClose={() => setEditing(null)} onSaved={(g) => focusSavedNode(editing.id, g)} />
      )}
      {sortPromptOpen && (
        <ConfirmDialog
          title="按名称重新排序？"
          description={`全部 ${nodes.length} 台节点将${groupsOf(nodes).length ? "先按分组名、组内再按名称" : "按名称"}重排${groupsOf(nodes).length ? "，未分组的排在最后" : ""}。当前的顺序会被替换，公开页同步变化；排序后 15 秒内可在提示里撤销。`}
          confirmLabel="排序"
          onClose={() => setSortPromptOpen(false)}
          onConfirm={() => void applyAlphaSort()}
        />
      )}
      {groupingOpen && <GroupDialog nodes={drag.order} onClose={() => setGroupingOpen(false)} onSaved={focusSavedNode} />}
      {registerOpen && <RegisterDialog site={site} reg={reg} onClose={() => { setRegisterOpen(false); refresh() }} />}
      {installNode && <InstallDialog node={installNode} site={site} onClose={() => setInstallNode(null)} onRotated={refresh} />}
      {deleteNode && (
        <ConfirmDialog
          title={`删除节点「${deleteNode.name}」？`}
          description="历史指标、流量记录和凭证一并删除，不可恢复。"
          confirmLabel="删除节点"
          busy={deletingBusy}
          onClose={() => setDeleteNode(null)}
          onConfirm={() => void confirmDeleteSingle()}
        >
          <UninstallSnippet heading="卸载 agent" command={uninstallCmd} platform={uninstallPlat} onPlatformChange={setUninstallPlat} showHint />
        </ConfirmDialog>
      )}
    </div>
  )
}
