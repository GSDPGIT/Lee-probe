import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  Compass,
  Copy,
  ExternalLink,
  Info,
  Lightbulb,
  Search,
  X,
} from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { UserRole } from "@/lib/api"
import {
  filterGuideSections,
  GITHUB_GUIDE_BASE,
  GUIDE_GROUPS,
  GUIDE_SECTIONS,
  type GuideAction,
  type GuideBlock,
  renderGuideCode,
} from "@/lib/guideData"

const HOT_KEYWORDS = ["国旗", "三网回程", "流媒体", "卡片监控", "traceroute", "push:", "DDNS", "SLA"]

function readHashSection(): string {
  const raw = location.hash.replace(/^#/, "").trim()
  return GUIDE_SECTIONS.some((s) => s.id === raw) ? raw : GUIDE_SECTIONS[0].id
}

function CodeBlock({
  title,
  lang,
  code,
  site,
}: {
  title?: string
  lang?: string
  code: string
  site: string
}) {
  const [copied, setCopied] = useState(false)
  const rendered = useMemo(() => renderGuideCode(code, site), [code, site])

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(rendered)
      setCopied(true)
      toast.success("已复制到剪贴板")
      setTimeout(() => setCopied(false), 1800)
    } catch {
      toast.error("复制失败，请手动选中复制")
    }
  }

  return (
    <div className="overflow-hidden rounded-lg border bg-muted/40">
      <div className="flex items-center justify-between gap-2 border-b bg-muted/60 px-3 py-1.5 text-xs">
        <span className="font-medium text-foreground/85">{title || lang || "命令"}</span>
        <Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-xs" onClick={handleCopy}>
          {copied ? <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3.5" />}
          {copied ? "已复制" : "复制"}
        </Button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-foreground">
        <code>{rendered}</code>
      </pre>
    </div>
  )
}

function CalloutBlock({ tone, title, text }: { tone: "tip" | "warning" | "info"; title: string; text: string }) {
  const styles =
    tone === "warning"
      ? "border-amber-500/40 bg-amber-500/8 text-amber-950 dark:text-amber-100"
      : tone === "tip"
        ? "border-emerald-500/40 bg-emerald-500/8 text-emerald-950 dark:text-emerald-100"
        : "border-sky-500/40 bg-sky-500/8 text-sky-950 dark:text-sky-100"

  const Icon = tone === "warning" ? AlertTriangle : tone === "tip" ? Lightbulb : Info
  const iconColor =
    tone === "warning"
      ? "text-amber-600 dark:text-amber-400"
      : tone === "tip"
        ? "text-emerald-600 dark:text-emerald-400"
        : "text-sky-600 dark:text-sky-400"

  return (
    <div className={`flex gap-3 rounded-lg border border-l-4 px-3.5 py-3 text-sm ${styles}`}>
      <Icon className={`mt-0.5 size-4 shrink-0 ${iconColor}`} />
      <div className="min-w-0 space-y-1">
        <div className="font-medium leading-snug">{title}</div>
        <p className="text-xs leading-relaxed opacity-90">{text}</p>
      </div>
    </div>
  )
}

export function Guide({
  site,
  role,
  go,
}: {
  site: string
  role: UserRole
  go: (to: string) => void
}) {
  const isAdmin = role === "admin"
  const [query, setQuery] = useState("")
  const [activeId, setActiveId] = useState<string>(() => readHashSection())

  useEffect(() => {
    const syncHash = () => setActiveId(readHashSection())
    addEventListener("hashchange", syncHash)
    return () => removeEventListener("hashchange", syncHash)
  }, [])

  const filtered = useMemo(() => filterGuideSections(query), [query])

  const effectiveSection = useMemo(() => {
    const exact = filtered.find((s) => s.id === activeId)
    return exact ?? filtered[0] ?? GUIDE_SECTIONS[0]
  }, [filtered, activeId])

  const allIdx = GUIDE_SECTIONS.findIndex((s) => s.id === effectiveSection.id)
  const prevSection = allIdx > 0 ? GUIDE_SECTIONS[allIdx - 1] : null
  const nextSection = allIdx >= 0 && allIdx < GUIDE_SECTIONS.length - 1 ? GUIDE_SECTIONS[allIdx + 1] : null

  function selectSection(id: string) {
    setActiveId(id)
    history.replaceState({}, "", `/admin/guide#${id}`)
    window.scrollTo({ top: 0, behavior: "smooth" })
  }

  function triggerAction(action: GuideAction) {
    if (action.path.startsWith("/admin/guide#")) {
      const targetId = action.path.slice("/admin/guide#".length)
      setQuery("")
      selectSection(targetId)
      return
    }
    go(action.path)
  }

  function renderBlock(block: GuideBlock, idx: number) {
    switch (block.type) {
      case "heading":
        return (
          <div key={idx} className="space-y-1 pt-2">
            <h3 className="text-base font-semibold tracking-tight">{block.title}</h3>
            {block.subtitle && <p className="text-xs text-muted-foreground">{block.subtitle}</p>}
          </div>
        )
      case "paragraph":
        return (
          <p key={idx} className="text-sm leading-relaxed text-foreground/90">
            {block.text}
          </p>
        )
      case "callout":
        return <CalloutBlock key={idx} tone={block.tone} title={block.title} text={block.text} />
      case "code":
        return <CodeBlock key={idx} title={block.title} lang={block.lang} code={block.code} site={site} />
      case "table":
        return (
          <div key={idx} className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  {block.headers.map((h) => (
                    <TableHead key={h} className="whitespace-nowrap text-xs">
                      {h}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {block.rows.map((row, rIdx) => (
                  <TableRow key={rIdx}>
                    {row.map((cell, cIdx) => (
                      <TableCell
                        key={cIdx}
                        className={`text-xs leading-relaxed ${cIdx === 0 ? "font-medium text-foreground" : "text-muted-foreground"}`}
                      >
                        {cell}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )
      case "steps":
        return (
          <div key={idx} className="space-y-2.5">
            {block.items.map((item, sIdx) => (
              <div key={sIdx} className="flex gap-3 rounded-lg border bg-card/60 p-3.5">
                <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/12 text-[11px] font-semibold text-primary">
                  {sIdx + 1}
                </span>
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="text-sm font-medium leading-snug">{item.title}</div>
                  <p className="text-xs leading-relaxed text-muted-foreground">{item.detail}</p>
                  {item.action && (!item.action.adminOnly || isAdmin) && (
                    <div className="pt-0.5">
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1 px-2.5 text-xs"
                        onClick={() => triggerAction(item.action!)}
                      >
                        {item.action.label}
                        <ChevronRight className="size-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )
      case "shortcuts":
        return (
          <div key={idx} className="grid gap-2.5">
            {block.items.map((item, i) => {
              const allowed = !item.adminOnly || isAdmin
              return (
                <div
                  key={i}
                  className="flex flex-col justify-between gap-2.5 rounded-lg border bg-card/70 p-3.5 transition-colors hover:bg-muted/30 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{item.feature}</span>
                      {item.adminOnly && !isAdmin && (
                        <Badge variant="outline" className="text-[10px] font-normal">
                          需管理员权限
                        </Badge>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      <span className="font-medium text-foreground/80">入口：</span>
                      {item.location}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      <span className="font-medium text-foreground/80">要点：</span>
                      {item.keySetting}
                    </div>
                  </div>
                  {allowed && (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="h-8 shrink-0 gap-1 self-start sm:self-center"
                      onClick={() => go(item.path)}
                    >
                      直达设置
                      <ArrowRight className="size-3.5" />
                    </Button>
                  )}
                </div>
              )
            })}
          </div>
        )
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <BookOpen className="size-5 text-primary" />
            <h1 className="text-xl font-semibold tracking-tight">使用指南与功能地图</h1>
            <Badge variant="secondary" className="font-normal">
              离线内置 · 与 GitHub 同步
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            按场景分章整理的完整中文操作手册，支持关键词秒搜、一键复制命令与直达对应后台配置页。
          </p>
        </div>
        <Button variant="outline" size="sm" asChild>
          <a href={`${GITHUB_GUIDE_BASE}/${effectiveSection.githubFile}`} target="_blank" rel="noreferrer">
            <ExternalLink className="size-3.5" />
            在 GitHub 查看本章
          </a>
        </Button>
      </div>

      <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
        {/* Left sidebar: search + grouped TOC (AList / VitePress guide style) */}
        <aside className="space-y-3 lg:sticky lg:top-20 lg:w-64 lg:shrink-0">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜功能：回程、解锁、卡片…"
              className="h-9 pr-8 pl-8 text-sm"
              aria-label="搜索使用指南"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                aria-label="清空搜索"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap gap-1.5">
            {HOT_KEYWORDS.map((kw) => (
              <button
                key={kw}
                type="button"
                onClick={() => setQuery(query === kw ? "" : kw)}
                className={`rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
                  query === kw
                    ? "border-primary bg-primary/10 font-medium text-primary"
                    : "bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {kw}
              </button>
            ))}
          </div>

          <Card className="gap-0 py-3">
            <div className="space-y-4 px-2.5">
              {filtered.length === 0 ? (
                <div className="space-y-2 px-2 py-4 text-center text-xs text-muted-foreground">
                  <p>未找到包含「{query}」的章节</p>
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setQuery("")}>
                    重置搜索
                  </Button>
                </div>
              ) : (
                GUIDE_GROUPS.map((group) => {
                  const items = filtered.filter((s) => s.group === group)
                  if (items.length === 0) return null
                  return (
                    <div key={group} className="space-y-1">
                      <div className="px-2 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                        {group}
                      </div>
                      <div className="space-y-0.5">
                        {items.map((sec) => {
                          const isCurrent = sec.id === effectiveSection.id
                          return (
                            <button
                              key={sec.id}
                              type="button"
                              onClick={() => selectSection(sec.id)}
                              className={`flex w-full items-center justify-between gap-2 rounded-md border-l-2 px-2.5 py-1.5 text-left text-xs transition-colors ${
                                isCurrent
                                  ? "border-primary bg-primary/8 font-medium text-foreground"
                                  : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
                              }`}
                            >
                              <span className="truncate">{sec.shortTitle}</span>
                              {isCurrent && <ChevronRight className="size-3.5 shrink-0 text-primary" />}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </Card>
        </aside>

        {/* Right reading pane */}
        <div className="min-w-0 flex-1 space-y-4">
          <Card className="gap-0 py-0">
            <div className="space-y-3 border-b px-6 py-5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="font-normal">
                  {effectiveSection.group}
                </Badge>
                {effectiveSection.entryBreadcrumbs?.map((crumb) => (
                  <span
                    key={crumb}
                    className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
                  >
                    <Compass className="size-3 text-primary" />
                    {crumb}
                  </span>
                ))}
              </div>
              <div className="space-y-1">
                <h2 className="text-lg font-semibold leading-tight tracking-tight">{effectiveSection.title}</h2>
                <p className="text-sm leading-relaxed text-muted-foreground">{effectiveSection.summary}</p>
              </div>
              {effectiveSection.primaryActions && effectiveSection.primaryActions.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {effectiveSection.primaryActions
                    .filter((a) => !a.adminOnly || isAdmin)
                    .map((action) => (
                      <Button key={action.path} size="sm" className="h-8 gap-1.5" onClick={() => triggerAction(action)}>
                        {action.label}
                        <ArrowRight className="size-3.5" />
                      </Button>
                    ))}
                </div>
              )}
            </div>

            <div className="space-y-4 px-6 py-5">
              {effectiveSection.blocks.map((block, idx) => renderBlock(block, idx))}
            </div>
          </Card>

          {/* Prev / Next pager */}
          <div className="grid gap-3 sm:grid-cols-2">
            {prevSection ? (
              <button
                type="button"
                onClick={() => selectSection(prevSection.id)}
                className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3 text-left transition-colors hover:bg-muted/50"
              >
                <ArrowLeft className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="text-[11px] text-muted-foreground">上一章</div>
                  <div className="truncate text-sm font-medium">{prevSection.shortTitle}</div>
                </div>
              </button>
            ) : (
              <div />
            )}

            {nextSection && (
              <button
                type="button"
                onClick={() => selectSection(nextSection.id)}
                className="flex items-center justify-end gap-3 rounded-lg border bg-card px-4 py-3 text-right transition-colors hover:bg-muted/50"
              >
                <div className="min-w-0">
                  <div className="text-[11px] text-muted-foreground">下一章</div>
                  <div className="truncate text-sm font-medium">{nextSection.shortTitle}</div>
                </div>
                <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
