$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dst = Join-Path $root 'resources\qemu'
New-Item -ItemType Directory -Force -Path $dst | Out-Null

# Pinned official QEMU for Windows 64-bit release (https://qemu.weilnetz.de/w64/)
$PinnedQemuVersion   = '11.2.0'
$PinnedQemuInstaller = 'qemu-w64-setup-20261218.exe'
$PinnedQemuUrl       = "https://qemu.weilnetz.de/w64/$PinnedQemuInstaller"
$PinnedQemuSha512Url = "https://qemu.weilnetz.de/w64/$PinnedQemuInstaller.sha512"

$dstQemu = Join-Path $dst 'qemu-system-x86_64.exe'
$dstImg  = Join-Path $dst 'qemu-img.exe'

function Test-QemuBundleComplete {
  param([string]$Dir)
  if (-not (Test-Path (Join-Path $Dir 'qemu-system-x86_64.exe'))) { return $false }
  if (-not (Test-Path (Join-Path $Dir 'qemu-img.exe'))) { return $false }
  $dlls = @(Get-ChildItem -Path $Dir -Filter '*.dll' -File -ErrorAction SilentlyContinue)
  if ($dlls.Count -eq 0) { return $false }
  if (-not (Test-Path (Join-Path $Dir 'share'))) { return $false }
  return $true
}

function Refresh-ProcessPath {
  $m = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
  $u = [System.Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$m;$u"
}

function Find-QemuDir {
  $cmd = Get-Command 'qemu-system-x86_64.exe' -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) {
    $d = Split-Path -Parent $cmd.Source
    if (Test-Path (Join-Path $d 'qemu-img.exe')) { return $d }
  }
  $candidates = @(
    'C:\Program Files\qemu',
    'C:\Program Files (x86)\qemu',
    (Join-Path $env:LOCALAPPDATA 'Programs\qemu')
  )
  if ($env:ChocolateyInstall) {
    $candidates += (Join-Path $env:ChocolateyInstall 'lib\qemu\tools\qemu')
  }
  foreach ($c in $candidates) {
    if ($c -and (Test-Path (Join-Path $c 'qemu-system-x86_64.exe')) -and (Test-Path (Join-Path $c 'qemu-img.exe'))) {
      return $c
    }
  }
  return $null
}

if (Test-QemuBundleComplete -Dir $dst) {
  Write-Host "[prepare-qemu] A complete QEMU bundle is already present in resources\qemu."
  & $dstQemu --version | Select-Object -First 1
  exit 0
}

$installedDir = Find-QemuDir

# Option 1: Prefer pinned official Weilnetz installer with SHA-512 verification when available
if (-not $installedDir) {
  $tmpDir = Join-Path $env:TEMP 'tt-qemu-setup'
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  $setupExe = Join-Path $tmpDir $PinnedQemuInstaller
  $shaFile  = "$setupExe.sha512"

  try {
    Write-Host "[prepare-qemu] Attempting to download official QEMU $PinnedQemuVersion from $PinnedQemuUrl ..."
    Invoke-WebRequest -Uri $PinnedQemuUrl -OutFile $setupExe -UseBasicParsing -TimeoutSec 300
    if (Test-Path $setupExe) {
      # Verify SHA-512 checksum against official .sha512 file when reachable
      try {
        Invoke-WebRequest -Uri $PinnedQemuSha512Url -OutFile $shaFile -UseBasicParsing -TimeoutSec 30
        $expectedRaw = (Get-Content -Path $shaFile -Raw).Trim()
        $expectedHash = ($expectedRaw -split '\s+')[0].ToLower()
        $actualHash = (Get-FileHash -Path $setupExe -Algorithm SHA512).Hash.ToLower()
        if ($expectedHash -and $expectedHash.Length -eq 128 -and $actualHash -ne $expectedHash) {
          throw "QEMU SHA-512 verification failed! expected=$expectedHash actual=$actualHash"
        }
        Write-Host "[prepare-qemu] QEMU SHA-512 integrity check passed: $actualHash"
      } catch {
        if ($_.Exception.Message -match 'SHA-512 verification failed') { throw }
        Write-Warning "[prepare-qemu] Could not fetch the official .sha512 file ($($_.Exception.Message))."
      }

      Write-Host "[prepare-qemu] Installing QEMU $PinnedQemuVersion (/S /D=$dst) ..."
      $proc = Start-Process -FilePath $setupExe -ArgumentList '/S', "/D=$dst" -Wait -PassThru
      if ($proc.ExitCode -ne 0) {
        Write-Warning "[prepare-qemu] Official installer exited with code: $($proc.ExitCode)"
      }
      Refresh-ProcessPath
      if (Test-QemuBundleComplete -Dir $dst) {
        Write-Host "[prepare-qemu] Direct install into resources\qemu completed."
      } else {
        $installedDir = Find-QemuDir
      }
    }
  } catch {
    Write-Warning "[prepare-qemu] Official direct download/install failed: $($_.Exception.Message) (checking fallback options...)"
  }
}

# Option 2: Fallback to winget / Chocolatey
if (-not (Test-QemuBundleComplete -Dir $dst) -and -not $installedDir) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Host '[prepare-qemu] Attempting to install official QEMU (SoftwareFreedomConservancy.QEMU) via winget...'
    winget install --id SoftwareFreedomConservancy.QEMU -e --accept-source-agreements --accept-package-agreements --silent
    if ($LASTEXITCODE -ne 0) {
      Write-Warning "[prepare-qemu] winget install exited with code: $LASTEXITCODE"
    }
    Refresh-ProcessPath
    $installedDir = Find-QemuDir
  }
  if (-not $installedDir -and (Get-Command choco -ErrorAction SilentlyContinue)) {
    Write-Host '[prepare-qemu] Attempting to install QEMU via Chocolatey...'
    choco install qemu --no-progress -y
    if ($LASTEXITCODE -ne 0) {
      Write-Warning "[prepare-qemu] choco install exited with code: $LASTEXITCODE"
    }
    Refresh-ProcessPath
    $installedDir = Find-QemuDir
  }
}

if (-not (Test-QemuBundleComplete -Dir $dst)) {
  if (-not $installedDir) {
    throw "Failed to obtain QEMU automatically. Both the official direct download (v$PinnedQemuVersion) and winget/Chocolatey fallbacks failed. Check your network connection or administrator rights, then run BUILD_T-T_AUTO.bat again."
  }
  Write-Host "[prepare-qemu] Copying all files (DLLs, share, license included) from $installedDir to $dst ..."
  Copy-Item -Path (Join-Path $installedDir '*') -Destination $dst -Recurse -Force
}

$notice = Join-Path $root 'THIRD_PARTY_NOTICES.md'
if (Test-Path $notice) {
  Copy-Item -Path $notice -Destination (Join-Path $dst 'THIRD_PARTY_NOTICES.md') -Force
}

if (-not (Test-QemuBundleComplete -Dir $dst)) {
  throw "resources\qemu bundle verification failed: qemu-system-x86_64.exe, qemu-img.exe, required DLLs, or the share\ folder is missing."
}

# Smoke test real execution
$verOut = & $dstQemu --version 2>&1
if ($LASTEXITCODE -ne 0) {
  throw "Bundled qemu-system-x86_64.exe failed its run test (exit code: $LASTEXITCODE): $verOut"
}
$imgOut = & $dstImg --version 2>&1
if ($LASTEXITCODE -ne 0) {
  throw "Bundled qemu-img.exe failed its run test (exit code: $LASTEXITCODE): $imgOut"
}

$dllCount = @(Get-ChildItem -Path $dst -Filter '*.dll' -File).Count
Write-Host "[prepare-qemu] QEMU preparation and run verification complete! ($($verOut | Select-Object -First 1) / DLL count: $dllCount)"
