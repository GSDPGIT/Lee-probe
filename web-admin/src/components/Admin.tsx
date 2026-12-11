import { useEffect, useRef } from "react"
import { ArrowUpCircle, Bell, BookOpen, Database, Globe, Palette, Radio, Server, Settings, Shield } from "lucide-react"
import { behind, outdatedAgents, useNodes, useStaticNodes, type UserRole } from "@/lib/api"
import { Data } from "@/pages/Data"
import { Guide } from "@/pages/Guide"
import { FleetPage } from "@/pages/fleet/FleetPage"
import { Notify } from "@/pages/Notify"
import { Ping } from "@/pages/Ping"
import { Security } from "@/pages/Security"
import { SettingsTab } from "@/pages/Settings"
import { StatusPages } from "@/pages/StatusPages"
import { Themes } from "@/pages/Themes"
import { Update, useVersions, type Versions } from "@/pages/Update"

const NAV_ITEMS = [
  { path: "/admin/nodes", label: "节点", icon: Server, adminOnly: false },
  { path: "/admin/status-pages", label: "状态页与公告", icon: Globe, adminOnly: true },
  { path: "/admin/ping", label: "探测", icon: Radio, adminOnly: false },
  { path: "/admin/notify", label: "通知", icon: Bell, adminOnly: true },
  { path: "/admin/data", label: "数据", icon: Database, adminOnly: true },
  { path: "/admin/themes", label: "主题", icon: Palette, adminOnly: true },
  { path: "/admin/security", label: "安全", icon: Shield, adminOnly: true },
  { path: "/admin/settings", label: "设置", icon: Settings, adminOnly: true },
  { path: "/admin/update", label: "更新", icon: ArrowUpCircle, adminOnly: true },
  { path: "/admin/guide", label: "使用指南", icon: BookOpen, adminOnly: false },
] as const

const NON_ADMIN_PATHS = new Set(["/admin/nodes", "/admin/ping", "/admin/guide"])

function VersionBadgeDot({ versions }: { versions: Versions | null }) {
  const { nodes } = useStaticNodes()
  const hasUpdate =
    Boolean(versions?.notice) &&
    (behind(versions!.hub, versions!.hub_latest) || outdatedAgents(nodes, versions!.agent_latest).length > 0)
  return hasUpdate ? <span className="ml-1 size-1.5 shrink-0 rounded-full bg-foreground md:ml-auto" title="有新版本" /> : null
}

function FleetRoute({ site, refusal, role }: { site: string; refusal: string; role: UserRole }) {
  const { nodes, refresh } = useNodes()
  return <FleetPage nodes={nodes ?? []} refresh={refresh} site={site} refusal={refusal} role={role} />
}

function ProbesRoute({ site, role, initialTab, onTabChange }: { site: string; role: UserRole; initialTab: "probe" | "path"; onTabChange?: (next: "probe" | "path") => void }) {
  const { nodes } = useStaticNodes()
  return <Ping nodes={nodes} site={site} role={role} initialTab={initialTab} onTabChange={onTabChange} />
}

function UpgradeRoute({ versions, reload, site, refusal }: { versions: Versions | null; reload: () => void; site: string; refusal: string }) {
  const { nodes } = useStaticNodes()
  return <Update versions={versions} reload={reload} nodes={nodes} site={site} refusal={refusal} />
}

export function Admin({
  path,
  go,
  role = "admin",
  site,
  refusal,
  totpEnabled,
  reloadMe,
}: {
  path: string
  go: (to: string) => void
  role?: UserRole
  site: string
  refusal: string
  totpEnabled: boolean
  reloadMe: () => void
}) {
  const isAdmin = role === "admin"
  const { versions, reload } = useVersions(isAdmin)
  const navRef = useRef<HTMLElement>(null)
  const items = NAV_ITEMS.filter((item) => isAdmin || !item.adminOnly)

  useEffect(() => {
    if (!isAdmin && !NON_ADMIN_PATHS.has(path)) go("/admin/nodes")
  }, [isAdmin, path, go])

  useEffect(() => {
    const nav = navRef.current
    const activeBtn = nav?.querySelector<HTMLElement>("[aria-current=page]")
    if (!nav || !activeBtn) return
    const navRect = nav.getBoundingClientRect()
    const btnRect = activeBtn.getBoundingClientRect()
    if (btnRect.left < navRect.left || btnRect.right > navRect.right) {
      nav.scrollLeft += btnRect.left - navRect.left - (navRect.width - btnRect.width) / 2
    }
  }, [path])

  const renderPage = () => {
    if (path === "/admin/ping" || (isAdmin && path === "/admin/path-probes")) {
      return (
        <ProbesRoute
          site={site}
          role={role}
          initialTab={path === "/admin/path-probes" ? "path" : "probe"}
          onTabChange={(next) => path === "/admin/path-probes" && next === "probe" && go("/admin/ping")}
        />
      )
    }
    if (path === "/admin/guide") return <Guide site={site} role={role} go={go} />
    if (isAdmin) {
      if (path === "/admin/status-pages") return <StatusPages site={site} />
      if (path === "/admin/notify") return <Notify />
      if (path === "/admin/data") return <Data />
      if (path === "/admin/themes") return <Themes />
      if (path === "/admin/security") return <Security site={site} totpEnabled={totpEnabled} reloadMe={reloadMe} />
      if (path === "/admin/settings") return <SettingsTab site={site} onSaved={reloadMe} />
      if (path === "/admin/update") return <UpgradeRoute versions={versions} reload={reload} site={site} refusal={refusal} />
    }
    return <FleetRoute site={site} refusal={refusal} role={role} />
  }

  return (
    <div className="flex flex-col gap-6 md:flex-row">
      <nav ref={navRef} className="flex gap-1 overflow-x-auto md:w-44 md:shrink-0 md:flex-col md:overflow-visible">
        {items.map(({ path: to, label, icon: Icon }) => {
          const active = path === to || (to === "/admin/ping" && path === "/admin/path-probes")
          return (
            <button
              key={to}
              onClick={() => go(to)}
              aria-current={active ? "page" : undefined}
              className={`flex shrink-0 items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors ${
                active ? "bg-secondary font-medium" : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <Icon className="size-4" />
              {label}
              {to === "/admin/update" && <VersionBadgeDot versions={versions} />}
            </button>
          )
        })}
      </nav>
      <div className="min-w-0 flex-1">{renderPage()}</div>
    </div>
  )
}
