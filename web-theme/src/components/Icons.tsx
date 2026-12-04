import type { CSSProperties, JSX } from "preact"
import { cn } from "@/lib/cn"
import { osName } from "@/lib/format"

type IconProps = JSX.SVGAttributes<SVGSVGElement> & { className?: string }

function Svg({ className, children, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width={1.65}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      className={cn("size-4 shrink-0", className)}
      {...rest}
    >
      {children}
    </svg>
  )
}

export const IconSun = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.5v2M12 19.5v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2.5 12h2M19.5 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
  </Svg>
)

export const IconMoon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z" />
  </Svg>
)

export const IconSystem = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M8 20h8M12 16v4" />
  </Svg>
)

export const IconPalette = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 2.75a9.25 9.25 0 1 0 0 18.5h1.1a2.15 2.15 0 0 0 1.6-3.6l-.3-.32a2.15 2.15 0 0 1 1.56-3.63h2.14A3.15 3.15 0 0 0 21.25 10.6C21.25 6.18 17.07 2.75 12 2.75Z" />
    <circle cx="7.5" cy="10.5" r="1" fill="currentColor" stroke="none" />
    <circle cx="10.5" cy="7.2" r="1" fill="currentColor" stroke="none" />
    <circle cx="14.5" cy="7.5" r="1" fill="currentColor" stroke="none" />
    <circle cx="16.8" cy="10.8" r="1" fill="currentColor" stroke="none" />
  </Svg>
)

export const IconGrid = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="3" width="7.5" height="7.5" rx="1.8" />
    <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8" />
    <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8" />
    <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8" />
  </Svg>
)

export const IconRows = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="4" rx="1.2" />
    <rect x="3" y="10" width="18" height="4" rx="1.2" />
    <rect x="3" y="16" width="18" height="4" rx="1.2" />
  </Svg>
)

export const IconTable = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 9.5h18M3 14.5h18M9 9.5V20" />
  </Svg>
)

export const IconMatrix = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="6.5" cy="6.5" r="2" />
    <circle cx="12" cy="6.5" r="2" />
    <circle cx="17.5" cy="6.5" r="2" />
    <circle cx="6.5" cy="12" r="2" />
    <circle cx="12" cy="12" r="2" />
    <circle cx="17.5" cy="12" r="2" />
    <circle cx="6.5" cy="17.5" r="2" />
    <circle cx="12" cy="17.5" r="2" />
    <circle cx="17.5" cy="17.5" r="2" />
  </Svg>
)

export const IconSearch = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.8-3.8" />
  </Svg>
)

export const IconX = (p: IconProps) => (
  <Svg {...p}>
    <path d="M18 6 6 18M6 6l12 12" />
  </Svg>
)

export const IconArrowDown = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 4v16m0 0-5.5-5.5M12 20l5.5-5.5" />
  </Svg>
)

export const IconArrowUp = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 20V4m0 0-5.5 5.5M12 4l5.5 5.5" />
  </Svg>
)

export const IconSort = (p: IconProps) => (
  <Svg {...p}>
    <path d="m7 15 5 5 5-5M7 9l5-5 5 5" />
  </Svg>
)

export const IconArrowLeft = (p: IconProps) => (
  <Svg {...p}>
    <path d="M19 12H5m0 0 6-6m-6 6 6 6" />
  </Svg>
)

export const IconChevronRight = (p: IconProps) => (
  <Svg {...p}>
    <path d="m9 6 6 6-6 6" />
  </Svg>
)

export const IconChevronDown = (p: IconProps) => (
  <Svg {...p}>
    <path d="m6 9 6 6 6-6" />
  </Svg>
)

export const IconServer = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="3.5" width="18" height="7" rx="2" />
    <rect x="3" y="13.5" width="18" height="7" rx="2" />
    <path d="M7 7h.01M7 17h.01" />
  </Svg>
)

export const IconServerOff = (p: IconProps) => (
  <Svg {...p}>
    <path d="M7 3.5h12a2 2 0 0 1 2 2v3a2 2 0 0 1-1.2 1.84M3 6.5v2a2 2 0 0 0 2 2h5.5M3 15.5a2 2 0 0 1 2-2h8.5M21 18.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3M3 3l18 18" />
  </Svg>
)

export const IconActivity = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3 12h3.5l2.5-7 4 14 2.5-7H21" />
  </Svg>
)

export const IconGauge = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 14 15.5 9.5M4.5 18a9 9 0 1 1 15 0" />
    <circle cx="12" cy="14" r="1.5" />
  </Svg>
)

export const IconCpu = (p: IconProps) => (
  <Svg {...p}>
    <rect x="5" y="5" width="14" height="14" rx="2" />
    <rect x="9" y="9" width="6" height="6" rx="1" />
    <path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" />
  </Svg>
)

export const IconHardDrive = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.5 13h17M5.5 5h13l2 8v5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-5l2-8Z" />
    <path d="M7.5 16.5h.01M11 16.5h.01" />
  </Svg>
)

export const IconWallet = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="5" width="18" height="14" rx="2.5" />
    <path d="M16 12h5M3 9.5h18" />
  </Svg>
)

export const IconThermometer = (p: IconProps) => (
  <Svg {...p}>
    <path d="M14 14.76V4.5a2 2 0 1 0-4 0v10.26a4 4 0 1 0 4 0Z" />
  </Svg>
)

export const IconLock = (p: IconProps) => (
  <Svg {...p}>
    <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
    <path d="M8 10.5V7a4 4 0 0 1 8 0v3.5" />
  </Svg>
)

export const IconMegaphone = (p: IconProps) => (
  <Svg {...p}>
    <path d="m3 11 15-5v12L3 13v-2Zm4.5 2.5L9 19" />
  </Svg>
)

export const IconSettings = (p: IconProps) => (
  <Svg {...p}>
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z" />
  </Svg>
)

export const IconRefresh = (p: IconProps) => (
  <Svg {...p}>
    <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8.5M21 3.5v5h-5" />
  </Svg>
)

export const IconGlobe = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M3.6 9h16.8M3.6 15h16.8M12 3a14.5 14.5 0 0 0 0 18M12 3a14.5 14.5 0 0 1 0 18" />
  </Svg>
)

export const IconShare = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <path d="M7.5 9.5h5M7.5 14h3.5M15.5 14.5l2-2-2-2" />
  </Svg>
)

export const IconCopy = (p: IconProps) => (
  <Svg {...p}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </Svg>
)

export const IconCheck = (p: IconProps) => (
  <Svg {...p}>
    <path d="m5 12.5 4.5 4.5L19 7.5" />
  </Svg>
)

export const IconDownload = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3v12m0 0-4.5-4.5M12 15l4.5-4.5M4 19.5h16" />
  </Svg>
)

export const IconContainer = (p: IconProps) => (
  <Svg {...p}>
    <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
    <path d="m3.3 7 8.7 5 8.7-5M12 22V12" />
  </Svg>
)

export const IconGpu = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="6" width="19" height="11" rx="2" />
    <circle cx="8.5" cy="11.5" r="2.5" />
    <circle cx="15.5" cy="11.5" r="2.5" />
    <path d="M6 17v2.5M10 17v2.5M18 6V3.5" />
  </Svg>
)

export const IconRoute = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="6" cy="18" r="2.5" />
    <circle cx="18" cy="6" r="2.5" />
    <path d="M8.5 18h4a3.5 3.5 0 0 0 0-7h-1a3.5 3.5 0 0 1 0-7h4" />
  </Svg>
)

export const IconSparkles = (p: IconProps) => (
  <Svg {...p}>
    <path d="m12 3 1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3Z" />
    <path d="m18.5 15 1 2.2 2.2 1-2.2 1-1 2.2-1-2.2-2.2-1 2.2-1 1-2.2Z" />
  </Svg>
)

export const IconShield = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 2.5 4.5 5.8v5.5c0 5 3.2 8.7 7.5 10.2 4.3-1.5 7.5-5.2 7.5-10.2V5.8L12 2.5Z" />
    <path d="m9 12 2.2 2.2L15.5 10" />
  </Svg>
)

export const IconRss = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 11a9 9 0 0 1 9 9" />
    <path d="M4 4a16 16 0 0 1 16 16" />
    <circle cx="5.5" cy="18.5" r="1.5" fill="currentColor" />
  </Svg>
)

export const IconBell = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
  </Svg>
)

export const IconAlert = (p: IconProps) => (
  <Svg {...p}>
    <path d="M10.3 3.9 2.6 17.2A2 2 0 0 0 4.3 20h15.4a2 2 0 0 0 1.7-2.8L13.7 3.9a2 2 0 0 0-3.4 0Z" />
    <path d="M12 9v4M12 16.5h.01" />
  </Svg>
)

type DistroDef = { key: string; hex: string; path: string }

/** Hand-tuned crisp vector brand marks for common VPS operating systems (< 2.2 KB total). */
const DISTROS: DistroDef[] = [
  {
    key: "debian",
    hex: "D70A53",
    path: "M12 2a10 10 0 1 0 7.1 17.1 1 1 0 0 0-1.4-1.4A8 8 0 1 1 18 8.5c-.6-2.4-3-4-5.6-3.7-2.8.3-4.9 2.8-4.6 5.6.2 2.2 2.1 3.9 4.3 3.7 1.7-.2 3-1.6 2.8-3.3-.1-1.2-1.2-2.1-2.4-2-.9.1-1.5.9-1.4 1.8a.9.9 0 0 0 1.8-.2c0-.1.1-.1.1-.1.3 0 .6.2.6.5.1.7-.4 1.4-1.1 1.5-1.2.1-2.3-.8-2.4-2-.2-1.8 1.1-3.4 2.9-3.6 1.8-.2 3.4 1 3.8 2.7.5 2-.8 4.2-2.9 4.5a1 1 0 1 0 .3 2c3.2-.5 5.3-3.7 4.5-6.9A10 10 0 0 0 12 2Z",
  },
  {
    key: "raspbian",
    hex: "C51A4A",
    path: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 4.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Zm-4 5.5a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 0 1 0-4.4Zm8 0a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 0 1 0-4.4Zm-4 4a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 0 1 0-4.4Z",
  },
  {
    key: "ubuntu",
    hex: "E95420",
    path: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm4.5 4.2a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4ZM12 7.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Zm-6.8 2.8a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4Zm11.3 4.1a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4Z",
  },
  {
    key: "alpine",
    hex: "0D597F",
    path: "M12 3 2 18.5h5.2l4.8-7.4 2.3 3.5-1.6 2.5h4.1L14.3 13l1.7-2.6L20.8 18.5H22L12 3Z",
  },
  {
    key: "arch",
    hex: "1793D1",
    path: "M12 2c-.9 2.2-1.4 3.6-2.5 5.8.6.7 1.4 1.5 2.6 2.3-1.3-.5-2.2-1.1-2.9-1.7C7.8 11.3 5.6 15.6 2 22c3.1-1.8 5.5-2.9 7.8-3.3-.1-.5-.2-1.1-.2-1.7.1-1.6 1.1-2.9 2.4-2.8 1.3.1 2.2 1.5 2.1 3.1 0 .5-.1 1-.2 1.4 2.3.4 4.7 1.5 7.8 3.3-1.6-3-3-5.6-4.4-8.1-.7-.6-1.5-1.3-3-2.1 1.1.3 1.9.7 2.5 1.1C15.1 9.6 13.9 7.1 12 2Z",
  },
  {
    key: "centos",
    hex: "932279",
    path: "M12 2 8.5 5.5H5.5v3L2 12l3.5 3.5v3h3L12 22l3.5-3.5h3v-3L22 12l-3.5-3.5v-3h-3L12 2Zm0 4.5 2.2 2.2h3.1v3.1L19.5 14l-2.2 2.2v3.1h-3.1L12 21.5l-2.2-2.2H6.7v-3.1L4.5 14l2.2-2.2V8.7h3.1L12 6.5Z",
  },
  {
    key: "rocky",
    hex: "10B981",
    path: "M12 2a10 10 0 0 0-8.8 14.7L10.8 9l3.6 3.6-5.7 5.7A10 10 0 1 0 12 2Z",
  },
  {
    key: "alma",
    hex: "2684FF",
    path: "M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm0 4a6 6 0 1 1-6 6 6 6 0 0 1 6-6Zm0 2.5a3.5 3.5 0 1 0 3.5 3.5A3.5 3.5 0 0 0 12 8.5Z",
  },
  {
    key: "red hat",
    hex: "EE0000",
    path: "M12.5 5c-2.6 0-4.4 1.3-5.1 3.7L6.6 11c-2.3.5-3.6 1.6-3.6 3.1 0 2.6 3.9 4.9 9.5 4.9 5.3 0 8.5-1.9 8.5-4.3 0-1.3-.9-2.3-2.7-3l-.8-2.8C16.8 6.4 15 5 12.5 5Z",
  },
  {
    key: "fedora",
    hex: "51A2DA",
    path: "M12 2a10 10 0 0 0-10 10v6a4 4 0 0 0 4 4h6a10 10 0 0 0 0-20Zm2.5 5.5a3 3 0 0 1 3 3v.5h-2v-.5a1 1 0 0 0-2 0v2h2.5v2H13.5v3a3 3 0 0 1-6 0v-.5h2v.5a1 1 0 0 0 2 0v-3H9v-2h2.5v-2a3 3 0 0 1 3-3Z",
  },
  {
    key: "suse",
    hex: "73BA25",
    path: "M12 4a8 8 0 1 0 7.4 11H15a4 4 0 1 1-3-6.6c1.5 0 2.8.8 3.5 2h4.2A8 8 0 0 0 12 4Zm1.5 4.5a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4Z",
  },
  {
    key: "windows",
    hex: "0078D4",
    path: "M3 5.5 10.5 4.4v7H3v-5.9Zm8.5-1.2L21 3v8.4h-9.5v-7.1ZM3 12.6h7.5v7L3 18.5v-5.9Zm8.5 0H21V21l-9.5-1.3v-7.1Z",
  },
  {
    key: "freebsd",
    hex: "AB2B28",
    path: "M5.2 4.2c-1.5.8-.5 3.6.7 5A9 9 0 1 0 18 7.1c1.3-1.4 2.2-4.1.7-4.9-1.3-.7-3.6.5-5 1.8a9.2 9.2 0 0 0-3.4 0c-1.4-1.3-3.7-2.5-5.1-1.8Z",
  },
  {
    key: "darwin",
    hex: "8E8E93",
    path: "M16.4 12.6c0-2.1 1.7-3.1 1.8-3.2-1-1.4-2.5-1.6-3-1.7-1.3-.1-2.5.8-3.1.8-.7 0-1.7-.8-2.8-.7-1.4 0-2.7.8-3.4 2.1-1.5 2.5-.4 6.2 1 8.3.7 1 1.5 2.1 2.6 2.1 1 0 1.4-.7 2.7-.7 1.2 0 1.6.7 2.7.7 1.1 0 1.8-1 2.5-2 .8-1.1 1.1-2.2 1.1-2.3-.1 0-2.1-.8-2.1-3.4ZM14.3 6.5c.6-.7 1-1.7.9-2.7-.9 0-1.9.6-2.5 1.3-.5.6-1 1.6-.9 2.6 1 .1 1.9-.5 2.5-1.2Z",
  },
]

const LINUX_FALLBACK: DistroDef = {
  key: "linux",
  hex: "64748B",
  path: "M12 2c-2.5 0-4.2 2-4.2 4.8 0 1.3.3 2.4.7 3.2C6.8 11.5 5.5 13.7 5.5 16c0 2.8 2 5 4.8 5h3.4c2.8 0 4.8-2.2 4.8-5 0-2.3-1.3-4.5-3-6 .4-.8.7-1.9.7-3.2C16.2 4 14.5 2 12 2Zm-1.5 4.2a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm3 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2ZM12 9.2l1.8 1.2L12 11.6l-1.8-1.2L12 9.2Z",
}

export function OsIcon({ os, className }: { os: string; className?: string }) {
  if (!os) return null
  const lower = os.toLowerCase()
  const icon = DISTROS.find((d) => lower.includes(d.key)) ?? LINUX_FALLBACK
  return (
    <svg
      viewBox="0 0 24 24"
      role="img"
      aria-label={osName(os)}
      style={{ "--os-brand": `#${icon.hex}` } as CSSProperties}
      className={cn(
        "size-3.5 shrink-0 fill-(--os-brand) dark:fill-[color-mix(in_oklab,var(--os-brand)_68%,white)]",
        className,
      )}
    >
      <title>{osName(os)}</title>
      <path d={icon.path} />
    </svg>
  )
}
