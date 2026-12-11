import { useCallback, useEffect, useRef, useState } from "react"
import { Copy, Download, KeyRound, Plus, ShieldCheck, Smartphone, Trash2, Upload } from "lucide-react"
import { toast } from "sonner"

import { AdvancedFold, Command, ConfirmDialog, copy, Field, SwitchRow } from "@/components/common"
import { ZoneInput } from "@/components/suggest"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { api, type ApiKeyItem, buildScriptableWidget, scriptableEndpoint } from "@/lib/api"
import { normalizePubkeyHex } from "@/lib/ed25519"
import { browserOffset, browserZone, hubZoneName, utcOffset } from "@/lib/format"
import { unresolvedOf, useSettings, zonesOf } from "@/lib/settings"

const ICON_BYTES = 20 * 1024

const decodedBytes = (url: string) => Math.floor(((url.length - url.indexOf(",") - 1) * 3) / 4)

function drawIcon(img: HTMLImageElement, side: number, background: string | null, type: string, quality?: number) {
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = side
  const context = canvas.getContext("2d")!
  if (background) {
    context.fillStyle = background
    context.fillRect(0, 0, side, side)
  }
  const w = img.naturalWidth || side
  const h = img.naturalHeight || side
  const scale = side / Math.max(w, h)
  context.drawImage(img, (side - w * scale) / 2, (side - h * scale) / 2, w * scale, h * scale)
  return canvas.toDataURL(type, quality)
}

async function siteIcons(file: File) {
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode().catch(() => {
      throw new Error("这张图片打不开，换一张 PNG、SVG 或 ICO 试试")
    })
    const favicon =
      file.type === "image/svg+xml" && file.size <= ICON_BYTES
        ? await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(String(reader.result))
            reader.onerror = () => reject(new Error("读取图片失败，请重新选择"))
            reader.readAsDataURL(file)
          })
        : drawIcon(img, 64, null, "image/png")
    let touch = drawIcon(img, 180, "#fff", "image/png")
    for (let quality = 0.9; decodedBytes(touch) > ICON_BYTES && quality > 0.3; quality -= 0.15) {
      touch = drawIcon(img, 180, "#fff", "image/jpeg", quality)
    }
    return { favicon, touch_icon: touch }
  } finally {
    URL.revokeObjectURL(url)
  }
}

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: "application/x-pem-file;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  document.body.append(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function OpsKeyManagerCard({
  pubkey,
  onChangePubkey,
  onSavePubkey,
}: {
  pubkey: string
  onChangePubkey: (v: string) => void
  onSavePubkey: (hex: string) => Promise<boolean>
}) {
  const [saving, setSaving] = useState(false)

  async function handleManualSave() {
    let hex = ""
    try {
      hex = normalizePubkeyHex(pubkey)
    } catch (e) {
      toast.error((e as Error).message)
      return
    }
    setSaving(true)
    try {
      onChangePubkey(hex)
      await onSavePubkey(hex)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="gap-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="size-4 text-muted-foreground" />
            <h3 className="text-sm font-medium">零信任安全轻运维公钥 (ops_pubkey)</h3>
            <Badge variant={pubkey.trim() ? "secondary" : "outline"}>
              {pubkey.trim() ? "已配置公钥" : "未配置"}
            </Badge>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            在管理员电脑的受保护目录运行 <code>monitor-agent ops-keygen ops-key.pem</code>，将输出的公钥填在下方。私钥文件由本机签名器使用。
          </p>
        </div>
      </div>

      <Field
        label="管理员 Ed25519 公钥"
        hint="64 位十六进制（或 43 位 Base64URL）。保存后，「节点 → 安装 Agent」对话框将自动附带 --admin-pubkey 参数。"
      >
        <Input
          spellCheck={false}
          className="font-mono text-xs"
          value={pubkey}
          onChange={(e) => onChangePubkey(e.target.value)}
          placeholder="例如：8f3a19c204b1e7d0...（64 位十六进制公钥）"
        />
      </Field>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={saving} onClick={handleManualSave}>
          保存运维公钥
        </Button>
        {pubkey.trim() && (
          <Button
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              onChangePubkey("")
              onSavePubkey("")
            }}
          >
            清除公钥
          </Button>
        )}
      </div>

    </Card>
  )
}

function ApiKeysCard({ site, onKeyIssued }: { site: string; onKeyIssued?: (key: string) => void }) {
  const [keys, setKeys] = useState<ApiKeyItem[] | null>(null)
  const [name, setName] = useState("")
  const [scopeMetrics, setScopeMetrics] = useState(true)
  const [scopeRead, setScopeRead] = useState(true)
  const [scopeWidget, setScopeWidget] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newlyCreated, setNewlyCreated] = useState<{ name: string; key: string; scopes: string } | null>(null)
  const [deleting, setDeleting] = useState<ApiKeyItem | null>(null)
  const [removing, setRemoving] = useState(false)

  const load = useCallback(() => {
    api<{ keys?: ApiKeyItem[] } | ApiKeyItem[]>("/api-keys")
      .then((res) => {
        setKeys(Array.isArray(res) ? res : (res.keys ?? []))
      })
      .catch(() => setKeys((prev) => prev ?? []))
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function createKey(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) return toast.error("请填写密钥用途名称，例如 Grafana")
    const scopes = [scopeMetrics && "metrics", scopeRead && "read", scopeWidget && "widget"].filter(Boolean).join(",")
    if (!scopes) return toast.error("请至少勾选一项访问权限")
    setCreating(true)
    try {
      const res = await api<{ id: number; name: string; prefix: string; scopes: string; key: string }>("/api-keys", {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), scopes }),
      })
      setNewlyCreated({ name: res.name, key: res.key, scopes: res.scopes })
      if (res.scopes.split(",").every((scope) => scope === "widget")) onKeyIssued?.(res.key)
      setName("")
      toast.success("只读 API 密钥已签发，请复制保存")
      load()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setCreating(false)
    }
  }

  async function removeKey() {
    if (!deleting) return
    setRemoving(true)
    try {
      await api(`/api-keys/${deleting.id}`, { method: "DELETE" })
      toast.success(`已吊销密钥「${deleting.name}」`)
      setDeleting(null)
      load()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setRemoving(false)
    }
  }

  const origin = site.replace(/\/$/, "")
  const u = (() => {
    try {
      return new URL(origin)
    } catch {
      return null
    }
  })()
  const scheme = u?.protocol === "http:" ? "http" : "https"
  const hostTarget = u?.host || "probe.example.com"

  const promSnippet = newlyCreated
    ? `scrape_configs:
  - job_name: "rustprobe"
    metrics_path: "/api/metrics"
    scheme: "${scheme}"
    authorization:
      credentials: "${newlyCreated.key}"
    static_configs:
      - targets: ["${hostTarget}"]`
    : ""

  const curlSnippet = newlyCreated
    ? `curl -fsSL -H "Authorization: Bearer ${newlyCreated.key}" ${origin}/api/v1/fleet`
    : ""

  return (
    <Card className="gap-4 p-5">
      <div>
        <div className="flex items-center gap-2">
          <KeyRound className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-medium">Prometheus 指标与只读 OpenAPI 密钥</h3>
          {keys && keys.length > 0 && (
            <Badge variant="secondary" className="tnum font-normal">
              {keys.length} 个有效密钥
            </Badge>
          )}
        </div>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          签发受限只读令牌 <code>lp_...</code>，供 Prometheus / VictoriaMetrics 抓取 <code>/api/metrics</code> 或供 Homepage / 外部面板读取 <code>/api/v1/fleet</code>。
        </p>
      </div>

      <form onSubmit={createKey} className="flex flex-wrap items-end gap-3 rounded-xl border bg-muted/20 p-3.5">
        <Field label="密钥备注名称" className="min-w-44 flex-1">
          <Input
            maxLength={40}
            className="bg-background"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：Prometheus / Grafana"
          />
        </Field>
        <div className="flex items-center gap-3 pb-2 text-xs">
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={scopeMetrics}
              onChange={(e) => setScopeMetrics(e.target.checked)}
              className="accent-primary"
            />
            <span>Prometheus (<code>metrics</code>)</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={scopeRead}
              onChange={(e) => setScopeRead(e.target.checked)}
              className="accent-primary"
            />
            <span>舰队 OpenAPI (<code>read</code>)</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={scopeWidget}
              onChange={(e) => setScopeWidget(e.target.checked)}
              className="accent-primary"
            />
            <span>小组件 (<code>widget</code>)</span>
          </label>
        </div>
        <Button type="submit" size="sm" className="h-9" disabled={creating}>
          <Plus className="size-4" /> {creating ? "签发中…" : "生成密钥"}
        </Button>
      </form>

      {newlyCreated && (
        <div className="space-y-3 rounded-xl border border-emerald-500/35 bg-emerald-500/5 p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-emerald-700 dark:text-emerald-300">
              新密钥「{newlyCreated.name}」已生成（仅显示此一次，数据库仅存哈希）：
            </span>
            <Button size="xs" variant="outline" onClick={() => copy(newlyCreated.key, "已复制 API 密钥")}>
              <Copy className="size-3" /> 复制令牌
            </Button>
          </div>
          <Command className="bg-background font-mono">{newlyCreated.key}</Command>

          {newlyCreated.scopes.includes("metrics") && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-muted-foreground">
                <span>prometheus.yml 抓取配置示例：</span>
                <button
                  type="button"
                  onClick={() => copy(promSnippet, "已复制 prometheus.yml 配置片段")}
                  className="text-foreground hover:underline"
                >
                  复制配置
                </button>
              </div>
              <Command className="bg-background">{promSnippet}</Command>
            </div>
          )}

          {newlyCreated.scopes.includes("read") && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-muted-foreground">
                <span>只读舰队 JSON OpenAPI 调用示例：</span>
                <button
                  type="button"
                  onClick={() => copy(curlSnippet, "已复制 curl 示例命令")}
                  className="text-foreground hover:underline"
                >
                  复制命令
                </button>
              </div>
              <Command className="bg-background">{curlSnippet}</Command>
            </div>
          )}
        </div>
      )}

      {keys && keys.length > 0 && (
        <div className="divide-y rounded-xl border bg-muted/15 px-3.5">
          {keys.map((k) => (
            <div key={k.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-sm">{k.name}</span>
                  <code className="tnum rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{k.prefix}…</code>
                  {k.scopes.split(",").filter(Boolean).map((sc) => (
                    <Badge key={sc} variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
                      {sc}
                    </Badge>
                  ))}
                </div>
                <div className="tnum text-muted-foreground">
                  创建于 {new Date(k.created_at * 1000).toLocaleString("zh-CN")}
                  {" · "}
                  {k.last_used_at ? `最近调用 ${new Date(k.last_used_at * 1000).toLocaleString("zh-CN")}` : "尚未调用"}
                </div>
              </div>
              <Button
                size="icon"
                variant="ghost"
                title="吊销此密钥"
                aria-label="吊销此密钥"
                onClick={() => setDeleting(k)}
              >
                <Trash2 className="size-4 text-destructive" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {deleting && (
        <ConfirmDialog
          title={`吊销 API 密钥「${deleting.name}」？`}
          description="吊销后使用该密钥抓取 /api/metrics 或 /api/v1/fleet 的外部服务将立即收到 401 拒绝。"
          confirmLabel="确认吊销"
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={removeKey}
        />
      )}
    </Card>
  )
}

function ScriptableWidgetFold({ site, initialKey }: { site: string; initialKey: string }) {
  const origin = site.replace(/\/$/, "")
  const [apiKey, setApiKey] = useState(initialKey)
  const code = buildScriptableWidget(origin, apiKey)
  const endpointUrl = scriptableEndpoint(origin)

  return (
    <AdvancedFold
      title="iOS 桌面小组件 (Scriptable 脚本一键复制)"
      summary="在 iPhone / iPad 的 Scriptable App 中粘贴此脚本，即可将舰队在线率与实时负载添加到桌面小组件"
      badge={<Badge variant="outline" className="font-normal">iOS / iPadOS</Badge>}
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <Field
            label="填入小组件密钥 (lp_...)"
            hint="在上方签发仅勾选 widget 的令牌。脚本会在本机嵌入站点地址和密钥。"
            className="min-w-56 flex-1"
          >
            <Input
              spellCheck={false}
              className="font-mono text-xs"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="lp_..."
            />
          </Field>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Smartphone className="size-3.5 shrink-0" />
            <span>打开 iOS Scriptable → 右上角 <code>+</code> → 粘贴以下完整代码 → 桌面长按添加 Scriptable 小组件。</span>
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="xs" onClick={() => copy(code, "已复制完整 iOS Scriptable 小组件脚本")}>
              <Copy className="size-3" /> 一键复制脚本
            </Button>
            <Button
              size="xs"
              variant="outline"
              onClick={() => downloadTextFile("rustprobe-scriptable.js", code)}
            >
              <Download className="size-3" /> 下载 .js
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => copy(endpointUrl, "已复制 /api/v1/scriptable.js 直链")}
            >
              复制无密钥模板链接
            </Button>
          </div>
        </div>

        <Command className="max-h-60">{code}</Command>
      </div>
    </AdvancedFold>
  )
}

export function SettingsTab({ site, onSaved }: { site: string; onSaved: () => void }) {
  const { s, set, save } = useSettings()
  const [issuedWidgetKey, setIssuedWidgetKey] = useState("")
  const iconPicker = useRef<HTMLInputElement>(null)
  if (!s) return null
  const cdnOnly = s.origin_cdn_only === "on"
  const proxyIpSecretConfigured = s.proxy_ip_secret_configured === true
  const hubOffset = Number(s.timezone_offset ?? 0)
  const here = hubZoneName(browserZone(), zonesOf(s))
  const offZone = hubOffset !== browserOffset()

  const saveIcons = (icons: { favicon: string; touch_icon: string }, done: string) =>
    save(icons, done).then((ok) => {
      const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
      if (ok && link) link.href = `/admin/favicon.svg?${Date.now()}`
    })

  return (
    <div className="space-y-4">
      <Card className="gap-4 p-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="站点名称">
            <Input
              value={String(s.site_name ?? "")}
              onChange={(e) => set("site_name", e.target.value)}
              placeholder="RustProbe"
            />
          </Field>
          <Field
            label="站点主域名 (site_url)"
            hint="例如 https://probe.example.com；用于安装脚本、Passkey / OIDC 安全源绑定与 RSS 链接"
          >
            <Input
              spellCheck={false}
              value={String(s.site_url ?? "")}
              onChange={(e) => set("site_url", e.target.value)}
              placeholder="https://probe.example.com"
            />
          </Field>
          <Field
            label="历史数据保留天数"
            hint="1–365 天，超出的自动清理，累计流量不受影响"
            helpWidth="max-w-66 min-[408px]:max-w-94"
            help={
              <>
                <p>
                  默认 <span className="whitespace-nowrap">30 天</span>，能看约一个月的历史。
                </p>
                <p>
                  最近 <span className="whitespace-nowrap">7 天</span>
                  {"按分钟保存，更早的按小时保存：超过一周的图表上，两者画出来几乎一样，按小时存只占几十分之一的空间。"}
                </p>
                <p>
                  上限 <span className="whitespace-nowrap">365 天</span>。
                </p>
              </>
            }
          >
            <Input
              type="number"
              className="tnum"
              value={String(s.retention_days ?? "")}
              onChange={(e) => set("retention_days", e.target.value)}
              placeholder="30"
            />
          </Field>
          <Field label="站点图标" hint="标签页、书签和手机主屏幕上的图标，选好即生效，换主题也保留">
            <div className="flex items-center gap-2">
              {!s.favicon && <span className="text-sm text-muted-foreground">默认</span>}
              <div className="flex size-9 shrink-0 items-center justify-center rounded-md border">
                <img src={String(s.favicon || "/favicon.svg?theme")} alt="站点图标" className="size-6 object-contain" />
              </div>
              <Button size="sm" variant="outline" onClick={() => iconPicker.current?.click()}>
                <Upload /> 选择图标
              </Button>
              {s.favicon && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => saveIcons({ favicon: "", touch_icon: "" }, "已换回主题自带的图标")}
                >
                  用主题自带的
                </Button>
              )}
              <input
                ref={iconPicker}
                type="file"
                accept="image/png,image/x-icon,image/svg+xml,image/webp,image/jpeg,image/gif,.ico"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ""
                  if (!file) return
                  siteIcons(file).then(
                    (icons) => saveIcons(icons, "站点图标已更新"),
                    (err: Error) => toast.error(err.message),
                  )
                }}
              />
            </div>
          </Field>
          <Field label="时区" hint={`今日流量、到期汇总和通知时间按它算，当前 ${utcOffset(hubOffset)}`}>
            <ZoneInput
              zones={zonesOf(s)}
              empty={`跟随系统（${String(s.timezone_system || "名称未知")}）`}
              value={String(s.timezone ?? "")}
              onChange={(v) => set("timezone", v)}
            />
            {unresolvedOf(s).includes(String(s.timezone ?? "")) && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                {String(s.timezone)} 在 hub 所在机器上找不到，现按系统时区计算；装上 tzdata 即恢复
              </p>
            )}
            {offZone && (
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-amber-600 dark:text-amber-400">
                <span>
                  hub 按 {utcOffset(hubOffset)} 计日期，这台浏览器是 {utcOffset(browserOffset())}
                </span>
                {here && s.timezone !== here && (
                  <Button size="xs" variant="outline" onClick={() => set("timezone", here)}>
                    改用 {here}
                  </Button>
                )}
              </p>
            )}
          </Field>
          <Field
            label="GitHub 代理"
            hint="留空直连，只在 hub 拉不到 GitHub Release 时填"
            helpWidth="max-w-58 min-[376px]:max-w-86"
            help={<p>agent 有签名校验，主题包没有，只填信得过的镜像。</p>}
          >
            <Input
              value={String(s.github_proxy ?? "")}
              onChange={(e) => set("github_proxy", e.target.value)}
              placeholder="https://ghfast.top"
            />
          </Field>
        </div>
        <div className="space-y-4">
          <SwitchRow
            label="开放公开状态页"
            hint="关闭后所有页面需登录"
            checked={s.public_page !== "off"}
            onChange={(v) => set("public_page", v ? "on" : "off")}
          />
          <SwitchRow
            label="信任已签名的代理客户端地址"
            hint={proxyIpSecretConfigured ? "代理签名密钥已配置" : "未配置签名密钥时始终使用连接对端地址"}
            extra={
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span>当前用于登录和订阅限额的地址</span>
                <code className="rounded-md border bg-muted/50 px-1.5 py-0.5 font-mono text-foreground select-all">
                  {String(s.your_address ?? "未知")}
                </code>
              </p>
            }
            helpWidth="max-w-62 min-[392px]:max-w-90 min-[440px]:max-w-104"
            help={
              <>
                <p>先在 Hub 服务环境设置 MONITOR_TRUSTED_PROXY_SECRET，长度至少 32 字节。代理需从可信边界取得客户端 IP，并生成该地址的 HMAC-SHA256 签名。</p>
                <p>可用 openssl rand -hex 32 生成密钥。代理发送单值 X-RustProbe-Client-IP 和 X-RustProbe-Client-IP-Signature（兼容旧版 X-Lee-Probe-*），签名内容为 rustprobe-client-ip-v1: 后接规范化 IP，密钥使用环境变量的原始文本。</p>
                <p>Hub 仅接受有效签名。缺少签名、签名错误或重复头时按 TCP 连接对端限流。</p>
              </>
            }
            checked={cdnOnly}
            onChange={(v) => set("origin_cdn_only", v ? "on" : "off")}
          />
        </div>
        <div>
          <Button
            size="sm"
            onClick={() =>
              save({
                site_name: String(s.site_name ?? ""),
                site_url: String(s.site_url ?? "").trim(),
                retention_days: String(s.retention_days || "30"),
                github_proxy: String(s.github_proxy ?? ""),
                timezone: String(s.timezone ?? "").trim(),
                origin_cdn_only: s.origin_cdn_only === "on" ? "on" : "off",
                public_page: s.public_page === "off" ? "off" : "on",
              }).then((ok) => ok && onSaved())
            }
          >
            保存站点设置
          </Button>
        </div>
      </Card>

      <OpsKeyManagerCard
        pubkey={String(s.ops_pubkey ?? "")}
        onChangePubkey={(v) => set("ops_pubkey", v)}
        onSavePubkey={(hex) => save({ ops_pubkey: hex }, hex ? "零信任运维公钥已保存" : "已清除零信任运维公钥")}
      />

      <ApiKeysCard
        site={String(s.site_url || site || location.origin)}
        onKeyIssued={setIssuedWidgetKey}
      />

      <AdvancedFold
        title="公网 IP 黑名单自动巡检 (RBL)"
        summary="由 Hub 低频自动校验各公开节点 IPv4 是否被主流反垃圾邮件与反欺诈黑名单收录"
        badge={
          <Badge variant={s.rbl_enable === "on" ? "secondary" : "outline"} className="font-normal">
            {s.rbl_enable === "on" ? "已开启" : "未开启"}
          </Badge>
        }
      >
        <SwitchRow
          label="启用全站节点 IP 定期 RBL 信誉巡检 (rbl_enable)"
          hint="开启后定期对公网节点执行 DNSBL 查询，命中黑名单时在节点详情展示并触发 RBL 告警通知"
          checked={s.rbl_enable === "on"}
          onChange={(v) => {
            const val = v ? "on" : "off"
            set("rbl_enable", val)
            save({ rbl_enable: val }, v ? "已开启全局 RBL 自动巡检" : "已关闭全局 RBL 自动巡检")
          }}
        />
      </AdvancedFold>

      <ScriptableWidgetFold
        key={issuedWidgetKey || "default"}
        site={String(s.site_url || site || location.origin)}
        initialKey={issuedWidgetKey}
      />
    </div>
  )
}
