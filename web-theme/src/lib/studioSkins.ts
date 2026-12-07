export type StudioSkinId =
  | "s06"
  | "s43"
  | "s29"
  | "s52"
  | "s94"
  | "s97"
  | "s129"
  | "s159"
  | "s201"
  | "s256"

export type StudioArch =
  | "blade-wide"
  | "capsule-rings"
  | "capsule-bars"
  | "linear-cell"
  | "vision-glass"
  | "sonar-dual"
  | "noc-rail"
  | "terminal-hud"
  | "braun-dial"
  | "soft-arc"
  | "compact-4col"

export type StudioTelMode = "m1" | "m2" | "m4" | "m5" | "m7"
export type StudioGridMode = "grid-1" | "grid-2" | "grid-3" | "grid-4" | "grid-hairline"

export type StudioSkinDef = {
  id: StudioSkinId
  num: string
  name: string
  shortName: string
  group: string
  desc: string
  arch: StudioArch
  telMode: StudioTelMode
  gridMode: StudioGridMode
  dark: boolean
  sharp: boolean
  glass: boolean
  pillNav: boolean
  pageBg: string
  bgCss: string
  cardBg: string
  cardSolid: string
  subBg: string
  border: string
  rowBorder: string
  trackBg: string
  topHighlight: string | null
  fg: string
  muted: string
  accent: string
  barTopRgb: string
  barBotRgb: string
  glowRgb: string | null
  okHex: string
  okRgb: string
  offHex: string
  offRgb: string
  slaHex: string
  slaRgb: string
  swatch: [string, string, string]
}

export const STUDIO_SKINS: readonly StudioSkinDef[] = [
  {
    id: "s06",
    num: "#06",
    name: "#06 三列胶囊·冰川琉璃浅色（默认）",
    shortName: "冰川琉璃·浅色圆环",
    group: "三列胶囊",
    desc: "默认主皮肤 · 3列四圆环胶囊 · 经典浅色高定",
    arch: "capsule-rings",
    telMode: "m4",
    gridMode: "grid-3",
    dark: false,
    sharp: false,
    glass: false,
    pillNav: false,
    pageBg: "#f3f6fb",
    bgCss: "linear-gradient(180deg, #f3f6fb 0%, #eef2f8 100%)",
    cardBg: "#ffffff",
    cardSolid: "#ffffff",
    subBg: "#f6f8fc",
    border: "rgba(15,23,42,0.085)",
    rowBorder: "rgba(15,23,42,0.075)",
    trackBg: "#e2e8f0",
    topHighlight: null,
    fg: "#0f172a",
    muted: "#64748b",
    accent: "#0284c7",
    barTopRgb: "2,132,199",
    barBotRgb: "16,185,129",
    glowRgb: null,
    okHex: "#059669",
    okRgb: "16,185,129",
    offHex: "#e11d48",
    offRgb: "225,29,72",
    slaHex: "#10b981",
    slaRgb: "16,185,129",
    swatch: ["#f3f6fb", "#0284c7", "#10b981"],
  },
  {
    id: "s43",
    num: "#43",
    name: "#43 雾蓝微光·三列横条光刃",
    shortName: "雾蓝微光·横条光刃",
    group: "三列胶囊",
    desc: "3列浅色横条 · 三行全蓝细光刃",
    arch: "capsule-bars",
    telMode: "m2",
    gridMode: "grid-3",
    dark: false,
    sharp: false,
    glass: false,
    pillNav: false,
    pageBg: "#eef4fb",
    bgCss: "#eef4fb",
    cardBg: "#ffffff",
    cardSolid: "#ffffff",
    subBg: "#f1f6fd",
    border: "rgba(37,99,235,0.13)",
    rowBorder: "rgba(37,99,235,0.09)",
    trackBg: "#dbeafe",
    topHighlight: null,
    fg: "#0f172a",
    muted: "#64748b",
    accent: "#2563eb",
    barTopRgb: "37,99,235",
    barBotRgb: "96,165,250",
    glowRgb: null,
    okHex: "#059669",
    okRgb: "16,185,129",
    offHex: "#e11d48",
    offRgb: "225,29,72",
    slaHex: "#2563eb",
    slaRgb: "37,99,235",
    swatch: ["#eef4fb", "#2563eb", "#60a5fa"],
  },
  {
    id: "s29",
    num: "#29",
    name: "#29 绝对纯黑·激光白刃双列",
    shortName: "绝对纯黑·激光白刃",
    group: "光刃黑曜",
    desc: "2列宽幅纯黑 · 激光白锐针 + 硬格",
    arch: "blade-wide",
    telMode: "m7",
    gridMode: "grid-2",
    dark: true,
    sharp: true,
    glass: false,
    pillNav: false,
    pageBg: "#000000",
    bgCss: "#000000",
    cardBg: "#070707",
    cardSolid: "#0a0a0a",
    subBg: "rgba(255,255,255,0.04)",
    border: "#262626",
    rowBorder: "rgba(255,255,255,0.08)",
    trackBg: "rgba(255,255,255,0.10)",
    topHighlight: "#404040",
    fg: "#ffffff",
    muted: "#8a8a8a",
    accent: "#ffffff",
    barTopRgb: "255,255,255",
    barBotRgb: "115,115,115",
    glowRgb: "255,255,255",
    okHex: "#22c55e",
    okRgb: "34,197,94",
    offHex: "#ef4444",
    offRgb: "239,68,68",
    slaHex: "#ffffff",
    slaRgb: "255,255,255",
    swatch: ["#000000", "#ffffff", "#22c55e"],
  },
  {
    id: "s52",
    num: "#52",
    name: "#52 Linear 冰灰无缝·极细白刃",
    shortName: "Linear 冰灰白刃",
    group: "极简精密",
    desc: "无缝 1px 冰灰网格 · 极细白刃+胶囊+细刻",
    arch: "linear-cell",
    telMode: "m1",
    gridMode: "grid-hairline",
    dark: true,
    sharp: false,
    glass: false,
    pillNav: false,
    pageBg: "#0c0d11",
    bgCss: "#0c0d11",
    cardBg: "#101218",
    cardSolid: "#101218",
    subBg: "rgba(255,255,255,0.04)",
    border: "rgba(255,255,255,0.085)",
    rowBorder: "rgba(255,255,255,0.07)",
    trackBg: "rgba(255,255,255,0.09)",
    topHighlight: null,
    fg: "#f4f4f6",
    muted: "#858b9c",
    accent: "#e2e8f0",
    barTopRgb: "255,255,255",
    barBotRgb: "148,163,184",
    glowRgb: "255,255,255",
    okHex: "#34d399",
    okRgb: "52,211,153",
    offHex: "#fb7185",
    offRgb: "251,113,133",
    slaHex: "#34d399",
    slaRgb: "52,211,153",
    swatch: ["#101218", "#ffffff", "#34d399"],
  },
  {
    id: "s94",
    num: "#94",
    name: "#94 Matrix 纯白单色终端·极简黑客",
    shortName: "Matrix 纯白终端",
    group: "终端极客",
    desc: "纯黑单色极简黑客 · ASCII + 三行纯白刃",
    arch: "terminal-hud",
    telMode: "m2",
    gridMode: "grid-3",
    dark: true,
    sharp: true,
    glass: false,
    pillNav: false,
    pageBg: "#000000",
    bgCss: "#000000",
    cardBg: "#090909",
    cardSolid: "#090909",
    subBg: "rgba(255,255,255,0.05)",
    border: "#2b2b2b",
    rowBorder: "rgba(255,255,255,0.10)",
    trackBg: "rgba(255,255,255,0.10)",
    topHighlight: null,
    fg: "#ffffff",
    muted: "#9ca3af",
    accent: "#ffffff",
    barTopRgb: "255,255,255",
    barBotRgb: "115,115,115",
    glowRgb: "255,255,255",
    okHex: "#ffffff",
    okRgb: "255,255,255",
    offHex: "#a1a1aa",
    offRgb: "161,161,170",
    slaHex: "#ffffff",
    slaRgb: "255,255,255",
    swatch: ["#000000", "#ffffff", "#71717a"],
  },
  {
    id: "s97",
    num: "#97",
    name: "#97 Ghost Shell 暗银战术·双列终端",
    shortName: "Ghost Shell 战术双列",
    group: "终端极客",
    desc: "2列暗银战术双舱 · 纵向资源柱 + 激光银针",
    arch: "sonar-dual",
    telMode: "m7",
    gridMode: "grid-2",
    dark: true,
    sharp: true,
    glass: false,
    pillNav: false,
    pageBg: "#080a0d",
    bgCss: "#080a0d",
    cardBg: "#101319",
    cardSolid: "#101319",
    subBg: "rgba(148,163,184,0.065)",
    border: "rgba(148,163,184,0.22)",
    rowBorder: "rgba(148,163,184,0.12)",
    trackBg: "rgba(148,163,184,0.12)",
    topHighlight: null,
    fg: "#e2e8f0",
    muted: "#8b9bb0",
    accent: "#cbd5e1",
    barTopRgb: "241,245,249",
    barBotRgb: "100,116,139",
    glowRgb: "226,232,240",
    okHex: "#4ade80",
    okRgb: "74,222,128",
    offHex: "#f87171",
    offRgb: "248,113,113",
    slaHex: "#cbd5e1",
    slaRgb: "203,213,225",
    swatch: ["#080a0d", "#e2e8f0", "#64748b"],
  },
  {
    id: "s129",
    num: "#129",
    name: "#129 深炭铭牌·暖白光刃弧表",
    shortName: "深炭铭牌·暖白弧表",
    group: "工业精密",
    desc: "3列柔和暖炭 · 四联半弧精度表盘 + 暖白细刃",
    arch: "braun-dial",
    telMode: "m2",
    gridMode: "grid-3",
    dark: true,
    sharp: false,
    glass: false,
    pillNav: false,
    pageBg: "#121211",
    bgCss: "#121211",
    cardBg: "#1a1a18",
    cardSolid: "#1a1a18",
    subBg: "#232320",
    border: "rgba(250,245,235,0.10)",
    rowBorder: "rgba(250,245,235,0.075)",
    trackBg: "rgba(250,245,235,0.10)",
    topHighlight: null,
    fg: "#ede7dc",
    muted: "#969288",
    accent: "#dfd6c5",
    barTopRgb: "232,224,208",
    barBotRgb: "140,134,120",
    glowRgb: null,
    okHex: "#6ec48c",
    okRgb: "110,196,140",
    offHex: "#d97b7b",
    offRgb: "217,123,123",
    slaHex: "#cfc6b4",
    slaRgb: "207,198,180",
    swatch: ["#1a1a18", "#e8e0d0", "#6ec48c"],
  },
  {
    id: "s159",
    num: "#159",
    name: "#159 深石板灰·极简折线网格",
    shortName: "深石板灰·折线网格",
    group: "极简精密",
    desc: "无缝 1px 深石板灰网格 · 柔和银灰平滑折线",
    arch: "linear-cell",
    telMode: "m5",
    gridMode: "grid-hairline",
    dark: true,
    sharp: false,
    glass: false,
    pillNav: false,
    pageBg: "#0e1217",
    bgCss: "#0e1217",
    cardBg: "#131820",
    cardSolid: "#131820",
    subBg: "#1b222d",
    border: "rgba(203,213,225,0.10)",
    rowBorder: "rgba(203,213,225,0.075)",
    trackBg: "rgba(203,213,225,0.10)",
    topHighlight: null,
    fg: "#dbe3ee",
    muted: "#8494a8",
    accent: "#c4d0df",
    barTopRgb: "196,208,223",
    barBotRgb: "100,116,139",
    glowRgb: null,
    okHex: "#66c29b",
    okRgb: "102,194,155",
    offHex: "#d97b84",
    offRgb: "217,123,132",
    slaHex: "#c4d0df",
    slaRgb: "196,208,223",
    swatch: ["#131820", "#c4d0df", "#66c29b"],
  },
  {
    id: "s201",
    num: "#201",
    name: "#201 暖炭无框弧表·柔白曲线",
    shortName: "暖炭无框弧表·曲线",
    group: "护眼弧表",
    desc: "3列暖炭无框四弧表 · 柔和贝塞尔曲线监测",
    arch: "soft-arc",
    telMode: "m5",
    gridMode: "grid-3",
    dark: true,
    sharp: false,
    glass: false,
    pillNav: false,
    pageBg: "#1a1917",
    bgCss: "#1a1917",
    cardBg: "#22211e",
    cardSolid: "#22211e",
    subBg: "#2b2926",
    border: "rgba(235,228,215,0.10)",
    rowBorder: "rgba(235,228,215,0.075)",
    trackBg: "rgba(235,228,215,0.10)",
    topHighlight: null,
    fg: "#e6dfd2",
    muted: "#9a9387",
    accent: "#d6ccb8",
    barTopRgb: "214,204,184",
    barBotRgb: "148,142,130",
    glowRgb: null,
    okHex: "#7dbb92",
    okRgb: "125,187,146",
    offHex: "#d17e7e",
    offRgb: "209,126,126",
    slaHex: "#7dbb92",
    slaRgb: "125,187,146",
    swatch: ["#22211e", "#d6ccb8", "#7dbb92"],
  },
  {
    id: "s256",
    num: "#256",
    name: "#256 冰川浅色·4列一屏全览",
    shortName: "冰川浅色·4列全览",
    group: "一屏全览",
    desc: "4列高净度浅色微卡 · 12 节点一屏尽收眼底",
    arch: "compact-4col",
    telMode: "m5",
    gridMode: "grid-4",
    dark: false,
    sharp: false,
    glass: false,
    pillNav: false,
    pageBg: "#f2f5fa",
    bgCss: "linear-gradient(180deg, #f2f5fa 0%, #edf2f8 100%)",
    cardBg: "#ffffff",
    cardSolid: "#ffffff",
    subBg: "#f4f7fb",
    border: "rgba(15,23,42,0.08)",
    rowBorder: "rgba(15,23,42,0.07)",
    trackBg: "#e2e8f0",
    topHighlight: null,
    fg: "#0f172a",
    muted: "#64748b",
    accent: "#0284c7",
    barTopRgb: "2,132,199",
    barBotRgb: "56,189,248",
    glowRgb: null,
    okHex: "#059669",
    okRgb: "5,150,105",
    offHex: "#e11d48",
    offRgb: "225,29,72",
    slaHex: "#059669",
    slaRgb: "5,150,105",
    swatch: ["#f2f5fa", "#0284c7", "#059669"],
  },
] as const

export const STUDIO_SKIN_MAP: Record<StudioSkinId, StudioSkinDef> = Object.fromEntries(
  STUDIO_SKINS.map((s) => [s.id, s]),
) as Record<StudioSkinId, StudioSkinDef>

export const STUDIO_SKIN_IDS = new Set<string>(STUDIO_SKINS.map((s) => s.id))

export function isStudioSkin(id: string | undefined | null): id is StudioSkinId {
  return typeof id === "string" && STUDIO_SKIN_IDS.has(id)
}

export function getStudioSkin(id: string | undefined | null): StudioSkinDef | null {
  return isStudioSkin(id) ? STUDIO_SKIN_MAP[id] : null
}
