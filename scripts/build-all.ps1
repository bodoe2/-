$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$currentStep = 'init'

function Refresh-ProcessPath {
  $m = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
  $u = [System.Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$m;$u"
}
try {
  $currentStep = '[1/7] Check Node.js environment'
  Write-Host "--- $currentStep ---"
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    if (Test-Path 'C:\Program Files\nodejs\node.exe') {
      $env:Path = "C:\Program Files\nodejs;$env:Path"
    } elseif (Get-Command winget -ErrorAction SilentlyContinue) {
      Write-Host 'Node.js not found. Attempting LTS install via winget...'
      winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements --silent
      Refresh-ProcessPath
      if (-not (Get-Command node -ErrorAction SilentlyContinue) -and (Test-Path 'C:\Program Files\nodejs\node.exe')) {
        $env:Path = "C:\Program Files\nodejs;$env:Path"
      }
    }
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
      throw 'Node.js 22/24 LTS is required. Install it from https://nodejs.org and run this again.'
    }
  }
  Write-Host ("Node.js: " + (node -v))

  $currentStep = '[2/7] Install project dependencies and verify better-sqlite3 N-API binary'
  Write-Host "--- $currentStep ---"
  npm install --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit code: $LASTEXITCODE)" }

  # Verify better-sqlite3 v13 N-API prebuilt Windows x64 binary is present (no node-gyp required).
  $sqlitePrebuild = Join-Path $root 'node_modules\better-sqlite3\prebuilds\win32-x64.node'
  if (-not (Test-Path $sqlitePrebuild)) {
    throw "better-sqlite3 Windows x64 N-API binary is missing: $sqlitePrebuild"
  }
  Write-Host '[OK] better-sqlite3 prebuilds/win32-x64.node found'

  # Ensure Electron runtime binary is present when --ignore-scripts skipped electron postinstall.
  $electronDist = Join-Path $root 'node_modules\electron\dist\electron.exe'
  if (-not (Test-Path $electronDist)) {
    Write-Host 'Downloading Electron runtime binary...'
    node "$root\node_modules\electron\install.js"
    if ($LASTEXITCODE -ne 0) { throw "Electron binary install failed (exit code: $LASTEXITCODE)" }
  }

  $currentStep = '[3/7] Auto-prepare pinned QEMU Windows binary (v11.2.0) and GPLv2 license'
  Write-Host "--- $currentStep ---"
