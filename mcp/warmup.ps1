<#
.SYNOPSIS
    One-click visible Chrome warmup/login launcher for Job Application Tracker MCP.
.DESCRIPTION
    1. Safely stops ONLY background Chromium/Chrome processes locking this repo's `mcp\browser_profile`
       (never touches your regular personal Chrome windows).
    2. Launches `mcp\browser_login.py` in visible headed mode so you can pass 104 / Cake verification
       or log in and persist cookies into `mcp\browser_profile`.
.EXAMPLE
    .\mcp\warmup.ps1
    .\mcp\warmup.ps1 https://www.104.com.tw https://www.cake.me/jobs https://www.yourator.co
#>
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Urls
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$profileDir = Join-Path $scriptDir "browser_profile"

if (-not $Urls -or $Urls.Count -eq 0) {
    $Urls = @(
        "https://www.104.com.tw",
        "https://www.cake.me/jobs"
    )
}

Write-Host "[warmup] Checking for background Chrome/Chromium locking: $profileDir" -ForegroundColor Cyan
$lockedProcs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($profileDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }

if ($lockedProcs) {
    foreach ($proc in $lockedProcs) {
        Write-Host "[warmup] Stopping profile-locked chrome.exe (PID=$($proc.ProcessId))..." -ForegroundColor Yellow
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 600
} else {
    Write-Host "[warmup] No conflicting browser_profile process found." -ForegroundColor DarkGray
}

$loginScript = Join-Path $scriptDir "browser_login.py"
$venvPython = Join-Path $scriptDir ".venv\Scripts\python.exe"

Write-Host "[warmup] Launching visible browser for: $($Urls -join ', ')" -ForegroundColor Green
if (Test-Path $venvPython) {
    & $venvPython $loginScript @Urls
} elseif (Get-Command uv -ErrorAction SilentlyContinue) {
    & uv run --directory $scriptDir python browser_login.py @Urls
} else {
    & python $loginScript @Urls
}
exit $LASTEXITCODE
