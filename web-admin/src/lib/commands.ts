import { provisioningSite } from "./api.ts"

export type CommandPlatform = "unix" | "windows"

function scriptCommand(site: string, args: (site: string) => string[]) {
  site = provisioningSite(site)
  return site && `curl -fsSL ${site}/install.sh | sh -s -- ${args(site).join(" ")}`
}

function psScriptCommand(site: string, args: (site: string) => string[]) {
  site = provisioningSite(site)
  if (!site) return ""
  const suffix = args(site).join(" ")
  return `powershell -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm '${site}/install.ps1'))) ${suffix}"`
}

const SAFE_PUBKEY = /^[A-Za-z0-9+/=_-]{32,128}$/

function pubkeyArg(pubkey: string | undefined, ps = false) {
  const clean = pubkey?.trim() ?? ""
  if (!clean || !SAFE_PUBKEY.test(clean)) return []
  return [ps ? `-AdminPubkey '${clean}'` : `--admin-pubkey ${clean}`]
}

export function installCommand(
  site: string,
  token: string,
  seconds: number | undefined,
  iface: string | undefined,
  platform: CommandPlatform = "unix",
  adminPubkey?: string,
) {
  if (platform === "windows") {
    return psScriptCommand(site, (s) => [
      `-Server '${s}'`,
      `-Token '${token}'`,
      ...psIntervalArg(seconds),
      ...psIfaceArg(iface),
      ...pubkeyArg(adminPubkey, true),
    ])
  }
  return scriptCommand(site, (s) => [
    `--server ${s}`,
    `--token ${token}`,
    ...intervalArg(seconds),
    ...ifaceArg(iface),
    ...pubkeyArg(adminPubkey, false),
  ])
}

function intervalArg(seconds: number | undefined) {
  return seconds === undefined ? [] : [`--interval ${seconds}`]
}

function psIntervalArg(seconds: number | undefined) {
  return seconds === undefined ? [] : [`-Interval ${seconds}`]
}

function ifaceArg(iface: string | undefined) {
  return iface === undefined ? [] : [`--iface ${iface || "''"}`]
}

function psIfaceArg(iface: string | undefined) {
  return iface === undefined ? [] : [`-Iface '${iface}'`]
}

export function registerCommand(
  site: string,
  key: string,
  seconds: number | undefined,
  iface: string | undefined,
  platform: CommandPlatform = "unix",
  adminPubkey?: string,
) {
  if (platform === "windows") {
    return psScriptCommand(site, (s) => [
      `-Server '${s}'`,
      `-Register '${key}'`,
      ...psIntervalArg(seconds),
      ...psIfaceArg(iface),
      ...pubkeyArg(adminPubkey, true),
    ])
  }
  return scriptCommand(site, (s) => [
    `--server ${s}`,
    `--register ${key}`,
    ...intervalArg(seconds),
    ...ifaceArg(iface),
    ...pubkeyArg(adminPubkey, false),
  ])
}

export function uninstallCommand(site: string, platform: CommandPlatform = "unix") {
  return platform === "windows"
    ? psScriptCommand(site, () => ["-Uninstall"])
    : scriptCommand(site, () => ["--uninstall"])
}

export function upgradeCommand(site: string, platform: CommandPlatform = "unix") {
  return platform === "windows"
    ? psScriptCommand(site, () => ["-Upgrade"])
    : scriptCommand(site, () => ["--upgrade"])
}
