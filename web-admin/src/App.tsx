import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import { BookOpen, ExternalLink, LogOut, Monitor, Moon, Sun } from "lucide-react"
import { Toaster } from "sonner"
import { Admin } from "@/components/Admin"
import { Login } from "@/components/Login"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { TooltipProvider } from "@/components/ui/tooltip"
import { api, provisionRefusal, refreshNodes, useNodesStatus, type Me, type UserRole } from "@/lib/api"
import { clearSessionPrivateKey } from "@/lib/ed25519"

clearSessionPrivateKey()

export type { Me }
type AppearanceMode = "light" | "dark" | "system"

const ROLE_TITLES: Record<UserRole, string> = { admin: "Admin", operator: "Operator", viewer: "Viewer" }
const NEXT_MODE: Record<AppearanceMode, AppearanceMode> = { light: "dark", dark: "system", system: "light" }
const MODE_HINTS: Record<AppearanceMode, string> = {
  light: "主题：亮色（点击切换暗色）",
  dark: "主题：暗色（点击切换跟随系统）",
  system: "主题：跟随系统（点击切换亮色）",
}
const DARK_MQ = matchMedia("(prefers-color-scheme: dark)")

function normalizeAdminPath(raw: string): string {
  if (raw === "/admin" || raw === "/admin/") return "/admin/nodes"
  return raw.replace(/\/$/, "") || "/admin/nodes"
}

function useAdminRoute() {
  const [route, setRoute] = useState(() => {
    const clean = normalizeAdminPath(location.pathname)
    if (clean !== location.pathname) history.replaceState({}, "", clean + location.search)
    return clean
  })

  useEffect(() => {
    const onPop = () => setRoute(normalizeAdminPath(location.pathname))
    addEventListener("popstate", onPop)
    return () => removeEventListener("popstate", onPop)
  }, [])

  const navigate = useCallback((target: string) => {
    const next = normalizeAdminPath(target)
    history.pushState({}, "", next)
    setRoute(next)
  }, [])

  return [route, navigate] as const
}

function useAdminTheme() {
  const [mode, setMode] = useState<AppearanceMode>(() => {
    try {
      const saved = localStorage.getItem("theme")
      return saved === "light" || saved === "dark" ? saved : "system"
    } catch {
      return "system"
    }
  })

  const sysDark = useSyncExternalStore(
    (cb) => {
      DARK_MQ.addEventListener("change", cb)
      return () => DARK_MQ.removeEventListener("change", cb)
    },
    () => DARK_MQ.matches,
  )

  const dark = mode === "system" ? sysDark : mode === "dark"

  useEffect(() => {
    const freeze = document.createElement("style")
    freeze.textContent = "*,*::before,*::after{transition:none!important}"
    document.head.append(freeze)
    document.documentElement.classList.toggle("dark", dark)
    void document.body.offsetWidth
    freeze.remove()
  }, [dark])

  const cycleMode = useCallback(() => {
    setMode((prev) => {
      const next = NEXT_MODE[prev]
      try {
        if (next === "system") localStorage.removeItem("theme")
        else localStorage.setItem("theme", next)
      } catch {}
      return next
    })
  }, [])

  return { mode, dark, cycleMode }
}

function AdminWorkspace({ path, go, me, reloadMe }: { path: string; go: (to: string) => void; me: Me; reloadMe: () => void }) {
  const { ready, admin, error } = useNodesStatus()
  const role: UserRole = me.role ?? "admin"

  useEffect(() => {
    if (me.authed && role === "admin" && admin === false) reloadMe()
  }, [admin, me.authed, role, reloadMe])

  return (
    <main className="mx-auto max-w-7xl space-y-5 px-4 py-6">
      {error && <p className="text-sm text-destructive">{error}</p>}
      {ready ? (
        <Admin
          path={path}
          go={go}
          role={role}
          site={me.site || location.origin}
          refusal={provisionRefusal(location.origin, me.site)}
          totpEnabled={Boolean(me.totp_enabled)}
          reloadMe={reloadMe}
        />
      ) : (
        <Skeleton className="h-64" />
      )}
    </main>
  )
}

export default function App() {
  const [path, go] = useAdminRoute()
  const { mode, dark, cycleMode } = useAdminTheme()
  const [me, setMe] = useState<Me | null>(null)
  const [loadErr, setLoadErr] = useState("")

  const reloadMe = useCallback(
    () =>
      api<Me>("/me")
        .then((res) => {
          setMe(res)
          setLoadErr("")
        })
        .catch((err: Error) => setLoadErr(err.message)),
    [],
  )

  useEffect(() => {
    void reloadMe()
  }, [reloadMe])

  useEffect(() => {
    if (me?.site_name) document.title = `${me.site_name} · 后台`
  }, [me?.site_name])

  if (!me) {
    return (
      <div className="grid min-h-svh place-items-center p-6 text-sm text-muted-foreground">
        {loadErr ? (
          <div className="space-y-3 text-center">
            <p role="alert">加载失败：{loadErr}</p>
            <Button onClick={reloadMe}>重试</Button>
          </div>
        ) : (
          "加载中…"
        )}
      </div>
    )
  }

  if (!me.authed) {
    return (
      <>
        <Login
          me={me}
          onDone={() => {
            void reloadMe()
            refreshNodes()
            go("/admin/nodes")
          }}
        />
        <Toaster position="top-center" theme={dark ? "dark" : "light"} />
      </>
    )
  }

  async function logout() {
    clearSessionPrivateKey()
    await api("/auth/logout", { method: "POST" }).catch(() => {})
    location.href = "/"
  }

  const role: UserRole = me.role ?? "admin"
  const subAccount = role !== "admin" || Boolean(me.username && me.username !== "admin")
  const scopeTip = me.allowed_groups?.length ? `授权分组：${me.allowed_groups.join("、")}` : "授权范围：全部分组"
  const brand =
    me.site_name && !/^(monitor|aurora monitor|lee-probe)$/i.test(me.site_name.trim()) ? me.site_name : "RustProbe"

  return (
    <TooltipProvider delayDuration={300}>
      <div className="min-h-svh">
        <header className="sticky top-0 z-10 border-b bg-background/80 backdrop-blur-md">
          <div className="mx-auto flex max-w-7xl items-center gap-3 px-4 py-3">
            <a href="/" className="font-semibold tracking-tight transition-opacity hover:opacity-70">
              {brand}
            </a>
            <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">后台</span>
            {subAccount && (
              <Badge variant="outline" title={scopeTip} className="font-normal">
                {ROLE_TITLES[role]}
                {me.username && me.username !== "admin" ? ` · ${me.username}` : ""}
              </Badge>
            )}
            <div className="flex-1" />
            <Button variant={path === "/admin/guide" ? "secondary" : "ghost"} size="sm" onClick={() => go("/admin/guide")} title="打开内置中文操作指南">
              <BookOpen /> 使用指南
            </Button>
            <Button variant="ghost" size="sm" asChild>
              <a href="/">
                <ExternalLink /> 状态面板
              </a>
            </Button>
            <Button variant="ghost" size="icon" onClick={cycleMode} title={MODE_HINTS[mode]} aria-label={MODE_HINTS[mode]}>
              {mode === "light" ? <Sun /> : mode === "dark" ? <Moon /> : <Monitor />}
            </Button>
            <Button variant="ghost" size="icon" onClick={logout} title="退出登录" aria-label="退出登录">
              <LogOut />
            </Button>
          </div>
        </header>

        <AdminWorkspace path={path} go={go} me={me} reloadMe={reloadMe} />
        <Toaster position="top-center" theme={dark ? "dark" : "light"} />
      </div>
    </TooltipProvider>
  )
}
