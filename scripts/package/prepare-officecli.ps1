#!/usr/bin/env pwsh
# 准备 Windows 版 OfficeCLI sidecar：下载官方 release 的 win-x64 可执行文件，
# 校验 SHA256 后放到 binaries/officecli-<triple>.exe。

$ErrorActionPreference = "Stop"

$OfficecliVersion = "1.0.143"
$Target = "x86_64-pc-windows-msvc"
$Asset = "officecli-win-x64.exe"
$Sha256 = "d4d4c10fced307e209744cf98a56b003a6e613424fd651b08469274704afd2c6"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$OutputDir = Join-Path $RepoRoot "binaries"
$CacheDir = if ($env:OFFICECLI_CACHE_DIR) { $env:OFFICECLI_CACHE_DIR } else { Join-Path $env:USERPROFILE ".cache/ft-ai-desktop/officecli" }
$CachePath = Join-Path $CacheDir "$Asset-$OfficecliVersion"
$OutputPath = Join-Path $OutputDir "officecli-$Target.exe"

New-Item -ItemType Directory -Force -Path $OutputDir, $CacheDir | Out-Null

# 固定 release + SHA256 约束产物；OfficeCLI 的 Windows 包是单文件可执行，直接复制即可。
if (-not ((Test-Path $CachePath) -and ((Get-FileHash -Algorithm SHA256 $CachePath).Hash.ToLowerInvariant() -eq $Sha256))) {
    $Partial = "$CachePath.part"
    Remove-Item -Force $Partial -ErrorAction SilentlyContinue
    Write-Host "Downloading OfficeCLI $OfficecliVersion for $Target..."
    Invoke-WebRequest -Uri "https://github.com/iOfficeAI/OfficeCLI/releases/download/v$OfficecliVersion/$Asset" -OutFile $Partial
    $Actual = (Get-FileHash -Algorithm SHA256 $Partial).Hash.ToLowerInvariant()
    if ($Actual -ne $Sha256) {
        Remove-Item -Force $Partial -ErrorAction SilentlyContinue
        throw "OfficeCLI checksum mismatch for ${Target}: expected $Sha256, got $Actual"
    }
    Move-Item -Force $Partial $CachePath
}

Copy-Item -Force $CachePath $OutputPath
Write-Host "Prepared $OutputPath"
