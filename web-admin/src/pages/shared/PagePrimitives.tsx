import type { FormEvent, ReactNode } from "react"
import { Copy } from "lucide-react"

import { Command, copy, Segments } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { CommandPlatform } from "@/lib/commands"

export type StatusTone = "ok" | "warn" | "err" | "info" | "cyan" | "violet" | "muted"

const TONE_STYLES: Record<StatusTone, string> = {
  ok: "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  warn: "border-near/40 bg-near/10 text-near",
  err: "border-over/40 bg-over/10 text-over",
  info: "border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  cyan: "border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
  violet: "border-violet-500/35 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  muted: "border-border text-muted-foreground",
}

export function StatusTag({
  tone,
  children,
  title,
  className = "",
}: {
  tone: StatusTone
  children: ReactNode
  title?: string
  className?: string
}) {
  return (
    <Badge variant="outline" title={title} className={`font-normal ${TONE_STYLES[tone]} ${className}`}>
      {children}
    </Badge>
  )
}

export function SectionHeader({
  icon,
  title,
  badge,
  description,
  action,
}: {
  icon?: ReactNode
  title: ReactNode
  badge?: ReactNode
  description?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          {icon}
          <h3 className="text-sm font-medium">{title}</h3>
          {badge}
        </div>
        {description && <div className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</div>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  )
}

export function EmptyBox({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div className={`rounded-xl border border-dashed py-6 text-center text-xs text-muted-foreground ${className}`}>
      {children}
    </div>
  )
}

export function CopyInline({ value, done }: { value: string; done?: string }) {
  return (
    <>
      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground wrap-anywhere">{value}</code>
      <button
        type="button"
        onClick={() => copy(value, done)}
        className="inline-flex items-center gap-0.5 text-foreground hover:underline"
      >
        <Copy className="size-3" /> 复制
      </button>
    </>
  )
}

export function FormModal({
  title,
  description,
  submitLabel,
  saving = false,
  maxWidth = "sm:max-w-lg",
  scrollable = false,
  onClose,
  onSubmit,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  submitLabel: string
  saving?: boolean
  maxWidth?: string
  scrollable?: boolean
  onClose: () => void
  onSubmit: (e: FormEvent) => void
  children: ReactNode
}) {
  const scrollCls = scrollable ? "max-h-[calc(100dvh-2rem)] overflow-y-auto" : ""
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className={`${scrollCls} ${maxWidth}`}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <form noValidate onSubmit={onSubmit} className="space-y-4">
          {children}
          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "保存中…" : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function CommandPanel({
  title,
  platform,
  onPlatformChange,
  platformLabel = "目标平台",
  platformOptions,
  hint,
  command,
  placeholder,
  commandClass = "",
  actions,
}: {
  title?: ReactNode
  platform: CommandPlatform
  onPlatformChange: (next: CommandPlatform) => void
  platformLabel?: string
  platformOptions: { key: CommandPlatform; label: string }[]
  hint?: ReactNode
  command: string
  placeholder?: string
  commandClass?: string
  actions?: ReactNode
}) {
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {title ? <h3 className="text-sm font-medium">{title}</h3> : hint && <p className="text-xs leading-relaxed text-muted-foreground">{hint}</p>}
        <Segments label={platformLabel} options={platformOptions} value={platform} onPick={onPlatformChange} />
      </div>
      {title && hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      <Command className={`${commandClass} ${command ? "" : "text-muted-foreground"}`}>
        {command || placeholder}
      </Command>
      {actions}
    </div>
  )
}

export function PillButton({
  active,
  disabled,
  title,
  rounded = "md",
  onClick,
  children,
}: {
  active?: boolean
  disabled?: boolean
  title?: string
  rounded?: "md" | "full"
  onClick: () => void
  children: ReactNode
}) {
  const shape = rounded === "full" ? "rounded-full px-2.5 py-1 text-xs" : "rounded-md px-2 py-1 text-[11px]"
  const state = active
    ? rounded === "full"
      ? "border-primary bg-primary font-medium text-primary-foreground"
      : "border-primary bg-primary/10 font-medium text-primary"
    : "border-border bg-muted/35 text-muted-foreground hover:bg-muted hover:text-foreground"
  return (
    <button
      type="button"
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={`border transition-colors disabled:pointer-events-none disabled:opacity-50 ${shape} ${state}`}
    >
      {children}
    </button>
  )
}

export function downloadBlobFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime })
  const href = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = href
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(href), 1000)
}

export function formatTs(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleString("zh-CN")
}

export function splitCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
}
