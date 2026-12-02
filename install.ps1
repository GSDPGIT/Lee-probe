#Requires -Version 5.1
<#
.SYNOPSIS
    Installs, upgrades, or uninstalls Lee-probe monitor-agent v5.0.0 on Windows.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\install.ps1 -Server https://hub.example.com -Token <TOKEN>
    powershell -ExecutionPolicy Bypass -File .\install.ps1 -Server https://hub.example.com -Register <KEY> -Name "Win-HKG-01"
    powershell -ExecutionPolicy Bypass -File .\install.ps1 -Upgrade
    powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$Server = "",
    [string]$Token = "",
    [string]$Register = "",
    [string]$Name = "",
    [string]$Iface = "",
    [int]$Interval = 0,
    [string]$Binary = "",
    [string]$AdminPubkey = "",
    [switch]$Insecure,
    [switch]$AllowPrivatePing,
    [switch]$NoCbor,
    [switch]$Upgrade,
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$Repo = if ($env:LEE_PROBE_REPO) { $env:LEE_PROBE_REPO } else { "GSDPGIT/Lee-probe" }
$Root = Join-Path $env:ProgramData "Monitor"
$BinPath = Join-Path $Root "monitor-agent.exe"
$OldBinPath = Join-Path $Root "monitor-agent.exe.old"
$EnvFile = Join-Path $Root "agent.env"
$ServiceName = "LeeProbeAgent"
$LegacyTaskName = "LeeProbeAgent"

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Fail([string]$Message) {
    [Console]::Error.WriteLine("error: $Message")
    exit 1
}

function Assert-ValidToken([string]$Value) {
    if ([string]::IsNullOrEmpty($Value) -or $Value -notmatch '^[A-Za-z0-9._~+/=-]+$') {
        Fail "invalid token: must be non-empty and contain only [A-Za-z0-9._~+/-=]"
    }
}

function Assert-ValidServer([string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value) -or $Value -match '[\s\x00-\x1f\x7f"''$`;&|()<>]') {
        Fail "invalid server URL: must not contain whitespace, quotes, or shell metacharacters"
    }
}

function Assert-ValidIface([string]$Value) {
    if ([string]::IsNullOrEmpty($Value)) { return }
    if ($Value -notmatch '^[A-Za-z0-9._, ()#-]+$' -or ",$Value," -match ',-,' -or ",$Value," -match ',--') {
        Fail "-Iface takes full adapter names separated by commas, each optionally led by -"
    }
}

function Assert-ValidPubkey([string]$Value) {
    if ([string]::IsNullOrEmpty($Value)) { return }
    if ($Value -notmatch '^[A-Za-z0-9+/=_-]{32,128}$') {
        Fail "-AdminPubkey must be a 64-char hex or Base64URL 32-byte Ed25519 public key"
    }
}

function Read-EnvMap([string]$Path) {
    $map = @{}
    if (-not (Test-Path -LiteralPath $Path)) { return $map }
    foreach ($line in Get-Content -LiteralPath $Path -Encoding UTF8) {
        $idx = $line.IndexOf('=')
        if ($idx -gt 0) {
            $k = $line.Substring(0, $idx).Trim()
            $v = $line.Substring($idx + 1)
            $map[$k] = $v
        }
    }
    return $map
}

if (-not (Test-Administrator)) {
    Fail "run PowerShell as Administrator"
}

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    # Ignore on runtimes where system TLS defaults are enforced by the OS.
}

if ($Uninstall) {
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
        Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
        & sc.exe delete $ServiceName | Out-Null
    }
    if (Get-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $LegacyTaskName -Confirm:$false -ErrorAction SilentlyContinue
    }
    Get-Process -Name "monitor-agent" -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $BinPath } |
        Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    foreach ($f in @($BinPath, $OldBinPath, $EnvFile)) {
        if (Test-Path -LiteralPath $f) {
            Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
        }
    }
    if ((Test-Path -LiteralPath $Root) -and @(Get-ChildItem -LiteralPath $Root -Force).Count -eq 0) {
        Remove-Item -LiteralPath $Root -Force -ErrorAction SilentlyContinue
    }
    Write-Host "monitor-agent uninstalled"
    exit 0
}

$prevEnv = Read-EnvMap -Path $EnvFile

if ($Upgrade) {
    if ($Token -or $Register) {
        Fail "-Upgrade takes neither -Token nor -Register; it reuses $EnvFile"
    }
    if (-not $Server -and $prevEnv.ContainsKey("MONITOR_SERVER")) {
        $Server = $prevEnv["MONITOR_SERVER"]
    }
    if ($prevEnv.ContainsKey("MONITOR_TOKEN")) {
        $Token = $prevEnv["MONITOR_TOKEN"]
    }
    if (-not $Server -or -not $Token) {
        Fail "no existing installation found in $EnvFile; run a full install first"
    }
    Assert-ValidToken $Token
}

if (-not $Server -or (-not $Token -and -not $Register)) {
    Fail "usage: install.ps1 -Server URL (-Token TOKEN | -Register KEY) [-Name NAME] [-Interval SECONDS] [-Iface LIST] [-Binary FILE] [-Insecure] [-AllowPrivatePing]"
}

if ($Name -and $Token) {
    Fail "-Name applies only with -Register; rename an existing node in the hub panel"
}
if ($Binary -and -not (Test-Path -LiteralPath $Binary -PathType Leaf)) {
    Fail "-Binary file does not exist: $Binary"
}

if ($Interval -eq 0) {
    if ($prevEnv.ContainsKey("MONITOR_INTERVAL") -and $prevEnv["MONITOR_INTERVAL"] -match '^\d+$') {
        $Interval = [int]$prevEnv["MONITOR_INTERVAL"]
        Write-Host "keeping -Interval $Interval from previous install"
    } else {
        $Interval = 1
    }
}
if ($Interval -lt 1 -or $Interval -gt 3600) {
    Fail "-Interval must be between 1 and 3600"
}

if (-not $PSBoundParameters.ContainsKey("Iface") -and $prevEnv.ContainsKey("MONITOR_IFACE")) {
    $Iface = $prevEnv["MONITOR_IFACE"]
    if ($Iface) { Write-Host "keeping -Iface '$Iface' from previous install" }
}
Assert-ValidIface $Iface

if (-not $AllowPrivatePing -and $prevEnv["MONITOR_ALLOW_PRIVATE_PING"] -eq "1") {
    $AllowPrivatePing = [switch]::Present
    Write-Host "keeping -AllowPrivatePing from previous install"
}
if (-not $NoCbor -and $prevEnv.ContainsKey("MONITOR_CBOR") -and $prevEnv["MONITOR_CBOR"] -match '^(0|false|no|off)$') {
    $NoCbor = [switch]::Present
    Write-Host "keeping -NoCbor from previous install"
}
if (-not $Insecure -and $prevEnv["MONITOR_INSECURE"] -eq "1") {
    $Insecure = [switch]::Present
    Write-Host "keeping -Insecure from previous install"
}
if (-not $PSBoundParameters.ContainsKey("AdminPubkey") -and $prevEnv.ContainsKey("MONITOR_ADMIN_PUBKEY")) {
    $AdminPubkey = $prevEnv["MONITOR_ADMIN_PUBKEY"]
    if ($AdminPubkey) { Write-Host "keeping -AdminPubkey from previous install" }
}
Assert-ValidPubkey $AdminPubkey

Assert-ValidServer $Server
if ($Server -notmatch '^[A-Za-z][A-Za-z0-9+.-]*://') {
    $scheme = if ($Insecure) { "http" } else { "https" }
    $Server = "${scheme}://$Server"
}
$Server = $Server.TrimEnd('/')
$uri = $null
if (-not [Uri]::TryCreate($Server, [UriKind]::Absolute, [ref]$uri)) {
    Fail "invalid server URL: $Server"
}
if (-not [string]::IsNullOrEmpty($uri.UserInfo)) {
    Fail "server URL must not contain userinfo ('@')"
}
$isLoopback = $uri.IsLoopback
if ($uri.Scheme -eq "http" -and -not $isLoopback -and -not $Insecure) {
    Fail "refusing plaintext http:// to a remote hub; use https://, or pass -Insecure if it has no TLS"
}
if ($uri.Scheme -ne "https" -and $uri.Scheme -ne "http") {
    Fail "server URL scheme must be https:// or http://"
}
if ($Token) {
    Assert-ValidToken $Token
}

$archRaw = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$Arch = switch ($archRaw.ToUpperInvariant()) {
    "AMD64" { "x86_64" }
    "ARM64" { "aarch64" }
    default { Fail "unsupported Windows architecture: $archRaw" }
}

$AssetName = "monitor-agent-$Arch-pc-windows-msvc.exe"
$HubDownloadUrl = "$Server/agent/windows-$Arch"
$GhDownloadUrl = "https://github.com/$Repo/releases/latest/download/$AssetName"

New-Item -ItemType Directory -Path $Root -Force | Out-Null
$StageExe = Join-Path $Root ("monitor-agent.stage-{0}.exe" -f $PID)

try {
    if ($Binary) {
        Write-Host "installing local binary $Binary"
        Copy-Item -LiteralPath $Binary -Destination $StageExe -Force
    } else {
        Write-Host "downloading monitor-agent (windows/$Arch)"
        $downloaded = $false
        try {
            Invoke-WebRequest -Uri $HubDownloadUrl -OutFile $StageExe -UseBasicParsing -TimeoutSec 300
            $downloaded = $true
        } catch {
            Write-Host "hub binary endpoint unavailable; fetching $AssetName from GitHub releases"
        }
        if (-not $downloaded) {
            Invoke-WebRequest -Uri $GhDownloadUrl -OutFile $StageExe -UseBasicParsing -TimeoutSec 300
        }
    }

    # Verify Windows MZ/PE header before replacing any active binary.
    $hdr = New-Object byte[] 2
    $fs = [System.IO.File]::OpenRead($StageExe)
    try {
        $readCount = $fs.Read($hdr, 0, 2)
    } finally {
        $fs.Dispose()
    }
    if ($readCount -lt 2 -or $hdr[0] -ne 0x4D -or $hdr[1] -ne 0x5A) {
        Fail "downloaded file is not a valid Windows PE executable"
    }

    if (-not $Token) {
        $held = ""
        if ($prevEnv.ContainsKey("MONITOR_SERVER") -and $prevEnv["MONITOR_SERVER"].TrimEnd('/') -ieq $Server) {
            $cand = $prevEnv["MONITOR_TOKEN"]
            if ($cand -and $cand -match '^[A-Za-z0-9._~+/=-]+$') {
                $held = $cand
            }
        }
        Write-Host ("registering {0} with the hub" -f $(if ($Name) { $Name } else { "this machine" }))
        $headers = @{
            "Authorization" = "Bearer $Register"
            "X-Node-Token"  = $held
        }
        $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($Name)
        $resp = Invoke-WebRequest -Uri "$Server/api/agent/register" -Method Post -Headers $headers -Body $bodyBytes -UseBasicParsing -TimeoutSec 30
        $Token = $resp.Content.Trim()
        Assert-ValidToken $Token
    }

    # Stop existing Windows Service, legacy Scheduled Task, & agent process cleanly before atomic swap.
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
        Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
    }
    if (Get-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $LegacyTaskName -Confirm:$false -ErrorAction SilentlyContinue
    }
    Get-Process -Name "monitor-agent" -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $BinPath } |
        Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500

    if (Test-Path -LiteralPath $BinPath) {
        Copy-Item -LiteralPath $BinPath -Destination $OldBinPath -Force
    }
    Move-Item -LiteralPath $StageExe -Destination $BinPath -Force

    # Persist restricted state file (SYSTEM + Administrators only via well-known SIDs).
    $envLines = @(
        "MONITOR_SERVER=$Server"
        "MONITOR_TOKEN=$Token"
        "MONITOR_INTERVAL=$Interval"
    )
    if ($Iface) { $envLines += "MONITOR_IFACE=$Iface" }
    if ($Insecure) { $envLines += "MONITOR_INSECURE=1" }
    if ($AllowPrivatePing) { $envLines += "MONITOR_ALLOW_PRIVATE_PING=1" }
    if ($NoCbor) { $envLines += "MONITOR_CBOR=0" }
    if ($AdminPubkey) { $envLines += "MONITOR_ADMIN_PUBKEY=$AdminPubkey" }
    [System.IO.File]::WriteAllLines($EnvFile, $envLines, (New-Object System.Text.UTF8Encoding($false)))
    & icacls.exe $EnvFile /inheritance:r /grant:r "*S-1-5-18:(F)" "*S-1-5-32-544:(F)" | Out-Null

    # Register native Windows SCM Service (`--service --env-file`, zero `--token` in process CLI!).
    $svcBinCmd = "`"$BinPath`" --service --env-file `"$EnvFile`""
    if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
        & sc.exe config $ServiceName binPath= $svcBinCmd start= auto DisplayName= "Lee-probe Monitor Agent" | Out-Null
    } else {
        & sc.exe create $ServiceName binPath= $svcBinCmd start= auto DisplayName= "Lee-probe Monitor Agent" | Out-Null
    }
    & sc.exe description $ServiceName "Lee-probe lightweight cross-platform monitoring agent" | Out-Null
    & sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/5000/restart/5000 | Out-Null

    Start-Service -Name $ServiceName
    Start-Sleep -Seconds 3

    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if (-not $svc -or $svc.Status -ne "Running") {
        if (Test-Path -LiteralPath $OldBinPath) {
            Move-Item -LiteralPath $OldBinPath -Destination $BinPath -Force
            Start-Service -Name $ServiceName -ErrorAction SilentlyContinue
        }
        Fail "monitor-agent service '$ServiceName' did not stay running; inspect Windows Event Viewer"
    }

    if (Test-Path -LiteralPath $OldBinPath) {
        Remove-Item -LiteralPath $OldBinPath -Force -ErrorAction SilentlyContinue
    }
    Write-Host "monitor-agent installed and running as native Windows Service '$ServiceName'"
} finally {
    if (Test-Path -LiteralPath $StageExe) {
        Remove-Item -LiteralPath $StageExe -Force -ErrorAction SilentlyContinue
    }
}
