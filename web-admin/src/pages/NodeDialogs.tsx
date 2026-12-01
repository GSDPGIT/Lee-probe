import { useRef, useState } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"

import { Field, OptionRow, Segments } from "@/components/common"
import { CountryPicker, nameText, NodePicker } from "@/components/pickers"
import { SuggestInput, ZoneInput } from "@/components/suggest"
import { api, batchNodes, changes, gbOf, type Node, trafficCorrection } from "@/lib/api"
import { addMonths, clockSeconds, clockTime, cycleMonths, uptime, utcOffset } from "@/lib/format"
import { unresolvedOf, useSettings, zonesOf } from "@/lib/settings"

// Counters the panel can correct after migration or an accounting error.
const TRAFFIC_FIELDS = [
  ["total_rx", "累计下行"],
  ["total_tx", "累计上行"],
  ["month_rx", "本月下行"],
  ["month_tx", "本月上行"],
] as const
const TRAFFIC_MODES: Record<string, string> = {
  sum: "上下行相加",
  max: "取较大值",
  up: "仅上行",
  down: "仅下行",
}

export function GroupInput({ nodes, value, onChange }: {
  nodes: Pick<Node, "group">[]
  value: string
  onChange: (value: string) => void
}) {
  const counts = new Map<string, number>()
  for (const n of nodes) if (n.group) counts.set(n.group, (counts.get(n.group) ?? 0) + 1)
  if (!counts.size) {
    return <Input maxLength={13} value={value} onChange={(e) => onChange(e.target.value)} placeholder="未分组" />
  }
  return (
    <SuggestInput
      options={() => [...counts].map(([group, n]) => ({ value: group, note: `${n} 台` }))}
      empty="未分组"
      label="分组"
      value={value}
      onChange={onChange}
      maxLength={13}
      fresh={(name) => `新分组「${name}」，保存后生效`}
    />
  )
}

// Puts the nodes ticked here into one group, or, with the name left empty, out
// of any. Renaming or dissolving a group is the same act: filter the picker to
// it, tick all, then type the new name or clear it. One request, applied to all
// of them or none.
export function GroupDialog({ nodes, onClose, onSaved }: { nodes: Node[]; onClose: () => void; onSaved: (id: number, group: string) => void }) {
  const [name, setName] = useState("")
  const [chosen, setChosen] = useState<Set<number>>(new Set())
  const [saving, setSaving] = useState(false)
  const group = name.trim()
  // Counted against the live list, so a node deleted meanwhile is not sent.
  const ids = nodes.filter((n) => chosen.has(n.id)).map((n) => n.id)
  const pick = (list: Node[], on: boolean) =>
    setChosen((old) => {
      const next = new Set(old)
      for (const n of list) {
        if (on) next.add(n.id)
        else next.delete(n.id)
      }
      return next
    })

  async function save() {
    setSaving(true)
    try {
      await batchNodes({ ids, action: "set_group", group })
      toast.success(group ? `已把 ${ids.length} 台设为「${group}」` : `已把 ${ids.length} 台移出分组`)
      onClose()
      // The first that moved: one already in the group stays where it was.
      onSaved(nodes.find((n) => chosen.has(n.id) && n.group !== group)?.id ?? ids[0], group)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>设置分组</DialogTitle>
          <DialogDescription className="leading-relaxed">
            勾选节点，设为同一个分组。改名或解散：先筛选出这个分组、全选，再填新名字或清空。
          </DialogDescription>
        </DialogHeader>
        <form noValidate className="contents" onSubmit={(e) => { e.preventDefault(); save() }}>
          <div className="space-y-4">
            <Field label="分组名" hint="公开页可见，最多 13 字；留空为移出分组">
              <GroupInput nodes={nodes} value={name} onChange={setName} />
            </Field>
            <NodePicker nodes={nodes} chosen={chosen} onPick={pick} />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
            <Button type="submit" disabled={saving || !ids.length} className="max-w-full gap-0">
              <span className="truncate">{group ? `设为「${group}」` : "移出分组"}</span>
              {ids.length > 0 && <span className="tnum shrink-0">（{ids.length} 台）</span>}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function CreateNode({ onClose, onSaved }: {
  onClose: () => void
  onSaved: (id: number) => void
}) {
  const [name, setName] = useState("")
  const [saving, setSaving] = useState(false)

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) return toast.error("请填写节点名称")
    setSaving(true)
    try {
      const { id } = await api<{ id: number }>("/nodes", {
        method: "POST",
        body: JSON.stringify({ name: name.trim() }),
      })
      toast.success("节点已添加")
      onClose()
      onSaved(id)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>添加节点</DialogTitle>
        </DialogHeader>
        <form className="space-y-4" onSubmit={save}>
          <Field label="名称">
            <Input autoFocus maxLength={64} value={name} onChange={(e) => setName(e.target.value)} placeholder="香港 · 甲商家" />
          </Field>
          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
            <Button type="submit" disabled={saving}>添加</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// What a node without a billing zone follows, for the empty choice to name,
// and the zones the hub can resolve.
function useHubZone() {
  const { s } = useSettings(true)
  if (!s) return { label: "加载中", zones: [], unresolved: [] }
  const name = String(s.timezone || s.timezone_system || "")
  const offset = utcOffset(Number(s.timezone_offset ?? 0))
  return { label: name ? `${name}，${offset}` : offset, zones: zonesOf(s), unresolved: unresolvedOf(s) }
}

const CURRENCY_NAMES = new Intl.DisplayNames(["zh-CN"], { type: "currency" })

// The name confirms a code the hub can only check the shape of. DisplayNames
// echoes back a code outside ISO 4217 and throws on anything but three letters,
// which the hub refuses with its own message.
function currencyHint(code: string) {
  try {
    const name = CURRENCY_NAMES.of(code)
    return name === code ? "未知代码，照原样显示" : name
  } catch {
    return undefined
  }
}

type NodeTab = "basic" | "guard" | "traffic" | "billing"
const NODE_TABS: { key: NodeTab; label: string }[] = [
  { key: "basic", label: "基本" },
  { key: "guard", label: "守护与探测" },
  { key: "traffic", label: "流量" },
  { key: "billing", label: "计费" },
]
// The page each field is set on; the rest are on 基本.
const PAGE_OF: Partial<Record<keyof Node, NodeTab>> = {
  watch_targets: "guard",
  probe_extra: "guard",
  traffic_mode: "traffic",
  traffic_limit: "traffic",
  traffic_base: "traffic",
  traffic_reset_day: "traffic",
  traffic_reset_time: "traffic",
  billing_timezone: "traffic",
  price: "billing",
  currency: "billing",
  billing_cycle: "billing",
  expires_at: "billing",
}

// One dialog for everything set on a node, in three pages. Switching pages
// keeps what was typed, and one save sends every page's changes.
export function NodeForm({ node, nodes, onClose, onSaved }: {
  node: Node
  nodes: Node[]
  onClose: () => void
  onSaved: (group?: string) => void
}) {
  const [tab, setTab] = useState<NodeTab>("basic")
  const [form, setForm] = useState(node)
  const initialWatch = Array.isArray(node.watch_targets)
    ? node.watch_targets.join(", ")
    : (node.watch_targets ?? "")
  const [watchTargets, setWatchTargets] = useState(initialWatch)
  const [probeExtra, setProbeExtra] = useState(node.probe_extra ?? 0)
  // The GB everything on the traffic page is entered in, the provider's.
  const gb = gbOf(form.traffic_base)
  const [limitGb, setLimitGb] = useState(String(node.traffic_limit / gbOf(node.traffic_base) || ""))
  // Text, as the limit is: a number state turns an emptied box into 0.
  const [resetDay, setResetDay] = useState(String(node.traffic_reset_day))
  const [resetTime, setResetTime] = useState(clockTime(node.traffic_reset_time ?? 0))
  const hubZone = useHubZone()
  // The saved zone, still in the box, that the hub's host no longer resolves.
  const lostZone = !!form.billing_timezone && form.billing_timezone === node.billing_timezone
    && hubZone.unresolved.includes(form.billing_timezone)
  // Text rather than a number: a numeric state cannot represent an empty field,
  // so clearing it would snap back to 0 mid-entry. Empty means free.
  const [price, setPrice] = useState(node.price > 0 ? String(node.price) : "")
  // Whole years are entered in years, the way a five-year plan is sold.
  const months = cycleMonths(node.billing_cycle)
  const [unit, setUnit] = useState(months === 0 ? "once" : months % 12 ? "months" : "years")
  const [count, setCount] = useState(String(months % 12 ? months : months / 12 || 1))
  const [renewals, setRenewals] = useState(0)
  const length = Number(count) * (unit === "years" ? 12 : 1)
  const renewable = unit !== "once" && Number.isInteger(length) && length > 0 && !!form.expires_at
  const [saving, setSaving] = useState(false)
  const counters = (base: number) =>
    Object.fromEntries(TRAFFIC_FIELDS.map(([k]) => [k, String(Number((node[k] / gbOf(base)).toFixed(3)))])) as Record<string, string>
  const [traffic, setTraffic] = useState(() => counters(node.traffic_base))
  // Compared as entered rather than as bytes: rounding to GB would read as an
  // edit and zero a node that has transferred a few MB.
  const pristine = useRef(traffic)
  // The allowance as typed now counts in the new GB, which is what changing it
  // is for; a counter left as shown is shown again in it, so the switch alone
  // corrects nothing.
  const pickBase = (base: number) => {
    const before = pristine.current
    const after = counters(base)
    pristine.current = after
    setTraffic((t) => Object.fromEntries(TRAFFIC_FIELDS.map(([k]) => [k, t[k] === before[k] ? after[k] : t[k]])))
    set("traffic_base", base)
  }
  const set = <K extends keyof Node>(k: K, v: Node[K]) => setForm((f) => ({ ...f, [k]: v }))
  // What each address box falls back to when left empty.
  const automatic = (v6: boolean) => (v6 ? node.ipv6_auto : node.ipv4_auto) || "无"
  // A refusal names a field, so the page holding it is shown with the message.
  const refuse = (page: NodeTab, message: string) => {
    setTab(page)
    toast.error(message)
  }

  async function save() {
    if (!form.name.trim()) return refuse("basic", "请填写节点名称")
    const resetOn = Number(resetDay)
    if (!Number.isInteger(resetOn) || resetOn < 1 || resetOn > 31) return refuse("traffic", "每月重置日要填 1–31 之间的整数")
    // The hub refuses a length out of range and stores a named one by name, so
    // an unchanged length is compared in months, not in spelling.
    const cycle = unit === "once" ? "once" : `${length}m`
    const normalizedWatch = watchTargets
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)
      .join(",")
    const normalizedInitialWatch = initialWatch
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)
      .join(",")
    const patch: Record<string, unknown> = changes(node, {
      name: form.name.trim(),
      public: form.public,
      remark: form.remark,
      public_remark: (form.public_remark ?? "").trim(),
      group: (form.group ?? "").trim(),
      traffic_mode: form.traffic_mode,
      traffic_limit: Math.round(Number(limitGb) * gb),
      traffic_base: form.traffic_base,
      traffic_reset_day: resetOn,
      traffic_reset_time: clockSeconds(resetTime),
      billing_timezone: (form.billing_timezone ?? "").trim(),
      price: Math.max(0, Number(price) || 0),
      currency: form.currency,
      billing_cycle: cycleMonths(cycle) === months ? node.billing_cycle : cycle,
      expires_at: form.expires_at || null,
      notify: !!form.notify,
      mute_until: form.mute_until ?? 0,
      ipv4_pin: (form.ipv4_pin ?? "").trim(),
      ipv6_pin: (form.ipv6_pin ?? "").trim(),
      country_pin: (form.country_pin ?? "").trim().toUpperCase(),
    })
    if (normalizedWatch !== normalizedInitialWatch) patch.watch_targets = normalizedWatch
    if (probeExtra !== (node.probe_extra ?? 0)) patch.probe_extra = probeExtra
    const correction = trafficCorrection(pristine.current, traffic, gb)
    if (
      [patch.traffic_limit as number | undefined, ...Object.values(correction)].some(
        (v) => v !== undefined && (!Number.isSafeInteger(v) || v < 0),
      )
    ) {
      return refuse("traffic", "流量必须是有效的非负数，且不能超出精确计数范围")
    }
    // The pages holding what the request in flight sends.
    let sent: NodeTab[] = []
    setSaving(true)
    try {
      // The correction belongs to the new reset period, so its day is saved
      // first.
      if (Object.keys(patch).length) {
        const keys = Object.keys(patch) as (keyof Node)[]
        sent = NODE_TABS.map((t) => t.key).filter((page) => keys.some((k) => (PAGE_OF[k] ?? "basic") === page))
        await api(`/nodes/${node.id}`, { method: "PUT", body: JSON.stringify(patch) })
      }
      if (Object.keys(correction).length) {
        sent = ["traffic"]
        await api(`/nodes/${node.id}/traffic`, {
          method: "PUT",
          body: JSON.stringify(correction),
        })
      }
      toast.success("节点设置已保存")
      onClose()
      onSaved(patch.group as string | undefined)
    } catch (e) {
      // The hub names the field it refused but not the page: shown from a page
      // holding none of what was sent, the first page that does is brought up.
      if (sent.length && !sent.includes(tab)) setTab(sent[0])
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      {/* A fixed height from sm up, so the dialog keeps its size between
          pages; the title, the pages and the buttons stay put while the page
          between them scrolls. */}
      <DialogContent
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="flex flex-col gap-0 overflow-hidden p-0 sm:h-[min(42rem,calc(100dvh-2rem))] sm:max-w-2xl"
      >
        <DialogHeader className="gap-3 border-b px-6 pt-6 pb-4">
          <DialogTitle className="pr-6">{nameText(node.name)}</DialogTitle>
          <div className="flex justify-center sm:justify-start">
            <Segments label="设置分页" options={NODE_TABS} value={tab} onPick={setTab} />
          </div>
        </DialogHeader>
        {/* noValidate here and in the other dialogs: save() checks every field.
            The browser's own check would refuse a fractional GB against the
            default step of 1, and cannot point at a field on another page or
            folded inside 流量校正, so the save button would do nothing. */}
        <form noValidate className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => { e.preventDefault(); save() }}>
          {/* The scrollbar's width stays reserved: a page growing past the
              fold, as 流量校正 unfolds or a longer page is picked, would
              otherwise narrow every field by it. */}
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 [scrollbar-gutter:stable]">
            {tab === "basic" && (
              <div className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="名称">
                    <Input maxLength={64} value={form.name} onChange={(e) => set("name", e.target.value)} />
                  </Field>
                  <Field label="分组" hint="公开页可见，留空为未分组">
                    <GroupInput nodes={nodes} value={form.group ?? ""} onChange={(v) => set("group", v)} />
                  </Field>
                  <Field label="公开备注">
                    <Input
                      value={form.public_remark ?? ""}
                      onChange={(e) => set("public_remark", e.target.value)}
                      placeholder="公开页可见，最多 100 字"
                    />
                  </Field>
                  <Field label="私有备注">
                    <Input value={form.remark ?? ""} onChange={(e) => set("remark", e.target.value)} placeholder="仅管理员可见" />
                  </Field>
                </div>
                <section className="space-y-3">
                  {/* The two addresses equal in width; on a phone each takes a row. */}
                  <div className="grid gap-4 sm:grid-cols-[1fr_1fr_9.5rem]">
                    <Field label="IPv4">
                      <Input value={form.ipv4_pin ?? ""} onChange={(e) => set("ipv4_pin", e.target.value)} placeholder={`自动：${automatic(false)}`} />
                    </Field>
                    <Field label="IPv6">
                      <Input value={form.ipv6_pin ?? ""} onChange={(e) => set("ipv6_pin", e.target.value)} placeholder={`自动：${automatic(true)}`} />
                    </Field>
                    <Field
                      label="国家/地区"
                      className="w-40 sm:w-auto"
                      helpWidth="max-w-72"
                      help={
                        <>
                          <p>可搜索中文名称或直接填两个字母的国家/地区代码；留空按地址自动识别。</p>
                          <p>
                            例如：
                            {["中国 CN", "中国香港 HK", "日本 JP", "新加坡 SG", "美国 US", "德国 DE"].map((c, i) => (
                              <span key={c}>{i > 0 && "、"}<span className="whitespace-nowrap">{c}</span></span>
                            ))}
                          </p>
                        </>
                      }
                    >
                      <CountryPicker
                        value={form.country_pin ?? ""}
                        auto={node.country_auto}
                        onChange={(v) => set("country_pin", v)}
                      />
                    </Field>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    留空为自动；手填的值会一直显示，IP 变了要自己改。
                  </p>
                </section>
                <div className="grid gap-3 sm:grid-cols-2">
                  <OptionRow title="公开显示" hint="关闭后只在管理后台可见" toggle>
                    <Switch checked={form.public} onCheckedChange={(v) => set("public", v)} />
                  </OptionRow>
                  <OptionRow title="离线与负载告警" hint="掉线、高负载或硬件异常时推送通知" toggle>
                    <Switch checked={!!form.notify} onCheckedChange={(v) => set("notify", v)} />
                  </OptionRow>
                </div>
                <div className="space-y-2 rounded-lg border bg-muted/30 px-3 py-2.5 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-medium">计划维护静默窗口</div>
                      <div className="tnum text-xs text-muted-foreground">
                        {(form.mute_until ?? 0) > Math.floor(Date.now() / 1000)
                          ? `维护静默中（剩余 ${uptime((form.mute_until ?? 0) - Math.floor(Date.now() / 1000))}），期间抑制所有告警`
                          : "未开启维护窗口；变更系统或重启机器前可临时静默告警"}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {[
                      [1, "维护 1 小时"],
                      [4, "维护 4 小时"],
                      [24, "维护 24 小时"],
                    ].map(([hrs, label]) => (
                      <Button
                        key={hrs}
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => set("mute_until", Math.floor(Date.now() / 1000) + Number(hrs) * 3600)}
                      >
                        {label}
                      </Button>
                    ))}
                    {(form.mute_until ?? 0) > Math.floor(Date.now() / 1000) && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => set("mute_until", 0)}
                      >
                        取消维护
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )}
            {tab === "guard" && (
              <div className="space-y-5">
                <Field
                  label="服务 / 进程 / 端口守护 (watch_targets)"
                  hint="逗号分隔多个守护目标。Agent 每 10 秒本地巡检一次，异常或恢复时自动触发关键服务告警。"
                >
                  <Input
                    value={watchTargets}
                    onChange={(e) => setWatchTargets(e.target.value)}
                    spellCheck={false}
                    className="font-mono text-xs"
                    placeholder="systemd:nginx, proc:xray, port:443, win_svc:Spooler"
                  />
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <span className="text-[11px] text-muted-foreground">快捷添加示例：</span>
                    {["systemd:nginx", "systemd:docker", "proc:xray", "port:80", "port:443", "win_svc:W3SVC"].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => {
                          const existing = watchTargets
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean)
                          if (!existing.includes(preset)) {
                            setWatchTargets([...existing, preset].join(", "))
                          }
                        }}
                        className="rounded border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        + {preset}
                      </button>
                    ))}
                  </div>
                </Field>

                <div className="space-y-3 border-t pt-4">
                  <h4 className="text-sm font-medium">扩展网络与流媒体探测 (probe_extra)</h4>
                  <OptionRow
                    title="开启三网回程路由检测"
                    hint="自动识别电信 (CT) / 联通 (CU) / 移动 (CM) 回程线路（如 CN2 GIA / 9929 / CMIN2），每 12 小时低频巡检"
                    toggle
                  >
                    <Switch
                      checked={(probeExtra & 1) !== 0}
                      onCheckedChange={(on) => setProbeExtra((prev) => (on ? prev | 1 : prev & ~1))}
                    />
                  </OptionRow>
                  <OptionRow
                    title="开启流媒体 / AI 解锁检测"
                    hint="检测 Netflix、YouTube、ChatGPT、Claude、Disney+、TikTok 解锁状态与落地区域，每 12 小时低频巡检"
                    toggle
                  >
                    <Switch
                      checked={(probeExtra & 2) !== 0}
                      onCheckedChange={(on) => setProbeExtra((prev) => (on ? prev | 2 : prev & ~2))}
                    />
                  </OptionRow>
                </div>
              </div>
            )}
            {tab === "traffic" && (
              <div className="space-y-6">
                {/* Allowance and mode share a row; the reset and the zone it is
                    read in share the next, each taking a row of its own on a
                    phone, where the time with its seconds needs the width. */}
                <div className="grid grid-cols-2 gap-4">
                  <Field label="每月额度 (GB)">
                    <Input type="number" value={limitGb} onChange={(e) => setLimitGb(e.target.value)} placeholder="不限" />
                  </Field>
                  <Field label="计算方式">
                    <Select value={form.traffic_mode} onValueChange={(v) => set("traffic_mode", v)}>
                      <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent position="popper">
                        {Object.entries(TRAFFIC_MODES).map(([k, v]) => (
                          <SelectItem key={k} value={k}>{v}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="商家计量" hint="照商家后台的算法选，本页的 GB 与这台节点的流量显示都按它换算" className="col-span-2">
                    <Segments
                      label="商家计量"
                      options={[
                        { key: "1024", label: "1 GB = 1024 MB" },
                        { key: "1000", label: "1 GB = 1000 MB" },
                      ]}
                      value={form.traffic_base === 1000 ? "1000" : "1024"}
                      onPick={(k) => pickBase(Number(k))}
                    />
                  </Field>
                  <Field label="每月重置" hint="按商家时区，可精确到秒；改后本月重算" className="col-span-2 sm:col-span-1">
                    <div className="flex items-center gap-2">
                      <Input
                        type="number"
                        min={1}
                        max={31}
                        aria-label="重置日"
                        className="w-16 shrink-0"
                        value={resetDay}
                        onChange={(e) => setResetDay(e.target.value)}
                      />
                      <span className="shrink-0 text-sm text-muted-foreground">号</span>
                      <Input
                        type="time"
                        step={1}
                        aria-label="重置时刻"
                        className="min-w-0 flex-1"
                        value={resetTime}
                        onChange={(e) => setResetTime(e.target.value)}
                      />
                    </div>
                  </Field>
                  <Field
                    label="商家时区"
                    hint={lostZone ? undefined : `hub 现为 ${hubZone.label}`}
                    className="col-span-2 sm:col-span-1"
                  >
                    <ZoneInput
                      zones={hubZone.zones}
                      empty="跟随 hub"
                      value={form.billing_timezone ?? ""}
                      onChange={(v) => set("billing_timezone", v)}
                    />
                    {lostZone && (
                      <p className="text-xs text-amber-600 dark:text-amber-400">
                        hub 所在机器上找不到这个时区，现跟随 hub；装上 tzdata 即恢复
                      </p>
                    )}
                  </Field>
                </div>
                <details className="rounded-lg border bg-muted/30 px-3 py-2.5">
                  <summary className="cursor-pointer text-sm font-medium">流量校正</summary>
                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                    按 GB 填入需要校正的值，未修改的计数器继续正常累计。
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-4">
                    {TRAFFIC_FIELDS.map(([key, label]) => (
                      <Field key={key} label={`${label} (GB)`}>
                        <Input
                          type="number"
                          step="0.001"
                          value={traffic[key]}
                          onChange={(e) => setTraffic((t) => ({ ...t, [key]: e.target.value }))}
                        />
                      </Field>
                    ))}
                  </div>
                </details>
              </div>
            )}
            {tab === "billing" && (
              <div className="grid grid-cols-2 gap-4">
                <Field label="价格">
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={price}
                    onChange={(e) => setPrice(e.target.value)}
                    placeholder="免费"
                  />
                </Field>
                <Field
                  label="货币"
                  hint={currencyHint(form.currency.toUpperCase())}
                  helpWidth="max-w-72"
                  help={
                    <>
                      <p>填三个字母的货币代码，大小写都行。</p>
                      <p>
                        例如：
                        {["美元 USD", "人民币 CNY", "港币 HKD", "新台币 TWD", "欧元 EUR", "日元 JPY"].map((c, i) => (
                          <span key={c}>{i > 0 && "、"}<span className="whitespace-nowrap">{c}</span></span>
                        ))}
                      </p>
                    </>
                  }
                >
                  {/* Uppercased by CSS: rewriting the value mid-composition would
                      break an input method, and the hub stores it uppercased. */}
                  <Input
                    maxLength={3}
                    autoCapitalize="characters"
                    spellCheck={false}
                    className="uppercase"
                    value={form.currency}
                    onChange={(e) => set("currency", e.target.value)}
                    placeholder="USD"
                  />
                </Field>
                <Field label="付款周期" className="col-span-2 sm:col-span-1">
                  <div className="flex gap-2">
                    {unit !== "once" && (
                      <Input
                        type="number"
                        min="1"
                        step="1"
                        aria-label="周期长度"
                        className="w-16 shrink-0"
                        value={count}
                        onChange={(e) => setCount(e.target.value)}
                      />
                    )}
                    <Select value={unit} onValueChange={setUnit}>
                      <SelectTrigger className="min-w-0 flex-1"><SelectValue /></SelectTrigger>
                      <SelectContent position="popper">
                        <SelectItem value="months">月</SelectItem>
                        <SelectItem value="years">年</SelectItem>
                        <SelectItem value="once">一次性</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </Field>
                <Field
                  label="到期时间"
                  hint="按商家时区跨日"
                  className="col-span-2 sm:col-span-1"
                  action={renewable && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      className="-my-1"
                      title="提前续费后点这里，到期时间往后加一个付款周期，保存后生效"
                      onClick={() => {
                        set("expires_at", addMonths(form.expires_at!, length))
                        setRenewals((n) => n + 1)
                      }}
                    >
                      续期
                    </Button>
                  )}
                >
                  <div className="relative">
                    <Input type="date" value={form.expires_at ?? ""} onChange={(e) => set("expires_at", e.target.value)} />
                    {/* Keyed by the count so that every click replays the animation. */}
                    {renewals > 0 && (
                      <span
                        key={renewals}
                        aria-hidden
                        className="pointer-events-none absolute -top-4 left-1/2 -translate-x-1/2 text-sm font-semibold text-primary animate-[renewed_900ms_ease-out_forwards] motion-reduce:hidden"
                      >
                        +1
                      </span>
                    )}
                  </div>
                </Field>
              </div>
            )}
          </div>
          <DialogFooter className="border-t px-6 py-4">
            <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
            <Button type="submit" disabled={saving}>保存</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
