import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks"
import type { ComponentType, CSSProperties } from "preact"
import {
  api,
  fetchFocusProbes,
  fetchNodeHistory,
  fetchPublicPushMonitors,
  groupsOf,
  incidentBody,
  isIncidentActive,
  peekNodeHistory,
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
  LAYOUT_IDS,
  layoutPaletteToLegacySkin,
  LEGACY_SKIN_MAP,
  loadConfig,
  PALETTE_IDS,
  resolveStudioSkin,
  sanitizeCustomCss,
  SKIN_IDS,
  STUDIO_SKINS,
  type HoverPanoramaConfig,
  type LayoutId,
  type PaletteId,
  type SkinId,
  type TargetCurrency,
  type ThemeConfig,
  type ViewMode,
} from "@/lib/config"
import { CountryFlag, LangSwitcher } from "@/components/Badges"
import {
  IconAlert,
  IconChevronDown,
  IconChevronRight,
  IconGlobe,
  IconGrid,
  IconMatrix,
  IconMegaphone,
  IconMoon,
  IconPalette,
  IconRefresh,
  IconRows,
  IconSearch,
  IconSettings,
  IconShare,
  IconSort,
  IconSun,
  IconSystem,
  IconTable,
  IconX,
} from "@/components/Icons"
import { LinkHealthStrip } from "@/components/LinkHealthStrip"
import { NodeCard } from "@/components/NodeCard"
import { Summary } from "@/components/Summary"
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
import {
  computeHoverPopoverLayout,
  HOVER_BRIDGE_GRACE_MS,
  HOVER_OPEN_DELAY_MS,
  isHeadingTowardPopover,
  snapshotRect,
  type CardRectSnapshot,
  type HoverPopoverLayout,
} from "@/lib/hoverIntent"
import { isDemoShowcaseHost, localizeDemoNodes } from "@/lib/demoPreviewNodes"
import { useI18n } from "@/lib/i18n"

type ThemePref = "light" | "dark" | "system"
type StatusFilter = "all" | "online" | "offline" | "expiring"
type SortOption = "default" | "speed" | "cpu" | "mem" | "traffic" | "expiry" | "value"
type DetailTab = "all" | "system" | "ping" | "e2e"

const SYNC_CLOCK = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
})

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

type HoverPanoramaProps = {
  node: Node
  layout: HoverPopoverLayout
  hoverConfig: HoverPanoramaConfig
  targetCurrency: TargetCurrency
  popoverRef: { current: HTMLDivElement | null }
  onEnter: () => void
  onLeave: (relatedTarget: EventTarget | null) => void
  onClose: () => void
  onOpenDetail: (id: number) => void
}

let hoverPanoramaPromise: Promise<ComponentType<HoverPanoramaProps>> | null = null
function fetchHoverPanoramaChunk() {
  if (!hoverPanoramaPromise) {
    hoverPanoramaPromise = import("@/components/HoverPanorama").then((m) => m.HoverPanorama)
  }
  return hoverPanoramaPromise
}

let detailPromise: Promise<ComponentType<DetailProps>> | null = null
function fetchDetailChunk() {
  if (!detailPromise) detailPromise = import("@/components/NodeDetail").then((m) => m.NodeDetail)
  return detailPromise
}

let viewsPromise: Promise<ComponentType<SecondaryViewsProps>> | null = null
function fetchViewsChunk() {
  if (!viewsPromise) viewsPromise = import("@/components/SecondaryViews").then((m) => m.SecondaryViews)
  return viewsPromise
}

let mapPromise: Promise<ComponentType<WorldMapProps>> | null = null
function fetchMapChunk() {
  if (!mapPromise) mapPromise = import("@/components/WorldMap").then((m) => m.WorldMap)
  return mapPromise
}

let sharePromise: Promise<ComponentType<ShareModalProps>> | null = null
function fetchShareChunk() {
  if (!sharePromise) sharePromise = import("@/components/ShareModal").then((m) => m.ShareModal)
  return sharePromise
}

let statusPagePromise: Promise<ComponentType<StatusPageProps>> | null = null
function fetchStatusPageChunk() {
  if (!statusPagePromise) statusPagePromise = import("@/components/StatusPage").then((m) => m.StatusPage)
  return statusPagePromise
}

export function readStatusSlug(
  pathname = location.pathname,
  doc: Pick<Document, "querySelector"> | undefined = globalThis.document,
): string | null {
  const pathMatch = pathname.match(/^\/s\/([a-z0-9-]+)\/?$/i)?.[1]
  if (pathMatch) return pathMatch
  if (pathname === "/" || pathname === "") {
    const meta = doc?.querySelector('meta[name="leeprobe-status-slug"]')?.getAttribute("content")?.trim()
    if (meta && /^[a-z0-9-]+$/i.test(meta)) return meta
  }
  return null
}

function useNodeRoute() {
  const read = () => {
    const m = location.pathname.match(/^\/node\/(\d+)/)
    return m ? Number(m[1]) : null
  }
  const [nodeId, setNodeId] = useState<number | null>(read)

  useEffect(() => {
    const onPop = () => setNodeId(read())
    addEventListener("popstate", onPop)
    return () => removeEventListener("popstate", onPop)
  }, [])

  const navigate = useCallback((nextId: number | null) => {
    const path = nextId === null ? "/" : `/node/${nextId}`
    if (location.pathname !== path) history.pushState({}, "", path)
    setNodeId(nextId)
    scrollTo({ top: 0, behavior: "instant" as ScrollBehavior })
  }, [])

  return [nodeId, navigate] as const
}

const DARK_MQ = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null

function readUrlPreviewLayout(): LayoutId | undefined {
  try {
    const p = new URLSearchParams(window.location.search)
    const raw = (p.get("layout") ?? p.get("skin") ?? "").trim()
    return raw && LAYOUT_IDS.has(raw) ? (raw as LayoutId) : undefined
  } catch {
    return undefined
  }
}

function readUrlPreviewMode(): ThemePref | undefined {
  try {
    const p = new URLSearchParams(window.location.search)
    const raw = (p.get("mode") ?? "").trim().toLowerCase()
    return raw === "light" || raw === "dark" || raw === "system" ? raw : undefined
  } catch {
    return undefined
  }
}

function readUrlCardFxMode(): "off" | "subtle" {
  try {
    const raw = (new URLSearchParams(window.location.search).get("fx") ?? "").trim().toLowerCase()
    return raw === "subtle" || raw === "soft" || raw === "on" ? "subtle" : "off"
  } catch {
    return "off"
  }
}

function useTriTheme() {
  const [pref, setPref] = useState<ThemePref>(() => {
    const urlMode = readUrlPreviewMode()
    if (urlMode) return urlMode
    // When opening a direct `?layout=<id>` preview without explicit `?mode=`, start in that skin's signature tone (4 light / 4 dark) without mutating localStorage
    const urlLayout = readUrlPreviewLayout()
    const urlStudio = urlLayout ? getStudioSkin(urlLayout) : null
    if (urlStudio) return urlStudio.defaultDark ? "dark" : "light"
    try {
      const v = localStorage.getItem("theme")
      if (v === "light" || v === "dark") return v
      // Honor saved skin's signature default tone (4 light / 4 dark) when no explicit light/dark override is set
      const savedLayout = localStorage.getItem("lp_layout")
      const savedStudio = savedLayout ? getStudioSkin(savedLayout) : null
      if (savedStudio) return savedStudio.defaultDark ? "dark" : "light"
      return "light"
    } catch {
      return "light"
    }
  })

  const [sysDark, setSysDark] = useState(() => DARK_MQ?.matches ?? false)

  useEffect(() => {
    if (!DARK_MQ) return
    const handler = (e: MediaQueryListEvent) => setSysDark(e.matches)
    DARK_MQ.addEventListener("change", handler)
    return () => DARK_MQ.removeEventListener("change", handler)
  }, [])

  const isDark = pref === "dark" || (pref === "system" && sysDark)

  useEffect(() => {
    document.documentElement.classList.toggle("dark", isDark)
  }, [isDark])

  const changeTheme = useCallback((next: ThemePref) => {
    try {
      if (next === "system") localStorage.removeItem("theme")
      else localStorage.setItem("theme", next)
    } catch {}
    const nextDark = next === "dark" || (next === "system" && (DARK_MQ?.matches ?? false))
    document.documentElement.classList.toggle("dark", nextDark)
    setPref(next)
  }, [])

  return [pref, changeTheme, isDark] as const
}

const STUDIO_CSS_VARS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--border",
  "--ring",
  "--brand",
  "--online",
  "--maint",
  "--offline",
  "--warn",
  "--danger",
  "--bar-track",
  "--radius",
  "--studio-bg",
  "--studio-card",
  "--studio-border",
  "--studio-sub",
] as const

function applyLayoutPaletteDom(layout: LayoutId, palette: PaletteId, isDark: boolean) {
  const root = document.documentElement
  root.dataset.layout = layout
  root.dataset.palette = palette
  root.dataset.skin = layoutPaletteToLegacySkin(layout, palette)
  root.dataset.cardFx = readUrlCardFxMode()

  const studio = resolveStudioSkin(layout, isDark)
  if (studio) {
    root.dataset.studio = "1"
    root.dataset.studioTone = studio.dark ? "dark" : "light"
    root.classList.toggle("dark", studio.dark)
    root.style.setProperty("--background", studio.pageBg)
    root.style.setProperty("--foreground", studio.fg)
    root.style.setProperty("--card", studio.cardSolid)
    root.style.setProperty("--card-foreground", studio.fg)
    root.style.setProperty("--popover", studio.cardSolid)
    root.style.setProperty("--primary", studio.accent)
    root.style.setProperty("--primary-foreground", studio.dark ? "#090b10" : "#ffffff")
    root.style.setProperty("--secondary", studio.subBg)
    root.style.setProperty("--secondary-foreground", studio.fg)
    root.style.setProperty("--muted", studio.subBg)
    root.style.setProperty("--muted-foreground", studio.muted)
    root.style.setProperty("--accent", studio.subBg)
    root.style.setProperty("--accent-foreground", studio.fg)
    root.style.setProperty("--border", studio.border)
    root.style.setProperty("--ring", studio.accent)
    root.style.setProperty("--brand", studio.accent)
    root.style.setProperty("--online", studio.okHex)
    root.style.setProperty("--maint", studio.dark ? "#38bdf8" : "#0284c7")
    root.style.setProperty("--offline", studio.muted)
    root.style.setProperty("--warn", studio.dark ? "#fbbf24" : "#d97706")
    root.style.setProperty("--danger", studio.offHex)
    root.style.setProperty("--bar-track", studio.trackBg)
    root.style.setProperty("--radius", studio.sharp ? "0.375rem" : studio.glass ? "1.125rem" : "0.875rem")
    root.style.setProperty("--studio-bg", studio.bgCss)
    root.style.setProperty("--studio-card", studio.cardBg)
    root.style.setProperty("--studio-border", studio.border)
    root.style.setProperty("--studio-sub", studio.subBg)
  } else {
    delete root.dataset.studio
    delete root.dataset.studioTone
    for (const k of STUDIO_CSS_VARS) root.style.removeProperty(k)
  }
}

function useLayoutPalette(siteLayout: LayoutId, sitePalette: PaletteId, isDark: boolean) {
  const [userPref, setUserPref] = useState<{ layout?: LayoutId; palette?: PaletteId }>(() => {
    // Allow `?layout=<id>` preview without mutating visitor localStorage
    const urlLayout = readUrlPreviewLayout()
    if (urlLayout) return { layout: urlLayout }
    try {
      const savedLayout = localStorage.getItem("lp_layout")
      const savedPalette = localStorage.getItem("lp_palette")
      if (savedLayout && LAYOUT_IDS.has(savedLayout)) {
        return {
          layout: savedLayout as LayoutId,
          palette: savedPalette && PALETTE_IDS.has(savedPalette) ? (savedPalette as PaletteId) : undefined,
        }
      }
      if (savedPalette && PALETTE_IDS.has(savedPalette)) {
        return { palette: savedPalette as PaletteId }
      }
      const legacySkin = localStorage.getItem("skin")
      if (legacySkin && SKIN_IDS.has(legacySkin)) {
        return LEGACY_SKIN_MAP[legacySkin as SkinId]
      }
      return {}
    } catch {
      return {}
    }
  })

  const activeLayout: LayoutId = userPref.layout ?? siteLayout
  const activePalette: PaletteId = userPref.palette ?? sitePalette
  const isCustom = userPref.layout !== undefined || userPref.palette !== undefined

  useEffect(() => {
    applyLayoutPaletteDom(activeLayout, activePalette, isDark)
  }, [activeLayout, activePalette, isDark])

  const selectLayout = useCallback(
    (nextLayout: LayoutId) => {
      try {
        localStorage.setItem("lp_layout", nextLayout)
        if (userPref.palette) localStorage.setItem("lp_palette", userPref.palette)
        localStorage.removeItem("skin")
        const url = new URL(window.location.href)
        if (url.searchParams.has("layout") || url.searchParams.has("skin")) {
          url.searchParams.delete("skin")
          url.searchParams.set("layout", nextLayout)
          history.replaceState({}, "", url.pathname + url.search + url.hash)
        }
      } catch {}
      applyLayoutPaletteDom(nextLayout, activePalette, isDark)
      setUserPref((prev) => ({ ...prev, layout: nextLayout }))
    },
    [activePalette, isDark, userPref.palette],
  )

  const selectPalette = useCallback(
    (nextPalette: PaletteId) => {
      try {
        if (userPref.layout) localStorage.setItem("lp_layout", userPref.layout)
        localStorage.setItem("lp_palette", nextPalette)
        localStorage.removeItem("skin")
      } catch {}
      applyLayoutPaletteDom(activeLayout, nextPalette, isDark)
      setUserPref((prev) => ({ ...prev, palette: nextPalette }))
    },
    [activeLayout, isDark, userPref.layout],
  )

  const resetAppearance = useCallback(() => {
    try {
      localStorage.removeItem("lp_layout")
      localStorage.removeItem("lp_layout_light")
      localStorage.removeItem("lp_layout_dark")
      localStorage.removeItem("lp_palette")
      localStorage.removeItem("skin")
    } catch {}
    applyLayoutPaletteDom(siteLayout, sitePalette, isDark)
    setUserPref({})
  }, [siteLayout, sitePalette, isDark])

  return { activeLayout, activePalette, isCustom, selectLayout, selectPalette, resetAppearance }
}

function SkinDrawerTrigger({
  activeLayout,
  open,
  onToggle,
}: {
  activeLayout: LayoutId
  open: boolean
  onToggle: () => void
}) {
  const { lang, t } = useI18n()
  const isEn = lang.startsWith("en")
  const activeStudio = getStudioSkin(activeLayout) ?? STUDIO_SKINS[0]
  const btnSwatch: [string, string, string] = activeStudio.swatch
  const btnTitle = `${t("skinTitle")} · ${isEn ? activeStudio.nameEn : activeStudio.shortName}`

  return (
    <button
      type="button"
      title={btnTitle}
      aria-label={t("skinTitle")}
      aria-expanded={open}
      onClick={onToggle}
      className="inline-flex h-8 items-center gap-1.5 rounded-lg border bg-card px-2 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-accent"
    >
      <IconPalette className="size-3.5 text-brand" />
      <span className="inline-flex items-center -space-x-1">
        <span
          className="size-2 rounded-full ring-1 ring-black/15 dark:ring-white/25"
          style={{ background: btnSwatch[1] }}
        />
        <span
          className="size-2 rounded-full ring-1 ring-black/15 dark:ring-white/25"
          style={{ background: btnSwatch[2] }}
        />
      </span>
    </button>
  )
}

const CURATED_SKIN_IDS = new Set<string>(["s317", "s516", "s06", "s94", "s256", "s788", "s356", "s374"])
const CURATED_SKINS = STUDIO_SKINS.filter((s) => CURATED_SKIN_IDS.has(s.id))

/** Viewport-level right-side skin drawer (rendered OUTSIDE <header> so backdrop-blur never clips fixed positioning). */
function SkinDrawerPanel({
  open,
  setOpen,
  activeLayout,
  defaultLayout,
  isDark,
  isCustom,
  onSelectLayout,
  onReset,
}: {
  open: boolean
  setOpen: (v: boolean) => void
  activeLayout: LayoutId
  defaultLayout: LayoutId
  isDark: boolean
  isCustom: boolean
  onSelectLayout: (next: LayoutId) => void
  onReset: () => void
}) {
  const { lang, t } = useI18n()
  const isEn = lang.startsWith("en")
  const [layoutFilter, setLayoutFilter] = useState<"all" | "multi" | "wide">("all")
  const [skinQuery, setSkinQuery] = useState("")

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("keydown", onKey)
    }
  }, [open, setOpen])

  const activeStudio = resolveStudioSkin(activeLayout, isDark) ?? CURATED_SKINS[0]

  const filteredStudios = useMemo(() => {
    const q = skinQuery.trim().toLowerCase()
    return CURATED_SKINS.filter((s) => {
      if (layoutFilter === "wide" && s.gridMode !== "grid-1") return false
      if (layoutFilter === "multi" && s.gridMode === "grid-1") return false
      if (!q) return true
      return `${s.name} ${s.shortName} ${s.nameEn} ${s.group} ${s.desc} ${s.descEn}`.toLowerCase().includes(q)
    })
  }, [layoutFilter, skinQuery])

  const stepStudio = (dir: number) => {
    const list = filteredStudios.length > 0 ? filteredStudios : CURATED_SKINS
    const idx = list.findIndex((s) => s.id === activeLayout)
    const next = list[(idx + dir + list.length) % list.length]
    if (next) onSelectLayout(next.id)
  }

  return (
    <>
      {open && (
        <>
          <div
            aria-hidden="true"
            onClick={() => setOpen(false)}
            className="fixed inset-0 z-[48] bg-transparent"
          />
          <aside
            role="dialog"
            aria-label={isEn ? "Curated Theme Switcher" : "右侧精选皮肤切换栏"}
            className="fixed inset-y-0 right-0 z-50 flex h-[100dvh] w-[min(22rem,92vw)] flex-col border-l border-border/80 shadow-[-12px_0_32px_rgba(0,0,0,0.14)]"
            style={{ backgroundColor: "var(--popover)" }}
          >
            <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3.5 py-3">
              <div className="flex min-w-0 items-center gap-2">
                <IconPalette className="size-4 shrink-0 text-brand" />
                <div className="min-w-0">
                  <div className="truncate text-xs font-bold text-foreground">
                    {isEn ? `Curated Themes · ${CURATED_SKINS.length}` : `精选皮肤 · ${CURATED_SKINS.length} 套`}
                  </div>
                  <div className="truncate text-[10px] text-muted-foreground">
                    {isEn ? activeStudio.nameEn : activeStudio.shortName}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => stepStudio(-1)}
                  title={isEn ? "Previous theme" : "上一套皮肤"}
                  className="inline-flex h-6 items-center justify-center rounded-md border border-border/70 bg-card/70 px-1.5 text-[11px] text-foreground hover:bg-accent"
                >
                  ←
                </button>
                <button
                  type="button"
                  onClick={() => stepStudio(1)}
                  title={isEn ? "Next theme" : "下一套皮肤"}
                  className="inline-flex h-6 items-center justify-center rounded-md border border-border/70 bg-card/70 px-1.5 text-[11px] text-foreground hover:bg-accent"
                >
                  →
                </button>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  aria-label={isEn ? "Close theme drawer" : "收起皮肤栏"}
                  className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <IconX className="size-3.5" />
                </button>
              </div>
            </div>

            <div className="space-y-2 border-b border-border/70 px-3 py-2.5">
              <input
                type="text"
                value={skinQuery}
                onInput={(e) => setSkinQuery((e.target as HTMLInputElement).value)}
                placeholder={isEn ? "Search theme name or layout…" : "搜索皮肤名称或风格…"}
                className="w-full rounded-lg border border-border/70 bg-card/70 px-2.5 py-1.5 text-[11px] text-foreground outline-none placeholder:text-muted-foreground focus:border-brand"
              />
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1 text-[10px]">
                  {(
                    [
                      ["all", isEn ? `All (${CURATED_SKINS.length})` : `全部 (${CURATED_SKINS.length})`],
                      [
                        "multi",
                        isEn
                          ? `Grid (${CURATED_SKINS.filter((s) => s.gridMode !== "grid-1").length})`
                          : `多列 (${CURATED_SKINS.filter((s) => s.gridMode !== "grid-1").length})`,
                      ],
                      [
                        "wide",
                        isEn
                          ? `Wide (${CURATED_SKINS.filter((s) => s.gridMode === "grid-1").length})`
                          : `宽行 (${CURATED_SKINS.filter((s) => s.gridMode === "grid-1").length})`,
                      ],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setLayoutFilter(k)}
                      className={cn(
                        "rounded-full border px-2 py-0.5 font-medium transition-colors",
                        layoutFilter === k
                          ? "border-brand bg-brand/15 text-brand"
                          : "border-border/70 bg-card/50 text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                {isCustom && (
                  <button
                    type="button"
                    onClick={onReset}
                    className="text-[10.5px] font-medium text-brand hover:underline"
                  >
                    {t("skinReset")}
                  </button>
                )}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
              <div className="grid grid-cols-1 gap-1.5">
                {filteredStudios.map((raw) => {
                  const preview = resolveStudioSkin(raw.id, raw.defaultDark) ?? raw
                  const selected = activeLayout === raw.id
                  const displayName = isEn ? raw.nameEn : raw.shortName
                  const displayDesc = isEn ? raw.descEn : raw.desc
                  return (
                    <button
                      key={raw.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        onSelectLayout(raw.id)
                        setOpen(false)
                      }}
                      title={`${displayName} · ${displayDesc}`}
                      className={cn(
                        "flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-all",
                        selected
                          ? "border-brand bg-brand/10 ring-1 ring-brand/40"
                          : "border-border/70 bg-card/60 hover:border-brand/40 hover:bg-accent/60",
                      )}
                    >
                      <span
                        className="flex size-7 shrink-0 items-end justify-center gap-[2px] rounded-md border border-black/15 p-1 dark:border-white/15"
                        style={{ backgroundColor: preview.swatch[0] }}
                      >
                        <span className="h-[42%] w-[2.5px] rounded-full opacity-50" style={{ backgroundColor: preview.swatch[1] }} />
                        <span className="h-[72%] w-[2.5px] rounded-full opacity-85" style={{ backgroundColor: preview.swatch[1] }} />
                        <span className="h-full w-[2.5px] rounded-full" style={{ backgroundColor: preview.swatch[2] }} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate text-[11.5px] font-semibold text-foreground">{displayName}</span>
                          <span
                            className={cn(
                              "shrink-0 rounded-full px-1.5 py-px text-[8.5px] font-medium",
                              raw.defaultDark
                                ? "bg-slate-800 text-slate-200 dark:bg-white/12 dark:text-slate-200"
                                : "bg-sky-500/12 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300",
                            )}
                          >
                            {raw.defaultDark ? (isEn ? "Dark" : "暗") : (isEn ? "Light" : "浅")}
                          </span>
                          {raw.id === defaultLayout && (
                            <span className="shrink-0 rounded-full bg-brand/15 px-1.5 py-px text-[8.5px] font-semibold text-brand">
                              {isEn ? "Default" : "默认"}
                            </span>
                          )}
                        </span>
                        <span className="block truncate text-[9.5px] text-muted-foreground">
                          {displayDesc}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          </aside>
        </>
      )}
    </>
  )
}

export function App() {
  const { lang, t } = useI18n()
  const [demoNoticeClosed, setDemoNoticeClosed] = useState(false)
  const isDemoHost = useMemo(() => isDemoShowcaseHost(), [])
  const [themePref, setThemePref, isDarkTheme] = useTriTheme()
  const [statusSlug, setStatusSlug] = useState<string | null>(() => readStatusSlug())
  const [StatusComp, setStatusComp] = useState<ComponentType<StatusPageProps> | null>(null)

  useEffect(() => {
    const onPop = () => setStatusSlug(readStatusSlug())
    addEventListener("popstate", onPop)
    return () => removeEventListener("popstate", onPop)
  }, [])

  useEffect(() => {
    if (statusSlug) {
      void fetchStatusPageChunk().then((Comp) => setStatusComp(() => Comp))
    }
  }, [statusSlug])

  const [me, setMe] = useState<MeResponse | null>(null)
  const [meErr, setMeErr] = useState("")
  const [config, setConfig] = useState<ThemeConfig | null>(null)
  const siteLayout: LayoutId = config?.layout ?? "s317"
  const {
    activeLayout,
    isCustom: isCustomAppearance,
    selectLayout,
    resetAppearance,
  } = useLayoutPalette(siteLayout, config?.palette ?? "p1", isDarkTheme)

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const mobileMenuRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!mobileMenuOpen) return
    const onDocDown = (e: PointerEvent) => {
      if (mobileMenuRef.current && !mobileMenuRef.current.contains(e.target as globalThis.Node)) {
        setMobileMenuOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileMenuOpen(false)
    }
    document.addEventListener("pointerdown", onDocDown)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("pointerdown", onDocDown)
      document.removeEventListener("keydown", onKey)
    }
  }, [mobileMenuOpen])

  // Switching light/dark/system keeps the exact same skin and switches its dual palette
  const handleThemeToggle = useCallback(
    (mode: ThemePref) => {
      setThemePref(mode)
    },
    [setThemePref],
  )

  // Selecting a curated skin automatically applies its signature default tone (4 light / 4 dark);
  // visitors can still flip light/dark at any time via the header Sun/Moon button.
  const handleSelectLayout = useCallback(
    (nextLayout: LayoutId) => {
      const studio = getStudioSkin(nextLayout)
      if (studio) {
        setThemePref(studio.defaultDark ? "dark" : "light")
      }
      selectLayout(nextLayout)
    },
    [selectLayout, setThemePref],
  )

  const handleResetAppearance = useCallback(() => {
    const studio = getStudioSkin(siteLayout)
    if (studio) {
      setThemePref(studio.defaultDark ? "dark" : "light")
    }
    resetAppearance()
  }, [resetAppearance, setThemePref, siteLayout])
  const { nodes: rawNodes, incidents, error, closed, lastSyncedAt, syncDegraded, retryNow } = useNodes(!statusSlug)
  const nodes = useMemo(
    () => (rawNodes && isDemoHost ? localizeDemoNodes(rawNodes, lang.startsWith("en")) : rawNodes),
    [rawNodes, isDemoHost, lang],
  )

  // Inject sanitized admin custom CSS cleanly via `<style id="leeprobe-custom-css">`
  useEffect(() => {
    const id = "leeprobe-custom-css"
    const css = sanitizeCustomCss(config?.custom_css ?? "")
    let el = document.getElementById(id) as HTMLStyleElement | null
    if (!css) {
      el?.remove()
      return
    }
    if (!el) {
      el = document.createElement("style")
      el.id = id
      document.head.appendChild(el)
    }
    el.textContent = css
    return () => {
      document.getElementById(id)?.remove()
    }
  }, [config?.custom_css])
  const ratesMeta = useLiveRates()
  const [openId, navigate] = useNodeRoute()
  const [detailTab, setDetailTab] = useState<DetailTab>("all")
  const [focusProbes, setFocusProbes] = useState<FocusProbesMap>({})
  const [publicPushMonitors, setPublicPushMonitors] = useState<PublicPushMonitor[]>([])

  const openNode = useCallback(
    (id: number | null, tab: DetailTab = "all") => {
      setDetailTab(tab)
      navigate(id)
    },
    [navigate],
  )

  const pushMonitorsByNode = useMemo(() => {
    const map = new Map<number, PublicPushMonitor[]>()
    for (const pm of publicPushMonitors) {
      if (pm.node_id !== null && pm.node_id > 0) {
        const list = map.get(pm.node_id) ?? []
        list.push(pm)
        map.set(pm.node_id, list)
      }
    }
    return map
  }, [publicPushMonitors])

  // Fetch live FX rates once on mount & poll focus probes + public push monitors every 60s
  // (pauses when tab is hidden and preserves cached state on transient 503/network errors).
  const probeStripBars = config?.probe_strip_bars ?? 24
  useEffect(() => {
    if (statusSlug || closed) return
    let alive = true
    void fetchLiveRates()

    const pollExtras = () => {
      if (typeof document !== "undefined" && document.hidden) return
      void fetchFocusProbes(probeStripBars).then((res) => {
        if (alive && res !== null) setFocusProbes(res)
      })
      void fetchPublicPushMonitors().then((res) => {
        if (alive && res !== null) setPublicPushMonitors(res)
      })
    }

    pollExtras()
    const timer = window.setInterval(pollExtras, 60_000)
    const onVis = () => {
      if (!document.hidden) pollExtras()
    }
    document.addEventListener("visibilitychange", onVis)
    return () => {
      alive = false
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVis)
    }
  }, [statusSlug, closed, probeStripBars, lang])

  // Lazy-loaded chunks (zero entry-bundle overhead)
  const [DetailComp, setDetailComp] = useState<ComponentType<DetailProps> | null>(null)
  const [ViewsComp, setViewsComp] = useState<ComponentType<SecondaryViewsProps> | null>(null)
  const [MapComp, setMapComp] = useState<ComponentType<WorldMapProps> | null>(null)
  const [ShareComp, setShareComp] = useState<ComponentType<ShareModalProps> | null>(null)
  const [skinDrawerOpen, setSkinDrawerOpen] = useState(false)
  const [HoverComp, setHoverComp] = useState<ComponentType<HoverPanoramaProps> | null>(null)
  const [hoverPreview, setHoverPreview] = useState<{
    nodeId: number
    cardRect: CardRectSnapshot
    layout: HoverPopoverLayout
  } | null>(null)
  const pendingNodeIdRef = useRef<number | null>(null)
  const openNodeIdRef = useRef<number | null>(null)
  const openPreviewRef = useRef<{
    nodeId: number
    cardRect: CardRectSnapshot
    layout: HoverPopoverLayout
  } | null>(null)
  const activeCardElRef = useRef<HTMLElement | null>(null)
  const popoverElRef = useRef<HTMLDivElement | null>(null)
  const inPopoverRef = useRef(false)
  const bridgingRef = useRef(false)
  const dismissedNodeIdRef = useRef<number | null>(null)
  const deferredHoverRef = useRef<{ node: Node; el: HTMLElement; pointerY: number } | null>(null)
  const lastPointerYRef = useRef(0)
  const lastTouchAtRef = useRef(0)
  const hoverOpenTimer = useRef<number | null>(null)
  const hoverBridgeTimer = useRef<number | null>(null)

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimer.current !== null) {
      window.clearTimeout(hoverOpenTimer.current)
      hoverOpenTimer.current = null
    }
    if (hoverBridgeTimer.current !== null) {
      window.clearTimeout(hoverBridgeTimer.current)
      hoverBridgeTimer.current = null
    }
  }, [])

  const closeHoverPreview = useCallback(
    (rememberDismissed = false) => {
      clearHoverTimers()
      // Only suppress re-open for Escape while cursor is still resting on the card itself (never after clicking × inside popover).
      if (rememberDismissed && !inPopoverRef.current && openNodeIdRef.current !== null) {
        dismissedNodeIdRef.current = openNodeIdRef.current
      } else if (!rememberDismissed) {
        dismissedNodeIdRef.current = null
      }
      pendingNodeIdRef.current = null
      openNodeIdRef.current = null
      openPreviewRef.current = null
      activeCardElRef.current = null
      inPopoverRef.current = false
      bridgingRef.current = false
      deferredHoverRef.current = null
      setHoverPreview(null)
    },
    [clearHoverTimers],
  )

  const dismissHoverPreview = useCallback(() => {
    closeHoverPreview(true)
  }, [closeHoverPreview])

  const hoverEnabled = config ? hasAnyHoverSection(config) : false
  const hoverNeedsHistory = !!(config && (config.hover_show_latency || config.hover_show_resources))
  const hoverHistorySeries: "all" | "metrics" | "ping" =
    config?.hover_show_latency && config?.hover_show_resources
      ? "all"
      : config?.hover_show_latency
        ? "ping"
        : "metrics"
  const onlineNodeIdsKey = useMemo(
    () => (nodes ?? []).filter((n) => n.online).map((n) => n.id).join(","),
    [nodes],
  )

  // 1) Eagerly load HoverPanorama chunk ONCE (never cancelled by 1s WS node ticks)
  useEffect(() => {
    if (!hoverEnabled || statusSlug) return
    void fetchHoverPanoramaChunk().then((Comp) => setHoverComp(() => Comp))
  }, [hoverEnabled, statusSlug])

  // 2) Gently warm 24h history cache ONCE per online fleet membership (stable key, zero WS churn)
  useEffect(() => {
    if (!hoverEnabled || !hoverNeedsHistory || statusSlug || !onlineNodeIdsKey) return
    let cancelled = false
    const ids = onlineNodeIdsKey.split(",").map(Number).filter((id) => Number.isFinite(id))
    const timer = window.setTimeout(() => {
      let cursor = 0
      const workers = Math.min(3, ids.length)
      const pump = async () => {
        while (!cancelled && cursor < ids.length) {
          const id = ids[cursor++]
          if (!peekNodeHistory(id, 24, hoverHistorySeries, 480)) {
            await fetchNodeHistory(id, 24, hoverHistorySeries, 480).catch(() => {})
          }
        }
      }
      for (let i = 0; i < workers; i++) void pump()
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [hoverEnabled, hoverNeedsHistory, hoverHistorySeries, onlineNodeIdsKey, statusSlug])

  const scheduleCardOpen = useCallback(
    (node: Node, el: HTMLElement, pointerY: number) => {
      clearHoverTimers()
      bridgingRef.current = false
      deferredHoverRef.current = null

      // Switching directly to a different card closes the old popover immediately so they never fight.
      if (openNodeIdRef.current !== null && openNodeIdRef.current !== node.id) {
        openNodeIdRef.current = null
        openPreviewRef.current = null
        activeCardElRef.current = null
        setHoverPreview(null)
      }

      pendingNodeIdRef.current = node.id
      if (!HoverComp) {
        void fetchHoverPanoramaChunk().then((Comp) => setHoverComp(() => Comp))
      }
      if (hoverNeedsHistory && !peekNodeHistory(node.id, 24, hoverHistorySeries, 480)) {
        void fetchNodeHistory(node.id, 24, hoverHistorySeries, 480).catch(() => {})
      }

      hoverOpenTimer.current = window.setTimeout(() => {
        hoverOpenTimer.current = null
        if (inPopoverRef.current || pendingNodeIdRef.current !== node.id || !el.isConnected) return
        const cardRect = snapshotRect(el.getBoundingClientRect())
        const layout = computeHoverPopoverLayout(
          cardRect,
          lastPointerYRef.current || pointerY,
          window.innerWidth,
          window.innerHeight,
          hoverNeedsHistory,
        )
        pendingNodeIdRef.current = null
        openNodeIdRef.current = node.id
        activeCardElRef.current = el
        const next = { nodeId: node.id, cardRect, layout }
        openPreviewRef.current = next
        setHoverPreview(next)
      }, HOVER_OPEN_DELAY_MS)
    },
    [clearHoverTimers, hoverNeedsHistory, hoverHistorySeries, HoverComp],
  )

  const handleCardHoverEnter = useCallback(
    (node: Node, el: HTMLElement, clientY: number) => {
      lastPointerYRef.current = clientY
      if (!hoverEnabled || skinDrawerOpen) return
      if (Date.now() - lastTouchAtRef.current < 1000) return
      // Hard lock: while reading/interacting inside HoverPanorama, underlying cards can NEVER steal focus.
      if (inPopoverRef.current) return
      if (dismissedNodeIdRef.current === node.id) return

      if (bridgingRef.current) {
        if (node.id === openNodeIdRef.current) {
          if (hoverBridgeTimer.current !== null) {
            window.clearTimeout(hoverBridgeTimer.current)
            hoverBridgeTimer.current = null
          }
          bridgingRef.current = false
          deferredHoverRef.current = null
          activeCardElRef.current = el
          return
        }
        // Moving across an intermediate card edge during the brief card->popover corridor: do not hijack yet.
        deferredHoverRef.current = { node, el, pointerY: clientY }
        return
      }

      if (openNodeIdRef.current === node.id) {
        activeCardElRef.current = el
        return
      }
      if (pendingNodeIdRef.current === node.id) return

      scheduleCardOpen(node, el, clientY)
    },
    [hoverEnabled, skinDrawerOpen, scheduleCardOpen],
  )

  const handleCardHoverLeave = useCallback(
    (leftNodeId: number, clientX: number, clientY: number, relatedTarget: EventTarget | null) => {
      if (dismissedNodeIdRef.current === leftNodeId) {
        dismissedNodeIdRef.current = null
      }
      if (deferredHoverRef.current?.node.id === leftNodeId) {
        deferredHoverRef.current = null
      }
      if (inPopoverRef.current) return

      if (pendingNodeIdRef.current === leftNodeId) {
        if (hoverOpenTimer.current !== null) {
          window.clearTimeout(hoverOpenTimer.current)
          hoverOpenTimer.current = null
        }
        pendingNodeIdRef.current = null
      }

      // Scoped by leftNodeId so Card A's delayed leave NEVER cancels Card B's active hover/timer.
      if (openNodeIdRef.current !== leftNodeId) return

      // Cursor moved directly onto HoverPanorama (or its invisible bridge strip): lock open with zero flicker.
      if (
        popoverElRef.current &&
        relatedTarget instanceof globalThis.Node &&
        popoverElRef.current.contains(relatedTarget)
      ) {
        inPopoverRef.current = true
        if (hoverBridgeTimer.current !== null) {
          window.clearTimeout(hoverBridgeTimer.current)
          hoverBridgeTimer.current = null
        }
        bridgingRef.current = false
        deferredHoverRef.current = null
        return
      }

      // Only grant a brief directional corridor when moving directly toward the open popover.
      const cur = openPreviewRef.current
      const popRect = popoverElRef.current?.getBoundingClientRect()
      if (cur && popRect && isHeadingTowardPopover(cur.cardRect, popRect, cur.layout.placement, clientX, clientY)) {
        bridgingRef.current = true
        if (hoverBridgeTimer.current !== null) window.clearTimeout(hoverBridgeTimer.current)
        hoverBridgeTimer.current = window.setTimeout(() => {
          hoverBridgeTimer.current = null
          bridgingRef.current = false
          if (inPopoverRef.current) return
          const deferred = deferredHoverRef.current
          deferredHoverRef.current = null
          openNodeIdRef.current = null
          openPreviewRef.current = null
          activeCardElRef.current = null
          setHoverPreview(null)
          if (deferred && deferred.el.isConnected) {
            scheduleCardOpen(deferred.node, deferred.el, deferred.pointerY)
          }
        }, HOVER_BRIDGE_GRACE_MS)
        return
      }

      // Leaving the card sideways or into empty space closes the popover immediately (0ms).
      openNodeIdRef.current = null
      openPreviewRef.current = null
      activeCardElRef.current = null
      bridgingRef.current = false
      deferredHoverRef.current = null
      setHoverPreview(null)
    },
    [scheduleCardOpen],
  )

  const handlePopoverEnter = useCallback(() => {
    inPopoverRef.current = true
    bridgingRef.current = false
    deferredHoverRef.current = null
    pendingNodeIdRef.current = null
    clearHoverTimers()
  }, [clearHoverTimers])

  const handlePopoverLeave = useCallback(
    (relatedTarget: EventTarget | null) => {
      inPopoverRef.current = false
      // Moving back from HoverPanorama onto its own parent card keeps it open seamlessly.
      if (
        activeCardElRef.current &&
        relatedTarget instanceof globalThis.Node &&
        activeCardElRef.current.contains(relatedTarget)
      ) {
        return
      }
      closeHoverPreview()
    },
    [closeHoverPreview],
  )

  useEffect(() => {
    const onTouch = () => {
      lastTouchAtRef.current = Date.now()
    }
    const onPageScroll = () => {
      if (openNodeIdRef.current !== null || pendingNodeIdRef.current !== null) {
        closeHoverPreview()
      }
    }
    const onWindowBlur = () => closeHoverPreview()
    window.addEventListener("touchstart", onTouch, { passive: true })
    window.addEventListener("scroll", onPageScroll, { passive: true })
    window.addEventListener("resize", onWindowBlur, { passive: true })
    window.addEventListener("blur", onWindowBlur)
    return () => {
      window.removeEventListener("touchstart", onTouch)
      window.removeEventListener("scroll", onPageScroll)
      window.removeEventListener("resize", onWindowBlur)
      window.removeEventListener("blur", onWindowBlur)
      clearHoverTimers()
    }
  }, [closeHoverPreview, clearHoverTimers])

  // `shareTarget === undefined`: closed; `null`: summary badge modal; `Node`: node poster/badge modal
  const [shareTarget, setShareTarget] = useState<Node | null | undefined>(undefined)

  const warmDetail = useCallback(() => {
    void fetchDetailChunk().then((Comp) => setDetailComp(() => Comp))
  }, [])

  const warmViews = useCallback(() => {
    void fetchViewsChunk().then((Comp) => setViewsComp(() => Comp))
    void fetchMapChunk().then((Comp) => setMapComp(() => Comp))
  }, [])

  const openShare = useCallback((target: Node | null) => {
    setShareTarget(target)
    void fetchShareChunk().then((Comp) => setShareComp(() => Comp))
  }, [])

  useEffect(() => {
    if (openId !== null) warmDetail()
  }, [openId, warmDetail])

  // View mode preference: visitor choice in localStorage, falling back to `theme.json` `default_view`
  const [userView, setUserView] = useState<ViewMode | null>(() => {
    try {
      const saved = localStorage.getItem("view_mode")
      return saved === "grid" || saved === "compact" || saved === "table" || saved === "matrix" || saved === "map"
        ? saved
        : null
    } catch {
      return null
    }
  })
  const activeView: ViewMode = userView ?? config?.default_view ?? "grid"

  useEffect(() => {
    if (openId !== null || shareTarget !== undefined || skinDrawerOpen || activeView !== "grid" || !hoverEnabled) {
      closeHoverPreview()
    }
  }, [openId, shareTarget, skinDrawerOpen, activeView, hoverEnabled, closeHoverPreview])

  useEffect(() => {
    if (activeView === "map") {
      void fetchMapChunk().then((Comp) => setMapComp(() => Comp))
    } else if (activeView !== "grid") {
      void fetchViewsChunk().then((Comp) => setViewsComp(() => Comp))
    }
  }, [activeView])

  const selectView = (v: ViewMode) => {
    setUserView(v)
    try {
      localStorage.setItem("view_mode", v)
    } catch {}
  }

  // Toolbar search, group/region mode, status & sort state
  const [query, setQuery] = useState("")
  const [groupMode, setGroupMode] = useState<"group" | "region">(() => {
    try {
      return localStorage.getItem("lp_group_mode") === "region" ? "region" : "group"
    } catch {
      return "group"
    }
  })
  const [group, setGroup] = useState<string | null>(null)
  const [region, setRegion] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
  const [sortBy, setSortBy] = useState<SortOption>("default")
  const [sortAsc, setSortAsc] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const changeGroupMode = (next: "group" | "region") => {
    setGroupMode(next)
    try {
      localStorage.setItem("lp_group_mode", next)
    } catch {}
  }

  const [dismissedNotice, setDismissedNotice] = useState<string>(() => {
    try {
      return sessionStorage.getItem("dismissed_notice") ?? ""
    } catch {
      return ""
    }
  })

  const [incidentCollapsed, setIncidentCollapsed] = useState(false)
  const [dismissedIncKey, setDismissedIncKey] = useState<string>(() => {
    try {
      return sessionStorage.getItem("dismissed_incidents") ?? ""
    } catch {
      return ""
    }
  })

  // Global `/` shortcut to focus search
  useEffect(() => {
    if (statusSlug) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "/" && openId === null && shareTarget === undefined) {
        const tag = (e.target as HTMLElement | null)?.tagName
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
        e.preventDefault()
        searchInputRef.current?.focus()
      }
    }
    addEventListener("keydown", onKeyDown)
    return () => removeEventListener("keydown", onKeyDown)
  }, [openId, shareTarget, statusSlug])

  const loadMe = useCallback(() => {
    return api<MeResponse>("/me")
      .then((res) => {
        setMe(res)
        setMeErr("")
      })
      .catch((e: Error) => setMeErr(e.message))
  }, [])

  useEffect(() => {
    if (statusSlug) return
    void loadMe()
    void loadConfig().then(setConfig)
  }, [loadMe, statusSlug])

  useEffect(() => {
    if (!statusSlug && closed) void loadMe()
  }, [closed, loadMe, statusSlug])

  useEffect(() => {
    if (!statusSlug && me && !me.public_page && !me.authed) {
      location.href = "/admin/"
    }
  }, [me, statusSlug])

  const baseSorted = useMemo(
    () => [...(nodes ?? [])].sort((a, b) => a.sort - b.sort || a.id - b.id),
    [nodes],
  )

  const selectedNode = useMemo(
    () => baseSorted.find((n) => n.id === openId) ?? null,
    [baseSorted, openId],
  )

  const rawSiteName = me?.site_name?.trim() || ""
  const brandSiteName =
    !rawSiteName || /^(monitor|aurora monitor)$/i.test(rawSiteName)
      ? "RustProbe"
      : rawSiteName

  useEffect(() => {
    if (statusSlug) return
    document.title = [selectedNode?.name, brandSiteName].filter(Boolean).join(" · ")
  }, [selectedNode?.name, brandSiteName, statusSlug])

  const groups = useMemo(() => groupsOf(baseSorted), [baseSorted])
  const ungroupedCount = useMemo(() => baseSorted.filter((n) => !n.group).length, [baseSorted])
  const validGroup =
    group === null || (group === "" ? ungroupedCount > 0 : groups.includes(group)) ? group : null

  const regionEntries = useMemo(() => {
    const counts = new Map<string, number>()
    for (const n of baseSorted) {
      const code = normalizeRegionCode(n.country)
      counts.set(code, (counts.get(code) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => {
      if (a[0] === "" && b[0] !== "") return 1
      if (b[0] === "" && a[0] !== "") return -1
      return b[1] - a[1] || a[0].localeCompare(b[0])
    })
  }, [baseSorted])
  const validRegion =
    region === null || regionEntries.some(([code]) => code === region) ? region : null

  const groupNodes = useMemo(() => {
    if (groupMode === "region") {
      return validRegion === null
        ? baseSorted
        : baseSorted.filter((n) => normalizeRegionCode(n.country) === validRegion)
    }
    return validGroup === null ? baseSorted : baseSorted.filter((n) => (n.group ?? "") === validGroup)
  }, [baseSorted, groupMode, validGroup, validRegion])

  const summaryGroupKey =
    groupMode === "region" ? (validRegion === null ? null : `__region:${validRegion}`) : validGroup

  const targetCurrency = config?.target_currency ?? "CNY"
  const filteredNodes = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = groupNodes.filter((n) => {
      if (statusFilter === "online" && !n.online) return false
      if (statusFilter === "offline" && n.online) return false
      if (statusFilter === "expiring") {
        const d = expiresIn(n)
        if (d === null || d > 7) return false
      }
      if (!q) return true
      const gpuNames = n.metrics?.gpus?.map((g) => g.name).join(" ") ?? ""
      const containerNames = n.metrics?.containers?.map((c) => c.name).join(" ") ?? ""
      const routeNames = n.metrics?.routes?.map((r) => `${r.carrier} ${r.line} ${r.detail}`).join(" ") ?? ""
      const unlockNames =
        n.metrics?.unlocks
          ?.filter((u) => u.status === "ok" || u.status === "org")
          .map((u) => `${u.service} ${u.region}`)
          .join(" ") ?? ""
      const serviceNames = n.metrics?.services?.map((s) => s.name).join(" ") ?? ""
      const hay = `${n.name} ${n.group ?? ""} ${n.country} ${countryDisplayName(n.country, "zh-CN")} ${countryDisplayName(n.country, lang)} ${n.os} ${n.virt} ${n.cpu_name} ${n.public_remark ?? ""} ${n.remark ?? ""} ${gpuNames} ${containerNames} ${routeNames} ${unlockNames} ${serviceNames}`.toLowerCase()
      return hay.includes(q)
    })

    if (sortBy === "default") return list
    const dir = sortAsc ? 1 : -1
    return [...list].sort((a, b) => {
      const score = (n: Node): number => {
        const m = n.online ? n.metrics : null
        switch (sortBy) {
          case "speed":
            return m ? m.net_rx + m.net_tx : -1
          case "cpu":
            return m?.cpu ?? -1
          case "mem":
            return m ? percent(m.mem_used, m.mem_total) : -1
          case "traffic":
            return n.traffic_limit > 0 ? percent(monthUsage(n), n.traffic_limit) : monthUsage(n) / 1e12
          case "expiry": {
            const d = expiresIn(n)
            return d === null ? 999999 : d
          }
          case "value":
            return remainingValue(n, targetCurrency) ?? -1
          default:
            return 0
        }
      }
      const effectiveDir = sortBy === "expiry" ? -dir : dir
      return (score(a) - score(b)) * effectiveDir
    })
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
            <button
              type="button"
              onClick={loadMe}
              className="rounded-lg bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground"
            >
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

  const showNotice = !!(config?.notice && config.notice !== dismissedNotice)
  const hasWallpaper = isValidWallpaperUrl(config?.wallpaper_url)
  const wpStyle: CSSProperties | undefined =
    hasWallpaper && config
      ? ({
          "--wp-card-opacity": `${Math.round(config.card_opacity * 100)}%`,
          "--wp-blur": `${Math.max(8, Math.round(config.wallpaper_blur * 0.85))}px`,
        } as CSSProperties)
      : undefined

  return (
    <div className={cn("relative flex min-h-svh flex-col pb-4", hasWallpaper && "has-wallpaper")} style={wpStyle}>
      {/* Frosted-Glass Wallpaper Workshop: ONLY rendered when wallpaper_url is a valid URL */}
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

      {/* Sticky Glass Header */}
      <header className="skin-header sticky top-0 z-30 border-b border-border/80 bg-background/80 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-x-2.5 gap-y-2 px-3 py-2 sm:flex-nowrap sm:gap-3 sm:px-6 sm:py-2.5">
          {/* Brand Title & Breadcrumb */}
          <div className="flex min-w-0 max-w-[55vw] items-center gap-2 sm:max-w-none">
            <button
              type="button"
              onClick={() => openNode(null)}
              className="group inline-flex min-w-0 items-center gap-2 text-left sm:gap-2.5"
            >
              {(() => {
                const st = resolveStudioSkin(activeLayout, isDarkTheme)
                const isDark = isDarkTheme
                const arch = st?.arch ?? "capsule-rings"
                const fg = st?.fg ?? "currentColor"
                const accent = st?.accent ?? "var(--brand)"
                const border = st?.border ?? "var(--border)"
                const tileBg = st
                  ? isDark
                    ? "rgba(255,255,255,0.05)"
                    : st.cardSolid
                  : "var(--card)"
                const rad = st?.sharp ? "6px" : "9px"
                const markSvg =
                  arch === "terminal-hud" ? (
                    <svg viewBox="0 0 16 16" fill="none" className="size-3.5">
                      <path d="M3.5 5L7 8l-3.5 3M8.5 11H12.5" stroke={fg} stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  ) : arch === "flighty-pass" ? (
                    <svg viewBox="0 0 16 16" fill="none" className="size-3.5">
                      <circle cx="8" cy="8" r="5.6" stroke={accent} stroke-width="1.2" opacity="0.45" />
                      <path d="M8 8L11.8 4.2" stroke={accent} stroke-width="1.4" stroke-linecap="round" />
                      <circle cx="8" cy="8" r="1.4" fill={fg} />
                    </svg>
                  ) : arch === "border-beam-2col" || arch === "linear-cycle-2col" ? (
                    <svg viewBox="0 0 16 16" fill="none" className="size-3.5">
                      <path d="M3 11.2L11.2 3M3 7L7 3M7.5 13L13 7.5" stroke={isDark ? fg : accent} stroke-width="1.45" stroke-linecap="round" />
                    </svg>
                  ) : arch === "mclaren-mono-2col" || arch === "segmented-16" ? (
                    <svg viewBox="0 0 16 16" fill="none" className="size-3.5">
                      <rect x="2.5" y="3" width="2.4" height="10" rx="0.8" fill={accent} />
                      <path d="M7 5.2h6.5M7 8h4.5M7 10.8h6.5" stroke={fg} stroke-width="1.35" stroke-linecap="round" opacity="0.8" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 16 16" fill="none" className="size-3.5">
                      <path
                        d="M1.8 8.8h2.5l1.7-5 2.4 8.2 1.8-3.2h4"
                        stroke={accent}
                        stroke-width="1.55"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  )
                return (
                  <span
                    className="grid size-7 shrink-0 place-items-center transition-colors"
                    style={{
                      borderRadius: rad,
                      backgroundColor: tileBg,
                      border: `1px solid ${border}`,
                      boxShadow: isDark
                        ? "inset 0 1px 0 rgba(255,255,255,0.12)"
                        : "0 1px 3px rgba(15,23,42,0.06), inset 0 1px 0 rgba(255,255,255,0.95)",
                    }}
                  >
                    {markSvg}
                  </span>
                )
              })()}
              <span className="truncate text-[14px] font-semibold tracking-tight text-foreground transition-opacity group-hover:opacity-80 sm:text-[15px]">
                {brandSiteName}
              </span>
            </button>
            {selectedNode && (
              <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                / {selectedNode.name}
              </span>
            )}
          </div>

          {/* Right Controls: on mobile (<sm) view switcher wraps cleanly onto row 2 so row 1 never overflows */}
          {openId === null && (
            <div
              role="group"
              aria-label="View Mode"
              onPointerEnter={warmViews}
              className="order-last flex h-8 w-full items-center justify-between rounded-lg border bg-muted/60 p-0.5 sm:order-none sm:ml-auto sm:w-auto sm:justify-start"
            >
              {(
                [
                  ["grid", t("viewGrid"), IconGrid],
                  ["compact", t("viewCompact"), IconRows],
                  ["table", t("viewTable"), IconTable],
                  ["matrix", t("viewMatrix"), IconMatrix],
                  ["map", t("viewMap"), IconGlobe],
                ] as const
              ).map(([mode, label, Icon]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={activeView === mode}
                  onClick={() => selectView(mode)}
                  title={label}
                  className={cn(
                    "inline-flex h-full flex-1 items-center justify-center gap-1 rounded-md px-2 text-xs leading-none font-medium transition-all sm:flex-none",
                    activeView === mode
                      ? "bg-card text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" />
                  <span className="hidden lg:inline">{label}</span>
                </button>
              ))}
            </div>
          )}

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {/* Fleet Dynamic SVG Status Badge Button */}
            {openId === null && (
              <button
                type="button"
                title={t("statusBadge")}
                onClick={() => openShare(null)}
                className="hidden h-8 items-center gap-1 rounded-lg border bg-card px-2.5 text-xs leading-none font-medium text-foreground shadow-2xs transition-colors hover:bg-accent sm:inline-flex"
              >
                <IconShare className="size-3.5 text-brand" />
                <span className="hidden xl:inline">{t("statusBadge")}</span>
              </button>
            )}

            <div className="hidden sm:inline-flex">
              <LangSwitcher />
            </div>
            <SkinDrawerTrigger
              activeLayout={activeLayout}
              open={skinDrawerOpen}
              onToggle={() => setSkinDrawerOpen((v) => !v)}
            />

            {/* Tri-state Theme Switcher (Desktop sm+) */}
            <div
              role="group"
              aria-label="Theme"
              className="hidden h-8 items-center rounded-lg border bg-muted/60 p-0.5 sm:inline-flex"
            >
              {(
                [
                  ["light", t("themeLight"), IconSun],
                  ["dark", t("themeDark"), IconMoon],
                  ["system", t("themeSystem"), IconSystem],
                ] as const
              ).map(([mode, tip, Icon]) => (
                <button
                  key={mode}
                  type="button"
                  title={tip}
                  aria-pressed={themePref === mode}
                  onClick={() => handleThemeToggle(mode)}
                  className={cn(
                    "inline-flex h-full w-7 items-center justify-center rounded-md transition-all",
                    themePref === mode
                      ? "bg-card text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" />
                </button>
              ))}
            </div>

            {/* Compact 1-tap Light/Dark Cycle Button (Mobile <sm) */}
            {(() => {
              const curDark = isDarkTheme
              return (
                <button
                  type="button"
                  title={curDark ? t("themeLight") : t("themeDark")}
                  aria-label={curDark ? t("themeLight") : t("themeDark")}
                  onClick={() => handleThemeToggle(curDark ? "light" : "dark")}
                  className="inline-flex size-8 items-center justify-center rounded-lg border bg-card text-foreground shadow-2xs transition-colors hover:bg-accent sm:hidden"
                >
                  {curDark ? <IconSun className="size-3.5 text-warn" /> : <IconMoon className="size-3.5 text-brand" />}
                </button>
              )
            })()}

            <a
              href="/admin/"
              className="hidden h-8 items-center gap-1.5 rounded-lg border bg-card px-2.5 text-xs leading-none font-medium text-foreground shadow-2xs transition-colors hover:bg-accent sm:inline-flex"
            >
              <IconSettings className="size-3.5 text-muted-foreground" />
              <span>{me.authed ? t("console") : t("login")}</span>
            </a>

            {/* Compact More Menu (Mobile <sm): Language + Status Badge + Console */}
            <div ref={mobileMenuRef} className="relative sm:hidden">
              <button
                type="button"
                aria-label="更多操作"
                aria-expanded={mobileMenuOpen}
                onClick={() => setMobileMenuOpen((v) => !v)}
                className="inline-flex size-8 items-center justify-center rounded-lg border bg-card text-foreground shadow-2xs transition-colors hover:bg-accent"
              >
                <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className="size-3.5">
                  <circle cx="3" cy="8" r="1.4" />
                  <circle cx="8" cy="8" r="1.4" />
                  <circle cx="13" cy="8" r="1.4" />
                </svg>
              </button>
              {mobileMenuOpen && (
                <div className="absolute right-0 top-10 z-50 w-48 space-y-2 rounded-xl border bg-popover p-2.5 text-xs shadow-lg">
                  <div className="flex items-center justify-between gap-2 px-1">
                    <span className="text-[11px] text-muted-foreground">语言</span>
                    <LangSwitcher />
                  </div>
                  {openId === null && (
                    <button
                      type="button"
                      onClick={() => {
                        setMobileMenuOpen(false)
                        openShare(null)
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left font-medium text-foreground transition-colors hover:bg-accent"
                    >
                      <IconShare className="size-3.5 text-brand" />
                      <span>{t("statusBadge")}</span>
                    </button>
                  )}
                  <a
                    href="/admin/"
                    onClick={() => setMobileMenuOpen(false)}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 font-medium text-foreground transition-colors hover:bg-accent"
                  >
                    <IconSettings className="size-3.5 text-muted-foreground" />
                    <span>{me.authed ? t("console") : t("login")}</span>
                  </a>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <main className="relative z-10 mx-auto w-full max-w-[1440px] flex-1 space-y-4 px-4 pt-4 sm:px-6">
        {/* Resilient Cached-Snapshot Warning Banner (Item 10) — Normal document flow, zero overlap */}
        {nodes !== null && (syncDegraded || error) && (
          <div
            role="alert"
            className="surface flex flex-wrap items-center justify-between gap-2.5 border-warn/40 bg-warn/[0.08] px-4 py-2.5 text-xs text-foreground"
          >
            <div className="flex min-w-0 items-center gap-2">
              <IconAlert className="size-4 shrink-0 text-warn" />
              <span className="leading-snug">
                实时状态同步异常，当前展示的是{" "}
                <strong className="tnum font-semibold text-warn">
                  {lastSyncedAt ? SYNC_CLOCK.format(lastSyncedAt) : "最近"}
                </strong>{" "}
                最近缓存（正在自动重连…）
              </span>
            </div>
            <button
              type="button"
              onClick={retryNow}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-warn/40 bg-card px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-accent"
            >
              <IconRefresh className="size-3.5 text-warn" />
              立即重试
            </button>
          </div>
        )}

        {/* Global Active Incident / Maintenance Banner (`/api/incidents` or WS stream) */}
        {activeIncidents.length > 0 && activeIncKey !== dismissedIncKey && (() => {
          const lo = (s?: string) => (s || "").toLowerCase()
          const isMaint = (i: (typeof activeIncidents)[number]) => {
            const st = lo(i.status)
            return st === "scheduled" || st === "maintenance" || lo(i.severity) === "maintenance"
          }
          const first = activeIncidents[0]
          const kind = activeIncidents.some((i) => lo(i.severity) === "critical")
            ? 0
            : activeIncidents.every(isMaint)
              ? 1
              : activeIncidents.every((i) => lo(i.severity) === "info")
                ? 2
                : 3
          const [wrap, icon, badge, label] = (
            [
              ["border-danger/35 bg-danger/[0.06]", "text-danger", "bg-danger/16 text-danger", "严重故障"],
              ["border-maint/35 bg-maint/[0.06]", "text-maint", "bg-maint/16 text-maint", "计划维护"],
              ["border-brand/35 bg-brand/[0.06]", "text-brand", "bg-brand/14 text-brand", "常规通知"],
              ["border-warn/35 bg-warn/[0.06]", "text-warn", "bg-warn/18 text-warn", lo(first.severity) === "warning" ? "部分降级" : "实时事件"],
            ] as const
          )[kind]
          return (
            <div className={cn("surface overflow-hidden px-4 py-2.5 text-xs", wrap)}>
              <div className="flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setIncidentCollapsed((c) => !c)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <IconAlert className={cn("size-4 shrink-0", icon)} />
                  <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-semibold", badge)}>
                    {label}
                  </span>
                  <span className="truncate font-semibold text-foreground">{first.title}</span>
                  {activeIncidents.length > 1 && (
                    <span className="tnum shrink-0 text-[11px] text-muted-foreground">
                      (+{activeIncidents.length - 1} 项)
                    </span>
                  )}
                  {incidentCollapsed ? (
                    <IconChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <IconChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                </button>
                <button
                  type="button"
                  title="隐藏当前事件提示"
                  onClick={() => {
                    setDismissedIncKey(activeIncKey)
                    try {
                      sessionStorage.setItem("dismissed_incidents", activeIncKey)
                    } catch {}
                  }}
                  className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <IconX className="size-3.5" />
                </button>
              </div>

              {!incidentCollapsed && (
                <div className="mt-2 space-y-1.5 border-t border-border/60 pt-2">
                  {activeIncidents.map((inc) => {
                    const body = incidentBody(inc)
                    return (
                      <div key={inc.id} className="leading-relaxed text-muted-foreground">
                        {activeIncidents.length > 1 && (
                          <span className="mr-1.5 font-semibold text-foreground">{inc.title}：</span>
                        )}
                        <span>{body || "运维团队正在跟进处理中。"}</span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })()}

        {/* Collapsible Site Notice Banner */}
        {showNotice && config && (
          <div className="surface flex items-start justify-between gap-3 border-brand/25 bg-brand/[0.05] px-4 py-2.5 text-xs dark:border-brand/35 dark:bg-brand/[0.08]">
            <div className="flex items-start gap-2.5 leading-relaxed">
              <IconMegaphone className="mt-0.5 size-4 shrink-0 text-brand" />
              <p className="whitespace-pre-wrap text-foreground/95">{config.notice}</p>
            </div>
            <button
              type="button"
              title="折叠公告"
              onClick={() => {
                setDismissedNotice(config.notice)
                try {
                  sessionStorage.setItem("dismissed_notice", config.notice)
                } catch {}
              }}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <IconX className="size-3.5" />
            </button>
          </div>
        )}

        {/* Initial Load Error Toast (when no cached nodes exist yet) */}
        {nodes === null && error && (
          <div role="alert" className="rounded-lg border border-danger/30 bg-danger/10 px-3.5 py-2 text-xs text-danger">
            {error}
          </div>
        )}

        {/* Route Branch: Node Deep Detail vs Fleet Dashboard */}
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
                onShare={(n) => openShare(n)}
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
            {/* Global Top Key-Link / Proxy Handshake Status Strip (Item 2, normal flow above Summary) */}
            <LinkHealthStrip
              monitors={publicPushMonitors}
              onOpenNode={(nodeId, tab) => openNode(nodeId, tab ?? "e2e")}
            />

            {/* Global Fleet Summary Bento */}
            {config.show_summary && (
              <Summary
                nodes={groupNodes}
                group={summaryGroupKey}
                layout={activeLayout}
                showBilling={config.show_billing}
                targetCurrency={config.target_currency}
              />
            )}

            {/* Instant Search, Group Capsules, Quick Status & Sort Productivity Toolbar */}
            <div className="surface flex flex-col gap-2.5 px-3.5 py-2.5 lg:flex-row lg:items-center lg:justify-between">
              {/* Group / Region Mode Toggle + Capsules */}
              <div className="flex flex-wrap items-center gap-1.5">
                {baseSorted.length > 0 && (
                  <div
                    role="group"
                    aria-label="分组维度"
                    className="mr-1 inline-flex h-8 items-center rounded-lg border bg-muted/50 p-0.5 text-[11px]"
                  >
                    {(
                      [
                        ["group", t("groupByGroup")],
                        ["region", t("groupByRegion")],
                      ] as const
                    ).map(([modeKey, label]) => (
                      <button
                        key={modeKey}
                        type="button"
                        aria-pressed={groupMode === modeKey}
                        onClick={() => changeGroupMode(modeKey)}
                        className={cn(
                          "inline-flex h-full items-center justify-center rounded-md px-2 leading-none font-medium transition-colors",
                          groupMode === modeKey
                            ? "bg-card text-foreground shadow-2xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}

                {groupMode === "region" ? (
                  <>
                    <button
                      type="button"
                      aria-pressed={validRegion === null}
                      onClick={() => setRegion(null)}
                      className={cn(
                        "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-xs leading-none font-medium transition-all",
                        validRegion === null
                          ? "bg-primary text-primary-foreground shadow-2xs"
                          : "bg-muted/65 text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      <span>{t("all")}</span>
                      <span className={cn("tnum text-[11px] leading-none", validRegion === null ? "opacity-85" : "opacity-65")}>
                        {baseSorted.length}
                      </span>
                    </button>
                    {regionEntries.map(([code, count]) => {
                      const active = validRegion === code
                      const label = code ? countryDisplayName(code, lang) : t("unknownRegion")
                      return (
                        <button
                          key={`r=${code}`}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setRegion(code)}
                          className={cn(
                            "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-xs leading-none font-medium transition-all",
                            active
                              ? "bg-primary text-primary-foreground shadow-2xs"
                              : "bg-muted/65 text-muted-foreground hover:bg-muted hover:text-foreground",
                          )}
                        >
                          {code && <CountryFlag code={code} />}
                          <span>{label}</span>
                          <span className={cn("tnum text-[11px] leading-none", active ? "opacity-85" : "opacity-65")}>
                            {count}
                          </span>
                        </button>
                      )
                    })}
                  </>
                ) : (
                  [
                    [null, t("all"), baseSorted.length] as const,
                    ...groups.map((g) => [g, g, baseSorted.filter((n) => n.group === g).length] as const),
                    ...(ungroupedCount > 0 && groups.length > 0
                      ? ([["", t("ungrouped"), ungroupedCount]] as const)
                      : []),
                  ].map(([val, label, count]) => {
                    const active = validGroup === val
                    return (
                      <button
                        key={val === null ? "*" : `=${val}`}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setGroup(val)}
                        className={cn(
                          "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-xs leading-none font-medium transition-all",
                          active
                            ? "bg-primary text-primary-foreground shadow-2xs"
                            : "bg-muted/65 text-muted-foreground hover:bg-muted hover:text-foreground",
                        )}
                      >
                        <span>{label}</span>
                        <span className={cn("tnum text-[11px] leading-none", active ? "opacity-85" : "opacity-65")}>
                          {count}
                        </span>
                      </button>
                    )
                  })
                )}
              </div>

              {/* Search, Status Filter & Sort */}
              <div className="flex flex-wrap items-center gap-2">
                {/* Search Input with `/` shortcut */}
                <div className="relative flex-1 sm:w-60 sm:flex-initial">
                  <IconSearch className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={query}
                    onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setQuery("")
                        searchInputRef.current?.blur()
                      }
                    }}
                    placeholder={t("searchPlaceholder")}
                    className="h-8 w-full rounded-lg border bg-background/70 pr-7 pl-8 text-xs text-foreground placeholder:text-muted-foreground focus:border-brand focus:outline-none"
                  />
                  {query ? (
                    <button
                      type="button"
                      onClick={() => setQuery("")}
                      className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      <IconX className="size-3.5" />
                    </button>
                  ) : (
                    <kbd className="pointer-events-none absolute top-1/2 right-2 hidden h-5 -translate-y-1/2 items-center justify-center rounded border bg-muted px-1.5 font-mono text-[10px] leading-none text-muted-foreground sm:inline-flex">
                      /
                    </kbd>
                  )}
                </div>

                {/* Quick Status Filter */}
                <div className="inline-flex h-8 items-center rounded-lg border bg-muted/50 p-0.5 text-xs">
                  {(
                    [
                      ["all", t("all")],
                      ["online", t("online")],
                      ["offline", t("offline")],
                      ["expiring", t("expiring")],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setStatusFilter(key)}
                      className={cn(
                        "inline-flex h-full items-center justify-center rounded-md px-2.5 leading-none font-medium transition-colors",
                        statusFilter === key
                          ? "bg-card text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* Sort Selector */}
                {activeView !== "matrix" && activeView !== "map" && (
                  <div className="inline-flex items-center gap-1">
                    <select
                      aria-label="Sort"
                      value={sortBy}
                      onChange={(e) => setSortBy((e.target as HTMLSelectElement).value as SortOption)}
                      className="h-8 rounded-lg border bg-card px-2.5 text-xs leading-none font-medium text-foreground focus:border-brand focus:outline-none"
                    >
                      <option value="default">{t("sortDefault")}</option>
                      <option value="speed">{t("sortSpeed")}</option>
                      <option value="cpu">{t("sortCpu")}</option>
                      <option value="mem">{t("sortMem")}</option>
                      <option value="traffic">{t("sortTraffic")}</option>
                      <option value="expiry">{t("sortExpiry")}</option>
                      {config.show_billing && <option value="value">{t("sortValue")}</option>}
                    </select>
                    {sortBy !== "default" && (
                      <button
                        type="button"
                        onClick={() => setSortAsc((a) => !a)}
                        className="inline-flex size-8 items-center justify-center rounded-lg border bg-card text-muted-foreground hover:text-foreground"
                      >
                        <IconSort className="size-3.5 text-brand" />
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Active View Body */}
            {baseSorted.length === 0 ? (
              <div className="surface py-16 text-center text-sm text-muted-foreground">
                {t("noNodes")}
              </div>
            ) : filteredNodes.length === 0 ? (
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
              (() => {
                const activeStudio = getStudioSkin(activeLayout)
                const isHairline = activeStudio?.gridMode === "grid-hairline"
                const gridClasses = activeStudio
                  ? activeStudio.gridMode === "grid-1"
                    ? "grid-cols-1 gap-3"
                    : activeStudio.gridMode === "grid-2"
                      ? "grid-cols-1 gap-4 lg:grid-cols-2"
                      : activeStudio.gridMode === "grid-4"
                        ? "grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
                        : isHairline
                          ? "grid-cols-1 gap-px overflow-hidden rounded-xl border sm:grid-cols-2 xl:grid-cols-3"
                          : "grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-3"
                  : activeLayout === "quitaview"
                    ? "gap-4 sm:grid-cols-2 xl:grid-cols-3"
                    : "gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
                const renderGrid = (list: Node[]) => (
                  <div
                    className={cn("grid items-stretch", gridClasses)}
                    style={
                      isHairline && activeStudio
                        ? { background: activeStudio.border, borderColor: activeStudio.border }
                        : undefined
                    }
                  >
                    {list.map((n) => (
                      <NodeCard
                        key={n.id}
                        node={n}
                        layout={activeLayout}
                        isDark={isDarkTheme}
                        showBilling={config.show_billing}
                        showCardRoutes={config.card_show_routes}
                        showCardUnlocks={config.card_show_unlocks}
                        showSla={config.show_sla}
                        slaStyle={config.sla_style}
                        slaStripBars={config.sla_strip_bars}
                        targetCurrency={config.target_currency}
                        focusProbes={focusProbes[String(n.id)]}
                        pushMonitors={pushMonitorsByNode.get(n.id)}
                        probeStripBars={config.probe_strip_bars}
                        pushStripBars={config.push_strip_bars}
                        probePlaceholder={config}
                        onOpen={openNode}
                        onShare={openShare}
                        onWarmDetail={warmDetail}
                        onHoverEnter={hoverEnabled ? handleCardHoverEnter : undefined}
                        onHoverLeave={hoverEnabled ? handleCardHoverLeave : undefined}
                      />
                    ))}
                  </div>
                )

                if (groupMode === "region" && validRegion === null) {
                  const buckets = new Map<string, Node[]>()
                  for (const n of filteredNodes) {
                    const code = normalizeRegionCode(n.country)
                    const arr = buckets.get(code)
                    if (arr) arr.push(n)
                    else buckets.set(code, [n])
                  }
                  const sections = [...buckets.entries()].sort((a, b) => {
                    if (a[0] === "" && b[0] !== "") return 1
                    if (b[0] === "" && a[0] !== "") return -1
                    return b[1].length - a[1].length || a[0].localeCompare(b[0])
                  })
                  if (sections.length >= 2) {
                    return (
                      <div className="space-y-5">
                        {sections.map(([code, list]) => {
                          const onlineInRegion = list.filter((n) => n.online).length
                          return (
                            <section key={`sec=${code}`} className="space-y-2.5">
                              <div className="flex items-center justify-between gap-2 px-1">
                                <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                                  {code && <CountryFlag code={code} />}
                                  <span>{code ? countryDisplayName(code, lang) : t("unknownRegion")}</span>
                                  {code && (
                                    <span className="font-mono text-[10px] font-normal text-muted-foreground">
                                      {code}
                                    </span>
                                  )}
                                  <span className="tnum rounded-full bg-muted px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                                    {onlineInRegion}/{list.length} {t("online")}
                                  </span>
                                </div>
                              </div>
                              {renderGrid(list)}
                            </section>
                          )
                        })}
                      </div>
                    )
                  }
                }
                return renderGrid(filteredNodes)
              })()
            ) : activeView === "map" ? (
              MapComp ? (
                <MapComp
                  nodes={filteredNodes}
                  onOpen={(id) => openNode(id, "all")}
                  onShare={(target) => openShare(target)}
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
                onShare={(target) => openShare(target)}
                onWarmDetail={warmDetail}
              />
            ) : (
              <div className="surface h-64 animate-pulse bg-muted/40" />
            )}
          </>
        )}
      </main>

      {/* Crafted Minimal Copyright & Repository Footer */}
      <footer className="relative z-10 mx-auto mt-10 w-full max-w-[1440px] px-4 sm:px-6">
        <div
          aria-hidden="true"
          className="h-px w-full"
          style={{
            background:
              "linear-gradient(90deg, transparent 0%, var(--border) 18%, var(--border) 82%, transparent 100%)",
          }}
        />
        <div className="flex flex-col items-center justify-between gap-3 py-5 text-xs text-muted-foreground sm:flex-row">
          <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 sm:justify-start">
            <span className="inline-flex items-center gap-1.5 font-semibold tracking-tight text-foreground">
              <span className="size-1.5 rounded-full bg-online/90" />
              RustProbe
            </span>
            <span aria-hidden="true" className="opacity-35">/</span>
            <span className="tnum">
              © {Math.max(2026, new Date().getFullYear())}{" "}
              <strong className="font-semibold tracking-wide text-foreground">GSDP</strong>
            </span>
            <span aria-hidden="true" className="hidden opacity-35 sm:inline">·</span>
            <span className="hidden text-[11px] tracking-wide opacity-80 sm:inline">All rights reserved</span>
          </div>

          <a
            href="https://github.com/GSDPGIT/rustprobe"
            target="_blank"
            rel="noopener noreferrer"
            title="GitHub Repository · GSDPGIT/rustprobe"
            className="group inline-flex items-center gap-2 rounded-full border border-border/80 bg-card/75 px-3.5 py-1.5 text-[11.5px] font-medium text-foreground/90 shadow-2xs backdrop-blur-xs transition-all duration-200 hover:border-brand/50 hover:bg-card hover:text-foreground hover:shadow-sm"
          >
            <svg
              viewBox="0 0 16 16"
              fill="currentColor"
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-brand"
            >
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
            </svg>
            <span className="font-mono text-[11px] tracking-tight">GSDPGIT/rustprobe</span>
            <span
              aria-hidden="true"
              className="text-[11px] leading-none text-muted-foreground transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-brand"
            >
              ↗
            </span>
          </a>
        </div>
      </footer>

      {/* Floating Simulated Demo Notice Badge (only shown on demo.rustprobe.com / ?demo=1) */}
      {isDemoHost && !demoNoticeClosed && (() => {
        const isEn = lang.startsWith("en")
        const isJa = lang.startsWith("ja")
        return (
          <aside
            aria-label={isEn ? "Demo Environment Notice" : "模拟演示站提示"}
            className="fixed right-3.5 bottom-3.5 z-40 flex items-center gap-2 rounded-full border border-border/80 bg-card/90 px-3 py-1.5 text-[11.5px] text-foreground shadow-lg backdrop-blur-md"
          >
            <span className="size-1.5 shrink-0 rounded-full bg-brand dot-pulse" aria-hidden="true" />
            <span className="font-medium">
              {isEn
                ? "Simulated Demo · Sample Fleet Data"
                : isJa
                  ? "デモ環境 · サンプルデータ表示中"
                  : "仅为模拟演示站 · 非真实服务器数据"}
            </span>
            <a
              href={isEn ? "https://rustprobe.com/en/" : "https://rustprobe.com/"}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[11px] font-semibold text-brand hover:underline"
            >
              {isEn ? "Website ↗" : isJa ? "公式サイト ↗" : "返回官网 ↗"}
            </a>
            <button
              type="button"
              onClick={() => setDemoNoticeClosed(true)}
              aria-label={isEn ? "Dismiss notice" : "关闭提示"}
              className="ml-0.5 inline-flex size-4 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              ×
            </button>
          </aside>
        )
      })()}

      {/* Viewport-level Right-Side Curated Skin Handle & Full-Height Drawer */}
      <SkinDrawerPanel
        open={skinDrawerOpen}
        setOpen={setSkinDrawerOpen}
        activeLayout={activeLayout}
        defaultLayout={siteLayout}
        isDark={isDarkTheme}
        isCustom={isCustomAppearance}
        onSelectLayout={handleSelectLayout}
        onReset={handleResetAppearance}
      />

      {/* Card Hover Quick-Look Customizable Panorama Popover */}
      {hoverEnabled && hoverPreview && HoverComp && config && openId === null && activeView === "grid" && (() => {
        const targetNode = baseSorted.find((n) => n.id === hoverPreview.nodeId)
        if (!targetNode) return null
        return (
          <HoverComp
            key={targetNode.id}
            node={targetNode}
            layout={hoverPreview.layout}
            hoverConfig={config}
            targetCurrency={config.target_currency}
            popoverRef={popoverElRef}
            onEnter={handlePopoverEnter}
            onLeave={handlePopoverLeave}
            onClose={dismissHoverPreview}
            onOpenDetail={(id) => openNode(id, "all")}
          />
        )
      })()}

      {/* On-demand Lazy Share Poster & SVG Status Badge Modal */}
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
