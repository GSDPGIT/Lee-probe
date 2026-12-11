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

const ERR_COOKIE_NAME = "monitor_login_error"

function consumeCallbackError(): string {
  const pair = document.cookie.split("; ").find((row) => row.startsWith(`${ERR_COOKIE_NAME}=`))
  if (!pair) return ""
  document.cookie = `${ERR_COOKIE_NAME}=; Path=/admin; Max-Age=0${location.protocol === "https:" ? "; Secure" : ""}`
  try {
    return decodeURIComponent(pair.slice(ERR_COOKIE_NAME.length + 1))
  } catch {
    return ""
  }
}

let initialCookieErr = consumeCallbackError()

export function Login({ me, onDone }: { me: Me; onDone: () => void }) {
  const canGithub = Boolean(me.github_enabled ?? me.github)
  const canOidc = Boolean(me.oidc_enabled)
  const canPasskey = Boolean(me.passkey_enabled)
  const hasSso = canPasskey || canOidc || canGithub

  const [useSubUser, setUseSubUser] = useState(false)
  const [account, setAccount] = useState("")
  const [secret, setSecret] = useState("")
  const [needOtp, setNeedOtp] = useState(false)
  const [otpVal, setOtpVal] = useState("")
  const [otpHint, setOtpHint] = useState("")
  const [errMsg, setErrMsg] = useState(initialCookieErr)
  const [submitting, setSubmitting] = useState(false)
  const [pkBusy, setPkBusy] = useState(false)
  const otpRef = useRef<HTMLInputElement>(null)
  const showOtpField = needOtp || (Boolean(me.totp_enabled) && !useSubUser)

  useEffect(() => { initialCookieErr = "" }, [])

  async function signInPasskey() {
    setPkBusy(true)
    setErrMsg("")
    try {
      await loginWithPasskey()
      onDone()
    } catch (err) {
      setErrMsg((err as Error).message)
    } finally {
      setPkBusy(false)
    }
  }

  async function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault()
    setSubmitting(true)
    setErrMsg("")
    try {
      await login(secret, useSubUser ? account : undefined, showOtpField ? otpVal : undefined)
      onDone()
    } catch (err) {
      if (err instanceof ApiError && (err.status === 428 || err.data?.totp_required === true)) {
        setNeedOtp(true)
        setOtpHint(err.message || "密码验证通过，请输入 6 位动态口令或一次性恢复码")
        setTimeout(() => otpRef.current?.focus(), 20)
      } else {
        setErrMsg((err as Error).message)
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="grid min-h-svh place-items-center p-6">
      <Card className="w-full max-w-sm gap-5 p-6">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold">登录后台</h1>
          {me.site_name && <p className="text-xs text-muted-foreground">{me.site_name}</p>}
        </div>

        {errMsg && <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{errMsg}</p>}

        {hasSso && (
          <>
            <div className="space-y-2.5">
              {canPasskey && (
                <Button type="button" className="w-full" disabled={pkBusy || submitting} onClick={signInPasskey}>
                  <Fingerprint className="size-4" />
                  {pkBusy ? "正在验证 Passkey…" : "🔑 使用 Passkey 面容 / 指纹登录"}
                </Button>
              )}
              {canOidc && (
                <Button asChild variant={canPasskey ? "outline" : "default"} className="w-full">
                  <a href="/api/auth/oidc"><ShieldCheck className="size-4" /> 使用 {me.oidc_name?.trim() || "SSO"} 单点登录</a>
                </Button>
              )}
              {canGithub && (
                <Button asChild variant="outline" className="w-full">
                  <a href="/api/auth/github">
                    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden className="size-4">
                      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
                    </svg>
                    使用 GitHub 登录
                  </a>
                </Button>
              )}
            </div>
            <div className="relative">
              <Separator />
              <span className="absolute inset-0 -top-2 mx-auto w-fit bg-card px-2 text-xs text-muted-foreground">或使用应急密码</span>
            </div>
          </>
        )}

        <form onSubmit={handleFormSubmit} className="space-y-3">
          {useSubUser && (
            <div className="space-y-1.5 animate-in fade-in slide-in-from-top-1 duration-150">
              <div className="flex items-center justify-between">
                <Label htmlFor="username" className="flex items-center gap-1 text-xs"><UserRound className="size-3 text-muted-foreground" /> 用户名</Label>
                <button type="button" onClick={() => { setUseSubUser(false); setAccount(""); setErrMsg("") }} className="text-xs text-muted-foreground transition-colors hover:text-foreground hover:underline">
                  返回主控密码登录
                </button>
              </div>
              <Input id="username" type="text" autoComplete="username" spellCheck={false} autoFocus placeholder="输入子账号用户名" value={account} onChange={(e) => setAccount(e.target.value)} />
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="password" className="text-xs">{useSubUser ? "登录密码" : "应急密码"}</Label>
              {!useSubUser && (
                <button type="button" onClick={() => { setUseSubUser(true); setNeedOtp(false); setErrMsg("") }} className="text-xs text-muted-foreground transition-colors hover:text-foreground hover:underline">
                  切换子账号登录
                </button>
              )}
            </div>
            <Input id="password" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="current-password" autoFocus={!hasSso && !useSubUser} />
          </div>

          {showOtpField && (
            <div className="space-y-1.5 animate-in fade-in slide-in-from-top-1 duration-150">
              <Label htmlFor="totp-code" className="flex items-center gap-1 text-xs"><KeyRound className="size-3 text-muted-foreground" /> 两步验证口令 / 恢复码</Label>
              <Input ref={otpRef} id="totp-code" type="text" inputMode="text" autoComplete="one-time-code" spellCheck={false} maxLength={16} placeholder="6 位数字动态码 或 XXXX-XXXX 恢复码" className="tnum tracking-wider" value={otpVal} onChange={(e) => setOtpVal(e.target.value)} />
              {otpHint && <p className="text-xs text-muted-foreground">{otpHint}</p>}
            </div>
          )}

          <Button type="submit" variant={canPasskey ? "secondary" : "default"} className="w-full" disabled={submitting || pkBusy || !secret || (useSubUser && !account.trim()) || (needOtp && !otpVal.trim())}>
            {submitting ? "验证中…" : showOtpField ? "验证并登录" : "登录"}
          </Button>
        </form>
      </Card>
    </div>
  )
}
