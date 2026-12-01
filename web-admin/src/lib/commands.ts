import { provisioningSite } from "./api.ts"

export type CommandPlatform = "unix" | "windows"

// Each command runs the hub's own install.sh (Unix: Linux systemd / Alpine OpenRC /
// OpenWrt procd / macOS launchd / FreeBSD rc.d) or install.ps1 (Windows PowerShell)
// and is offered only on an https domain entry.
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

// Built here rather than fetched: the install dialog reads the token on its own,
// so viewing an install command is a read rather than an action. Reissuing one to
// display it would take the running agent offline.
export function installCommand(
  site: string,
  token: string,
  seconds: number | undefined,
  iface: string | undefined,
  platform: CommandPlatform = "unix",
) {
  if (platform === "windows") {
    return psScriptCommand(site, (s) => [
      `--server '${s}'`,
      `--token '${token}'`,
      ...psIntervalArg(seconds),
      ...psIfaceArg(iface),
    ])
  }
  return scriptCommand(site, (s) => [`--server ${s}`, `--token ${token}`, ...intervalArg(seconds), ...ifaceArg(iface)])
}

function intervalArg(seconds: number | undefined) {
  return seconds === undefined ? [] : [`--interval ${seconds}`]
}

function psIntervalArg(seconds: number | undefined) {
  return seconds === undefined ? [] : [`--interval ${seconds}`]
}

function ifaceArg(iface: string | undefined) {
  return iface === undefined ? [] : [`--iface ${iface || "''"}`]
}

function psIfaceArg(iface: string | undefined) {
  return iface === undefined ? [] : [`--iface '${iface}'`]
}

// One command for a batch of machines.
export function registerCommand(
  site: string,
  key: string,
  seconds: number | undefined,
  iface: string | undefined,
  platform: CommandPlatform = "unix",
) {
  if (platform === "windows") {
    return psScriptCommand(site, (s) => [
      `--server '${s}'`,
      `--register '${key}'`,
      ...psIntervalArg(seconds),
      ...psIfaceArg(iface),
    ])
  }
  return scriptCommand(site, (s) => [`--server ${s}`, `--register ${key}`, ...intervalArg(seconds), ...ifaceArg(iface)])
}

export function uninstallCommand(site: string, platform: CommandPlatform = "unix") {
  return platform === "windows"
    ? psScriptCommand(site, () => ["--uninstall"])
    : scriptCommand(site, () => ["--uninstall"])
}

export function upgradeCommand(site: string, platform: CommandPlatform = "unix") {
  return platform === "windows"
    ? psScriptCommand(site, () => ["--upgrade"])
    : scriptCommand(site, () => ["--upgrade"])
}
