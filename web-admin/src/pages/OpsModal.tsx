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

  // restart_unit & upgrade_agent state
  const isWin = /windows/i.test(node.os)
  const [unitKind, setUnitKind] = useState<"docker" | "systemd" | "win_svc">(isWin ? "win_svc" : "systemd")
  const [unitName, setUnitName] = useState("")
  const [upgradeTarget, setUpgradeTarget] = useState("")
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
      const normTarget = action === "upgrade_agent" ? target.trim().replace(/^v/i, "") : target
      const payloadTarget = action === "upgrade_agent" ? payload.target.trim().replace(/^v/i, "") : payload.target
      if (payload.v !== 2 || payload.action !== action || payloadTarget !== normTarget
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
      } else if (action === "upgrade_agent") {
        const msg = res.data?.message || "Agent 已验证 Ed25519 发布签名并完成自升级，即将重启生效"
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
          {identity && (
            <div className="space-y-2 rounded-xl border p-3 text-xs">
              <p>
                通过可信渠道从节点导出 <code>/opt/monitor/monitor-agent ops-identity --env-file /opt/monitor/agent.env</code>
                （Windows 节点路径为 <code>C:\ProgramData\Monitor\monitor-agent.exe ops-identity --env-file C:\ProgramData\Monitor\agent.env</code>）生成的 JSON。核对节点值后，在管理员电脑签名。
              </p>
              <p className="break-all">节点标识 <code>{identity.node}</code></p>
              <p className="break-all">部署标识 <code>{identity.deployment}</code></p>
              <code className="block break-all select-all">
                monitor-agent ops-sign ops-key.pem trusted-node-identity.json{" "}
                {tab === "inspect"
                  ? "inspect_top"
                  : tab === "restart"
                    ? "restart_unit " + unitKind + ":" + (UNIT_NAME_RE.test(unitName.trim()) ? unitName.trim() : "服务名称")
                    : "upgrade_agent" + (upgradeTarget.trim() ? ` ${upgradeTarget.trim().replace(/^v/i, "")}` : "")}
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
          {identityError && <p role="alert" className="text-xs text-destructive">{identityError}</p>}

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
                <p>
                  双重零信任校验：Agent 先校验您的管理员 Ed25519 签名指令，再直接从 Hub 拉取对应架构的发布二进制，并强制校验内置 Release 公钥签名、SHA-256 与版本号防降级后原子替换重启。
                </p>
              </div>
              <Field label="期望目标版本（可选）" hint="留空表示升级到 Hub 当前中继的最新签名版，填写如 5.7.0 可锁定版本">
                <Input
                  value={upgradeTarget}
                  onChange={(e) => setUpgradeTarget(e.target.value)}
                  placeholder="留空默认最新签名版（如 5.7.0）"
                  className="bg-background font-mono text-xs"
                />
              </Field>
              <div>
                <Button
                  size="sm"
                  disabled={busy || !identity || !signedInput.trim() || !node.online}
                  onClick={() => execSigned("upgrade_agent", upgradeTarget.trim().replace(/^v/i, ""))}
                >
                  <RefreshCw className={`size-3.5 ${busy ? "animate-spin" : ""}`} />
                  {busy ? "正在下发并校验签名升级…" : "Ed25519 签名远程自升级"}
                </Button>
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

type RollingRowState = {
  status: "idle" | "queued" | "running" | "ok" | "error"
  message: string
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
  const [identities, setIdentities] = useState<Record<number, OpsIdentity | null>>({})
  const [loadingIds, setLoadingIds] = useState(true)
  const [envelopesInput, setEnvelopesInput] = useState("")
  const [running, setRunning] = useState(false)
  const [rows, setRows] = useState<Record<number, RollingRowState>>({})

  const fetchKey = useMemo(
    () => nodes.map((n) => `${n.id}:${n.online ? 1 : 0}`).join(","),
    [nodes],
  )

  useEffect(() => {
    let active = true
    const targetList = fetchKey
      .split(",")
      .filter(Boolean)
      .map((pair) => {
        const [idStr, onlineStr] = pair.split(":")
        return { id: Number(idStr), online: onlineStr === "1" }
      })
    setLoadingIds((prev) => (Object.keys(identities).length === 0 ? true : prev))
    Promise.all(
      targetList.map(async (n) => {
        if (!n.online) return [n.id, null] as const
        try {
          const id = await api<OpsIdentity>(`/nodes/${n.id}/ops`)
          return [n.id, id] as const
        } catch {
          return [n.id, null] as const
        }
      }),
    ).then((pairs) => {
      if (!active) return
      setIdentities(Object.fromEntries(pairs))
      setLoadingIds(false)
    })
    return () => {
      active = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchKey])

  const eligibleNodes = useMemo(() => nodes.filter((n) => Boolean(identities[n.id])), [nodes, identities])

  async function runRollingUpgrade() {
    const raw = envelopesInput.trim()
    if (!raw) return toast.error("请粘贴每台节点对应的本地 Ed25519 签名 JSON（支持 JSON 数组、单对象或每行一条 JSON）")

    let parsed: SignedOpsEnvelope[] = []
    try {
      const whole = JSON.parse(raw) as SignedOpsEnvelope | SignedOpsEnvelope[]
      parsed = Array.isArray(whole) ? whole : [whole]
    } catch {
      try {
        parsed = raw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l) as SignedOpsEnvelope)
      } catch {
        return toast.error("签名 JSON 解析失败：请粘贴 JSON 数组、单个签名对象或每行一条完整签名对象")
      }
    }

    const byKey = new Map<string, { node: Node; envelope: SignedOpsEnvelope }>()
    for (const env of parsed) {
      try {
        const payload = await verifyOpsEnvelope(env)
        if (payload.v !== 2 || payload.action !== "upgrade_agent") continue
        const match = eligibleNodes.find((n) => {
          const id = identities[n.id]
          return id && id.node === payload.node && id.deployment === payload.deployment
        })
        if (match) byKey.set(String(match.id), { node: match, envelope: env })
      } catch {
        // Ignore invalid envelopes; user sees unmatched nodes clearly
      }
    }

    const queue = [...byKey.values()]
    if (!queue.length) {
      return toast.error("未找到与已选节点匹配的 upgrade_agent 有效 Ed25519 签名请求")
    }

    setRunning(true)
    const init: Record<number, RollingRowState> = {}
    for (const item of queue) init[item.node.id] = { status: "queued", message: "等待灰度批次…" }
    setRows(init)

    // Rolling concurrency = 2 so the fleet upgrades smoothly without simultaneous blackout
    const CONCURRENCY = 2
    let cursor = 0
    let okCount = 0
    const worker = async () => {
      while (cursor < queue.length) {
        const item = queue[cursor++]
        setRows((prev) => ({ ...prev, [item.node.id]: { status: "running", message: "校验签名并下载中…" } }))
        try {
          const res = await api<OpsExecResponse>(`/nodes/${item.node.id}/ops`, {
            method: "POST",
            body: JSON.stringify(item.envelope),
          })
          if (res.ok) {
            okCount++
            setRows((prev) => ({
              ...prev,
              [item.node.id]: { status: "ok", message: res.data?.message || "升级指令已生效" },
            }))
          } else {
            const errMsg =
              res.status === "unknown"
                ? "执行结果未知，请保留原签名稍后重试查询"
                : res.error || "节点拒绝升级"
            setRows((prev) => ({
              ...prev,
              [item.node.id]: { status: "error", message: errMsg },
            }))
          }
        } catch (err) {
          setRows((prev) => ({
            ...prev,
            [item.node.id]: { status: "error", message: (err as Error).message },
          }))
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker()))
    setRunning(false)
    if (okCount === 0) {
      toast.error(`灰度滚动升级失败：0 / ${queue.length} 台成功`)
    } else if (okCount < queue.length) {
      toast.warning(`灰度滚动升级部分完成：成功 ${okCount} / ${queue.length} 台`)
    } else {
      toast.success(`灰度滚动升级完成：成功 ${okCount} / ${queue.length} 台`)
    }
    if (okCount > 0) onDone()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !running && onClose()}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>灰度滚动升级 Agent（Ed25519 零信任双重校验）</DialogTitle>
          <DialogDescription>
            已选中 {nodes.length} 台节点，每次并发 2 台滚动升级。每台 Agent 会独立校验管理员签名与内置 Release 公钥后原子替换重启。
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1 text-xs">
          <div className="rounded-lg border divide-y">
            {nodes.map((n) => {
              const id = identities[n.id]
              const st = rows[n.id]
              return (
                <div key={n.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-foreground">{nameText(n.name)}</span>
                      <span className="tnum text-[11px] text-muted-foreground">
                        {n.agent_version ? `v${n.agent_version}` : "未知版本"}
                      </span>
                    </div>
                    {st?.message && (
                      <p className={`mt-0.5 text-[11px] ${st.status === "error" ? "text-destructive" : "text-muted-foreground"}`}>
                        {st.message}
                      </p>
                    )}
                  </div>
                  <div className="shrink-0">
                    {st ? (
                      <Badge
                        variant="outline"
                        className={`text-[10px] ${
                          st.status === "ok"
                            ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                            : st.status === "error"
                              ? "border-destructive/40 bg-destructive/10 text-destructive"
                              : "border-primary/40 bg-primary/10 text-primary"
                        }`}
                      >
                        {st.status === "queued" ? "排队中" : st.status === "running" ? "升级中…" : st.status === "ok" ? "已完成" : "失败"}
                      </Badge>
                    ) : loadingIds ? (
                      <Badge variant="outline" className="text-[10px]">检测中…</Badge>
                    ) : !n.online ? (
                      <Badge variant="secondary" className="text-[10px]">离线</Badge>
                    ) : id ? (
                      <Badge variant="outline" className="border-emerald-500/30 text-[10px] text-emerald-700 dark:text-emerald-300">
                        就绪
                      </Badge>
                    ) : (
                      <Badge variant="secondary" className="text-[10px]">未配签名公钥</Badge>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          <Field
            label={`粘贴本地批量签名的 upgrade_agent JSON（${eligibleNodes.length} 台就绪）`}
            hint="支持 JSON 数组 [...] 或每行一条由 monitor-agent ops-sign ... upgrade_agent 生成的签名 JSON；系统会自动按节点标识精确匹配。"
          >
            <textarea
              rows={5}
              className={TEXTAREA}
              placeholder='[{"payload_b64":"...","sig_b64":"...","pubkey_b64":"..."}]'
              value={envelopesInput}
              onChange={(e) => setEnvelopesInput(e.target.value)}
            />
          </Field>
        </div>

        <DialogFooter className="border-t pt-3">
          <Button type="button" variant="ghost" disabled={running} onClick={onClose}>
            关闭
          </Button>
          <Button
            type="button"
            disabled={running || loadingIds || eligibleNodes.length === 0 || !envelopesInput.trim()}
            onClick={runRollingUpgrade}
          >
            <RefreshCw className={`size-3.5 ${running ? "animate-spin" : ""}`} />
            {running ? "灰度升级执行中…" : "开始并发灰度升级 (×2)"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
