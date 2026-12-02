/// <reference types="node" />
import assert from "node:assert/strict"
import { installCommand, registerCommand, uninstallCommand, upgradeCommand } from "./commands.ts"

const PUB = "8f3a19c204b1e7d08f3a19c204b1e7d08f3a19c204b1e7d08f3a19c204b1e7d0"

const site = "https://probe.example.com"
const unix = installCommand(site, "tok123", 2, "eth0,-docker0", "unix", PUB)
assert.ok(unix.includes("https://probe.example.com/install.sh.sig"))
assert.ok(unix.indexOf("openssl pkeyutl -verify") < unix.indexOf('sh "$stage/install.sh"'))
assert.ok(unix.endsWith("--server 'https://probe.example.com' --token 'tok123' --interval 2 --iface 'eth0,-docker0' --admin-pubkey " + PUB + ")"))
assert.ok(registerCommand(site, "reg456", undefined, "", "unix", PUB).includes("--register 'reg456' --iface ''"))
assert.ok(upgradeCommand(site, "unix").endsWith('--upgrade)'))
assert.ok(uninstallCommand(site, "unix").endsWith('--uninstall)'))

const windows = installCommand(site, "tok123", 5, "Ethernet", "windows", PUB)
assert.ok(windows.includes("https://probe.example.com/install.ps1.sig"))
assert.ok(windows.indexOf("openssl.exe pkeyutl -verify") < windows.indexOf("[scriptblock]::Create"))
assert.ok(windows.includes("-Server 'https://probe.example.com' -Token 'tok123' -Interval 5 -Iface 'Ethernet' -AdminPubkey '" + PUB + "'"))
assert.ok(registerCommand(site, "reg789", undefined, undefined, "windows", PUB).includes("-Register 'reg789'"))
assert.ok(upgradeCommand(site, "windows").includes("[IO.File]::ReadAllText($script))) -Upgrade;"))
assert.ok(uninstallCommand(site, "windows").includes("[IO.File]::ReadAllText($script))) -Uninstall;"))

assert.ok(installCommand(site, "tok123", undefined, undefined, "unix", "").includes("--admin-pubkey ''"))
assert.ok(installCommand(site, "tok123", undefined, undefined, "windows", "").includes("-AdminPubkey ''"))
assert.ok(!installCommand(site, "tok123", undefined, undefined, "unix").includes("admin-pubkey"))
assert.ok(!installCommand(site, "tok123", undefined, undefined, "unix", "invalid public key").includes("admin-pubkey"))
assert.equal(installCommand("http://127.0.0.1:9911", "tok123", undefined, undefined), "")

console.log("Unix & Windows PowerShell command builder checks passed")
