/// <reference types="node" />
import assert from "node:assert/strict"
import { installCommand, registerCommand, uninstallCommand, upgradeCommand } from "./commands.ts"

const PUB = "8f3a19c204b1e7d08f3a19c204b1e7d08f3a19c204b1e7d08f3a19c204b1e7d0"

// Unix (install.sh) double-dash flags + --admin-pubkey
assert.equal(
  installCommand("https://probe.example.com", "tok123", 2, "eth0,-docker0", "unix", PUB),
  `curl -fsSL https://probe.example.com/install.sh | sh -s -- --server https://probe.example.com --token tok123 --interval 2 --iface eth0,-docker0 --admin-pubkey ${PUB}`,
)
assert.equal(
  registerCommand("https://probe.example.com", "reg456", undefined, "", "unix", PUB),
  `curl -fsSL https://probe.example.com/install.sh | sh -s -- --server https://probe.example.com --register reg456 --iface '' --admin-pubkey ${PUB}`,
)
assert.equal(upgradeCommand("https://probe.example.com", "unix"), "curl -fsSL https://probe.example.com/install.sh | sh -s -- --upgrade")
assert.equal(uninstallCommand("https://probe.example.com", "unix"), "curl -fsSL https://probe.example.com/install.sh | sh -s -- --uninstall")

// Windows PowerShell (install.ps1) PascalCase single-dash flags
assert.equal(
  installCommand("https://probe.example.com", "tok123", 5, "Ethernet", "windows", PUB),
  `powershell -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm 'https://probe.example.com/install.ps1'))) -Server 'https://probe.example.com' -Token 'tok123' -Interval 5 -Iface 'Ethernet' -AdminPubkey '${PUB}'"`,
)
assert.equal(
  registerCommand("https://probe.example.com", "reg789", undefined, undefined, "windows", PUB),
  `powershell -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm 'https://probe.example.com/install.ps1'))) -Server 'https://probe.example.com' -Register 'reg789' -AdminPubkey '${PUB}'"`,
)
assert.equal(
  upgradeCommand("https://probe.example.com", "windows"),
  `powershell -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm 'https://probe.example.com/install.ps1'))) -Upgrade"`,
)
assert.equal(
  uninstallCommand("https://probe.example.com", "windows"),
  `powershell -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm 'https://probe.example.com/install.ps1'))) -Uninstall"`,
)

// Unsafe pubkey characters are stripped rather than injected into shell strings
assert.ok(!installCommand("https://probe.example.com", "tok123", undefined, undefined, "unix", "bad;rm -rf /").includes("admin-pubkey"))
assert.equal(installCommand("http://127.0.0.1:9911", "tok123", undefined, undefined), "")

console.log("Unix & Windows PowerShell command builder checks passed")
