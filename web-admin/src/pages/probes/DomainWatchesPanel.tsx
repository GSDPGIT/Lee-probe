import { useCallback, useEffect, useState } from "react"
import { GlobeLock, Pencil, Play, Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { AdvancedFold, ConfirmDialog, Field } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { checkDomainWatch, createDomainWatch, deleteDomainWatch, listDomainWatches, updateDomainWatch } from "@/lib/api"
import type { DomainWatch } from "@/lib/api"
import { DialogFormShell, StatusPill } from "@/pages/fleet/fleetUi"
import { CertDaysBadge } from "./ProbeDialogs"

function DomainDaysTag({ days, alertDays = 14 }: { days: number; alertDays?: number }) {
  const tone = days < 0 ? "crit" : days <= alertDays ? "warn" : "neutral"
  return (
    <StatusPill tone={tone} className="tnum px-2 py-0.5 text-xs">
      {days < 0 ? `域名过期 ${Math.abs(days)} 天` : `域名剩 ${days} 天`}
    </StatusPill>
  )
}

function FlagCheckTag({ value, okText, failText }: { value: boolean | number | null | undefined; okText: string; failText: string }) {
  if (value === null || value === undefined) return null
  const pass = value === true || value === 1
  return <StatusPill tone={pass ? "ok" : "crit"} className="px-2 py-0.5 text-xs">{pass ? okText : failText}</StatusPill>
}

function DomainWatchFormDialog({ initial, onClose, onSaved }: { initial: Partial<DomainWatch>; onClose: () => void; onSaved: () => void }) {
  const editing = typeof initial.id === "number"
  const [name, setName] = useState(initial.name ?? "")
  const [domain, setDomain] = useState(initial.domain ?? "")
  const [portStr, setPortStr] = useState(String(initial.port ?? 443))
  const [dnsTarget, setDnsTarget] = useState(initial.expect_dns ?? "")
  const [everyStr, setEveryStr] = useState(String(initial.interval_secs ?? 3600))
  const [warnDaysStr, setWarnDaysStr] = useState(String(initial.alert_days ?? 14))
  const [busy, setBusy] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const cleanName = name.trim()
    const cleanHost = domain.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "")
    if (!cleanName || !cleanHost) return void toast.error("请填写监控名称和域名")
    const portNum = Number(portStr)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return void toast.error("TLS 端口请填 1–65535 之间的整数")
    const iv = Number(everyStr)
    if (!Number.isInteger(iv) || iv < 60 || iv > 86400) return void toast.error("巡检间隔请填 60–86400 秒之间的整数")
    const days = Number(warnDaysStr)
    if (!Number.isInteger(days) || days < 1 || days > 365) return void toast.error("提前预警天数请填 1–365 之间的整数")

    const body = { name: cleanName, domain: cleanHost, port: portNum, expect_dns: dnsTarget.trim(), interval_secs: iv, alert_days: days }
    setBusy(true)
    try {
      if (editing) {
        await updateDomainWatch(initial.id!, body)
        toast.success(`域名监控「${cleanName}」已更新`)
      } else {
        await createDomainWatch(body)
        toast.success(`域名监控「${cleanName}」已添加`)
      }
      onClose()
      onSaved()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogFormShell
      title={editing ? "编辑域名与证书链监控" : "添加域名与证书链监控"}
      description="自动查询 RDAP 注册到期日、TLS 证书有效期与中间证书链完整性，并校验权威 DNS 解析防止劫持。"
      maxWidth="sm:max-w-lg"
      noValidate
      preventAutoFocus
      onClose={onClose}
      onSubmit={handleSubmit}
      submitLabel={busy ? "保存中…" : "保存"}
      submitDisabled={busy}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="监控名称">
          <Input autoFocus={!editing} maxLength={64} value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：主站核心域名" />
        </Field>
        <Field label="域名 (Domain)" hint="不含协议头，如 example.com">
          <Input maxLength={190} spellCheck={false} value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="example.com" />
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="TLS 端口"><Input type="number" min={1} max={65535} className="tnum" value={portStr} onChange={(e) => setPortStr(e.target.value)} /></Field>
        <Field label="巡检间隔（秒）"><Input type="number" min={60} max={86400} className="tnum" value={everyStr} onChange={(e) => setEveryStr(e.target.value)} /></Field>
        <Field label="预警阈值（天）"><Input type="number" min={1} max={365} className="tnum" value={warnDaysStr} onChange={(e) => setWarnDaysStr(e.target.value)} /></Field>
      </div>
      <Field label="期望 DNS 解析 IP（可选，防劫持断言）" hint="逗号分隔期望的 A / AAAA 解析结果；非空时若实际解析偏离将立即触发 DNS 劫持告警">
        <Input spellCheck={false} className="font-mono text-xs" value={dnsTarget} onChange={(e) => setDnsTarget(e.target.value)} placeholder="例如：203.0.113.10, 2001:db8::1（留空则不校验固定 IP）" />
      </Field>
    </DialogFormShell>
  )
}

export function DomainWatchesFold({ isAdmin }: { isAdmin: boolean }) {
  const [rows, setRows] = useState<DomainWatch[]>([])
  const [draft, setDraft] = useState<Partial<DomainWatch> | null>(null)
  const [toDelete, setToDelete] = useState<DomainWatch | null>(null)
  const [probingId, setProbingId] = useState<number | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)

  const refresh = useCallback(() => {
    listDomainWatches().then(setRows).catch(() => {})
  }, [])

  useEffect(() => { refresh() }, [refresh])

  async function triggerProbe(item: DomainWatch) {
    setProbingId(item.id)
    try {
      await checkDomainWatch(item.id)
      toast.success(`已完成「${item.domain}」即时巡检`)
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setProbingId(null)
    }
  }

  async function confirmDelete() {
    if (!toDelete) return
    setDeleteBusy(true)
    try {
      await deleteDomainWatch(toDelete.id)
      toast.success(`已删除域名监控「${toDelete.name}」`)
      setToDelete(null)
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setDeleteBusy(false)
    }
  }

  const alertsCount = rows.filter(
    (w) =>
      w.chain_ok === false || w.chain_ok === 0 || w.dns_ok === false || w.dns_ok === 0 ||
      (typeof w.domain_days === "number" && w.domain_days <= w.alert_days) ||
      (typeof w.cert_days === "number" && w.cert_days <= w.alert_days),
  ).length

  return (
    <AdvancedFold
      title="域名到期 (RDAP) · DNS 防劫持 · 证书链监控"
      summary="由 Hub 定期巡检域名注册到期天数、SSL 证书及中间证书链完整性与权威 DNS 解析一致性"
      onOpen={refresh}
      badge={
        <div className="flex items-center gap-1.5">
          {alertsCount > 0 && <StatusPill tone="crit" className="tnum text-xs">{alertsCount} 项预警</StatusPill>}
          <Badge variant={rows.length > 0 ? "secondary" : "outline"} className="tnum font-normal">{rows.length} 个域名</Badge>
        </div>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <GlobeLock className="size-3.5 shrink-0" />
          <span>防止因忘记续费域名、缺少中间证书导致移动端报错或上游 DNS 污染劫持。</span>
        </span>
        {isAdmin && (
          <Button size="sm" onClick={() => setDraft({ name: "", domain: "", port: 443, expect_dns: "", interval_secs: 3600, alert_days: 14 })}>
            <Plus className="size-4" /> 添加域名监控
          </Button>
        )}
      </div>

      {rows.length > 0 ? (
        <div className="divide-y rounded-xl border bg-muted/15 px-3.5">
          {rows.map((item) => {
            const hasDom = typeof item.domain_days === "number"
            const hasCert = typeof item.cert_days === "number"
            return (
              <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{item.name}</span>
                    <code className="tnum rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{item.domain}:{item.port}</code>
                    {item.expect_dns && <span className="tnum text-muted-foreground">期望 IP: {item.expect_dns}</span>}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {hasDom && <DomainDaysTag days={item.domain_days!} alertDays={item.alert_days} />}
                    {hasCert && <CertDaysBadge days={item.cert_days!} />}
                    <FlagCheckTag value={item.chain_ok} okText="证书链完整" failText="证书链缺失/异常" />
                    <FlagCheckTag value={item.dns_ok} okText="DNS 正常" failText="DNS 偏离/劫持" />
                    {!hasDom && !hasCert && item.chain_ok == null && item.dns_ok == null && (
                      <span className="text-muted-foreground">等待首次检测</span>
                    )}
                  </div>
                  {(item.resolved_ips || item.last_error) && (
                    <div className="tnum flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      {item.resolved_ips && <span>解析结果: {item.resolved_ips}</span>}
                      {item.last_error && <span className="text-over">异常: {item.last_error}</span>}
                    </div>
                  )}
                </div>
                {isAdmin && (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button size="xs" variant="outline" disabled={probingId === item.id} onClick={() => triggerProbe(item)}>
                      <Play className="size-3" /> {probingId === item.id ? "检测中…" : "立即检测"}
                    </Button>
                    <Button size="icon" variant="ghost" title="编辑" aria-label="编辑域名监控" onClick={() => setDraft(item)}><Pencil className="size-3.5" /></Button>
                    <Button size="icon" variant="ghost" title="删除" aria-label="删除域名监控" onClick={() => setToDelete(item)}><Trash2 className="size-3.5 text-destructive" /></Button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed py-6 text-center text-xs text-muted-foreground">
          暂未配置域名监控。点击「添加域名监控」即可开启 RDAP 注册期、SSL 证书链与权威 DNS 巡检。
        </div>
      )}

      {isAdmin && draft && <DomainWatchFormDialog initial={draft} onClose={() => setDraft(null)} onSaved={refresh} />}
      {isAdmin && toDelete && (
        <ConfirmDialog
          title={`删除域名监控「${toDelete.name}」？`}
          description={`将停止对 ${toDelete.domain} 的 RDAP、DNS 与证书链巡检。`}
          confirmLabel="确认删除"
          busy={deleteBusy}
          onClose={() => setToDelete(null)}
          onConfirm={confirmDelete}
        />
      )}
    </AdvancedFold>
  )
}
