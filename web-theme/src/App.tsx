import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks"
import type { ComponentType, CSSProperties } from "preact"
import {
  api,
  fetchFocusProbes,
  fetchPublicPushMonitors,
  groupsOf,
  isIncidentActive,
  useNodes,
  type FocusProbesMap,
  type MeResponse,
  type Node,
  type PublicPushMonitor,
} from "@/lib/api"
import {
  getStudioSkin,
  hasAnyHoverSection,
  isValidWallpaperUrl,
  loadConfig,
  sanitizeCustomCss,
  type LayoutId,
  type TargetCurrency,
  type ThemeConfig,
  type ViewMode,
} from "@/lib/config"
import { CountryFlag } from "@/components/Badges"
import { LinkHealthStrip } from "@/components/LinkHealthStrip"
import { TelemetryCard } from "@/components/TelemetryCard"
import { FleetOverview } from "@/components/FleetOverview"
import { cn } from "@/lib/cn"
import {
  countryDisplayName,
  expiresIn,
  fetchLiveRates,
  monthUsage,
  normalizeRegionCode,
  percent,
  remainingValue,
  useLiveRates,
} from "@/lib/format"
import { isDemoShowcaseHost, localizeDemoNodes } from "@/lib/demoPreviewNodes"
import { useI18n } from "@/lib/i18n"
import { useAppearanceState, useThemePreference, type ThemePref } from "@/components/shell/appearance"
import { useHoverController } from "@/components/shell/useHoverController"
import { SkinDrawerPanel } from "@/components/shell/SkinDrawer"
import { AppHeader, DemoBannerPill, SiteFooter, SystemBanners } from "@/components/shell/HeaderAndBanners"
import { FleetToolbar, type SortOption, type StatusFilter } from "@/components/shell/FleetToolbar"

type DetailTab = "all" | "system" | "ping" | "e2e"

type DetailProps = {
  node: Node
  historyDays: number
  showBilling: boolean
  targetCurrency: TargetCurrency
  publicPushMonitors?: PublicPushMonitor[]
  initialTab?: DetailTab
  onBack: () => void
  onShare: (node: Node) => void
}
type SecondaryViewsProps = {
  mode: "compact" | "table" | "matrix"
  nodes: Node[]
  showBilling: boolean
  targetCurrency: TargetCurrency
  onOpen: (id: number) => void
  onShare: (node: Node) => void
  onWarmDetail: () => void
}
type WorldMapProps = {
  nodes: Node[]
  onOpen: (id: number) => void
  onShare: (node: Node) => void
  onWarmDetail: () => void
}
type ShareModalProps = {
  node: Node | null
  siteName: string
  defaultCurrency: TargetCurrency
  onClose: () => void
}
type StatusPageProps = {
  slug: string
  themePref: ThemePref
  onThemeChange: (next: ThemePref) => void
}

function memoLoader<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null
  return () => (pending ??= load())
}

const loadDetail = memoLoader(() => import("@/components/NodeDetail").then((m) => m.NodeDetail as ComponentType<DetailProps>))
const loadViews = memoLoader(() => import("@/components/SecondaryViews").then((m) => m.SecondaryViews as ComponentType<SecondaryViewsProps>))
const loadMap = memoLoader(() => import("@/components/WorldMap").then((m) => m.WorldMap as ComponentType<WorldMapProps>))
const loadShare = memoLoader(() => import("@/components/ShareModal").then((m) => m.ShareModal as ComponentType<ShareModalProps>))
const loadStatusPage = memoLoader(() => import("@/components/StatusPage").then((m) => m.StatusPage as ComponentType<StatusPageProps>))

export function readStatusSlug(
  pathname = location.pathname,
  doc: Pick<Document, "querySelector"> | undefined = globalThis.document,
): string | null {
  const fromPath = pathname.match(/^\/s\/([a-z0-9-]+)\/?$/i)?.[1]
  if (fromPath) return fromPath
  if (pathname === "/" || pathname === "") {
    const meta = doc?.querySelector('meta[name="leeprobe-status-slug"]')?.getAttribute("content")?.trim()
    if (meta && /^[a-z0-9-]+$/i.test(meta)) return meta
  }
  return null
}

function useNodeIdRoute() {
  const parse = () => {
    const hit = location.pathname.match(/^\/node\/(\d+)/)
    return hit ? Number(hit[1]) : null
  }
  const [id, setId] = useState<number | null>(parse)
  useEffect(() => {
    const sync = () => setId(parse())
    addEventListener("popstate", sync)
    return () => removeEventListener("popstate", sync)
  }, [])
  const go = useCallback((next: number | null) => {
    const href = next === null ? "/" : `/node/${next}`
    if (location.pathname !== href) history.pushState({}, "", href)
    setId(next)
    scrollTo({ top: 0, behavior: "instant" as ScrollBehavior })
  }, [])
  return [id, go] as const
}

function readStorage(store: Storage, key: string): string {
  try {
    return store.getItem(key) ?? ""
  } catch {
    return ""
  }
}

function writeStorage(store: Storage, key: string, value: string) {
  try {
    store.setItem(key, value)
  } catch {}
}

function resolveGridClass(layout: LayoutId): { cls: string; hairline: boolean; border?: string } {
  const skin = getStudioSkin(layout)
  if (!skin) {
    return {
      cls: layout === "quitaview" ? "gap-4 sm:grid-cols-2 xl:grid-cols-3" : "gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4",
      hairline: false,
    }
  }
  const map: Record<string, string> = {
    "grid-1": "grid-cols-1 gap-3",
    "grid-2": "grid-cols-1 gap-4 lg:grid-cols-2",
    "grid-4": "grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4",
    "grid-hairline": "grid-cols-1 gap-px overflow-hidden rounded-xl border sm:grid-cols-2 xl:grid-cols-3",
  }
  return {
    cls: map[skin.gridMode] ?? "grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-3",
    hairline: skin.gridMode === "grid-hairline",
    border: skin.border,
  }
}

function sortMetricOf(node: Node, sortBy: SortOption, currency: TargetCurrency): number {
  const m = node.online ? node.metrics : null
  if (sortBy === "speed") return m ? m.net_rx + m.net_tx : -1
  if (sortBy === "cpu") return m?.cpu ?? -1
  if (sortBy === "mem") return m ? percent(m.mem_used, m.mem_total) : -1
  if (sortBy === "traffic") return node.traffic_limit > 0 ? percent(monthUsage(node), node.traffic_limit) : monthUsage(node) / 1e12
  if (sortBy === "expiry") return expiresIn(node) ?? 999999
  if (sortBy === "value") return remainingValue(node, currency) ?? -1
  return 0
}

export function App() {
  const { lang, t } = useI18n()
  const isDemoHost = useMemo(() => isDemoShowcaseHost(), [])
  const [demoClosed, setDemoClosed] = useState(false)
  const [themePref, setThemePref, isDarkTheme] = useThemePreference()
  const [statusSlug, setStatusSlug] = useState<string | null>(() => readStatusSlug())
  const [StatusComp, setStatusComp] = useState<ComponentType<StatusPageProps> | null>(null)
  const [me, setMe] = useState<MeResponse | null>(null)
  const [meErr, setMeErr] = useState("")
  const [config, setConfig] = useState<ThemeConfig | null>(null)

  useEffect(() => {
    const onPop = () => setStatusSlug(readStatusSlug())
    addEventListener("popstate", onPop)
    return () => removeEventListener("popstate", onPop)
  }, [])

  useEffect(() => {
    if (statusSlug) void loadStatusPage().then((Comp) => setStatusComp(() => Comp))
  }, [statusSlug])

  const siteLayout: LayoutId = config?.layout ?? "s317"
  const { activeLayout, isCustom, selectLayout, resetAppearance } = useAppearanceState(
    siteLayout,
    config?.palette ?? "p1",
    isDarkTheme,
  )

  const handleSelectLayout = useCallback(
    (next: LayoutId) => {
      const studio = getStudioSkin(next)
      if (studio) setThemePref(studio.defaultDark ? "dark" : "light")
      selectLayout(next)
    },
    [selectLayout, setThemePref],
  )

  const handleResetAppearance = useCallback(() => {
    const studio = getStudioSkin(siteLayout)
    if (studio) setThemePref(studio.defaultDark ? "dark" : "light")
    resetAppearance()
  }, [resetAppearance, setThemePref, siteLayout])

  const { nodes: rawNodes, incidents, error, closed, lastSyncedAt, syncDegraded, retryNow } = useNodes(!statusSlug)
  const nodes = useMemo(
    () => (rawNodes && isDemoHost ? localizeDemoNodes(rawNodes, lang.startsWith("en")) : rawNodes),
    [rawNodes, isDemoHost, lang],
  )

  useEffect(() => {
    const id = "leeprobe-custom-css"
    const css = sanitizeCustomCss(config?.custom_css ?? "")
    let styleEl = document.getElementById(id) as HTMLStyleElement | null
    if (!css) {
      styleEl?.remove()
      return
    }
    if (!styleEl) {
      styleEl = document.createElement("style")
      styleEl.id = id
      document.head.appendChild(styleEl)
    }
    styleEl.textContent = css
    return () => document.getElementById(id)?.remove()
  }, [config?.custom_css])

  const ratesMeta = useLiveRates()
  const [openId, navigate] = useNodeIdRoute()
  const [detailTab, setDetailTab] = useState<DetailTab>("all")
  const [focusProbes, setFocusProbes] = useState<FocusProbesMap>({})
  const [publicPushMonitors, setPublicPushMonitors] = useState<PublicPushMonitor[]>([])
  const [skinDrawerOpen, setSkinDrawerOpen] = useState(false)
  const [shareTarget, setShareTarget] = useState<Node | null | undefined>(undefined)

  const [DetailComp, setDetailComp] = useState<ComponentType<DetailProps> | null>(null)
  const [ViewsComp, setViewsComp] = useState<ComponentType<SecondaryViewsProps> | null>(null)
  const [MapComp, setMapComp] = useState<ComponentType<WorldMapProps> | null>(null)
  const [ShareComp, setShareComp] = useState<ComponentType<ShareModalProps> | null>(null)

  const openNode = useCallback(
    (id: number | null, tab: DetailTab = "all") => {
      setDetailTab(tab)
      navigate(id)
    },
    [navigate],
  )

  const warmDetail = useCallback(() => void loadDetail().then((C) => setDetailComp(() => C)), [])
  const warmViews = useCallback(() => {
    void loadViews().then((C) => setViewsComp(() => C))
    void loadMap().then((C) => setMapComp(() => C))
  }, [])
  const openShare = useCallback((target: Node | null) => {
    setShareTarget(target)
    void loadShare().then((C) => setShareComp(() => C))
  }, [])

  const pushMonitorsByNode = useMemo(() => {
    const byNode = new Map<number, PublicPushMonitor[]>()
    for (const pm of publicPushMonitors) {
      if (pm.node_id && pm.node_id > 0) {
        const arr = byNode.get(pm.node_id) ?? []
        arr.push(pm)
        byNode.set(pm.node_id, arr)
      }
    }
    return byNode
  }, [publicPushMonitors])

  const probeStripBars = config?.probe_strip_bars ?? 24
  useEffect(() => {
    if (statusSlug || closed) return
    let mounted = true
    void fetchLiveRates()
    const syncExtras = () => {
      if (typeof document !== "undefined" && document.hidden) return
      void fetchFocusProbes(probeStripBars).then((r) => mounted && r !== null && setFocusProbes(r))
      void fetchPublicPushMonitors().then((r) => mounted && r !== null && setPublicPushMonitors(r))
    }
    syncExtras()
    const iv = window.setInterval(syncExtras, 60_000)
    const onVis = () => !document.hidden && syncExtras()
    document.addEventListener("visibilitychange", onVis)
    return () => {
      mounted = false
      window.clearInterval(iv)
      document.removeEventListener("visibilitychange", onVis)
    }
  }, [statusSlug, closed, probeStripBars, lang])

  useEffect(() => {
    if (openId !== null) warmDetail()
  }, [openId, warmDetail])

  const [userView, setUserView] = useState<ViewMode | null>(() => {
    const saved = readStorage(localStorage, "view_mode")
    return saved === "grid" || saved === "compact" || saved === "table" || saved === "matrix" || saved === "map"
      ? saved
      : null
  })
  const activeView: ViewMode = userView ?? config?.default_view ?? "grid"

  useEffect(() => {
    if (activeView === "map") void loadMap().then((C) => setMapComp(() => C))
    else if (activeView !== "grid") void loadViews().then((C) => setViewsComp(() => C))
  }, [activeView])

  const selectView = (next: ViewMode) => {
    setUserView(next)
    writeStorage(localStorage, "view_mode", next)
  }

  const hoverEnabled = config ? hasAnyHoverSection(config) : false
  const hoverNeedsHistory = Boolean(config && (config.hover_show_latency || config.hover_show_resources))
  const hoverSeries: "all" | "metrics" | "ping" =
    config?.hover_show_latency && config?.hover_show_resources
      ? "all"
      : config?.hover_show_latency
        ? "ping"
        : "metrics"
  const onlineIdsKey = useMemo(() => (nodes ?? []).filter((n) => n.online).map((n) => n.id).join(","), [nodes])

  const hover = useHoverController({
    enabled: hoverEnabled,
    needsHistory: hoverNeedsHistory,
    series: hoverSeries,
    onlineIdsKey,
    suspended: Boolean(statusSlug || openId !== null || shareTarget !== undefined || skinDrawerOpen || activeView !== "grid"),
  })

  const [query, setQuery] = useState("")
  const [groupMode, setGroupMode] = useState<"group" | "region">(() =>
    readStorage(localStorage, "lp_group_mode") === "region" ? "region" : "group",
  )
  const [group, setGroup] = useState<string | null>(null)
  const [region, setRegion] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
  const [sortBy, setSortBy] = useState<SortOption>("default")
  const [sortAsc, setSortAsc] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [dismissedNotice, setDismissedNotice] = useState(() => readStorage(sessionStorage, "dismissed_notice"))
  const [dismissedIncKey, setDismissedIncKey] = useState(() => readStorage(sessionStorage, "dismissed_incidents"))

  const changeGroupMode = (next: "group" | "region") => {
    setGroupMode(next)
    writeStorage(localStorage, "lp_group_mode", next)
  }

  useEffect(() => {
    if (statusSlug) return
    const onSlash = (e: KeyboardEvent) => {
      if (e.key !== "/" || openId !== null || shareTarget !== undefined) return
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
      e.preventDefault()
      searchInputRef.current?.focus()
    }
    addEventListener("keydown", onSlash)
    return () => removeEventListener("keydown", onSlash)
  }, [openId, shareTarget, statusSlug])

  const loadMe = useCallback(
    () =>
      api<MeResponse>("/me")
        .then((res) => {
          setMe(res)
          setMeErr("")
        })
        .catch((e: Error) => setMeErr(e.message)),
    [],
  )

  useEffect(() => {
    if (statusSlug) return
    void loadMe()
    void loadConfig().then(setConfig)
  }, [loadMe, statusSlug])

  useEffect(() => {
    if (!statusSlug && closed) void loadMe()
  }, [closed, loadMe, statusSlug])

  useEffect(() => {
    if (!statusSlug && me && !me.public_page && !me.authed) location.href = "/admin/"
  }, [me, statusSlug])

  const baseSorted = useMemo(() => [...(nodes ?? [])].sort((a, b) => a.sort - b.sort || a.id - b.id), [nodes])
  const selectedNode = useMemo(() => baseSorted.find((n) => n.id === openId) ?? null, [baseSorted, openId])

  const rawName = me?.site_name?.trim() || ""
  const brandSiteName = !rawName || /^(monitor|aurora monitor|lee-probe)$/i.test(rawName) ? "RustProbe" : rawName

  useEffect(() => {
    if (!statusSlug) document.title = [selectedNode?.name, brandSiteName].filter(Boolean).join(" · ")
  }, [selectedNode?.name, brandSiteName, statusSlug])

  const groups = useMemo(() => groupsOf(baseSorted), [baseSorted])
  const { groupCounts, ungroupedCount, regionEntries } = useMemo(() => {
    const gMap = new Map<string, number>()
    const rMap = new Map<string, number>()
    let ungrouped = 0
    for (const n of baseSorted) {
      if (n.group) gMap.set(n.group, (gMap.get(n.group) ?? 0) + 1)
      else ungrouped += 1
      const rc = normalizeRegionCode(n.country)
      rMap.set(rc, (rMap.get(rc) ?? 0) + 1)
    }
    const regions = [...rMap.entries()].sort((a, b) => {
      if (a[0] === "" && b[0] !== "") return 1
      if (b[0] === "" && a[0] !== "") return -1
      return b[1] - a[1] || a[0].localeCompare(b[0])
    })
    return { groupCounts: gMap, ungroupedCount: ungrouped, regionEntries: regions }
  }, [baseSorted])

  const validGroup = group === null || (group === "" ? ungroupedCount > 0 : groups.includes(group)) ? group : null
  const validRegion = region === null || regionEntries.some(([c]) => c === region) ? region : null

  const groupNodes = useMemo(() => {
    if (groupMode === "region") {
      return validRegion === null ? baseSorted : baseSorted.filter((n) => normalizeRegionCode(n.country) === validRegion)
    }
    return validGroup === null ? baseSorted : baseSorted.filter((n) => (n.group ?? "") === validGroup)
  }, [baseSorted, groupMode, validGroup, validRegion])

  const summaryGroupKey =
    groupMode === "region" ? (validRegion === null ? null : `__region:${validRegion}`) : validGroup
  const targetCurrency = config?.target_currency ?? "CNY"

  const filteredNodes = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const matched = groupNodes.filter((n) => {
      if (statusFilter === "online" && !n.online) return false
      if (statusFilter === "offline" && n.online) return false
      if (statusFilter === "expiring") {
        const d = expiresIn(n)
        if (d === null || d > 7) return false
      }
      if (!needle) return true
      const m = n.metrics
      const fields = [
        n.name,
        n.group ?? "",
        n.country,
        countryDisplayName(n.country, "zh-CN"),
        countryDisplayName(n.country, lang),
        n.os,
        n.virt,
        n.cpu_name,
        n.public_remark ?? "",
        n.remark ?? "",
        m?.gpus?.map((g) => g.name).join(" ") ?? "",
        m?.containers?.map((c) => c.name).join(" ") ?? "",
        m?.routes?.map((r) => `${r.carrier} ${r.line} ${r.detail}`).join(" ") ?? "",
        m?.unlocks?.filter((u) => u.status === "ok" || u.status === "org").map((u) => `${u.service} ${u.region}`).join(" ") ?? "",
        m?.services?.map((s) => s.name).join(" ") ?? "",
      ]
      return fields.join(" ").toLowerCase().includes(needle)
    })

    if (sortBy === "default") return matched
    const sign = sortBy === "expiry" ? (sortAsc ? -1 : 1) : sortAsc ? 1 : -1
    return [...matched].sort(
      (a, b) => (sortMetricOf(a, sortBy, targetCurrency) - sortMetricOf(b, sortBy, targetCurrency)) * sign,
    )
  }, [groupNodes, query, statusFilter, sortBy, sortAsc, targetCurrency, ratesMeta.updatedAt, lang])

  const activeIncidents = useMemo(() => incidents.filter(isIncidentActive), [incidents])
  const activeIncKey = useMemo(
    () => activeIncidents.map((i) => `${i.id}:${i.status}:${i.updated_at ?? ""}`).join("|"),
    [activeIncidents],
  )

  if (statusSlug) {
    return StatusComp ? (
      <StatusComp slug={statusSlug} themePref={themePref} onThemeChange={setThemePref} />
    ) : (
      <div className="grid min-h-svh place-items-center p-6 text-sm text-muted-foreground">
        <div className="flex items-center gap-2.5">
          <span className="size-2 rounded-full bg-brand dot-pulse" />
          <span>{t("spLoading")}</span>
        </div>
      </div>
    )
  }

  if (!me) {
    return (
      <div className="grid min-h-svh place-items-center p-6 text-sm text-muted-foreground">
        {meErr ? (
          <div className="surface space-y-3 p-6 text-center">
            <p role="alert" className="text-danger">{meErr}</p>
            <button type="button" onClick={loadMe} className="rounded-lg bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground">
              {t("retry")}
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2.5">
            <span className="size-2 rounded-full bg-brand dot-pulse" />
            <span>{t("connecting")}</span>
          </div>
        )}
      </div>
    )
  }

  if (!me.public_page && !me.authed) return null

  const hasWallpaper = isValidWallpaperUrl(config?.wallpaper_url)
  const wpStyle: CSSProperties | undefined =
    hasWallpaper && config
      ? ({
          "--wp-card-opacity": `${Math.round(config.card_opacity * 100)}%`,
          "--wp-blur": `${Math.max(8, Math.round(config.wallpaper_blur * 0.85))}px`,
        } as CSSProperties)
      : undefined

  const renderGridCards = (list: Node[]) => {
    const grid = resolveGridClass(activeLayout)
    return (
      <div
        className={cn("grid items-stretch", grid.cls)}
        style={grid.hairline && grid.border ? { background: grid.border, borderColor: grid.border } : undefined}
      >
        {list.map((node) => (
          <TelemetryCard
            key={node.id}
            node={node}
            layout={activeLayout}
            isDark={isDarkTheme}
            showBilling={config!.show_billing}
            showCardRoutes={config!.card_show_routes}
            showCardUnlocks={config!.card_show_unlocks}
            showSla={config!.show_sla}
            slaStyle={config!.sla_style}
            slaStripBars={config!.sla_strip_bars}
            targetCurrency={config!.target_currency}
            focusProbes={focusProbes[String(node.id)]}
            pushMonitors={pushMonitorsByNode.get(node.id)}
            probeStripBars={config!.probe_strip_bars}
            pushStripBars={config!.push_strip_bars}
            probePlaceholder={config!}
            onOpen={openNode}
            onShare={openShare}
            onWarmDetail={warmDetail}
            onHoverEnter={hoverEnabled ? hover.onCardEnter : undefined}
            onHoverLeave={hoverEnabled ? hover.onCardLeave : undefined}
          />
        ))}
      </div>
    )
  }

  const renderGridView = () => {
    if (groupMode === "region" && validRegion === null) {
      const grouped = new Map<string, Node[]>()
      for (const n of filteredNodes) {
        const cc = normalizeRegionCode(n.country)
        const list = grouped.get(cc)
        if (list) list.push(n)
        else grouped.set(cc, [n])
      }
      const sections = [...grouped.entries()].sort((a, b) => {
        if (a[0] === "" && b[0] !== "") return 1
        if (b[0] === "" && a[0] !== "") return -1
        return b[1].length - a[1].length || a[0].localeCompare(b[0])
      })
      if (sections.length >= 2) {
        return (
          <div className="space-y-5">
            {sections.map(([code, list]) => (
              <section key={`sec=${code}`} className="space-y-2.5">
                <div className="flex items-center justify-between gap-2 px-1">
                  <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    {code && <CountryFlag code={code} />}
                    <span>{code ? countryDisplayName(code, lang) : t("unknownRegion")}</span>
                    {code && <span className="font-mono text-[10px] font-normal text-muted-foreground">{code}</span>}
                    <span className="tnum rounded-full bg-muted px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                      {list.filter((n) => n.online).length}/{list.length} {t("online")}
                    </span>
                  </div>
                </div>
                {renderGridCards(list)}
              </section>
            ))}
          </div>
        )
      }
    }
    return renderGridCards(filteredNodes)
  }

  const hoverTargetNode =
    hoverEnabled && hover.preview && hover.HoverComp && config && openId === null && activeView === "grid"
      ? baseSorted.find((n) => n.id === hover.preview!.nodeId) ?? null
      : null

  return (
    <div className={cn("relative flex min-h-svh flex-col pb-4", hasWallpaper && "has-wallpaper")} style={wpStyle}>
      {hasWallpaper && config && (
        <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-0 overflow-hidden">
          <div
            className="absolute -inset-6 bg-cover bg-center bg-no-repeat"
            style={{
              backgroundImage: `url("${config.wallpaper_url}")`,
              filter: config.wallpaper_blur > 0 ? `blur(${config.wallpaper_blur}px)` : undefined,
              transform: config.wallpaper_blur > 0 ? "scale(1.06)" : undefined,
            }}
          />
          <div className="absolute inset-0 bg-background/35 dark:bg-background/52" />
        </div>
      )}

      <div className="rp-scale-shell flex flex-1 flex-col">
        <AppHeader
          brandSiteName={brandSiteName}
          selectedNodeName={selectedNode?.name}
          inDetail={openId !== null}
          activeView={activeView}
          activeLayout={activeLayout}
          themePref={themePref}
          isDarkTheme={isDarkTheme}
          skinDrawerOpen={skinDrawerOpen}
          me={me}
          onHome={() => openNode(null)}
          onSelectView={selectView}
          onWarmViews={warmViews}
          onOpenShare={() => openShare(null)}
          onToggleSkinDrawer={() => setSkinDrawerOpen((v) => !v)}
          onThemeToggle={setThemePref}
        />

        <main className="relative z-10 mx-auto w-full max-w-[1440px] flex-1 space-y-4 px-4 pt-4 sm:px-6">
          <SystemBanners
            hasNodes={nodes !== null}
            syncDegraded={syncDegraded}
            error={error}
            lastSyncedAt={lastSyncedAt}
            onRetry={retryNow}
            activeIncidents={activeIncidents}
            activeIncKey={activeIncKey}
            dismissedIncKey={dismissedIncKey}
            onDismissIncidents={() => {
              setDismissedIncKey(activeIncKey)
              writeStorage(sessionStorage, "dismissed_incidents", activeIncKey)
            }}
            notice={config?.notice}
            showNotice={Boolean(config?.notice && config.notice !== dismissedNotice)}
            onDismissNotice={() => {
              if (!config) return
              setDismissedNotice(config.notice)
              writeStorage(sessionStorage, "dismissed_notice", config.notice)
            }}
          />

          {openId !== null ? (
            !nodes || !config ? (
              <div className="space-y-4">
                <div className="surface h-20 animate-pulse bg-muted/40" />
                <div className="surface h-80 animate-pulse bg-muted/40" />
              </div>
            ) : selectedNode ? (
              DetailComp ? (
                <DetailComp
                  node={selectedNode}
                  historyDays={me.history_days ?? 30}
                  showBilling={config.show_billing}
                  targetCurrency={config.target_currency}
                  publicPushMonitors={publicPushMonitors}
                  initialTab={detailTab}
                  onBack={() => openNode(null)}
                  onShare={openShare}
                />
              ) : (
                <div className="space-y-4">
                  <div className="surface h-24 animate-pulse bg-muted/40" />
                  <div className="grid gap-4 lg:grid-cols-2">
                    <div className="surface h-52 animate-pulse bg-muted/40" />
                    <div className="surface h-52 animate-pulse bg-muted/40" />
                  </div>
                </div>
              )
            ) : (
              <div className="surface py-16 text-center text-sm text-muted-foreground">
                节点不存在或未公开显示。
                <button type="button" onClick={() => openNode(null)} className="ml-2 text-brand underline">
                  返回节点列表
                </button>
              </div>
            )
          ) : !nodes || !config ? (
            <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="surface h-64 animate-pulse bg-muted/40" />
              ))}
            </div>
          ) : (
            <>
              <LinkHealthStrip
                monitors={publicPushMonitors}
                onOpenNode={(nodeId, tab) => openNode(nodeId, tab ?? "e2e")}
              />

              {config.show_summary && (
                <FleetOverview
                  nodes={groupNodes}
                  group={summaryGroupKey}
                  layout={activeLayout}
                  showBilling={config.show_billing}
                  targetCurrency={config.target_currency}
                />
              )}

              <FleetToolbar
                totalCount={baseSorted.length}
                groupMode={groupMode}
                onGroupModeChange={changeGroupMode}
                groups={groups}
                groupCounts={groupCounts}
                ungroupedCount={ungroupedCount}
                validGroup={validGroup}
                onSelectGroup={setGroup}
                regionEntries={regionEntries}
                validRegion={validRegion}
                onSelectRegion={setRegion}
                query={query}
                onQueryChange={setQuery}
                searchInputRef={searchInputRef}
                statusFilter={statusFilter}
                onStatusFilterChange={setStatusFilter}
                activeView={activeView}
                sortBy={sortBy}
                onSortByChange={setSortBy}
                sortAsc={sortAsc}
                onToggleSortAsc={() => setSortAsc((v) => !v)}
                showBilling={config.show_billing}
              />

              {!baseSorted.length ? (
                <div className="surface py-16 text-center text-sm text-muted-foreground">{t("noNodes")}</div>
              ) : !filteredNodes.length ? (
                <div className="surface py-14 text-center text-sm text-muted-foreground">
                  {t("noMatch")}
                  <button
                    type="button"
                    onClick={() => {
                      setQuery("")
                      setStatusFilter("all")
                      setGroup(null)
                      setRegion(null)
                    }}
                    className="ml-2 text-brand underline"
                  >
                    {t("resetFilter")}
                  </button>
                </div>
              ) : activeView === "grid" ? (
                renderGridView()
              ) : activeView === "map" ? (
                MapComp ? (
                  <MapComp
                    nodes={filteredNodes}
                    onOpen={(id) => openNode(id, "all")}
                    onShare={openShare}
                    onWarmDetail={warmDetail}
                  />
                ) : (
                  <div className="surface h-96 animate-pulse bg-muted/40" />
                )
              ) : ViewsComp ? (
                <ViewsComp
                  mode={activeView}
                  nodes={filteredNodes}
                  showBilling={config.show_billing}
                  targetCurrency={config.target_currency}
                  onOpen={(id) => openNode(id, "all")}
                  onShare={openShare}
                  onWarmDetail={warmDetail}
                />
              ) : (
                <div className="surface h-64 animate-pulse bg-muted/40" />
              )}
            </>
          )}
        </main>

        <SiteFooter />
      </div>

      {isDemoHost && !demoClosed && <DemoBannerPill onClose={() => setDemoClosed(true)} />}

      <SkinDrawerPanel
        open={skinDrawerOpen}
        setOpen={setSkinDrawerOpen}
        activeLayout={activeLayout}
        defaultLayout={siteLayout}
        isDark={isDarkTheme}
        isCustom={isCustom}
        onSelectLayout={handleSelectLayout}
        onReset={handleResetAppearance}
      />

      {hoverTargetNode && hover.HoverComp && hover.preview && config && (
        <hover.HoverComp
          key={hoverTargetNode.id}
          node={hoverTargetNode}
          layout={hover.preview.layout}
          hoverConfig={config}
          targetCurrency={config.target_currency}
          popoverRef={hover.popoverElRef}
          onEnter={hover.onPopoverEnter}
          onLeave={hover.onPopoverLeave}
          onClose={hover.dismiss}
          onOpenDetail={(id) => openNode(id, "all")}
        />
      )}

      {shareTarget !== undefined && ShareComp && config && (
        <ShareComp
          node={shareTarget === null ? null : (baseSorted.find((n) => n.id === shareTarget.id) ?? shareTarget)}
          siteName={brandSiteName}
          defaultCurrency={config.target_currency}
          onClose={() => setShareTarget(undefined)}
        />
      )}
    </div>
  )
}
