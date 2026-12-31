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
  Write-Host "[prepare-qemu] resources\qemu 에 완전한 QEMU 번들이 이미 준비되어 있습니다."
  & $dstQemu --version | Select-Object -First 1
  exit 0
}

$installedDir = Find-QemuDir

# 1) Prefer pinned official Weilnetz installer with SHA-512 verification when available
if (-not $installedDir) {
  $tmpDir = Join-Path $env:TEMP 'tt-qemu-setup'
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  $setupExe = Join-Path $tmpDir $PinnedQemuInstaller
  $shaFile  = "$setupExe.sha512"

  try {
    Write-Host "[prepare-qemu] 공식 QEMU $PinnedQemuVersion ($PinnedQemuUrl) 다운로드 시도 중..."
    Invoke-WebRequest -Uri $PinnedQemuUrl -OutFile $setupExe -UseBasicParsing -TimeoutSec 300
    if (Test-Path $setupExe) {
      # Verify SHA-512 checksum against official .sha512 file when reachable
      try {
        Invoke-WebRequest -Uri $PinnedQemuSha512Url -OutFile $shaFile -UseBasicParsing -TimeoutSec 30
        $expectedRaw = (Get-Content -Path $shaFile -Raw).Trim()
        $expectedHash = ($expectedRaw -split '\s+')[0].ToLower()
        $actualHash = (Get-FileHash -Path $setupExe -Algorithm SHA512).Hash.ToLower()
        if ($expectedHash -and $expectedHash.Length -eq 128 -and $actualHash -ne $expectedHash) {
          throw "QEMU SHA-512 검증 실패! 예상=$expectedHash / 실제=$actualHash"
        }
        Write-Host "[prepare-qemu] QEMU SHA-512 무결성 검증 통과: $actualHash"
      } catch {
        if ($_.Exception.Message -match 'SHA-512 검증 실패') { throw }
        Write-Warning "[prepare-qemu] 공식 .sha512 파일을 가져오지 못했습니다 ($($_.Exception.Message))."
      }

      Write-Host "[prepare-qemu] QEMU $PinnedQemuVersion 자동 설치 중 (/S /D=$dst)..."
      $proc = Start-Process -FilePath $setupExe -ArgumentList '/S', "/D=$dst" -Wait -PassThru
      if ($proc.ExitCode -ne 0) {
        Write-Warning "[prepare-qemu] 공식 설치 프로그램 종료 코드: $($proc.ExitCode)"
      }
      Refresh-ProcessPath
      if (Test-QemuBundleComplete -Dir $dst) {
        Write-Host "[prepare-qemu] resources\qemu 에 직접 설치 완료."
      } else {
        $installedDir = Find-QemuDir
      }
    }
  } catch {
    Write-Warning "[prepare-qemu] 공식 직접 다운로드/설치 실패: $($_.Exception.Message) (대체 수단 확인 중...)"
  }
}

# 2) Fallback: winget / Chocolatey
if (-not (Test-QemuBundleComplete -Dir $dst) -and -not $installedDir) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Host '[prepare-qemu] winget으로 공식 QEMU (SoftwareFreedomConservancy.QEMU) 설치 시도 중...'
    winget install --id SoftwareFreedomConservancy.QEMU -e --accept-source-agreements --accept-package-agreements --silent
    if ($LASTEXITCODE -ne 0) {
      Write-Warning "[prepare-qemu] winget 설치 종료 코드: $LASTEXITCODE"
    }
    Refresh-ProcessPath
    $installedDir = Find-QemuDir
  }
  if (-not $installedDir -and (Get-Command choco -ErrorAction SilentlyContinue)) {
    Write-Host '[prepare-qemu] Chocolatey로 QEMU 설치 시도 중...'
    choco install qemu --no-progress -y
    if ($LASTEXITCODE -ne 0) {
      Write-Warning "[prepare-qemu] choco 설치 종료 코드: $LASTEXITCODE"
    }
    Refresh-ProcessPath
    $installedDir = Find-QemuDir
  }
}

if (-not (Test-QemuBundleComplete -Dir $dst)) {
  if (-not $installedDir) {
    throw "QEMU 자동 확보 실패. 공식 직접 다운로드(v$PinnedQemuVersion) 및 winget/Chocolatey가 모두 실패했습니다. 네트워크 연결 또는 관리자 권한을 확인한 뒤 다시 BUILD_T-T_AUTO.bat을 실행해 주세요."
  }
  Write-Host "[prepare-qemu] $installedDir -> $dst 전체 파일(DLL·share·라이선스 포함) 복사 중..."
  Copy-Item -Path (Join-Path $installedDir '*') -Destination $dst -Recurse -Force
}

$notice = Join-Path $root 'THIRD_PARTY_NOTICES.md'
if (Test-Path $notice) {
  Copy-Item -Path $notice -Destination (Join-Path $dst 'THIRD_PARTY_NOTICES.md') -Force
}

if (-not (Test-QemuBundleComplete -Dir $dst)) {
  throw "resources\qemu 번들 검증 실패: qemu-system-x86_64.exe, qemu-img.exe, 필수 DLL 또는 share\ 폴더가 누락되었습니다."
}

# Smoke test real execution
$verOut = & $dstQemu --version 2>&1
if ($LASTEXITCODE -ne 0) {
  throw "번들된 qemu-system-x86_64.exe 실행 테스트 실패 (코드: $LASTEXITCODE): $verOut"
}
$imgOut = & $dstImg --version 2>&1
if ($LASTEXITCODE -ne 0) {
  throw "번들된 qemu-img.exe 실행 테스트 실패 (코드: $LASTEXITCODE): $imgOut"
}

$dllCount = @(Get-ChildItem -Path $dst -Filter '*.dll' -File).Count
Write-Host "[prepare-qemu] QEMU 준비 및 실행 검증 완료! ($($verOut | Select-Object -First 1) / DLL ${dllCount}개)"
