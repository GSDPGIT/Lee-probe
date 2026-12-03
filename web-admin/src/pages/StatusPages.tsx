import { useCallback, useEffect, useState } from "react"
import { BellRing, CheckCircle2, Clock, ExternalLink, Globe, Megaphone, Pencil, Plus, Rss, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { AdvancedFold, ConfirmDialog, copy, Field, OptionRow, Segments, TEXTAREA } from "@/components/common"
import { NodePicker } from "@/components/pickers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import {
  api,
  deleteStatusSubscriber,
  type IncidentItem,
  type IncidentSeverity,
  type IncidentStatus,
  listStatusSubscribers,
  type Node,
  type StatusPageItem,
  type StatusSubscriber,
  useStaticNodes,
} from "@/lib/api"

const ALL_PAGES_SENTINEL = "__all__"
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/
const RESERVED_SLUGS = new Set(["api", "admin"])

const SEVERITY_META: Record<IncidentSeverity, { label: string; badgeClass: string }> = {
  info: {
    label: "常规通知",
    badgeClass: "border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  },
  warning: {
    label: "部分降级",
    badgeClass: "border-near/40 bg-near/10 text-near",
  },
  maintenance: {
    label: "计划维护",
    badgeClass: "border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
  },
  critical: {
    label: "严重中断",
    badgeClass: "border-over/40 bg-over/10 text-over",
  },
}

const STATUS_META: Record<IncidentStatus, { label: string; badgeClass: string }> = {
  investigating: {
    label: "排查中",
    badgeClass: "border-over/40 bg-over/10 text-over",
  },
  identified: {
    label: "已定位",
    badgeClass: "border-near/40 bg-near/10 text-near",
  },
  monitoring: {
    label: "观察中",
    badgeClass: "border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  },
  scheduled: {
    label: "计划维护",
    badgeClass: "border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
  },
  resolved: {
    label: "已恢复",
    badgeClass: "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
}

function pageNodesOf(p: Partial<StatusPageItem>): number[] {
  if (Array.isArray(p.node_ids)) return p.node_ids
  if (Array.isArray(p.nodes)) return p.nodes
  return []
}

function StatusPageDialog({
  initial,
  nodes,
  onClose,
  onSaved,
}: {
  initial: Partial<StatusPageItem>
  nodes: Node[]
  onClose: () => void
  onSaved: () => void
}) {
  const isEdit = typeof initial.id === "number"
  const [slug, setSlug] = useState(initial.slug ?? "")
  const [title, setTitle] = useState(initial.title ?? "")
  const [subtitle, setSubtitle] = useState(initial.subtitle ?? "")
  const [logoUrl, setLogoUrl] = useState(initial.logo_url ?? "")
  const [customDomain, setCustomDomain] = useState(initial.custom_domain ?? "")
  const [chosen, setChosen] = useState<Set<number>>(() => new Set(pageNodesOf(initial)))
  const [showHardware, setShowHardware] = useState(initial.show_hardware ?? false)
  const [showMatrix, setShowMatrix] = useState(initial.show_matrix ?? true)
  const [saving, setSaving] = useState(false)

  const ticked = nodes.filter((n) => chosen.has(n.id)).map((n) => n.id)

  const pick = (list: Node[], on: boolean) =>
    setChosen((prev) => {
      const next = new Set(prev)
      for (const n of list) {
        if (on) next.add(n.id)
        else next.delete(n.id)
      }
      return next
    })

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const cleanSlug = slug.trim().toLowerCase()
    if (!SLUG_RE.test(cleanSlug)) {
      return toast.error("路径标识 (slug) 需以小写字母或数字开头，仅含小写字母、数字和连字符")
    }
    if (RESERVED_SLUGS.has(cleanSlug)) {
      return toast.error("路径标识 (slug) 不能使用保留字 api 或 admin")
    }
    if (!title.trim()) return toast.error("请填写状态页标题")

    const cleanDomain = customDomain
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//i, "")
      .replace(/\/.*$/, "")

    const body = {
      slug: cleanSlug,
      title: title.trim(),
      subtitle: subtitle.trim(),
      logo_url: logoUrl.trim(),
      custom_domain: cleanDomain,
      node_ids: ticked,
      nodes: ticked,
      show_hardware: showHardware,
      show_matrix: showMatrix,
    }

    setSaving(true)
    try {
      if (isEdit) {
        await api(`/admin/status-pages/${initial.id}`, { method: "PUT", body: JSON.stringify(body) })
        toast.success(`分身状态页「${body.title}」已保存`)
      } else {
        await api("/admin/status-pages", { method: "POST", body: JSON.stringify(body) })
        toast.success(`分身状态页 /s/${cleanSlug} 已创建`)
      }
      onClose()
      onSaved()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle>{isEdit ? "编辑分身状态页" : "新建分身状态页"}</DialogTitle>
          <DialogDescription>
            为不同客户群、业务线或公开状态展示创建独立访问路径 <code>/s/&lt;slug&gt;</code> 与专属 RSS 订阅源。
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={submit} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="路径标识 (slug)" hint={`公开访问地址：/s/${slug.trim().toLowerCase() || "example"}`}>
              <Input
                autoFocus={!isEdit}
                maxLength={48}
                spellCheck={false}
                className="font-mono text-xs lowercase"
                value={slug}
                onChange={(e) => setSlug(e.target.value.toLowerCase())}
                placeholder="vip-asia"
              />
            </Field>
            <Field label="状态页标题">
              <Input
                maxLength={64}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="亚太专线服务状态"
              />
            </Field>
            <Field label="副标题说明（可选）">
              <Input
                maxLength={120}
                value={subtitle}
                onChange={(e) => setSubtitle(e.target.value)}
                placeholder="7×24 小时实时可用率与核心链路监控"
              />
            </Field>
            <Field label="自定义 Logo URL（可选）">
              <Input
                maxLength={256}
                spellCheck={false}
                value={logoUrl}
                onChange={(e) => setLogoUrl(e.target.value)}
                placeholder="https://example.com/logo.svg"
              />
            </Field>
            <Field
              label="自定义绑定域名 CNAME（可选）"
              hint="将该域名 CNAME 解析至 Hub 并配置反代后，根路径直接渲染此分身状态页"
              className="sm:col-span-2"
            >
              <Input
                maxLength={190}
                spellCheck={false}
                className="font-mono text-xs lowercase"
                value={customDomain}
                onChange={(e) => setCustomDomain(e.target.value)}
                placeholder="status.example.com"
              />
            </Field>
          </div>

          <section className="space-y-2.5">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-sm font-medium">包含的节点</span>
              <span className="tnum text-xs text-muted-foreground">
                已选 {ticked.length} / {nodes.length} 台
              </span>
            </div>
            <NodePicker nodes={nodes} chosen={chosen} onPick={pick} />
            <p className="text-xs text-muted-foreground">只有已开启公开显示的节点会出现在状态页。隐藏节点会保留关联。</p>
          </section>

          <div className="grid gap-3 sm:grid-cols-2">
            <OptionRow
              title="隐藏账单与硬件配置（纯客户视图）"
              hint="开启后在接口层彻底剥离价格、到期日、CPU 型号、系统内核、磁盘分区与容器明细"
              toggle
            >
              <Switch checked={!showHardware} onCheckedChange={(hide) => setShowHardware(!hide)} />
            </OptionRow>

            <OptionRow title="展示三网与服务拨测矩阵" hint="在该分身状态页展示关联节点的延迟与丢包矩阵" toggle>
              <Switch checked={showMatrix} onCheckedChange={setShowMatrix} />
            </OptionRow>
          </div>

          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "保存中…" : "保存状态页"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function IncidentDialog({
  initial,
  pages,
  onClose,
  onSaved,
}: {
  initial: Partial<IncidentItem>
  pages: StatusPageItem[]
  onClose: () => void
  onSaved: () => void
}) {
  const isEdit = typeof initial.id === "number"
  const [pageSlug, setPageSlug] = useState(initial.page_slug || ALL_PAGES_SENTINEL)
  const [title, setTitle] = useState(initial.title ?? "")
  const [severity, setSeverity] = useState<IncidentSeverity>(initial.severity ?? "warning")
  const [status, setStatus] = useState<IncidentStatus>(
    (initial.status as string | undefined) === "maintenance" ? "scheduled" : (initial.status ?? "investigating"),
  )
  const [body, setBody] = useState(initial.body ?? "")
  const [saving, setSaving] = useState(false)

  function appendTimestamp() {
    const now = new Date()
    const stamp = `[${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(
      now.getHours(),
    ).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}] `
    setBody((prev) => (prev.trim() ? `${prev.trimEnd()}\n${stamp}` : stamp))
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!title.trim()) return toast.error("请填写故障或维护公告标题")
    const payload = {
      page_slug: pageSlug === ALL_PAGES_SENTINEL ? "" : pageSlug,
      title: title.trim(),
      severity,
      status,
      body: body.trim(),
    }

    setSaving(true)
    try {
      if (isEdit) {
        await api(`/admin/incidents/${initial.id}`, { method: "PUT", body: JSON.stringify(payload) })
        toast.success("公告时间轴已更新")
      } else {
        await api("/admin/incidents", { method: "POST", body: JSON.stringify(payload) })
        toast.success("公告已发布")
      }
      onClose()
      onSaved()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl"
      >
        <DialogHeader>
          <DialogTitle>{isEdit ? "更新故障与维护公告" : "发布故障与维护公告"}</DialogTitle>
          <DialogDescription>
            公告将实时同步到对应的公开状态页横幅与时间轴，并写入状态页的 RSS 2.0 订阅源。
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={submit} className="space-y-4">
          <Field label="标题">
            <Input
              autoFocus={!isEdit}
              maxLength={100}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：香港核心机房上游国际海缆计划割接"
            />
          </Field>

          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="展示范围">
              <Select value={pageSlug} onValueChange={setPageSlug}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  <SelectItem value={ALL_PAGES_SENTINEL}>全局所有页面</SelectItem>
                  {pages.map((p) => (
                    <SelectItem key={p.slug} value={p.slug}>
                      /s/{p.slug} ({p.title})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>

            <Field label="影响等级">
              <Select value={severity} onValueChange={(v) => setSeverity(v as IncidentSeverity)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {(Object.keys(SEVERITY_META) as IncidentSeverity[]).map((k) => (
                    <SelectItem key={k} value={k}>
                      {SEVERITY_META[k].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>

            <Field label="当前进展状态">
              <Select value={status} onValueChange={(v) => setStatus(v as IncidentStatus)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {(Object.keys(STATUS_META) as IncidentStatus[]).map((k) => (
                    <SelectItem key={k} value={k}>
                      {STATUS_META[k].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>

          <Field
            label="时间轴进展记录"
            hint="建议每行一条带时间点的处理记录，清晰呈现排查与恢复过程"
            action={
              <button
                type="button"
                onClick={appendTimestamp}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                <Clock className="size-3" /> 插入当前时间
              </button>
            }
          >
            <textarea
              rows={5}
              className={`${TEXTAREA} text-xs`}
              placeholder="[12-01 21:00] 监控发现部分跨境链路延迟升高，正在切换备用路由…"
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </Field>

          <DialogFooter className="border-t pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "保存中…" : isEdit ? "保存进展" : "立即发布"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function StatusSubscribersFold() {
  const [subscribers, setSubscribers] = useState<StatusSubscriber[]>([])
  const [deleting, setDeleting] = useState<StatusSubscriber | null>(null)
  const [removing, setRemoving] = useState(false)

  const load = useCallback(() => {
    listStatusSubscribers()
      .then(setSubscribers)
      .catch(() => {})
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function confirmRemove() {
    if (!deleting) return
    setRemoving(true)
    try {
      await deleteStatusSubscriber(deleting.id)
      toast.success("已移除该访客故障订阅")
      setDeleting(null)
      load()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setRemoving(false)
    }
  }

  return (
    <AdvancedFold
      title="访客故障订阅列表"
      summary="查看并管理公开状态页访客登记的故障与维护公告 Webhook 订阅（目标地址在库内加密存储并脱敏展示）"
      badge={
        <Badge variant={subscribers.length > 0 ? "secondary" : "outline"} className="tnum font-normal">
          {subscribers.length} 个活跃订阅
        </Badge>
      }
      onOpen={load}
    >
      {subscribers.length > 0 ? (
        <div className="divide-y rounded-xl border bg-muted/15 px-3.5">
          {subscribers.map((sub) => (
            <div key={sub.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <BellRing className="size-3.5 shrink-0 text-muted-foreground" />
                  <Badge variant="secondary" className="font-mono text-[10px] font-normal">
                    {sub.page_slug ? `/s/${sub.page_slug}` : "全局状态页"}
                  </Badge>
                  <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal uppercase">
                    {sub.kind}
                  </Badge>
                  <code className="truncate font-mono text-foreground">{sub.target_mask}</code>
                </div>
                <div className="tnum text-muted-foreground">
                  订阅于 {new Date(sub.created_at * 1000).toLocaleString("zh-CN")}
                </div>
              </div>
              <Button
                size="icon"
                variant="ghost"
                title="移除此订阅"
                aria-label="移除此订阅"
                onClick={() => setDeleting(sub)}
              >
                <Trash2 className="size-3.5 text-destructive" />
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed py-6 text-center text-xs text-muted-foreground">
          暂无访客登记 Webhook 故障订阅。访客可在分身状态页自助订阅故障进展通知。
        </div>
      )}

      {deleting && (
        <ConfirmDialog
          title="移除该访客故障订阅？"
          description={`移除后发布或更新故障公告时将不再向 ${deleting.target_mask} 推送通知。`}
          confirmLabel="确认移除"
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={confirmRemove}
        />
      )}
    </AdvancedFold>
  )
}

export function StatusPages({ site }: { site: string }) {
  const { nodes } = useStaticNodes()
  const [section, setSection] = useState<"pages" | "incidents">("pages")
  const [pages, setPages] = useState<StatusPageItem[] | null>(null)
  const [incidents, setIncidents] = useState<IncidentItem[] | null>(null)

  const [editingPage, setEditingPage] = useState<Partial<StatusPageItem> | null>(null)
  const [deletingPage, setDeletingPage] = useState<StatusPageItem | null>(null)

  const [editingIncident, setEditingIncident] = useState<Partial<IncidentItem> | null>(null)
  const [deletingIncident, setDeletingIncident] = useState<IncidentItem | null>(null)
  const [busy, setBusy] = useState(false)

  const loadAll = useCallback(() => {
    api<{ pages?: StatusPageItem[]; status_pages?: StatusPageItem[] } | StatusPageItem[]>("/admin/status-pages")
      .then((res) => {
        const list = Array.isArray(res) ? res : (res.pages ?? res.status_pages ?? [])
        setPages(list)
      })
      .catch((e: Error) => {
        toast.error(e.message)
        setPages((prev) => prev ?? [])
      })

    api<{ incidents?: IncidentItem[] } | IncidentItem[]>("/admin/incidents")
      .then((res) => {
        const list = Array.isArray(res) ? res : (res.incidents ?? [])
        setIncidents(list)
      })
      .catch((e: Error) => {
        toast.error(e.message)
        setIncidents((prev) => prev ?? [])
      })
  }, [])

  useEffect(() => {
    loadAll()
  }, [loadAll])

  async function removePage() {
    if (!deletingPage) return
    setBusy(true)
    try {
      await api(`/admin/status-pages/${deletingPage.id}`, { method: "DELETE" })
      toast.success(`已删除状态页 /s/${deletingPage.slug}`)
      setDeletingPage(null)
      loadAll()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function resolveIncident(inc: IncidentItem) {
    setBusy(true)
    try {
      await api(`/admin/incidents/${inc.id}`, {
        method: "PUT",
        body: JSON.stringify({
          page_slug: inc.page_slug,
          title: inc.title,
          severity: inc.severity,
          status: "resolved",
          body: inc.body,
        }),
      })
      toast.success(`已将「${inc.title}」标记为已恢复`)
      loadAll()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function removeIncident() {
    if (!deletingIncident) return
    setBusy(true)
    try {
      await api(`/admin/incidents/${deletingIncident.id}`, { method: "DELETE" })
      toast.success("已删除公告记录")
      setDeletingIncident(null)
      loadAll()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const origin = site.replace(/\/$/, "")
  const activeIncidents = (incidents ?? []).filter((i) => i.status !== "resolved").length

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments
          label="状态页与公告切换"
          value={section}
          onPick={setSection}
          options={[
            {
              key: "pages",
              label: (
                <>
                  分身状态页{" "}
                  {pages && <span className="tnum ml-0.5 text-xs opacity-70">{pages.length}</span>}
                </>
              ),
            },
            {
              key: "incidents",
              label: (
                <>
                  故障与维护时间轴{" "}
                  {activeIncidents > 0 && (
                    <span className="tnum ml-1 rounded-full bg-near/20 px-1.5 py-0 text-[11px] text-near">
                      {activeIncidents} 进行中
                    </span>
                  )}
                </>
              ),
            },
          ]}
        />

        {section === "pages" ? (
          <Button
            onClick={() =>
              setEditingPage({
                slug: "",
                title: "",
                subtitle: "",
                logo_url: "",
                node_ids: [],
                show_hardware: false,
                show_matrix: true,
              })
            }
          >
            <Plus /> 新建分身状态页
          </Button>
        ) : (
          <Button
            onClick={() =>
              setEditingIncident({
                page_slug: "",
                title: "",
                severity: "warning",
                status: "investigating",
                body: "",
              })
            }
          >
            <Megaphone /> 发布故障 / 维护公告
          </Button>
        )}
      </div>

      {section === "pages" && (
        <div className="grid gap-3 sm:grid-cols-2">
          {(pages ?? []).map((p) => {
            const boundCount = pageNodesOf(p).length
            const rssUrl = `${origin}/api/status-pages/${p.slug}/rss.xml`
            return (
              <Card key={p.id} className="justify-between gap-4 p-5">
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Globe className="size-4 shrink-0 text-muted-foreground" />
                        <h3 className="truncate font-medium">{p.title}</h3>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="block truncate font-mono text-xs text-muted-foreground">/s/{p.slug}</code>
                        {p.custom_domain && (
                          <Badge variant="outline" className="font-mono text-[10px] font-normal">
                            CNAME: {p.custom_domain}
                          </Badge>
                        )}
                      </div>
                    </div>
                    <Badge variant={p.show_hardware ? "outline" : "secondary"} className="shrink-0 font-normal">
                      {p.show_hardware ? "含硬件详情" : "纯客户脱敏视图"}
                    </Badge>
                  </div>

                  {p.subtitle && <p className="text-xs leading-relaxed text-muted-foreground">{p.subtitle}</p>}

                  <div className="tnum flex flex-wrap items-center gap-2 pt-1 text-xs text-muted-foreground">
                    <span>绑定 {boundCount} 台节点</span>
                    <span>·</span>
                    <span>{p.show_matrix ? "显示延迟矩阵" : "隐藏延迟矩阵"}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                  <div className="flex items-center gap-1.5">
                    <Button size="xs" variant="outline" asChild>
                      <a href={`/s/${p.slug}`} target="_blank" rel="noreferrer">
                        <ExternalLink className="size-3" /> 打开状态页
                      </a>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      title={rssUrl}
                      onClick={() => copy(rssUrl, `已复制 /s/${p.slug} 的 RSS 订阅链接`)}
                    >
                      <Rss className="size-3" /> 复制 RSS
                    </Button>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button size="icon" variant="ghost" title="编辑状态页" onClick={() => setEditingPage(p)}>
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      title="删除状态页"
                      onClick={() => setDeletingPage(p)}
                    >
                      <Trash2 className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>
              </Card>
            )
          })}

          {pages && pages.length === 0 && (
            <Card className="col-span-full border-dashed py-12 text-center text-sm text-muted-foreground">
              还没有创建分身状态页。点击右上角「新建分身状态页」可生成 <code>/s/&lt;slug&gt;</code> 专属客户脱敏面板与 RSS 源。
            </Card>
          )}
        </div>
      )}

      {section === "incidents" && (
        <div className="space-y-3">
          {(incidents ?? []).map((inc) => {
            const sev = SEVERITY_META[inc.severity] ?? SEVERITY_META.info
            const st =
              STATUS_META[inc.status] ??
              ((inc.status as string) === "maintenance" ? STATUS_META.scheduled : STATUS_META.investigating)
            return (
              <Card key={inc.id} className="gap-3 p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline" className={`font-normal ${st.badgeClass}`}>
                        {st.label}
                      </Badge>
                      <Badge variant="outline" className={`font-normal ${sev.badgeClass}`}>
                        {sev.label}
                      </Badge>
                      <Badge variant="secondary" className="font-mono font-normal">
                        {inc.page_slug ? `/s/${inc.page_slug}` : "全局所有状态页"}
                      </Badge>
                      <h3 className="font-medium">{inc.title}</h3>
                    </div>
                    <div className="tnum text-xs text-muted-foreground">
                      发布于 {new Date(inc.created_at * 1000).toLocaleString("zh-CN")}
                      {inc.updated_at && inc.updated_at !== inc.created_at
                        ? ` · 更新于 ${new Date(inc.updated_at * 1000).toLocaleString("zh-CN")}`
                        : ""}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {inc.status !== "resolved" && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => resolveIncident(inc)}
                      >
                        <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" /> 标记已恢复
                      </Button>
                    )}
                    <Button size="icon" variant="ghost" title="编辑时间轴" onClick={() => setEditingIncident(inc)}>
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      title="删除公告"
                      onClick={() => setDeletingIncident(inc)}
                    >
                      <Trash2 className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>

                {inc.body && (
                  <pre className="rounded-lg border bg-muted/25 px-3.5 py-2.5 font-sans text-xs leading-relaxed whitespace-pre-wrap text-foreground/90">
                    {inc.body}
                  </pre>
                )}
              </Card>
            )
          })}

          {incidents && incidents.length === 0 && (
            <Card className="border-dashed py-12 text-center text-sm text-muted-foreground">
              暂无故障或计划维护公告记录。发生上游割接或故障时可在此发布实时进展时间轴。
            </Card>
          )}
        </div>
      )}

      <StatusSubscribersFold />

      {editingPage && (
        <StatusPageDialog
          initial={editingPage}
          nodes={nodes}
          onClose={() => setEditingPage(null)}
          onSaved={loadAll}
        />
      )}

      {deletingPage && (
        <ConfirmDialog
          title={`删除分身状态页「${deletingPage.title}」？`}
          description={`删除后公开路径 /s/${deletingPage.slug} 与对应的 RSS 订阅源将立即失效（不影响节点本身）。`}
          confirmLabel="删除状态页"
          busy={busy}
          onClose={() => setDeletingPage(null)}
          onConfirm={removePage}
        />
      )}

      {editingIncident && (
        <IncidentDialog
          initial={editingIncident}
          pages={pages ?? []}
          onClose={() => setEditingIncident(null)}
          onSaved={loadAll}
        />
      )}

      {deletingIncident && (
        <ConfirmDialog
          title={`删除公告「${deletingIncident.title}」？`}
          description="该条故障/维护时间轴记录将从状态页与 RSS 中永久移除。"
          confirmLabel="确认删除"
          busy={busy}
          onClose={() => setDeletingIncident(null)}
          onConfirm={removeIncident}
        />
      )}
    </div>
  )
}
