import { useState } from "react"
import { ChevronRight, Send } from "lucide-react"
import { toast } from "sonner"

import { Field, TEXTAREA } from "@/components/common"
import { NodePicker } from "@/components/pickers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { api, batchNodes, type Node, useStaticNodes } from "@/lib/api"
import { NOTIFY_BASE_RULES, NOTIFY_RESOURCE_RULES, normalizeNotifyPatch, useSettings } from "@/lib/settings"

const KEYS = ["title", "message", "node", "event", "site", "time"] as const

const SAMPLE_NOTE: Record<Exclude<(typeof KEYS)[number], "site">, string> = {
  title: "🔴 香港 · 甲商家 离线",
  message: "最后上报 09-15 20:13 +08:00",
  node: "香港 · 甲商家",
  event: "offline",
  time: "09-15 20:16 +08:00",
}

const PLACEHOLDERS = KEYS.map((key) => `{{${key}}}`).join(" ")

function TemplatePreview({ template, site, json = false }: { template: string; site: string; json?: boolean }) {
  if (!template.trim()) return <p className="text-xs text-muted-foreground">留空保存即恢复默认模板</p>
  const values: Record<string, string> = { ...SAMPLE_NOTE, site }
  let out = template.replace(/\{\{(?:(\w+)\}\})?/g, (whole, key?: string) =>
    !key || !Object.hasOwn(values, key) ? whole : json ? JSON.stringify(values[key]).slice(1, -1) : values[key],
  )
  if (json) {
    try {
      out = JSON.stringify(JSON.parse(out), null, 2)
    } catch {
      return (
        <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
          代入后不是合法 JSON，保存会被拒绝。占位符要写在引号里，例如 "text": "{"{{title}}"}"
        </p>
      )
    }
  }
  return (
    <div className="space-y-1">
      <div className="text-xs text-muted-foreground">预览（以一条离线通知为例）</div>
      <pre className="overflow-x-auto rounded-md bg-muted/50 px-3 py-2 font-mono text-xs whitespace-pre-wrap break-all">{out}</pre>
    </div>
  )
}

function ChannelCard({ title, configured, children }: { title: string; configured: boolean; children: React.ReactNode }) {
  return (
    <Card className="p-5">
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-2 text-sm font-medium">
            <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
            {title}
          </span>
          <Badge variant={configured ? "secondary" : "outline"}>{configured ? "已配置" : "未配置"}</Badge>
        </summary>
        <div className="mt-4 space-y-4">{children}</div>
      </details>
    </Card>
  )
}

/**
 * Isolated sub-component subscribing to `useStaticNodes()` so routine 2s metric pushes
 * never re-render the surrounding notification settings forms.
 */
function AlertNodesCard() {
  const { nodes, refresh } = useStaticNodes()
  const [draft, setDraft] = useState<Map<number, boolean>>(new Map())
  const [saving, setSaving] = useState(false)
  const on = (n: Node) => draft.get(n.id) ?? !!n.notify
  const chosen = new Set(nodes.filter(on).map((n) => n.id))
  const turnOn = nodes.filter((n) => on(n) && !n.notify).map((n) => n.id)
  const turnOff = nodes.filter((n) => !on(n) && n.notify).map((n) => n.id)
  const dirty = turnOn.length + turnOff.length > 0

  if (draft.size && !dirty && !saving) setDraft(new Map())

  const pick = (list: Node[], value: boolean) =>
    setDraft((old) => {
      const next = new Map(old)
      for (const n of list) next.set(n.id, value)
      return next
    })

  async function save() {
    setSaving(true)
    try {
      for (const [ids, notify] of [[turnOn, true], [turnOff, false]] as const) {
        if (ids.length) await batchNodes({ ids, action: "set_notify", notify })
      }
      toast.success("节点告警开关已保存")
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      refresh()
      setSaving(false)
    }
  }

  const pending = [turnOn.length && `打开 ${turnOn.length} 台`, turnOff.length && `关闭 ${turnOff.length} 台`].filter(Boolean)
  return (
    <Card className="gap-4 p-5">
      <div>
        <h3 className="text-sm font-medium">启用告警的节点</h3>
        <p className="tnum mt-1 text-xs text-muted-foreground">
          离线通知及系统资源（CPU / 内存 / 磁盘）高负载告警按节点启用，默认关闭。已开启{" "}
          {nodes.filter((n) => n.notify).length} / {nodes.length} 台
          {pending.length > 0 && <span className="text-foreground">，待保存：{pending.join("、")}</span>}
        </p>
      </div>
      <NodePicker nodes={nodes} chosen={chosen} onPick={pick} disabled={saving} />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={!dirty || saving} onClick={() => setDraft(new Map())}>
          撤销
        </Button>
        <Button size="sm" disabled={!dirty || saving} onClick={save}>
          保存节点开关
        </Button>
      </div>
    </Card>
  )
}

export function Notify() {
  const { s, set, save } = useSettings()
  const [testing, setTesting] = useState(false)
  if (!s) return null
  const text = (k: string, fallback = "") => String(s[k] ?? fallback)
  const typed = (...keys: string[]) =>
    Object.fromEntries(keys.filter((k) => typeof s[k] === "string" && s[k] !== "").map((k) => [k, text(k)]))
  const secretHint = (k: string) => (s[`${k}_set`] ? "已设置，留空不变" : "未设置")

  async function test() {
    setTesting(true)
    try {
      const { sent } = await api<{ sent: string[] }>("/notify/test", { method: "POST" })
      toast.success(`测试通知已发送：${sent.join("、")}`)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setTesting(false)
    }
  }

  function saveBaseRules() {
    const res = normalizeNotifyPatch(NOTIFY_BASE_RULES, (k) => text(k))
    if (!res.ok) return toast.error(res.error)
    save({
      ...res.patch,
      notify_login: s?.notify_login === "off" ? "off" : "on",
    }, "基础提醒规则已保存")
  }

  function saveResourceRules() {
    const res = normalizeNotifyPatch(NOTIFY_RESOURCE_RULES, (k) => {
      const rule = NOTIFY_RESOURCE_RULES.find((r) => r.key === k)!
      return s?.[k] === undefined ? rule.fallback : text(k)
    })
    if (!res.ok) return toast.error(res.error)
    save(res.patch, "系统负载与网络质量阈值已保存")
  }

  return (
    <div className="space-y-4">
      <Card className="gap-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-medium">通知渠道</h3>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Telegram 和 Webhook 配了哪个就发哪个，也可以同时启用。离线与资源负载通知按节点开启；流量、账单到期与 HTTPS 证书预警对配置了相应监控的目标自动生效。
            </p>
          </div>
          <Button size="sm" variant="secondary" disabled={testing} onClick={test}>
            <Send /> {testing ? "发送中…" : "发送测试"}
          </Button>
        </div>
      </Card>

      <ChannelCard title="Telegram" configured={!!s.notify_telegram_token_set && text("notify_telegram_chat") !== ""}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Bot Token" hint={secretHint("notify_telegram_token")}>
            <Input
              type="password"
              autoComplete="off"
              placeholder={s.notify_telegram_token_set ? "••••••••" : "123456:ABC-DEF…"}
              value={text("notify_telegram_token")}
              onChange={(e) => set("notify_telegram_token", e.target.value)}
            />
          </Field>
          <Field label="Chat ID" hint="数字 ID，群组是负数；公开频道可填 @频道名">
            <Input
              value={text("notify_telegram_chat")}
              onChange={(e) => set("notify_telegram_chat", e.target.value)}
              placeholder="-1001234567890"
            />
          </Field>
        </div>
        <Field label="消息模板" hint={`纯文本。占位符 ${PLACEHOLDERS}`}>
          <textarea
            rows={3}
            className={TEXTAREA}
            value={text("notify_telegram_text")}
            onChange={(e) => set("notify_telegram_text", e.target.value)}
          />
        </Field>
        <TemplatePreview template={text("notify_telegram_text")} site={text("site_name") || "Lee-probe"} />
        <div className="flex gap-2">
          <Button
            size="sm"
            onClick={() =>
              save({
                notify_telegram_chat: text("notify_telegram_chat"),
                notify_telegram_text: text("notify_telegram_text"),
                ...typed("notify_telegram_token"),
              })
            }
          >
            保存 Telegram
          </Button>
          {s.notify_telegram_token_set && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => save({ notify_telegram_token: "", notify_telegram_chat: "" }, "已清除 Telegram")}
            >
              清除
            </Button>
          )}
        </div>
      </ChannelCard>

      <ChannelCard title="Webhook" configured={!!s.notify_webhook_url_set}>
        <Field label="URL" hint={secretHint("notify_webhook_url")}>
          <Input
            type="password"
            autoComplete="off"
            placeholder={s.notify_webhook_url_set ? "••••••••" : "https://…"}
            value={text("notify_webhook_url")}
            onChange={(e) => set("notify_webhook_url", e.target.value)}
          />
        </Field>
        <Field label="请求头" hint={`可选，一行一个。${s.notify_webhook_headers_set ? "已设置，留空不变" : ""}`}>
          <textarea
            rows={2}
            className={TEXTAREA}
            placeholder={s.notify_webhook_headers_set ? "••••••••" : "Authorization: Bearer xxx"}
            value={text("notify_webhook_headers")}
            onChange={(e) => set("notify_webhook_headers", e.target.value)}
          />
        </Field>
        <Field label="请求体" hint={`以 POST 发送，Content-Type 为 application/json。占位符 ${PLACEHOLDERS}，须写在引号内`}>
          <textarea
            rows={4}
            className={TEXTAREA}
            value={text("notify_webhook_body")}
            onChange={(e) => set("notify_webhook_body", e.target.value)}
          />
        </Field>
        <TemplatePreview template={text("notify_webhook_body")} site={text("site_name") || "Lee-probe"} json />
        <div className="flex gap-2">
          <Button
            size="sm"
            onClick={() =>
              save({ notify_webhook_body: text("notify_webhook_body"), ...typed("notify_webhook_url", "notify_webhook_headers") })
            }
          >
            保存 Webhook
          </Button>
          {s.notify_webhook_headers_set && (
            <Button size="sm" variant="ghost" onClick={() => save({ notify_webhook_headers: "" }, "已清除请求头")}>
              清除请求头
            </Button>
          )}
          {s.notify_webhook_url_set && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => save({ notify_webhook_url: "", notify_webhook_headers: "" }, "已清除 Webhook")}
            >
              清除
            </Button>
          )}
        </div>
      </ChannelCard>

      <AlertNodesCard />

      {/* Card Group 1: Offline, Traffic & Billing */}
      <Card className="gap-4 p-5">
        <div>
          <h3 className="text-sm font-medium">节点离线、流量与账单提醒</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            控制节点掉线宽限时间、月度流量配额预警以及账单续期汇总提醒，填 <code>0</code> 关闭对应提醒。
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="离线宽限期（分钟）" hint="断开超过这么久才算离线，1–30">
            <Input
              type="number"
              min={1}
              max={30}
              className="tnum"
              value={text("notify_grace")}
              onChange={(e) => set("notify_grace", e.target.value)}
            />
          </Field>
          <Field label="流量提醒（%）" hint="本期用量达到该比例和 100% 时各提醒一次，填 0 关闭">
            <Input
              type="number"
              min={0}
              max={100}
              className="tnum"
              value={text("notify_traffic")}
              onChange={(e) => set("notify_traffic", e.target.value)}
            />
          </Field>
          <Field label="到期提醒（天）" hint="每天 9 点汇总这么多天内到期的节点，自动续期时也提醒，填 0 关闭">
            <Input
              type="number"
              min={0}
              max={365}
              className="tnum"
              value={text("notify_expiry")}
              onChange={(e) => set("notify_expiry", e.target.value)}
            />
          </Field>
        </div>
        <div className="flex items-center gap-2 text-sm">
          <Switch
            aria-labelledby="notify-login-label"
            checked={s.notify_login !== "off"}
            onCheckedChange={(v) => set("notify_login", v ? "on" : "off")}
          />
          <span id="notify-login-label">登录管理后台时发送安全提醒</span>
        </div>
        <div>
          <Button size="sm" onClick={saveBaseRules}>
            保存基础提醒
          </Button>
        </div>
      </Card>

      {/* Card Group 2: Multi-dimensional System Resource, Packet Loss & SSL Cert Thresholds */}
      <Card className="gap-4 p-5">
        <div>
          <h3 className="text-sm font-medium">系统负载与网络质量阈值告警</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            填 <code>0</code> 关闭对应项。当节点资源使用率或探测丢包持续超过阈值时推送告警，恢复正常后自动通知；HTTPS 证书预警在剩余有效天数不足设定值时提醒。
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="CPU 持续高负载阈值（%）" hint="0–100，持续超限触发告警，填 0 关闭（推荐 90）">
            <Input
              type="number"
              min={0}
              max={100}
              className="tnum"
              value={text("notify_cpu", "0")}
              onChange={(e) => set("notify_cpu", e.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label="内存高占用阈值（%）" hint="0–100，已用内存达到该比例时告警，填 0 关闭（推荐 90）">
            <Input
              type="number"
              min={0}
              max={100}
              className="tnum"
              value={text("notify_mem", "0")}
              onChange={(e) => set("notify_mem", e.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label="总盘 / 单分区满载阈值（%）" hint="0–100，总磁盘或任一挂载分区超限告警，填 0 关闭（推荐 90）">
            <Input
              type="number"
              min={0}
              max={100}
              className="tnum"
              value={text("notify_disk", "0")}
              onChange={(e) => set("notify_disk", e.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label="探测丢包率阈值（%）" hint="0–100，TCP / HTTP 拨测丢包率达到该比例告警，填 0 关闭">
            <Input
              type="number"
              min={0}
              max={100}
              className="tnum"
              value={text("notify_loss", "0")}
              onChange={(e) => set("notify_loss", e.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label="HTTPS 证书到期预警（天）" hint="0–365，SSL 证书剩余天数不足时提醒，默认 14，填 0 关闭">
            <Input
              type="number"
              min={0}
              max={365}
              className="tnum"
              value={text("notify_cert", "14")}
              onChange={(e) => set("notify_cert", e.target.value)}
              placeholder="14"
            />
          </Field>
        </div>
        <div>
          <Button size="sm" onClick={saveResourceRules}>
            保存阈值告警
          </Button>
        </div>
      </Card>
    </div>
  )
}
