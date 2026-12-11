import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { Check, ChevronDown } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { zoneNames, zoneOffset } from "@/lib/format"

interface SuggestOption {
  value: string
  note?: string
}

export function SuggestInput({
  options,
  empty,
  label,
  value,
  onChange,
  maxLength,
  pickFirst,
  searchNotes,
  fresh,
}: {
  options: () => SuggestOption[]
  empty: string
  label: string
  value: string
  onChange: (value: string) => void
  maxLength?: number
  pickFirst?: boolean
  searchNotes?: boolean
  fresh?: (typed: string) => string
}) {
  const listId = useId()
  const boxRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [filtering, setFiltering] = useState(false)
  const [cursor, setCursor] = useState(0)
  const [loaded, setLoaded] = useState<SuggestOption[] | null>(null)

  const pool = loaded ?? []
  const trimmed = value.trim()
  const needle = filtering ? trimmed.toLowerCase() : ""
  const filtered = pool.filter(
    (opt) => opt.value.toLowerCase().includes(needle) || (searchNotes && opt.note?.toLowerCase().includes(needle)),
  )
  const rows: SuggestOption[] = needle ? filtered : [...filtered, { value: "" }]
  const isCustom = filtering && trimmed !== "" && !pool.some((opt) => opt.value === trimmed)
  const visible = open && (filtered.length > 0 || (isCustom && Boolean(fresh)))

  useEffect(() => {
    if (visible) document.getElementById(`${listId}-${cursor}`)?.scrollIntoView({ block: "nearest" })
  }, [listId, cursor, visible])

  const openMenu = () => {
    const next = loaded ?? options()
    if (!loaded) setLoaded(next)
    setFiltering(false)
    setCursor(Math.max(0, [...next.map((o) => o.value), ""].indexOf(trimmed)))
    setOpen(true)
  }

  const closeMenu = () => {
    setOpen(false)
    setLoaded(null)
  }

  const commit = (val: string) => {
    onChange(val)
    setFiltering(false)
    closeMenu()
  }

  const handleKey = (ev: ReactKeyboardEvent) => {
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault()
      if (!visible) return openMenu()
      if (!rows.length) return
      const step = ev.key === "ArrowDown" ? 1 : -1
      setCursor((idx) => (idx < 0 ? (step > 0 ? 0 : rows.length - 1) : (idx + step + rows.length) % rows.length))
    } else if (ev.key === "Enter" && visible) {
      ev.preventDefault()
      if (rows[cursor] !== undefined) commit(rows[cursor].value)
      else closeMenu()
    }
  }

  return (
    <Popover open={visible} onOpenChange={(next) => (next ? setOpen(true) : closeMenu())}>
      <PopoverAnchor asChild>
        <div className="relative">
          <Input
            ref={boxRef}
            role="combobox"
            aria-expanded={visible}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={visible && rows[cursor] !== undefined ? `${listId}-${cursor}` : undefined}
            maxLength={maxLength}
            spellCheck={false}
            value={value}
            placeholder={empty}
            className="pr-9"
            onChange={(ev) => {
              if (!loaded) setLoaded(options())
              onChange(ev.target.value)
              setFiltering(true)
              setCursor(pickFirst ? 0 : -1)
              setOpen(true)
            }}
            onClick={openMenu}
            onKeyDown={handleKey}
          />
          <button
            type="button"
            tabIndex={-1}
            aria-label={`选择${label}`}
            className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted-foreground"
            onMouseDown={(ev) => {
              ev.preventDefault()
              if (visible) return closeMenu()
              boxRef.current?.focus()
              openMenu()
            }}
          >
            <ChevronDown className={`size-4 opacity-50 transition-transform ${visible ? "rotate-180" : ""}`} />
          </button>
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className="w-(--radix-popover-trigger-width) p-1"
        onOpenAutoFocus={(ev) => ev.preventDefault()}
        onCloseAutoFocus={(ev) => ev.preventDefault()}
        onInteractOutside={(ev) => boxRef.current?.parentElement?.contains(ev.target as Element) && ev.preventDefault()}
        onMouseDown={(ev) => ev.preventDefault()}
      >
        <div role="listbox" id={listId} aria-label={label} className="max-h-60 overflow-y-auto [scrollbar-gutter:stable]">
          {rows.map((opt, idx) => (
            <div key={opt.value || "\0"}>
              {opt.value === "" && <div className="my-1 h-px bg-border" />}
              <div
                id={`${listId}-${idx}`}
                role="option"
                aria-selected={opt.value === trimmed}
                onMouseEnter={() => setCursor(idx)}
                onClick={() => commit(opt.value)}
                className={`relative flex cursor-default items-center gap-2 rounded-sm py-1.5 pr-8 pl-2 text-sm select-none ${
                  idx === cursor ? "bg-accent text-accent-foreground" : ""
                }`}
              >
                <span className={`truncate ${opt.value ? "" : "text-muted-foreground"}`}>{opt.value || empty}</span>
                {opt.note && <span className="tnum ml-auto shrink-0 text-xs text-muted-foreground">{opt.note}</span>}
                {opt.value === trimmed && <Check className="absolute right-2 size-4" />}
              </div>
            </div>
          ))}
          {isCustom && fresh && <p className="px-2 py-1.5 text-xs text-muted-foreground">{fresh(trimmed)}</p>}
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function ZoneInput({
  zones,
  empty,
  value,
  onChange,
}: {
  zones: string[]
  empty: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <SuggestInput
      options={() => (zones.length ? zones : zoneNames()).map((z) => ({ value: z, note: zoneOffset(z) }))}
      empty={empty}
      label="时区"
      value={value}
      onChange={onChange}
      pickFirst
      searchNotes
      fresh={() => "列表里没有这个时区名，保存时由 hub 核对"}
    />
  )
}
