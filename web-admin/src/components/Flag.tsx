import { memo } from "react"

import { Badge } from "@/components/ui/badge"

// Resolved as external URLs (`assetsInlineLimit` refuses to inline country-flag-icons),
// so the main bundle holds only short hashed paths and the browser fetches only the
// flags actually rendered on screen.
const RAW_FLAGS = import.meta.glob<string>("../../node_modules/country-flag-icons/3x2/*.svg", {
  eager: true,
  import: "default",
  query: "?url",
})

const FLAG_URLS: Record<string, string> = Object.fromEntries(
  Object.entries(RAW_FLAGS).flatMap(([path, url]) => {
    const code = /\/([A-Z]{2})\.svg$/i.exec(path)?.[1]?.toUpperCase()
    return code ? [[code, url]] : []
  }),
)

const REGION_NAMES = (() => {
  try {
    return new Intl.DisplayNames(["zh-CN"], { type: "region" })
  } catch {
    return null
  }
})()

export function flagUrl(code: string): string | undefined {
  if (!code) return undefined
  return FLAG_URLS[code.trim().toUpperCase()]
}

export function regionName(code: string): string {
  const upper = code.trim().toUpperCase()
  if (!/^[A-Z]{2}$/.test(upper)) return upper
  try {
    return REGION_NAMES?.of(upper) || upper
  } catch {
    return upper
  }
}

export const ALL_COUNTRY_CODES = Object.keys(FLAG_URLS).sort()

/** Rounded 3:2 SVG flag with a hairline border so light-ground flags (JP, KR, FR) stay crisp. */
export const CountryFlag = memo(function CountryFlag({
  code,
  className = "h-3 w-4.5",
}: {
  code: string
  className?: string
}) {
  const upper = code.trim().toUpperCase()
  const url = FLAG_URLS[upper]
  if (!url) return null
  return (
    <img
      src={url}
      alt=""
      aria-hidden
      loading="lazy"
      decoding="async"
      className={`inline-block shrink-0 rounded-[2px] object-cover ring-1 ring-black/10 dark:ring-white/15 ${className}`}
    />
  )
})

/** Rounded SVG flag + uppercase ISO code pill for tables, headers and pickers. */
export const CountryBadge = memo(function CountryBadge({
  code,
  pinned = false,
  compact = false,
}: {
  code: string
  pinned?: boolean
  compact?: boolean
}) {
  const upper = code.trim().toUpperCase()
  if (!upper) return null
  const name = regionName(upper)
  const title = pinned ? `${name}（手动指定）` : name
  if (compact) {
    return (
      <span
        title={title}
        className="tnum inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
      >
        <CountryFlag code={upper} className="h-2.5 w-[15px]" />
        <span>{upper}</span>
      </span>
    )
  }
  return (
    <Badge
      variant="outline"
      title={title}
      className="tnum gap-1.5 px-1.5 py-0.5 align-middle font-normal text-muted-foreground"
    >
      <CountryFlag code={upper} className="h-3 w-[18px]" />
      <span>{upper}</span>
    </Badge>
  )
})
