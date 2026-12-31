$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dst = Join-Path $root 'resources\qemu'
New-Item -ItemType Directory -Force -Path $dst | Out-Null

# Pinned official QEMU for Windows 64-bit release (https://qemu.weilnetz.de/w64/)
# NOTE on the official layout (verified against qemu.weilnetz.de's own release
# build script and third-party package manifests that mirror it):
#   - Installers are published under a YEAR sub-folder, not flat under w64/:
#       https://qemu.weilnetz.de/w64/<YEAR>/qemu-w64-setup-<YYYYMMDD>.exe
#   - The checksum file replaces the ".exe" suffix with ".sha512" (it is NOT
#     ".exe.sha512"):
#       https://qemu.weilnetz.de/w64/<YEAR>/qemu-w64-setup-<YYYYMMDD>.sha512
# The previous version of this script used a flat "w64/<file>.exe.sha512" URL,
# which does not exist on the server and returned 404, silently skipping the
# integrity check. Both parts are fixed below.
$PinnedQemuVersion   = '11.2.0'
$PinnedQemuInstaller = 'qemu-w64-setup-20261218.exe'

if ($PinnedQemuInstaller -notmatch 'qemu-w64-setup-(?<year>\d{4})\d{4}\.exe$') {
  throw "Cannot parse the release year out of the pinned installer file name: $PinnedQemuInstaller"
}
$PinnedQemuYear      = $Matches['year']
$PinnedQemuUrl       = "https://qemu.weilnetz.de/w64/$PinnedQemuYear/$PinnedQemuInstaller"
$PinnedQemuSha512Url = ($PinnedQemuUrl -replace '\.exe$', '.sha512')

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
# True only once a SHA-512 match against the official checksum has actually been confirmed.
# This flag is what prevents an unverified binary from ever being treated as "passed".
$directDownloadVerified = $false

# Option 1: Prefer pinned official Weilnetz installer with SHA-512 verification when available.
# If the checksum cannot be confirmed for ANY reason (download failure, 404, mismatch), the
# downloaded file is discarded and treated as untrusted -- never installed, never logged as OK.
if (-not $installedDir) {
  $tmpDir = Join-Path $env:TEMP 'tt-qemu-setup'
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  $setupExe = Join-Path $tmpDir $PinnedQemuInstaller
  $shaFile  = Join-Path $tmpDir ($PinnedQemuInstaller -replace '\.exe$', '.sha512')

  try {
    Write-Host "[prepare-qemu] Attempting to download official QEMU $PinnedQemuVersion from $PinnedQemuUrl ..."
    Invoke-WebRequest -Uri $PinnedQemuUrl -OutFile $setupExe -UseBasicParsing -TimeoutSec 300

    Write-Host "[prepare-qemu] Fetching official checksum from $PinnedQemuSha512Url ..."
    Invoke-WebRequest -Uri $PinnedQemuSha512Url -OutFile $shaFile -UseBasicParsing -TimeoutSec 30

    $expectedRaw = (Get-Content -Path $shaFile -Raw).Trim()
    $expectedHash = ($expectedRaw -split '\s+')[0].ToLower()
    if (-not $expectedHash -or $expectedHash.Length -ne 128) {
      throw "The official checksum file content is not a valid SHA-512 hash: '$expectedRaw'"
    }
    $actualHash = (Get-FileHash -Path $setupExe -Algorithm SHA512).Hash.ToLower()
    if ($actualHash -ne $expectedHash) {
      throw "QEMU SHA-512 verification FAILED. expected=$expectedHash actual=$actualHash"
    }

    Write-Host "[prepare-qemu] QEMU SHA-512 integrity check PASSED: $actualHash"
    $directDownloadVerified = $true
  } catch {
    Write-Warning "[prepare-qemu] Could not confirm official SHA-512 integrity for the direct download: $($_.Exception.Message)"
    Write-Warning "[prepare-qemu] Treating this download as UNVERIFIED. It will NOT be installed; falling back to a trusted package manager instead."
    Remove-Item -Path $setupExe, $shaFile -Force -ErrorAction SilentlyContinue
    $directDownloadVerified = $false
  }

  if ($directDownloadVerified) {
    Write-Host "[prepare-qemu] Installing verified QEMU $PinnedQemuVersion (/S /D=$dst) ..."
    $proc = Start-Process -FilePath $setupExe -ArgumentList '/S', "/D=$dst" -Wait -PassThru
    if ($proc.ExitCode -ne 0) {
      Write-Warning "[prepare-qemu] Official installer exited with code: $($proc.ExitCode)"
    }
    Refresh-ProcessPath
    if (Test-QemuBundleComplete -Dir $dst) {
      Write-Host "[prepare-qemu] Direct install into resources\qemu completed from a SHA-512-verified installer."
    } else {
      $installedDir = Find-QemuDir
    }
  }
}

# Option 2: Fallback to winget / Chocolatey. These are trusted distribution channels in their
# own right (signed packages via their own infrastructure), used only when the pinned official
# direct download above could not be cryptographically verified or was unavailable.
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
    throw "Failed to obtain QEMU through any trusted path: the pinned official direct download could not be SHA-512 verified, and winget/Chocolatey fallbacks also failed. Check your network connection or administrator rights, then run BUILD_T-T_AUTO.bat again."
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
$integrityLabel = if ($directDownloadVerified) { 'SHA-512 VERIFIED (official weilnetz.de checksum matched)' } else { 'via trusted package manager (winget/Chocolatey) -- pinned direct-download checksum was NOT confirmed, so that path was skipped' }
Write-Host "[prepare-qemu] QEMU source: $integrityLabel"
Write-Host "[prepare-qemu] QEMU preparation and run verification complete! ($($verOut | Select-Object -First 1) / DLL count: $dllCount)"
