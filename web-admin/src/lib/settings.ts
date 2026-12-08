import { useEffect, useState } from "react"
import { toast } from "sonner"

import { api } from "./api.ts"

export type Settings = Record<string, string | boolean | number | string[]>

export type NotifySettingKey =
  | "notify_grace"
  | "notify_traffic"
  | "notify_expiry"
  | "notify_login"
  | "notify_cpu"
  | "notify_mem"
  | "notify_disk"
  | "notify_loss"
  | "notify_loss_mins"
  | "notify_metric_mins"
  | "notify_cert"
  | "notify_container"
  | "notify_smart"
  | "notify_service"
  | "notify_oom"
  | "notify_ssh"
  | "notify_rbl"
  | "notify_domain"
  | "notify_push"
  | "notify_homelab"

export type ThresholdKey = Exclude<
  NotifySettingKey,
  | "notify_login"
  | "notify_container"
  | "notify_smart"
  | "notify_service"
  | "notify_oom"
  | "notify_ssh"
  | "notify_rbl"
  | "notify_domain"
  | "notify_push"
  | "notify_homelab"
>

export type ThresholdRule<K extends ThresholdKey = ThresholdKey> = {
  key: K
  label: string
  min: number
  max: number
  fallback: string
}

export const NOTIFY_BASE_RULES: ThresholdRule<"notify_grace" | "notify_traffic" | "notify_expiry">[] = [
  { key: "notify_grace", label: "离线宽限期", min: 1, max: 30, fallback: "3" },
  { key: "notify_traffic", label: "流量提醒", min: 0, max: 100, fallback: "80" },
  { key: "notify_expiry", label: "到期提醒", min: 0, max: 365, fallback: "7" },
]

export const NOTIFY_RESOURCE_RULES: ThresholdRule<
  "notify_cpu" | "notify_mem" | "notify_disk" | "notify_loss" | "notify_loss_mins" | "notify_metric_mins" | "notify_cert"
>[] = [
  { key: "notify_cpu", label: "CPU 高负载阈值", min: 0, max: 100, fallback: "0" },
  { key: "notify_mem", label: "内存高占用阈值", min: 0, max: 100, fallback: "0" },
  { key: "notify_disk", label: "磁盘满载阈值", min: 0, max: 100, fallback: "0" },
  { key: "notify_loss", label: "探测丢包率阈值", min: 0, max: 100, fallback: "0" },
  { key: "notify_loss_mins", label: "丢包防抖时长", min: 0, max: 30, fallback: "0" },
  { key: "notify_metric_mins", label: "负载防抖时长", min: 0, max: 30, fallback: "0" },
  { key: "notify_cert", label: "HTTPS 证书到期预警", min: 0, max: 365, fallback: "14" },
]

/**
 * Validates and normalizes integer string thresholds sent to `PUT /api/settings`.
 * An empty string falls back to `"0"` for optional thresholds (`min === 0`) or the
 * rule's default, and out-of-range or non-integer values return a readable message.
 */
export function normalizeNotifyPatch<K extends ThresholdKey>(
  rules: ThresholdRule<K>[],
  read: (key: K) => string,
): { ok: true; patch: Record<string, string>; error?: undefined } | { ok: false; patch?: undefined; error: string } {
  const patch: Record<string, string> = {}
  for (const rule of rules) {
    const raw = read(rule.key).trim()
    const text = raw === "" ? (rule.min === 0 ? "0" : rule.fallback) : raw
    const num = Number(text)
    if (!Number.isInteger(num) || num < rule.min || num > rule.max) {
      return { ok: false, error: `「${rule.label}」需填写 ${rule.min}–${rule.max} 之间的整数` }
    }
    patch[rule.key] = String(num)
  }
  return { ok: true, patch }
}

/** The zones the hub's tzdata lists, which its time-zone boxes offer. */
export const zonesOf = (s: Settings | null): string[] => (Array.isArray(s?.timezones) ? s.timezones : [])

/** Zones stored in the settings or on nodes that the hub's host no longer resolves. */
export const unresolvedOf = (s: Settings | null): string[] =>
  Array.isArray(s?.timezones_unresolved) ? s.timezones_unresolved : []

// Three pages write settings, and each loads only what it displays. `quiet` is
// for a reader with defaults to fall back on; on a page that writes them, a
// failed load leaves the form empty, so it is said.
export function useSettings(quiet = false, enabled = true) {
  const [s, setS] = useState<Settings | null>(null)
  const reload = () =>
    api<Settings>("/settings")
      .then(setS)
      .catch((e: Error) => {
        if (!quiet) toast.error(e.message)
      })
  useEffect(() => {
    if (!enabled) return
    api<Settings>("/settings").then(setS).catch((e: Error) => quiet || toast.error(e.message))
  }, [quiet, enabled])
  return {
    s,
    reload,
    set: (k: string, v: string) => setS((old) => ({ ...(old ?? {}), [k]: v })),
    // Resolves to whether the hub took the patch; a failure is already toasted.
    save: async (patch: Record<string, string>, done = "已保存") => {
      try {
        await api("/settings", { method: "PUT", body: JSON.stringify(patch) })
      } catch (e) {
        toast.error((e as Error).message)
        return false
      }
      toast.success(done)
      // Only the saved keys, the `*_set` flags and what the hub derives from
      // them (the address it recognizes, the offset dates follow) are taken: a
      // credential comes back as a flag, so the typed value must not linger,
      // while another card's unsaved edits on the same page must survive. A
      // failed read leaves the form as typed; the save itself stands.
      try {
        const fresh = await api<Settings>("/settings")
        setS((old) => {
          const next = { ...old }
          for (const key of [...Object.keys(patch), "your_address", "timezone_offset", "backup_last_at", "backup_last_success_at", "backup_last_status", "backup_last_filename", "backup_last_sha256", "backup_last_target"]) {
            next[key] = fresh[key]
          }
          for (const [key, value] of Object.entries(fresh)) if (key.endsWith("_set")) next[key] = value
          return next
        })
      } catch (e) {
        toast.error((e as Error).message)
      }
      return true
    },
  }
}
