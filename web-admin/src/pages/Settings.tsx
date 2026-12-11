import { useRef, useState } from "react"
import { Upload } from "lucide-react"
import { toast } from "sonner"
import { AdvancedFold, Field, SwitchRow } from "@/components/common"
import { ZoneInput } from "@/components/suggest"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { browserOffset, browserZone, hubZoneName, utcOffset } from "@/lib/format"
import { unresolvedOf, useSettings, zonesOf } from "@/lib/settings"
import { OpsPubkeyCard, ReadonlyApiKeysCard, ScriptableWidgetFold } from "@/pages/settings/IntegrationsCards"

const MAX_ICON_BYTES = 20 * 1024

const b64Bytes = (dataUrl: string) => Math.floor(((dataUrl.length - dataUrl.indexOf(",") - 1) * 3) / 4)

function rasterizeIcon(img: HTMLImageElement, size: number, fill: string | null, mime: string, quality?: number) {
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = size
  const ctx = canvas.getContext("2d")!
  if (fill) {
    ctx.fillStyle = fill
    ctx.fillRect(0, 0, size, size)
  }
  const w = img.naturalWidth || size
  const h = img.naturalHeight || size
  const k = size / Math.max(w, h)
  ctx.drawImage(img, (size - w * k) / 2, (size - h * k) / 2, w * k, h * k)
  return canvas.toDataURL(mime, quality)
}

async function encodeSiteIcons(file: File) {
  const objectUrl = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = objectUrl
    await img.decode().catch(() => {
      throw new Error("这张图片打不开，换一张 PNG、SVG 或 ICO 试试")
    })
    const favicon =
      file.type === "image/svg+xml" && file.size <= MAX_ICON_BYTES
        ? await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(String(reader.result))
            reader.onerror = () => reject(new Error("读取图片失败，请重新选择"))
            reader.readAsDataURL(file)
          })
        : rasterizeIcon(img, 64, null, "image/png")

    let touch = rasterizeIcon(img, 180, "#fff", "image/png")
    for (let q = 0.9; b64Bytes(touch) > MAX_ICON_BYTES && q > 0.3; q -= 0.15) {
      touch = rasterizeIcon(img, 180, "#fff", "image/jpeg", q)
    }
    return { favicon, touch_icon: touch }
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

export function SettingsTab({ site, onSaved }: { site: string; onSaved: () => void }) {
  const { s, set, save } = useSettings()
  const [widgetKey, setWidgetKey] = useState("")
  const fileRef = useRef<HTMLInputElement>(null)
  if (!s) return null

  const proxyTrusted = s.origin_cdn_only === "on"
  const hasProxySecret = s.proxy_ip_secret_configured === true
  const hubUtcSec = Number(s.timezone_offset ?? 0)
  const localZone = hubZoneName(browserZone(), zonesOf(s))
  const zoneMismatch = hubUtcSec !== browserOffset()
  const effectiveSite = String(s.site_url || site || location.origin)

  const commitIcons = (icons: { favicon: string; touch_icon: string }, notice: string) =>
    save(icons, notice).then((ok) => {
      const el = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
      if (ok && el) el.href = `/admin/favicon.svg?${Date.now()}`
    })

  return (
    <div className="space-y-4">
      <Card className="gap-4 p-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="站点名称">
            <Input value={String(s.site_name ?? "")} onChange={(e) => set("site_name", e.target.value)} placeholder="RustProbe" />
          </Field>
          <Field label="站点主域名 (site_url)" hint="例如 https://probe.example.com；用于安装脚本、Passkey / OIDC 安全源绑定与 RSS 链接">
            <Input spellCheck={false} value={String(s.site_url ?? "")} onChange={(e) => set("site_url", e.target.value)} placeholder="https://probe.example.com" />
          </Field>
          <Field
            label="历史数据保留天数"
            hint="1–365 天，超出的自动清理，累计流量不受影响"
            helpWidth="max-w-66 min-[408px]:max-w-94"
            help={
              <>
                <p>默认 <span className="whitespace-nowrap">30 天</span>，能看约一个月的历史。</p>
                <p>最近 <span className="whitespace-nowrap">7 天</span>按分钟保存，更早的按小时保存：超过一周的图表上，两者画出来几乎一样，按小时存只占几十分之一的空间。</p>
                <p>上限 <span className="whitespace-nowrap">365 天</span>。</p>
              </>
            }
          >
            <Input type="number" className="tnum" value={String(s.retention_days ?? "")} onChange={(e) => set("retention_days", e.target.value)} placeholder="30" />
          </Field>

          <Field label="站点图标" hint="标签页、书签和手机主屏幕上的图标，选好即生效，换主题也保留">
            <div className="flex items-center gap-2">
              {!s.favicon && <span className="text-sm text-muted-foreground">默认</span>}
              <div className="flex size-9 shrink-0 items-center justify-center rounded-md border">
                <img src={String(s.favicon || "/favicon.svg?theme")} alt="站点图标" className="size-6 object-contain" />
              </div>
              <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()}>
                <Upload /> 选择图标
              </Button>
              {s.favicon && (
                <Button size="sm" variant="ghost" onClick={() => void commitIcons({ favicon: "", touch_icon: "" }, "已换回主题自带的图标")}>
                  用主题自带的
                </Button>
              )}
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/x-icon,image/svg+xml,image/webp,image/jpeg,image/gif,.ico"
                className="hidden"
                onChange={(ev) => {
                  const file = ev.target.files?.[0]
                  ev.target.value = ""
                  if (!file) return
                  void encodeSiteIcons(file).then(
                    (icons) => commitIcons(icons, "站点图标已更新"),
                    (err: Error) => toast.error(err.message),
                  )
                }}
              />
            </div>
          </Field>

          <Field label="时区" hint={`今日流量、到期汇总和通知时间按它算，当前 ${utcOffset(hubUtcSec)}`}>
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
            {zoneMismatch && (
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-amber-600 dark:text-amber-400">
                <span>hub 按 {utcOffset(hubUtcSec)} 计日期，这台浏览器是 {utcOffset(browserOffset())}</span>
                {localZone && s.timezone !== localZone && (
                  <Button size="xs" variant="outline" onClick={() => set("timezone", localZone)}>
                    改用 {localZone}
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
            <Input value={String(s.github_proxy ?? "")} onChange={(e) => set("github_proxy", e.target.value)} placeholder="https://ghfast.top" />
          </Field>
        </div>

        <div className="space-y-4">
          <SwitchRow
            label="开放公开状态页"
            hint="关闭后所有页面需登录"
            checked={s.public_page !== "off"}
            onChange={(on) => set("public_page", on ? "on" : "off")}
          />
          <SwitchRow
            label="信任已签名的代理客户端地址"
            hint={hasProxySecret ? "代理签名密钥已配置" : "未配置签名密钥时始终使用连接对端地址"}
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
            checked={proxyTrusted}
            onChange={(on) => set("origin_cdn_only", on ? "on" : "off")}
          />
        </div>

        <div>
          <Button
            size="sm"
            onClick={() =>
              void save({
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

      <OpsPubkeyCard
        pubkey={String(s.ops_pubkey ?? "")}
        onChangePubkey={(v) => set("ops_pubkey", v)}
        onSavePubkey={(hex) => save({ ops_pubkey: hex }, hex ? "零信任运维公钥已保存" : "已清除零信任运维公钥")}
      />

      <ReadonlyApiKeysCard site={effectiveSite} onKeyIssued={setWidgetKey} />

      <AdvancedFold
        title="公网 IP 黑名单自动巡检 (RBL)"
        summary="由 Hub 低频自动校验各公开节点 IPv4 是否被主流反垃圾邮件与反欺诈黑名单收录"
        badge={<Badge variant={s.rbl_enable === "on" ? "secondary" : "outline"} className="font-normal">{s.rbl_enable === "on" ? "已开启" : "未开启"}</Badge>}
      >
        <SwitchRow
          label="启用全站节点 IP 定期 RBL 信誉巡检 (rbl_enable)"
          hint="开启后定期对公网节点执行 DNSBL 查询，命中黑名单时在节点详情展示并触发 RBL 告警通知"
          checked={s.rbl_enable === "on"}
          onChange={(on) => {
            const val = on ? "on" : "off"
            set("rbl_enable", val)
            void save({ rbl_enable: val }, on ? "已开启全局 RBL 自动巡检" : "已关闭全局 RBL 自动巡检")
          }}
        />
      </AdvancedFold>

      <ScriptableWidgetFold key={widgetKey || "default"} site={effectiveSite} initialKey={widgetKey} />
    </div>
  )
}
