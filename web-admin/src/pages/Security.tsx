import { useState } from "react"
import { Copy, ShieldAlert } from "lucide-react"

import { copy, Field } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { useSettings } from "@/lib/settings"
import { PasskeysCard, SessionsCard, TotpCard, useSessions } from "./security/AuthFactors"
import { RbacUsersFold } from "./security/RbacPanel"

function CallbackHint({ prefix, url, copyToast }: { prefix: string; url: string; copyToast: string }) {
  return (
    <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <span>{prefix}</span>
      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground wrap-anywhere">{url}</code>
      <button type="button" onClick={() => copy(url, copyToast)} className="inline-flex items-center gap-0.5 text-foreground hover:underline">
        <Copy className="size-3" /> 复制
      </button>
    </p>
  )
}

export function Security({ site, totpEnabled, reloadMe }: { site: string; totpEnabled: boolean; reloadMe: () => void }) {
  const { s, set, save } = useSettings()
  const sessions = useSessions()
  const [newPwd, setNewPwd] = useState("")
  if (!s || !sessions.rows) return null

  const str = (key: string) => String(s[key] ?? "")
  const oidcUrl = `${site}/api/auth/oidc/callback`
  const githubUrl = `${site}/api/auth/github/callback`
  const oidcReady =
    str("oidc_issuer").trim() !== "" &&
    str("oidc_client_id").trim() !== "" &&
    (str("oidc_client_secret") !== "" || Boolean(s.oidc_client_secret_set)) &&
    str("oidc_admin_subjects").split(",").some((sub) => sub.trim() !== "")

  function saveOidc() {
    const patch: Record<string, string> = {
      oidc_name: str("oidc_name").trim(),
      oidc_issuer: str("oidc_issuer").trim(),
      oidc_client_id: str("oidc_client_id").trim(),
      oidc_admin_subjects: str("oidc_admin_subjects").trim(),
    }
    if (typeof s?.oidc_client_secret === "string" && s.oidc_client_secret !== "") {
      patch.oidc_client_secret = s.oidc_client_secret
    }
    void save(patch, "OIDC 单点登录已保存").then((ok) => ok && reloadMe())
  }

  function clearOidc() {
    void save(
      { oidc_name: "", oidc_issuer: "", oidc_client_id: "", oidc_client_secret: "", oidc_admin_subjects: "" },
      "已清除 OIDC 配置",
    ).then((ok) => ok && reloadMe())
  }

  function saveGithub() {
    const patch: Record<string, string> = {
      github_client_id: str("github_client_id"),
      github_allowed_users: str("github_allowed_users"),
    }
    if (typeof s?.github_client_secret === "string" && s.github_client_secret) {
      patch.github_client_secret = s.github_client_secret
    }
    void save(patch).then((ok) => ok && reloadMe())
  }

  return (
    <div className="space-y-4">
      <SessionsCard rows={sessions.rows} reload={sessions.load} />
      <PasskeysCard onChanged={reloadMe} />
      <TotpCard enabled={totpEnabled} onChanged={reloadMe} />
      <RbacUsersFold />

      <Card className="gap-4 p-5">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium">OIDC 单点登录</h3>
            <Badge variant={oidcReady ? "secondary" : "outline"}>{oidcReady ? "已配置" : "未配置"}</Badge>
          </div>
          <CallbackHint prefix="配置支持 RS256 ID Token 的 OIDC 提供方。回调地址：" url={oidcUrl} copyToast="已复制 OIDC 回调地址" />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="登录按钮显示名称" hint="显示在登录页按钮上，如 Pocket ID、企业 SSO">
            <Input value={str("oidc_name")} onChange={(e) => set("oidc_name", e.target.value)} placeholder="SSO" />
          </Field>
          <Field label="Client ID">
            <Input value={str("oidc_client_id")} onChange={(e) => set("oidc_client_id", e.target.value)} placeholder="rustprobe-admin" />
          </Field>
          <Field label="OIDC 发行者 (Issuer)" hint="填入发现文档里的 issuer，Hub 会发现 HTTPS 端点并校验 RS256 ID Token">
            <Input value={str("oidc_issuer")} onChange={(e) => set("oidc_issuer", e.target.value)} placeholder="https://idp.example.com/realms/example" />
          </Field>
          <Field label="Client Secret" hint={s.oidc_client_secret_set ? "已设置，留空不变" : "未设置"}>
            <Input type="password" autoComplete="off" placeholder={s.oidc_client_secret_set ? "••••••••" : ""} value={str("oidc_client_secret")} onChange={(e) => set("oidc_client_secret", e.target.value)} />
          </Field>
        </div>
        <Field label="允许登录的管理员 sub（必填）" hint="填写该发行者签发的稳定 sub，区分大小写，以逗号分隔。留空会关闭登录。名单中的身份拥有管理员权限。">
          <Input value={str("oidc_admin_subjects")} onChange={(e) => set("oidc_admin_subjects", e.target.value)} placeholder="8f1c1f54-3d6d-48ac-ba1e-e6d2282285b5" />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={saveOidc}>保存 OIDC 设置</Button>
          {(oidcReady || Boolean(s.oidc_client_secret_set)) && (
            <Button size="sm" variant="ghost" onClick={clearOidc}>清除 OIDC</Button>
          )}
        </div>
      </Card>

      <Card className="gap-4 p-5">
        <div>
          <h3 className="text-sm font-medium">GitHub 单点登录</h3>
          <CallbackHint prefix="OAuth App 回调地址" url={githubUrl} copyToast="已复制 GitHub 回调地址" />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Client ID">
            <Input value={str("github_client_id")} onChange={(e) => set("github_client_id", e.target.value)} />
          </Field>
          <Field label="Client Secret" hint={s.github_secret_set ? "已设置，留空不变" : "未设置"}>
            <Input type="password" autoComplete="off" placeholder={s.github_secret_set ? "••••••••" : ""} value={str("github_client_secret")} onChange={(e) => set("github_client_secret", e.target.value)} />
          </Field>
        </div>
        {str("github_client_id") !== "" && str("github_allowed_users").trim() === "" && (
          <p className="flex items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
            <ShieldAlert className="size-4 shrink-0" />
            白名单为空，GitHub 登录已关闭。填入已核验的数字账号 ID 并保存。
          </p>
        )}
        <Field label="允许登录的 GitHub 账号 ID" hint="填入 id:数字账号 ID，多个用逗号分隔。已绑定的旧用户名仍可使用。留空关闭登录。">
          <Input value={str("github_allowed_users")} onChange={(e) => set("github_allowed_users", e.target.value)} placeholder="id:12345678" />
        </Field>
        <div><Button size="sm" onClick={saveGithub}>保存 GitHub 设置</Button></div>
      </Card>

      <Card className="gap-4 p-5">
        <div>
          <h3 className="text-sm font-medium">应急密码</h3>
          <p className="mt-1 text-xs text-muted-foreground">单点登录或 Passkey 不可用时的备用入口。修改后其它设备登录立即失效，当前设备不受影响。</p>
        </div>
        <Field label="新密码" hint="至少 12 位">
          <Input type="password" value={newPwd} onChange={(e) => setNewPwd(e.target.value)} autoComplete="new-password" />
        </Field>
        <div>
          <Button
            size="sm"
            disabled={newPwd.length < 12}
            onClick={() => void save({ admin_password: newPwd }, "密码已修改").then((ok) => { if (ok) { setNewPwd(""); sessions.load() } })}
          >
            修改密码
          </Button>
        </div>
      </Card>
    </div>
  )
}
