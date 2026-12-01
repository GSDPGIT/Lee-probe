import { useCallback, useEffect, useMemo, useState } from "react"
import { Copy, Fingerprint, KeyRound, Plus, ShieldAlert, ShieldCheck, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog, copy, Field } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { api, type PasskeyItem } from "@/lib/api"
import { encodeQr, qrSvgPath } from "@/lib/qr"
import { useSettings } from "@/lib/settings"
import { defaultPasskeyName, passkeySupported, registerDevicePasskey } from "@/lib/webauthn"

type Session = { id: string; current: boolean; created_at: number }

function useSessions() {
  const [rows, setRows] = useState<Session[] | null>(null)
  const load = useCallback(
    () =>
      api<Session[]>("/sessions")
        .then(setRows)
        .catch((e: Error) => {
          toast.error(e.message)
          setRows((prev) => prev ?? [])
        }),
    [],
  )
  useEffect(() => {
    load()
  }, [load])
  return { rows, load }
}

function Sessions({ rows, reload }: { rows: Session[]; reload: () => void }) {
  const [busy, setBusy] = useState("")

  async function remove(id: string) {
    setBusy(id)
    try {
      await api(`/sessions/${id}`, { method: "DELETE" })
      toast.success("已删除会话")
      reload()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy("")
    }
  }

  return (
    <Card className="gap-4 p-5">
      <div>
        <h3 className="text-sm font-medium">登录会话</h3>
        <p className="mt-1 text-xs text-muted-foreground">每次登录一条，14 天后过期。删除后该设备下一次请求就被登出。</p>
      </div>
      <div className="divide-y">
        {rows.map((s) => (
          <div key={s.id} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
            <div className="flex min-w-0 items-center gap-2 text-sm">
              <span className="tnum">{new Date(s.created_at * 1000).toLocaleString("zh-CN")}</span>
              {s.current && <Badge variant="secondary">当前设备</Badge>}
            </div>
            {!s.current && (
              <Button
                size="icon"
                variant="ghost"
                title="删除会话"
                aria-label="删除会话"
                disabled={!!busy}
                onClick={() => remove(s.id)}
              >
                <Trash2 />
              </Button>
            )}
          </div>
        ))}
      </div>
    </Card>
  )
}

function QrCodeBox({ value }: { value: string }) {
  const svg = useMemo(() => {
    try {
      return qrSvgPath(encodeQr(value), 2)
    } catch {
      return null
    }
  }, [value])

  if (!svg) return null
  return (
    <div className="inline-flex shrink-0 rounded-xl border bg-white p-2.5 shadow-xs">
      <svg
        viewBox={`0 0 ${svg.size} ${svg.size}`}
        className="size-40 text-black"
        shapeRendering="crispEdges"
        role="img"
        aria-label="两步验证扫码二维码"
      >
        <rect width={svg.size} height={svg.size} fill="#ffffff" />
        <path d={svg.d} fill="#000000" />
      </svg>
    </div>
  )
}

function PasskeysCard({ onChanged }: { onChanged: () => void }) {
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([])
  const [name, setName] = useState(defaultPasskeyName)
  const [adding, setAdding] = useState(false)
  const [deleting, setDeleting] = useState<PasskeyItem | null>(null)
  const [removing, setRemoving] = useState(false)
  const supported = passkeySupported()

  const load = useCallback(() => {
    api<{ passkeys: PasskeyItem[] }>("/auth/passkeys")
      .then((d) => setPasskeys(Array.isArray(d.passkeys) ? d.passkeys : []))
      .catch(() => {})
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function addPasskey(e: React.FormEvent) {
    e.preventDefault()
    setAdding(true)
    try {
      await registerDevicePasskey(name)
      toast.success("Passkey 已绑定，下次可直接面容或指纹登录")
      load()
      onChanged()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setAdding(false)
    }
  }

  async function confirmDelete() {
    if (!deleting) return
    setRemoving(true)
    try {
      await api(`/auth/passkeys/${deleting.id}`, { method: "DELETE" })
      toast.success(`已移除通行密钥「${deleting.name}」`)
      setDeleting(null)
      load()
      onChanged()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setRemoving(false)
    }
  }

  return (
    <Card className="gap-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium">Passkey 通行密钥（WebAuthn）</h3>
            <Badge variant={passkeys.length > 0 ? "secondary" : "outline"}>
              {passkeys.length > 0 ? `已绑定 ${passkeys.length} 把` : "未绑定"}
            </Badge>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            使用系统内置的 Windows Hello、Touch ID、Face ID、iCloud 钥匙串或硬件安全密钥无密码防钓鱼登录。
          </p>
        </div>
      </div>

      {passkeys.length > 0 && (
        <div className="divide-y rounded-lg border bg-muted/20 px-3.5">
          {passkeys.map((pk) => (
            <div key={pk.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2 font-medium">
                  <Fingerprint className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate">{pk.name}</span>
                </div>
                <div className="tnum text-xs text-muted-foreground">
                  创建于 {new Date(pk.created_at * 1000).toLocaleString("zh-CN")}
                  {" · "}
                  {pk.last_used ? `最近使用 ${new Date(pk.last_used * 1000).toLocaleString("zh-CN")}` : "尚未使用"}
                </div>
              </div>
              <Button
                size="icon"
                variant="ghost"
                title="删除此 Passkey"
                aria-label="删除此 Passkey"
                onClick={() => setDeleting(pk)}
              >
                <Trash2 className="text-destructive" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {supported ? (
        <form onSubmit={addPasskey} className="flex flex-wrap items-end gap-2">
          <Field label="密钥备注名称" className="min-w-48 flex-1">
            <Input
              maxLength={48}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 MacBook Touch ID"
            />
          </Field>
          <Button type="submit" size="sm" className="h-9" disabled={adding}>
            <Plus className="size-4" />
            {adding ? "等待系统验证…" : "添加此设备的 Passkey"}
          </Button>
        </form>
      ) : (
        <p className="text-xs text-muted-foreground">
          当前环境不支持 WebAuthn，请通过 HTTPS 域名或 localhost 访问后台以绑定 Passkey。
        </p>
      )}

      {deleting && (
        <ConfirmDialog
          title={`移除 Passkey「${deleting.name}」？`}
          description="移除后该通行密钥将无法用于登录后台，你仍可使用其它登录方式。"
          confirmLabel="移除密钥"
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={confirmDelete}
        />
      )}
    </Card>
  )
}

function TotpCard({ enabled, onChanged }: { enabled: boolean; onChanged: () => void }) {
  const [setupData, setSetupData] = useState<{ secret: string; otpauth_url: string } | null>(null)
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null)
  const [confirmDisable, setConfirmDisable] = useState(false)

  async function startSetup() {
    setBusy(true)
    try {
      const res = await api<{ secret: string; otpauth_url: string }>("/auth/totp/setup", {
        method: "POST",
        body: "{}",
      })
      setSetupData(res)
      setCode("")
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function confirmEnable(e: React.FormEvent) {
    e.preventDefault()
    if (!setupData) return
    const cleanCode = code.trim().replace(/\s+/g, "")
    if (!/^\d{6}$/.test(cleanCode)) return toast.error("请输入验证器 App 生成的 6 位数字验证码")
    setBusy(true)
    try {
      const res = await api<{ recovery_codes: string[] }>("/auth/totp/enable", {
        method: "POST",
        body: JSON.stringify({ secret: setupData.secret, code: cleanCode }),
      })
      setSetupData(null)
      setCode("")
      setRecoveryCodes(res.recovery_codes ?? [])
      toast.success("两步验证 (TOTP 2FA) 已启用")
      onChanged()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function disableTotp() {
    setBusy(true)
    try {
      await api("/auth/totp/disable", { method: "POST", body: "{}" })
      setConfirmDisable(false)
      toast.success("两步验证已关闭")
      onChanged()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="gap-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium">两步验证（TOTP 2FA）</h3>
            <Badge variant={enabled ? "default" : "outline"}>{enabled ? "已开启" : "未开启"}</Badge>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            开启后，使用应急密码登录后台时需额外校验 6 位动态口令（兼容 Google / Microsoft Authenticator、1Password、iCloud 密码等）或一次性恢复码。
          </p>
        </div>
        {enabled ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirmDisable(true)}>
            关闭两步验证
          </Button>
        ) : (
          !setupData && (
            <Button size="sm" disabled={busy} onClick={startSetup}>
              <ShieldCheck className="size-4" /> 开启两步验证
            </Button>
          )
        )}
      </div>

      {!enabled && setupData && (
        <div className="space-y-4 rounded-xl border bg-muted/25 p-4">
          <div className="flex flex-col items-start gap-4 sm:flex-row">
            <QrCodeBox value={setupData.otpauth_url} />
            <div className="min-w-0 flex-1 space-y-3">
              <div className="space-y-1">
                <div className="text-xs font-medium">1. 使用身份验证器 App 扫描左侧二维码，或手动输入密钥：</div>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="tnum rounded-md border bg-background px-2.5 py-1 font-mono text-xs select-all">
                    {setupData.secret}
                  </code>
                  <Button size="xs" variant="outline" type="button" onClick={() => copy(setupData.secret, "已复制 Base32 密钥")}>
                    <Copy className="size-3" /> 复制密钥
                  </Button>
                  <Button size="xs" variant="ghost" type="button" onClick={() => copy(setupData.otpauth_url, "已复制 otpauth:// 链接")}>
                    复制 URI
                  </Button>
                </div>
              </div>

              <form onSubmit={confirmEnable} className="space-y-2.5 pt-1">
                <Field label="2. 输入 App 显示的 6 位动态验证码完成绑定">
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      placeholder="123456"
                      className="tnum w-36 bg-background tracking-widest"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                    />
                    <Button type="submit" size="sm" disabled={busy || code.length !== 6}>
                      {busy ? "验证中…" : "验证并启用"}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setSetupData(null)}>
                      取消
                    </Button>
                  </div>
                </Field>
              </form>
            </div>
          </div>
        </div>
      )}

      {confirmDisable && (
        <ConfirmDialog
          title="关闭两步验证（TOTP 2FA）？"
          description="关闭后使用应急密码登录不再要求输入 6 位动态验证码，原先生成的恢复码也一并失效。"
          confirmLabel="确认关闭"
          busy={busy}
          onClose={() => setConfirmDisable(false)}
          onConfirm={disableTotp}
        />
      )}

      {recoveryCodes && (
        <Dialog open onOpenChange={(open) => !open && setRecoveryCodes(null)}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <KeyRound className="size-4 text-primary" /> 请妥善保存一次性恢复码
              </DialogTitle>
              <DialogDescription className="leading-relaxed">
                当手机丢失或无法获取动态验证码时，每个恢复码可使用一次登录后台。关闭此窗口后将不再明文显示！
              </DialogDescription>
            </DialogHeader>
            <div className="grid grid-cols-2 gap-2 rounded-xl border bg-muted/40 p-3.5">
              {recoveryCodes.map((rc) => (
                <code key={rc} className="tnum rounded bg-background px-2.5 py-1.5 text-center font-mono text-xs font-medium select-all">
                  {rc}
                </code>
              ))}
            </div>
            <DialogFooter className="flex-row justify-between border-t pt-4 sm:justify-between">
              <Button
                type="button"
                variant="outline"
                onClick={() => copy(recoveryCodes.join("\n"), "已复制全部 8 个恢复码")}
              >
                <Copy className="size-4" /> 一键复制全部
              </Button>
              <Button type="button" onClick={() => setRecoveryCodes(null)}>
                我已安全保存
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </Card>
  )
}

export function Security({
  site,
  totpEnabled,
  reloadMe,
}: {
  site: string
  totpEnabled: boolean
  reloadMe: () => void
}) {
  const { s, set, save } = useSettings()
  const sessions = useSessions()
  const [password, setPassword] = useState("")
  if (!s || !sessions.rows) return null

  const githubCallback = `${site}/api/auth/github/callback`
  const oidcCallback = `${site}/api/auth/oidc/callback`
  const oidcConfigured =
    String(s.oidc_auth_url ?? "").trim() !== ""
    && String(s.oidc_token_url ?? "").trim() !== ""
    && String(s.oidc_client_id ?? "").trim() !== ""

  return (
    <div className="space-y-4">
      <Sessions rows={sessions.rows} reload={sessions.load} />

      <PasskeysCard onChanged={reloadMe} />

      <TotpCard enabled={totpEnabled} onChanged={reloadMe} />

      {/* Generic OIDC / OAuth2 SSO Card */}
      <Card className="gap-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-medium">通用 OIDC / OAuth2 单点登录</h3>
              <Badge variant={oidcConfigured ? "secondary" : "outline"}>{oidcConfigured ? "已配置" : "未配置"}</Badge>
            </div>
            <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span>支持 Pocket ID、Authentik、Authelia、Keycloak 等标准提供商。回调地址：</span>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground wrap-anywhere">{oidcCallback}</code>
              <button
                type="button"
                onClick={() => copy(oidcCallback, "已复制 OIDC 回调地址")}
                className="inline-flex items-center gap-0.5 text-foreground hover:underline"
              >
                <Copy className="size-3" /> 复制
              </button>
            </p>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="登录按钮显示名称" hint="显示在登录页按钮上，如 Pocket ID、企业 SSO">
            <Input
              value={String(s.oidc_name ?? "")}
              onChange={(e) => set("oidc_name", e.target.value)}
              placeholder="SSO"
            />
          </Field>
          <Field label="Client ID">
            <Input
              value={String(s.oidc_client_id ?? "")}
              onChange={(e) => set("oidc_client_id", e.target.value)}
              placeholder="lee-probe-admin"
            />
          </Field>
          <Field label="授权端点 (Authorization URL)">
            <Input
              value={String(s.oidc_auth_url ?? "")}
              onChange={(e) => set("oidc_auth_url", e.target.value)}
              placeholder="https://idp.example.com/authorize"
            />
          </Field>
          <Field label="令牌端点 (Token URL)">
            <Input
              value={String(s.oidc_token_url ?? "")}
              onChange={(e) => set("oidc_token_url", e.target.value)}
              placeholder="https://idp.example.com/api/oidc/token"
            />
          </Field>
          <Field label="用户信息端点 (UserInfo URL)">
            <Input
              value={String(s.oidc_userinfo_url ?? "")}
              onChange={(e) => set("oidc_userinfo_url", e.target.value)}
              placeholder="https://idp.example.com/api/oidc/userinfo"
            />
          </Field>
          <Field label="Client Secret" hint={s.oidc_client_secret_set ? "已设置，留空不变" : "未设置"}>
            <Input
              type="password"
              autoComplete="off"
              placeholder={s.oidc_client_secret_set ? "••••••••" : ""}
              value={String(s.oidc_client_secret ?? "")}
              onChange={(e) => set("oidc_client_secret", e.target.value)}
            />
          </Field>
        </div>

        <Field
          label="允许登录的用户列表（可选）"
          hint="逗号分隔 sub、preferred_username 或 email；留空表示该私有 IdP 下通过认证的用户均可登录"
        >
          <Input
            value={String(s.oidc_allowed_users ?? "")}
            onChange={(e) => set("oidc_allowed_users", e.target.value)}
            placeholder="admin, ops@example.com（留空允许该 IdP 全部认证用户）"
          />
        </Field>

        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            onClick={() => {
              const patch: Record<string, string> = {
                oidc_name: String(s.oidc_name ?? "").trim(),
                oidc_auth_url: String(s.oidc_auth_url ?? "").trim(),
                oidc_token_url: String(s.oidc_token_url ?? "").trim(),
                oidc_userinfo_url: String(s.oidc_userinfo_url ?? "").trim(),
                oidc_client_id: String(s.oidc_client_id ?? "").trim(),
                oidc_allowed_users: String(s.oidc_allowed_users ?? "").trim(),
              }
              if (typeof s.oidc_client_secret === "string" && s.oidc_client_secret !== "") {
                patch.oidc_client_secret = s.oidc_client_secret
              }
              save(patch, "OIDC 单点登录已保存").then((ok) => ok && reloadMe())
            }}
          >
            保存 OIDC 设置
          </Button>
          {(oidcConfigured || !!s.oidc_client_secret_set) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                save(
                  {
                    oidc_name: "",
                    oidc_auth_url: "",
                    oidc_token_url: "",
                    oidc_userinfo_url: "",
                    oidc_client_id: "",
                    oidc_client_secret: "",
                    oidc_allowed_users: "",
                  },
                  "已清除 OIDC 配置",
                ).then((ok) => ok && reloadMe())
              }
            >
              清除 OIDC
            </Button>
          )}
        </div>
      </Card>

      {/* GitHub OAuth Card */}
      <Card className="gap-4 p-5">
        <div>
          <h3 className="text-sm font-medium">GitHub 单点登录</h3>
          <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>OAuth App 回调地址</span>
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground wrap-anywhere">{githubCallback}</code>
            <button
              type="button"
              onClick={() => copy(githubCallback, "已复制 GitHub 回调地址")}
              className="inline-flex items-center gap-0.5 text-foreground hover:underline"
            >
              <Copy className="size-3" /> 复制
            </button>
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Client ID">
            <Input value={String(s.github_client_id ?? "")} onChange={(e) => set("github_client_id", e.target.value)} />
          </Field>
          <Field label="Client Secret" hint={s.github_secret_set ? "已设置，留空不变" : "未设置"}>
            <Input
              type="password"
              autoComplete="off"
              placeholder={s.github_secret_set ? "••••••••" : ""}
              value={String(s.github_client_secret ?? "")}
              onChange={(e) => set("github_client_secret", e.target.value)}
            />
          </Field>
        </div>
        {String(s.github_client_id ?? "") !== "" && String(s.github_allowed_users ?? "").trim() === "" && (
          <p className="flex items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
            <ShieldAlert className="size-4 shrink-0" />
            白名单为空，GitHub 登录拒绝所有人。填入用户名并保存后生效。
          </p>
        )}
        <Field label="允许登录的 GitHub 用户名" hint="逗号分隔。留空 = 拒绝所有人，不是放行所有人">
          <Input
            value={String(s.github_allowed_users ?? "")}
            onChange={(e) => set("github_allowed_users", e.target.value)}
            placeholder="GitHub 用户名"
          />
        </Field>
        <div>
          <Button
            size="sm"
            onClick={() => {
              const patch: Record<string, string> = {
                github_client_id: String(s.github_client_id ?? ""),
                github_allowed_users: String(s.github_allowed_users ?? ""),
              }
              if (typeof s.github_client_secret === "string" && s.github_client_secret) {
                patch.github_client_secret = s.github_client_secret
              }
              save(patch).then((ok) => ok && reloadMe())
            }}
          >
            保存 GitHub 设置
          </Button>
        </div>
      </Card>

      {/* Emergency Password Card */}
      <Card className="gap-4 p-5">
        <div>
          <h3 className="text-sm font-medium">应急密码</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            单点登录或 Passkey 不可用时的备用入口。修改后其它设备登录立即失效，当前设备不受影响。
          </p>
        </div>
        <Field label="新密码" hint="至少 12 位">
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
          />
        </Field>
        <div>
          <Button
            size="sm"
            disabled={password.length < 12}
            onClick={() =>
              save({ admin_password: password }, "密码已修改").then((ok) => {
                if (ok) {
                  setPassword("")
                  sessions.load()
                }
              })
            }
          >
            修改密码
          </Button>
        </div>
      </Card>
    </div>
  )
}
