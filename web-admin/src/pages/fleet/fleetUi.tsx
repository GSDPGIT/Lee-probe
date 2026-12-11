import type { ReactNode } from "react"
import { Copy, Wrench } from "lucide-react"

import { Command, copy, Segments } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { CommandPlatform } from "@/lib/commands"

export type PillTone = "ok" | "warn" | "crit" | "info" | "neutral"

const PILL_CLASS: Record<PillTone, string> = {
  ok: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  warn: "border-near/40 bg-near/10 text-near",
  crit: "border-over/40 bg-over/10 text-over",
  info: "border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
  neutral: "border-border text-muted-foreground",
}

export const MUTE_WINDOWS: readonly { hours: number; label: string }[] = [
  { hours: 1, label: "维护 1 小时" },
  { hours: 4, label: "维护 4 小时" },
  { hours: 24, label: "维护 24 小时" },
  { hours: 0, label: "取消维护" },
]

export function levelTextClass(val: number, warn = 80, crit = 92, emphasize = false): string {
  const weight = emphasize ? " font-medium" : ""
  if (val >= crit) return `text-over${weight}`
  if (val >= warn) return `text-near${weight}`
  return ""
}

export function levelBarClass(val: number, warn = 80, crit = 92): string {
  if (val >= crit) return "bg-over"
  if (val >= warn) return "bg-near"
  return "bg-primary"
}

export function StatusPill({
  tone = "neutral",
  mono = false,
  className = "",
  title,
  children,
}: {
  tone?: PillTone
  mono?: boolean
  className?: string
  title?: string
  children: ReactNode
}) {
  return (
    <Badge
      variant="outline"
      title={title}
      className={`px-1.5 py-0 text-[10px] font-normal ${mono ? "font-mono" : ""} ${PILL_CLASS[tone]} ${className}`.trim()}
    >
      {children}
    </Badge>
  )
}

export function UsageBar({
  percent,
  warn = 80,
  crit = 92,
  barColor,
}: {
  percent: number
  warn?: number
  crit?: number
  barColor?: string
}) {
  const clamped = Math.max(0, Math.min(100, percent))
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-muted">
      <div
        className={`h-full rounded-full transition-all ${barColor ?? levelBarClass(clamped, warn, crit)}`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  )
}

export function SectionHeader({
  icon,
  title,
  right,
}: {
  icon?: ReactNode
  title: ReactNode
  right?: ReactNode
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {icon}
        {title}
      </h3>
      {right}
    </div>
  )
}

export function InfoCard({
  className = "",
  title,
  children,
}: {
  className?: string
  title?: string
  children: ReactNode
}) {
  return (
    <div title={title} className={`rounded-lg border bg-muted/20 p-3 text-xs ${className}`.trim()}>
      {children}
    </div>
  )
}

export function DialogFormShell({
  title,
  description,
  maxWidth = "sm:max-w-md",
  locked = false,
  noValidate = false,
  preventAutoFocus = false,
  onClose,
  onSubmit,
  submitLabel,
  submitDisabled = false,
  submitContent,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  maxWidth?: string
  locked?: boolean
  noValidate?: boolean
  preventAutoFocus?: boolean
  onClose: () => void
  onSubmit: (e: React.FormEvent) => void
  submitLabel?: string
  submitDisabled?: boolean
  submitContent?: ReactNode
  children: ReactNode
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && !locked && onClose()}>
      <DialogContent
        onOpenAutoFocus={preventAutoFocus ? (e) => e.preventDefault() : undefined}
        className={maxWidth}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription className="tnum leading-relaxed">{description}</DialogDescription>}
        </DialogHeader>
        <form noValidate={noValidate} className="space-y-4" onSubmit={onSubmit}>
          {children}
          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" disabled={locked} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={submitDisabled} className={submitContent ? "max-w-full gap-0" : undefined}>
              {submitContent ?? submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function MuteMenuPopover({
  open,
  onOpenChange,
  includeCancel = true,
  align = "end",
  side,
  widthClass = "w-36",
  onSelect,
  trigger,
}: {
  open: boolean
  onOpenChange: (next: boolean) => void
  includeCancel?: boolean
  align?: "start" | "center" | "end"
  side?: "top" | "bottom" | "left" | "right"
  widthClass?: string
  onSelect: (hours: number) => void
  trigger: ReactNode
}) {
  const choices = MUTE_WINDOWS.filter((w) => w.hours > 0 || includeCancel)
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align={align} side={side} className={`${widthClass} p-1`}>
        {choices.map((item) => (
          <button
            key={item.hours}
            type="button"
            onClick={() => {
              onOpenChange(false)
              onSelect(item.hours)
            }}
            className="flex w-full items-center rounded-sm px-2.5 py-1.5 text-left text-xs hover:bg-accent"
          >
            {item.label}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  )
}

export function RowMuteButton({
  muted,
  open,
  onOpenChange,
  onPick,
}: {
  muted: boolean
  open: boolean
  onOpenChange: (next: boolean) => void
  onPick: (hours: number) => void
}) {
  return (
    <MuteMenuPopover
      open={open}
      onOpenChange={onOpenChange}
      includeCancel={muted}
      onSelect={onPick}
      trigger={
        <Button
          variant="ghost"
          size="icon"
          title={muted ? "维护静默中（点击调整或取消）" : "设置计划维护静默窗口"}
          aria-label="设置计划维护静默窗口"
          className={muted ? "text-cyan-600 dark:text-cyan-400" : ""}
        >
          <Wrench />
        </Button>
      }
    />
  )
}

export function UninstallSnippet({
  heading,
  command,
  platform,
  onPlatformChange,
  showHint = false,
}: {
  heading: string
  command: string
  platform: CommandPlatform
  onPlatformChange: (next: CommandPlatform) => void
  showHint?: boolean
}) {
  if (!command) return null
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label className="text-sm font-medium">{heading}</Label>
        <div className="flex items-center gap-1.5">
          <Segments
            label="卸载平台"
            value={platform}
            onPick={onPlatformChange}
            options={[
              { key: "unix", label: "Linux/BSD" },
              { key: "windows", label: "Windows" },
            ]}
          />
          <Button variant="ghost" size="sm" onClick={() => copy(command)}>
            <Copy className="size-4" /> 复制
          </Button>
        </div>
      </div>
      <Command>{command}</Command>
      {showHint && (
        <p className="text-xs text-muted-foreground">
          {platform === "windows"
            ? "在管理员 PowerShell 执行，停止并移除 Windows 服务与二进制文件。"
            : "在这台机器上以 root 执行，停止 agent，删除二进制、env 文件和服务文件。"}
        </p>
      )}
    </div>
  )
}
