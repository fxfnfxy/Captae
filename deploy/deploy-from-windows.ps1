# Push deploy/nas to the NAS and (optionally) run the installer over SSH.
# ASCII only: Windows PowerShell 5.1 reads .ps1 as ANSI unless the file has a BOM.
#
# Examples:
#   pwsh -File deploy\deploy-from-windows.ps1                       # copy over SMB only
#   pwsh -File deploy\deploy-from-windows.ps1 -Run                  # copy, then SSH + sudo bash install.sh
#   pwsh -File deploy\deploy-from-windows.ps1 -Host 192.168.1.9 -User daniel -Share Container
param(
    [string]$NasHost = '192.168.1.9',
    [string]$User = 'daniel',
    [string]$Share = 'Container',
    [string]$RemoteDir = 'captae-deploy',
    [string]$Key = "$env:USERPROFILE\.ssh\id_ed25519",
    [string]$DataDir = '',
    [string]$OutDir = '',
    [switch]$Run,
    [switch]$Sudo
)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$nasDir = Join-Path $here 'nas'
if (-not (Test-Path $nasDir)) { throw "not found: $nasDir" }

# ---- 1) SMB copy (works without SSH; QNAP shares are usually already mapped)
$uncRoot = "\\$NasHost\$Share"
if (-not (Test-Path $uncRoot)) {
    Write-Host "share not reachable: $uncRoot"
    Write-Host "map it first, e.g.: net use Y: $uncRoot /user:$NasHost\$User *"
    exit 1
}
$target = Join-Path $uncRoot $RemoteDir
if (-not (Test-Path $target)) { New-Item -ItemType Directory -Path $target -Force | Out-Null }
Copy-Item (Join-Path $nasDir '*') $target -Recurse -Force
# CRLF would break the shell scripts once bash runs them
Get-ChildItem $target -Filter *.sh | ForEach-Object {
    $t = [IO.File]::ReadAllText($_.FullName) -replace "`r`n", "`n"
    [IO.File]::WriteAllText($_.FullName, $t, (New-Object Text.UTF8Encoding($false)))
}
Write-Host "copied -> $target"
Get-ChildItem $target | Select-Object Name, Length | Format-Table -AutoSize

if (-not $Run) {
    Write-Host ""
    Write-Host "next: ssh $User@$NasHost `"cd /share/CACHEDEV1_DATA/$Share/$RemoteDir && sudo bash install.sh`""
    exit 0
}

# ---- 2) SSH + install
$kex = 'ecdh-sha2-nistp256,ecdh-sha2-nistp384,ecdh-sha2-nistp521,diffie-hellman-group14-sha1,diffie-hellman-group-exchange-sha256'
$opts = @(
    '-i', $Key,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', "KexAlgorithms=$kex",
    '-o', 'ConnectTimeout=12',
    '-o', 'LogLevel=ERROR'
)
$remote = "/share/CACHEDEV1_DATA/$Share/$RemoteDir"
$args = "bash install.sh"
if ($DataDir) { $args += " --dir '$DataDir'" }
if ($OutDir) { $args += " --out '$OutDir'" }
if ($Sudo) { $args = "sudo $args" }
$cmd = "cd '$remote' && $args"

Write-Host "ssh: $cmd"
$out = & ssh @opts "$User@$NasHost" $cmd 2>&1
$out | Where-Object { $_ -notmatch 'Warning: Permanently added' }
$code = $LASTEXITCODE
Write-Host "[exit=$code]"
exit $code
