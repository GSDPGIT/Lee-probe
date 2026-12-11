import { useEffect, useState } from "react"
import { toast } from "sonner"

import { Field, Segments } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { api, batchNodes, type Node, type PingTask } from "@/lib/api"
import { GroupInput } from "@/pages/fleet/FleetDialogs"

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
  const [group, setGroup] = useState("")
  const [saving, setSaving] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const clean = group.trim()
    setSaving(true)
    try {
      await batchNodes({ ids, action: "set_group", group: clean })
      toast.success(clean ? `已将 ${ids.length} 台节点设为分组「${clean}」` : `已将 ${ids.length} 台节点移出分组`)
      onDone()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>批量修改分组</DialogTitle>
          <DialogDescription className="tnum">已选中 {ids.length} 台节点，留空保存表示移出分组。</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <Field label="目标分组" hint="公开页可见，最多 13 字">
            <GroupInput nodes={nodes} value={group} onChange={setGroup} />
          </Field>
          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {group.trim() ? `设为「${group.trim()}」` : "移出分组"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const BATCH_CYCLES = [
  { value: "monthly", label: "月付 (monthly)" },
  { value: "quarterly", label: "季付 (quarterly)" },
  { value: "semiannual", label: "半年付 (semiannual)" },
  { value: "yearly", label: "年付 (yearly)" },
  { value: "biennial", label: "两年付 (biennial)" },
  { value: "triennial", label: "三年付 (triennial)" },
  { value: "once", label: "一次性买断 (once)" },
]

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
  const [saving, setSaving] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const code = currency.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(code)) return toast.error("请填写 3 个字母的 ISO 货币代码，如 CNY、USD、HKD")
    setSaving(true)
    try {
      await batchNodes({ ids, action: "set_billing", billing_cycle: cycle, currency: code })
      toast.success(`已批量更新 ${ids.length} 台节点的计费周期与币种`)
      onDone()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>批量修改计费周期与币种</DialogTitle>
          <DialogDescription className="tnum">统一设置已选中的 {ids.length} 台节点的计费周期与结算货币。</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="计费周期">
              <Select value={cycle} onValueChange={setCycle}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {BATCH_CYCLES.map((c) => (
                    <SelectItem key={c.value} value={c.value}>
                      {c.label}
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
          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              应用到 {ids.length} 台
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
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
  const [tasks, setTasks] = useState<PingTask[] | null>(null)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [mode, setMode] = useState<"bind_ping_tasks" | "unbind_ping_tasks">("bind_ping_tasks")
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    api<{ tasks?: PingTask[] } | PingTask[]>("/ping-tasks")
      .then((res) => {
        if (!active) return
        const list = Array.isArray(res) ? res : (res.tasks ?? [])
        setTasks(list)
      })
      .catch((err: Error) => {
        if (active) {
          toast.error(err.message)
          setTasks([])
        }
      })
    return () => {
      active = false
    }
  }, [])

  function toggleTask(id: number) {
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const task_ids = [...picked]
    if (!task_ids.length) return toast.error("请至少勾选一个探测任务")
    setSaving(true)
    try {
      const res = await batchNodes({ ids, action: mode, task_ids })
      toast.success(
        mode === "bind_ping_tasks"
          ? `已为 ${ids.length} 台节点批量绑定 ${task_ids.length} 项探测任务（新增 ${res.affected ?? 0} 条绑定）`
          : `已为 ${ids.length} 台节点批量解除 ${task_ids.length} 项探测任务（移除 ${res.affected ?? 0} 条绑定）`,
      )
      onDone()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>批量绑定 / 解绑探测任务</DialogTitle>
          <DialogDescription className="tnum">
            为已选中的 {ids.length} 台节点一键追加或解除三网 TCP / ICMP / HTTP 监控项，下发后实时生效。
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Segments
              label="绑定模式"
              value={mode}
              onPick={setMode}
              options={[
                { key: "bind_ping_tasks", label: "批量追加绑定" },
                { key: "unbind_ping_tasks", label: "批量解除绑定" },
              ]}
            />
            {tasks && tasks.length > 0 && (
              <div className="flex items-center gap-1.5 text-xs">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setPicked(new Set(tasks.map((t) => t.id)))}
                >
                  全选
                </Button>
                <Button type="button" size="xs" variant="ghost" onClick={() => setPicked(new Set())}>
                  清空
                </Button>
              </div>
            )}
          </div>

          <div className="max-h-64 space-y-1.5 overflow-y-auto rounded-lg border p-2">
            {tasks === null ? (
              <p className="py-6 text-center text-xs text-muted-foreground">正在加载探测任务列表…</p>
            ) : tasks.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">暂无可用探测任务，请先在「网络拨测」中添加</p>
            ) : (
              tasks.map((task) => {
                const checked = picked.has(task.id)
                return (
                  <label
                    key={task.id}
                    className={`flex cursor-pointer items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs transition-colors ${
                      checked ? "border-primary/40 bg-primary/8" : "border-transparent hover:bg-muted/50"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleTask(task.id)}
                        className="size-3.5 accent-primary"
                      />
                      <span className="truncate font-medium text-foreground">{task.name}</span>
                      <Badge variant="outline" className="px-1 py-0 text-[10px] font-normal uppercase">
                        {task.kind}
                      </Badge>
                    </span>
                    <span className="tnum shrink-0 font-mono text-[11px] text-muted-foreground">{task.target}</span>
                  </label>
                )
              })
            )}
          </div>

          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving || picked.size === 0}>
              {saving
                ? "处理中…"
                : mode === "bind_ping_tasks"
                  ? `绑定 ${picked.size} 项到 ${ids.length} 台`
                  : `解绑 ${picked.size} 项（${ids.length} 台）`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
