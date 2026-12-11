import type { ComponentProps } from "react"
import { XIcon } from "lucide-react"
import { Dialog as RadixDialog } from "radix-ui"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

const OVERLAY_CLS = [
  "fixed inset-0 z-50 bg-black/50",
  "data-[state=open]:animate-in data-[state=open]:fade-in-0",
  "data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
]

const CONTENT_CLS = [
  "fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] sm:max-w-lg",
  "max-h-[calc(100dvh-2rem)] overflow-y-auto translate-x-[-50%] translate-y-[-50%]",
  "gap-4 rounded-lg border bg-background p-6 shadow-lg duration-200 outline-none",
  "data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
  "data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
]

const CLOSE_BTN_CLS = [
  "absolute top-4 right-4 rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100",
  "focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none",
  "data-[state=open]:bg-accent data-[state=open]:text-muted-foreground",
  "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
]

export function Dialog(props: ComponentProps<typeof RadixDialog.Root>) {
  return <RadixDialog.Root data-slot="dialog" {...props} />
}

export function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...rest
}: ComponentProps<typeof RadixDialog.Content> & { showCloseButton?: boolean }) {
  return (
    <RadixDialog.Portal data-slot="dialog-portal">
      <RadixDialog.Overlay data-slot="dialog-overlay" className={cn(OVERLAY_CLS)} />
      <RadixDialog.Content data-slot="dialog-content" className={cn(CONTENT_CLS, className)} {...rest}>
        {children}
        {showCloseButton && (
          <RadixDialog.Close data-slot="dialog-close" className={cn(CLOSE_BTN_CLS)}>
            <XIcon />
            <span className="sr-only">关闭</span>
          </RadixDialog.Close>
        )}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  )
}

export function DialogHeader({ className, ...rest }: ComponentProps<"div">) {
  return <div data-slot="dialog-header" className={cn("flex flex-col gap-2 text-center sm:text-left", className)} {...rest} />
}

export function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...rest
}: ComponentProps<"div"> & { showCloseButton?: boolean }) {
  return (
    <div data-slot="dialog-footer" className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)} {...rest}>
      {children}
      {showCloseButton && (
        <RadixDialog.Close asChild>
          <Button variant="outline">关闭</Button>
        </RadixDialog.Close>
      )}
    </div>
  )
}

export function DialogTitle({ className, ...rest }: ComponentProps<typeof RadixDialog.Title>) {
  return <RadixDialog.Title data-slot="dialog-title" className={cn("text-lg leading-none font-semibold", className)} {...rest} />
}

export function DialogDescription({ className, ...rest }: ComponentProps<typeof RadixDialog.Description>) {
  return <RadixDialog.Description data-slot="dialog-description" className={cn("text-sm text-muted-foreground", className)} {...rest} />
}
