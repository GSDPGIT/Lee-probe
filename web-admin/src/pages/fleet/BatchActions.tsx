import { useEffect, useState } from "react"
import { toast } from "sonner"

import { Field, Segments } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { api, batchNodes, type Node, type PingTask } from "@/lib/api"
import { GroupInput } from "@/pages/fleet/FleetDialogs"
import { DialogFormShell } from "@/pages/fleet/fleetUi"

const BILLING_CYCLE_ITEMS: readonly [value: string, label: string][] = [
  ["monthly", "月付 (monthly)"],
  ["quarterly", "季付 (quarterly)"],
  ["semiannual", "半年付 (semiannual)"],
  ["yearly", "年付 (yearly)"],
  ["biennial", "两年付 (biennial)"],
  ["triennial", "三年付 (triennial)"],
  ["once", "一次性买断 (once)"],
]

export function BatchGroupModal({
  ids,
  nodes,
  onClose,
  onDone,
}: {
  ids: number[]
  nodes: Node[]
  onClose: () => void
  onDone: () => void
}) {
  const [targetGroup, setTargetGroup] = useState("")
  const [busy, setBusy] = useState(false)
  const trimmed = targetGroup.trim()

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await batchNodes({ ids, action: "set_group", group: trimmed })
      toast.success(trimmed ? `已将 ${ids.length} 台节点设为分组「${trimmed}」` : `已将 ${ids.length} 台节点移出分组`)
      onDone()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogFormShell
      title="批量修改分组"
      description={`已选中 ${ids.length} 台节点，留空保存表示移出分组。`}
      onClose={onClose}
      onSubmit={handleSave}
      submitDisabled={busy}
      submitLabel={trimmed ? `设为「${trimmed}」` : "移出分组"}
    >
      <Field label="目标分组" hint="公开页可见，最多 13 字">
        <GroupInput nodes={nodes} value={targetGroup} onChange={setTargetGroup} />
      </Field>
    </DialogFormShell>
  )
}

export function BatchBillingModal({
  ids,
  onClose,
  onDone,
}: {
  ids: number[]
  onClose: () => void
  onDone: () => void
}) {
  const [cycle, setCycle] = useState("monthly")
  const [currency, setCurrency] = useState("CNY")
  const [busy, setBusy] = useState(false)

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    const iso = currency.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(iso)) return toast.error("请填写 3 个字母的 ISO 货币代码，如 CNY、USD、HKD")
    setBusy(true)
    try {
      await batchNodes({ ids, action: "set_billing", billing_cycle: cycle, currency: iso })
      toast.success(`已批量更新 ${ids.length} 台节点的计费周期与币种`)
      onDone()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogFormShell
      title="批量修改计费周期与币种"
      description={`统一设置已选中的 ${ids.length} 台节点的计费周期与结算货币。`}
      onClose={onClose}
      onSubmit={handleSave}
      submitDisabled={busy}
      submitLabel={`应用到 ${ids.length} 台`}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="计费周期">
          <Select value={cycle} onValueChange={setCycle}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper">
              {BILLING_CYCLE_ITEMS.map(([val, text]) => (
                <SelectItem key={val} value={val}>
                  {text}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="结算币种" hint="如 CNY、USD、EUR、HKD、JPY">
          <Input
            maxLength={3}
            spellCheck={false}
            className="uppercase"
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
            placeholder="CNY"
          />
        </Field>
      </div>
    </DialogFormShell>
  )
}

export function BatchPingBindModal({
  ids,
  onClose,
  onDone,
}: {
  ids: number[]
  onClose: () => void
  onDone: () => void
}) {
  const [taskList, setTaskList] = useState<PingTask[] | null>(null)
  const [selectedTasks, setSelectedTasks] = useState<Set<number>>(new Set())
  const [opMode, setOpMode] = useState<"bind_ping_tasks" | "unbind_ping_tasks">("bind_ping_tasks")
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    api<{ tasks?: PingTask[] } | PingTask[]>("/ping-tasks")
      .then((data) => {
        if (alive) setTaskList(Array.isArray(data) ? data : (data.tasks ?? []))
      })
      .catch((err: Error) => {
        if (!alive) return
        toast.error(err.message)
        setTaskList([])
      })
    return () => {
      alive = false
    }
  }, [])

  function flipTask(taskId: number) {
    setSelectedTasks((prev) => {
      const next = new Set(prev)
      if (next.has(taskId)) next.delete(taskId)
      else next.add(taskId)
      return next
    })
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    const taskIds = [...selectedTasks]
    if (!taskIds.length) return toast.error("请至少勾选一个探测任务")
    setBusy(true)
    try {
      const res = await batchNodes({ ids, action: opMode, task_ids: taskIds })
      const affected = res.affected ?? 0
      toast.success(
        opMode === "bind_ping_tasks"
          ? `已为 ${ids.length} 台节点批量绑定 ${taskIds.length} 项探测任务（新增 ${affected} 条绑定）`
          : `已为 ${ids.length} 台节点批量解除 ${taskIds.length} 项探测任务（移除 ${affected} 条绑定）`,
      )
      onDone()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const actionLabel = busy
    ? "处理中…"
    : opMode === "bind_ping_tasks"
      ? `绑定 ${selectedTasks.size} 项到 ${ids.length} 台`
      : `解绑 ${selectedTasks.size} 项（${ids.length} 台）`

  return (
    <DialogFormShell
      title="批量绑定 / 解绑探测任务"
      description={`为已选中的 ${ids.length} 台节点一键追加或解除三网 TCP / ICMP / HTTP 监控项，下发后实时生效。`}
      maxWidth="sm:max-w-lg"
      locked={busy}
      onClose={onClose}
      onSubmit={handleSave}
      submitDisabled={busy || selectedTasks.size === 0}
      submitLabel={actionLabel}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments
          label="绑定模式"
          value={opMode}
          onPick={setOpMode}
          options={[
            { key: "bind_ping_tasks", label: "批量追加绑定" },
            { key: "unbind_ping_tasks", label: "批量解除绑定" },
          ]}
        />
        {taskList && taskList.length > 0 && (
          <div className="flex items-center gap-1.5 text-xs">
            <Button type="button" size="xs" variant="ghost" onClick={() => setSelectedTasks(new Set(taskList.map((t) => t.id)))}>
              全选
            </Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setSelectedTasks(new Set())}>
              清空
            </Button>
          </div>
        )}
      </div>

      <div className="max-h-64 space-y-1.5 overflow-y-auto rounded-lg border p-2">
        {taskList === null ? (
          <p className="py-6 text-center text-xs text-muted-foreground">正在加载探测任务列表…</p>
        ) : taskList.length === 0 ? (
          <p className="py-6 text-center text-xs text-muted-foreground">暂无可用探测任务，请先在「网络拨测」中添加</p>
        ) : (
          taskList.map((t) => {
            const isChecked = selectedTasks.has(t.id)
            return (
              <label
                key={t.id}
                className={`flex cursor-pointer items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs transition-colors ${
                  isChecked ? "border-primary/40 bg-primary/8" : "border-transparent hover:bg-muted/50"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={() => flipTask(t.id)}
                    className="size-3.5 accent-primary"
                  />
                  <span className="truncate font-medium text-foreground">{t.name}</span>
                  <Badge variant="outline" className="px-1 py-0 text-[10px] font-normal uppercase">
                    {t.kind}
                  </Badge>
                </span>
                <span className="tnum shrink-0 font-mono text-[11px] text-muted-foreground">{t.target}</span>
              </label>
            )
          })
        )}
      </div>
    </DialogFormShell>
  )
}
