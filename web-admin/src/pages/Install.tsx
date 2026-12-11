import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { Copy } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog, copy, Field, OptionRow } from "@/components/common"
import { nameText } from "@/components/pickers"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { api, badIfaceName, currentIface, type IfaceChoice, ifaceChoice, ifaceSpec, type Node } from "@/lib/api"
import { type CommandPlatform, installCommand, registerCommand } from "@/lib/commands"
import { type Settings, useSettings } from "@/lib/settings"
import { CommandPanel } from "@/pages/shared/PagePrimitives"

const INSTALL_PLATFORMS: { key: CommandPlatform; label: string }[] = [
  { key: "unix", label: "Linux / macOS / BSD" },
  { key: "windows", label: "Windows (PowerShell)" },
]

const INSTALL_HINTS: Record<CommandPlatform, string> = {
  unix: "以 root 执行，需 OpenSSL 3。FreeBSD 需手动提供自建 Agent。",
  windows: "在管理员 PowerShell 中执行，需 OpenSSL 3。",
}

const ED25519_RE = /^([0-9a-fA-F]{64}|[A-Za-z0-9+/_-]{43}={0,2})$/

export function useRegisterWindow(enabled = true) {
  const [token, setToken] = useState("")
  const [deadline, setDeadline] = useState(0)
  const [clockSec, setClockSec] = useState(() => Math.floor(Date.now() / 1000))
  const seqRef = useRef(0)

  const applyWindow = useCallback((nextKey: string, ttlSec: number) => {
    const nowSec = Math.floor(Date.now() / 1000)
    setToken(nextKey)
    setClockSec(nowSec)
    setDeadline(nowSec + ttlSec)
  }, [])

  const sync = useCallback(() => {
    if (!enabled) return
    const ticket = ++seqRef.current
    api<Settings>("/settings")
      .then((cfg) => {
        if (ticket === seqRef.current) {
          applyWindow(String(cfg.register_key ?? ""), Number(cfg.register_left ?? 0))
        }
      })
      .catch(() => {})
  }, [enabled, applyWindow])

  useEffect(() => {
    if (enabled) sync()
  }, [enabled, sync])

  const counting = token !== "" && deadline > clockSec
  useEffect(() => {
    if (!counting) return
    let handle: ReturnType<typeof setInterval> | null = null
    const refreshClock = () => setClockSec(Math.floor(Date.now() / 1000))
    const resume = () => {
      if (document.visibilityState === "visible" && !handle) {
        handle = setInterval(refreshClock, 1000)
      }
    }
    const pause = () => {
      if (handle) {
        clearInterval(handle)
        handle = null
      }
    }
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        refreshClock()
        resume()
      } else {
        pause()
      }
    }
    resume()
    document.addEventListener("visibilitychange", handleVisibility)
    return () => {
      pause()
      document.removeEventListener("visibilitychange", handleVisibility)
    }
  }, [counting])

  return {
    key: token,
    left: token === "" ? 0 : Math.max(0, deadline - clockSec),
    sync,
    async open() {
      try {
        const res = await api<{ register_key: string; register_left: number }>("/register-window", { method: "POST" })
        seqRef.current += 1
        applyWindow(res.register_key, res.register_left)
      } catch (err) {
        toast.error((err as Error).message)
      }
    },
    async close() {
      try {
        await api("/register-window", { method: "DELETE" })
        seqRef.current += 1
        setToken("")
        setDeadline(0)
        toast.success("注册窗口已关闭")
      } catch (err) {
        toast.error((err as Error).message)
      }
    },
  }
}

function summarizeIface(spec: string): string {
  const parsed = ifaceChoice(spec)
  const segments = [
    parsed.only && `只统计 ${parsed.only.replaceAll(",", "、")}`,
    parsed.skip && `不统计 ${parsed.skip.replaceAll(",", "、")}`,
  ].filter(Boolean)
  return segments.join("；") || "默认规则"
}

function useInstallOptions(initialInterval?: number | null, initialIface?: string) {
  const [intervalInput, setIntervalInput] = useState<string>()
  const intervalText = intervalInput ?? String(initialInterval ?? 1)
  const clampedSec = Math.min(3600, Math.max(1, Math.round(Number(intervalText) || 1)))
  const intervalFlag = intervalInput === undefined || intervalInput === "" ? undefined : clampedSec

  const [ifaceEnabled, setIfaceEnabled] = useState(Boolean(initialIface))
  const [ifaceVal, setIfaceVal] = useState<IfaceChoice>(() => ifaceChoice(initialIface ?? ""))
  const ifaceErr = ifaceEnabled ? badIfaceName(ifaceVal) : undefined
  const computedSpec = ifaceSpec(ifaceVal)
  const ifaceFlag = ifaceEnabled && computedSpec !== null ? computedSpec : undefined

  const { s } = useSettings(true)
  const savedKey = String(s?.ops_pubkey ?? "").trim()
  const [keySwitch, setKeySwitch] = useState<boolean | null>(null)
  const [keyDraft, setKeyDraft] = useState<string | null>(null)
  const keyEnabled = keySwitch ?? savedKey !== ""
  const keyText = keyDraft ?? savedKey
  const keyClean = keyText.trim()
  const keyValid = !keyEnabled || ED25519_RE.test(keyClean)
  const keyFlag = keySwitch === false ? "" : keyEnabled && keyValid && keyClean ? keyClean : undefined

  return {
    interval: { text: intervalText, set: setIntervalInput, current: initialInterval, flag: intervalFlag },
    iface: {
      on: ifaceEnabled,
      setOn: setIfaceEnabled,
      value: ifaceVal,
      setValue: setIfaceVal,
      current: initialIface,
      error: ifaceErr,
      valid: !ifaceErr,
      flag: ifaceFlag,
    },
    pubkey: {
      on: keyEnabled,
      setOn: setKeySwitch,
      value: keyText,
      setValue: setKeyDraft,
      configured: savedKey,
      valid: keyValid,
      flag: keyFlag,
    },
  }
}

function InstallOptionsSection({
  opts,
  batch = false,
  topExtra,
}: {
  opts: ReturnType<typeof useInstallOptions>
  batch?: boolean
  topExtra?: ReactNode
}) {
  const { interval, iface, pubkey } = opts
  const ifaceHint = iface.on
    ? batch
      ? "每台机器都按这里的设置统计"
      : "覆盖这台机器原有的设置"
    : batch
      ? "关闭时各台机器沿用原有设置，新机器按默认规则"
      : "关闭时沿用机器上原有的设置，转发流量的机器才需要指定"

  const ifaceInputs: { key: keyof IfaceChoice; label: string; placeholder: string }[] = [
    { key: "only", label: "只统计", placeholder: "如 WAN 口 eth1 或 pppoe-wan" },
    { key: "skip", label: "不统计", placeholder: "如 LAN 口 eth0" },
  ]

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium">安装选项</h3>
      {topExtra}

      <OptionRow
        title="上报间隔"
        hint={
          batch ? (
            "1–3600 秒，默认 1 秒。这一批机器都按这个间隔上报，机器多时可以调大"
          ) : (
            <>
              1–3600 秒，默认 1 秒。不改动时沿用机器上原有的间隔
              {interval.current && <span className="tnum mt-0.5 block">当前：{interval.current} 秒</span>}
            </>
          )
        }
      >
        <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
          <Input
            inputMode="numeric"
            value={interval.text}
            placeholder={String(interval.current ?? 1)}
            onChange={(e) => interval.set(e.target.value.replace(/\D/g, ""))}
            aria-label="上报间隔（秒）"
            className="tnum h-8 w-20 bg-background text-right"
          />
          秒
        </span>
      </OptionRow>

      <OptionRow
        title="指定统计的网卡"
        hint={
          <>
            {ifaceHint}
            {iface.current !== undefined && <span className="mt-0.5 block">当前：{summarizeIface(iface.current)}</span>}
          </>
        }
        toggle
        below={
          iface.on && (
            <div className="space-y-2.5">
              <div className="grid gap-3 sm:grid-cols-2">
                {ifaceInputs.map((item) => (
                  <Field key={item.key} label={item.label}>
                    <Input
                      value={iface.value[item.key]}
                      onChange={(e) => iface.setValue({ ...iface.value, [item.key]: e.target.value })}
                      placeholder={item.placeholder}
                      spellCheck={false}
                      aria-invalid={iface.error?.list === item.key}
                      className="bg-background font-mono text-xs"
                    />
                  </Field>
                ))}
              </div>
              <p className={`text-xs leading-relaxed ${iface.error ? "text-destructive" : "text-muted-foreground"}`}>
                {iface.error
                  ? `「${iface.error.name}」不是有效的网卡名：写完整的名字，多个用逗号分隔`
                  : "写完整的网卡名，多个用逗号分隔。两项都留空即恢复默认规则。"}
              </p>
            </div>
          )
        }
      >
        <Switch checked={iface.on} onCheckedChange={iface.setOn} />
      </OptionRow>

      <OptionRow
        title="注入零信任运维公钥 (--admin-pubkey)"
        hint={
          pubkey.on
            ? pubkey.configured
              ? "已自动带入「设置」页配置的 Ed25519 公钥，装好即可使用进程巡检与服务重启"
              : "填入 64 位十六进制或 Base64URL 公钥"
            : "手动关闭会清除 Agent 上的运维公钥；未设置时沿用原有公钥"
        }
        toggle
        below={
          pubkey.on && (
            <div className="space-y-1.5">
              <Input
                value={pubkey.value}
                onChange={(e) => pubkey.setValue(e.target.value)}
                spellCheck={false}
                aria-invalid={!pubkey.valid}
                placeholder="64 位十六进制 Ed25519 公钥"
                className="bg-background font-mono text-xs"
              />
              {!pubkey.valid && (
                <p className="text-xs text-destructive">
                  请填写有效的 32 字节 Ed25519 公钥（64 位十六进制或 43 位 Base64URL）
                </p>
              )}
            </div>
          )
        }
      >
        <Switch checked={pubkey.on} onCheckedChange={pubkey.setOn} />
      </OptionRow>
    </section>
  )
}

export function RegisterDialog({
  site,
  reg,
  onClose,
}: {
  site: string
  reg: ReturnType<typeof useRegisterWindow>
  onClose: () => void
}) {
  const [platform, setPlatform] = useState<CommandPlatform>("unix")
  const [customName, setCustomName] = useState("")
  const opts = useInstallOptions()

  const canBuild = reg.left > 0 && opts.iface.valid && opts.pubkey.valid
  const script = canBuild
    ? registerCommand(site, reg.key, opts.interval.flag, opts.iface.flag, platform, opts.pubkey.flag, customName)
    : ""
  const fallback = !opts.iface.valid ? "网卡名有误，改正后显示命令" : "管理员公钥有误，改正后显示命令"
  const countdown = `${Math.floor(reg.left / 60)}:${String(reg.left % 60).padStart(2, "0")}`

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>批量添加</DialogTitle>
        </DialogHeader>
        <div className="space-y-5">
          <p className="text-sm text-muted-foreground">
            {"开一个一小时的注册窗口。期间这条命令在任意机器上跑一次，那台机器就会自己出现在列表里，名字默认是「节点 N」（N 是节点编号）。命令里没有任何一台机器的凭证，可以同时发给多台机器。"}
          </p>

          <InstallOptionsSection
            opts={opts}
            batch
            topExtra={
              <Field
                label="自定义节点名（可选）"
                hint="留空则默认命名为「节点 N」，只对新注册的节点生效；填入后会自动嵌入安装命令参数"
              >
                <Input
                  maxLength={64}
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder="例如：HK-CMI-01（留空按默认编号）"
                  className="bg-background"
                />
              </Field>
            }
          />

          {reg.left > 0 ? (
            <section className="space-y-2.5 border-t pt-5">
              <CommandPanel
                title="安装命令"
                platform={platform}
                onPlatformChange={setPlatform}
                platformOptions={INSTALL_PLATFORMS}
                hint={INSTALL_HINTS[platform]}
                command={script}
                placeholder={fallback}
                commandClass="max-h-40 min-h-24"
              />
              <p className="text-xs leading-relaxed text-muted-foreground">
                如需给单台机器单独命名，可在上方填写「自定义节点名」生成专属命令。
                <a
                  className="ml-1 underline underline-offset-2 hover:text-foreground"
                  href="https://github.com/GSDPGIT/rustprobe#readme"
                  target="_blank"
                  rel="noreferrer"
                >
                  查看部署文档
                </a>
              </p>
              <OptionRow title={<span className="tnum">窗口 {countdown} 后自动关闭</span>} hint="到点自动失效，装完了也可以现在就关">
                <Button variant="outline" size="sm" onClick={reg.close}>
                  立即关闭
                </Button>
              </OptionRow>
            </section>
          ) : (
            <Button onClick={reg.open}>开启一小时窗口</Button>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            关闭
          </Button>
          <Button onClick={() => copy(script)} disabled={!script}>
            <Copy className="size-4" /> 复制
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function InstallDialog({
  node,
  site,
  onClose,
  onRotated,
}: {
  node: Node
  site: string
  onClose: () => void
  onRotated: () => void
}) {
  const [platform, setPlatform] = useState<CommandPlatform>(() => (/windows/i.test(node.os) ? "windows" : "unix"))
  const [token, setToken] = useState("")
  const [fetchErr, setFetchErr] = useState("")
  const [rotating, setRotating] = useState(false)
  const [askRotate, setAskRotate] = useState(false)
  const opts = useInstallOptions(node.interval, currentIface(node))

  useEffect(() => {
    let mounted = true
    api<{ token: string }>(`/nodes/${node.id}/token`)
      .then((res) => {
        if (mounted) setToken((prev) => prev || res.token)
      })
      .catch((err: Error) => {
        if (mounted) setFetchErr(err.message)
      })
    return () => {
      mounted = false
    }
  }, [node.id])

  const script =
    token && opts.iface.valid && opts.pubkey.valid
      ? installCommand(site, token, opts.interval.flag, opts.iface.flag, platform, opts.pubkey.flag)
      : ""

  const fallback = !token
    ? fetchErr
      ? `读取凭证失败：${fetchErr}`
      : "正在读取凭证…"
    : !opts.iface.valid
      ? "网卡名有误，改正后显示命令"
      : "运维公钥格式有误，改正后显示命令"

  async function rotateToken() {
    setRotating(true)
    try {
      const res = await api<{ token: string }>(`/nodes/${node.id}/token`, { method: "POST" })
      setToken(res.token)
      setFetchErr("")
      setAskRotate(false)
      toast.success("凭证已换发，需用新命令重装")
      onRotated()
    } catch (err) {
      toast.error((err as Error).message)
      api<{ token: string }>(`/nodes/${node.id}/token`)
        .then((res) => setToken(res.token))
        .catch(() => {})
    } finally {
      setRotating(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onOpenAutoFocus={(e) => e.preventDefault()} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{nameText(node.name)}</DialogTitle>
          {node.agent_version && <DialogDescription className="tnum">当前 agent v{node.agent_version}</DialogDescription>}
        </DialogHeader>
        <div className="space-y-5">
          <InstallOptionsSection opts={opts} />

          <section className="border-t pt-5">
            <CommandPanel
              title="安装命令"
              platform={platform}
              onPlatformChange={setPlatform}
              platformOptions={INSTALL_PLATFORMS}
              hint={INSTALL_HINTS[platform]}
              command={script}
              placeholder={fallback}
              commandClass="max-h-40 min-h-24"
            />
          </section>

          <OptionRow title="换发凭证" hint="旧凭证立即作废，agent 掉线，需用新命令重装">
            <Button variant="outline" size="sm" disabled={rotating} onClick={() => setAskRotate(true)}>
              换发
            </Button>
          </OptionRow>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            关闭
          </Button>
          <Button onClick={() => copy(script)} disabled={!script}>
            <Copy className="size-4" /> 复制
          </Button>
        </DialogFooter>
      </DialogContent>

      {askRotate && (
        <ConfirmDialog
          title={`给「${node.name}」换发凭证？`}
          description="旧凭证立即作废，agent 掉线，必须用新命令重装。仅在凭证可能泄露时使用。"
          confirmLabel="换发凭证"
          busy={rotating}
          onClose={() => setAskRotate(false)}
          onConfirm={rotateToken}
        />
      )}
    </Dialog>
  )
}
