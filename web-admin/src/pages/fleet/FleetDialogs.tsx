import { useRef, useState } from "react"
import { toast } from "sonner"

import { Field, OptionRow, Segments } from "@/components/common"
import { CountryPicker, nameText, NodePicker } from "@/components/pickers"
import { SuggestInput, ZoneInput } from "@/components/suggest"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { api, batchNodes, changes, gbOf, trafficCorrection } from "@/lib/api"
import type { Node } from "@/lib/api"
import { addMonths, clockSeconds, clockTime, cycleMonths, uptime, utcOffset } from "@/lib/format"
import { unresolvedOf, useSettings, zonesOf } from "@/lib/settings"
import { DialogFormShell } from "./fleetUi"
import { NodeAdvancedSecurityAndDdns } from "./NodeAdvancedTab"

const COUNTER_KEYS = [
  ["total_rx", "累计下行"],
  ["total_tx", "累计上行"],
  ["month_rx", "本月下行"],
  ["month_tx", "本月上行"],
] as const

const METERING_MODES: [string, string][] = [
  ["sum", "上下行相加"],
  ["max", "取较大值"],
  ["up", "仅上行"],
  ["down", "仅下行"],
]

const COUNTRY_SAMPLES = ["中国 CN", "中国香港 HK", "中国台湾 TW", "日本 JP", "新加坡 SG", "韩国 KR", "美国 US", "德国 DE"]
const CURRENCY_SAMPLES = ["美元 USD", "人民币 CNY", "港币 HKD", "新台币 TWD", "欧元 EUR", "日元 JPY"]
const GUARD_PRESETS = ["systemd:nginx", "systemd:docker", "proc:xray", "port:80", "port:443", "win_svc:W3SVC"]
const MUTE_SHORTCUTS: [number, string][] = [[1, "维护 1 小时"], [4, "维护 4 小时"], [24, "维护 24 小时"]]

type EditTab = "basic" | "guard" | "traffic" | "billing"
const EDIT_TABS: { key: EditTab; label: string }[] = [
  { key: "basic", label: "基本" },
  { key: "guard", label: "守护与探测" },
  { key: "traffic", label: "流量" },
  { key: "billing", label: "计费" },
]

const FIELD_TAB_MAP: Partial<Record<keyof Node, EditTab>> = {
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

const currencyLabeler = new Intl.DisplayNames(["zh-CN"], { type: "currency" })
function describeCurrency(raw: string): string | undefined {
  try {
    const out = currencyLabeler.of(raw)
    return out === raw ? "未知代码，照原样显示" : out
  } catch {
    return undefined
  }
}

function usePanelZone() {
  const { s } = useSettings(true)
  if (!s) return { label: "加载中", zones: [] as string[], unresolved: [] as string[] }
  const tzName = String(s.timezone || s.timezone_system || "")
  const offsetText = utcOffset(Number(s.timezone_offset ?? 0))
  return { label: tzName ? `${tzName}，${offsetText}` : offsetText, zones: zonesOf(s), unresolved: unresolvedOf(s) }
}

function SampleChips({ items }: { items: string[] }) {
  return (
    <p>
      例如：
      {items.map((entry, idx) => (
        <span key={entry}>{idx > 0 && "、"}<span className="whitespace-nowrap">{entry}</span></span>
      ))}
    </p>
  )
}

export function GroupInput({ nodes, value, onChange }: { nodes: Pick<Node, "group">[]; value: string; onChange: (value: string) => void }) {
  const groupTotals = new Map<string, number>()
  for (const item of nodes) {
    if (item.group) groupTotals.set(item.group, (groupTotals.get(item.group) ?? 0) + 1)
  }
  if (!groupTotals.size) {
    return <Input maxLength={13} value={value} onChange={(e) => onChange(e.target.value)} placeholder="未分组" />
  }
  return (
    <SuggestInput
      options={() => [...groupTotals].map(([grp, cnt]) => ({ value: grp, note: `${cnt} 台` }))}
      empty="未分组"
      label="分组"
      value={value}
      onChange={onChange}
      maxLength={13}
      fresh={(txt) => `新分组「${txt}」，保存后生效`}
    />
  )
}

export function GroupDialog({ nodes, onClose, onSaved }: { nodes: Node[]; onClose: () => void; onSaved: (id: number, group: string) => void }) {
  const [groupText, setGroupText] = useState("")
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const targetGroup = groupText.trim()
  const liveIds = nodes.filter((n) => selected.has(n.id)).map((n) => n.id)

  const toggleNodes = (subset: Node[], checked: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      for (const item of subset) {
        if (checked) next.add(item.id)
        else next.delete(item.id)
      }
      return next
    })

  async function handleAssign(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await batchNodes({ ids: liveIds, action: "set_group", group: targetGroup })
      toast.success(targetGroup ? `已把 ${liveIds.length} 台设为「${targetGroup}」` : `已把 ${liveIds.length} 台移出分组`)
      onClose()
      const firstMoved = nodes.find((n) => selected.has(n.id) && n.group !== targetGroup)?.id ?? liveIds[0]
      onSaved(firstMoved, targetGroup)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogFormShell
      title="设置分组"
      description="勾选节点，设为同一个分组。改名或解散：先筛选出这个分组、全选，再填新名字或清空。"
      maxWidth="sm:max-w-2xl"
      noValidate
      preventAutoFocus
      onClose={onClose}
      onSubmit={handleAssign}
      submitDisabled={busy || !liveIds.length}
      submitContent={
        <>
          <span className="truncate">{targetGroup ? `设为「${targetGroup}」` : "移出分组"}</span>
          {liveIds.length > 0 && <span className="tnum shrink-0">（{liveIds.length} 台）</span>}
        </>
      }
    >
      <Field label="分组名" hint="公开页可见，最多 13 字；留空为移出分组">
        <GroupInput nodes={nodes} value={groupText} onChange={setGroupText} />
      </Field>
      <NodePicker nodes={nodes} chosen={selected} onPick={toggleNodes} />
    </DialogFormShell>
  )
}

export function CreateNode({ onClose, onSaved }: { onClose: () => void; onSaved: (id: number) => void }) {
  const [title, setTitle] = useState("")
  const [busy, setBusy] = useState(false)

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault()
    const clean = title.trim()
    if (!clean) return void toast.error("请填写节点名称")
    setBusy(true)
    try {
      const created = await api<{ id: number }>("/nodes", { method: "POST", body: JSON.stringify({ name: clean }) })
      toast.success("节点已添加")
      onClose()
      onSaved(created.id)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogFormShell title="添加节点" onClose={onClose} onSubmit={handleCreate} submitLabel="添加" submitDisabled={busy}>
      <Field label="名称">
        <Input autoFocus maxLength={64} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="香港 · 甲商家" />
      </Field>
    </DialogFormShell>
  )
}

export function NodeForm({ node, nodes, onClose, onSaved }: { node: Node; nodes: Node[]; onClose: () => void; onSaved: (group?: string) => void }) {
  const [activeTab, setActiveTab] = useState<EditTab>("basic")
  const [draft, setDraft] = useState(node)
  const initialWatchStr = Array.isArray(node.watch_targets) ? node.watch_targets.join(", ") : (node.watch_targets ?? "")
  const [watchInput, setWatchInput] = useState(initialWatchStr)
  const [probeExtra, setProbeExtra] = useState(node.probe_extra ?? 0)

  const unitBytes = gbOf(draft.traffic_base)
  const [quotaGb, setQuotaGb] = useState(String(node.traffic_limit / gbOf(node.traffic_base) || ""))
  const [resetDayStr, setResetDayStr] = useState(String(node.traffic_reset_day))
  const [resetClock, setResetClock] = useState(clockTime(node.traffic_reset_time ?? 0))
  const panelZone = usePanelZone()
  const missingZone = Boolean(draft.billing_timezone && draft.billing_timezone === node.billing_timezone && panelZone.unresolved.includes(draft.billing_timezone))

  const [priceInput, setPriceInput] = useState(node.price > 0 ? String(node.price) : "")
  const initMonths = cycleMonths(node.billing_cycle)
  const [cycleUnit, setCycleUnit] = useState(initMonths === 0 ? "once" : initMonths % 12 ? "months" : "years")
  const [cycleQty, setCycleQty] = useState(String(initMonths % 12 ? initMonths : initMonths / 12 || 1))
  const [renewTick, setRenewTick] = useState(0)
  const [saving, setSaving] = useState(false)

  const buildCounters = (base: number) =>
    Object.fromEntries(COUNTER_KEYS.map(([k]) => [k, String(Number((node[k] / gbOf(base)).toFixed(3)))])) as Record<string, string>
  const [counterDraft, setCounterDraft] = useState(() => buildCounters(node.traffic_base))
  const baselineRef = useRef(counterDraft)

  const totalMonths = Number(cycleQty) * (cycleUnit === "years" ? 12 : 1)
  const canExtend = cycleUnit !== "once" && Number.isInteger(totalMonths) && totalMonths > 0 && Boolean(draft.expires_at)

  const updateField = <K extends keyof Node>(key: K, val: Node[K]) => setDraft((prev) => ({ ...prev, [key]: val }))
  const switchBase = (nextBase: number) => {
    const oldSnap = baselineRef.current
    const newSnap = buildCounters(nextBase)
    baselineRef.current = newSnap
    setCounterDraft((cur) => Object.fromEntries(COUNTER_KEYS.map(([k]) => [k, cur[k] === oldSnap[k] ? newSnap[k] : cur[k]])))
    updateField("traffic_base", nextBase)
  }

  const reject = (page: EditTab, msg: string) => {
    setActiveTab(page)
    toast.error(msg)
  }

  const normalizeCsv = (raw: string) => raw.split(",").map((s) => s.trim()).filter(Boolean).join(",")

  async function submitForm(e: React.FormEvent) {
    e.preventDefault()
    if (!draft.name.trim()) return reject("basic", "请填写节点名称")
    const dayNum = Number(resetDayStr)
    if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) return reject("traffic", "每月重置日要填 1–31 之间的整数")

    const cycleExpr = cycleUnit === "once" ? "once" : `${totalMonths}m`
    const diff: Record<string, unknown> = changes(node, {
      name: draft.name.trim(),
      public: draft.public,
      remark: draft.remark,
      public_remark: (draft.public_remark ?? "").trim(),
      group: (draft.group ?? "").trim(),
      traffic_mode: draft.traffic_mode,
      traffic_limit: Math.round(Number(quotaGb) * unitBytes),
      traffic_base: draft.traffic_base,
      traffic_reset_day: dayNum,
      traffic_reset_time: clockSeconds(resetClock),
      billing_timezone: (draft.billing_timezone ?? "").trim(),
      price: Math.max(0, Number(priceInput) || 0),
      currency: draft.currency,
      billing_cycle: cycleMonths(cycleExpr) === initMonths ? node.billing_cycle : cycleExpr,
      expires_at: draft.expires_at || null,
      notify: Boolean(draft.notify),
      mute_until: draft.mute_until ?? 0,
      ipv4_pin: (draft.ipv4_pin ?? "").trim(),
      ipv6_pin: (draft.ipv6_pin ?? "").trim(),
      country_pin: (draft.country_pin ?? "").trim().toUpperCase(),
    })

    const nextWatch = normalizeCsv(watchInput)
    if (nextWatch !== normalizeCsv(initialWatchStr)) diff.watch_targets = nextWatch
    if (probeExtra !== (node.probe_extra ?? 0)) diff.probe_extra = probeExtra

    const adj = trafficCorrection(baselineRef.current, counterDraft, unitBytes)
    const numericChecks = [diff.traffic_limit as number | undefined, ...Object.values(adj)]
    if (numericChecks.some((v) => v !== undefined && (!Number.isSafeInteger(v) || v < 0))) {
      return reject("traffic", "流量必须是有效的非负数，且不能超出精确计数范围")
    }

    let touchedPages: EditTab[] = []
    setSaving(true)
    try {
      if (Object.keys(diff).length) {
        const diffKeys = Object.keys(diff) as (keyof Node)[]
        touchedPages = EDIT_TABS.map((t) => t.key).filter((pg) => diffKeys.some((k) => (FIELD_TAB_MAP[k] ?? "basic") === pg))
        await api(`/nodes/${node.id}`, { method: "PUT", body: JSON.stringify(diff) })
      }
      if (Object.keys(adj).length) {
        touchedPages = ["traffic"]
        await api(`/nodes/${node.id}/traffic`, { method: "PUT", body: JSON.stringify(adj) })
      }
      toast.success("节点设置已保存")
      onClose()
      onSaved(diff.group as string | undefined)
    } catch (err) {
      if (touchedPages.length && !touchedPages.includes(activeTab)) setActiveTab(touchedPages[0])
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const nowSec = Math.floor(Date.now() / 1000)
  const muteRemaining = (draft.mute_until ?? 0) > nowSec ? (draft.mute_until ?? 0) - nowSec : 0

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="flex flex-col gap-0 overflow-hidden p-0 sm:h-[min(42rem,calc(100dvh-2rem))] sm:max-w-2xl">
        <DialogHeader className="gap-3 border-b px-6 pt-6 pb-4">
          <DialogTitle className="pr-6">{nameText(node.name)}</DialogTitle>
          <div className="flex justify-center sm:justify-start">
            <Segments label="设置分页" options={EDIT_TABS} value={activeTab} onPick={setActiveTab} />
          </div>
        </DialogHeader>

        <form noValidate className="flex min-h-0 flex-1 flex-col" onSubmit={submitForm}>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 [scrollbar-gutter:stable]">
            {activeTab === "basic" && (
              <div className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="名称"><Input maxLength={64} value={draft.name} onChange={(e) => updateField("name", e.target.value)} /></Field>
                  <Field label="分组" hint="公开页可见，留空为未分组"><GroupInput nodes={nodes} value={draft.group ?? ""} onChange={(v) => updateField("group", v)} /></Field>
                  <Field label="公开备注"><Input value={draft.public_remark ?? ""} onChange={(e) => updateField("public_remark", e.target.value)} placeholder="公开页可见，最多 100 字" /></Field>
                  <Field label="私有备注"><Input value={draft.remark ?? ""} onChange={(e) => updateField("remark", e.target.value)} placeholder="仅管理员可见" /></Field>
                </div>

                <section className="space-y-3">
                  <div className="grid gap-4 sm:grid-cols-[1fr_1fr_11rem]">
                    <Field label="IPv4"><Input value={draft.ipv4_pin ?? ""} onChange={(e) => updateField("ipv4_pin", e.target.value)} placeholder={`自动：${node.ipv4_auto || "无"}`} /></Field>
                    <Field label="IPv6"><Input value={draft.ipv6_pin ?? ""} onChange={(e) => updateField("ipv6_pin", e.target.value)} placeholder={`自动：${node.ipv6_auto || "无"}`} /></Field>
                    <Field
                      label="国旗 / 国家地区"
                      className="w-44 sm:w-auto"
                      helpWidth="max-w-72"
                      help={
                        <>
                          <p>用于手动指定首页卡片显示的国旗与归属地区；适合广播 IP、中转机或 GeoIP 识别不准的机器。留空则按 IP 自动识别。</p>
                          <SampleChips items={COUNTRY_SAMPLES} />
                        </>
                      }
                    >
                      <CountryPicker value={draft.country_pin ?? ""} auto={node.country_auto} onChange={(v) => updateField("country_pin", v)} />
                    </Field>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    留空按 IP 自动识别；若服务器实际地区与 IP 识别不符，点开「国旗 / 国家地区」即可搜索中文或代码强制修改国旗。
                  </p>
                </section>

                <div className="grid gap-3 sm:grid-cols-2">
                  <OptionRow title="公开显示" hint="关闭后只在管理后台可见" toggle>
                    <Switch checked={draft.public} onCheckedChange={(v) => updateField("public", v)} />
                  </OptionRow>
                  <OptionRow title="离线与负载告警" hint="掉线、高负载或硬件异常时推送通知" toggle>
                    <Switch checked={Boolean(draft.notify)} onCheckedChange={(v) => updateField("notify", v)} />
                  </OptionRow>
                </div>

                <div className="space-y-2 rounded-lg border bg-muted/30 px-3 py-2.5 text-sm">
                  <div>
                    <div className="font-medium">计划维护静默窗口</div>
                    <div className="tnum text-xs text-muted-foreground">
                      {muteRemaining > 0
                        ? `维护静默中（剩余 ${uptime(muteRemaining)}），期间抑制所有告警`
                        : "未开启维护窗口；变更系统或重启机器前可临时静默告警"}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {MUTE_SHORTCUTS.map(([hrs, lbl]) => (
                      <Button key={hrs} type="button" size="xs" variant="outline" onClick={() => updateField("mute_until", Math.floor(Date.now() / 1000) + hrs * 3600)}>
                        {lbl}
                      </Button>
                    ))}
                    {muteRemaining > 0 && (
                      <Button type="button" size="xs" variant="ghost" onClick={() => updateField("mute_until", 0)}>取消维护</Button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {activeTab === "guard" && (
              <div className="space-y-5">
                <Field label="服务 / 进程 / 端口守护 (watch_targets)" hint="逗号分隔多个守护目标。Agent 每 10 秒本地巡检一次，异常或恢复时自动触发关键服务告警。">
                  <Input value={watchInput} onChange={(e) => setWatchInput(e.target.value)} spellCheck={false} className="font-mono text-xs" placeholder="systemd:nginx, proc:xray, port:443, win_svc:Spooler" />
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <span className="text-[11px] text-muted-foreground">快捷添加示例：</span>
                    {GUARD_PRESETS.map((sample) => (
                      <button
                        key={sample}
                        type="button"
                        onClick={() => {
                          const list = watchInput.split(",").map((s) => s.trim()).filter(Boolean)
                          if (!list.includes(sample)) setWatchInput([...list, sample].join(", "))
                        }}
                        className="rounded border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        + {sample}
                      </button>
                    ))}
                  </div>
                </Field>
                <NodeAdvancedSecurityAndDdns node={node} probeExtra={probeExtra} setProbeExtra={setProbeExtra} onRblChanged={() => onSaved()} />
              </div>
            )}

            {activeTab === "traffic" && (
              <div className="space-y-6">
                <div className="grid grid-cols-2 gap-4">
                  <Field label="每月额度 (GB)"><Input type="number" value={quotaGb} onChange={(e) => setQuotaGb(e.target.value)} placeholder="不限" /></Field>
                  <Field label="计算方式">
                    <Select value={draft.traffic_mode} onValueChange={(v) => updateField("traffic_mode", v)}>
                      <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent position="popper">
                        {METERING_MODES.map(([val, lbl]) => <SelectItem key={val} value={val}>{lbl}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="商家计量" hint="照商家后台的算法选，本页的 GB 与这台节点的流量显示都按它换算" className="col-span-2">
                    <Segments
                      label="商家计量"
                      options={[{ key: "1024", label: "1 GB = 1024 MB" }, { key: "1000", label: "1 GB = 1000 MB" }]}
                      value={draft.traffic_base === 1000 ? "1000" : "1024"}
                      onPick={(v) => switchBase(Number(v))}
                    />
                  </Field>
                  <Field label="每月重置" hint="按商家时区，可精确到秒；改后本月重算" className="col-span-2 sm:col-span-1">
                    <div className="flex items-center gap-2">
                      <Input type="number" min={1} max={31} aria-label="重置日" className="w-16 shrink-0" value={resetDayStr} onChange={(e) => setResetDayStr(e.target.value)} />
                      <span className="shrink-0 text-sm text-muted-foreground">号</span>
                      <Input type="time" step={1} aria-label="重置时刻" className="min-w-0 flex-1" value={resetClock} onChange={(e) => setResetClock(e.target.value)} />
                    </div>
                  </Field>
                  <Field label="商家时区" hint={missingZone ? undefined : `hub 现为 ${panelZone.label}`} className="col-span-2 sm:col-span-1">
                    <ZoneInput zones={panelZone.zones} empty="跟随 hub" value={draft.billing_timezone ?? ""} onChange={(v) => updateField("billing_timezone", v)} />
                    {missingZone && (
                      <p className="text-xs text-amber-600 dark:text-amber-400">hub 所在机器上找不到这个时区，现跟随 hub；装上 tzdata 即恢复</p>
                    )}
                  </Field>
                </div>
                <details className="rounded-lg border bg-muted/30 px-3 py-2.5">
                  <summary className="cursor-pointer text-sm font-medium">流量校正</summary>
                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">按 GB 填入需要校正的值，未修改的计数器继续正常累计。</p>
                  <div className="mt-3 grid grid-cols-2 gap-4">
                    {COUNTER_KEYS.map(([key, lbl]) => (
                      <Field key={key} label={`${lbl} (GB)`}>
                        <Input type="number" step="0.001" value={counterDraft[key]} onChange={(e) => setCounterDraft((prev) => ({ ...prev, [key]: e.target.value }))} />
                      </Field>
                    ))}
                  </div>
                </details>
              </div>
            )}

            {activeTab === "billing" && (
              <div className="grid grid-cols-2 gap-4">
                <Field label="价格">
                  <Input type="number" min="0" step="0.01" value={priceInput} onChange={(e) => setPriceInput(e.target.value)} placeholder="免费" />
                </Field>
                <Field
                  label="货币"
                  hint={describeCurrency(draft.currency.toUpperCase())}
                  helpWidth="max-w-72"
                  help={<><p>填三个字母的货币代码，大小写都行。</p><SampleChips items={CURRENCY_SAMPLES} /></>}
                >
                  <Input maxLength={3} autoCapitalize="characters" spellCheck={false} className="uppercase" value={draft.currency} onChange={(e) => updateField("currency", e.target.value)} placeholder="USD" />
                </Field>
                <Field label="付款周期" className="col-span-2 sm:col-span-1">
                  <div className="flex gap-2">
                    {cycleUnit !== "once" && (
                      <Input type="number" min="1" step="1" aria-label="周期长度" className="w-16 shrink-0" value={cycleQty} onChange={(e) => setCycleQty(e.target.value)} />
                    )}
                    <Select value={cycleUnit} onValueChange={setCycleUnit}>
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
                  action={canExtend && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      className="-my-1"
                      title="提前续费后点这里，到期时间往后加一个付款周期，保存后生效"
                      onClick={() => { updateField("expires_at", addMonths(draft.expires_at!, totalMonths)); setRenewTick((n) => n + 1) }}
                    >
                      续期
                    </Button>
                  )}
                >
                  <div className="relative">
                    <Input type="date" value={draft.expires_at ?? ""} onChange={(e) => updateField("expires_at", e.target.value)} />
                    {renewTick > 0 && (
                      <span key={renewTick} aria-hidden className="pointer-events-none absolute -top-4 left-1/2 -translate-x-1/2 text-sm font-semibold text-primary animate-[renewed_900ms_ease-out_forwards] motion-reduce:hidden">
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
