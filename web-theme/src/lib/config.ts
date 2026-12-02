import { short as THEME_SHORT } from "../../theme.json"
import { api } from "@/lib/api"

export type ViewMode = "grid" | "compact" | "table" | "matrix" | "map"
export type TargetCurrency = "CNY" | "USD" | "EUR" | "HKD" | "JPY" | "GBP"

export type ThemeConfig = {
  show_summary: boolean
  default_view: ViewMode
  show_billing: boolean
  target_currency: TargetCurrency
  notice: string
  wallpaper_url: string
  wallpaper_blur: number
  card_opacity: number
}

const VIEWS = new Set<string>(["grid", "compact", "table", "matrix", "map"])
const CURRENCIES = new Set<string>(["CNY", "USD", "EUR", "HKD", "JPY", "GBP"])

export const DEFAULT_CONFIG: ThemeConfig = {
  show_summary: true,
  default_view: "grid",
  show_billing: true,
  target_currency: "CNY",
  notice: "",
  wallpaper_url: "",
  wallpaper_blur: 16,
  card_opacity: 0.82,
}

export function isValidWallpaperUrl(raw?: string | null): boolean {
  if (!raw) return false
  const u = raw.trim()
  if (!u || /["'()\\\r\n]/.test(u)) return false
  return u.startsWith("https://") || (u.startsWith("/") && !u.startsWith("//"))
}

function clampNum(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export function normalizeConfig(saved: Record<string, unknown>): ThemeConfig {
  const rawWp = typeof saved.wallpaper_url === "string" ? saved.wallpaper_url.trim() : ""
  return {
    show_summary: typeof saved.show_summary === "boolean" ? saved.show_summary : DEFAULT_CONFIG.show_summary,
    default_view:
      typeof saved.default_view === "string" && VIEWS.has(saved.default_view)
        ? (saved.default_view as ViewMode)
        : DEFAULT_CONFIG.default_view,
    show_billing: typeof saved.show_billing === "boolean" ? saved.show_billing : DEFAULT_CONFIG.show_billing,
    target_currency:
      typeof saved.target_currency === "string" && CURRENCIES.has(saved.target_currency)
        ? (saved.target_currency as TargetCurrency)
        : DEFAULT_CONFIG.target_currency,
    notice: typeof saved.notice === "string" ? saved.notice.trim() : DEFAULT_CONFIG.notice,
    wallpaper_url: isValidWallpaperUrl(rawWp) ? rawWp : "",
    wallpaper_blur: clampNum(saved.wallpaper_blur, DEFAULT_CONFIG.wallpaper_blur, 0, 64),
    card_opacity: clampNum(saved.card_opacity, DEFAULT_CONFIG.card_opacity, 0.3, 1),
  }
}

export function loadConfig(): Promise<ThemeConfig> {
  return api<Record<string, unknown>>(`/themes/${THEME_SHORT}/config`)
    .then(normalizeConfig)
    .catch(() => DEFAULT_CONFIG)
}
