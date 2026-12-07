import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks"
import type { ComponentType, CSSProperties } from "preact"
import {
  api,
  fetchFocusProbes,
  fetchPublicPushMonitors,
  groupsOf,
  incidentBody,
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
  isStudioSkin,
  isValidWallpaperUrl,
  LAYOUT_IDS,
  layoutPaletteToLegacySkin,
  LAYOUTS,
  LEGACY_SKIN_MAP,
  loadConfig,
  PALETTE_IDS,
  PALETTES_BY_LAYOUT,
  sanitizeCustomCss,
  SKIN_IDS,
  STUDIO_SKINS,
  type HoverPanoramaConfig,
  type LayoutId,
  type LegacyLayoutId,
  type PaletteId,
  type SkinId,
  type TargetCurrency,
  type ThemeConfig,
  type ViewMode,
} from "@/lib/config"
import { LangSwitcher } from "@/components/Badges"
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
import { expiresIn, fetchLiveRates, monthUsage, percent, remainingValue, useLiveRates } from "@/lib/format"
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
  anchorTop: boolean
  hoverConfig: HoverPanoramaConfig
  targetCurrency: TargetCurrency
  onEnter: () => void
  onLeave: () => void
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

function useTriTheme() {
  const [pref, setPref] = useState<ThemePref>(() => {
    try {
      const v = localStorage.getItem("theme")
      return v === "light" || v === "dark" ? v : "system"
    } catch {
      return "system"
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
    const apply = () => {
      try {
        if (next === "system") localStorage.removeItem("theme")
        else localStorage.setItem("theme", next)
      } catch {}
      const nextDark = next === "dark" || (next === "system" && (DARK_MQ?.matches ?? false))
      document.documentElement.classList.toggle("dark", nextDark)
      setPref(next)
    }

    const doc = document as Document & { startViewTransition?: (cb: () => void) => void }
    if (typeof doc.startViewTransition === "function") {
      doc.startViewTransition(apply)
    } else {
      apply()
    }
  }, [])

  return [pref, changeTheme] as const
}

const STUDIO_CSS_VARS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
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
  "--danger",
  "--bar-track",
  "--radius",
  "--studio-bg",
  "--studio-card",
  "--studio-border",
  "--studio-sub",
] as const

function applyLayoutPaletteDom(layout: LayoutId, palette: PaletteId) {
  const root = document.documentElement
  root.dataset.layout = layout
  root.dataset.palette = palette
  root.dataset.skin = layoutPaletteToLegacySkin(layout, palette)

  const studio = getStudioSkin(layout)
  if (studio) {
    root.dataset.studio = "1"
    root.dataset.studioTone = studio.dark ? "dark" : "light"
    root.style.setProperty("--background", studio.pageBg)
    root.style.setProperty("--foreground", studio.fg)
    root.style.setProperty("--card", studio.cardSolid)
    root.style.setProperty("--card-foreground", studio.fg)
    root.style.setProperty("--popover", studio.cardSolid)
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

function useLayoutPalette(siteLayout: LayoutId, sitePalette: PaletteId) {
  const [userPref, setUserPref] = useState<{ layout?: LayoutId; palette?: PaletteId }>(() => {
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
    applyLayoutPaletteDom(activeLayout, activePalette)
  }, [activeLayout, activePalette])

  const withTransition = useCallback((fn: () => void) => {
    const doc = document as Document & { startViewTransition?: (cb: () => void) => void }
    if (typeof doc.startViewTransition === "function") doc.startViewTransition(fn)
    else fn()
  }, [])

  const selectLayout = useCallback(
    (nextLayout: LayoutId) => {
      withTransition(() => {
        try {
          localStorage.setItem("lp_layout", nextLayout)
          if (userPref.palette) localStorage.setItem("lp_palette", userPref.palette)
          localStorage.removeItem("skin")
        } catch {}
        applyLayoutPaletteDom(nextLayout, activePalette)
        setUserPref((prev) => ({ ...prev, layout: nextLayout }))
      })
    },
    [activePalette, userPref.palette, withTransition],
  )

  const selectPalette = useCallback(
    (nextPalette: PaletteId) => {
      withTransition(() => {
        try {
          if (userPref.layout) localStorage.setItem("lp_layout", userPref.layout)
          localStorage.setItem("lp_palette", nextPalette)
          localStorage.removeItem("skin")
        } catch {}
        applyLayoutPaletteDom(activeLayout, nextPalette)
        setUserPref((prev) => ({ ...prev, palette: nextPalette }))
      })
    },
    [activeLayout, userPref.layout, withTransition],
  )

  const resetAppearance = useCallback(() => {
    withTransition(() => {
      try {
        localStorage.removeItem("lp_layout")
        localStorage.removeItem("lp_palette")
        localStorage.removeItem("skin")
      } catch {}
      applyLayoutPaletteDom(siteLayout, sitePalette)
      setUserPref({})
    })
  }, [siteLayout, sitePalette, withTransition])

  return { activeLayout, activePalette, isCustom, selectLayout, selectPalette, resetAppearance }
}

/** Tiny wireframe glyph giving each of the 6 layouts an instant visual signature in the selector. */
function LayoutMiniGlyph({ layout }: { layout: LegacyLayoutId }) {
  switch (layout) {
    case "nezha":
      return (
        <span className="flex h-4 w-5 shrink-0 flex-col justify-between rounded-[2px] border border-border border-l-2 border-l-brand bg-background/70 p-[2px]">
          <span className="h-[2px] w-full rounded-full bg-brand/75" />
          <span className="h-[2px] w-4/5 rounded-full bg-online/75" />
          <span className="h-[2px] w-3/5 rounded-full bg-muted-foreground/50" />
        </span>
      )
    case "komari":
      return (
        <span className="grid h-4 w-5 shrink-0 grid-cols-2 place-items-center gap-[2px] rounded-[4px] border border-border bg-background/70 p-[2px]">
          <span className="size-[5px] rounded-full border-[1.5px] border-brand" />
          <span className="size-[5px] rounded-full border-[1.5px] border-online" />
          <span className="size-[5px] rounded-full border-[1.5px] border-warn" />
          <span className="size-[5px] rounded-full border-[1.5px] border-brand/60" />
        </span>
      )
    case "terminal":
      return (
        <span className="flex h-4 w-5 shrink-0 flex-col justify-between rounded-[2px] border border-brand/70 bg-background/80 p-[2px] font-mono text-[6px] leading-none text-brand">
          <span>&gt;_</span>
          <span className="h-[2px] w-full bg-brand/65" />
        </span>
      )
    case "glass":
      return (
        <span className="flex h-4 w-5 shrink-0 flex-col justify-between rounded-[4px] border border-brand/40 bg-gradient-to-br from-brand/25 via-background/70 to-online/25 p-[2px]">
          <span className="h-[3px] w-2.5 rounded-full bg-foreground/60" />
          <span className="h-[1.5px] w-full rounded-full bg-gradient-to-r from-brand to-online" />
        </span>
      )
    case "editorial":
      return (
        <span className="grid h-4 w-5 shrink-0 grid-cols-2 grid-rows-2 border border-foreground/45 bg-background/80">
          <span className="border-r border-b border-foreground/30" />
          <span className="border-b border-foreground/30 bg-brand/25" />
          <span className="border-r border-foreground/30" />
          <span />
        </span>
      )
    case "quitaview":
      return (
        <span className="grid h-4 w-5 shrink-0 grid-cols-[1.45fr_1fr] gap-[2px] rounded-[4px] border border-foreground/30 bg-zinc-950 p-[2px]">
          <span className="flex flex-col justify-between rounded-[2px] bg-zinc-800/90 p-[1.5px]">
            <span className="h-[2px] w-full rounded-full bg-emerald-400" />
            <span className="grid grid-cols-3 gap-[1px]">
              <span className="h-[2px] rounded-[0.5px] bg-zinc-300/80" />
              <span className="h-[2px] rounded-[0.5px] bg-zinc-300/60" />
              <span className="h-[2px] rounded-[0.5px] bg-zinc-300/40" />
            </span>
          </span>
          <span className="flex flex-col justify-between rounded-[2px] bg-zinc-800/75 p-[1.5px]">
            <span className="h-[2px] w-3/4 rounded-full bg-zinc-200/85" />
            <span className="h-[3px] w-full rounded-[1px] bg-zinc-200/90" />
          </span>
        </span>
      )
    default:
      return (
        <span className="grid h-4 w-5 shrink-0 grid-cols-2 gap-[2px] rounded-[3px] border border-border bg-background/70 p-[2px]">
          <span className="rounded-[1px] bg-brand/75" />
          <span className="rounded-[1px] bg-online/75" />
          <span className="rounded-[1px] bg-muted-foreground/45" />
          <span className="rounded-[1px] bg-brand/45" />
        </span>
      )
  }
}

function LayoutPaletteSwitcher({
  activeLayout,
  activePalette,
  isCustom,
  onSelectLayout,
  onSelectPalette,
  onReset,
}: {
  activeLayout: LayoutId
  activePalette: PaletteId
  isCustom: boolean
  onSelectLayout: (next: LayoutId) => void
  onSelectPalette: (next: PaletteId) => void
  onReset: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<"studio" | "classic">(() => (isStudioSkin(activeLayout) ? "studio" : "studio"))
  const [toneFilter, setToneFilter] = useState<"all" | "dark" | "light">("all")
  const [skinQuery, setSkinQuery] = useState("")
  const boxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("keydown", onKey)
    }
  }, [open])

  const activeStudio = getStudioSkin(activeLayout)
  const legacyLayout: LegacyLayoutId = isStudioSkin(activeLayout) ? "bento" : activeLayout
  const palettes = PALETTES_BY_LAYOUT[legacyLayout]
  const activePaletteMeta = palettes.find((p) => p.id === activePalette) ?? palettes[0]
  const activeLayoutMeta = LAYOUTS.find((l) => l.id === legacyLayout) ?? LAYOUTS[0]
  const btnSwatch: [string, string, string] = activeStudio ? activeStudio.swatch : [...activePaletteMeta.swatch]
  const btnTitle = activeStudio
    ? `${t("skinTitle")} · ${activeStudio.name}`
    : `${t("skinTitle")} · ${activeLayoutMeta.name} / ${activePaletteMeta.name}`

  const filteredStudios = useMemo(() => {
    const q = skinQuery.trim().toLowerCase()
    return STUDIO_SKINS.filter((s) => {
      if (toneFilter === "dark" && !s.dark) return false
      if (toneFilter === "light" && s.dark) return false
      if (!q) return true
      return `${s.num} ${s.name} ${s.shortName} ${s.group} ${s.desc}`.toLowerCase().includes(q)
    })
  }, [toneFilter, skinQuery])

  const stepStudio = (dir: number) => {
    const list = filteredStudios.length > 0 ? filteredStudios : STUDIO_SKINS
    const idx = list.findIndex((s) => s.id === activeLayout)
    const next = list[(idx + dir + list.length) % list.length]
    if (next) onSelectLayout(next.id)
  }

  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        title={btnTitle}
        aria-label={t("skinTitle")}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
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

      {/* Fixed right-edge floating handle for instant access to all 56 curated skins */}
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          title="展开右侧全部 56 套精选皮肤"
          aria-label="展开右侧全部 56 套精选皮肤"
          className="fixed right-0 top-1/2 z-40 flex -translate-y-1/2 flex-col items-center gap-1.5 rounded-l-xl border border-r-0 border-border/80 bg-card/95 px-2 py-3 text-[11px] font-semibold text-foreground shadow-lg backdrop-blur-md transition-all hover:bg-accent hover:pr-2.5"
          style={{ backgroundColor: "var(--popover)" }}
        >
          <IconPalette className="size-3.5 text-brand" />
          <span className="[writing-mode:vertical-rl] tracking-wider">皮肤</span>
          <span className="tnum rounded-full bg-brand/15 px-1.5 py-0.5 text-[9.5px] font-bold text-brand">
            {STUDIO_SKINS.length}
          </span>
        </button>
      )}

      {open && (
        <aside
          role="dialog"
          aria-label="右侧全量精选皮肤切换栏"
          className="fixed bottom-0 right-0 top-0 z-50 flex w-[min(22rem,92vw)] flex-col border-l border-border/80 shadow-2xl backdrop-blur-xl"
          style={{ backgroundColor: "var(--popover)" }}
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3.5 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <IconPalette className="size-4 shrink-0 text-brand" />
              <div className="min-w-0">
                <div className="truncate text-xs font-bold text-foreground">
                  已选皮肤库 · {STUDIO_SKINS.length} 套
                </div>
                <div className="truncate text-[10px] text-muted-foreground">
                  {activeStudio ? `${activeStudio.num} ${activeStudio.shortName}` : `${activeLayoutMeta.name} · 经典`}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {tab === "studio" && (
                <>
                  <button
                    type="button"
                    onClick={() => stepStudio(-1)}
                    title="上一套皮肤"
                    className="inline-flex h-6 items-center justify-center rounded-md border border-border/70 bg-card/70 px-1.5 text-[11px] text-foreground hover:bg-accent"
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    onClick={() => stepStudio(1)}
                    title="下一套皮肤"
                    className="inline-flex h-6 items-center justify-center rounded-md border border-border/70 bg-card/70 px-1.5 text-[11px] text-foreground hover:bg-accent"
                  >
                    →
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="收起皮肤栏"
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <IconX className="size-3.5" />
              </button>
            </div>
          </div>

          <div className="space-y-2 border-b border-border/70 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1 rounded-lg border border-border/70 bg-muted/50 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setTab("studio")}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-semibold transition-colors",
                    tab === "studio" ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  精选 {STUDIO_SKINS.length} 套
                </button>
                <button
                  type="button"
                  onClick={() => setTab("classic")}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-semibold transition-colors",
                    tab === "classic" ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  经典 7×6
                </button>
              </div>
              {isCustom && (
                <button
                  type="button"
                  onClick={onReset}
                  className="text-[11px] font-medium text-brand hover:underline"
                >
                  {t("skinReset")}
                </button>
              )}
            </div>

            {tab === "studio" && (
              <div className="space-y-1.5">
                <input
                  type="text"
                  value={skinQuery}
                  onInput={(e) => setSkinQuery((e.target as HTMLInputElement).value)}
                  placeholder="搜索编号或风格（如 1010 / 雷神 / 登机牌）…"
                  className="w-full rounded-lg border border-border/70 bg-card/70 px-2.5 py-1.5 text-[11px] text-foreground outline-none placeholder:text-muted-foreground focus:border-brand"
                />
                <div className="flex items-center gap-1 text-[10px]">
                  {(
                    [
                      ["all", `全部 (${STUDIO_SKINS.length})`],
                      ["dark", `深色 (${STUDIO_SKINS.filter((s) => s.dark).length})`],
                      ["light", `浅色 (${STUDIO_SKINS.filter((s) => !s.dark).length})`],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setToneFilter(k)}
                      className={cn(
                        "rounded-full border px-2 py-0.5 font-medium transition-colors",
                        toneFilter === k
                          ? "border-brand bg-brand/15 text-brand"
                          : "border-border/70 bg-card/50 text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="flex-1 overflow-y-auto px-3 py-2.5">
            {tab === "studio" ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                  <span>{STUDIO_SKINS.length} 套精选保留皮肤（#06 默认）</span>
                  <span>显示 {filteredStudios.length} 套</span>
                </div>
                <div className="grid grid-cols-1 gap-1.5">
                  {filteredStudios.map((s) => {
                    const selected = activeLayout === s.id
                    return (
                      <button
                        key={s.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => onSelectLayout(s.id)}
                        title={`${s.name} · ${s.desc}`}
                        className={cn(
                          "flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-all",
                          selected
                            ? "border-brand bg-brand/10 ring-1 ring-brand/40"
                            : "border-border/70 bg-card/60 hover:border-brand/40 hover:bg-accent/60",
                        )}
                      >
                        <span
                          className="flex size-7 shrink-0 items-end justify-center gap-[2px] rounded-md border border-white/15 p-1"
                          style={{ backgroundColor: s.swatch[0] }}
                        >
                          <span className="h-[42%] w-[2.5px] rounded-full opacity-45" style={{ backgroundColor: s.swatch[1] }} />
                          <span className="h-[72%] w-[2.5px] rounded-full opacity-80" style={{ backgroundColor: s.swatch[1] }} />
                          <span className="h-full w-[2.5px] rounded-full" style={{ backgroundColor: s.swatch[2] }} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="tnum text-[10px] font-bold text-brand">{s.num}</span>
                            <span className="truncate text-[11.5px] font-semibold text-foreground">{s.shortName}</span>
                          </span>
                          <span className="block truncate text-[9.5px] text-muted-foreground">
                            {s.dark ? "深色" : "浅色"} · {s.desc}
                          </span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <div className="text-[10.5px] font-medium text-muted-foreground">经典布局架构 (7 套)</div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {LAYOUTS.map((l) => {
                      const selected = activeLayout === l.id
                      return (
                        <button
                          key={l.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => onSelectLayout(l.id)}
                          title={`${l.name} · ${l.desc}`}
                          className={cn(
                            "flex flex-col gap-1 rounded-lg border p-2 text-left transition-all",
                            selected
                              ? "border-brand bg-brand/10 ring-1 ring-brand/40"
                              : "border-border/70 bg-card/60 hover:border-brand/40 hover:bg-accent/60",
                          )}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-[11.5px] font-semibold text-foreground">{l.name}</span>
                            <LayoutMiniGlyph layout={l.id} />
                          </div>
                          <span className="truncate text-[9.5px] text-muted-foreground">{l.enName}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-border/70 pt-2.5">
                  <div className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
                    <span className="font-medium">{activeLayoutMeta.name} · 专属配色</span>
                    <span className="truncate text-[10px] text-foreground/80">{activePaletteMeta.name}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {palettes.map((p) => {
                      const selected = !activeStudio && activePalette === p.id
                      return (
                        <button
                          key={p.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => {
                            if (activeStudio) onSelectLayout(legacyLayout)
                            onSelectPalette(p.id)
                          }}
                          className={cn(
                            "flex items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5 text-left transition-all",
                            selected
                              ? "border-brand bg-brand/10 ring-1 ring-brand/40"
                              : "border-border/70 bg-card/60 hover:border-brand/40 hover:bg-accent/60",
                          )}
                        >
                          <span className="truncate text-[11px] font-medium text-foreground">{p.name}</span>
                          <span className="inline-flex shrink-0 items-center -space-x-1">
                            {p.swatch.map((hex, i) => (
                              <span
                                key={i}
                                className="size-2.5 rounded-full ring-1 ring-black/15 dark:ring-white/20"
                                style={{ background: hex }}
                              />
                            ))}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  )
}

export function App() {
  const { t } = useI18n()
  const [themePref, setThemePref] = useTriTheme()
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
  const {
    activeLayout,
    activePalette,
    isCustom: isCustomAppearance,
    selectLayout,
    selectPalette,
    resetAppearance,
  } = useLayoutPalette(config?.layout ?? "s06", config?.palette ?? "p1")
  const { nodes, incidents, error, closed, lastSyncedAt, syncDegraded, retryNow } = useNodes(!statusSlug)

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
  }, [statusSlug, closed, probeStripBars])

  // Lazy-loaded chunks (zero entry-bundle overhead)
  const [DetailComp, setDetailComp] = useState<ComponentType<DetailProps> | null>(null)
  const [ViewsComp, setViewsComp] = useState<ComponentType<SecondaryViewsProps> | null>(null)
  const [MapComp, setMapComp] = useState<ComponentType<WorldMapProps> | null>(null)
  const [ShareComp, setShareComp] = useState<ComponentType<ShareModalProps> | null>(null)
  const [HoverComp, setHoverComp] = useState<ComponentType<HoverPanoramaProps> | null>(null)
  const [hoverPreview, setHoverPreview] = useState<{ nodeId: number; anchorTop: boolean } | null>(null)
  const hoverOpenTimer = useRef<number | null>(null)
  const hoverCloseTimer = useRef<number | null>(null)

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimer.current !== null) {
      window.clearTimeout(hoverOpenTimer.current)
      hoverOpenTimer.current = null
    }
    if (hoverCloseTimer.current !== null) {
      window.clearTimeout(hoverCloseTimer.current)
      hoverCloseTimer.current = null
    }
  }, [])

  const closeHoverPreview = useCallback(() => {
    clearHoverTimers()
    setHoverPreview(null)
  }, [clearHoverTimers])

  const hoverEnabled = config ? hasAnyHoverSection(config) : false

  const handleCardHoverEnter = useCallback(
    (node: Node, rect: DOMRect) => {
      if (!hoverEnabled) return
      if (hoverCloseTimer.current !== null) {
        window.clearTimeout(hoverCloseTimer.current)
        hoverCloseTimer.current = null
      }
      if (hoverOpenTimer.current !== null) window.clearTimeout(hoverOpenTimer.current)
      const anchorTop = rect.top + rect.height / 2 >= window.innerHeight * 0.48
      void fetchHoverPanoramaChunk().then((Comp) => setHoverComp(() => Comp))
      hoverOpenTimer.current = window.setTimeout(() => {
        setHoverPreview({ nodeId: node.id, anchorTop })
      }, 360)
    },
    [hoverEnabled],
  )

  const handleCardHoverLeave = useCallback(() => {
    if (hoverOpenTimer.current !== null) {
      window.clearTimeout(hoverOpenTimer.current)
      hoverOpenTimer.current = null
    }
    if (hoverCloseTimer.current !== null) window.clearTimeout(hoverCloseTimer.current)
    hoverCloseTimer.current = window.setTimeout(() => {
      setHoverPreview(null)
    }, 260)
  }, [])

  const handlePopoverEnter = useCallback(() => {
    if (hoverCloseTimer.current !== null) {
      window.clearTimeout(hoverCloseTimer.current)
      hoverCloseTimer.current = null
    }
  }, [])

  useEffect(() => {
    return () => clearHoverTimers()
  }, [clearHoverTimers])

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
    if (openId !== null || shareTarget !== undefined || activeView !== "grid" || !hoverEnabled) {
      closeHoverPreview()
    }
  }, [openId, shareTarget, activeView, hoverEnabled, closeHoverPreview])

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

  // Toolbar search, group, status & sort state
  const [query, setQuery] = useState("")
  const [group, setGroup] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
  const [sortBy, setSortBy] = useState<SortOption>("default")
  const [sortAsc, setSortAsc] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)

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

  useEffect(() => {
    if (statusSlug) return
    document.title = [selectedNode?.name, me?.site_name || "Aurora Monitor"].filter(Boolean).join(" · ")
  }, [selectedNode?.name, me?.site_name, statusSlug])

  const groups = useMemo(() => groupsOf(baseSorted), [baseSorted])
  const ungroupedCount = useMemo(() => baseSorted.filter((n) => !n.group).length, [baseSorted])
  const validGroup =
    group === null || (group === "" ? ungroupedCount > 0 : groups.includes(group)) ? group : null

  const groupNodes = useMemo(
    () => (validGroup === null ? baseSorted : baseSorted.filter((n) => (n.group ?? "") === validGroup)),
    [baseSorted, validGroup],
  )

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
      const hay = `${n.name} ${n.group ?? ""} ${n.country} ${n.os} ${n.virt} ${n.cpu_name} ${n.public_remark ?? ""} ${n.remark ?? ""} ${gpuNames} ${containerNames} ${routeNames} ${unlockNames} ${serviceNames}`.toLowerCase()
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
  }, [groupNodes, query, statusFilter, sortBy, sortAsc, targetCurrency, ratesMeta.updatedAt])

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
    <div className={cn("relative min-h-svh pb-12", hasWallpaper && "has-wallpaper")} style={wpStyle}>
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
              <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-brand to-online text-white shadow-xs">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" className="size-4">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M4 13.5h3l2.2-6.5 3.4 10 2.3-5.5H19" />
                </svg>
              </span>
              <span className="truncate text-[14px] font-semibold tracking-tight text-foreground transition-opacity group-hover:opacity-80 sm:text-[15px]">
                {me.site_name || "Monitor"}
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
            <LayoutPaletteSwitcher
              activeLayout={activeLayout}
              activePalette={activePalette}
              isCustom={isCustomAppearance}
              onSelectLayout={selectLayout}
              onSelectPalette={selectPalette}
              onReset={resetAppearance}
            />

            {/* Tri-state Theme Switcher (Light / Dark / System) */}
            <div
              role="group"
              aria-label="Theme"
              className="inline-flex h-8 items-center rounded-lg border bg-muted/60 p-0.5"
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
                  onClick={() => setThemePref(mode)}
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

            <a
              href="/admin/"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border bg-card px-2.5 text-xs leading-none font-medium text-foreground shadow-2xs transition-colors hover:bg-accent"
            >
              <IconSettings className="size-3.5 text-muted-foreground" />
              <span className="hidden sm:inline">{me.authed ? t("console") : t("login")}</span>
            </a>
          </div>
        </div>
      </header>

      <main className="relative z-10 mx-auto max-w-[1440px] space-y-4 px-4 pt-4 sm:px-6">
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
                group={validGroup}
                layout={activeLayout}
                showBilling={config.show_billing}
                targetCurrency={config.target_currency}
              />
            )}

            {/* Instant Search, Group Capsules, Quick Status & Sort Productivity Toolbar */}
            <div className="surface flex flex-col gap-2.5 px-3.5 py-2.5 lg:flex-row lg:items-center lg:justify-between">
              {/* Group Capsules */}
              <div className="flex flex-wrap items-center gap-1.5">
                {[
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
                })}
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
                return (
                  <div
                    className={cn("grid items-stretch", gridClasses)}
                    style={
                      isHairline && activeStudio
                        ? { background: activeStudio.border, borderColor: activeStudio.border }
                        : undefined
                    }
                  >
                    {filteredNodes.map((n) => (
                      <NodeCard
                        key={n.id}
                        node={n}
                        layout={activeLayout}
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

      {/* Card Hover Quick-Look Customizable Panorama Popover */}
      {hoverEnabled && hoverPreview && HoverComp && config && openId === null && activeView === "grid" && (() => {
        const targetNode = baseSorted.find((n) => n.id === hoverPreview.nodeId)
        if (!targetNode) return null
        return (
          <HoverComp
            node={targetNode}
            anchorTop={hoverPreview.anchorTop}
            hoverConfig={config}
            targetCurrency={config.target_currency}
            onEnter={handlePopoverEnter}
            onLeave={handleCardHoverLeave}
            onClose={closeHoverPreview}
            onOpenDetail={(id) => openNode(id, "all")}
          />
        )
      })()}

      {/* On-demand Lazy Share Poster & SVG Status Badge Modal */}
      {shareTarget !== undefined && ShareComp && config && (
        <ShareComp
          node={shareTarget === null ? null : (baseSorted.find((n) => n.id === shareTarget.id) ?? shareTarget)}
          siteName={me.site_name || "Aurora Monitor"}
          defaultCurrency={config.target_currency}
          onClose={() => setShareTarget(undefined)}
        />
      )}
    </div>
  )
}
