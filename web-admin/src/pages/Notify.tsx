import { useMemo, useState } from "react"
import { CalendarClock, ChevronRight, FileText, Send } from "lucide-react"
import { toast } from "sonner"

import { AdvancedFold, Field, OptionRow, Segments, TEXTAREA } from "@/components/common"
import { NodePicker } from "@/components/pickers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { api, batchNodes, groupsOf, useStaticNodes } from "@/lib/api"
import type { Node } from "@/lib/api"
import { NOTIFY_BASE_RULES, NOTIFY_RESOURCE_RULES, normalizeNotifyPatch, useSettings } from "@/lib/settings"
import { AlertLogsPanel } from "./alerts/AlertLogsPanel"
import { MultiChannelMatrix, splitCsvList } from "./alerts/ChannelMatrixPanel"
import { WebPushFold } from "./alerts/WebPushPanel"

const TEMPLATE_KEYS = ["title", "message", "node", "event", "site", "time"] as const
const PLACEHOLDER_GUIDE = TEMPLATE_KEYS.map((k) => `{{${k}}}`).join(" ")
const DEMO_EVENT: Record<Exclude<(typeof TEMPLATE_KEYS)[number], "site">, string> = {
  title: "🔴 香港 · 甲商家 离线",
  message: "最后上报 09-15 20:13 +08:00",
  node: "香港 · 甲商家",
  event: "offline",
  time: "09-15 20:16 +08:00",
}

const RESOURCE_INPUTS: readonly { key: string; label: string; hint: string; max: number; def: string }[] = [
  { key: "notify_cpu", label: "CPU 持续高负载阈值（%）", hint: "0–100，持续超限触发告警，填 0 关闭（推荐 90）", max: 100, def: "0" },
  { key: "notify_mem", label: "内存高占用阈值（%）", hint: "0–100，已用内存达到该比例时告警，填 0 关闭（推荐 90）", max: 100, def: "0" },
  { key: "notify_disk", label: "总盘 / 单分区满载阈值（%）", hint: "0–100，总磁盘或任一挂载分区超限告警，填 0 关闭（推荐 90）", max: 100, def: "0" },
  { key: "notify_loss", label: "探测丢包率阈值（%）", hint: "0–100，TCP / ICMP / HTTP 拨测丢包率超限告警，填 0 关闭", max: 100, def: "0" },
  { key: "notify_loss_mins", label: "丢包持续防抖（分钟）", hint: "0–30，填 0 默认 90 秒 / 3 次连续确认，填 2–15 分钟可有效过滤短时波动", max: 30, def: "0" },
  { key: "notify_metric_mins", label: "CPU / 内存 / 磁盘防抖（分钟）", hint: "0–30，填 0 默认 90 秒 / 3 次连续确认，避免瞬时飙高误报", max: 30, def: "0" },
  { key: "notify_cert", label: "HTTPS 证书到期预警（天）", hint: "0–365，SSL 证书剩余天数不足时提醒，默认 14，填 0 关闭", max: 365, def: "14" },
]

const CORE_SWITCHES: readonly { key: string; title: string; hint: string; defaultOn: boolean }[] = [
  { key: "notify_service", title: "关键服务异常提醒 (notify_service)", hint: "节点配置的 watch_targets（systemd / 进程 / 端口 / Windows 服务）探活失败或恢复时告警", defaultOn: true },
  { key: "notify_oom", title: "内核 OOM Kill 提醒 (notify_oom)", hint: "检测到 Linux 内核或 cgroup 触发 OOM Killer 强杀进程时立即推送告警", defaultOn: true },
  { key: "notify_container", title: "Docker / Podman 容器异常退出告警", hint: "节点上原本运行中的容器变为 exited / dead 异常状态时告警", defaultOn: false },
  { key: "notify_smart", title: "硬盘 S.M.A.R.T. 寿命临界预警", hint: "物理硬盘健康状态变为 warn / crit 或磨损度临界时立即告警", defaultOn: true },
]

const ADVANCED_SWITCHES: readonly { key: string; title: string; hint: string }[] = [
  { key: "notify_ssh", title: "SSH 安全审计告警 (notify_ssh)", hint: "检测到外部异常 Root 登录或高频 SSH 暴力破解风险时推送通知" },
  { key: "notify_rbl", title: "IP 黑名单命中告警 (notify_rbl)", hint: "节点公网 IP 新增命中主流 DNSBL / RBL 黑名单时告警" },
  { key: "notify_domain", title: "域名到期 / DNS 防劫持 / 证书链告警 (notify_domain)", hint: "RDAP 注册临期、中间证书链缺失或权威 DNS 解析偏离期望 IP 时告警" },
  { key: "notify_push", title: "被动心跳看门狗失联告警 (notify_push)", hint: "Push Monitor / Cron 打卡任务超出期望周期与宽限缓冲仍未上报时告警" },
  { key: "notify_homelab", title: "Homelab 宿主机告警 (notify_homelab)", hint: "ZFS 存储池降级 (DEGRADED/FAULTED) 或 UPS 切换电池供电 (OB/LB) 时立即告警" },
]

function TemplatePreview({ template, site, json = false }: { template: string; site: string; json?: boolean }) {
  if (!template.trim()) return <p className="text-xs text-muted-foreground">留空保存即恢复默认模板</p>
  const vars: Record<string, string> = { ...DEMO_EVENT, site }
  let rendered = template.replace(/\{\{(?:(\w+)\}\})?/g, (raw, token?: string) =>
    !token || !Object.hasOwn(vars, token) ? raw : json ? JSON.stringify(vars[token]).slice(1, -1) : vars[token],
  )
  if (json) {
    try {
      rendered = JSON.stringify(JSON.parse(rendered), null, 2)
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
      <pre className="overflow-x-auto rounded-md bg-muted/50 px-3 py-2 font-mono text-xs whitespace-pre-wrap break-all">{rendered}</pre>
    </div>
  )
}

function LegacyChannelFold({ title, ready, children }: { title: string; ready: boolean; children: React.ReactNode }) {
  return (
    <Card className="p-5">
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-2 text-sm font-medium">
            <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
            {title}
          </span>
          <Badge variant={ready ? "secondary" : "outline"}>{ready ? "已配置" : "未配置"}</Badge>
        </summary>
        <div className="mt-4 space-y-4">{children}</div>
      </details>
    </Card>
  )
}

function NodeAlertMatrixCard() {
  const { nodes, refresh } = useStaticNodes()
  const [overrides, setOverrides] = useState<Map<number, boolean>>(() => new Map())
  const [busy, setBusy] = useState(false)

  const isOn = (n: Node) => overrides.get(n.id) ?? Boolean(n.notify)
  const chosenSet = new Set(nodes.filter(isOn).map((n) => n.id))
  const enableIds = nodes.filter((n) => isOn(n) && !n.notify).map((n) => n.id)
  const disableIds = nodes.filter((n) => !isOn(n) && n.notify).map((n) => n.id)
  const hasChanges = enableIds.length + disableIds.length > 0

  if (overrides.size && !hasChanges && !busy) setOverrides(new Map())

  const flipNodes = (subset: Node[], val: boolean) =>
    setOverrides((prev) => {
      const next = new Map(prev)
      for (const n of subset) next.set(n.id, val)
      return next
    })

  async function saveFlags() {
    setBusy(true)
    try {
      if (enableIds.length) await batchNodes({ ids: enableIds, action: "set_notify", notify: true })
      if (disableIds.length) await batchNodes({ ids: disableIds, action: "set_notify", notify: false })
      toast.success("节点告警开关已保存")
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      refresh()
      setBusy(false)
    }
  }

  const diffLabels = [enableIds.length && `打开 ${enableIds.length} 台`, disableIds.length && `关闭 ${disableIds.length} 台`].filter(Boolean)

  return (
    <Card className="gap-4 p-5">
      <div>
        <h3 className="text-sm font-medium">启用告警的节点</h3>
        <p className="tnum mt-1 text-xs text-muted-foreground">
          离线通知、系统资源超限、容器异常退出与硬盘健康告警按节点启用（处于维护静默期的节点自动抑制告警）。已开启 {nodes.filter((n) => n.notify).length} / {nodes.length} 台
          {diffLabels.length > 0 && <span className="text-foreground">，待保存：{diffLabels.join("、")}</span>}
        </p>
      </div>
      <NodePicker nodes={nodes} chosen={chosenSet} onPick={flipNodes} disabled={busy} />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={!hasChanges || busy} onClick={() => setOverrides(new Map())}>撤销</Button>
        <Button size="sm" disabled={!hasChanges || busy} onClick={saveFlags}>保存节点开关</Button>
      </div>
    </Card>
  )
}

export function Notify() {
  const { s, set, save } = useSettings()
  const { nodes } = useStaticNodes()
  const knownGroups = useMemo(() => groupsOf(nodes), [nodes])
  const [section, setSection] = useState<"config" | "logs">("config")
  const [testBusy, setTestBusy] = useState(false)
  const [digestBusy, setDigestBusy] = useState(false)

  if (!s) return null
  const val = (key: string, def = "") => String(s[key] ?? def)
  const nonEmpty = (...keys: string[]) => Object.fromEntries(keys.filter((k) => typeof s[k] === "string" && s[k] !== "").map((k) => [k, val(k)]))
  const maskHint = (key: string) => (s[`${key}_set`] ? "已设置，留空不变" : "未设置")
  const digestMode = (["off", "daily", "weekly"].includes(val("digest_schedule")) ? val("digest_schedule") : "off") as "off" | "daily" | "weekly"

  async function fireAllTests() {
    setTestBusy(true)
    try {
      const { sent } = await api<{ sent: string[] }>("/notify/test", { method: "POST" })
      toast.success(`全站测试通知已发送：${sent.join("、")}`)
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setTestBusy(false)
    }
  }

  async function fireDigestTest() {
    setDigestBusy(true)
    try {
      await api("/notify/digest-test", { method: "POST", body: "{}" })
      toast.success("测试简报已触发投递，可在「投递审计日志」查看详情")
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setDigestBusy(false)
    }
  }

  function saveDigest() {
    const raw = val("digest_hour", "9").trim()
    const hour = raw === "" ? 9 : Number(raw)
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return void toast.error("推送整点时刻需填写 0–23 之间的整数")
    save({ digest_schedule: digestMode, digest_hour: String(hour) }, "舰队管家简报配置已保存")
  }

  function saveCoreAlerts() {
    const check = normalizeNotifyPatch(NOTIFY_BASE_RULES, (k) => val(k))
    if (!check.ok) return void toast.error(check.error)
    save({ ...check.patch, notify_login: s?.notify_login === "off" ? "off" : "on" }, "基础提醒规则已保存")
  }

  function saveThresholdRules() {
    const check = normalizeNotifyPatch(NOTIFY_RESOURCE_RULES, (k) => {
      const spec = NOTIFY_RESOURCE_RULES.find((r) => r.key === k)!
      return s?.[k] === undefined ? spec.fallback : val(k)
    })
    if (!check.ok) return void toast.error(check.error)
    const switchesPatch = Object.fromEntries([
      ...CORE_SWITCHES.map((sw) => [sw.key, sw.defaultOn ? (s?.[sw.key] === "off" ? "off" : "on") : (s?.[sw.key] === "on" ? "on" : "off")]),
      ...ADVANCED_SWITCHES.map((sw) => [sw.key, s?.[sw.key] === "off" ? "off" : "on"]),
    ])
    save(
      { ...check.patch, notify_groups: [...new Set(splitCsvList(val("notify_groups")))].join(","), ...switchesPatch },
      "负载、服务守护与安全/宿主机规则已保存",
    )
  }

  const activeGroups = splitCsvList(val("notify_groups"))

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments
          label="通知中心视图"
          value={section}
          onPick={setSection}
          options={[
            { key: "config", label: "通知路由与告警规则" },
            { key: "logs", label: <span className="inline-flex items-center gap-1"><FileText className="size-3.5" /> 告警投递审计日志</span> },
          ]}
        />
      </div>

      {section === "logs" ? (
        <AlertLogsPanel />
      ) : (
        <>
          <MultiChannelMatrix />
          <WebPushFold />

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
              <Button size="sm" variant="secondary" disabled={digestBusy} onClick={fireDigestTest}>
                <Send className="size-3.5" /> {digestBusy ? "生成发送中…" : "立即发送测试简报"}
              </Button>
            </div>
            <div className="grid items-end gap-4 sm:grid-cols-[auto_10rem_1fr]">
              <Field label="简报推送频率">
                <Segments label="简报推送频率" value={digestMode} onPick={(v) => set("digest_schedule", v)} options={[{ key: "off", label: "关闭" }, { key: "daily", label: "每日简报" }, { key: "weekly", label: "每周一简报" }]} />
              </Field>
              <Field label="推送整点（0–23 时）">
                <Input type="number" min={0} max={23} className="tnum" value={val("digest_hour", "9")} onChange={(e) => set("digest_hour", e.target.value)} placeholder="9" />
              </Field>
              <div><Button size="sm" onClick={saveDigest}>保存简报配置</Button></div>
            </div>
          </Card>

          <NodeAlertMatrixCard />

          <Card className="gap-4 p-5">
            <div>
              <h3 className="text-sm font-medium">节点离线、流量与账单提醒</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                控制节点掉线宽限时间、月度流量配额预警以及账单续期汇总提醒，填 <code>0</code> 关闭对应提醒。
              </p>
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="离线宽限期（分钟）" hint="断开超过这么久才算离线，1–30">
                <Input type="number" min={1} max={30} className="tnum" value={val("notify_grace")} onChange={(e) => set("notify_grace", e.target.value)} />
              </Field>
              <Field label="流量提醒（%）" hint="本期用量达到该比例和 100% 时各提醒一次，填 0 关闭">
                <Input type="number" min={0} max={100} className="tnum" value={val("notify_traffic")} onChange={(e) => set("notify_traffic", e.target.value)} />
              </Field>
              <Field label="到期提醒（天）" hint="每天 9 点汇总这么多天内到期的节点，自动续期时也提醒，填 0 关闭">
                <Input type="number" min={0} max={365} className="tnum" value={val("notify_expiry")} onChange={(e) => set("notify_expiry", e.target.value)} />
              </Field>
            </div>
            <div className="flex items-center gap-2 text-sm">
              <Switch aria-labelledby="notify-login-label" checked={s.notify_login !== "off"} onCheckedChange={(v) => set("notify_login", v ? "on" : "off")} />
              <span id="notify-login-label">登录管理后台时发送安全提醒</span>
            </div>
            <div><Button size="sm" onClick={saveCoreAlerts}>保存基础提醒</Button></div>
          </Card>

          <Card className="gap-4 p-5">
            <div>
              <h3 className="text-sm font-medium">系统负载、网络质量与容器 / 硬盘健康告警</h3>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                数值项填 <code>0</code> 关闭。当资源占用、探测丢包持续超阈值，或容器意外退出、物理盘 S.M.A.R.T. 寿命告警时推送通知。
              </p>
            </div>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {RESOURCE_INPUTS.map((field) => (
                <Field key={field.key} label={field.label} hint={field.hint}>
                  <Input type="number" min={0} max={field.max} className="tnum" value={val(field.key, field.def)} onChange={(e) => set(field.key, e.target.value)} placeholder={field.def} />
                </Field>
              ))}
            </div>
            <Field label="全局告警生效节点分组（留空表示全部节点分组）" hint="逗号分隔分组名；仅属于所选分组的节点会触发离线、流量、丢包与负载告警（点击下方胶囊快速切换）">
              <div className="space-y-2">
                <Input value={val("notify_groups")} onChange={(e) => set("notify_groups", e.target.value)} placeholder="留空 = 全部节点分组，如 主力线路,香港节点" />
                {knownGroups.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {knownGroups.map((grp) => {
                      const picked = activeGroups.some((x) => x.toLowerCase() === grp.toLowerCase())
                      return (
                        <button
                          key={grp}
                          type="button"
                          onClick={() => {
                            const next = picked ? activeGroups.filter((x) => x.toLowerCase() !== grp.toLowerCase()) : [...activeGroups, grp]
                            set("notify_groups", next.join(","))
                          }}
                          className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                            picked ? "border-primary/40 bg-primary/12 font-medium text-primary" : "border-border bg-muted/40 text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {picked ? "✓ " : "+ "}{grp}
                        </button>
                      )
                    })}
                    {val("notify_groups").trim() !== "" && (
                      <button type="button" onClick={() => set("notify_groups", "")} className="rounded-full px-2 py-0.5 text-[11px] text-muted-foreground underline hover:text-foreground">
                        清空（全部分组）
                      </button>
                    )}
                  </div>
                )}
              </div>
            </Field>

            <div className="grid gap-3 pt-1 sm:grid-cols-2">
              {CORE_SWITCHES.map((sw) => (
                <OptionRow key={sw.key} title={sw.title} hint={sw.hint} toggle>
                  <Switch checked={sw.defaultOn ? s[sw.key] !== "off" : s[sw.key] === "on"} onCheckedChange={(v) => set(sw.key, v ? "on" : "off")} />
                </OptionRow>
              ))}
            </div>

            <AdvancedFold variant="inline" title="安全审计、域名看门狗与宿主机深采事件开关" summary="控制 SSH 爆破/Root 登录、IP 黑名单 (RBL)、域名证书链、心跳看门狗与 PVE/ZFS/UPS 异常提醒">
              <div className="grid gap-3 sm:grid-cols-2">
                {ADVANCED_SWITCHES.map((sw) => (
                  <OptionRow key={sw.key} title={sw.title} hint={sw.hint} toggle>
                    <Switch checked={s[sw.key] !== "off"} onCheckedChange={(v) => set(sw.key, v ? "on" : "off")} />
                  </OptionRow>
                ))}
              </div>
            </AdvancedFold>

            <div><Button size="sm" onClick={saveThresholdRules}>保存负载与硬件规则</Button></div>
          </Card>

          <div className="space-y-3 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2 px-1">
              <span className="text-xs font-medium text-muted-foreground">全局默认兼容渠道（支持自定义消息模板，接收全站全类别事件）</span>
              <Button size="xs" variant="outline" disabled={testBusy} onClick={fireAllTests}>
                <Send className="size-3" /> {testBusy ? "发送中…" : "测试全部生效渠道"}
              </Button>
            </div>

            <LegacyChannelFold title="默认 Telegram（模板自定义）" ready={Boolean(s.notify_telegram_token_set) && val("notify_telegram_chat") !== ""}>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Bot Token" hint={maskHint("notify_telegram_token")}>
                  <Input type="password" autoComplete="off" placeholder={s.notify_telegram_token_set ? "••••••••" : "123456:ABC-DEF…"} value={val("notify_telegram_token")} onChange={(e) => set("notify_telegram_token", e.target.value)} />
                </Field>
                <Field label="Chat ID" hint="数字 ID，群组是负数；公开频道可填 @频道名">
                  <Input value={val("notify_telegram_chat")} onChange={(e) => set("notify_telegram_chat", e.target.value)} placeholder="-1001234567890" />
                </Field>
              </div>
              <Field label="消息模板" hint={`纯文本。占位符 ${PLACEHOLDER_GUIDE}`}>
                <textarea rows={3} className={TEXTAREA} value={val("notify_telegram_text")} onChange={(e) => set("notify_telegram_text", e.target.value)} />
              </Field>
              <TemplatePreview template={val("notify_telegram_text")} site={val("site_name") || "RustProbe"} />
              <div className="flex gap-2">
                <Button size="sm" onClick={() => save({ notify_telegram_chat: val("notify_telegram_chat"), notify_telegram_text: val("notify_telegram_text"), ...nonEmpty("notify_telegram_token") })}>
                  保存默认 Telegram
                </Button>
                {s.notify_telegram_token_set && (
                  <Button size="sm" variant="ghost" onClick={() => save({ notify_telegram_token: "", notify_telegram_chat: "" }, "已清除默认 Telegram")}>清除</Button>
                )}
              </div>
            </LegacyChannelFold>

            <LegacyChannelFold title="默认 Webhook（JSON 模板自定义）" ready={Boolean(s.notify_webhook_url_set)}>
              <Field label="URL" hint={maskHint("notify_webhook_url")}>
                <Input type="password" autoComplete="off" placeholder={s.notify_webhook_url_set ? "••••••••" : "https://…"} value={val("notify_webhook_url")} onChange={(e) => set("notify_webhook_url", e.target.value)} />
              </Field>
              <Field label="请求头" hint={`可选，一行一个。${s.notify_webhook_headers_set ? "已设置，留空不变" : ""}`}>
                <textarea rows={2} className={TEXTAREA} placeholder={s.notify_webhook_headers_set ? "••••••••" : "Authorization: Bearer xxx"} value={val("notify_webhook_headers")} onChange={(e) => set("notify_webhook_headers", e.target.value)} />
              </Field>
              <Field label="请求体" hint={`以 POST 发送，Content-Type 为 application/json。占位符 ${PLACEHOLDER_GUIDE}，须写在引号内`}>
                <textarea rows={4} className={TEXTAREA} value={val("notify_webhook_body")} onChange={(e) => set("notify_webhook_body", e.target.value)} />
              </Field>
              <TemplatePreview template={val("notify_webhook_body")} site={val("site_name") || "RustProbe"} json />
              <div className="flex gap-2">
                <Button size="sm" onClick={() => save({ notify_webhook_body: val("notify_webhook_body"), ...nonEmpty("notify_webhook_url", "notify_webhook_headers") })}>
                  保存默认 Webhook
                </Button>
                {s.notify_webhook_headers_set && (
                  <Button size="sm" variant="ghost" onClick={() => save({ notify_webhook_headers: "" }, "已清除请求头")}>清除请求头</Button>
                )}
                {s.notify_webhook_url_set && (
                  <Button size="sm" variant="ghost" onClick={() => save({ notify_webhook_url: "", notify_webhook_headers: "" }, "已清除默认 Webhook")}>清除</Button>
                )}
              </div>
            </LegacyChannelFold>
          </div>
        </>
      )}
    </div>
  )
}
