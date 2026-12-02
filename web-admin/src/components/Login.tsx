import { useEffect, useRef, useState } from "react"
import { Fingerprint, KeyRound, ShieldCheck, UserRound } from "lucide-react"

import type { Me } from "@/App"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { ApiError, login } from "@/lib/api"
import { loginWithPasskey } from "@/lib/webauthn"

function GithubMark() {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden className="size-4">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  )
}

const FAILURE_COOKIE = "monitor_login_error"
let pendingError = callbackError()

function callbackError(): string {
  const entry = document.cookie.split("; ").find((c) => c.startsWith(`${FAILURE_COOKIE}=`))
  if (!entry) return ""
  const secure = location.protocol === "https:" ? "; Secure" : ""
  document.cookie = `${FAILURE_COOKIE}=; Path=/admin; Max-Age=0${secure}`
  try {
    return decodeURIComponent(entry.slice(FAILURE_COOKIE.length + 1))
  } catch {
    return ""
  }
}

export function Login({ me, onDone }: { me: Me; onDone: () => void }) {
  const githubEnabled = !!(me.github_enabled ?? me.github)
  const oidcEnabled = !!me.oidc_enabled
  const passkeyEnabled = !!me.passkey_enabled
  const hasQuickAuth = passkeyEnabled || oidcEnabled || githubEnabled

  const [subAccount, setSubAccount] = useState(false)
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [totpStep, setTotpStep] = useState(false)
  const [totpCode, setTotpCode] = useState("")
  const [totpPrompt, setTotpPrompt] = useState("")
  const [error, setError] = useState(pendingError)
  const [busy, setBusy] = useState(false)
  const [passkeyBusy, setPasskeyBusy] = useState(false)
  const totpInputRef = useRef<HTMLInputElement>(null)
  const showTotp = totpStep || (!!me.totp_enabled && !subAccount)

  useEffect(() => {
    pendingError = ""
  }, [])

  async function handlePasskey() {
    setPasskeyBusy(true)
    setError("")
    try {
      await loginWithPasskey()
      onDone()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setPasskeyBusy(false)
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError("")
    try {
      await login(password, subAccount ? username : undefined, showTotp ? totpCode : undefined)
      onDone()
    } catch (err) {
      if (err instanceof ApiError && (err.status === 428 || err.data?.totp_required === true)) {
        setTotpStep(true)
        setTotpPrompt(err.message || "密码验证通过，请输入 6 位动态口令或一次性恢复码")
        setTimeout(() => totpInputRef.current?.focus(), 20)
      } else {
        setError((err as Error).message)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid min-h-svh place-items-center p-6">
      <Card className="w-full max-w-sm gap-5 p-6">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold">登录后台</h1>
          {me.site_name && <p className="text-xs text-muted-foreground">{me.site_name}</p>}
        </div>

        {error && (
          <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </p>
        )}

        {hasQuickAuth && (
          <>
            <div className="space-y-2.5">
              {passkeyEnabled && (
                <Button
                  type="button"
                  className="w-full"
                  disabled={passkeyBusy || busy}
                  onClick={handlePasskey}
                >
                  <Fingerprint className="size-4" />
                  {passkeyBusy ? "正在验证 Passkey…" : "🔑 使用 Passkey 面容 / 指纹登录"}
                </Button>
              )}

              {oidcEnabled && (
                <Button asChild variant={passkeyEnabled ? "outline" : "default"} className="w-full">
                  <a href="/api/auth/oidc">
                    <ShieldCheck className="size-4" /> 使用 {me.oidc_name?.trim() || "SSO"} 单点登录
                  </a>
                </Button>
              )}

              {githubEnabled && (
                <Button asChild variant="outline" className="w-full">
                  <a href="/api/auth/github">
                    <GithubMark /> 使用 GitHub 登录
                  </a>
                </Button>
              )}
            </div>

            <div className="relative">
              <Separator />
              <span className="absolute inset-0 -top-2 mx-auto w-fit bg-card px-2 text-xs text-muted-foreground">
                或使用应急密码
              </span>
            </div>
          </>
        )}

        <form onSubmit={submit} className="space-y-3">
          {subAccount && (
            <div className="space-y-1.5 animate-in fade-in slide-in-from-top-1 duration-150">
              <div className="flex items-center justify-between">
                <Label htmlFor="username" className="flex items-center gap-1 text-xs">
                  <UserRound className="size-3 text-muted-foreground" /> 用户名
                </Label>
                <button
                  type="button"
                  onClick={() => {
                    setSubAccount(false)
                    setUsername("")
                    setError("")
                  }}
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground hover:underline"
                >
                  返回主控密码登录
                </button>
              </div>
              <Input
                id="username"
                type="text"
                autoComplete="username"
                spellCheck={false}
                autoFocus
                placeholder="输入子账号用户名"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="password" className="text-xs">
                {subAccount ? "登录密码" : "应急密码"}
              </Label>
              {!subAccount && (
                <button
                  type="button"
                  onClick={() => {
                    setSubAccount(true)
                    setTotpStep(false)
                    setError("")
                  }}
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground hover:underline"
                >
                  切换子账号登录
                </button>
              )}
            </div>
            <Input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              autoFocus={!hasQuickAuth && !subAccount}
            />
          </div>

          {showTotp && (
            <div className="space-y-1.5 animate-in fade-in slide-in-from-top-1 duration-150">
              <Label htmlFor="totp-code" className="flex items-center gap-1 text-xs">
                <KeyRound className="size-3 text-muted-foreground" /> 两步验证口令 / 恢复码
              </Label>
              <Input
                ref={totpInputRef}
                id="totp-code"
                type="text"
                inputMode="text"
                autoComplete="one-time-code"
                spellCheck={false}
                maxLength={16}
                placeholder="6 位数字动态码 或 XXXX-XXXX 恢复码"
                className="tnum tracking-wider"
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value)}
              />
              {totpPrompt && <p className="text-xs text-muted-foreground">{totpPrompt}</p>}
            </div>
          )}

          <Button
            type="submit"
            variant={passkeyEnabled ? "secondary" : "default"}
            className="w-full"
            disabled={
              busy
              || passkeyBusy
              || !password
              || (subAccount && !username.trim())
              || (totpStep && !totpCode.trim())
            }
          >
            {busy ? "验证中…" : showTotp ? "验证并登录" : "登录"}
          </Button>
        </form>
      </Card>
    </div>
  )
}
