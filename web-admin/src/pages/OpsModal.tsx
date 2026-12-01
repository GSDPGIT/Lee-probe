import { useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowDownUp,
  ArrowUpCircle,
  KeyRound,
  Lock,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Upload,
} from "lucide-react"
import { toast } from "sonner"

import { Field, Segments, TEXTAREA } from "@/components/common"
import { nameText } from "@/components/pickers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { api, type Node, type OpsBatchItemResult, type OpsExecResponse, type OpsPort, type OpsProcess } from "@/lib/api"
import {
  clearSessionPrivateKey,
  importEd25519PrivateKey,
  type LoadedAdminKey,
  normalizePubkeyHex,
  readSessionPrivateKey,
  saveSessionPrivateKey,
  signOpsAction,
} from "@/lib/ed25519"
import { bytes } from "@/lib/format"
import { useSettings } from "@/lib/settings"

function useAdminSigningKey() {
  const [key, setKey] = useState<LoadedAdminKey | null>(null)
  const [rawInput, setRawInput] = useState("")
  const [unlocking, setUnlocking] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const cached = readSessionPrivateKey()
    if (!cached) return
    let alive = true
    importEd25519PrivateKey(cached)
      .then((loaded) => alive && setKey(loaded))
      .catch(() => clearSessionPrivateKey())
    return () => {
      alive = false
    }
  }, [])

  async function unlock(text: string) {
    setUnlocking(true)
    try {
      const loaded = await importEd25519PrivateKey(text)
      saveSessionPrivateKey(loaded.pem)
      setKey(loaded)
      setRawInput("")
      toast.success("Ed25519 私钥已在浏览器本地解锁（仅存当前标签页会话）")
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setUnlocking(false)
    }
  }

  function lock() {
    clearSessionPrivateKey()
    setKey(null)
    toast("已从当前标签页内存清除私钥")
  }

  return { key, rawInput, setRawInput, unlocking, unlock, lock, fileRef }
}

function KeyStatusBanner({
  signer,
  sitePubkey,
}: {
  signer: ReturnType<typeof useAdminSigningKey>
  sitePubkey: string
}) {
  const expectedHex = useMemo(() => {
    try {
      return sitePubkey ? normalizePubkeyHex(sitePubkey) : ""
    } catch {
      return ""
    }
  }, [sitePubkey])

  const mismatch = !!(signer.key && expectedHex && signer.key.pubkeyHex !== expectedHex)

  if (signer.key) {
    const fp = `${signer.key.pubkeyHex.slice(0, 8)}…${signer.key.pubkeyHex.slice(-8)}`
    return (
      <div className="space-y-2 rounded-xl border bg-muted/25 p-3.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span className="font-medium">零信任私钥已就绪（纯浏览器本地签名，永不上传 Hub）</span>
            <code className="tnum rounded border bg-background px-1.5 py-0.5 font-mono text-[11px]">{fp}</code>
          </div>
          <Button type="button" size="xs" variant="ghost" onClick={signer.lock}>
            <Lock className="size-3" /> 清除会话私钥
          </Button>
        </div>
        {mismatch && (
          <p className="flex items-center gap-1.5 rounded-md bg-near/15 px-2.5 py-1.5 text-near">
            <ShieldAlert className="size-3.5 shrink-0" />
            当前解锁私钥对应的公钥与「设置」页保存的 ops_pubkey 不一致，若目标节点绑定的是站点公钥，验签将被拒绝。
          </p>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-3 rounded-xl border bg-muted/25 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-medium">
          <KeyRound className="size-4 text-muted-foreground" />
          <span>请先在浏览器本地加载管理员 Ed25519 私钥</span>
        </div>
        <Button type="button" size="xs" variant="outline" onClick={() => signer.fileRef.current?.click()}>
          <Upload className="size-3" /> 选择 .pem 私钥文件
        </Button>
        <input
          ref={signer.fileRef}
          type="file"
          accept=".pem,.key,.txt"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ""
            if (!file) return
            const reader = new FileReader()
            reader.onload = () => signer.unlock(String(reader.result ?? ""))
            reader.readAsText(file)
          }}
        />
      </div>
      <textarea
        rows={3}
        className={`${TEXTAREA} bg-background`}
        placeholder="粘贴 -----BEGIN PRIVATE KEY----- PEM 文本（或 64 位十六进制私钥种子），仅缓存在当前浏览器 sessionStorage 中，绝不发送至服务器…"
        value={signer.rawInput}
        onChange={(e) => signer.setRawInput(e.target.value)}
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-muted-foreground">
          还没有密钥？前往「设置 → 零信任运维公钥」可一键在本地生成密钥对。
        </span>
        <Button
          type="button"
          size="sm"
          disabled={signer.unlocking || !signer.rawInput.trim()}
          onClick={() => signer.unlock(signer.rawInput)}
        >
          {signer.unlocking ? "解析中…" : "本地解锁私钥"}
        </Button>
      </div>
    </div>
  )
}

type OpsTab = "inspect" | "restart" | "upgrade"
type ProcSort = "cpu" | "mem" | "pid" | "name"

const UNIT_NAME_RE = /^[A-Za-z0-9._@-]+$/

export function OpsModal({ node, onClose }: { node: Node; onClose: () => void }) {
  const { s } = useSettings(true)
  const sitePubkey = String(s?.ops_pubkey ?? "")
  const signer = useAdminSigningKey()

  const [tab, setTab] = useState<OpsTab>("inspect")
  const [busy, setBusy] = useState(false)
  const [opsError, setOpsError] = useState("")

  // inspect_top state
  const [processes, setProcesses] = useState<OpsProcess[] | null>(null)
  const [ports, setPorts] = useState<OpsPort[] | null>(null)
  const [procSort, setProcSort] = useState<ProcSort>("cpu")
  const [portFilter, setPortFilter] = useState("")

  // restart_unit state
  const isWin = /windows/i.test(node.os)
  const [unitKind, setUnitKind] = useState<"docker" | "systemd" | "win_svc">(isWin ? "win_svc" : "systemd")
  const [unitName, setUnitName] = useState("")
  const [resultMsg, setResultMsg] = useState("")

  const quickTargets = useMemo(() => {
    const items: { kind: "docker" | "systemd" | "win_svc"; name: string; label: string }[] = []
    for (const c of node.metrics?.containers ?? []) {
      if (UNIT_NAME_RE.test(c.name)) {
        items.push({ kind: "docker", name: c.name, label: `docker:${c.name}` })
      }
    }
    for (const sv of node.metrics?.services ?? []) {
      if ((sv.kind === "systemd" || sv.kind === "win_svc") && UNIT_NAME_RE.test(sv.name)) {
        items.push({ kind: sv.kind, name: sv.name, label: `${sv.kind}:${sv.name}` })
      }
    }
    return items
  }, [node.metrics?.containers, node.metrics?.services])

  const sortedProcs = useMemo(() => {
    if (!processes) return []
    return [...processes].sort((a, b) => {
      if (procSort === "cpu") return b.cpu - a.cpu || b.mem - a.mem
      if (procSort === "mem") return b.mem - a.mem || b.cpu - a.cpu
      if (procSort === "pid") return a.pid - b.pid
      return a.name.localeCompare(b.name)
    })
  }, [processes, procSort])

  const filteredPorts = useMemo(() => {
    if (!ports) return []
    const q = portFilter.trim().toLowerCase()
    if (!q) return ports
    return ports.filter((p) => `${p.proto} ${p.local} ${p.pid} ${p.name}`.toLowerCase().includes(q))
  }, [ports, portFilter])

  async function execSigned(action: "inspect_top" | "restart_unit" | "upgrade_agent", target = "") {
    if (!signer.key) return toast.error("请先解锁本地 Ed25519 私钥")
    setBusy(true)
    setOpsError("")
    setResultMsg("")
    try {
      const { envelope } = await signOpsAction(signer.key, action, target)
      const res = await api<OpsExecResponse>(`/nodes/${node.id}/ops`, {
        method: "POST",
        body: JSON.stringify(envelope),
      })
      if (!res.ok) {
        setOpsError(res.error || "节点拒绝执行该运维指令")
        return
      }
      if (action === "inspect_top") {
        setProcesses(res.data?.processes ?? [])
        setPorts(res.data?.ports ?? [])
        toast.success("已获取实时 Top 15 进程与监听端口快照")
      } else if (action === "restart_unit") {
        const msg = res.data?.message || `已成功重启 ${target}`
        setResultMsg(msg)
        toast.success(msg)
      } else {
        const msg = res.data?.message || "Agent 已验证签名并在后台启动自升级流程"
        setResultMsg(msg)
        toast.success(msg)
      }
    } catch (e) {
      setOpsError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 overflow-hidden sm:max-w-3xl"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Terminal className="size-4 text-primary" />
            <span>零信任安全轻运维 · {nameText(node.name)}</span>
          </DialogTitle>
          <DialogDescription>
            所有指令由浏览器使用管理员 Ed25519 私钥附加 120s 时效与防重放签名，由目标 Agent 直接验签执行受控白名单动作（无任意 Shell）。
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1 [scrollbar-gutter:stable]">
          <KeyStatusBanner signer={signer} sitePubkey={sitePubkey} />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Segments
              label="轻运维动作"
              value={tab}
              onPick={(next) => {
                setTab(next)
                setOpsError("")
                setResultMsg("")
              }}
              options={[
                { key: "inspect", label: "Top 15 进程 & 端口" },
                { key: "restart", label: "重启容器 / 服务" },
                { key: "upgrade", label: "签名升级 Agent" },
              ]}
            />
            {tab === "inspect" && (
              <Button
                size="sm"
                disabled={busy || !signer.key || !node.online}
                onClick={() => execSigned("inspect_top")}
              >
                <RefreshCw className={`size-3.5 ${busy ? "animate-spin" : ""}`} />
                {processes ? "刷新实时快照" : "签名抓取快照"}
              </Button>
            )}
          </div>

          {!node.online && (
            <p className="rounded-md bg-near/15 px-3 py-2 text-xs text-near">
              该节点当前处于离线状态，需等节点重新连接 Hub 后才能下发实时轻运维指令。
            </p>
          )}

          {opsError && (
            <div role="alert" className="rounded-md bg-destructive/10 px-3 py-2.5 text-xs leading-relaxed text-destructive">
              {opsError}
            </div>
          )}

          {resultMsg && (
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
              {resultMsg}
            </div>
          )}

          {tab === "inspect" && (
            <div className="space-y-4">
              {!processes ? (
                <div className="rounded-xl border border-dashed py-10 text-center text-xs text-muted-foreground">
                  点击右上角「签名抓取快照」，实时拉取该节点的 Top 15 高占用进程与 TCP / UDP 监听端口表。
                </div>
              ) : (
                <>
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h4 className="text-xs font-medium">Top {sortedProcs.length} 活跃进程（点击表头排序）</h4>
                    </div>
                    <div className="overflow-x-auto rounded-xl border">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            {(
                              [
                                ["pid", "PID", "w-20"],
                                ["name", "进程名", ""],
                                ["cpu", "CPU %", "w-28 text-right"],
                                ["mem", "物理内存", "w-32 text-right"],
                              ] as const
                            ).map(([colKey, label, cls]) => (
                              <TableHead key={colKey} className={cls}>
                                <button
                                  type="button"
                                  onClick={() => setProcSort(colKey)}
                                  className="inline-flex items-center gap-1 hover:text-foreground"
                                >
                                  <span>{label}</span>
                                  {procSort === colKey && <ArrowDownUp className="size-3" />}
                                </button>
                              </TableHead>
                            ))}
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {sortedProcs.map((p) => (
                            <TableRow key={`${p.pid}-${p.name}`}>
                              <TableCell className="tnum font-mono text-xs text-muted-foreground">{p.pid}</TableCell>
                              <TableCell className="font-mono text-xs font-medium">{p.name}</TableCell>
                              <TableCell className="tnum text-right text-xs">{p.cpu.toFixed(1)}%</TableCell>
                              <TableCell className="tnum text-right text-xs">{bytes(p.mem)}</TableCell>
                            </TableRow>
                          ))}
                          {!sortedProcs.length && (
                            <TableRow>
                              <TableCell colSpan={4} className="py-6 text-center text-xs text-muted-foreground">
                                无进程数据
                              </TableCell>
                            </TableRow>
                          )}
                        </TableBody>
                      </Table>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="text-xs font-medium">监听端口列表 ({filteredPorts.length})</h4>
                      <Input
                        value={portFilter}
                        onChange={(e) => setPortFilter(e.target.value)}
                        placeholder="按端口号或进程名过滤…"
                        className="h-7 w-48 text-xs"
                      />
                    </div>
                    <div className="max-h-60 overflow-y-auto rounded-xl border [scrollbar-gutter:stable]">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="w-20">协议</TableHead>
                            <TableHead>监听地址</TableHead>
                            <TableHead className="w-24">PID</TableHead>
                            <TableHead>所属进程</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {filteredPorts.map((pt, idx) => (
                            <TableRow key={`${pt.proto}-${pt.local}-${idx}`}>
                              <TableCell>
                                <Badge variant="outline" className="px-1.5 py-0 text-[10px] uppercase">
                                  {pt.proto}
                                </Badge>
                              </TableCell>
                              <TableCell className="tnum font-mono text-xs">{pt.local}</TableCell>
                              <TableCell className="tnum font-mono text-xs text-muted-foreground">
                                {pt.pid || "—"}
                              </TableCell>
                              <TableCell className="font-mono text-xs">{pt.name || "—"}</TableCell>
                            </TableRow>
                          ))}
                          {!filteredPorts.length && (
                            <TableRow>
                              <TableCell colSpan={4} className="py-6 text-center text-xs text-muted-foreground">
                                没有匹配的监听端口
                              </TableCell>
                            </TableRow>
                          )}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {tab === "restart" && (
            <div className="space-y-4 rounded-xl border bg-muted/20 p-4">
              {quickTargets.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs text-muted-foreground">点击自动填充节点上已发现的容器或守护服务：</div>
                  <div className="flex flex-wrap gap-1.5">
                    {quickTargets.map((item) => (
                      <button
                        key={item.label}
                        type="button"
                        onClick={() => {
                          setUnitKind(item.kind)
                          setUnitName(item.name)
                        }}
                        className="rounded-md border bg-background px-2 py-1 font-mono text-xs hover:bg-accent"
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-[11rem_1fr]">
                <Field label="服务类型">
                  <Select value={unitKind} onValueChange={(v) => setUnitKind(v as typeof unitKind)}>
                    <SelectTrigger className="w-full bg-background">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      <SelectItem value="docker">Docker / Podman 容器</SelectItem>
                      <SelectItem value="systemd">Linux systemd 服务</SelectItem>
                      <SelectItem value="win_svc">Windows 系统服务</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field
                  label="容器或服务名称"
                  hint={
                    unitKind === "docker"
                      ? "例如 nginx-proxy（发送 docker:nginx-proxy）"
                      : unitKind === "systemd"
                        ? "例如 nginx 或 xray（发送 systemd:nginx）"
                        : "例如 Spooler（发送 win_svc:Spooler）"
                  }
                >
                  <Input
                    value={unitName}
                    onChange={(e) => setUnitName(e.target.value)}
                    spellCheck={false}
                    placeholder={unitKind === "docker" ? "nginx-proxy" : unitKind === "systemd" ? "nginx" : "Spooler"}
                    className="bg-background font-mono text-xs"
                  />
                </Field>
              </div>

              <div>
                <Button
                  size="sm"
                  disabled={busy || !signer.key || !node.online || !unitName.trim()}
                  onClick={() => {
                    const clean = unitName.trim()
                    if (!UNIT_NAME_RE.test(clean)) {
                      return toast.error("名称只能包含字母、数字、点、下划线、@ 或连字符")
                    }
                    execSigned("restart_unit", `${unitKind}:${clean}`)
                  }}
                >
                  <RotateCcw className={`size-3.5 ${busy ? "animate-spin" : ""}`} />
                  {busy ? "正在签名并重启…" : `Ed25519 签名重启 ${unitKind}:${unitName.trim() || "..."}`}
                </Button>
              </div>
            </div>
          )}

          {tab === "upgrade" && (
            <div className="space-y-3 rounded-xl border bg-muted/20 p-4">
              <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
                <p>
                  当前运行版本：<strong className="tnum text-foreground">{node.agent_version ? `v${node.agent_version}` : "未知"}</strong>
                </p>
                <p>
                  验证 Ed25519 签名通过后，Agent 将在后台独立拉起官方升级脚本（Linux/macOS/BSD <code>install.sh --upgrade</code> 或 Windows <code>install.ps1 -Upgrade</code>），自动校验版本并无缝重启。
                </p>
              </div>
              <Button
                size="sm"
                disabled={busy || !signer.key || !node.online}
                onClick={() => execSigned("upgrade_agent", "")}
              >
                <ArrowUpCircle className="size-4" />
                {busy ? "正在下发签名指令…" : "Ed25519 签名触发自升级"}
              </Button>
            </div>
          )}
        </div>

        <DialogFooter className="border-t pt-3">
          <Button type="button" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function BatchOpsUpgradeModal({
  nodes,
  onClose,
  onDone,
}: {
  nodes: Node[]
  onClose: () => void
  onDone: () => void
}) {
  const { s } = useSettings(true)
  const sitePubkey = String(s?.ops_pubkey ?? "")
  const signer = useAdminSigningKey()
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<OpsBatchItemResult[] | null>(null)

  const onlineNodes = nodes.filter((n) => n.online)

  async function runBatchUpgrade() {
    if (!signer.key) return toast.error("请先解锁本地 Ed25519 私钥")
    if (!onlineNodes.length) return toast.error("选中的节点均不在线，无法下发实时升级指令")
    setBusy(true)
    try {
      const items = await Promise.all(
        onlineNodes.map(async (n) => {
          const { envelope } = await signOpsAction(signer.key!, "upgrade_agent", "")
          return { node_id: n.id, ...envelope }
        }),
      )
      const res = await api<{ results: OpsBatchItemResult[] }>("/nodes/ops-batch", {
        method: "POST",
        body: JSON.stringify({ items }),
      })
      const list = Array.isArray(res.results) ? res.results : []
      setResults(list)
      const okCount = list.filter((r) => r.ok).length
      toast.success(`批量签名升级已回执：成功 ${okCount} / ${onlineNodes.length} 台`)
      onDone()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="size-4 text-primary" />
            <span>零信任签名批量升级 Agent</span>
          </DialogTitle>
          <DialogDescription className="tnum">
            已选中 {nodes.length} 台节点（其中 {onlineNodes.length} 台在线）。将为每台在线机器单独签发唯一防重放的 Ed25519 升级指令。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <KeyStatusBanner signer={signer} sitePubkey={sitePubkey} />

          {results && (
            <div className="max-h-52 divide-y overflow-y-auto rounded-xl border bg-muted/20 px-3 text-xs">
              {results.map((r) => {
                const name = nodes.find((n) => n.id === r.node_id)?.name ?? `#${r.node_id}`
                return (
                  <div key={r.node_id} className="flex items-center justify-between gap-2 py-2">
                    <span className="truncate font-medium">{name}</span>
                    <span className={r.ok ? "text-emerald-600 dark:text-emerald-400" : "text-over"}>
                      {r.ok ? r.data?.message || "已触发自升级" : r.error || "执行失败"}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <DialogFooter className="border-t pt-4">
          <Button type="button" variant="ghost" onClick={onClose}>
            关闭
          </Button>
          <Button type="button" disabled={busy || !signer.key || !onlineNodes.length} onClick={runBatchUpgrade}>
            <Play className="size-3.5" />
            {busy ? "正在逐台签名并下发…" : `签名升级 (${onlineNodes.length} 台在线)`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
