import { type FormEvent, useRef, useState } from "react"
import { Download, Upload } from "lucide-react"
import { toast } from "sonner"

import { Field, OptionRow, TEXT_BOX } from "@/components/common"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import {
  api,
  buildSanitizedThemePreset,
  type ConfigField,
  configForm,
  configOverrides,
  configSections,
  configValues,
  fits,
  parseThemePresetImport,
} from "@/lib/api"
import { downloadBlobFile } from "@/pages/shared/PagePrimitives"

export type ThemeItem = {
  name: string
  short: string
  description: string
  version: string
  author: string
  url: string
  selected: boolean
  builtin: boolean
  config?: unknown
  preview: boolean
}

type PaletteSpec = { id: string; name: string; colors: readonly [string, string, string] }
type PaletteRow = readonly [id: string, name: string, c1: string, c2: string, c3: string]

const RAW_PALETTES: Record<string, readonly PaletteRow[]> = {
  bento: [
    ["p1", "极光靛蓝", "#f4f6fb", "#3b82f6", "#10b981"],
    ["p2", "奶油暖纸", "#f7f3eb", "#d97745", "#5a8f69"],
    ["p3", "翡翠森屿", "#eff7f3", "#059669", "#14b8a6"],
    ["p4", "曜石黑金", "#0d0d10", "#d4af37", "#f5d77f"],
    ["p5", "樱花绯红", "#fdf2f5", "#e11d48", "#fb7185"],
    ["p6", "暮光紫罗兰", "#f5f3ff", "#7c3aed", "#a78bfa"],
  ],
  nezha: [
    ["p1", "经典海蓝", "#f0f5fc", "#2563eb", "#38bdf8"],
    ["p2", "深海青碧", "#eef8f9", "#0891b2", "#2dd4bf"],
    ["p3", "丹霞琥珀", "#fdf6ee", "#d97706", "#f59e0b"],
    ["p4", "极夜石墨", "#14161a", "#64748b", "#94a3b8"],
    ["p5", "翠竹清风", "#f0f8f2", "#16a34a", "#4ade80"],
    ["p6", "玫瑰陶红", "#fcf2f3", "#be123c", "#f43f5e"],
  ],
  komari: [
    ["p1", "灵动天青", "#f0f9ff", "#0284c7", "#38bdf8"],
    ["p2", "薰衣草雾", "#f6f3ff", "#8b5cf6", "#c084fc"],
    ["p3", "蜜桃珊瑚", "#fff4f0", "#f97316", "#fb7185"],
    ["p4", "薄荷苏打", "#ecfdf5", "#10b981", "#34d399"],
    ["p5", "星夜靛紫", "#111322", "#6366f1", "#a855f7"],
    ["p6", "鎏金黑曜", "#12100e", "#eab308", "#f59e0b"],
  ],
  terminal: [
    ["p1", "矩阵磷绿", "#0d1512", "#22c55e", "#4ade80"],
    ["p2", "琥珀示波", "#14110b", "#f59e0b", "#fbbf24"],
    ["p3", "赛博霓虹青", "#0b1120", "#06b6d4", "#22d3ee"],
    ["p4", "告警赤红", "#170d0e", "#ef4444", "#fb7185"],
    ["p5", "冰川冷白", "#f1f5f9", "#0f172a", "#3b82f6"],
    ["p6", "德古拉紫", "#15121f", "#a855f7", "#f472b6"],
  ],
  glass: [
    ["p1", "琉璃极光", "#eef2ff", "#8b5cf6", "#06b6d4"],
    ["p2", "冰川晴空", "#ecfeff", "#0ea5e9", "#60a5fa"],
    ["p3", "晚霞珊瑚", "#fff1f2", "#f43f5e", "#fb923c"],
    ["p4", "幻彩紫晶", "#faf5ff", "#a855f7", "#ec4899"],
    ["p5", "碧海晴波", "#f0fdfa", "#14b8a6", "#38bdf8"],
    ["p6", "暗夜水银", "#101318", "#94a3b8", "#e2e8f0"],
  ],
  editorial: [
    ["p1", "纯粹黑白", "#fafafa", "#171717", "#525252"],
    ["p2", "瑞士国际红", "#faf9f7", "#dc2626", "#171717"],
    ["p3", "克莱因蓝", "#f7f9fc", "#1d4ed8", "#3b82f6"],
    ["p4", "橄榄纪事", "#f8f9f5", "#4d7c0f", "#65a30d"],
    ["p5", "焦糖复古", "#faf6f0", "#b45309", "#d97706"],
    ["p6", "午夜青灰", "#f4f6f8", "#334155", "#0284c7"],
  ],
}

const REQUIRED_TEXT_KEYS = new Set(["probe_placeholder_title", "probe_placeholder_label"])

function buildPaletteMap(layout: string): Map<string, PaletteSpec> {
  const rows = RAW_PALETTES[layout] ?? RAW_PALETTES.bento
  return new Map(rows.map(([id, name, c1, c2, c3]) => [id, { id, name, colors: [c1, c2, c3] }]))
}

function fillNonEmptyDefaults(fields: ConfigField[], source: Record<string, unknown>): Record<string, unknown> {
  const out = { ...source }
  for (const field of fields) {
    if (REQUIRED_TEXT_KEYS.has(field.key) && typeof out[field.key] === "string" && !(out[field.key] as string).trim()) {
      out[field.key] = field.default
    }
  }
  return out
}

function PaletteSwatch({ spec }: { spec: PaletteSpec }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span className="inline-flex shrink-0 items-center gap-0.5" aria-hidden="true">
        {spec.colors.map((hex, i) => (
          <span
            key={i}
            className="size-2.5 rounded-full border border-black/15 dark:border-white/20"
            style={{ backgroundColor: hex }}
          />
        ))}
      </span>
      <span>{`${spec.id} · ${spec.name}`}</span>
    </span>
  )
}

export function ThemeSettingsDialog({
  theme,
  saved,
  onClose,
}: {
  theme: ThemeItem
  saved: Record<string, unknown>
  onClose: () => void
}) {
  const entries = configForm(theme.config)
  const fields = entries.filter((item): item is ConfigField => item.type !== "title")
  const sections = configSections(entries)
  const wide = fields.length > 6
  const tabbed = wide && sections.length > 1

  const [sectionIdx, setSectionIdx] = useState(0)
  const [draft, setDraft] = useState(() => fillNonEmptyDefaults(fields, configValues(fields, saved)))
  const [baseline, setBaseline] = useState(saved)
  const [saving, setSaving] = useState(false)
  const importRef = useRef<HTMLInputElement>(null)

  const patchField = (key: string, val: unknown) => setDraft((prev) => ({ ...prev, [key]: val }))
  const fieldLabel = (f: ConfigField) => f.label || f.key
  const coerceVal = (f: ConfigField) =>
    f.type !== "number" ? draft[f.key] : draft[f.key] === "" ? NaN : Number(draft[f.key])
  const isDirty = (f: ConfigField) => coerceVal(f) !== f.default

  const hasLayout = fields.some((f) => f.key === "layout")
  const hasSkin = fields.some((f) => f.key === "skin")
  const layoutKey = typeof draft.layout === "string" && draft.layout in RAW_PALETTES ? draft.layout : "bento"
  const palettes = theme.short === "default" ? buildPaletteMap(layoutKey) : null

  function handleExport() {
    const preset = buildSanitizedThemePreset(theme.short, fields, draft)
    downloadBlobFile(`rustprobe-theme-${theme.short}.json`, JSON.stringify(preset, null, 2), "application/json;charset=utf-8")
    toast.success("已导出脱敏主题外观 JSON（不含任何密钥）")
  }

  function handleImport(file: File) {
    if (file.size > 64 * 1024) {
      toast.error("配置文件体积超过 64 KiB 上限")
      return
    }
    file
      .text()
      .then((raw) => {
        const parsed = parseThemePresetImport(raw, fields, draft)
        if (!parsed.ok) {
          toast.error(parsed.error)
          return
        }
        setDraft(fillNonEmptyDefaults(fields, parsed.values))
        if (parsed.fullReset) setBaseline({})
        const ignored = parsed.ignoredKeys.length > 0 ? `（已自动忽略 ${parsed.ignoredKeys.length} 个未声明字段）` : ""
        toast.success(`已载入 ${parsed.appliedCount} 项外观配置${ignored}，点击「保存」生效`)
      })
      .catch(() => toast.error("读取配置文件失败"))
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault()
    const bad = fields.find((f) => f.type === "number" && !fits(f, coerceVal(f)))
    if (bad) {
      const targetTab = sections.findIndex((sec) => sec.fields.includes(bad))
      setSectionIdx(Math.max(0, targetTab))
      const bounds =
        bad.min !== undefined && bad.max !== undefined
          ? `${bad.min}–${bad.max} 之间的`
          : bad.min !== undefined
            ? `不小于 ${bad.min} 的`
            : bad.max !== undefined
              ? `不大于 ${bad.max} 的`
              : ""
      toast.error(`「${fieldLabel(bad)}」要填${bounds}数字`)
      return
    }

    setSaving(true)
    try {
      const cleaned = Object.fromEntries(
        fields.map((f) => {
          const val = coerceVal(f)
          if (REQUIRED_TEXT_KEYS.has(f.key) && typeof val === "string") {
            const trimmed = val.trim()
            return [f.key, trimmed === "" ? f.default : trimmed]
          }
          return [f.key, val]
        }),
      )
      const diff = configOverrides(fields, baseline, cleaned)
      if (hasLayout && !hasSkin) delete diff.skin
      await api(`/themes/${theme.short}/config`, { method: "PUT", body: JSON.stringify(diff) })
      toast.success("主题设置已保存，公开页刷新后生效")
      onClose()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  function renderField(field: ConfigField) {
    if (field.type === "boolean") {
      return (
        <OptionRow key={field.key} title={fieldLabel(field)} hint={field.help} toggle>
          <Switch checked={Boolean(draft[field.key])} onCheckedChange={(checked) => patchField(field.key, checked)} />
        </OptionRow>
      )
    }

    const paletteLookup = field.key === "palette" ? palettes : null
    const pickedPalette = paletteLookup?.get(String(draft[field.key]))

    let control: React.ReactNode
    if (field.type === "text") {
      const isCss = field.key === "custom_css"
      control = (
        <textarea
          rows={isCss ? 8 : 4}
          spellCheck={isCss ? false : undefined}
          className={`${TEXT_BOX} ${isCss ? "font-mono text-xs" : "text-sm"}`}
          placeholder={isCss ? "/* 例如：自定义卡片圆角或字体\n.surface { border-radius: 14px; } */" : undefined}
          value={String(draft[field.key] ?? "")}
          onChange={(e) => patchField(field.key, e.target.value)}
        />
      )
    } else if (field.type === "select") {
      control = (
        <Select value={String(draft[field.key] ?? "")} onValueChange={(v) => patchField(field.key, v)}>
          <SelectTrigger className="w-full">
            {pickedPalette ? (
              <SelectValue>
                <PaletteSwatch spec={pickedPalette} />
              </SelectValue>
            ) : (
              <SelectValue />
            )}
          </SelectTrigger>
          <SelectContent position="popper">
            {(field.options ?? []).map((opt) => {
              const sw = paletteLookup?.get(opt.value)
              return (
                <SelectItem key={opt.value} value={opt.value}>
                  {sw ? <PaletteSwatch spec={sw} /> : opt.label || opt.value}
                </SelectItem>
              )
            })}
          </SelectContent>
        </Select>
      )
    } else if (field.type === "number") {
      control = (
        <Input
          type="number"
          required
          step={typeof field.step === "number" && field.step > 0 ? field.step : "any"}
          min={field.min}
          max={field.max}
          value={String(draft[field.key] ?? "")}
          onChange={(e) => patchField(field.key, e.target.value)}
        />
      )
    } else {
      control = (
        <Input
          spellCheck={field.key === "wallpaper_url" ? false : undefined}
          value={String(draft[field.key] ?? "")}
          onChange={(e) => patchField(field.key, e.target.value)}
        />
      )
    }

    return (
      <Field
        key={field.key}
        label={fieldLabel(field)}
        hint={field.help}
        className={wide && field.type === "text" ? "sm:col-span-2" : ""}
      >
        {control}
      </Field>
    )
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => e.preventDefault()}
        className={wide ? "flex h-[min(46rem,calc(100dvh-2rem))] flex-col overflow-hidden sm:max-w-4xl" : "sm:max-w-lg"}
      >
        <DialogHeader>
          <DialogTitle>{theme.name} 设置</DialogTitle>
        </DialogHeader>
        <form className="flex min-h-0 flex-1 flex-col gap-4" onSubmit={handleSave}>
          <div className="flex min-h-0 flex-1 flex-col gap-4 sm:flex-row">
            {tabbed && (
              <nav className="-mx-1 flex shrink-0 gap-1 overflow-x-auto px-1 pb-1 sm:mx-0 sm:w-48 sm:flex-col sm:overflow-y-auto sm:px-0">
                {sections.map((sec, idx) => (
                  <button
                    key={idx}
                    type="button"
                    aria-current={idx === sectionIdx}
                    onClick={() => setSectionIdx(idx)}
                    className={`flex shrink-0 items-center gap-2 rounded-md px-3 py-1.5 text-left text-sm transition-colors ${
                      idx === sectionIdx
                        ? "bg-muted font-medium"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    }`}
                  >
                    <span className="whitespace-nowrap sm:whitespace-normal">{sec.label}</span>
                    {sec.fields.some(isDirty) && (
                      <span className="ml-auto size-1.5 shrink-0 rounded-full bg-primary" title="有改动" />
                    )}
                  </button>
                ))}
              </nav>
            )}
            <div className={`min-h-0 flex-1 ${wide ? "overflow-y-auto pr-1 [scrollbar-gutter:stable]" : ""}`}>
              <div className={`grid items-start gap-4 ${wide ? "sm:grid-cols-2" : ""}`}>
                {tabbed
                  ? sections[sectionIdx].fields.map(renderField)
                  : entries.map((entry, idx) =>
                      entry.type === "title" ? (
                        <h3 key={`heading-${idx}`} className={`pt-2 text-sm font-semibold first:pt-0 ${wide ? "sm:col-span-2" : ""}`}>
                          {entry.label}
                        </h3>
                      ) : (
                        renderField(entry)
                      ),
                    )}
              </div>
            </div>
          </div>

          <DialogFooter className="flex-row flex-wrap items-center gap-1.5 border-t pt-4">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraft(Object.fromEntries(fields.map((f) => [f.key, f.default])))
                setBaseline({})
              }}
            >
              {tabbed ? "全部恢复默认" : "恢复默认"}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={handleExport} title="导出脱敏外观配置 JSON（不含密码/密钥）">
              <Download className="size-3.5" /> 导出 JSON
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mr-auto"
              onClick={() => importRef.current?.click()}
              title="导入主题外观 JSON 或 GitOps JSON"
            >
              <Upload className="size-3.5" /> 导入 JSON
            </Button>
            <input
              ref={importRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ""
                if (f) handleImport(f)
              }}
            />
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
