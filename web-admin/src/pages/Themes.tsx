import { useCallback, useEffect, useRef, useState } from "react"
import { Download, Palette, RefreshCw, SlidersHorizontal, Trash2, Upload } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog, Help } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { api, configFields, upload } from "@/lib/api"
import { type ThemeItem, ThemeSettingsDialog } from "@/pages/themes/ThemeSettingsDialog"

export function Themes() {
  const [list, setList] = useState<ThemeItem[] | null>(null)
  const [busyTag, setBusyTag] = useState("")
  const [pendingDelete, setPendingDelete] = useState<ThemeItem | null>(null)
  const [previewItem, setPreviewItem] = useState<ThemeItem | null>(null)
  const [activeConfig, setActiveConfig] = useState<{ theme: ThemeItem; saved: Record<string, unknown> } | null>(null)
  const [repoInput, setRepoInput] = useState("")
  const tarInputRef = useRef<HTMLInputElement>(null)

  const refresh = useCallback(() => {
    api<{ themes: ThemeItem[] }>("/themes")
      .then((res) => setList(res.themes))
      .catch((err: Error) => {
        toast.error(err.message)
        setList((prev) => prev ?? [])
      })
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  async function activateTheme(short: string) {
    try {
      await api("/settings", { method: "PUT", body: JSON.stringify({ theme: short }) })
      setList((prev) => prev?.map((item) => ({ ...item, selected: item.short === short })) ?? prev)
      toast.success("主题已切换")
    } catch (err) {
      toast.error((err as Error).message)
    }
  }

  async function installPackage(mode: "upload" | "github", runner: () => Promise<{ theme: ThemeItem }>) {
    setBusyTag(mode)
    try {
      const { theme } = await runner()
      toast.success(`已安装 ${theme.name} ${theme.version}`)
      if (mode === "github") setRepoInput("")
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusyTag("")
    }
  }

  async function upgradeTheme(item: ThemeItem) {
    setBusyTag(`update:${item.short}`)
    try {
      const res = await api<{ updated: boolean; version: string }>(`/themes/${item.short}/update`, { method: "POST" })
      toast.success(res.updated ? `${item.name} 已更新到 ${res.version}` : `${item.name} 已是最新版本 ${res.version}`)
      if (res.updated) refresh()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusyTag("")
    }
  }

  async function openSettings(item: ThemeItem) {
    try {
      const saved = await api<Record<string, unknown>>(`/themes/${item.short}/config`)
      setActiveConfig({ theme: item, saved })
    } catch (err) {
      toast.error((err as Error).message)
    }
  }

  async function removeTheme(item: ThemeItem) {
    setBusyTag("delete")
    try {
      await api(`/themes/${item.short}`, { method: "DELETE" })
      toast.success(`已删除 ${item.name}`)
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusyTag("")
      setPendingDelete(null)
    }
  }

  if (!list) return null

  const canPullGithub = (item: ThemeItem) => !item.builtin && item.url.startsWith("https://github.com/")

  return (
    <div className="space-y-4">
      <Card className="gap-4 p-5">
        <div>
          <div className="flex items-center gap-1.5">
            <h3 className="text-sm font-medium">安装主题</h3>
            <Help width="max-w-64 min-[480px]:max-w-112">
              <p>
                填主题的 GitHub 仓库地址，例如{" "}
                <span className="whitespace-nowrap">https://github.com/GSDPGIT/rustprobe</span> 或第三方主题仓库。
              </p>
              <p>仓库首页、Releases 页的地址都可以，总是安装最新的 release。</p>
              <p>也可以上传 release 里的 theme.tar.gz，不要选 Source code。</p>
              <p>两种方式都是同名主题整体替换。</p>
              <p>
                主题的 url 指向 GitHub 仓库时，卡片上的 <RefreshCw className="inline size-3" /> 检查更新，版本没变就不下载。
              </p>
            </Help>
            <Button size="sm" variant="ghost" className="-my-1 -mr-2.5 ml-auto h-7" asChild>
              <a href="https://rustprobe.com/themes" target="_blank" rel="noreferrer">
                <Palette /> 浏览主题
              </a>
            </Button>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">主题代码在访客浏览器中执行，请只安装可信来源。</p>
        </div>

        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            installPackage("github", () =>
              api("/theme-install", { method: "POST", body: JSON.stringify({ url: repoInput.trim() }) }),
            )
          }}
        >
          <Input
            value={repoInput}
            onChange={(e) => setRepoInput(e.target.value)}
            disabled={Boolean(busyTag)}
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="主题 GitHub 仓库地址"
            aria-label="主题 GitHub 仓库地址"
            className="h-8 flex-1 basis-60"
          />
          <Button size="sm" type="submit" disabled={Boolean(busyTag) || !repoInput.trim()}>
            <Download /> {busyTag === "github" ? "安装中…" : "从 GitHub 安装"}
          </Button>
          <Button size="sm" type="button" variant="outline" disabled={Boolean(busyTag)} onClick={() => tarInputRef.current?.click()}>
            <Upload /> {busyTag === "upload" ? "安装中…" : "上传主题包"}
          </Button>
          <input
            ref={tarInputRef}
            type="file"
            accept=".gz,.tgz,application/gzip"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ""
              if (file) installPackage("upload", () => upload<{ theme: ThemeItem }>("/themes", file))
            }}
          />
        </form>
      </Card>

      <div className="grid items-start gap-3 sm:grid-cols-2">
        {list.map((item) => {
          const validSource = item.url && /^https?:\/\//i.test(item.url.trim())
          return (
            <Card key={item.short} className="gap-4 p-5 wrap-anywhere">
              {item.preview && (
                <button type="button" title="查看完整预览图" className="cursor-zoom-in" onClick={() => setPreviewItem(item)}>
                  <img
                    src={`/api/themes/${item.short}/preview`}
                    alt={`${item.name} 预览图`}
                    className="aspect-video w-full rounded-md border object-cover object-top"
                  />
                </button>
              )}

              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <h3 className="font-medium">{item.name}</h3>
                    {item.selected && <Badge>当前</Badge>}
                    {item.builtin && (
                      <Badge variant="secondary" className="font-normal">
                        内置
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">{item.description}</p>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="sm"
                    variant={item.selected ? "secondary" : "default"}
                    disabled={item.selected}
                    onClick={() => activateTheme(item.short)}
                  >
                    {item.selected ? "使用中" : "使用"}
                  </Button>
                  {configFields(item.config).length > 0 && (
                    <Button size="icon" variant="ghost" title="主题设置" aria-label="主题设置" onClick={() => openSettings(item)}>
                      <SlidersHorizontal />
                    </Button>
                  )}
                  {canPullGithub(item) && (
                    <Button
                      size="icon"
                      variant="ghost"
                      title="从 GitHub 更新"
                      aria-label="从 GitHub 更新"
                      disabled={Boolean(busyTag)}
                      onClick={() => upgradeTheme(item)}
                    >
                      <RefreshCw className={busyTag === `update:${item.short}` ? "animate-spin" : ""} />
                    </Button>
                  )}
                  {!item.builtin && (
                    <Button
                      size="icon"
                      variant="ghost"
                      title="删除主题"
                      aria-label="删除主题"
                      disabled={Boolean(busyTag)}
                      onClick={() => setPendingDelete(item)}
                    >
                      <Trash2 />
                    </Button>
                  )}
                </div>
              </div>

              <p className="tnum text-xs text-muted-foreground">
                {item.author} · {item.version}
                {validSource && (
                  <>
                    {" · "}
                    <a className="hover:underline" href={item.url.trim()} target="_blank" rel="noreferrer">
                      源码
                    </a>
                  </>
                )}
              </p>
            </Card>
          )
        })}
      </div>

      {previewItem && (
        <Dialog open onOpenChange={(open) => !open && setPreviewItem(null)}>
          <DialogContent className="sm:max-w-4xl">
            <DialogHeader>
              <DialogTitle>{previewItem.name} 预览图</DialogTitle>
              <DialogDescription>
                {previewItem.author} · {previewItem.version}
              </DialogDescription>
            </DialogHeader>
            <img
              src={`/api/themes/${previewItem.short}/preview`}
              alt={`${previewItem.name} 预览图`}
              className="max-h-[80vh] w-full rounded-md border object-contain"
            />
          </DialogContent>
        </Dialog>
      )}

      {activeConfig && (
        <ThemeSettingsDialog theme={activeConfig.theme} saved={activeConfig.saved} onClose={() => setActiveConfig(null)} />
      )}

      {pendingDelete && (
        <ConfirmDialog
          title={`删除 ${pendingDelete.name}？`}
          description={
            pendingDelete.short === "default"
              ? "装上的这份会从磁盘上删掉，公开页回到 hub 内置的那份默认主题。"
              : pendingDelete.selected
                ? "这是当前使用的主题，删除后公开页会回到内置的默认主题。"
                : "主题目录会从磁盘上删掉，重新上传主题包可以装回来。"
          }
          confirmLabel="删除"
          busy={Boolean(busyTag)}
          onClose={() => setPendingDelete(null)}
          onConfirm={() => removeTheme(pendingDelete)}
        />
      )}
    </div>
  )
}
