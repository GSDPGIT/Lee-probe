import { useCallback, useEffect, useState } from "preact/hooks"
import {
  getStudioSkin,
  LAYOUT_IDS,
  layoutPaletteToLegacySkin,
  LEGACY_SKIN_MAP,
  PALETTE_IDS,
  resolveStudioSkin,
  SKIN_IDS,
  type LayoutId,
  type PaletteId,
  type SkinId,
} from "@/lib/config"

export type ThemePref = "light" | "dark" | "system"

const SYSTEM_DARK_MQ = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null

function readQueryParam(keys: readonly string[]): string {
  try {
    const sp = new URLSearchParams(window.location.search)
    for (const k of keys) {
      const val = (sp.get(k) ?? "").trim()
      if (val) return val
    }
  } catch {}
  return ""
}

function urlLayoutOverride(): LayoutId | undefined {
  const raw = readQueryParam(["layout", "skin"])
  return raw && LAYOUT_IDS.has(raw) ? (raw as LayoutId) : undefined
}

function urlModeOverride(): ThemePref | undefined {
  const raw = readQueryParam(["mode"]).toLowerCase()
  return raw === "light" || raw === "dark" || raw === "system" ? raw : undefined
}

export function useThemePreference() {
  const [pref, setPref] = useState<ThemePref>(() => {
    const queryMode = urlModeOverride()
    if (queryMode) return queryMode
    const queryLayout = urlLayoutOverride()
    const querySkin = queryLayout ? getStudioSkin(queryLayout) : null
    if (querySkin) return querySkin.defaultDark ? "dark" : "light"
    try {
      const stored = localStorage.getItem("theme")
      if (stored === "light" || stored === "dark") return stored
      const savedLayout = localStorage.getItem("lp_layout")
      const savedSkin = savedLayout ? getStudioSkin(savedLayout) : null
      if (savedSkin) return savedSkin.defaultDark ? "dark" : "light"
    } catch {}
    return "light"
  })

  const [systemDark, setSystemDark] = useState(() => SYSTEM_DARK_MQ?.matches ?? false)

  useEffect(() => {
    if (!SYSTEM_DARK_MQ) return
    const onChange = (ev: MediaQueryListEvent) => setSystemDark(ev.matches)
    SYSTEM_DARK_MQ.addEventListener("change", onChange)
    return () => SYSTEM_DARK_MQ.removeEventListener("change", onChange)
  }, [])

  const isDark = pref === "dark" || (pref === "system" && systemDark)

  useEffect(() => {
    document.documentElement.classList.toggle("dark", isDark)
  }, [isDark])

  const updatePref = useCallback((next: ThemePref) => {
    try {
      if (next === "system") localStorage.removeItem("theme")
      else localStorage.setItem("theme", next)
    } catch {}
    const darkNow = next === "dark" || (next === "system" && (SYSTEM_DARK_MQ?.matches ?? false))
    document.documentElement.classList.toggle("dark", darkNow)
    setPref(next)
  }, [])

  return [pref, updatePref, isDark] as const
}

const TOKEN_PAIRS = (studio: NonNullable<ReturnType<typeof resolveStudioSkin>>): readonly [string, string][] => [
  ["--background", studio.pageBg],
  ["--foreground", studio.fg],
  ["--card", studio.cardSolid],
  ["--card-foreground", studio.fg],
  ["--popover", studio.cardSolid],
  ["--primary", studio.accent],
  ["--primary-foreground", studio.dark ? "#090b10" : "#ffffff"],
  ["--secondary", studio.subBg],
  ["--secondary-foreground", studio.fg],
  ["--muted", studio.subBg],
  ["--muted-foreground", studio.muted],
  ["--accent", studio.subBg],
  ["--accent-foreground", studio.fg],
  ["--border", studio.border],
  ["--ring", studio.accent],
  ["--brand", studio.accent],
  ["--online", studio.okHex],
  ["--maint", studio.dark ? "#38bdf8" : "#0284c7"],
  ["--offline", studio.muted],
  ["--warn", studio.dark ? "#fbbf24" : "#d97706"],
  ["--danger", studio.offHex],
  ["--bar-track", studio.trackBg],
  ["--radius", studio.sharp ? "0.375rem" : studio.glass ? "1.125rem" : "0.875rem"],
  ["--studio-bg", studio.bgCss],
  ["--studio-card", studio.cardBg],
  ["--studio-border", studio.border],
  ["--studio-sub", studio.subBg],
]

const CLEARABLE_VARS = [
  "--background", "--foreground", "--card", "--card-foreground", "--popover",
  "--primary", "--primary-foreground", "--secondary", "--secondary-foreground",
  "--muted", "--muted-foreground", "--accent", "--accent-foreground",
  "--border", "--ring", "--brand", "--online", "--maint", "--offline",
  "--warn", "--danger", "--bar-track", "--radius",
  "--studio-bg", "--studio-card", "--studio-border", "--studio-sub",
] as const

export function syncAppearanceDom(layout: LayoutId, palette: PaletteId, isDark: boolean) {
  const el = document.documentElement
  el.dataset.layout = layout
  el.dataset.palette = palette
  el.dataset.skin = layoutPaletteToLegacySkin(layout, palette)

  const skin = resolveStudioSkin(layout, isDark)
  if (!skin) {
    delete el.dataset.studio
    delete el.dataset.studioTone
    for (const key of CLEARABLE_VARS) el.style.removeProperty(key)
    return
  }

  el.dataset.studio = "1"
  el.dataset.studioTone = skin.dark ? "dark" : "light"
  el.classList.toggle("dark", skin.dark)
  for (const [k, v] of TOKEN_PAIRS(skin)) el.style.setProperty(k, v)
}

export function useAppearanceState(siteLayout: LayoutId, sitePalette: PaletteId, isDark: boolean) {
  const [override, setOverride] = useState<{ layout?: LayoutId; palette?: PaletteId }>(() => {
    const fromUrl = urlLayoutOverride()
    if (fromUrl) return { layout: fromUrl }
    try {
      const savedLayout = localStorage.getItem("lp_layout")
      const savedPalette = localStorage.getItem("lp_palette")
      const validPalette = savedPalette && PALETTE_IDS.has(savedPalette) ? (savedPalette as PaletteId) : undefined
      if (savedLayout && LAYOUT_IDS.has(savedLayout)) {
        return { layout: savedLayout as LayoutId, palette: validPalette }
      }
      if (validPalette) return { palette: validPalette }
      const legacy = localStorage.getItem("skin")
      if (legacy && SKIN_IDS.has(legacy)) return LEGACY_SKIN_MAP[legacy as SkinId]
    } catch {}
    return {}
  })

  const activeLayout: LayoutId = override.layout ?? siteLayout
  const activePalette: PaletteId = override.palette ?? sitePalette
  const isCustom = override.layout !== undefined || override.palette !== undefined

  useEffect(() => {
    syncAppearanceDom(activeLayout, activePalette, isDark)
  }, [activeLayout, activePalette, isDark])

  const selectLayout = useCallback(
    (next: LayoutId) => {
      try {
        localStorage.setItem("lp_layout", next)
        if (override.palette) localStorage.setItem("lp_palette", override.palette)
        localStorage.removeItem("skin")
        const cur = new URL(window.location.href)
        if (cur.searchParams.has("layout") || cur.searchParams.has("skin")) {
          cur.searchParams.delete("skin")
          cur.searchParams.set("layout", next)
          history.replaceState({}, "", cur.pathname + cur.search + cur.hash)
        }
      } catch {}
      syncAppearanceDom(next, activePalette, isDark)
      setOverride((prev) => ({ ...prev, layout: next }))
    },
    [activePalette, isDark, override.palette],
  )

  const resetAppearance = useCallback(() => {
    try {
      for (const k of ["lp_layout", "lp_layout_light", "lp_layout_dark", "lp_palette", "skin"]) {
        localStorage.removeItem(k)
      }
    } catch {}
    syncAppearanceDom(siteLayout, sitePalette, isDark)
    setOverride({})
  }, [siteLayout, sitePalette, isDark])

  return { activeLayout, activePalette, isCustom, selectLayout, resetAppearance }
}
