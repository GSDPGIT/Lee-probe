import { useEffect, useMemo, useState } from "react"
import {
  ArrowDownUp,
  RefreshCw,
  RotateCcw,
  Terminal,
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
import { api, type Node, type OpsExecResponse, type OpsPort, type OpsProcess } from "@/lib/api"
import { type OpsAction, type OpsIdentity, type SignedOpsEnvelope, verifyOpsEnvelope } from "@/lib/ed25519"
import { bytes } from "@/lib/format"

type OpsTab = "inspect" | "restart" | "upgrade"
type ProcSort = "cpu" | "mem" | "pid" | "name"

const UNIT_NAME_RE = /^[A-Za-z0-9._@-]+$/

export function OpsModal({ node, onClose }: { node: Node; onClose: () => void }) {
  const [identity, setIdentity] = useState<OpsIdentity | null>(null)
  const [signedInput, setSignedInput] = useState("")
  const [identityError, setIdentityError] = useState("")
  useEffect(() => {
    let current = true
    if (node.online) {
      void api<OpsIdentity>("/nodes/" + node.id + "/ops")
        .then((identity) => { if (current) setIdentity(identity) })
        .catch((e: Error) => { if (current) setIdentityError(e.message) })
    }
    return () => { current = false }
  }, [node.id, node.online])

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

  async function execSigned(action: OpsAction, target = "") {
    if (!identity || !signedInput.trim()) return toast.error("请粘贴已在本机签名的运维请求")
    setBusy(true)
    setOpsError("")
    setResultMsg("")
    try {
      const envelope = JSON.parse(signedInput) as SignedOpsEnvelope
      const payload = await verifyOpsEnvelope(envelope)
      if (payload.v !== 2 || payload.action !== action || payload.target !== target
          || payload.node !== identity.node || payload.deployment !== identity.deployment) {
        throw new Error("签名请求与当前节点、部署或运维动作不匹配")
      }
      const res = await api<OpsExecResponse>(`/nodes/${node.id}/ops`, {
        method: "POST",
        body: JSON.stringify(envelope),
      })
      if (!res.ok) {
        setOpsError(res.status === "unknown"
          ? "执行结果未知。保留原签名，使用相同请求再次查询。"
          : res.error || "节点拒绝执行该运维指令")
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
            在管理员电脑本地签名，再提交签名请求。Agent 会校验节点、部署和运维动作。
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1 [scrollbar-gutter:stable]">
          {identity && tab !== "upgrade" && (
            <div className="space-y-2 rounded-xl border p-3 text-xs">
              <p>
                通过可信渠道从节点导出 <code>/opt/monitor/monitor-agent ops-identity --env-file /opt/monitor/agent.env</code>
                （Windows 节点路径为 <code>C:\ProgramData\Monitor\monitor-agent.exe ops-identity --env-file C:\ProgramData\Monitor\agent.env</code>）生成的 JSON。核对节点值后，在管理员电脑签名。
              </p>
              <p className="break-all">节点标识 <code>{identity.node}</code></p>
              <p className="break-all">部署标识 <code>{identity.deployment}</code></p>
              <code className="block break-all select-all">
                monitor-agent ops-sign ops-key.pem trusted-node-identity.json{" "}
                {tab === "inspect" ? "inspect_top" : "restart_unit " + unitKind + ":" +
                  (UNIT_NAME_RE.test(unitName.trim()) ? unitName.trim() : "服务名称")}
              </code>
              <label className="block" htmlFor="signed-ops-envelope">本地签名产生的 JSON</label>
              <textarea
                id="signed-ops-envelope"
                rows={3}
                className={TEXTAREA}
                placeholder="粘贴包含 payload_b64、sig_b64 和 pubkey_b64 的 JSON"
                value={signedInput}
                onChange={(e) => setSignedInput(e.target.value)}
              />
            </div>
          )}
          {identityError && tab !== "upgrade" && <p role="alert" className="text-xs text-destructive">{identityError}</p>}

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
                { key: "upgrade", label: "升级 Agent" },
              ]}
            />
            {tab === "inspect" && (
              <Button
                size="sm"
                disabled={busy || !identity || !signedInput.trim() || !node.online}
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
                  disabled={busy || !identity || !signedInput.trim() || !node.online || !unitName.trim()}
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
                <p>请在节点上安装已验证发布签名的 Agent 制品。远程自动升级需要独立授权的本地更新服务。</p>
              </div>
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
}: {
  nodes: Node[]
  onClose: () => void
  onDone: () => void
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>升级 Agent</DialogTitle>
          <DialogDescription>
            已选中 {nodes.length} 台节点。请在节点上安装已验证发布签名的 Agent 制品。
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
