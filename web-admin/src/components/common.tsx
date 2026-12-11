import { useId, useState, type ReactNode } from "react"
import { ChevronRight, CircleQuestionMark } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

export const TEXT_BOX =
  "w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30"
export const TEXTAREA = `${TEXT_BOX} font-mono text-xs`

export function copy(text: string, done = "已复制") {
  if (navigator.clipboard) {
    navigator.clipboard.writeText(text).then(
      () => toast.success(done),
      () => toast.error("复制失败"),
    )
    return
  }
  const onCopy = (ev: ClipboardEvent) => {
    ev.clipboardData?.setData("text/plain", text)
    ev.preventDefault()
  }
  document.addEventListener("copy", onCopy)
  const ok = document.execCommand("copy")
  document.removeEventListener("copy", onCopy)
  return ok ? toast.success(done) : toast.error("复制失败")
}

export function Segments<K extends string>({
  label,
  options,
  value,
  onPick,
}: {
  label: string
  options: { key: K; label: ReactNode }[]
  value: K
  onPick: (key: K) => void
}) {
  return (
    <div role="group" aria-label={label} className="flex w-fit max-w-full flex-wrap gap-0.5 rounded-lg bg-muted p-0.5">
      {options.map((opt) => {
        const active = value === opt.key
        return (
          <button
            key={opt.key}
            type="button"
            aria-pressed={active}
            onClick={() => onPick(opt.key)}
            className={`rounded-md px-3 py-1 text-sm transition-colors ${
              active ? "bg-background font-medium shadow-sm" : "text-foreground/65 hover:text-foreground"
            }`}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

export function Command({ className = "", children }: { className?: string; children: ReactNode }) {
  return (
    <pre className={`overflow-auto whitespace-pre-wrap break-all rounded-lg border bg-muted/40 p-3 text-xs leading-relaxed select-all ${className}`}>
      {children}
    </pre>
  )
}

export function Help({ children, width = "max-w-64" }: { children: ReactNode; width?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label="说明"
          className="text-muted-foreground hover:text-foreground"
          onPointerDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.preventDefault()
            setOpen(true)
          }}
        >
          <CircleQuestionMark className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent collisionPadding={16} className={`${width} space-y-1 text-left text-wrap break-keep wrap-anywhere`}>
        {children}
      </TooltipContent>
    </Tooltip>
  )
}

export function Field({
  label,
  hint,
  help,
  helpWidth,
  action,
  className = "",
  children,
}: {
  label: string
  hint?: string
  help?: ReactNode
  helpWidth?: string
  action?: ReactNode
  className?: string
  children: ReactNode
}) {
  const heading = (
    <div className="flex items-center gap-1.5">
      <Label className="text-sm font-medium">{label}</Label>
      {help && <Help width={helpWidth}>{help}</Help>}
    </div>
  )
  return (
    <div className={`space-y-2 ${className}`}>
      {action ? (
        <div className="flex items-center justify-between">
          {heading}
          {action}
        </div>
      ) : (
        heading
      )}
      {children}
      {hint && <p className="text-xs leading-relaxed text-muted-foreground break-keep wrap-anywhere">{hint}</p>}
    </div>
  )
}

export function SwitchRow({
  label,
  hint,
  extra,
  help,
  helpWidth,
  checked,
  onChange,
}: {
  label: string
  hint?: string
  extra?: ReactNode
  help?: ReactNode
  helpWidth?: string
  checked: boolean
  onChange: (on: boolean) => void
}) {
  const labelId = useId()
  return (
    <div className="flex items-start gap-2">
      <Switch aria-labelledby={labelId} checked={checked} onCheckedChange={onChange} className="mt-0.5" />
      <div className="space-y-1">
        <div className="text-sm leading-snug text-balance">
          <span id={labelId}>{label}</span>
          {help && (
            <span className="ml-1.5 inline-flex align-middle">
              <Help width={helpWidth}>{help}</Help>
            </span>
          )}
        </div>
        {hint && <p className="text-xs leading-relaxed text-muted-foreground break-keep wrap-anywhere">{hint}</p>}
        {extra}
      </div>
    </div>
  )
}

export function OptionRow({
  title,
  hint,
  toggle = false,
  below,
  children,
}: {
  title: ReactNode
  hint?: ReactNode
  toggle?: boolean
  below?: ReactNode
  children: ReactNode
}) {
  const Tag = toggle ? "label" : "div"
  return (
    <div className="flex flex-col rounded-lg border bg-muted/30 text-sm">
      <Tag className={`flex flex-1 items-center justify-between gap-4 px-3 py-2.5 ${toggle ? "cursor-pointer" : ""}`}>
        <span>
          <span className="block font-medium">{title}</span>
          {hint && <span className="mt-0.5 block text-xs text-muted-foreground">{hint}</span>}
        </span>
        {children}
      </Tag>
      {below && <div className="border-t px-3 pt-3 pb-3.5">{below}</div>}
    </div>
  )
}

export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  busy = false,
  locked = false,
  onClose,
  onConfirm,
  children,
}: {
  title: string
  description: string
  confirmLabel: string
  busy?: boolean
  locked?: boolean
  onClose: () => void
  onConfirm: () => void
  children?: ReactNode
}) {
  return (
    <Dialog open onOpenChange={(isOpen) => !isOpen && !locked && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="leading-relaxed">{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter className="border-t pt-4">
          <Button variant="ghost" onClick={onClose} disabled={locked}>
            取消
          </Button>
          <Button variant="destructive" onClick={onConfirm} disabled={busy}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function AdvancedFold({
  title,
  summary,
  badge,
  defaultOpen = false,
  variant = "card",
  onOpen,
  className = "",
  children,
}: {
  title: ReactNode
  summary?: ReactNode
  badge?: ReactNode
  defaultOpen?: boolean
  variant?: "card" | "inline"
  onOpen?: () => void
  className?: string
  children: ReactNode
}) {
  const body = (
    <details
      open={defaultOpen}
      onToggle={(ev) => (ev.currentTarget as HTMLDetailsElement).open && onOpen?.()}
      className="group"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-md select-none outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium">
            <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90" />
            <span className="truncate">{title}</span>
          </div>
          {summary && <p className="mt-1 pl-6 text-xs leading-relaxed text-muted-foreground">{summary}</p>}
        </div>
        {badge && <div className="shrink-0">{badge}</div>}
      </summary>
      <div className="mt-4 space-y-4 border-t pt-4">{children}</div>
    </details>
  )
  return variant === "inline" ? (
    <div className={`rounded-xl border bg-muted/25 px-4 py-3 ${className}`}>{body}</div>
  ) : (
    <Card className={`p-5 ${className}`}>{body}</Card>
  )
}
