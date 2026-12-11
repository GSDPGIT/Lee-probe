import { useCallback, useEffect, useState } from "react"
import { CheckCircle2, ExternalLink, Globe, Megaphone, Pencil, Plus, Rss, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog, copy, Segments } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { api, type IncidentItem, type StatusPageItem, useStaticNodes } from "@/lib/api"
import { formatTs, StatusTag } from "@/pages/shared/PagePrimitives"
import {
  extractPageNodeIds,
  IncidentModal,
  SEVERITY_INFO,
  STATUS_INFO,
  StatusPageModal,
  StatusSubscribersFold,
} from "@/pages/status/StatusDialogs"

const BLANK_PAGE: Partial<StatusPageItem> = {
  slug: "",
  title: "",
  subtitle: "",
  logo_url: "",
  node_ids: [],
  show_hardware: false,
  show_matrix: true,
}

const BLANK_INCIDENT: Partial<IncidentItem> = {
  page_slug: "",
  title: "",
  severity: "warning",
  status: "investigating",
  body: "",
}

export function StatusPages({ site }: { site: string }) {
  const { nodes } = useStaticNodes()
  const [tab, setTab] = useState<"pages" | "incidents">("pages")
  const [pages, setPages] = useState<StatusPageItem[] | null>(null)
  const [incidents, setIncidents] = useState<IncidentItem[] | null>(null)
  const [pageDraft, setPageDraft] = useState<Partial<StatusPageItem> | null>(null)
  const [pageToDelete, setPageToDelete] = useState<StatusPageItem | null>(null)
  const [incidentDraft, setIncidentDraft] = useState<Partial<IncidentItem> | null>(null)
  const [incidentToDelete, setIncidentToDelete] = useState<IncidentItem | null>(null)
  const [busy, setBusy] = useState(false)

  const refreshAll = useCallback(() => {
    api<{ pages?: StatusPageItem[]; status_pages?: StatusPageItem[] } | StatusPageItem[]>("/admin/status-pages")
      .then((res) => setPages(Array.isArray(res) ? res : res.pages ?? res.status_pages ?? []))
      .catch((err: Error) => {
        toast.error(err.message)
        setPages((prev) => prev ?? [])
      })

    api<{ incidents?: IncidentItem[] } | IncidentItem[]>("/admin/incidents")
      .then((res) => setIncidents(Array.isArray(res) ? res : res.incidents ?? []))
      .catch((err: Error) => {
        toast.error(err.message)
        setIncidents((prev) => prev ?? [])
      })
  }, [])

  useEffect(() => {
    refreshAll()
  }, [refreshAll])

  async function deletePage() {
    if (!pageToDelete) return
    setBusy(true)
    try {
      await api(`/admin/status-pages/${pageToDelete.id}`, { method: "DELETE" })
      toast.success(`已删除状态页 /s/${pageToDelete.slug}`)
      setPageToDelete(null)
      refreshAll()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function markResolved(item: IncidentItem) {
    setBusy(true)
    try {
      await api(`/admin/incidents/${item.id}`, {
        method: "PUT",
        body: JSON.stringify({
          page_slug: item.page_slug,
          title: item.title,
          severity: item.severity,
          status: "resolved",
          body: item.body,
        }),
      })
      toast.success(`已将「${item.title}」标记为已恢复`)
      refreshAll()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function deleteIncident() {
    if (!incidentToDelete) return
    setBusy(true)
    try {
      await api(`/admin/incidents/${incidentToDelete.id}`, { method: "DELETE" })
      toast.success("已删除公告记录")
      setIncidentToDelete(null)
      refreshAll()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const baseOrigin = site.replace(/\/$/, "")
  const ongoingCount = (incidents ?? []).filter((item) => item.status !== "resolved").length

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments
          label="状态页与公告切换"
          value={tab}
          onPick={setTab}
          options={[
            {
              key: "pages",
              label: (
                <>
                  分身状态页 {pages && <span className="tnum ml-0.5 text-xs opacity-70">{pages.length}</span>}
                </>
              ),
            },
            {
              key: "incidents",
              label: (
                <>
                  故障与维护时间轴{" "}
                  {ongoingCount > 0 && (
                    <span className="tnum ml-1 rounded-full bg-near/20 px-1.5 py-0 text-[11px] text-near">
                      {ongoingCount} 进行中
                    </span>
                  )}
                </>
              ),
            },
          ]}
        />

        {tab === "pages" ? (
          <Button onClick={() => setPageDraft(BLANK_PAGE)}>
            <Plus /> 新建分身状态页
          </Button>
        ) : (
          <Button onClick={() => setIncidentDraft(BLANK_INCIDENT)}>
            <Megaphone /> 发布故障 / 维护公告
          </Button>
        )}
      </div>

      {tab === "pages" && (
        <div className="grid gap-3 sm:grid-cols-2">
          {(pages ?? []).map((item) => {
            const nodeCount = extractPageNodeIds(item).length
            const feedUrl = `${baseOrigin}/api/status-pages/${item.slug}/rss.xml`
            return (
              <Card key={item.id} className="justify-between gap-4 p-5">
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Globe className="size-4 shrink-0 text-muted-foreground" />
                        <h3 className="truncate font-medium">{item.title}</h3>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="block truncate font-mono text-xs text-muted-foreground">/s/{item.slug}</code>
                        {item.custom_domain && (
                          <Badge variant="outline" className="font-mono text-[10px] font-normal">
                            CNAME: {item.custom_domain}
                          </Badge>
                        )}
                      </div>
                    </div>
                    <Badge variant={item.show_hardware ? "outline" : "secondary"} className="shrink-0 font-normal">
                      {item.show_hardware ? "含硬件详情" : "纯客户脱敏视图"}
                    </Badge>
                  </div>

                  {item.subtitle && <p className="text-xs leading-relaxed text-muted-foreground">{item.subtitle}</p>}

                  <div className="tnum flex flex-wrap items-center gap-2 pt-1 text-xs text-muted-foreground">
                    <span>绑定 {nodeCount} 台节点</span>
                    <span>·</span>
                    <span>{item.show_matrix ? "显示延迟矩阵" : "隐藏延迟矩阵"}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                  <div className="flex items-center gap-1.5">
                    <Button size="xs" variant="outline" asChild>
                      <a href={`/s/${item.slug}`} target="_blank" rel="noreferrer">
                        <ExternalLink className="size-3" /> 打开状态页
                      </a>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      title={feedUrl}
                      onClick={() => copy(feedUrl, `已复制 /s/${item.slug} 的 RSS 订阅链接`)}
                    >
                      <Rss className="size-3" /> 复制 RSS
                    </Button>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button size="icon" variant="ghost" title="编辑状态页" onClick={() => setPageDraft(item)}>
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" title="删除状态页" onClick={() => setPageToDelete(item)}>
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

      {tab === "incidents" && (
        <div className="space-y-3">
          {(incidents ?? []).map((item) => {
            const sev = SEVERITY_INFO[item.severity] ?? SEVERITY_INFO.info
            const st =
              STATUS_INFO[item.status] ??
              ((item.status as string) === "maintenance" ? STATUS_INFO.scheduled : STATUS_INFO.investigating)
            return (
              <Card key={item.id} className="gap-3 p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusTag tone={st.tone}>{st.label}</StatusTag>
                      <StatusTag tone={sev.tone}>{sev.label}</StatusTag>
                      <Badge variant="secondary" className="font-mono font-normal">
                        {item.page_slug ? `/s/${item.page_slug}` : "全局所有状态页"}
                      </Badge>
                      <h3 className="font-medium">{item.title}</h3>
                    </div>
                    <div className="tnum text-xs text-muted-foreground">
                      发布于 {formatTs(item.created_at)}
                      {item.updated_at && item.updated_at !== item.created_at ? ` · 更新于 ${formatTs(item.updated_at)}` : ""}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {item.status !== "resolved" && (
                      <Button size="xs" variant="outline" disabled={busy} onClick={() => markResolved(item)}>
                        <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" /> 标记已恢复
                      </Button>
                    )}
                    <Button size="icon" variant="ghost" title="编辑时间轴" onClick={() => setIncidentDraft(item)}>
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" title="删除公告" onClick={() => setIncidentToDelete(item)}>
                      <Trash2 className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>

                {item.body && (
                  <pre className="rounded-lg border bg-muted/25 px-3.5 py-2.5 font-sans text-xs leading-relaxed whitespace-pre-wrap text-foreground/90">
                    {item.body}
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

      {pageDraft && (
        <StatusPageModal initial={pageDraft} nodes={nodes} onClose={() => setPageDraft(null)} onSaved={refreshAll} />
      )}
      {pageToDelete && (
        <ConfirmDialog
          title={`删除分身状态页「${pageToDelete.title}」？`}
          description={`删除后公开路径 /s/${pageToDelete.slug} 与对应的 RSS 订阅源将立即失效（不影响节点本身）。`}
          confirmLabel="删除状态页"
          busy={busy}
          onClose={() => setPageToDelete(null)}
          onConfirm={deletePage}
        />
      )}
      {incidentDraft && (
        <IncidentModal
          initial={incidentDraft}
          pages={pages ?? []}
          onClose={() => setIncidentDraft(null)}
          onSaved={refreshAll}
        />
      )}
      {incidentToDelete && (
        <ConfirmDialog
          title={`删除公告「${incidentToDelete.title}」？`}
          description="该条故障/维护时间轴记录将从状态页与 RSS 中永久移除。"
          confirmLabel="确认删除"
          busy={busy}
          onClose={() => setIncidentToDelete(null)}
          onConfirm={deleteIncident}
        />
      )}
    </div>
  )
}
