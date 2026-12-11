import { useCallback, useEffect, useState } from "react"
import { Copy, Download, KeyRound, Plus, ShieldCheck, Smartphone, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { AdvancedFold, Command, ConfirmDialog, copy, Field } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { api, buildScriptableWidget, scriptableEndpoint, type ApiKeyItem } from "@/lib/api"
import { normalizePubkeyHex } from "@/lib/ed25519"

function saveAsFile(filename: string, body: string) {
  const blob = new Blob([body], { type: "application/x-pem-file;charset=utf-8" })
  const href = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = href
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(href)
}

export function OpsPubkeyCard({
  pubkey,
  onChangePubkey,
  onSavePubkey,
}: {
  pubkey: string
  onChangePubkey: (v: string) => void
  onSavePubkey: (hex: string) => Promise<boolean>
}) {
  const [saving, setSaving] = useState(false)

  async function saveKey() {
    let normalized = ""
    try {
      normalized = normalizePubkeyHex(pubkey)
    } catch (err) {
      toast.error((err as Error).message)
      return
    }
    setSaving(true)
    try {
      onChangePubkey(normalized)
      await onSavePubkey(normalized)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="gap-4 p-5">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-medium">零信任安全轻运维公钥 (ops_pubkey)</h3>
          <Badge variant={pubkey.trim() ? "secondary" : "outline"}>{pubkey.trim() ? "已配置公钥" : "未配置"}</Badge>
        </div>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          在管理员电脑的受保护目录运行 <code>monitor-agent ops-keygen ops-key.pem</code>，将输出的公钥填在下方。私钥文件由本机签名器使用。
        </p>
      </div>
      <Field label="管理员 Ed25519 公钥" hint="64 位十六进制（或 43 位 Base64URL）。保存后，「节点 → 安装 Agent」对话框将自动附带 --admin-pubkey 参数。">
        <Input
          spellCheck={false}
          className="font-mono text-xs"
          value={pubkey}
          onChange={(ev) => onChangePubkey(ev.target.value)}
          placeholder="例如：8f3a19c204b1e7d0...（64 位十六进制公钥）"
        />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={saving} onClick={() => void saveKey()}>
          保存运维公钥
        </Button>
        {pubkey.trim() && (
          <Button
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              onChangePubkey("")
              void onSavePubkey("")
            }}
          >
            清除公钥
          </Button>
        )}
      </div>
    </Card>
  )
}

export function ReadonlyApiKeysCard({ site, onKeyIssued }: { site: string; onKeyIssued?: (key: string) => void }) {
  const [keys, setKeys] = useState<ApiKeyItem[] | null>(null)
  const [label, setLabel] = useState("")
  const [scopes, setScopes] = useState({ metrics: true, read: true, widget: false })
  const [busy, setBusy] = useState(false)
  const [issued, setIssued] = useState<{ name: string; key: string; scopes: string } | null>(null)
  const [pendingDelete, setPendingDelete] = useState<ApiKeyItem | null>(null)
  const [revoking, setRevoking] = useState(false)

  const refresh = useCallback(() => {
    void api<{ keys?: ApiKeyItem[] } | ApiKeyItem[]>("/api-keys")
      .then((res) => setKeys(Array.isArray(res) ? res : (res.keys ?? [])))
      .catch(() => setKeys((prev) => prev ?? []))
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  async function issueKey(ev: React.FormEvent) {
    ev.preventDefault()
    if (!label.trim()) return toast.error("请填写密钥用途名称，例如 Grafana")
    const picked = (["metrics", "read", "widget"] as const).filter((k) => scopes[k]).join(",")
    if (!picked) return toast.error("请至少勾选一项访问权限")
    setBusy(true)
    try {
      const created = await api<{ id: number; name: string; prefix: string; scopes: string; key: string }>("/api-keys", {
        method: "POST",
        body: JSON.stringify({ name: label.trim(), scopes: picked }),
      })
      setIssued({ name: created.name, key: created.key, scopes: created.scopes })
      if (created.scopes.split(",").every((s) => s === "widget")) onKeyIssued?.(created.key)
      setLabel("")
      toast.success("只读 API 密钥已签发，请复制保存")
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function confirmRevoke() {
    if (!pendingDelete) return
    setRevoking(true)
    try {
      await api(`/api-keys/${pendingDelete.id}`, { method: "DELETE" })
      toast.success(`已吊销密钥「${pendingDelete.name}」`)
      setPendingDelete(null)
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setRevoking(false)
    }
  }

  const origin = site.replace(/\/$/, "")
  let scheme = "https"
  let targetHost = "probe.example.com"
  try {
    const parsed = new URL(origin)
    scheme = parsed.protocol === "http:" ? "http" : "https"
    targetHost = parsed.host || targetHost
  } catch {}

  const promYaml = issued
    ? `scrape_configs:\n  - job_name: "rustprobe"\n    metrics_path: "/api/metrics"\n    scheme: "${scheme}"\n    authorization:\n      credentials: "${issued.key}"\n    static_configs:\n      - targets: ["${targetHost}"]`
    : ""
  const fleetCurl = issued ? `curl -fsSL -H "Authorization: Bearer ${issued.key}" ${origin}/api/v1/fleet` : ""

  const scopeOptions: readonly [keyof typeof scopes, string, string][] = [
    ["metrics", "Prometheus", "metrics"],
    ["read", "舰队 OpenAPI", "read"],
    ["widget", "小组件", "widget"],
  ]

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

      <form onSubmit={(ev) => void issueKey(ev)} className="flex flex-wrap items-end gap-3 rounded-xl border bg-muted/20 p-3.5">
        <Field label="密钥备注名称" className="min-w-44 flex-1">
          <Input maxLength={40} className="bg-background" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="例如：Prometheus / Grafana" />
        </Field>
        <div className="flex items-center gap-3 pb-2 text-xs">
          {scopeOptions.map(([key, title, code]) => (
            <label key={key} className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={scopes[key]}
                onChange={(e) => setScopes((prev) => ({ ...prev, [key]: e.target.checked }))}
                className="accent-primary"
              />
              <span>
                {title} (<code>{code}</code>)
              </span>
            </label>
          ))}
        </div>
        <Button type="submit" size="sm" className="h-9" disabled={busy}>
          <Plus className="size-4" /> {busy ? "签发中…" : "生成密钥"}
        </Button>
      </form>

      {issued && (
        <div className="space-y-3 rounded-xl border border-emerald-500/35 bg-emerald-500/5 p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-emerald-700 dark:text-emerald-300">
              新密钥「{issued.name}」已生成（仅显示此一次，数据库仅存哈希）：
            </span>
            <Button size="xs" variant="outline" onClick={() => copy(issued.key, "已复制 API 密钥")}>
              <Copy className="size-3" /> 复制令牌
            </Button>
          </div>
          <Command className="bg-background font-mono">{issued.key}</Command>
          {issued.scopes.includes("metrics") && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-muted-foreground">
                <span>prometheus.yml 抓取配置示例：</span>
                <button type="button" onClick={() => copy(promYaml, "已复制 prometheus.yml 配置片段")} className="text-foreground hover:underline">
                  复制配置
                </button>
              </div>
              <Command className="bg-background">{promYaml}</Command>
            </div>
          )}
          {issued.scopes.includes("read") && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-muted-foreground">
                <span>只读舰队 JSON OpenAPI 调用示例：</span>
                <button type="button" onClick={() => copy(fleetCurl, "已复制 curl 示例命令")} className="text-foreground hover:underline">
                  复制命令
                </button>
              </div>
              <Command className="bg-background">{fleetCurl}</Command>
            </div>
          )}
        </div>
      )}

      {keys && keys.length > 0 && (
        <div className="divide-y rounded-xl border bg-muted/15 px-3.5">
          {keys.map((item) => (
            <div key={item.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{item.name}</span>
                  <code className="tnum rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{item.prefix}…</code>
                  {item.scopes.split(",").filter(Boolean).map((sc) => (
                    <Badge key={sc} variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
                      {sc}
                    </Badge>
                  ))}
                </div>
                <div className="tnum text-muted-foreground">
                  创建于 {new Date(item.created_at * 1000).toLocaleString("zh-CN")} ·{" "}
                  {item.last_used_at ? `最近调用 ${new Date(item.last_used_at * 1000).toLocaleString("zh-CN")}` : "尚未调用"}
                </div>
              </div>
              <Button size="icon" variant="ghost" title="吊销此密钥" aria-label="吊销此密钥" onClick={() => setPendingDelete(item)}>
                <Trash2 className="size-4 text-destructive" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {pendingDelete && (
        <ConfirmDialog
          title={`吊销 API 密钥「${pendingDelete.name}」？`}
          description="吊销后使用该密钥抓取 /api/metrics 或 /api/v1/fleet 的外部服务将立即收到 401 拒绝。"
          confirmLabel="确认吊销"
          busy={revoking}
          onClose={() => setPendingDelete(null)}
          onConfirm={() => void confirmRevoke()}
        />
      )}
    </Card>
  )
}

export function ScriptableWidgetFold({ site, initialKey }: { site: string; initialKey: string }) {
  const origin = site.replace(/\/$/, "")
  const [token, setToken] = useState(initialKey)
  const script = buildScriptableWidget(origin, token)
  const templateUrl = scriptableEndpoint(origin)

  return (
    <AdvancedFold
      title="iOS 桌面小组件 (Scriptable 脚本一键复制)"
      summary="在 iPhone / iPad 的 Scriptable App 中粘贴此脚本，即可将舰队在线率与实时负载添加到桌面小组件"
      badge={<Badge variant="outline" className="font-normal">iOS / iPadOS</Badge>}
    >
      <div className="space-y-3">
        <Field label="填入小组件密钥 (lp_...)" hint="在上方签发仅勾选 widget 的令牌。脚本会在本机嵌入站点地址和密钥。" className="min-w-56">
          <Input spellCheck={false} className="font-mono text-xs" value={token} onChange={(e) => setToken(e.target.value)} placeholder="lp_..." />
        </Field>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Smartphone className="size-3.5 shrink-0" />
            <span>打开 iOS Scriptable → 右上角 <code>+</code> → 粘贴以下完整代码 → 桌面长按添加 Scriptable 小组件。</span>
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="xs" onClick={() => copy(script, "已复制完整 iOS Scriptable 小组件脚本")}>
              <Copy className="size-3" /> 一键复制脚本
            </Button>
            <Button size="xs" variant="outline" onClick={() => saveAsFile("rustprobe-scriptable.js", script)}>
              <Download className="size-3" /> 下载 .js
            </Button>
            <Button size="xs" variant="ghost" onClick={() => copy(templateUrl, "已复制 /api/v1/scriptable.js 直链")}>
              复制无密钥模板链接
            </Button>
          </div>
        </div>
        <Command className="max-h-60">{script}</Command>
      </div>
    </AdvancedFold>
  )
}
