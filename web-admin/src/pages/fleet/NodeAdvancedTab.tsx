import { useCallback, useState } from "react"
import { Pencil, Plus, RefreshCw, ShieldAlert, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { AdvancedFold, Field, Segments } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { checkNodeRbl, createDdnsRule, deleteDdnsRule, listDdnsRules, syncDdnsRule, updateDdnsRule } from "@/lib/api"
import type { DdnsIpMode, DdnsProvider, DdnsRule, Node } from "@/lib/api"
import { StatusPill } from "./fleetUi"

const EXTRA_CAPABILITIES = [
  { bit: 1, title: "三网回程路由", hint: "自动识别电信 (CT) / 联通 (CU) / 移动 (CM) 回程线路（如 CN2 GIA / 9929 / CMIN2），每 12 小时低频巡检" },
  { bit: 2, title: "流媒体/AI 解锁", hint: "检测 Netflix、YouTube、ChatGPT、Claude、Disney+、TikTok 解锁状态与落地区域，每 12 小时低频巡检" },
  { bit: 4, title: "SSH 登录爆破审计", hint: "低频统计 /var/log/btmp 与 auth.log 失败登录次数，检测到新外部 Root 登录时立即触发安全告警" },
  { bit: 8, title: "Homelab 宿主机深采: Proxmox / ZFS / UPS", hint: "零子进程读取 PVE LXC/QEMU 实例数、ZFS 存储池健康容量与 NUT / APCUPSD 电池负载续航" },
] as const

const DDNS_CATALOG: Record<DdnsProvider, { label: string; zoneLbl: string; zonePh: string; tokenLbl: string; tokenPh: string }> = {
  cloudflare: { label: "Cloudflare", zoneLbl: "Zone ID", zonePh: "32 位区域 ID", tokenLbl: "API Token", tokenPh: "具备 DNS:Edit 权限的令牌" },
  dnspod: { label: "DNSPod", zoneLbl: "主域名 (可选)", zonePh: "example.com", tokenLbl: "API Token (ID,Token)", tokenPh: "12345,abcdef012345..." },
  aliyun: { label: "Aliyun 阿里云", zoneLbl: "AccessKey ID", zonePh: "LTAI5t...", tokenLbl: "AccessKey Secret", tokenPh: "阿里云密钥 Secret" },
  webhook: { label: "Webhook", zoneLbl: "自定义请求头 (可选)", zonePh: "Authorization: Bearer xxx", tokenLbl: "Webhook URL", tokenPh: "https://ddns.example.com/update?ip={{ip}}" },
}

const IP_STACK_OPTIONS: { key: DdnsIpMode; label: string }[] = [
  { key: "ipv4", label: "IPv4" },
  { key: "ipv6", label: "IPv6" },
  { key: "both", label: "双栈" },
]

interface DdnsDraft {
  id?: number
  provider: DdnsProvider
  zone_id: string
  record_name: string
  token: string
  ip_mode: DdnsIpMode
  enabled: boolean
}

const EMPTY_DDNS_DRAFT: DdnsDraft = {
  provider: "cloudflare",
  zone_id: "",
  record_name: "",
  token: "",
  ip_mode: "ipv4",
  enabled: true,
}

export function NodeAdvancedSecurityAndDdns({
  node,
  probeExtra,
  setProbeExtra,
  onRblChanged,
}: {
  node: Node
  probeExtra: number
  setProbeExtra: React.Dispatch<React.SetStateAction<number>>
  onRblChanged: () => void
}) {
  const [rblHits, setRblHits] = useState<string[]>(() => node.rbl_hits ?? [])
  const [rblChecked, setRblChecked] = useState(() => (node.rbl_checked_at ?? 0) > 0)
  const [rblBusy, setRblBusy] = useState(false)

  const [ddnsList, setDdnsList] = useState<DdnsRule[]>([])
  const [ddnsLoaded, setDdnsLoaded] = useState(false)
  const [draft, setDraft] = useState<DdnsDraft | null>(null)
  const [savingDdns, setSavingDdns] = useState(false)
  const [syncingId, setSyncingId] = useState<number | null>(null)
  const [removingId, setRemovingId] = useState<number | null>(null)

  const fetchDdns = useCallback(() => {
    listDdnsRules(node.id)
      .then((rows) => { setDdnsList(rows); setDdnsLoaded(true) })
      .catch(() => setDdnsLoaded(true))
  }, [node.id])

  const patchDraft = <K extends keyof DdnsDraft>(key: K, val: DdnsDraft[K]) =>
    setDraft((prev) => (prev ? { ...prev, [key]: val } : prev))

  async function triggerRbl() {
    setRblBusy(true)
    try {
      const resp = await checkNodeRbl(node.id)
      const hits = resp.rbl_hits ?? resp.hits ?? []
      setRblHits(hits)
      setRblChecked(true)
      if (hits.length) toast.warning(`检测到 ${hits.length} 项 RBL 黑名单命中：${hits.join(", ")}`)
      else toast.success("节点公网 IP 未命中主流 RBL 黑名单")
      onRblChanged()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setRblBusy(false)
    }
  }

  async function submitDdns() {
    if (!draft) return
    const recordName = draft.record_name.trim()
    if (!recordName) return void toast.error("请填写需要绑定的完整域名记录，如 hk1.example.com")
    if (!draft.id && !draft.token.trim()) return void toast.error(`请填写 ${DDNS_CATALOG[draft.provider].tokenLbl}`)
    setSavingDdns(true)
    try {
      const body = {
        node_id: node.id,
        provider: draft.provider,
        zone_id: draft.zone_id.trim(),
        record_name: recordName,
        ip_mode: draft.ip_mode,
        enabled: draft.enabled,
        ...(draft.token.trim() ? { token: draft.token.trim() } : {}),
      }
      if (draft.id) {
        await updateDdnsRule(draft.id, body)
        toast.success(`DDNS 规则「${recordName}」已更新`)
      } else {
        await createDdnsRule(body)
        toast.success(`DDNS 规则「${recordName}」已创建`)
      }
      setDraft(null)
      fetchDdns()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSavingDdns(false)
    }
  }

  async function triggerSync(item: DdnsRule) {
    setSyncingId(item.id)
    try {
      const resp = await syncDdnsRule(item.id)
      const ip = resp.ip || resp.last_ip
      toast.success(ip ? `已同步 ${item.record_name} → ${ip}` : `已触发「${item.record_name}」即时同步`)
      fetchDdns()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSyncingId(null)
    }
  }

  async function removeDdns(item: DdnsRule) {
    setRemovingId(item.id)
    try {
      await deleteDdnsRule(item.id)
      toast.success(`已删除 DDNS 规则「${item.record_name}」`)
      fetchDdns()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setRemovingId(null)
    }
  }

  const activeMaskCount = EXTRA_CAPABILITIES.filter((cap) => (probeExtra & cap.bit) !== 0).length
  const providerMeta = draft ? DDNS_CATALOG[draft.provider] : null

  return (
    <AdvancedFold
      variant="inline"
      title="安全审计、宿主机深采与原生 DDNS"
      summary="按需启用回程路由、解锁检测、SSH 爆破审计、Proxmox/ZFS/UPS 遥测、RBL 黑名单检测与动态域名绑定"
      onOpen={() => { if (!ddnsLoaded) fetchDdns() }}
      badge={
        <div className="flex items-center gap-1.5">
          {rblHits.length > 0 && <StatusPill tone="crit" className="tnum text-xs">RBL {rblHits.length}</StatusPill>}
          <Badge variant={activeMaskCount > 0 || ddnsList.length > 0 ? "secondary" : "outline"} className="tnum font-normal">
            {activeMaskCount > 0 ? `已开 ${activeMaskCount} 项` : "默认关闭"}
          </Badge>
        </div>
      }
    >
      <div className="space-y-2.5">
        <div className="text-xs font-medium text-muted-foreground">扩展网络、安全审计与宿主机遥测 (probe_extra)</div>
        <div className="grid gap-2">
          {EXTRA_CAPABILITIES.map(({ bit, title, hint }) => (
            <label key={bit} className="flex cursor-pointer items-start gap-2.5 rounded-lg border bg-background/80 px-3 py-2.5 text-sm transition-colors hover:bg-background">
              <input
                type="checkbox"
                checked={(probeExtra & bit) !== 0}
                onChange={(e) => setProbeExtra((mask) => (e.target.checked ? mask | bit : mask & ~bit))}
                className="mt-0.5 size-4 shrink-0 rounded accent-primary"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium">{title}</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-muted-foreground">{hint}</span>
              </span>
            </label>
          ))}
        </div>
      </div>

      <div className="space-y-2 border-t pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <div className="text-xs font-medium">IP 信誉与邮件/反欺诈黑名单 (DNSBL / RBL)</div>
            <div className="text-[11px] text-muted-foreground">即时查询 Spamhaus / Barracuda / SpamCop 等主流 DNSBL，排查节点 IP 是否被污染拉黑</div>
          </div>
          <Button type="button" size="xs" variant="outline" disabled={rblBusy} onClick={triggerRbl}>
            <RefreshCw className={`size-3 ${rblBusy ? "animate-spin" : ""}`} />
            {rblBusy ? "检测中…" : "检测 IP 黑名单 (RBL)"}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {rblHits.length > 0 ? (
            rblHits.map((hit) => (
              <StatusPill key={hit} tone="crit" mono className="px-2 py-0.5 text-[11px]">
                <ShieldAlert className="mr-1 size-3" /> {hit}
              </StatusPill>
            ))
          ) : rblChecked ? (
            <StatusPill tone="ok" className="px-2 py-0.5 text-[11px]">未命中黑名单 (Clean)</StatusPill>
          ) : (
            <span className="text-[11px] text-muted-foreground">尚未检测，点击右侧按钮立即校验</span>
          )}
        </div>
      </div>

      <div className="space-y-2.5 border-t pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <div className="text-xs font-medium">DDNS 动态域名规则</div>
            <div className="text-[11px] text-muted-foreground">节点出口 IPv4 / IPv6 变化时由 Hub 自动同步至 DNS 服务商，无需在机器上额外部署 ddns 脚本</div>
          </div>
          {!draft && (
            <Button type="button" size="xs" variant="outline" onClick={() => setDraft({ ...EMPTY_DDNS_DRAFT })}>
              <Plus className="size-3" /> 添加 DDNS 规则
            </Button>
          )}
        </div>

        {draft && providerMeta && (
          <div className="space-y-3 rounded-lg border bg-background p-3 text-xs">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="服务商">
                <Select value={draft.provider} onValueChange={(v) => patchDraft("provider", v as DdnsProvider)}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent position="popper">
                    {(Object.keys(DDNS_CATALOG) as DdnsProvider[]).map((k) => (
                      <SelectItem key={k} value={k}>{DDNS_CATALOG[k].label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="地址协议">
                <Segments label="DDNS 地址栈" value={draft.ip_mode} onPick={(m) => patchDraft("ip_mode", m)} options={IP_STACK_OPTIONS} />
              </Field>
              <Field label="完整解析域名 (record_name)">
                <Input spellCheck={false} className="font-mono text-xs" value={draft.record_name} onChange={(e) => patchDraft("record_name", e.target.value)} placeholder="hk1.example.com" />
              </Field>
              <Field label={providerMeta.zoneLbl}>
                <Input spellCheck={false} className="font-mono text-xs" value={draft.zone_id} onChange={(e) => patchDraft("zone_id", e.target.value)} placeholder={providerMeta.zonePh} />
              </Field>
            </div>
            <Field label={providerMeta.tokenLbl} hint={draft.id ? "留空保持原加密凭证不变" : "加密存储于 Hub 数据库"}>
              <Input type="password" autoComplete="off" value={draft.token} onChange={(e) => patchDraft("token", e.target.value)} placeholder={draft.id ? "••••••••" : providerMeta.tokenPh} />
            </Field>
            <div className="flex items-center justify-between pt-1">
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs">
                <input type="checkbox" checked={draft.enabled} onChange={(e) => patchDraft("enabled", e.target.checked)} className="rounded accent-primary" />
                <span>启用自动同步</span>
              </label>
              <div className="flex items-center gap-1.5">
                <Button type="button" size="xs" variant="ghost" onClick={() => setDraft(null)}>取消</Button>
                <Button type="button" size="xs" disabled={savingDdns} onClick={submitDdns}>{savingDdns ? "保存中…" : "保存规则"}</Button>
              </div>
            </div>
          </div>
        )}

        {ddnsList.length > 0 ? (
          <div className="divide-y rounded-lg border bg-background/80 px-3">
            {ddnsList.map((rule) => {
              const active = rule.enabled === true || rule.enabled === 1
              return (
                <div key={rule.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">{DDNS_CATALOG[rule.provider]?.label ?? rule.provider}</Badge>
                      <code className="font-mono font-medium">{rule.record_name}</code>
                      <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal uppercase">{rule.ip_mode}</Badge>
                      {!active && <StatusPill>已暂停</StatusPill>}
                    </div>
                    <div className="tnum text-[11px] text-muted-foreground">
                      {rule.last_ip ? `最近同步 ${rule.last_ip}` : "尚未同步"}
                      {rule.last_sync_at > 0 ? ` · ${new Date(rule.last_sync_at * 1000).toLocaleString("zh-CN")}` : ""}
                      {rule.last_error && <span className="ml-1.5 text-over">错误: {rule.last_error}</span>}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button type="button" size="xs" variant="outline" disabled={syncingId === rule.id} onClick={() => triggerSync(rule)}>
                      {syncingId === rule.id ? "同步中…" : "立即同步"}
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      title="编辑 DDNS"
                      onClick={() => setDraft({ id: rule.id, provider: rule.provider, zone_id: rule.zone_id, record_name: rule.record_name, token: "", ip_mode: rule.ip_mode, enabled: active })}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button type="button" size="icon" variant="ghost" disabled={removingId === rule.id} title="删除 DDNS" onClick={() => removeDdns(rule)}>
                      <Trash2 className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          !draft && (
            <div className="rounded-lg border border-dashed py-4 text-center text-[11px] text-muted-foreground">
              当前节点暂未绑定 DDNS 动态域名规则。
            </div>
          )
        )}
      </div>
    </AdvancedFold>
  )
}
