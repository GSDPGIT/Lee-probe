import { useCallback, useEffect, useState } from "react"
import { ChevronRight, Copy } from "lucide-react"
import { toast } from "sonner"

import { copy, OptionRow } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Switch } from "@/components/ui/switch"
import { api, behind, type Node, outdatedAgents } from "@/lib/api"
import { type CommandPlatform, upgradeCommand } from "@/lib/commands"
import { CommandPanel } from "@/pages/shared/PagePrimitives"

export type Versions = { hub: string; hub_latest: string; agent_latest: string; notice: boolean }

const REPO_HOME = "https://github.com/GSDPGIT/rustprobe"
const tagLink = (ver: string) => `${REPO_HOME}/releases/tag/v${ver}`

const UPGRADE_PLATFORMS: { key: CommandPlatform; label: string }[] = [
  { key: "unix", label: "Linux / macOS / BSD" },
  { key: "windows", label: "Windows" },
]

const UPGRADE_HINT: Record<CommandPlatform, string> = {
  unix: "以 root 在每台机器上执行一次（支持 systemd / OpenRC / procd / launchd / rc.d）。",
  windows: "在管理员 PowerShell 执行一次。不含凭证，沿用已有设置。",
}

export function useVersions(enabled = true) {
  const [versions, setVersions] = useState<Versions | null>(null)
  const reload = useCallback(() => {
    api<Versions>("/version")
      .then(setVersions)
      .catch(() => {})
  }, [])
  useEffect(() => {
    if (enabled) reload()
  }, [enabled, reload])
  return { versions, reload }
}

function groupNodesByVersion(list: Node[]): [string, Node[]][] {
  const buckets = new Map<string, Node[]>()
  for (const item of list) {
    const arr = buckets.get(item.agent_version) ?? []
    arr.push(item)
    buckets.set(item.agent_version, arr)
  }
  return Array.from(buckets.entries()).sort(([va], [vb]) =>
    va.localeCompare(vb, undefined, { numeric: true }),
  )
}

function ReleaseStatus({ current, latest }: { current: string; latest: string }) {
  if (!behind(current, latest)) {
    return (
      <span className="tnum text-xs text-muted-foreground">
        {latest ? `已是最新 v${current}` : `当前 v${current}`}
      </span>
    )
  }
  return (
    <span className="tnum text-xs text-muted-foreground">
      v{current}
      <span className="px-0.5">→</span>
      <span className="ml-0.5 font-medium text-foreground">v{latest}</span>
    </span>
  )
}

export function Update({
  versions,
  reload,
  nodes,
  site,
  refusal,
}: {
  versions: Versions | null
  reload: () => void
  nodes: Node[]
  site: string
  refusal: string
}) {
  const [updatingNotice, setUpdatingNotice] = useState(false)
  const [platform, setPlatform] = useState<CommandPlatform>("unix")

  if (!versions) return null

  const reported = nodes.filter((n) => Boolean(n.agent_version))
  const unjoined = nodes.length - reported.length
  const stale = outdatedAgents(nodes, versions.agent_latest)
  const offlineStale = stale.filter((n) => !n.online).length
  const onlineStale = stale.length - offlineStale
  const freshCount = Math.max(0, reported.length - stale.length)
  const freshPercent = reported.length ? Math.round((freshCount / reported.length) * 100) : 100
  const script = refusal ? "" : upgradeCommand(site, platform)
  const githubOffline = !versions.hub_latest && !versions.agent_latest
  const hubBehind = behind(versions.hub, versions.hub_latest)

  async function toggleNotice(checked: boolean) {
    setUpdatingNotice(true)
    try {
      await api("/settings", {
        method: "PUT",
        body: JSON.stringify({ update_notice: checked ? "on" : "off" }),
      })
      reload()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setUpdatingNotice(false)
    }
  }

  return (
    <div className="space-y-4">
      {githubOffline && (
        <Card className="p-5">
          <p className="text-sm text-muted-foreground">
            查不到最新版本：这台 hub 连不上 api.github.com。GitHub 代理不作用于这一项。
          </p>
        </Card>
      )}

      <Card className="gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">hub</h3>
          <div className="flex items-center gap-3">
            <ReleaseStatus current={versions.hub} latest={versions.hub_latest} />
            {hubBehind && (
              <Button size="sm" variant="ghost" asChild>
                <a href={tagLink(versions.hub_latest)} target="_blank" rel="noreferrer">
                  发布说明
                </a>
              </Button>
            )}
          </div>
        </div>
      </Card>

      <Card className="gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">agent</h3>
          <span className="tnum text-xs text-muted-foreground">
            {!versions.agent_latest ? (
              "查不到版本"
            ) : stale.length > 0 ? (
              <>
                最新 v{versions.agent_latest} ·{" "}
                <span className="font-medium text-foreground">{stale.length} 台待升级</span>
              </>
            ) : (
              `全部已是最新 v${versions.agent_latest}`
            )}
          </span>
        </div>

        {versions.agent_latest && reported.length > 0 && (
          <div className="space-y-1.5">
            <div className="tnum flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                升级进度：
                <strong className="font-medium text-foreground">
                  {freshCount}/{reported.length}
                </strong>{" "}
                台已最新 ({freshPercent}%){unjoined > 0 ? ` · ${unjoined} 台未接入` : ""}
              </span>
              {stale.length > 0 && (
                <span>
                  在线待升 {onlineStale} 台{offlineStale > 0 ? ` · 离线 ${offlineStale} 台` : ""}
                </span>
              )}
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                style={{ width: `${freshPercent}%` }}
              />
            </div>
            {stale.length > 0 && (
              <p className="text-[11px] text-muted-foreground">
                升级至最新版 agent 后可解锁{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px]">reprobe</code>{" "}
                立即重测与 Ed25519 签名远程自升级能力。
              </p>
            )}
          </div>
        )}

        {(stale.length > 0 || !versions.agent_latest) && (
          <>
            {script ? (
              <CommandPanel
                platform={platform}
                onPlatformChange={setPlatform}
                platformLabel="升级脚本平台"
                platformOptions={UPGRADE_PLATFORMS}
                hint={UPGRADE_HINT[platform]}
                command={script}
                actions={
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="secondary" onClick={() => copy(script)}>
                      <Copy className="size-4" /> 复制命令
                    </Button>
                    {versions.agent_latest && (
                      <Button size="sm" variant="ghost" asChild>
                        <a href={tagLink(versions.agent_latest)} target="_blank" rel="noreferrer">
                          发布说明
                        </a>
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" asChild>
                      <a href={`${REPO_HOME}#readme`} target="_blank" rel="noreferrer">
                        查看升级文档
                      </a>
                    </Button>
                  </div>
                }
              />
            ) : (
              <p className="text-xs text-muted-foreground">{refusal}</p>
            )}

            {stale.length > 0 && (
              <details className="group border-t pt-3">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-md text-xs text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
                  <span className="flex items-center gap-1.5">
                    <ChevronRight className="size-4 transition-transform group-open:rotate-90" />
                    待升级的节点
                  </span>
                  {offlineStale > 0 && <span className="tnum">其中 {offlineStale} 台离线</span>}
                </summary>
                <div className="mt-3 max-h-60 space-y-3 overflow-auto">
                  {groupNodesByVersion(stale).map(([ver, bucket]) => (
                    <div key={ver} className="space-y-1.5">
                      <div className="tnum text-xs text-muted-foreground">
                        v{ver} · {bucket.length} 台
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {bucket.map((item) => (
                          <Badge
                            key={item.id}
                            variant="secondary"
                            className={`font-normal ${item.online ? "" : "opacity-50"}`}
                            title={item.online ? undefined : "离线"}
                          >
                            {item.name}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </>
        )}
      </Card>

      <OptionRow
        title="更新提醒"
        hint="有新版本时在导航的「更新」旁显示小圆点。关闭只是不再显示圆点，这一页照常检查"
        toggle
      >
        <Switch checked={versions.notice} disabled={updatingNotice} onCheckedChange={toggleNotice} />
      </OptionRow>
    </div>
  )
}
