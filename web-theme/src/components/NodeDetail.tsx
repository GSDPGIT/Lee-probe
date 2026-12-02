import { memo } from "@/lib/memo"
import { useEffect, useMemo, useState } from "preact/hooks"
import { api, type HistoryResponse, type Node } from "@/lib/api"
import type { TargetCurrency } from "@/lib/config"
import {
  carrierName,
  CountryFlag,
  EdgeTelemetryPills,
  RemarkPills,
  routePillClass,
  StatusBadge,
  TempBadge,
  WorkloadBadges,
} from "@/components/Badges"
import { LatencyChart, ResourceCharts } from "@/components/Charts"
import {
  IconActivity,
  IconAlert,
  IconArrowLeft,
  IconContainer,
  IconCpu,
  IconGpu,
  IconHardDrive,
  IconRefresh,
  IconRoute,
  IconServer,
  IconShare,
  IconShield,
  IconSparkles,
  OsIcon,
} from "@/components/Icons"
import { Meter, slaBarTone } from "@/components/Meter"
import { cn } from "@/lib/cn"
import {
  baseOf,
  bytes,
  cpuName,
  cycle,
  expiresIn,
  FOREVER,
  money,
  monthlyCost,
  monthUsage,
  osName,
  pair,
  percent,
  powerHoursText,
  rate,
  remainingValue,
  shortMoney,
  uptime,
} from "@/lib/format"
import { windows } from "@/lib/chartMath"
import { useI18n } from "@/lib/i18n"

export function hasHomelabTelemetry(node: Node): boolean {
  const m = node.online ? node.metrics : null
  if (!m) return false
  return Boolean(m.pve || m.ups || (m.zfs && m.zfs.length > 0))
}

export function hasNetSecurityTelemetry(node: Node): boolean {
  const m = node.online ? node.metrics : null
  return Boolean(
    (node.net_diag && node.net_diag !== "ok") ||
      (node.rbl_hits && node.rbl_hits.length > 0) ||
      (m?.ssh_failed && m.ssh_failed > 0),
  )
}

function DetailedUptimeStrip({
  bars,
  sla,
  online,
}: {
  bars?: number[] | null
  sla?: number | null
  online: boolean
}) {
  const { t } = useI18n()
  const list =
    bars && bars.length === 30
      ? bars
      : Array.from({ length: 30 }, (_, i) => (i === 29 ? (online ? 100 : 0) : 255))
  const now = Date.now()
  return (
    <div className="surface p-4">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground">{t("sla30dTitle")}</span>
          <span className="text-[11px] text-muted-foreground">30d SLA</span>
        </div>
        <span
          className={cn(
            "tnum text-sm font-semibold",
            sla == null ? "text-muted-foreground" : sla >= 99 ? "text-online" : sla >= 95 ? "text-warn" : "text-danger",
          )}
        >
          {sla != null ? `${sla.toFixed(2)}%` : "统计中"}
        </span>
      </div>
      <div className="grid grid-cols-30 gap-1">
        {list.map((v, idx) => {
          const daysAgo = 29 - idx
          const dateStr = new Date(now - daysAgo * 86_400_000).toLocaleDateString("zh-CN", {
            month: "2-digit",
            day: "2-digit",
          })
          const tip = v === 255 ? `${dateStr} · 未建档` : `${dateStr} · 在线率 ${v}%`
          return (
            <div
              key={idx}
              title={tip}
              className={cn("group relative h-7 rounded-[3px] transition-transform hover:scale-y-115", slaBarTone(v))}
            />
          )
        })}
      </div>
      <div className="mt-1.5 flex justify-between text-[11px] text-muted-foreground">
        <span>29 天前</span>
        <span>今日</span>
      </div>
    </div>
  )
}

function smartHealthBadge(health: string) {
  const h = (health || "ok").toLowerCase()
  if (h === "crit" || h === "critical" || h === "failed") {
    return { label: "CRIT 严重", cls: "bg-danger/15 text-danger ring-danger/30" }
  }
  if (h === "warn" || h === "warning") {
    return { label: "WARN 预警", cls: "bg-warn/16 text-warn ring-warn/35" }
  }
  return { label: "OK 健康", cls: "bg-online/12 text-online ring-online/25" }
}

export function NodeDetail({
  node,
  historyDays,
  showBilling,
  targetCurrency,
  onBack,
  onShare,
}: {
  node: Node
  historyDays: number
  showBilling: boolean
  targetCurrency: TargetCurrency
  onBack: () => void
  onShare: (node: Node) => void
}) {
  const { t } = useI18n()
  const m = node.online ? node.metrics : null
  const base = baseOf(node)
  const mUsed = monthUsage(node)
  const days = expiresIn(node)
  const rem = remainingValue(node, targetCurrency)
  const mCost = monthlyCost(node, targetCurrency)

  const memPct = m ? percent(m.mem_used, m.mem_total) : null
  const memCachedPct = m && m.mem_cached ? percent(m.mem_cached, m.mem_total) : null

  const gpus = m?.gpus ?? []
  const smartList = m?.smart ?? []
  const containers = m?.containers ?? []
  const cRunning = m?.containers_running ?? containers.filter((c) => c.state === "running").length
  const cTotal = m?.containers_total ?? containers.length
  const routes = m?.routes ?? []
  const unlocks = m?.unlocks ?? []
  const services = m?.services ?? []
  const hasServiceOrOom = services.length > 0 || (m?.oom_kills !== undefined && m.oom_kills >= 0)
  const showHomelab = hasHomelabTelemetry(node)
  const showNetSec = hasNetSecurityTelemetry(node)

  return (
    <div className="space-y-4">
      {/* Top Identity, Remark Pills & Share Action Bar */}
      <div className="surface flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 rounded-lg border bg-muted/50 px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            <IconArrowLeft className="size-3.5" />
            {t("backToList")}
          </button>
          <CountryFlag code={node.country} className="h-4 w-6" />
          <h1 className="truncate text-base font-semibold tracking-tight text-foreground sm:text-lg" title={node.name}>
            {node.name}
          </h1>
          <StatusBadge node={node} />
          {m?.temp && <TempBadge temp={m.temp} />}
          <WorkloadBadges node={node} />
          <EdgeTelemetryPills node={node} />
          {node.agent_version && (
            <span className="tnum rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
              Agent v{node.agent_version}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <RemarkPills node={node} />
          <button
            type="button"
            onClick={() => onShare(node)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-brand to-[oklch(0.62_0.17_200)] px-3 py-1.5 text-xs font-medium text-white shadow-xs transition-opacity hover:opacity-92"
          >
            <IconShare className="size-3.5" />
            {t("sharePoster")}
          </button>
        </div>
      </div>

      {/* 30-Day Interactive SLA Availability Strip */}
      <DetailedUptimeStrip bars={node.uptime_bars} sla={node.sla_30d} online={node.online} />

      {/* 4-Card Deep Hardware, Storage Mounts & Billing Spec Bento */}
      <div className="grid gap-3.5 md:grid-cols-2 xl:grid-cols-4">
        {/* Card 1: Processor, Virtualization, Steal & IOwait */}
        <div className="surface flex flex-col justify-between space-y-3 p-4">
          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <IconCpu className="size-3.5 text-brand" />
                {t("cpuCard")}
              </span>
              {node.virt && node.virt !== "none" && (
                <span className="rounded bg-muted px-1.5 py-px text-[10px] font-medium uppercase text-foreground/80">
                  {node.virt} · {node.arch}
                </span>
              )}
            </div>
            <div className="truncate text-xs font-semibold text-foreground" title={node.cpu_name}>
              {node.cpu_name ? `${cpuName(node.cpu_name)} × ${node.cpu_cores}核` : `${node.cpu_cores} 核处理器`}
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <OsIcon os={node.os} />
              <span className="truncate">{[osName(node.os), node.kernel].filter(Boolean).join(" · ") || "—"}</span>
            </div>
          </div>

          <div className="space-y-2 border-t border-border/60 pt-2.5">
            <Meter
              label="实时 CPU"
              pct={m ? m.cpu : null}
              foot={m ? `Load: ${m.load.map((v) => v.toFixed(2)).join(" / ")}` : "—"}
            />
            <div className="tnum grid grid-cols-3 gap-1.5 text-[11px]">
              <div className="rounded-md bg-muted/55 px-2 py-1">
                <div className="text-[10px] text-muted-foreground">Steal 超售</div>
                <div className={cn("font-semibold", (m?.cpu_steal ?? 0) >= 5 ? "text-warn" : "text-foreground")}>
                  {m?.cpu_steal !== undefined ? `${m.cpu_steal.toFixed(2)}%` : "—"}
                </div>
              </div>
              <div className="rounded-md bg-muted/55 px-2 py-1">
                <div className="text-[10px] text-muted-foreground">I/O Wait</div>
                <div className={cn("font-semibold", (m?.cpu_iowait ?? 0) >= 10 ? "text-warn" : "text-foreground")}>
                  {m?.cpu_iowait !== undefined ? `${m.cpu_iowait.toFixed(2)}%` : "—"}
                </div>
              </div>
              <div className="rounded-md bg-muted/55 px-2 py-1">
                <div className="text-[10px] text-muted-foreground">核心温度</div>
                <div className={cn("font-semibold", (m?.temp ?? 0) >= 75 ? "text-danger" : "text-foreground")}>
                  {m?.temp ? `${m.temp.toFixed(1)}°C` : "—"}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Card 2: Dual-segment Memory, Cache & Swap */}
        <div className="surface flex flex-col justify-between space-y-3 p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <IconServer className="size-3.5 text-brand" />
              {t("memCard")}
            </span>
            <span className="tnum font-medium text-foreground">{bytes(node.mem_total)}</span>
          </div>

          <Meter
            label="物理内存 (含缓存双段)"
            pct={memPct}
            secondaryPct={memCachedPct}
            foot={
              m
                ? `已用 ${bytes(m.mem_used)}${m.mem_cached ? ` · 缓存 ${bytes(m.mem_cached)}` : ""}`
                : bytes(node.mem_total)
            }
          />

          <div className="space-y-2 border-t border-border/60 pt-2.5">
            <Meter
              label="Swap 交换分区"
              pct={node.swap_total > 0 && m ? percent(m.swap_used, m.swap_total) : null}
              empty={node.swap_total > 0 ? "—" : "未启用"}
              foot={
                node.swap_total > 0
                  ? m
                    ? pair(m.swap_used, node.swap_total)
                    : bytes(node.swap_total)
                  : "0 B"
              }
            />
          </div>
        </div>

        {/* Card 3: Disk I/O & Per-Mount Partitions (`disks` array) */}
        <div className="surface flex flex-col justify-between space-y-3 p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <IconHardDrive className="size-3.5 text-brand" />
              {t("diskCard")}
            </span>
            <span className="tnum font-medium text-foreground">{bytes(node.disk_total)}</span>
          </div>

          <div className="tnum grid grid-cols-2 gap-2 rounded-lg bg-muted/50 px-2.5 py-1.5 text-[11px]">
            <div>
              <span className="text-muted-foreground">读速率 </span>
              <span className="font-semibold text-foreground">{m ? rate(m.disk_read ?? 0) : "—"}</span>
            </div>
            <div>
              <span className="text-muted-foreground">写速率 </span>
              <span className="font-semibold text-foreground">{m ? rate(m.disk_write ?? 0) : "—"}</span>
            </div>
          </div>

          <div className="max-h-36 space-y-2 overflow-y-auto pr-0.5">
            {m?.disks && m.disks.length > 0 ? (
              m.disks.map((d) => (
                <Meter
                  key={d.mount}
                  label={`${d.mount} (${d.fs})`}
                  pct={percent(d.used, d.total)}
                  foot={pair(d.used, d.total)}
                />
              ))
            ) : (
              <Meter
                label="总存储空间"
                pct={m ? percent(m.disk_used, m.disk_total) : null}
                foot={m ? pair(m.disk_used, m.disk_total) : bytes(node.disk_total)}
              />
            )}
          </div>
        </div>

        {/* Card 4: Network Connections, Traffic Reset & Billing Valuation */}
        <div className="surface flex flex-col justify-between space-y-3 p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <IconActivity className="size-3.5 text-online" />
              {t("netCard")}
            </span>
            {node.traffic_reset_day > 0 && (
              <span className="tnum rounded bg-muted px-1.5 py-px text-[10px]">
                每月 {node.traffic_reset_day} 日重置
              </span>
            )}
          </div>

          <Meter
            label="当月套餐流量"
            pct={node.traffic_limit > 0 ? percent(mUsed, node.traffic_limit) : null}
            empty={FOREVER}
            foot={
              node.traffic_limit > 0
                ? pair(mUsed, node.traffic_limit, base)
                : `${bytes(mUsed, undefined, base)} / 无上限`
            }
          />

          <div className="tnum space-y-1.5 border-t border-border/60 pt-2 text-[11px]">
            <div className="flex justify-between">
              <span className="text-muted-foreground">连接与进程</span>
              <span className="font-medium text-foreground">
                {m ? `TCP ${m.tcp} · UDP ${m.udp} · ${m.procs} 进程` : "—"}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">今日 / 总流量</span>
              <span className="font-medium text-foreground">
                {bytes(node.day_rx + node.day_tx, undefined, base)} / {bytes(node.total_rx + node.total_tx, undefined, base)}
              </span>
            </div>
            {showBilling && (
              <div className="flex flex-wrap items-center justify-between gap-1 pt-0.5">
                <span className="text-muted-foreground">
                  {node.price > 0 ? `${money(node.price, node.currency)}/${cycle(node.billing_cycle)}` : "免费节点"}
                </span>
                <span className="font-semibold text-online">
                  {rem !== null && rem > 0
                    ? `剩 ${shortMoney(rem, targetCurrency)} (${days}天)`
                    : mCost > 0
                      ? `月均 ${shortMoney(mCost, targetCurrency)}`
                      : days !== null
                        ? `${days}天后到期`
                        : "长期有效"}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* v5.0 Progressive Disclosure: Homelab Host Matrix & Border/Security Diagnosis (UI Iron Rule #1) */}
      {(showHomelab || showNetSec) && (
        <div className={cn("grid gap-3.5", showHomelab && showNetSec ? "lg:grid-cols-2" : "grid-cols-1")}>
          {/* Homelab Host Matrix (PVE / UPS / ZFS) — ONLY rendered when present */}
          {showHomelab && m && (
            <div className="surface space-y-3.5 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  <IconServer className="size-4 text-brand" />
                  {t("homelabTitle")}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {[m.pve && "Proxmox VE", m.ups && "NUT/APC UPS", m.zfs?.length && "ZFS Pool"]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                {m.pve && (
                  <div className="space-y-2.5 rounded-xl border border-border/70 bg-muted/25 p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">Proxmox VE 虚拟化实例</span>
                      <span className="tnum rounded bg-brand/12 px-1.5 py-0.5 text-[10px] font-semibold text-brand">
                        {m.pve.lxc_running + m.pve.qemu_running} / {m.pve.lxc_total + m.pve.qemu_total} 运行
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <Meter
                        label="LXC 容器"
                        pct={m.pve.lxc_total > 0 ? percent(m.pve.lxc_running, m.pve.lxc_total) : 0}
                        foot={`${m.pve.lxc_running} / ${m.pve.lxc_total}`}
                      />
                      <Meter
                        label="QEMU 虚拟机"
                        pct={m.pve.qemu_total > 0 ? percent(m.pve.qemu_running, m.pve.qemu_total) : 0}
                        foot={`${m.pve.qemu_running} / ${m.pve.qemu_total}`}
                      />
                    </div>
                  </div>
                )}

                {m.ups && (
                  <div className="space-y-2.5 rounded-xl border border-border/70 bg-muted/25 p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">UPS 不间断电源</span>
                      <span
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset",
                          m.ups.status.toUpperCase().includes("LB")
                            ? "bg-danger/15 text-danger ring-danger/30"
                            : m.ups.status.toUpperCase().includes("OB")
                              ? "bg-warn/16 text-warn ring-warn/32"
                              : "bg-online/12 text-online ring-online/25",
                        )}
                      >
                        {m.ups.status.toUpperCase().includes("OB") ? t("upsOnBattery") : `⚡ ${m.ups.status}`}
                      </span>
                    </div>
                    <Meter
                      label="电池电量"
                      pct={m.ups.charge_pct ?? 100}
                      foot={[
                        m.ups.runtime_secs != null ? `续航 ${uptime(m.ups.runtime_secs)}` : "",
                        m.ups.load_pct != null ? `负载 ${Math.round(m.ups.load_pct)}%` : "",
                        m.ups.power_w != null ? `${Math.round(m.ups.power_w)}W` : "",
                      ]
                        .filter(Boolean)
                        .join(" · ") || "市电稳压保护中"}
                    />
                  </div>
                )}
              </div>

              {m.zfs && m.zfs.length > 0 && (
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {m.zfs.map((pool) => {
                    const st = (pool.health || "ONLINE").toUpperCase()
                    const healthy = st === "ONLINE"
                    const degraded = st === "DEGRADED"
                    return (
                      <div
                        key={pool.name}
                        className="space-y-2 rounded-xl border border-border/70 bg-muted/25 p-3 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-foreground">zpool · {pool.name}</span>
                          <span
                            className={cn(
                              "rounded px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset",
                              healthy
                                ? "bg-online/12 text-online ring-online/25"
                                : degraded
                                  ? "bg-warn/16 text-warn ring-warn/32"
                                  : "bg-danger/15 text-danger ring-danger/30",
                            )}
                          >
                            {st}
                          </span>
                        </div>
                        <Meter
                          label="阵列已分配容量"
                          pct={percent(pool.alloc, pool.size)}
                          foot={pair(pool.alloc, pool.size)}
                        />
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* Network Security & Cross-Border Diagnosis — ONLY rendered when present */}
          {showNetSec && (
            <div className="surface space-y-3.5 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  <IconShield className="size-4 text-warn" />
                  {t("netSecTitle")}
                </span>
                <span className="text-[11px] text-muted-foreground">跨境可达性 / RBL 信誉 / SSH 审计</span>
              </div>

              {node.net_diag && node.net_diag !== "ok" && (
                <div className="space-y-2 rounded-xl border border-border/70 bg-muted/25 p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">跨境连通性三态诊断</span>
                    <IconAlert className="size-3.5 text-warn" />
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        ["true_down", t("trueDown"), "Agent 失联且全网不可达"],
                        ["port_blocked", t("portBlocked"), "ICMP 通但业务 TCP 阻断"],
                        ["ip_blocked", t("ipBlocked"), "Agent 在线但跨境全阻断"],
                      ] as const
                    ).map(([stateKey, label, desc]) => {
                      const active = node.net_diag === stateKey
                      return (
                        <div
                          key={stateKey}
                          className={cn(
                            "rounded-lg border p-2 transition-colors",
                            active
                              ? stateKey === "port_blocked"
                                ? "border-warn/45 bg-warn/12 text-warn"
                                : "border-danger/45 bg-danger/12 text-danger"
                              : "border-border/60 bg-background/40 text-muted-foreground opacity-55",
                          )}
                        >
                          <div className="font-semibold">{label}</div>
                          <div className="mt-0.5 text-[10px] leading-snug opacity-85">{desc}</div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {node.rbl_hits && node.rbl_hits.length > 0 && (
                <div className="space-y-2 rounded-xl border border-danger/30 bg-danger/[0.04] p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">IP 国际信誉黑名单 (RBL/DNSBL)</span>
                    <span className="tnum rounded bg-danger/15 px-1.5 py-0.5 text-[10px] font-semibold text-danger">
                      命中 {node.rbl_hits.length} 项
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {node.rbl_hits.map((zone) => (
                      <span
                        key={zone}
                        className="rounded-md bg-danger/14 px-2 py-0.5 font-mono text-[11px] font-medium text-danger ring-1 ring-inset ring-danger/28"
                      >
                        {zone}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {m?.ssh_failed !== undefined && m.ssh_failed > 0 && (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-3 text-xs">
                  <div className="flex items-center gap-2">
                    <IconShield className="size-4 text-online" />
                    <div>
                      <div className="font-semibold text-foreground">{t("sshBlockedLabel")}</div>
                      <div className="text-[10.5px] text-muted-foreground">/var/log/btmp · auth.log 实时安全审计</div>
                    </div>
                  </div>
                  <span className="tnum rounded-lg bg-warn/15 px-2.5 py-1 text-sm font-bold text-warn ring-1 ring-inset ring-warn/30">
                    {m.ssh_failed.toLocaleString("en-US")} 次
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* v4.0 Carrier Return-Routes, Streaming/AI Unlocks & Watched Services + OOM Health */}
      {(routes.length > 0 || unlocks.length > 0) && (
        <div className={cn("grid gap-3.5", routes.length > 0 && unlocks.length > 0 ? "lg:grid-cols-2" : "grid-cols-1")}>
          {/* Carrier Return-Route Fingerprint Panel */}
          {routes.length > 0 && (
            <div className="surface space-y-3 p-4">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  <IconRoute className="size-4 text-[oklch(0.74_0.15_80)]" />
                  三网回程路由指纹 ({routes.length} 线路)
                </span>
                <span className="text-[11px] text-muted-foreground">回程 ASN / 下一跳指纹</span>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-3">
                {routes.map((r, idx) => (
                  <div
                    key={`${r.carrier}-${idx}`}
                    className="flex flex-col justify-between gap-2 rounded-xl border border-border/70 bg-muted/25 p-3"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="text-xs font-semibold text-foreground">
                        {carrierName(r.carrier)} ({r.carrier})
                      </span>
                      {r.rtt_ms != null && (
                        <span className="tnum rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground/85">
                          {r.rtt_ms} ms
                        </span>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={cn(
                          "inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset",
                          routePillClass(r.line),
                        )}
                      >
                        {r.line}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[10.5px] text-muted-foreground" title={r.detail}>
                      {r.detail || "直连路由"}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Streaming & AI Unlock Matrix Panel */}
          {unlocks.length > 0 && (
            <div className="surface space-y-3 p-4">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  <IconSparkles className="size-4 text-online" />
                  流媒体与 AI 解锁检测
                </span>
                <span className="tnum text-[11px] text-muted-foreground">
                  已解锁 {unlocks.filter((u) => u.status === "ok" || u.status === "org").length} / {unlocks.length}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {unlocks.map((u, idx) => {
                  const isOk = u.status === "ok"
                  const isOrg = u.status === "org"
                  return (
                    <div
                      key={`${u.service}-${idx}`}
                      className={cn(
                        "flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-xs",
                        isOk
                          ? "border-online/25 bg-online/[0.04]"
                          : isOrg
                            ? "border-warn/30 bg-warn/[0.04]"
                            : "border-border/70 bg-muted/20 opacity-75",
                      )}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-semibold text-foreground">{u.service}</div>
                        <div className="mt-0.5 text-[10px] text-muted-foreground">
                          {isOk ? "原生全量解锁" : isOrg ? "仅自制剧 (Org)" : "未解锁"}
                        </div>
                      </div>
                      <span
                        className={cn(
                          "shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset",
                          isOk
                            ? "bg-online/14 text-online ring-online/28"
                            : isOrg
                              ? "bg-warn/15 text-warn ring-warn/30"
                              : "bg-danger/12 text-danger ring-danger/25",
                        )}
                      >
                        {isOk ? (u.region ? `✓ ${u.region}` : "✓ OK") : isOrg ? (u.region || "ORG") : "✕ NO"}
                      </span>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Watched Services & Kernel OOM Health Panel */}
      {hasServiceOrOom && (
        <div className="surface space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
              <IconShield className="size-4 text-brand" />
              关键服务进程守护与内核 OOM 健康
            </span>
            <div className="tnum flex flex-wrap items-center gap-2 text-[11px]">
              {m?.oom_kills !== undefined && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium ring-1 ring-inset",
                    m.oom_kills > 0
                      ? "bg-danger/14 font-semibold text-danger ring-danger/30"
                      : "bg-online/12 text-online ring-online/25",
                  )}
                >
                  {m.oom_kills > 0 ? `⚠ 累计 OOM Kill ×${m.oom_kills}` : "✓ 内核零 OOM Kill"}
                </span>
              )}
              {services.length > 0 && (
                <span className="rounded-full bg-muted px-2.5 py-0.5 font-medium text-foreground/85">
                  正常 {services.filter((s) => s.ok).length} / 总计 {services.length}
                </span>
              )}
            </div>
          </div>

          {services.length > 0 && (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {services.map((s, idx) => (
                <div
                  key={`${s.target}-${idx}`}
                  className={cn(
                    "flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 text-xs",
                    s.ok ? "border-border/70 bg-muted/20" : "border-danger/35 bg-danger/[0.05]",
                  )}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className={cn("size-2 shrink-0 rounded-full", s.ok ? "bg-online dot-pulse" : "bg-danger")} />
                      <span className="truncate font-semibold text-foreground" title={s.name}>
                        {s.name}
                      </span>
                      <span className="rounded bg-muted px-1 py-px font-mono text-[9px] uppercase text-muted-foreground">
                        {s.kind}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground" title={s.target}>
                      {s.target}
                    </div>
                  </div>
                  <span
                    className={cn(
                      "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold",
                      s.ok ? "bg-online/12 text-online" : "bg-danger/15 text-danger",
                    )}
                  >
                    {s.detail || (s.ok ? "active" : "down")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* v3.0 Deep Hardware & Container Observability Panels (Rendered only when data is reported) */}
      {(gpus.length > 0 || smartList.length > 0) && (
        <div className={cn("grid gap-3.5", gpus.length > 0 && smartList.length > 0 ? "lg:grid-cols-2" : "grid-cols-1")}>
          {/* GPU Compute Telemetry Card */}
          {gpus.length > 0 && (
            <div className="surface space-y-3 p-4">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  <IconGpu className="size-4 text-[oklch(0.64_0.20_300)]" />
                  GPU 算力与显存监控 ({gpus.length} 卡)
                </span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {gpus.map((g, idx) => (
                  <div
                    key={`${g.name}-${idx}`}
                    className="space-y-2.5 rounded-xl border border-border/70 bg-muted/25 p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-foreground" title={g.name}>
                        {g.name}
                      </span>
                      <div className="tnum flex shrink-0 items-center gap-1.5 text-[10px]">
                        <TempBadge temp={g.temp} />
                        {g.power_w !== undefined && g.power_w > 0 && (
                          <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground/85">
                            {Math.round(g.power_w)}W
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <Meter label="核心利用率" pct={g.util} foot="Shader / Tensor" />
                      <Meter
                        label="VRAM 显存"
                        pct={percent(g.mem_used, g.mem_total)}
                        foot={pair(g.mem_used, g.mem_total)}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Disk S.M.A.R.T. Health & Lifespan Card */}
          {smartList.length > 0 && (
            <div className="surface space-y-3 p-4">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  <IconHardDrive className="size-4 text-online" />
                  物理硬盘 S.M.A.R.T. 健康寿命 ({smartList.length} 盘)
                </span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {smartList.map((s) => {
                  const hb = smartHealthBadge(s.health)
                  const wear = s.wear_pct ?? 0
                  return (
                    <div
                      key={s.device}
                      className="space-y-2.5 rounded-xl border border-border/70 bg-muted/25 p-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-foreground" title={s.model}>
                            {s.model || s.device}
                          </div>
                          <div className="tnum mt-0.5 text-[11px] text-muted-foreground">
                            /dev/{s.device} · 通电 {powerHoursText(s.power_hours)}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {s.temp !== undefined && s.temp > 0 && <TempBadge temp={s.temp} />}
                          <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset", hb.cls)}>
                            {hb.label}
                          </span>
                        </div>
                      </div>
                      {s.wear_pct !== undefined && (
                        <Meter
                          label="闪存/介质磨损度"
                          pct={wear}
                          foot={`已磨损 ${wear}% · 剩余寿命 ${Math.max(0, 100 - wear)}%`}
                        />
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Docker / Podman Container Matrix */}
      {containers.length > 0 && (
        <div className="surface space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
              <IconContainer className="size-4 text-[oklch(0.68_0.14_205)]" />
              Docker / Podman 容器状态矩阵
            </span>
            <span className="tnum rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-foreground/85">
              运行中 {cRunning} / 总计 {cTotal}
            </span>
          </div>

          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {containers.map((c) => {
              const running = c.state === "running"
              return (
                <div
                  key={c.name}
                  className={cn(
                    "flex flex-col justify-between gap-2 rounded-xl border p-3 text-xs transition-colors",
                    running
                      ? "border-border/70 bg-muted/20 hover:bg-muted/35"
                      : "border-warn/35 bg-warn/[0.04]",
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={cn(
                            "size-2 shrink-0 rounded-full",
                            running ? "bg-online dot-pulse" : "bg-warn",
                          )}
                        />
                        <span className="truncate font-semibold text-foreground" title={c.name}>
                          {c.name}
                        </span>
                      </div>
                      {c.image && (
                        <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground" title={c.image}>
                          {c.image}
                        </div>
                      )}
                    </div>
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-px text-[10px] font-medium",
                        running ? "bg-online/12 text-online" : "bg-warn/15 text-warn",
                      )}
                    >
                      {c.state}
                    </span>
                  </div>

                  <div className="tnum flex items-center justify-between border-t border-border/50 pt-1.5 text-[11px] text-muted-foreground">
                    <span className="truncate">{c.status || "—"}</span>
                    <span className="shrink-0 font-medium text-foreground/90">
                      CPU {c.cpu.toFixed(1)}% · {bytes(c.mem)}
                    </span>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Historical Time-Series Charts Section (Memoized against 2s live ticks) */}
      <NodeHistorySection
        nodeId={node.id}
        historyDays={historyDays}
        memTotal={node.mem_total}
        diskTotal={node.disk_total}
      />
    </div>
  )
}

const NodeHistorySection = memo(function NodeHistorySection({
  nodeId,
  historyDays,
  memTotal,
  diskTotal,
}: {
  nodeId: number
  historyDays: number
  memTotal: number
  diskTotal: number
}) {
  const rangeOptions = useMemo(() => windows(Math.max(historyDays, 1)), [historyDays])
  const [hours, setHours] = useState(() => (rangeOptions.some((r) => r.hours === 24) ? 24 : rangeOptions[0].hours))
  const [section, setSection] = useState<"all" | "resources" | "latency">("all")
  const [attempt, setAttempt] = useState(0)

  const queryKey = `${nodeId}/${hours}/${section}/${attempt}`
  const [state, setState] = useState<{ key: string; data: HistoryResponse | null; err: string }>({
    key: "",
    data: null,
    err: "",
  })

  useEffect(() => {
    let active = true
    const points = Math.min(1440, Math.max(360, Math.round(globalThis.innerWidth * (globalThis.devicePixelRatio || 1))))
    const seriesParam = section === "resources" ? "&series=metrics" : section === "latency" ? "&series=ping" : ""
    api<HistoryResponse>(`/nodes/${nodeId}/metrics?hours=${hours}&points=${points}${seriesParam}`)
      .then((res) => {
        if (active) setState({ key: queryKey, data: res, err: "" })
      })
      .catch((e: Error) => {
        if (active) setState({ key: queryKey, data: null, err: e.message })
      })
    return () => {
      active = false
    }
  }, [queryKey, nodeId, hours, section])

  const loading = state.key !== queryKey
  const data = state.key === queryKey ? state.data : null
  const err = state.key === queryKey ? state.err : ""

  return (
    <section className="space-y-3.5 pt-1">
      {/* Range & Chart Mode Switcher */}
      <div className="surface flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5">
        <div className="inline-flex rounded-lg bg-muted p-0.5 text-xs">
          {(
            [
              ["all", "全景视图"],
              ["resources", "系统遥测 (4图联动)"],
              ["latency", "三网延迟与丢包"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setSection(key)}
              className={cn(
                "rounded-md px-2.5 py-1 font-medium transition-colors",
                section === key ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex flex-wrap rounded-lg bg-muted p-0.5 text-xs">
            {rangeOptions.map((r) => (
              <button
                key={r.hours}
                type="button"
                onClick={() => setHours(r.hours)}
                className={cn(
                  "rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                  hours === r.hours ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {r.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
            title="刷新历史图表"
            className="inline-flex size-7 items-center justify-center rounded-lg border bg-card text-muted-foreground hover:text-foreground"
          >
            <IconRefresh className={cn("size-3.5", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="surface h-52 animate-pulse bg-muted/40" />
          ))}
        </div>
      ) : err ? (
        <div className="surface py-12 text-center text-sm text-danger">
          读取历史监控数据失败：{err}
          <button type="button" onClick={() => setAttempt((n) => n + 1)} className="ml-2 underline">
            重试
          </button>
        </div>
      ) : data ? (
        <div className="space-y-4">
          {section !== "latency" &&
            (data.metrics.length > 0 ? (
              <ResourceCharts points={data.metrics} hours={hours} memTotal={memTotal} diskTotal={diskTotal} />
            ) : (
              <div className="surface py-12 text-center text-sm text-muted-foreground">
                该时间窗口暂无系统资源采样记录
              </div>
            ))}

          {section !== "resources" && (
            <LatencyChart ping={data.ping} probes={data.probes} loss={data.loss} hours={hours} />
          )}
        </div>
      ) : null}
    </section>
  )
})
