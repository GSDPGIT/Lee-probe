import { useCallback, useEffect, useMemo, useState } from "react"
import { BellRing, CalendarClock, ChevronRight, FileText, Pencil, Plus, RefreshCw, RotateCcw, Route, Send, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { AdvancedFold, ConfirmDialog, Field, OptionRow, Segments, TEXTAREA } from "@/components/common"
import { NodePicker } from "@/components/pickers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  type AlertLogItem,
  api,
  batchNodes,
  getVapidPublicKey,
  groupsOf,
  type Node,
  type NotifyChannel,
  type NotifyChannelKind,
  type NotifyChannelPayload,
  subscribeWebPush,
  testWebPush,
  useStaticNodes,
} from "@/lib/api"
import { NOTIFY_BASE_RULES, NOTIFY_RESOURCE_RULES, normalizeNotifyPatch, useSettings } from "@/lib/settings"
import { fromBase64Url } from "@/lib/webauthn"

type PlatformMeta = {
  label: string
  badgeClass: string
  targetLabel: string
  targetPlaceholder: string
  targetHint: string
  secretMode: "none" | "line" | "multiline"
  secretRequired?: boolean
  secretLabel?: string
  secretPlaceholder?: string
  secretHint?: string
}

const CHANNEL_PLATFORMS: Record<NotifyChannelKind, PlatformMeta> = {
  telegram: {
    label: "Telegram",
    badgeClass: "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
    targetLabel: "Chat ID",
    targetPlaceholder: "-1001234567890 或 @channel_name",
    targetHint: "个人/群组数字 ID（群组含负号）或公开频道 @用户名",
    secretMode: "line",
    secretRequired: true,
    secretLabel: "Bot Token",
    secretPlaceholder: "123456789:ABCdefGHIjklMNO...",
    secretHint: "由 @BotFather 颁发的机器人凭证",
  },
  bark: {
    label: "Bark (iOS 推送)",
    badgeClass: "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300",
    targetLabel: "Bark 推送地址",
    targetPlaceholder: "https://api.day.app/YOUR_DEVICE_KEY",
    targetHint: "填入包含设备 Key 的完整 Bark 服务 URL（支持自建 Bark Server）",
    secretMode: "line",
    secretLabel: "请求签名 / 令牌（可选）",
    secretPlaceholder: "留空直接推送",
    secretHint: "若自建网关要求 Bearer 认证可在此填写",
  },
  feishu: {
    label: "飞书机器人",
    badgeClass: "border-indigo-500/30 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
    targetLabel: "飞书自定义机器人 Webhook",
    targetPlaceholder: "https://open.feishu.cn/open-apis/bot/v2/hook/...",
    targetHint: "飞书群设置 → 群机器人 → 自定义机器人 Webhook 地址",
    secretMode: "line",
    secretLabel: "签名校验密钥（可选）",
    secretPlaceholder: "开启签名校验时填入密钥",
    secretHint: "若机器人在飞书后台勾选了「签名校验」，请填写对应密钥",
  },
  dingtalk: {
    label: "钉钉机器人",
    badgeClass: "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300",
    targetLabel: "钉钉自定义机器人 Webhook",
    targetPlaceholder: "https://oapi.dingtalk.com/robot/send?access_token=...",
    targetHint: "钉钉群设置 → 智能群助手 → 自定义机器人 Webhook 地址",
    secretMode: "line",
    secretLabel: "加签密钥（可选）",
    secretPlaceholder: "SEC...",
    secretHint: "若安全设置勾选了「加签」，填入 SEC 开头的密钥自动计算 timestamp & sign",
  },
  wecom: {
    label: "企业微信机器人",
    badgeClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    targetLabel: "企微群机器人 Webhook",
    targetPlaceholder: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...",
    targetHint: "企业微信群聊 → 添加群机器人后获取的完整 Webhook 地址",
    secretMode: "none",
  },
  discord: {
    label: "Discord (Embed 卡片)",
    badgeClass: "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300",
    targetLabel: "Discord Webhook URL",
    targetPlaceholder: "https://discord.com/api/webhooks/...",
    targetHint: "频道设置 → 整合 → Webhook，自动渲染彩色状态 Embed 卡片",
    secretMode: "none",
  },
  webhook: {
    label: "自定义 Webhook",
    badgeClass: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    targetLabel: "HTTP POST 接收地址",
    targetPlaceholder: "https://example.com/api/probe-webhook",
    targetHint: "以 JSON 发送结构化事件载荷（title, message, node, event, site, time）",
    secretMode: "multiline",
    secretLabel: "自定义请求头（可选）",
    secretPlaceholder: "Authorization: Bearer xxx\nX-Custom-Source: lee-probe",
    secretHint: "一行一个 Header: Value",
  },
}

const EVENT_CATEGORIES: { key: string; label: string }[] = [
  { key: "offline", label: "离线恢复" },
  { key: "traffic", label: "流量预警" },
  { key: "expiry", label: "账单到期" },
  { key: "load", label: "资源与丢包超限" },
  { key: "cert", label: "SSL 证书" },
  { key: "hardware", label: "容器与硬盘健康" },
  { key: "service", label: "服务守护" },
  { key: "oom", label: "内核 OOM" },
  { key: "ssh", label: "SSH 安全审计" },
  { key: "rbl", label: "IP 黑名单 (RBL)" },
  { key: "domain", label: "域名与 DNS" },
  { key: "push", label: "心跳看门狗" },
  { key: "homelab", label: "宿主机深采" },
  { key: "digest", label: "定期简报" },
  { key: "login", label: "面板登录" },
]

function parseCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

function ChannelFormDialog({
  initial,
  knownGroups,
  onClose,
  onSaved,
}: {
  initial: Partial<NotifyChannel>
  knownGroups: string[]
  onClose: () => void
  onSaved: () => void
}) {
  const isEdit = typeof initial.id === "number"
  const [name, setName] = useState(initial.name ?? "")
  const [kind, setKind] = useState<NotifyChannelKind>(initial.kind ?? "feishu")
  const [target, setTarget] = useState(initial.target ?? "")
  const [secret, setSecret] = useState("")
  const [clearSecret, setClearSecret] = useState(false)
  const [enabled, setEnabled] = useState(initial.enabled ?? true)
  const [selectedGroups, setSelectedGroups] = useState<string[]>(() => parseCsv(initial.groups ?? ""))
  const [customGroup, setCustomGroup] = useState("")
  const [selectedEvents, setSelectedEvents] = useState<string[]>(() => parseCsv(initial.events ?? ""))
  const [saving, setSaving] = useState(false)

  const meta = CHANNEL_PLATFORMS[kind]
  const allGroups = [...new Set([...knownGroups, ...selectedGroups])]

  function toggleGroup(g: string) {
    setSelectedGroups((prev) => (prev.includes(g) ? prev.filter((x) => x !== g) : [...prev, g]))
  }

  function addCustomGroup() {
    const g = customGroup.trim()
    if (!g) return
    if (!selectedGroups.includes(g)) setSelectedGroups((prev) => [...prev, g])
    setCustomGroup("")
  }

  function toggleEvent(ev: string) {
    setSelectedEvents((prev) => {
      const next = prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]
      return next.length === EVENT_CATEGORIES.length ? [] : next
    })
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) return toast.error("请填写通知通道名称")
    if (!target.trim()) return toast.error(`请填写 ${meta.targetLabel}`)
    if (meta.secretRequired && !isEdit && !secret.trim()) {
      return toast.error(`请填写 ${meta.secretLabel || "密钥"}`)
    }
    if (meta.secretRequired && isEdit && !initial.secret_set && !secret.trim()) {
      return toast.error(`请填写 ${meta.secretLabel || "密钥"}`)
    }

    const payload: NotifyChannelPayload = {
      name: name.trim(),
      kind,
      target: target.trim(),
      groups: selectedGroups.join(","),
      events: selectedEvents.length === EVENT_CATEGORIES.length ? "" : selectedEvents.join(","),
      enabled,
      ...(secret.trim() ? { secret: secret.trim() } : {}),
      ...(isEdit && clearSecret && !secret.trim() ? { clear_secret: true } : {}),
    }

    setSaving(true)
    try {
      if (isEdit) {
        await api(`/notify-channels/${initial.id}`, { method: "PUT", body: JSON.stringify(payload) })
        toast.success(`通道「${payload.name}」已更新`)
      } else {
        await api("/notify-channels", { method: "POST", body: JSON.stringify(payload) })
        toast.success(`通道「${payload.name}」已创建`)
      }
      onClose()
      onSaved()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle>{isEdit ? "编辑通知通道" : "添加命名通知通道"}</DialogTitle>
          <DialogDescription>
            支持按节点分组与告警类别精准分流，例如将「亚太主力」的硬件/离线告警推至运维飞书群，账单提醒推至个人 Bark。
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={submit} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="通道名称" hint="便于识别用途，例如：运维主力飞书群">
              <Input
                autoFocus={!isEdit}
                maxLength={48}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="运维主力飞书群"
              />
            </Field>

            <Field label="推送平台">
              <Select
                value={kind}
                onValueChange={(v) => {
                  setKind(v as NotifyChannelKind)
                  setClearSecret(false)
                }}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {(Object.keys(CHANNEL_PLATFORMS) as NotifyChannelKind[]).map((k) => (
                    <SelectItem key={k} value={k}>
                      {CHANNEL_PLATFORMS[k].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>

          <Field label={meta.targetLabel} hint={meta.targetHint}>
            <Input
              spellCheck={false}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder={meta.targetPlaceholder}
            />
          </Field>

          {meta.secretMode !== "none" && (
            <Field
              label={meta.secretLabel || "密钥"}
              hint={
                isEdit && initial.secret_set
                  ? clearSecret
                    ? "保存后将清除已存密钥"
                    : "已设置，留空保持不变"
                  : meta.secretHint
              }
              action={
                isEdit && initial.secret_set && !meta.secretRequired ? (
                  <button
                    type="button"
                    onClick={() => setClearSecret((v) => !v)}
                    className="text-xs text-muted-foreground hover:text-foreground hover:underline"
                  >
                    {clearSecret ? "取消清除" : "清除已存密钥"}
                  </button>
                ) : undefined
              }
            >
              {meta.secretMode === "multiline" ? (
                <textarea
                  rows={2}
                  className={TEXTAREA}
                  placeholder={isEdit && initial.secret_set && !clearSecret ? "••••••••" : meta.secretPlaceholder}
                  value={secret}
                  onChange={(e) => {
                    setSecret(e.target.value)
                    if (e.target.value) setClearSecret(false)
                  }}
                />
              ) : (
                <Input
                  type="password"
                  autoComplete="off"
                  placeholder={isEdit && initial.secret_set && !clearSecret ? "••••••••" : meta.secretPlaceholder}
                  value={secret}
                  onChange={(e) => {
                    setSecret(e.target.value)
                    if (e.target.value) setClearSecret(false)
                  }}
                />
              )}
            </Field>
          )}

          {/* Group Routing Capsules */}
          <Field
            label="绑定节点分组"
            hint={
              selectedGroups.length === 0
                ? "当前匹配：全站所有节点（含未分组节点）"
                : `仅接收以下 ${selectedGroups.length} 个分组的节点告警`
            }
          >
            <div className="space-y-2 rounded-xl border bg-muted/20 p-3">
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setSelectedGroups([])}
                  className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                    selectedGroups.length === 0
                      ? "border-primary bg-primary text-primary-foreground font-medium"
                      : "border-border bg-background text-muted-foreground hover:text-foreground"
                  }`}
                >
                  全站所有节点
                </button>
                {allGroups.map((g) => {
                  const active = selectedGroups.includes(g)
                  return (
                    <button
                      key={g}
                      type="button"
                      onClick={() => toggleGroup(g)}
                      className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                        active
                          ? "border-primary bg-primary text-primary-foreground font-medium"
                          : "border-border bg-background text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {g}
                    </button>
                  )
                })}
              </div>
              <div className="flex items-center gap-2 pt-1">
                <Input
                  maxLength={13}
                  value={customGroup}
                  onChange={(e) => setCustomGroup(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault()
                      addCustomGroup()
                    }
                  }}
                  placeholder="输入新分组名按回车预绑定…"
                  className="h-7 bg-background text-xs"
                />
                <Button type="button" size="xs" variant="outline" disabled={!customGroup.trim()} onClick={addCustomGroup}>
                  添加分组
                </Button>
              </div>
            </div>
          </Field>

          {/* Event Category Multi-select */}
          <Field
            label="订阅事件类别"
            hint={
              selectedEvents.length === 0
                ? `当前订阅：全部 ${EVENT_CATEGORIES.length} 类告警、简报与安全事件`
                : `仅推送已选的 ${selectedEvents.length} 类事件`
            }
          >
            <div className="flex flex-wrap gap-1.5 rounded-xl border bg-muted/20 p-3">
              <button
                type="button"
                onClick={() => setSelectedEvents([])}
                className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  selectedEvents.length === 0
                    ? "border-primary bg-primary text-primary-foreground font-medium"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                全部事件
              </button>
              {EVENT_CATEGORIES.map((ev) => {
                const active = selectedEvents.includes(ev.key)
                return (
                  <button
                    key={ev.key}
                    type="button"
                    onClick={() => toggleEvent(ev.key)}
                    className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                      active
                        ? "border-primary bg-primary text-primary-foreground font-medium"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {ev.label}
                  </button>
                )
              })}
            </div>
          </Field>

          <OptionRow title="启用此通道" hint="关闭后暂停向该通道投递消息，配置予以保留" toggle>
            <Switch checked={enabled} onCheckedChange={setEnabled} />
          </OptionRow>

          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "保存中…" : "保存通道"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function MultiChannelMatrix() {
  const { nodes } = useStaticNodes()
  const knownGroups = groupsOf(nodes)
  const [channels, setChannels] = useState<NotifyChannel[] | null>(null)
  const [editing, setEditing] = useState<Partial<NotifyChannel> | null>(null)
  const [deleting, setDeleting] = useState<NotifyChannel | null>(null)
  const [testingId, setTestingId] = useState<number | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)

  const load = useCallback(() => {
    api<{ channels: NotifyChannel[] }>("/notify-channels")
      .then((d) => setChannels(Array.isArray(d.channels) ? d.channels : []))
      .catch((e: Error) => {
        toast.error(e.message)
        setChannels((prev) => prev ?? [])
      })
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function toggleEnabled(ch: NotifyChannel, enabled: boolean) {
    setBusyId(ch.id)
    try {
      await api(`/notify-channels/${ch.id}`, {
        method: "PUT",
        body: JSON.stringify({
          name: ch.name,
          kind: ch.kind,
          target: ch.target,
          groups: ch.groups,
          events: ch.events,
          enabled,
        }),
      })
      setChannels((prev) => prev?.map((item) => (item.id === ch.id ? { ...item, enabled } : item)) ?? null)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  async function testChannel(ch: NotifyChannel) {
    setTestingId(ch.id)
    try {
      await api(`/notify-channels/${ch.id}/test`, { method: "POST", body: "{}" })
      toast.success(`测试通知已发往「${ch.name}」`)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setTestingId(null)
    }
  }

  async function confirmRemove() {
    if (!deleting) return
    setBusyId(deleting.id)
    try {
      await api(`/notify-channels/${deleting.id}`, { method: "DELETE" })
      toast.success(`已删除通道「${deleting.name}」`)
      setDeleting(null)
      load()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Card className="gap-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Route className="size-4 text-muted-foreground" />
            <h3 className="text-sm font-medium">多通道分组告警路由</h3>
            {channels && channels.length > 0 && (
              <Badge variant="secondary" className="tnum font-normal">
                {channels.filter((c) => c.enabled).length} / {channels.length} 启用
              </Badge>
            )}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            支持同时配置多个独立命名的 Telegram、Bark、飞书、钉钉、企微、Discord 或 Webhook 通道，并按「节点分组 × 事件类型」智能路由。
          </p>
        </div>
        <Button size="sm" onClick={() => setEditing({ kind: "feishu", groups: "", events: "", enabled: true })}>
          <Plus className="size-4" /> 添加通道
        </Button>
      </div>

      {channels && channels.length > 0 ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {channels.map((ch) => {
            const meta = CHANNEL_PLATFORMS[ch.kind] ?? CHANNEL_PLATFORMS.webhook
            const groups = parseCsv(ch.groups)
            const events = parseCsv(ch.events)
            const eventNames = events.map((k) => EVENT_CATEGORIES.find((e) => e.key === k)?.label ?? k)
            return (
              <div
                key={ch.id}
                className={`flex flex-col justify-between gap-3 rounded-xl border p-4 transition-opacity ${
                  ch.enabled ? "bg-muted/15" : "bg-muted/5 opacity-65"
                }`}
              >
                <div className="space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className={`font-normal ${meta.badgeClass}`}>
                          {meta.label}
                        </Badge>
                        <span className="truncate text-sm font-medium">{ch.name}</span>
                      </div>
                      <p className="tnum truncate font-mono text-[11px] text-muted-foreground" title={ch.target}>
                        {ch.target}
                      </p>
                    </div>
                    <Switch
                      checked={ch.enabled}
                      disabled={busyId === ch.id}
                      aria-label={`启用 ${ch.name}`}
                      onCheckedChange={(v) => toggleEnabled(ch, v)}
                    />
                  </div>

                  <div className="flex flex-wrap gap-1 text-[11px]">
                    {groups.length === 0 ? (
                      <Badge variant="secondary" className="font-normal">
                        全站节点
                      </Badge>
                    ) : (
                      groups.map((g) => (
                        <Badge key={g} variant="secondary" className="font-normal">
                          分组: {g}
                        </Badge>
                      ))
                    )}
                    {eventNames.length === 0 ? (
                      <Badge variant="outline" className="font-normal text-muted-foreground">
                        全部事件
                      </Badge>
                    ) : (
                      eventNames.map((ev) => (
                        <Badge key={ev} variant="outline" className="font-normal text-muted-foreground">
                          {ev}
                        </Badge>
                      ))
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-end gap-1 border-t pt-2.5">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={testingId === ch.id}
                    onClick={() => testChannel(ch)}
                  >
                    <Send className="size-3" /> {testingId === ch.id ? "发送中…" : "测试"}
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setEditing(ch)}>
                    <Pencil className="size-3" /> 编辑
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    className="text-destructive hover:text-destructive"
                    onClick={() => setDeleting(ch)}
                  >
                    <Trash2 className="size-3" /> 删除
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        channels && (
          <div className="rounded-xl border border-dashed py-7 text-center text-xs text-muted-foreground">
            暂未添加多命名路由通道。点击右上角「添加通道」可创建飞书、钉钉、Bark、Discord、企微或分组专属 TG 机器人。
          </div>
        )
      )}

      {editing && (
        <ChannelFormDialog
          initial={editing}
          knownGroups={knownGroups}
          onClose={() => setEditing(null)}
          onSaved={load}
        />
      )}

      {deleting && (
        <ConfirmDialog
          title={`删除通知通道「${deleting.name}」？`}
          description="删除后该通道将不再接收任何告警通知。"
          confirmLabel="确认删除"
          busy={busyId === deleting.id}
          onClose={() => setDeleting(null)}
          onConfirm={confirmRemove}
        />
      )}
    </Card>
  )
}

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

function LegacyChannelCard({ title, configured, children }: { title: string; configured: boolean; children: React.ReactNode }) {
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
          离线通知、系统资源超限、容器异常退出与硬盘健康告警按节点启用（处于维护静默期的节点自动抑制告警）。已开启{" "}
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

function AlertLogsPanel() {
  const [logs, setLogs] = useState<AlertLogItem[] | null>(null)
  const [filter, setFilter] = useState<"all" | "failed" | "ok">("all")
  const [refreshing, setRefreshing] = useState(false)
  const [retryingId, setRetryingId] = useState<number | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearing, setClearing] = useState(false)

  const fetchLogs = useCallback(() => {
    return api<{ logs?: AlertLogItem[] } | AlertLogItem[]>("/notify-logs")
      .then((res) => {
        const list = Array.isArray(res) ? res : (res.logs ?? [])
        setLogs(list)
      })
      .catch((e: Error) => {
        toast.error(e.message)
        setLogs((prev) => prev ?? [])
      })
      .finally(() => setRefreshing(false))
  }, [])

  useEffect(() => {
    fetchLogs()
  }, [fetchLogs])

  const isSuccess = (st: string) => st === "ok" || st === "sent" || st === "success"
  const visible = (logs ?? []).filter((item) => {
    if (filter === "failed") return !isSuccess(item.status)
    if (filter === "ok") return isSuccess(item.status)
    return true
  })

  async function retryLog(id: number) {
    setRetryingId(id)
    try {
      await api(`/notify-logs/${id}/retry`, { method: "POST", body: "{}" })
      toast.success("已重新投递该告警通知")
      fetchLogs()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setRetryingId(null)
    }
  }

  async function clearAll() {
    setClearing(true)
    try {
      await api("/notify-logs", { method: "DELETE" })
      toast.success("已清空告警投递日志")
      setConfirmClear(false)
      setLogs([])
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setClearing(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments
          label="按投递结果筛选"
          value={filter}
          onPick={setFilter}
          options={[
            { key: "all", label: `全部 (${logs?.length ?? 0})` },
            {
              key: "failed",
              label: `失败 (${(logs ?? []).filter((l) => !isSuccess(l.status)).length})`,
            },
            {
              key: "ok",
              label: `成功 (${(logs ?? []).filter((l) => isSuccess(l.status)).length})`,
            },
          ]}
        />
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={refreshing}
            onClick={() => {
              setRefreshing(true)
              fetchLogs()
            }}
          >
            <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} /> 刷新
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!logs?.length}
            onClick={() => setConfirmClear(true)}
          >
            <Trash2 className="size-3.5 text-destructive" /> 清空日志
          </Button>
        </div>
      </div>

      <Card className="overflow-x-auto p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-40">时间</TableHead>
              <TableHead className="w-28">状态 / HTTP</TableHead>
              <TableHead className="w-40">目标通道</TableHead>
              <TableHead className="w-36">事件 / 节点</TableHead>
              <TableHead>通知摘要与错误详情</TableHead>
              <TableHead className="w-24 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((item) => {
              const ok = isSuccess(item.status)
              return (
                <TableRow key={item.id}>
                  <TableCell className="tnum text-xs whitespace-nowrap text-muted-foreground">
                    {new Date(item.created_at * 1000).toLocaleString("zh-CN")}
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <Badge
                        variant="outline"
                        className={`px-1.5 py-0 text-[10px] font-normal ${
                          ok
                            ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                            : "border-over/40 bg-over/10 text-over"
                        }`}
                      >
                        {ok ? "成功" : "失败"}
                      </Badge>
                      {item.http_code !== null && item.http_code > 0 && (
                        <span className="tnum text-xs text-muted-foreground">{item.http_code}</span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-xs whitespace-normal">
                    <div className="font-medium">{item.channel_name || "默认渠道"}</div>
                    {item.channel_kind && (
                      <div className="text-[11px] uppercase text-muted-foreground">{item.channel_kind}</div>
                    )}
                  </TableCell>
                  <TableCell className="text-xs whitespace-normal">
                    <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                      {item.event}
                    </Badge>
                    {item.node_name && <div className="mt-0.5 truncate text-muted-foreground">{item.node_name}</div>}
                  </TableCell>
                  <TableCell className="max-w-md whitespace-normal text-xs">
                    <div className="font-medium">{item.title}</div>
                    {item.message && (
                      <div className="line-clamp-2 text-[11px] text-muted-foreground">{item.message}</div>
                    )}
                    {item.error_msg && (
                      <div className="mt-1 rounded bg-destructive/10 px-2 py-1 font-mono text-[11px] text-destructive">
                        {item.error_msg}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    <Button
                      size="xs"
                      variant={ok ? "ghost" : "outline"}
                      disabled={retryingId === item.id}
                      onClick={() => retryLog(item.id)}
                    >
                      <RotateCcw className={`size-3 ${retryingId === item.id ? "animate-spin" : ""}`} />
                      {retryingId === item.id ? "重试中" : "重试投递"}
                    </Button>
                  </TableCell>
                </TableRow>
              )
            })}
            {visible.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                  {logs?.length ? "当前筛选条件下没有日志" : "暂无告警投递记录"}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>

      {confirmClear && (
        <ConfirmDialog
          title="清空全部告警投递审计日志？"
          description="历史投递记录将被清空，不影响已配置的通知通道与告警规则。"
          confirmLabel="确认清空"
          busy={clearing}
          onClose={() => setConfirmClear(false)}
          onConfirm={clearAll}
        />
      )}
    </div>
  )
}

function WebPushFold() {
  const supported =
    typeof window !== "undefined"
    && "serviceWorker" in navigator
    && "PushManager" in window
    && "Notification" in window

  const [subscribed, setSubscribed] = useState(false)
  const [subscribing, setSubscribing] = useState(false)
  const [testing, setTesting] = useState(false)

  const checkExisting = useCallback(() => {
    if (!supported) return
    navigator.serviceWorker
      .getRegistration()
      .then((reg) => reg?.pushManager.getSubscription())
      .then(async (sub) => {
        const auth = sub?.toJSON().keys?.auth
        if (!sub || !auth) {
          setSubscribed(false)
          return
        }
        const result = await api<{ active: boolean }>("/webpush/subscription", {
          method: "POST",
          body: JSON.stringify({ scope: "admin", endpoint: sub.endpoint, auth }),
        })
        setSubscribed(result.active)
      })
      .catch(() => {})
  }, [supported])

  useEffect(() => {
    checkExisting()
  }, [checkExisting])

  async function handleSubscribe() {
    if (!supported) {
      toast.error("当前浏览器或非 HTTPS 环境不支持 Web Push 原生推送")
      return
    }
    setSubscribing(true)
    try {
      const perm = await Notification.requestPermission()
      if (perm !== "granted") {
        toast.error("未授予系统通知权限，请在浏览器地址栏允许通知后重试")
        return
      }
      await navigator.serviceWorker.register("/sw.js")
      const reg = await navigator.serviceWorker.ready
      const { public_key } = await getVapidPublicKey()
      if (!public_key) {
        toast.error("Hub 未返回有效的 VAPID 公钥")
        return
      }
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: fromBase64Url(public_key),
      }))
      const raw = sub.toJSON()
      const p256dh = raw.keys?.p256dh ?? ""
      const auth = raw.keys?.auth ?? ""
      if (!p256dh || !auth) {
        toast.error("浏览器生成的推送密钥不完整")
        return
      }
      await subscribeWebPush({
        scope: "admin",
        endpoint: sub.endpoint,
        keys: { p256dh, auth },
      })
      setSubscribed(true)
      toast.success("已开启此设备的浏览器原生 Web Push 锁屏推送")
    } catch (err) {
      toast.error((err as Error).message || "订阅 Web Push 失败")
    } finally {
      setSubscribing(false)
    }
  }

  async function handleCancelPush() {
    setSubscribing(true)
    try {
      const reg = await navigator.serviceWorker.getRegistration()
      const sub = await reg?.pushManager.getSubscription()
      const auth = sub?.toJSON().keys?.auth
      if (sub && auth) {
        await api("/webpush/subscription", {
          method: "POST",
          body: JSON.stringify({ scope: "admin", endpoint: sub.endpoint, auth, cancel: true }),
        })
      }
      setSubscribed(false)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSubscribing(false)
    }
  }

  async function handleTestPush() {
    setTesting(true)
    try {
      const res = await testWebPush()
      toast.success(
        typeof res.sent === "number"
          ? `测试锁屏通知已发送（投递 ${res.sent} 台已订阅设备）`
          : "测试锁屏通知已发出",
      )
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setTesting(false)
    }
  }

  return (
    <AdvancedFold
      title="浏览器原生 Web Push 锁屏推送"
      summary="基于标准 VAPID 协议与 PWA Service Worker，无需安装第三方 App 即可在桌面及 iOS 主屏幕锁屏接收告警"
      badge={
        <Badge variant={subscribed ? "secondary" : "outline"} className="font-normal">
          {subscribed ? "本机已订阅" : "本机未订阅"}
        </Badge>
      }
      onOpen={checkExisting}
    >
      {supported ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-1.5 text-xs leading-relaxed text-muted-foreground">
            <BellRing className="size-3.5 shrink-0" />
            <span>
              iOS Safari 请先「添加到主屏幕」后打开订阅；macOS / Windows / Android 现代浏览器可直接一键开启。
            </span>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={subscribing} onClick={handleSubscribe}>
              <BellRing className="size-3.5" />
              {subscribing ? "正在请求浏览器授权…" : subscribed ? "重新同步本机订阅" : "一键开启此设备锁屏推送"}
            </Button>
            {subscribed && (
              <Button size="sm" variant="ghost" disabled={subscribing} onClick={handleCancelPush}>
                取消管理告警订阅
              </Button>
            )}
            <Button size="sm" variant="secondary" disabled={testing} onClick={handleTestPush}>
              <Send className="size-3.5" />
              {testing ? "推送中…" : "发送测试锁屏通知"}
            </Button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          当前环境不支持 Web Push API，请通过 HTTPS 域名或 localhost 访问后台（iOS 需添加到主屏幕以 PWA 运行）。
        </p>
      )}
    </AdvancedFold>
  )
}

export function Notify() {
  const { s, set, save } = useSettings()
  const { nodes: allNodes } = useStaticNodes()
  const allGroups = useMemo(() => groupsOf(allNodes), [allNodes])
  const [view, setView] = useState<"config" | "logs">("config")
  const [testing, setTesting] = useState(false)
  const [digestTesting, setDigestTesting] = useState(false)
  if (!s) return null
  const text = (k: string, fallback = "") => String(s[k] ?? fallback)
  const typed = (...keys: string[]) =>
    Object.fromEntries(keys.filter((k) => typeof s[k] === "string" && s[k] !== "").map((k) => [k, text(k)]))
  const secretHint = (k: string) => (s[`${k}_set`] ? "已设置，留空不变" : "未设置")
  const digestSchedule = (["off", "daily", "weekly"].includes(text("digest_schedule"))
    ? text("digest_schedule")
    : "off") as "off" | "daily" | "weekly"

  async function testAll() {
    setTesting(true)
    try {
      const { sent } = await api<{ sent: string[] }>("/notify/test", { method: "POST" })
      toast.success(`全站测试通知已发送：${sent.join("、")}`)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setTesting(false)
    }
  }

  async function sendDigestTest() {
    setDigestTesting(true)
    try {
      await api("/notify/digest-test", { method: "POST", body: "{}" })
      toast.success("测试简报已触发投递，可在「投递审计日志」查看详情")
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setDigestTesting(false)
    }
  }

  function saveDigestSettings() {
    const rawHour = text("digest_hour", "9").trim()
    const hr = rawHour === "" ? 9 : Number(rawHour)
    if (!Number.isInteger(hr) || hr < 0 || hr > 23) {
      return toast.error("推送整点时刻需填写 0–23 之间的整数")
    }
    save(
      {
        digest_schedule: digestSchedule,
        digest_hour: String(hr),
      },
      "舰队管家简报配置已保存",
    )
  }

  function saveBaseRules() {
    const res = normalizeNotifyPatch(NOTIFY_BASE_RULES, (k) => text(k))
    if (!res.ok) return toast.error(res.error)
    save(
      {
        ...res.patch,
        notify_login: s?.notify_login === "off" ? "off" : "on",
      },
      "基础提醒规则已保存",
    )
  }

  function saveResourceAndHardwareRules() {
    const res = normalizeNotifyPatch(NOTIFY_RESOURCE_RULES, (k) => {
      const rule = NOTIFY_RESOURCE_RULES.find((r) => r.key === k)!
      return s?.[k] === undefined ? rule.fallback : text(k)
    })
    if (!res.ok) return toast.error(res.error)
    save(
      {
        ...res.patch,
        notify_groups: Array.from(new Set(parseCsv(text("notify_groups")))).join(","),
        notify_service: s?.notify_service === "off" ? "off" : "on",
        notify_oom: s?.notify_oom === "off" ? "off" : "on",
        notify_container: s?.notify_container === "on" ? "on" : "off",
        notify_smart: s?.notify_smart === "off" ? "off" : "on",
        notify_ssh: s?.notify_ssh === "off" ? "off" : "on",
        notify_rbl: s?.notify_rbl === "off" ? "off" : "on",
        notify_domain: s?.notify_domain === "off" ? "off" : "on",
        notify_push: s?.notify_push === "off" ? "off" : "on",
        notify_homelab: s?.notify_homelab === "off" ? "off" : "on",
      },
      "负载、服务守护与安全/宿主机规则已保存",
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments
          label="通知中心视图"
          value={view}
          onPick={setView}
          options={[
            { key: "config", label: "通知路由与告警规则" },
            {
              key: "logs",
              label: (
                <span className="inline-flex items-center gap-1">
                  <FileText className="size-3.5" /> 告警投递审计日志
                </span>
              ),
            },
          ]}
        />
      </div>

      {view === "logs" ? (
        <AlertLogsPanel />
      ) : (
        <>
          <MultiChannelMatrix />

          <WebPushFold />

          {/* Fleet Butler Digest Card */}
          <Card className="gap-4 p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <CalendarClock className="size-4 text-muted-foreground" />
                  <h3 className="text-sm font-medium">每日 / 每周舰队管家简报</h3>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  按站点时区定时汇总全站节点在线率、本期总流量消耗、即将到期账单与月度成本折算，投递至订阅了「定期简报」事件的通知通道。
                </p>
              </div>
              <Button size="sm" variant="secondary" disabled={digestTesting} onClick={sendDigestTest}>
                <Send className="size-3.5" /> {digestTesting ? "生成发送中…" : "立即发送测试简报"}
              </Button>
            </div>

            <div className="grid items-end gap-4 sm:grid-cols-[auto_10rem_1fr]">
              <Field label="简报推送频率">
                <Segments
                  label="简报推送频率"
                  value={digestSchedule}
                  onPick={(v) => set("digest_schedule", v)}
                  options={[
                    { key: "off", label: "关闭" },
                    { key: "daily", label: "每日简报" },
                    { key: "weekly", label: "每周一简报" },
                  ]}
                />
              </Field>

              <Field label="推送整点（0–23 时）">
                <Input
                  type="number"
                  min={0}
                  max={23}
                  className="tnum"
                  value={text("digest_hour", "9")}
                  onChange={(e) => set("digest_hour", e.target.value)}
                  placeholder="9"
                />
              </Field>

              <div>
                <Button size="sm" onClick={saveDigestSettings}>
                  保存简报配置
                </Button>
              </div>
            </div>
          </Card>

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

      {/* Card Group 2: Multi-dimensional System Resource, Loss, SSL Cert, Container & SMART */}
      <Card className="gap-4 p-5">
        <div>
          <h3 className="text-sm font-medium">系统负载、网络质量与容器 / 硬盘健康告警</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            数值项填 <code>0</code> 关闭。当资源占用、探测丢包持续超阈值，或容器意外退出、物理盘 S.M.A.R.T. 寿命告警时推送通知。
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
          <Field label="探测丢包率阈值（%）" hint="0–100，TCP / ICMP / HTTP 拨测丢包率超限告警，填 0 关闭">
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
          <Field label="丢包持续防抖（分钟）" hint="0–30，填 0 默认 90 秒 / 3 次连续确认，填 2–15 分钟可有效过滤短时波动">
            <Input
              type="number"
              min={0}
              max={30}
              className="tnum"
              value={text("notify_loss_mins", "0")}
              onChange={(e) => set("notify_loss_mins", e.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label="CPU / 内存 / 磁盘防抖（分钟）" hint="0–30，填 0 默认 90 秒 / 3 次连续确认，避免瞬时飙高误报">
            <Input
              type="number"
              min={0}
              max={30}
              className="tnum"
              value={text("notify_metric_mins", "0")}
              onChange={(e) => set("notify_metric_mins", e.target.value)}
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

        <Field
          label="全局告警生效节点分组（留空表示全部节点分组）"
          hint="逗号分隔分组名；仅属于所选分组的节点会触发离线、流量、丢包与负载告警（点击下方胶囊快速切换）"
        >
          <div className="space-y-2">
            <Input
              value={text("notify_groups")}
              onChange={(e) => set("notify_groups", e.target.value)}
              placeholder="留空 = 全部节点分组，如 主力线路,香港节点"
            />
            {allGroups.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {allGroups.map((g) => {
                  const current = parseCsv(text("notify_groups"))
                  const active = current.some((x) => x.toLowerCase() === g.toLowerCase())
                  return (
                    <button
                      key={g}
                      type="button"
                      onClick={() => {
                        const next = active
                          ? current.filter((x) => x.toLowerCase() !== g.toLowerCase())
                          : [...current, g]
                        set("notify_groups", next.join(","))
                      }}
                      className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                        active
                          ? "border-primary/40 bg-primary/12 font-medium text-primary"
                          : "border-border bg-muted/40 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {active ? "✓ " : "+ "}
                      {g}
                    </button>
                  )
                })}
                {text("notify_groups").trim() !== "" && (
                  <button
                    type="button"
                    onClick={() => set("notify_groups", "")}
                    className="rounded-full px-2 py-0.5 text-[11px] text-muted-foreground underline hover:text-foreground"
                  >
                    清空（全部分组）
                  </button>
                )}
              </div>
            )}
          </div>
        </Field>

        <div className="grid gap-3 pt-1 sm:grid-cols-2">
          <OptionRow
            title="关键服务异常提醒 (notify_service)"
            hint="节点配置的 watch_targets（systemd / 进程 / 端口 / Windows 服务）探活失败或恢复时告警"
            toggle
          >
            <Switch
              checked={s.notify_service !== "off"}
              onCheckedChange={(v) => set("notify_service", v ? "on" : "off")}
            />
          </OptionRow>
          <OptionRow
            title="内核 OOM Kill 提醒 (notify_oom)"
            hint="检测到 Linux 内核或 cgroup 触发 OOM Killer 强杀进程时立即推送告警"
            toggle
          >
            <Switch
              checked={s.notify_oom !== "off"}
              onCheckedChange={(v) => set("notify_oom", v ? "on" : "off")}
            />
          </OptionRow>
          <OptionRow
            title="Docker / Podman 容器异常退出告警"
            hint="节点上原本运行中的容器变为 exited / dead 异常状态时告警"
            toggle
          >
            <Switch
              checked={s.notify_container === "on"}
              onCheckedChange={(v) => set("notify_container", v ? "on" : "off")}
            />
          </OptionRow>
          <OptionRow
            title="硬盘 S.M.A.R.T. 寿命临界预警"
            hint="物理硬盘健康状态变为 warn / crit 或磨损度临界时立即告警"
            toggle
          >
            <Switch
              checked={s.notify_smart !== "off"}
              onCheckedChange={(v) => set("notify_smart", v ? "on" : "off")}
            />
          </OptionRow>
        </div>

        <AdvancedFold
          variant="inline"
          title="安全审计、域名看门狗与宿主机深采事件开关"
          summary="控制 SSH 爆破/Root 登录、IP 黑名单 (RBL)、域名证书链、心跳看门狗与 PVE/ZFS/UPS 异常提醒"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <OptionRow
              title="SSH 安全审计告警 (notify_ssh)"
              hint="检测到外部异常 Root 登录或高频 SSH 暴力破解风险时推送通知"
              toggle
            >
              <Switch
                checked={s.notify_ssh !== "off"}
                onCheckedChange={(v) => set("notify_ssh", v ? "on" : "off")}
              />
            </OptionRow>
            <OptionRow
              title="IP 黑名单命中告警 (notify_rbl)"
              hint="节点公网 IP 新增命中主流 DNSBL / RBL 黑名单时告警"
              toggle
            >
              <Switch
                checked={s.notify_rbl !== "off"}
                onCheckedChange={(v) => set("notify_rbl", v ? "on" : "off")}
              />
            </OptionRow>
            <OptionRow
              title="域名到期 / DNS 防劫持 / 证书链告警 (notify_domain)"
              hint="RDAP 注册临期、中间证书链缺失或权威 DNS 解析偏离期望 IP 时告警"
              toggle
            >
              <Switch
                checked={s.notify_domain !== "off"}
                onCheckedChange={(v) => set("notify_domain", v ? "on" : "off")}
              />
            </OptionRow>
            <OptionRow
              title="被动心跳看门狗失联告警 (notify_push)"
              hint="Push Monitor / Cron 打卡任务超出期望周期与宽限缓冲仍未上报时告警"
              toggle
            >
              <Switch
                checked={s.notify_push !== "off"}
                onCheckedChange={(v) => set("notify_push", v ? "on" : "off")}
              />
            </OptionRow>
            <OptionRow
              title="Homelab 宿主机告警 (notify_homelab)"
              hint="ZFS 存储池降级 (DEGRADED/FAULTED) 或 UPS 切换电池供电 (OB/LB) 时立即告警"
              toggle
            >
              <Switch
                checked={s.notify_homelab !== "off"}
                onCheckedChange={(v) => set("notify_homelab", v ? "on" : "off")}
              />
            </OptionRow>
          </div>
        </AdvancedFold>

        <div>
          <Button size="sm" onClick={saveResourceAndHardwareRules}>
            保存负载与硬件规则
          </Button>
        </div>
      </Card>

      {/* Legacy Built-in Default Channels (100% Backward Compatible) */}
      <div className="space-y-3 pt-2">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <span className="text-xs font-medium text-muted-foreground">
            全局默认兼容渠道（支持自定义消息模板，接收全站全类别事件）
          </span>
          <Button size="xs" variant="outline" disabled={testing} onClick={testAll}>
            <Send className="size-3" /> {testing ? "发送中…" : "测试全部生效渠道"}
          </Button>
        </div>

        <LegacyChannelCard title="默认 Telegram（模板自定义）" configured={!!s.notify_telegram_token_set && text("notify_telegram_chat") !== ""}>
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
              保存默认 Telegram
            </Button>
            {s.notify_telegram_token_set && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => save({ notify_telegram_token: "", notify_telegram_chat: "" }, "已清除默认 Telegram")}
              >
                清除
              </Button>
            )}
          </div>
        </LegacyChannelCard>

        <LegacyChannelCard title="默认 Webhook（JSON 模板自定义）" configured={!!s.notify_webhook_url_set}>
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
              保存默认 Webhook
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
                onClick={() => save({ notify_webhook_url: "", notify_webhook_headers: "" }, "已清除默认 Webhook")}
              >
                清除
              </Button>
            )}
          </div>
        </LegacyChannelCard>
      </div>
        </>
      )}
    </div>
  )
}
