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

  # Verify better-sqlite3 v13 N-API prebuilt Windows x64 binary is present (no node-gyp required)
  $sqlitePrebuild = Join-Path $root 'node_modules\better-sqlite3\prebuilds\win32-x64.node'
  if (-not (Test-Path $sqlitePrebuild)) {
    throw "better-sqlite3 Windows x64 N-API binary is missing: $sqlitePrebuild"
  }
  Write-Host "[OK] better-sqlite3 prebuilds/win32-x64.node found"

  # Ensure Electron runtime binary is present when --ignore-scripts skipped electron postinstall
  $electronDist = Join-Path $root 'node_modules\electron\dist\electron.exe'
  if (-not (Test-Path $electronDist)) {
    Write-Host 'Downloading Electron runtime binary...'
    node "$root\node_modules\electron\install.js"
    if ($LASTEXITCODE -ne 0) { throw "Electron binary install failed (exit code: $LASTEXITCODE)" }
  }

  $currentStep = '[3/7] Auto-prepare pinned QEMU Windows binary (v11.2.0) and GPLv2 license'
  Write-Host "--- $currentStep ---"
  powershell -NoProfile -ExecutionPolicy Bypass -File "$root\scripts\prepare-qemu.ps1"
  if ($LASTEXITCODE -ne 0) { throw 'QEMU preparation failed' }

  node --test tests/os-provision.test.js
  if ($LASTEXITCODE -ne 0) { throw 'OS auto-provision test failed' }
  if ((Get-Content -Raw "$root\tt-os-iso\build-tt-iso.sh") -match "`r") { throw 'build-tt-iso.sh is CRLF. It must be saved as LF to run under WSL.' }

  $currentStep = '[4/7] Bundle noVNC for offline use'
  Write-Host "--- $currentStep ---"
  npm run bundle:novnc
  if ($LASTEXITCODE -ne 0) { throw 'noVNC bundling failed' }

  $currentStep = '[5/7] Verify required components before packaging (--strict)'
  Write-Host "--- $currentStep ---"
  node "$root\scripts\verify-bundle.js" --strict
  if ($LASTEXITCODE -ne 0) { throw 'Required component verification failed (build aborted)' }

  $currentStep = '[6/7] Clean previous build output and package T-T Setup.exe'
  Write-Host "--- $currentStep ---"
  $exe = Join-Path $root 'dist\T-T Setup.exe'
  $shaFile = "$exe.sha256"
  $unpacked = Join-Path $root 'dist\win-unpacked'
  if (Test-Path $exe) { Remove-Item -Force $exe }
  if (Test-Path $shaFile) { Remove-Item -Force $shaFile }
  if (Test-Path $unpacked) { Remove-Item -Recurse -Force $unpacked }

  npx electron-builder --win nsis --x64 -c.npmRebuild=false --publish never
  if ($LASTEXITCODE -ne 0) { throw "electron-builder build failed (exit code: $LASTEXITCODE)" }

  $currentStep = '[7/7] Verify final packaged output (QEMU, DLLs, app.asar, noVNC, Setup.exe, SHA256)'
  Write-Host "--- $currentStep ---"
  if (-not (Test-Path $exe)) { throw "Final output missing: $exe" }
  $size = (Get-Item $exe).Length
  if ($size -lt 10MB) { throw "Setup.exe size is abnormally small: $size bytes" }

  # Verify packed win-unpacked tree (exact contents embedded into T-T Setup.exe)
  $packedQemuDir = Join-Path $unpacked 'resources\qemu'
  $packedQemu = Join-Path $packedQemuDir 'qemu-system-x86_64.exe'
  $packedImg  = Join-Path $packedQemuDir 'qemu-img.exe'
  $packedAsar = Join-Path $unpacked 'resources\app.asar'
  if (-not (Test-Path $packedQemu)) { throw "qemu-system-x86_64.exe missing from final package: $packedQemu" }
  if (-not (Test-Path $packedImg))  { throw "qemu-img.exe missing from final package: $packedImg" }
  $packedIsoBuilder = Join-Path $unpacked 'resources\tt-os-iso\build-tt-iso.sh'
  if (-not (Test-Path $packedIsoBuilder)) { throw "tt-os-iso/build-tt-iso.sh missing from final package: $packedIsoBuilder" }
  if (-not (Test-Path $packedAsar)) { throw "app.asar missing from final package: $packedAsar" }

  $packedDlls = @(Get-ChildItem -Path $packedQemuDir -Filter '*.dll' -File)
  if ($packedDlls.Count -eq 0) { throw "No required DLLs found in final package resources\qemu" }
  if (-not (Test-Path (Join-Path $packedQemuDir 'share'))) { throw "resources\qemu\share data folder missing from final package" }

  # Verify packaged QEMU and qemu-img actually run
  & $packedQemu --version | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Packaged qemu-system-x86_64.exe failed its run test (exit code: $LASTEXITCODE)" }
  & $packedImg --version | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Packaged qemu-img.exe failed its run test (exit code: $LASTEXITCODE)" }
  Write-Host "[OK] Packaged qemu-system-x86_64.exe / qemu-img.exe run tests passed (DLL count: $($packedDlls.Count), share folder confirmed)"

  # Verify app.asar contains noVNC bundle files
  $asarCheck = npx --no-install asar list "$packedAsar" 2>$null
  if ($asarCheck) {
    $joined = ($asarCheck -join "`n").Replace('\', '/')
    if ($joined -notmatch 'app/vendor/novnc/core/rfb\.js') { throw "app.asar is missing app/vendor/novnc/core/rfb.js" }
    if ($joined -notmatch 'app/vendor/novnc/loader\.js') { throw "app.asar is missing app/vendor/novnc/loader.js" }
    if ($joined -notmatch 'node_modules/better-sqlite3/prebuilds/win32-x64\.node') { throw "app.asar is missing better-sqlite3 win32-x64.node" }
    Write-Host "[OK] app.asar contains noVNC (rfb.js, loader.js) and the better-sqlite3 binary"
  } else {
    Write-Warning "[WARN] Local asar CLI not found; skipped automatic app.asar content check. Please verify manually on real Windows hardware."
  }

  $hash = (Get-FileHash -Path $exe -Algorithm SHA256).Hash.ToLower()
  "$hash  T-T Setup.exe" | Set-Content -Path $shaFile -Encoding UTF8
  Write-Host "======================================================"
  Write-Host "Success! $exe ($size bytes)"
  Write-Host "SHA256: $hash"
  Write-Host "Hash file: $shaFile"
  Write-Host "======================================================"
} catch {
  Write-Host ""
  Write-Host "[Failed at step] $currentStep" -ForegroundColor Red
  Write-Host "[Error] $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
