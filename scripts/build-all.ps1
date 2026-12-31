$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$currentStep = '초기화'

function Refresh-ProcessPath {
  $m = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
  $u = [System.Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$m;$u"
}

try {
  $currentStep = '[1/7] Node.js 환경 확인'
  Write-Host "--- $currentStep ---"
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    if (Test-Path 'C:\Program Files\nodejs\node.exe') {
      $env:Path = "C:\Program Files\nodejs;$env:Path"
    } elseif (Get-Command winget -ErrorAction SilentlyContinue) {
      Write-Host 'Node.js가 없어 winget으로 LTS 설치를 시도합니다...'
      winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements --silent
      Refresh-ProcessPath
      if (-not (Get-Command node -ErrorAction SilentlyContinue) -and (Test-Path 'C:\Program Files\nodejs\node.exe')) {
        $env:Path = "C:\Program Files\nodejs;$env:Path"
      }
    }
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
      throw 'Node.js 22/24 LTS가 필요합니다. https://nodejs.org 에서 설치한 뒤 다시 실행해 주세요.'
    }
  }
  Write-Host ("Node.js: " + (node -v))

  $currentStep = '[2/7] 프로젝트 의존성 설치 및 better-sqlite3 N-API 바이너리 확인'
  Write-Host "--- $currentStep ---"
  npm install --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw "npm install 실패 (코드: $LASTEXITCODE)" }

  # Verify better-sqlite3 v13 N-API prebuilt Windows x64 binary is present (no node-gyp required)
  $sqlitePrebuild = Join-Path $root 'node_modules\better-sqlite3\prebuilds\win32-x64.node'
  if (-not (Test-Path $sqlitePrebuild)) {
    throw "better-sqlite3 Windows x64 N-API 바이너리가 누락되었습니다: $sqlitePrebuild"
  }
  Write-Host "[OK] better-sqlite3 prebuilds/win32-x64.node 확인됨"

  # Ensure Electron runtime binary is present when --ignore-scripts skipped electron postinstall
  $electronDist = Join-Path $root 'node_modules\electron\dist\electron.exe'
  if (-not (Test-Path $electronDist)) {
    Write-Host 'Electron 런타임 바이너리 내려받는 중...'
    node "$root\node_modules\electron\install.js"
    if ($LASTEXITCODE -ne 0) { throw "Electron 바이너리 설치 실패 (코드: $LASTEXITCODE)" }
  }

  $currentStep = '[3/7] QEMU Windows 바이너리(v11.2.0 고정) 및 GPLv2 라이선스 자동 준비'
  Write-Host "--- $currentStep ---"
  powershell -NoProfile -ExecutionPolicy Bypass -File "$root\scripts\prepare-qemu.ps1"
  if ($LASTEXITCODE -ne 0) { throw 'QEMU 준비 실패' }

  node --test tests/os-provision.test.js
  if ($LASTEXITCODE -ne 0) { throw 'OS 자동 준비 테스트 실패' }
  if ((Get-Content -Raw "$root\tt-os-iso\build-tt-iso.sh") -match "`r") { throw 'build-tt-iso.sh가 CRLF입니다. LF로 저장해야 WSL에서 실행됩니다.' }

  $currentStep = '[4/7] noVNC 오프라인 번들링'
  Write-Host "--- $currentStep ---"
  npm run bundle:novnc
  if ($LASTEXITCODE -ne 0) { throw 'noVNC 번들링 실패' }

  $currentStep = '[5/7] 빌드 전 필수 구성 요소 검증 (--strict)'
  Write-Host "--- $currentStep ---"
  node "$root\scripts\verify-bundle.js" --strict
  if ($LASTEXITCODE -ne 0) { throw '필수 구성 요소 검증 실패 (빌드 중단)' }

  $currentStep = '[6/7] 이전 빌드 산출물 정리 및 T-T Setup.exe 패키징'
  Write-Host "--- $currentStep ---"
  $exe = Join-Path $root 'dist\T-T Setup.exe'
  $shaFile = "$exe.sha256"
  $unpacked = Join-Path $root 'dist\win-unpacked'
  if (Test-Path $exe) { Remove-Item -Force $exe }
  if (Test-Path $shaFile) { Remove-Item -Force $shaFile }
  if (Test-Path $unpacked) { Remove-Item -Recurse -Force $unpacked }

  npx electron-builder --win nsis --x64 -c.npmRebuild=false --publish never
  if ($LASTEXITCODE -ne 0) { throw "electron-builder 빌드 실패 (코드: $LASTEXITCODE)" }

  $currentStep = '[7/7] 최종 패키징 결과물(QEMU·DLL·app.asar·noVNC·Setup.exe·SHA256) 검증'
  Write-Host "--- $currentStep ---"
  if (-not (Test-Path $exe)) { throw "최종 산출물 없음: $exe" }
  $size = (Get-Item $exe).Length
  if ($size -lt 10MB) { throw "비정상적으로 작은 Setup.exe 크기: $size bytes" }

  # Verify packed win-unpacked tree (exact contents embedded into T-T Setup.exe)
  $packedQemuDir = Join-Path $unpacked 'resources\qemu'
  $packedQemu = Join-Path $packedQemuDir 'qemu-system-x86_64.exe'
  $packedImg  = Join-Path $packedQemuDir 'qemu-img.exe'
  $packedAsar = Join-Path $unpacked 'resources\app.asar'
  if (-not (Test-Path $packedQemu)) { throw "최종 패키지 내부에 qemu-system-x86_64.exe 누락: $packedQemu" }
  if (-not (Test-Path $packedImg))  { throw "최종 패키지 내부에 qemu-img.exe 누락: $packedImg" }
  $packedIsoBuilder = Join-Path $unpacked 'resources\tt-os-iso\build-tt-iso.sh'
  if (-not (Test-Path $packedIsoBuilder)) { throw "최종 패키지 내부에 tt-os-iso/build-tt-iso.sh 누락: $packedIsoBuilder" }
  if (-not (Test-Path $packedAsar)) { throw "최종 패키지 내부에 app.asar 누락: $packedAsar" }

  $packedDlls = @(Get-ChildItem -Path $packedQemuDir -Filter '*.dll' -File)
  if ($packedDlls.Count -eq 0) { throw "최종 패키지 resources\qemu 내부에 필수 DLL 누락" }
  if (-not (Test-Path (Join-Path $packedQemuDir 'share'))) { throw "최종 패키지 resources\qemu\share 데이터 폴더 누락" }

  # Verify packaged QEMU and qemu-img actually run
  & $packedQemu --version | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "패키징된 qemu-system-x86_64.exe 실행 테스트 실패 (코드: $LASTEXITCODE)" }
  & $packedImg --version | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "패키징된 qemu-img.exe 실행 테스트 실패 (코드: $LASTEXITCODE)" }
  Write-Host "[OK] 패키징된 qemu-system-x86_64.exe / qemu-img.exe 실행 테스트 통과 (DLL $($packedDlls.Count)개, share 폴더 확인)" 

  # Verify app.asar contains noVNC bundle files
  $asarCheck = npx --no-install asar list "$packedAsar" 2>$null
  if ($asarCheck) {
    $joined = ($asarCheck -join "`n").Replace('\', '/')
    if ($joined -notmatch 'app/vendor/novnc/core/rfb\.js') { throw "app.asar 내부에 app/vendor/novnc/core/rfb.js 누락" }
    if ($joined -notmatch 'app/vendor/novnc/loader\.js') { throw "app.asar 내부에 app/vendor/novnc/loader.js 누락" }
    if ($joined -notmatch 'node_modules/better-sqlite3/prebuilds/win32-x64\.node') { throw "app.asar 내부에 better-sqlite3 win32-x64.node 누락" }
    Write-Host "[OK] app.asar 내부 noVNC(rfb.js, loader.js) 및 better-sqlite3 바이너리 확인됨"
  } else {
    Write-Warning "[WARN] 로컬 asar CLI를 찾을 수 없어 app.asar 내부 파일 목록 자동 검사를 건너뛰었습니다. Windows 실기에서 직접 확인해 주세요."
  }

  $hash = (Get-FileHash -Path $exe -Algorithm SHA256).Hash.ToLower()
  "$hash  T-T Setup.exe" | Set-Content -Path $shaFile -Encoding UTF8
  Write-Host "======================================================"
  Write-Host "성공! $exe ($size bytes)"
  Write-Host "SHA256: $hash"
  Write-Host "해시 파일: $shaFile"
  Write-Host "======================================================"
} catch {
  Write-Host ""
  Write-Host "[오류 발생 위치] $currentStep" -ForegroundColor Red
  Write-Host "[오류 내용] $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
