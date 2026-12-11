import { useId, useRef, useState, type ReactNode } from "react"
import { Check, ChevronDown, Search } from "lucide-react"
import { ALL_COUNTRY_CODES, CountryBadge, CountryFlag, regionName } from "@/components/Flag"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { groupsOf, inGroup, type Node, type PingTask } from "@/lib/api"

const PRIORITY_ISO = ["CN", "HK", "TW", "MO", "JP", "SG", "KR", "US", "DE", "GB", "NL", "FR", "CA", "AU", "RU"]
const ORDERED_ISO = [
  ...PRIORITY_ISO.filter((c) => ALL_COUNTRY_CODES.includes(c)),
  ...ALL_COUNTRY_CODES.filter((c) => !PRIORITY_ISO.includes(c)),
]

function filterCountries(needle: string): string[] {
  if (!needle) return ORDERED_ISO
  return ORDERED_ISO.filter((c) => c.toLowerCase().includes(needle) || regionName(c).toLowerCase().includes(needle))
}

export function searchNodes(nodes: Node[], query: string): Node[] {
  const q = query.trim().toLowerCase()
  if (!q) return nodes
  return nodes.filter((n) =>
    [n.name, n.ip, n.ipv4, n.ipv6, n.ipv4_pin, n.ipv6_pin, n.country, n.group].some((f) => f?.toLowerCase().includes(q)),
  )
}

export function useGroupFilter(nodes: Node[]) {
  const [group, setGroup] = useState("all")
  const valid =
    group === "all" ||
    (group === "none" ? nodes.some((n) => n.group) : nodes.some((n) => n.group === group.slice(1)))
  if (!valid) setGroup("all")
  return [valid ? group : "all", setGroup] as const
}

export function GroupFilter({
  nodes,
  value,
  onChange,
  className = "",
}: {
  nodes: Node[]
  value: string
  onChange: (value: string) => void
  className?: string
}) {
  const groups = groupsOf(nodes)
  if (!groups.length) return null
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className={className} aria-label="按分组筛选">
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper">
        <SelectItem value="all">全部分组</SelectItem>
        {groups.map((g) => (
          <SelectItem key={g} value={`=${g}`}>
            {g}
          </SelectItem>
        ))}
        <SelectItem value="none">未分组</SelectItem>
      </SelectContent>
    </Select>
  )
}

export function NodeSearch({
  value,
  onChange,
  className = "",
  placeholder = "名称/地址/地区/分组",
  label = "搜索节点",
}: {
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
        onChange={(ev) => onChange(ev.target.value)}
        onKeyDown={(ev) => ev.key === "Enter" && ev.preventDefault()}
      />
    </div>
  )
}

function MultiCheckList<T extends { id: number }>({
  visible,
  chosen,
  onPick,
  disabled = false,
  toolbar,
  empty,
  listClass,
  title,
  children,
}: {
  visible: T[]
  chosen: Set<number>
  onPick: (list: T[], on: boolean) => void
  disabled?: boolean
  toolbar: ReactNode
  empty: string
  listClass: string
  title: (item: T) => string
  children: (item: T) => ReactNode
}) {
  const [floorH, setFloorH] = useState(0)
  const pickedCount = visible.filter((item) => chosen.has(item.id)).length
  return (
    <div className="rounded-lg border">
      <div className="flex flex-wrap items-center gap-1 border-b p-2">
        {toolbar}
        <Button type="button" size="sm" variant="ghost" className="px-2.5" disabled={disabled || pickedCount === visible.length} onClick={() => onPick(visible, true)}>
          全选
        </Button>
        <Button type="button" size="sm" variant="ghost" className="px-2.5" disabled={disabled || pickedCount === 0} onClick={() => onPick(visible, false)}>
          全不选
        </Button>
      </div>
      <div
        ref={(el) => {
          if (el && !floorH) setFloorH(el.offsetHeight)
        }}
        style={{ minHeight: floorH ? `min(${floorH}px, 16rem, 40dvh)` : undefined }}
        className={`grid max-h-[min(16rem,40dvh)] content-start gap-0.5 overflow-y-auto p-1.5 [scrollbar-gutter:stable] ${listClass}`}
      >
        {visible.map((item) => (
          <label key={item.id} title={title(item)} className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted">
            <input
              type="checkbox"
              checked={chosen.has(item.id)}
              disabled={disabled}
              onChange={(ev) => onPick([item], ev.target.checked)}
              className="shrink-0 accent-primary"
            />
            {children(item)}
          </label>
        ))}
        {!visible.length && <p className="col-span-full p-2 text-xs text-muted-foreground">{empty}</p>}
      </div>
    </div>
  )
}

export function NodePicker({
  nodes,
  chosen,
  onPick,
  disabled = false,
}: {
  nodes: Node[]
  chosen: Set<number>
  onPick: (list: Node[], on: boolean) => void
  disabled?: boolean
}) {
  const [query, setQuery] = useState("")
  const [group, setGroup] = useGroupFilter(nodes)
  return (
    <MultiCheckList
      visible={inGroup(searchNodes(nodes, query), group)}
      chosen={chosen}
      onPick={onPick}
      disabled={disabled}
      toolbar={
        <>
          <NodeSearch className="min-w-0 flex-1 basis-40" value={query} onChange={setQuery} />
          <GroupFilter nodes={nodes} value={group} onChange={setGroup} className="w-32" />
        </>
      }
      empty={nodes.length ? "没有匹配的节点" : "先添加节点"}
      listClass="grid-cols-1 min-[480px]:grid-cols-2 sm:grid-cols-3"
      title={(n) => (n.group ? `${n.name} · ${n.group}` : n.name)}
    >
      {(n) => (
        <>
          <span className={`truncate ${n.online ? "" : "text-muted-foreground"}`}>{n.name}</span>
          {n.country && (
            <span className="ml-auto shrink-0">
              <CountryBadge code={n.country} compact />
            </span>
          )}
        </>
      )}
    </MultiCheckList>
  )
}

function CountryOptionList({
  id,
  ariaLabel,
  codes,
  selectedCode,
  showAutoRow,
  autoSelected,
  autoCode,
  autoLabel,
  emptyHint,
  compact,
  onSelect,
}: {
  id?: string
  ariaLabel: string
  codes: string[]
  selectedCode: string
  showAutoRow: boolean
  autoSelected: boolean
  autoCode?: string
  autoLabel: string
  emptyHint: string
  compact?: boolean
  onSelect: (code: string) => void
}) {
  const rowText = compact ? "text-xs" : "text-sm"
  return (
    <div role="listbox" id={id} aria-label={ariaLabel} className={`${compact ? "max-h-56" : "max-h-60"} overflow-y-auto [scrollbar-gutter:stable]`}>
      {showAutoRow && (
        <>
          <div
            role="option"
            aria-selected={autoSelected}
            onClick={() => onSelect("")}
            className={`relative flex cursor-pointer items-center gap-2 rounded-sm py-1.5 pr-7 pl-2 ${rowText} hover:bg-accent`}
          >
            {autoCode ? <CountryFlag code={autoCode} className="h-3 w-[18px] opacity-65" /> : <span className="w-[18px]" />}
            <span className="truncate text-muted-foreground">{autoLabel}</span>
            {autoSelected && <Check className="absolute right-2 size-3.5" />}
          </div>
          <div className="my-1 h-px bg-border" />
        </>
      )}
      {codes.map((iso) => (
        <div
          key={iso}
          role="option"
          aria-selected={selectedCode === iso}
          onClick={() => onSelect(iso)}
          className={`relative flex cursor-pointer items-center gap-2 rounded-sm py-1.5 pr-7 pl-2 ${rowText} hover:bg-accent`}
        >
          <CountryFlag code={iso} className="h-3 w-[18px]" />
          <span className="min-w-0 flex-1 truncate">{regionName(iso)}</span>
          <span className={`tnum shrink-0 ${compact ? "text-[11px]" : "text-xs"} text-muted-foreground`}>{iso}</span>
          {selectedCode === iso && <Check className="absolute right-2 size-3.5" />}
        </div>
      ))}
      {!codes.length && <p className="px-2 py-2 text-xs text-muted-foreground">{emptyHint}</p>}
    </div>
  )
}

export function CountryPicker({ value, auto, onChange }: { value: string; auto?: string; onChange: (value: string) => void }) {
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [filtering, setFiltering] = useState(false)

  const upper = value.trim().toUpperCase()
  const previewFlag = upper || (auto ?? "").trim().toUpperCase()
  const needle = filtering ? value.trim().toLowerCase() : ""
  const matches = filterCountries(needle)

  const choose = (next: string) => {
    onChange(next)
    setFiltering(false)
    setOpen(false)
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setFiltering(false)
      }}
    >
      <PopoverAnchor asChild>
        <div className="relative">
          {previewFlag && (
            <span className={`pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 ${upper ? "" : "opacity-55"}`}>
              <CountryFlag code={previewFlag} className="h-3 w-[18px]" />
            </span>
          )}
          <Input
            ref={inputRef}
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            value={value}
            maxLength={12}
            spellCheck={false}
            placeholder={`自动：${auto || "无"}`}
            className={`${previewFlag ? "pl-8" : ""} pr-8 uppercase placeholder:normal-case`}
            onChange={(ev) => {
              const raw = ev.target.value
              onChange(/^[a-zA-Z]{0,2}$/.test(raw) ? raw.toUpperCase() : raw)
              setFiltering(true)
              setOpen(true)
            }}
            onClick={() => setOpen(true)}
            onBlur={() => {
              if (value && !/^[A-Za-z]{2}$/.test(value.trim())) onChange(matches[0] ?? "")
              else if (value) onChange(value.trim().toUpperCase())
            }}
          />
          <button
            type="button"
            tabIndex={-1}
            aria-label="选择国家或地区"
            className="absolute inset-y-0 right-0 flex w-8 items-center justify-center text-muted-foreground"
            onMouseDown={(ev) => {
              ev.preventDefault()
              if (open) return setOpen(false)
              inputRef.current?.focus()
              setFiltering(false)
              setOpen(true)
            }}
          >
            <ChevronDown className={`size-4 opacity-50 transition-transform ${open ? "rotate-180" : ""}`} />
          </button>
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="end"
        className="w-56 p-1"
        onOpenAutoFocus={(ev) => ev.preventDefault()}
        onCloseAutoFocus={(ev) => ev.preventDefault()}
        onInteractOutside={(ev) => inputRef.current?.parentElement?.contains(ev.target as Element) && ev.preventDefault()}
        onMouseDown={(ev) => ev.preventDefault()}
      >
        <CountryOptionList
          id={listId}
          ariaLabel="国家/地区"
          codes={matches}
          selectedCode={upper}
          showAutoRow={!needle}
          autoSelected={upper === ""}
          autoCode={auto}
          autoLabel={`自动识别（${auto || "无"}）`}
          emptyHint="未找到匹配的地区，可直接输入两字母代码"
          onSelect={choose}
        />
      </PopoverContent>
    </Popover>
  )
}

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
  const selected = pinned ? code.trim().toUpperCase() : ""
  const needle = query.trim().toLowerCase()
  const matches = filterCountries(needle)

  const choose = (next: string) => {
    setOpen(false)
    setQuery("")
    onPick(next)
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery("")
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
              onChange={(ev) => setQuery(ev.target.value)}
              placeholder="搜中文名或代码，如 香港 / JP"
              className="h-7 pl-7 text-xs"
            />
          </div>
          <CountryOptionList
            ariaLabel="选择国旗"
            codes={matches}
            selectedCode={selected}
            showAutoRow={!needle}
            autoSelected={!pinned}
            autoCode={auto}
            autoLabel={`按 IP 自动识别（${auto ? regionName(auto) : "无"}）`}
            emptyHint="未找到匹配的地区"
            compact
            onSelect={choose}
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function ProbePicker({
  tasks,
  chosen,
  onPick,
}: {
  tasks: PingTask[]
  chosen: Set<number>
  onPick: (list: PingTask[], on: boolean) => void
}) {
  const [query, setQuery] = useState("")
  const q = query.trim().toLowerCase()
  const visible = q ? tasks.filter((t) => `${t.name} ${t.target} ${t.kind ?? "tcp"}`.toLowerCase().includes(q)) : tasks

  return (
    <MultiCheckList
      visible={visible}
      chosen={chosen}
      onPick={onPick}
      toolbar={<NodeSearch className="min-w-0 flex-1 basis-32" value={query} onChange={setQuery} placeholder="名称/目标" label="搜索监控" />}
      empty={tasks.length ? "没有匹配的监控" : "还没有服务监控，先点「添加监控」"}
      listClass="grid-cols-1"
      title={(t) => `${t.name} · ${(t.kind ?? "tcp").toUpperCase()} · ${t.target}`}
    >
      {(t) => (
        <>
          <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-medium uppercase">
            {t.kind === "http" ? "HTTP" : t.kind === "icmp" ? "ICMP" : "TCP"}
          </Badge>
          <span className="min-w-0 flex-1 truncate">{t.name}</span>
          <span className="tnum max-w-[42%] shrink-0 truncate text-xs text-muted-foreground">{t.target}</span>
          <span className="tnum w-12 shrink-0 text-right text-xs text-muted-foreground">{t.interval}s</span>
        </>
      )}
    </MultiCheckList>
  )
}

const wordEms = (word: string) => [...word].reduce((acc, ch) => acc + (ch > "\u2e7f" ? 1 : 0.55), 0)

export function nameText(name: string) {
  return name
    .replace(/ (?=[·|/｜—–-] )/g, "\u00a0")
    .split(/( )/)
    .map((tok, idx) => {
      const dotted = tok.split(".").flatMap((seg, j) => (j ? [".", <wbr key={j} />, seg] : [seg]))
      if (wordEms(tok) > 8) return <span key={idx} className="wrap-anywhere [word-break:normal]">{dotted}</span>
      return tok.includes("-") ? <span key={idx} className="whitespace-nowrap">{tok}</span> : dotted
    })
}
