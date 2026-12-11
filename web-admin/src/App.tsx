import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import { BookOpen, ExternalLink, LogOut, Monitor, Moon, Sun } from "lucide-react"
import { Toaster } from "sonner"

import { Admin } from "@/components/Admin"
import { Login } from "@/components/Login"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { TooltipProvider } from "@/components/ui/tooltip"
import { api, type Me, provisionRefusal, refreshNodes, useNodesStatus, type UserRole } from "@/lib/api"

import { clearSessionPrivateKey } from "@/lib/ed25519"

clearSessionPrivateKey()

export type { Me }
type ThemeMode = "light" | "dark" | "system"

const ROLE_LABELS: Record<UserRole, string> = {
  admin: "Admin",
  operator: "Operator",
  viewer: "Viewer",
}

// `/admin` alone is not a page. The hub redirects it to the first section; this
// applies the same alias where no such redirect ran, and drops a trailing slash
// from a section.
function normalise(p: string) {
  return p === "/admin" || p === "/admin/" ? "/admin/nodes" : p.replace(/\/$/, "") || "/admin/nodes"
}

function usePath() {
  const [path, setPath] = useState(() => {
    const start = normalise(location.pathname)
    if (start !== location.pathname) history.replaceState({}, "", start + location.search)
    return start
  })
  useEffect(() => {
    const sync = () => setPath(normalise(location.pathname))
    addEventListener("popstate", sync)
    return () => removeEventListener("popstate", sync)
  }, [])
  return [
    path,
    useCallback((next: string) => {
      const to = normalise(next)
      history.pushState({}, "", to)
      setPath(to)
    }, []),
  ] as const
}

const DARK_MEDIA = matchMedia("(prefers-color-scheme: dark)")
const THEME_CYCLE: Record<ThemeMode, ThemeMode> = {
  light: "dark",
  dark: "system",
  system: "light",
}
const THEME_LABELS: Record<ThemeMode, string> = {
  light: "主题：亮色（点击切换暗色）",
  dark: "主题：暗色（点击切换跟随系统）",
  system: "主题：跟随系统（点击切换亮色）",
}

/**
 * Tri-state theme controller (`light` -> `dark` -> `system`).
 * Choosing `system` clears the stored key rather than writing `"system"`, so the
 * public status page on the same origin continues to follow `prefers-color-scheme`
 * without breaking legacy readers.
 */
function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem("theme")
      return saved === "light" || saved === "dark" ? saved : "system"
    } catch {
      return "system"
    }
  })
  const system = useSyncExternalStore(
    (notify) => {
      DARK_MEDIA.addEventListener("change", notify)
      return () => DARK_MEDIA.removeEventListener("change", notify)
    },
    () => DARK_MEDIA.matches,
  )
  const dark = mode === "system" ? system : mode === "dark"

  useEffect(() => {
    const hold = document.createElement("style")
    hold.textContent = "*,*::before,*::after{transition:none!important}"
    document.head.append(hold)
    document.documentElement.classList.toggle("dark", dark)
    void document.body.offsetWidth
    hold.remove()
  }, [dark])

  const cycleTheme = useCallback(() => {
    setMode((current) => {
      const next = THEME_CYCLE[current]
      try {
        if (next === "system") localStorage.removeItem("theme")
        else localStorage.setItem("theme", next)
      } catch {
        // Ephemeral for the session if storage is blocked.
      }
      return next
    })
  }, [])

  return { mode, dark, cycleTheme }
}

function ThemeIcon({ mode }: { mode: ThemeMode }) {
  if (mode === "light") return <Sun />
  if (mode === "dark") return <Moon />
  return <Monitor />
}

function AuthedMain({
  path,
  go,
  me,
  loadMe,
}: {
  path: string
  go: (to: string) => void
  me: Me
  loadMe: () => void
}) {
  const { ready, admin, error } = useNodesStatus()
  const role: UserRole = me.role ?? "admin"

  useEffect(() => {
    if (me.authed && role === "admin" && admin === false) loadMe()
  }, [admin, me.authed, role, loadMe])

  return (
    <main className="mx-auto max-w-7xl space-y-5 px-4 py-6">
      {error && <p className="text-sm text-destructive">{error}</p>}
      {!ready ? (
        <Skeleton className="h-64" />
      ) : (
        <Admin
          path={path}
          go={go}
          role={role}
          site={me.site || location.origin}
          refusal={provisionRefusal(location.origin, me.site)}
          totpEnabled={!!me.totp_enabled}
          reloadMe={loadMe}
        />
      )}
    </main>
  )
}

export default function App() {
  const [path, go] = usePath()
  const { mode, dark, cycleTheme } = useTheme()
  const [me, setMe] = useState<Me | null>(null)
  const [meError, setMeError] = useState("")

  const loadMe = useCallback(() => {
    return api<Me>("/me")
      .then((next) => { setMe(next); setMeError("") })
      .catch((e: Error) => setMeError(e.message))
  }, [])
  useEffect(() => {
    loadMe()
  }, [loadMe])

  useEffect(() => {
    if (me?.site_name) document.title = `${me.site_name} · 后台`
  }, [me?.site_name])

  if (!me) return (
    <div className="grid min-h-svh place-items-center p-6 text-sm text-muted-foreground">
      {meError ? <div className="space-y-3 text-center"><p role="alert">加载失败：{meError}</p><Button onClick={loadMe}>重试</Button></div> : "加载中…"}
    </div>
  )

  if (!me.authed) {
    return (
      <>
        <Login me={me} onDone={() => { loadMe(); refreshNodes(); go("/admin/nodes") }} />
        <Toaster position="top-center" theme={dark ? "dark" : "light"} />
      </>
    )
  }

  async function signOut() {
    clearSessionPrivateKey()
    await api("/auth/logout", { method: "POST" }).catch(() => {})
    location.href = "/"
  }

  const role: UserRole = me.role ?? "admin"
  const isSubAccount = role !== "admin" || Boolean(me.username && me.username !== "admin")
  const groupHint = me.allowed_groups?.length ? `授权分组：${me.allowed_groups.join("、")}` : "授权范围：全部分组"

  return (
    <TooltipProvider delayDuration={300}>
      <div className="min-h-svh">
        <header className="sticky top-0 z-10 border-b bg-background/80 backdrop-blur-md">
          <div className="mx-auto flex max-w-7xl items-center gap-3 px-4 py-3">
            <a href="/" className="font-semibold tracking-tight transition-opacity hover:opacity-70">
              {me.site_name && !/^(monitor|aurora monitor|lee-probe)$/i.test(me.site_name.trim()) ? me.site_name : "RustProbe"}
            </a>
            <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">后台</span>
            {isSubAccount && (
              <Badge variant="outline" title={groupHint} className="font-normal">
                {ROLE_LABELS[role]}
                {me.username && me.username !== "admin" ? ` · ${me.username}` : ""}
              </Badge>
            )}
            <div className="flex-1" />
            <Button
              variant={path === "/admin/guide" ? "secondary" : "ghost"}
              size="sm"
              onClick={() => go("/admin/guide")}
              title="打开内置中文操作指南"
            >
              <BookOpen /> 使用指南
            </Button>
            <Button variant="ghost" size="sm" asChild>
              <a href="/">
                <ExternalLink /> 状态面板
              </a>
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={cycleTheme}
              title={THEME_LABELS[mode]}
              aria-label={THEME_LABELS[mode]}
            >
              <ThemeIcon mode={mode} />
            </Button>
            <Button variant="ghost" size="icon" onClick={signOut} title="退出登录" aria-label="退出登录">
              <LogOut />
            </Button>
          </div>
        </header>

        <AuthedMain path={path} go={go} me={me} loadMe={loadMe} />

        <Toaster position="top-center" theme={dark ? "dark" : "light"} />
      </div>
    </TooltipProvider>
  )
}
