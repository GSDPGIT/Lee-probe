import { useId, useRef, useState } from "react"
import { Check, ChevronDown, Search } from "lucide-react"

import { CountryBadge, CountryFlag, ALL_COUNTRY_CODES, regionName } from "@/components/Flag"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

import { groupsOf, inGroup, type Node, type PingTask } from "@/lib/api"

// Name, address, country and group: what a node is looked up by, in every node list.
export function searchNodes(nodes: Node[], query: string) {
  const needle = query.trim().toLowerCase()
  if (!needle) return nodes
  return nodes.filter((n) =>
    [n.name, n.ip, n.ipv4, n.ipv6, n.ipv4_pin, n.ipv6_pin, n.country, n.group].some((v) => v?.toLowerCase().includes(needle)))
}

// A filter naming a group no node carries any more -- renamed, or its last node
// deleted -- falls back to all rather than showing an empty list; so does 未分组
// once no group is left, since the dropdown that would clear it is hidden then.
// Reset rather than masked, so the old filter does not return with a later group
// of the same name.
export function useGroupFilter(nodes: Node[]) {
  const [filter, setFilter] = useState("all")
  const valid = filter === "all"
    || (filter === "none" ? nodes.some((n) => n.group) : nodes.some((n) => n.group === filter.slice(1)))
  if (!valid) setFilter("all")
  return [valid ? filter : "all", setFilter] as const
}

// Offered once some node has a group. 未分组 is where a batch of freshly
// registered machines waits to be assigned one.
export function GroupFilter({ nodes, value, onChange, className = "" }: {
  nodes: Node[]
  value: string
  onChange: (value: string) => void
  className?: string
}) {
  const groups = groupsOf(nodes)
  if (!groups.length) return null
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className={className} aria-label="按分组筛选"><SelectValue /></SelectTrigger>
      <SelectContent position="popper">
        <SelectItem value="all">全部分组</SelectItem>
        {groups.map((g) => <SelectItem key={g} value={`=${g}`}>{g}</SelectItem>)}
        <SelectItem value="none">未分组</SelectItem>
      </SelectContent>
    </Select>
  )
}

export function NodeSearch({ value, onChange, className = "", placeholder = "名称/地址/地区/分组", label = "搜索节点" }: {
  value: string
  onChange: (value: string) => void
  className?: string
  placeholder?: string
  label?: string
}) {
  return (
    <div className={`relative ${className}`}>
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        className="pl-8"
        placeholder={placeholder}
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        // Inside a dialog's form, Enter would otherwise save the dialog.
        onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
      />
    </div>
  )
}

// Ticks items in a searchable list. 全选 and 全不选 act on the rows in view, so a
// search or a filter narrows what they touch: pick a group, then 全选. The
// callers own the search and pass in what it leaves visible.
function Picker<T extends { id: number }>({ visible, chosen, onPick, disabled = false, toolbar, empty, listClass, title, children }: {
  visible: T[]
  chosen: Set<number>
  onPick: (list: T[], on: boolean) => void
  disabled?: boolean
  toolbar: React.ReactNode
  empty: string
  listClass: string
  title: (item: T) => string
  children: (item: T) => React.ReactNode
}) {
  // The unfiltered list's height, held as its floor: in a centred dialog a
  // shrinking list would move the search box out from under the cursor.
  const [listHeight, setListHeight] = useState(0)
  const visibleChosen = visible.filter((n) => chosen.has(n.id)).length
  return (
    <div className="rounded-lg border">
      <div className="flex flex-wrap items-center gap-1 border-b p-2">
        {toolbar}
        <Button type="button" size="sm" variant="ghost" className="px-2.5" disabled={disabled || visibleChosen === visible.length} onClick={() => onPick(visible, true)}>全选</Button>
        <Button type="button" size="sm" variant="ghost" className="px-2.5" disabled={disabled || visibleChosen === 0} onClick={() => onPick(visible, false)}>全不选</Button>
      </div>
      <div
        ref={(el) => { if (el && !listHeight) setListHeight(el.offsetHeight) }}
        // Capped like the height itself, which a min-height would otherwise
        // override once the viewport shrinks. The scrollbar's width stays
        // reserved, so a search that ends the scrolling does not widen the
        // columns under the cursor.
        style={{ minHeight: listHeight ? `min(${listHeight}px, 16rem, 40dvh)` : undefined }}
        className={`grid max-h-[min(16rem,40dvh)] content-start gap-0.5 overflow-y-auto p-1.5 [scrollbar-gutter:stable] ${listClass}`}
      >
        {visible.map((item) => (
          <label key={item.id} title={title(item)} className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted">
            <input type="checkbox" checked={chosen.has(item.id)} disabled={disabled} onChange={(e) => onPick([item], e.target.checked)} className="shrink-0 accent-primary" />
            {children(item)}
          </label>
        ))}
        {!visible.length && <p className="col-span-full p-2 text-xs text-muted-foreground">{empty}</p>}
      </div>
    </div>
  )
}

// Offline nodes are dimmed but remain selectable.
export function NodePicker({ nodes, chosen, onPick, disabled = false }: {
  nodes: Node[]
  chosen: Set<number>
  onPick: (list: Node[], on: boolean) => void
  disabled?: boolean
}) {
  const [query, setQuery] = useState("")
  const [group, setGroup] = useGroupFilter(nodes)
  return (
    <Picker
      visible={inGroup(searchNodes(nodes, query), group)}
      chosen={chosen}
      onPick={onPick}
      disabled={disabled}
      toolbar={<>
        <NodeSearch className="min-w-0 flex-1 basis-40" value={query} onChange={setQuery} />
        <GroupFilter nodes={nodes} value={group} onChange={setGroup} className="w-32" />
      </>}
      empty={nodes.length ? "没有匹配的节点" : "先添加节点"}
      // Three columns keep a few dozen nodes within one scroll. A phone gets
      // one: two cut a name to a few characters, and a tap shows no title.
      listClass="grid-cols-1 min-[480px]:grid-cols-2 sm:grid-cols-3"
      title={(n) => (n.group ? `${n.name} · ${n.group}` : n.name)}
    >
      {(n) => <>
        <span className={`truncate ${n.online ? "" : "text-muted-foreground"}`}>{n.name}</span>
        {n.country && (
          <span className="ml-auto shrink-0">
            <CountryBadge code={n.country} compact />
          </span>
        )}
      </>}
    </Picker>
  )
}

const POPULAR_COUNTRIES = ["CN", "HK", "TW", "MO", "JP", "SG", "KR", "US", "DE", "GB", "NL", "FR", "CA", "AU", "RU"]

/** Searchable country/region selector with rounded 3:2 SVG flags and ISO alpha-2 codes. */
export function CountryPicker({
  value,
  auto,
  onChange,
}: {
  value: string
  auto?: string
  onChange: (value: string) => void
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const upper = value.trim().toUpperCase()
  const shownFlag = upper || (auto ?? "").trim().toUpperCase()
  const query = typed ? value.trim().toLowerCase() : ""

  const orderedCodes = [
    ...POPULAR_COUNTRIES.filter((c) => ALL_COUNTRY_CODES.includes(c)),
    ...ALL_COUNTRY_CODES.filter((c) => !POPULAR_COUNTRIES.includes(c)),
  ]
  const filtered = orderedCodes.filter((code) => {
    if (!query) return true
    return code.toLowerCase().includes(query) || regionName(code).toLowerCase().includes(query)
  })

  const pick = (next: string) => {
    onChange(next)
    setTyped(false)
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={(o) => { setOpen(o); if (!o) setTyped(false) }}>
      <PopoverAnchor asChild>
        <div className="relative">
          {shownFlag && (
            <span className={`pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 ${upper ? "" : "opacity-55"}`}>
              <CountryFlag code={shownFlag} className="h-3 w-[18px]" />
            </span>
          )}
          <Input
            ref={inputRef}
            role="combobox"
            aria-expanded={open}
            aria-controls={id}
            value={value}
            maxLength={12}
            spellCheck={false}
            placeholder={`自动：${auto || "无"}`}
            className={`${shownFlag ? "pl-8" : ""} pr-8 uppercase placeholder:normal-case`}
            onChange={(e) => {
              const raw = e.target.value
              // Keep direct 2-letter ASCII typing uppercase while allowing temporary CJK search queries.
              onChange(/^[a-zA-Z]{0,2}$/.test(raw) ? raw.toUpperCase() : raw)
              setTyped(true)
              setOpen(true)
            }}
            onClick={() => setOpen(true)}
            onBlur={() => {
              // If the user typed a CJK search string without clicking an option, clear or keep valid 2-letter code.
              if (value && !/^[A-Za-z]{2}$/.test(value.trim())) {
                const exact = filtered[0]
                onChange(exact ?? "")
              } else if (value) {
                onChange(value.trim().toUpperCase())
              }
            }}
          />
          <button
            type="button"
            tabIndex={-1}
            aria-label="选择国家或地区"
            className="absolute inset-y-0 right-0 flex w-8 items-center justify-center text-muted-foreground"
            onMouseDown={(e) => {
              e.preventDefault()
              if (open) setOpen(false)
              else {
                inputRef.current?.focus()
                setTyped(false)
                setOpen(true)
              }
            }}
          >
            <ChevronDown className={`size-4 opacity-50 transition-transform ${open ? "rotate-180" : ""}`} />
          </button>
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="end"
        className="w-56 p-1"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onInteractOutside={(e) => inputRef.current?.parentElement?.contains(e.target as Element) && e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
      >
        <div role="listbox" id={id} aria-label="国家/地区" className="max-h-60 overflow-y-auto [scrollbar-gutter:stable]">
          {!query && (
            <>
              <div
                role="option"
                aria-selected={upper === ""}
                onClick={() => pick("")}
                className="relative flex cursor-pointer items-center gap-2 rounded-sm py-1.5 pr-7 pl-2 text-sm hover:bg-accent"
              >
                {auto ? <CountryFlag code={auto} className="h-3 w-[18px] opacity-65" /> : <span className="w-[18px]" />}
                <span className="truncate text-muted-foreground">自动识别（{auto || "无"}）</span>
                {upper === "" && <Check className="absolute right-2 size-3.5" />}
              </div>
              <div className="my-1 h-px bg-border" />
            </>
          )}
          {filtered.map((code) => (
            <div
              key={code}
              role="option"
              aria-selected={upper === code}
              onClick={() => pick(code)}
              className="relative flex cursor-pointer items-center gap-2 rounded-sm py-1.5 pr-7 pl-2 text-sm hover:bg-accent"
            >
              <CountryFlag code={code} className="h-3 w-[18px]" />
              <span className="min-w-0 flex-1 truncate">{regionName(code)}</span>
              <span className="tnum shrink-0 text-xs text-muted-foreground">{code}</span>
              {upper === code && <Check className="absolute right-2 size-3.5" />}
            </div>
          ))}
          {!filtered.length && (
            <p className="px-2 py-2 text-xs text-muted-foreground">未找到匹配的地区，可直接输入两字母代码</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Inline one-click flag button for the node list: click any node's flag to override its country_pin on the spot. */
export function QuickFlagPicker({
  code,
  pinned,
  auto,
  onPick,
}: {
  code: string
  pinned: boolean
  auto?: string
  onPick: (nextPin: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const upper = pinned ? code.trim().toUpperCase() : ""
  const needle = query.trim().toLowerCase()

  const orderedCodes = [
    ...POPULAR_COUNTRIES.filter((c) => ALL_COUNTRY_CODES.includes(c)),
    ...ALL_COUNTRY_CODES.filter((c) => !POPULAR_COUNTRIES.includes(c)),
  ]
  const filtered = orderedCodes.filter((c) => {
    if (!needle) return true
    return c.toLowerCase().includes(needle) || regionName(c).toLowerCase().includes(needle)
  })

  const choose = (next: string) => {
    setOpen(false)
    setQuery("")
    onPick(next)
  }

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (!o) setQuery("")
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          title={
            code
              ? `${regionName(code)}（${pinned ? "手动指定国旗" : "按 IP 自动识别"}）· 点击修改国旗`
              : "未识别地区 · 点击手动指定国旗"
          }
          aria-label="点击修改节点国旗"
          className="inline-flex cursor-pointer items-center rounded px-1 py-0.5 align-middle transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
        >
          {code ? (
            <CountryBadge code={code} pinned={pinned} />
          ) : (
            <span className="rounded border border-dashed border-muted-foreground/40 px-1 text-[10px] font-normal text-muted-foreground">
              设国旗
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-2">
        <div className="space-y-2">
          <div className="text-xs font-medium">修改节点国旗 / 国家地区</div>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜中文名或代码，如 香港 / JP"
              className="h-7 pl-7 text-xs"
            />
          </div>
          <div role="listbox" aria-label="选择国旗" className="max-h-56 overflow-y-auto [scrollbar-gutter:stable]">
            {!needle && (
              <>
                <div
                  role="option"
                  aria-selected={!pinned}
                  onClick={() => choose("")}
                  className="relative flex cursor-pointer items-center gap-2 rounded-sm py-1.5 pr-7 pl-2 text-xs hover:bg-accent"
                >
                  {auto ? <CountryFlag code={auto} className="h-3 w-[18px] opacity-65" /> : <span className="w-[18px]" />}
                  <span className="truncate text-muted-foreground">按 IP 自动识别（{auto ? regionName(auto) : "无"}）</span>
                  {!pinned && <Check className="absolute right-2 size-3.5" />}
                </div>
                <div className="my-1 h-px bg-border" />
              </>
            )}
            {filtered.map((c) => (
              <div
                key={c}
                role="option"
                aria-selected={upper === c}
                onClick={() => choose(c)}
                className="relative flex cursor-pointer items-center gap-2 rounded-sm py-1.5 pr-7 pl-2 text-xs hover:bg-accent"
              >
                <CountryFlag code={c} className="h-3 w-[18px]" />
                <span className="min-w-0 flex-1 truncate">{regionName(c)}</span>
                <span className="tnum shrink-0 text-[11px] text-muted-foreground">{c}</span>
                {upper === c && <Check className="absolute right-2 size-3.5" />}
              </div>
            ))}
            {!filtered.length && (
              <p className="px-2 py-2 text-xs text-muted-foreground">未找到匹配的地区</p>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

// One probe per row, with the protocol, target and interval that tell two of a name apart.
export function ProbePicker({ tasks, chosen, onPick }: {
  tasks: PingTask[]
  chosen: Set<number>
  onPick: (list: PingTask[], on: boolean) => void
}) {
  const [query, setQuery] = useState("")
  const needle = query.trim().toLowerCase()
  return (
    <Picker
      visible={needle ? tasks.filter((t) => `${t.name} ${t.target} ${t.kind ?? "tcp"}`.toLowerCase().includes(needle)) : tasks}
      chosen={chosen}
      onPick={onPick}
      toolbar={<NodeSearch className="min-w-0 flex-1 basis-32" value={query} onChange={setQuery} placeholder="名称/目标" label="搜索监控" />}
      empty={tasks.length ? "没有匹配的监控" : "还没有服务监控，先点「添加监控」"}
      listClass="grid-cols-1"
      title={(t) => `${t.name} · ${(t.kind ?? "tcp").toUpperCase()} · ${t.target}`}
    >
      {(t) => <>
        <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-medium uppercase">
          {t.kind === "http" ? "HTTP" : t.kind === "icmp" ? "ICMP" : "TCP"}
        </Badge>
        <span className="min-w-0 flex-1 truncate">{t.name}</span>
        <span className="tnum max-w-[42%] shrink-0 truncate text-xs text-muted-foreground">{t.target}</span>
        <span className="tnum w-12 shrink-0 text-right text-xs text-muted-foreground">{t.interval}s</span>
      </>}
    </Picker>
  )
}

// Width in ems, near enough: a CJK character is one, anything else about half.
const ems = (word: string) => [...word].reduce((n, c) => n + (c > "\u2e7f" ? 1 : 0.55), 0)

// A node name, broken at its spaces and after the dots of a hostname --
// registered nodes are named after theirs. A word up to eight ems stays whole,
// a city, a label or a hyphenated one such as GIA-E, where the browser would
// leave its last letter to open the next line. A wider word, as a name typed
// without spaces usually is, breaks between its CJK characters, and a run of
// letters only where nothing else fits: kept whole, it would set the column's
// minimum width and push the table past the screen. A separator such as the ·
// in 香港 09 · DMIT, or a dash, is held to the word before it, so no line opens
// with one.
export function nameText(name: string) {
  return name
    .replace(/ (?=[·|/｜—–-] )/g, "\u00a0")
    .split(/( )/)
    .map((word, i) => {
      const parts = word.split(".").flatMap((part, j) => (j ? [".", <wbr key={j} />, part] : [part]))
      if (ems(word) > 8) return <span key={i} className="wrap-anywhere [word-break:normal]">{parts}</span>
      return word.includes("-") ? <span key={i} className="whitespace-nowrap">{word}</span> : parts
    })
}
