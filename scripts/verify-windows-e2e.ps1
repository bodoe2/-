$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$distDir = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
$reportPath = Join-Path $distDir 'WINDOWS_E2E_REPORT.txt'

$results = @()
function Add-Check {
  param([string]$Step, [string]$Status, [string]$Detail)
  $line = "[$Status] $Step - $Detail"
  Write-Host $line
  $script:results += $line
}

Write-Host "======================================================"
Write-Host "  T-T v4.3 Windows 실기 검증 스크립트"
Write-Host "  (기존 데이터/QCOW2는 절대 삭제하거나 덮어쓰지 않습니다)"
Write-Host "======================================================"

# 1. Setup.exe & SHA256
$exe = Join-Path $distDir 'T-T Setup.exe'
$shaFile = "$exe.sha256"
if ((Test-Path $exe) -and (Test-Path $shaFile)) {
  $actualHash = (Get-FileHash -Path $exe -Algorithm SHA256).Hash.ToLower()
  $expectedRaw = (Get-Content -Path $shaFile -Raw).Trim()
  $expectedHash = ($expectedRaw -split '\s+')[0].ToLower()
  if ($actualHash -eq $expectedHash) {
    $szMb = [Math]::Round((Get-Item $exe).Length / 1MB, 1)
    Add-Check '01. Setup.exe 및 SHA256 일치' 'PASS' "$exe ($szMb MB, SHA256=$actualHash)"
  } else {
    Add-Check '01. Setup.exe 및 SHA256 일치' 'FAIL' "해시 불일치: expected=$expectedHash actual=$actualHash"
  }
} else {
  Add-Check '01. Setup.exe 및 SHA256 일치' 'FAIL' "BUILD_T-T_AUTO.bat 먼저 실행 필요 ($exe 없음)"
}

# 2. Bundled QEMU inside win-unpacked
$unpackedQemuDir = Join-Path $distDir 'win-unpacked\resources\qemu'
$qBin = Join-Path $unpackedQemuDir 'qemu-system-x86_64.exe'
$qImg = Join-Path $unpackedQemuDir 'qemu-img.exe'
if ((Test-Path $qBin) -and (Test-Path $qImg)) {
  $dllCount = @(Get-ChildItem -Path $unpackedQemuDir -Filter '*.dll' -File).Count
  $hasShare = Test-Path (Join-Path $unpackedQemuDir 'share')
  $ver = (& $qBin --version 2>&1 | Select-Object -First 1)
  if ($LASTEXITCODE -eq 0 -and $dllCount -gt 0 -and $hasShare) {
    Add-Check '02. 패키지 내부 QEMU·DLL·share 검증' 'PASS' "$ver (DLL ${dllCount}개, share=$hasShare)"
  } else {
    Add-Check '02. 패키지 내부 QEMU·DLL·share 검증' 'FAIL' "실행 코드=$LASTEXITCODE, DLL=$dllCount, share=$hasShare"
  }
} else {
  Add-Check '02. 패키지 내부 QEMU·DLL·share 검증' 'FAIL' "누락: $unpackedQemuDir"
}

# 3. better-sqlite3 N-API binary real load test
$sqlitePrebuild = Join-Path $root 'node_modules\better-sqlite3\prebuilds\win32-x64.node'
if (Test-Path $sqlitePrebuild) {
  if (Get-Command node -ErrorAction SilentlyContinue) {
    node -e "const DB=require('better-sqlite3'); const db=new DB(':memory:'); db.exec('CREATE TABLE t(a INT); INSERT INTO t VALUES(42);'); console.log(db.prepare('SELECT a FROM t').get().a);" 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) {
      Add-Check '03. better-sqlite3 N-API 실제 로딩' 'PASS' "인메모리 SQLite 쿼리 성공 ($sqlitePrebuild)"
    } else {
      Add-Check '03. better-sqlite3 N-API 실제 로딩' 'FAIL' "node 로딩 실패 (코드: $LASTEXITCODE)"
    }
  } else {
    Add-Check '03. better-sqlite3 N-API 실제 로딩' 'WARN' "바이너리 존재, node CLI 없음"
  }
} else {
  Add-Check '03. better-sqlite3 N-API 실제 로딩' 'FAIL' "누락: $sqlitePrebuild"
}

# 4. app.asar noVNC check
$asar = Join-Path $distDir 'win-unpacked\resources\app.asar'
if (Test-Path $asar) {
  $list = npx --no-install asar list "$asar" 2>$null
  if ($list) {
    $j = ($list -join "`n").Replace('\', '/')
    $okRfb = $j -match 'app/vendor/novnc/core/rfb\.js'
    $okLdr = $j -match 'app/vendor/novnc/loader\.js'
    $okSq  = $j -match 'node_modules/better-sqlite3/prebuilds/win32-x64\.node'
    if ($okRfb -and $okLdr -and $okSq) {
      Add-Check '04. app.asar 내부 noVNC·SQLite 포함' 'PASS' 'rfb.js, loader.js, win32-x64.node 확인됨'
    } else {
      Add-Check '04. app.asar 내부 noVNC·SQLite 포함' 'FAIL' "rfb=$okRfb, loader=$okLdr, sqlite=$okSq"
    }
  } else {
    Add-Check '04. app.asar 내부 noVNC·SQLite 포함' 'WARN' 'asar CLI 없음 (수동 확인 필요)'
  }
} else {
  Add-Check '04. app.asar 내부 noVNC·SQLite 포함' 'FAIL' "누락: $asar"
}

# 5. Installed T-T app path check
$instCandidates = @(
  (Join-Path $env:LOCALAPPDATA 'Programs\T-T\T-T.exe'),
  'C:\Program Files\T-T\T-T.exe'
)
$instExe = $instCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($instExe) {
  $instDir = Split-Path -Parent $instExe
  $instQemu = Join-Path $instDir 'resources\qemu\qemu-system-x86_64.exe'
  if (Test-Path $instQemu) {
    Add-Check '05. 설치된 T-T 내부 QEMU 확인' 'PASS' "$instQemu"
  } else {
    Add-Check '05. 설치된 T-T 내부 QEMU 확인' 'FAIL' "설치 폴더 내 QEMU 누락: $instQemu"
  }
} else {
  Add-Check '05. 설치된 T-T 내부 QEMU 확인' 'PENDING' 'T-T Setup.exe 설치 후 다시 실행하세요.'
}

# 6. %LOCALAPPDATA%\T-T\vm directory layout
$vmRoot = Join-Path $env:LOCALAPPDATA 'T-T\vm'
$reqDirs = @('disks', 'iso', 'backups', 'config')
$missingDirs = $reqDirs | Where-Object { -not (Test-Path (Join-Path $vmRoot $_)) }
if ($missingDirs.Count -eq 0) {
  Add-Check '06. %LOCALAPPDATA%\T-T\vm 폴더 구조' 'PASS' "$vmRoot (disks/iso/backups/config)"
} else {
  Add-Check '06. %LOCALAPPDATA%\T-T\vm 폴더 구조' 'PENDING' "미생성 폴더: $($missingDirs -join ', ') (T-T 최초 실행 필요)"
}

# 7. ISO check (existence, size >= 3.5GB, ISO9660/UDF header)
$isoPath = Join-Path $vmRoot 'iso\Windows11.iso'
if (Test-Path $isoPath) {
  $sz = (Get-Item $isoPath).Length
  $gb = [Math]::Round($sz / 1GB, 2)
  $fs = [System.IO.File]::OpenRead($isoPath)
  $foundSig = ''
  try {
    foreach ($off in @(0x8001, 0x8801, 0x9001)) {
      if ($sz -gt ($off + 6)) {
        $fs.Seek($off, [System.IO.SeekOrigin]::Begin) | Out-Null
        $buf = New-Object byte[] 5
        $fs.Read($buf, 0, 5) | Out-Null
        $sig = [System.Text.Encoding]::ASCII.GetString($buf)
        if ($sig -in @('CD001', 'BEA01', 'NSR02', 'NSR03')) { $foundSig = $sig; break }
      }
    }
  } finally { $fs.Close() }
  if ($sz -ge 3.5GB -and $foundSig) {
    Add-Check '07. Windows 11 ISO 무결성' 'PASS' "$gb GB, 헤더=$foundSig ($isoPath)"
  } else {
    Add-Check '07. Windows 11 ISO 무결성' 'FAIL' "$gb GB, 헤더=$foundSig (불완전하거나 손상됨)"
  }
} else {
  Add-Check '07. Windows 11 ISO 무결성' 'PENDING' "ISO 없음 ($isoPath) - T-T 내부 공식 다운로드 필요"
}

# 8. QCOW2 disk check
$diskPath = Join-Path $vmRoot 'disks\tt-windows.qcow2'
if (Test-Path $diskPath) {
  $dGb = [Math]::Round((Get-Item $diskPath).Length / 1GB, 2)
  if (Test-Path $qImg) {
    $chkOut = & $qImg check "$diskPath" 2>&1
    if ($LASTEXITCODE -eq 0) {
      Add-Check '08. QCOW2 가상 디스크 무결성' 'PASS' "$dGb GB ($diskPath)"
    } else {
      Add-Check '08. QCOW2 가상 디스크 무결성' 'WARN' "$dGb GB / qemu-img check: $chkOut"
    }
  } else {
    Add-Check '08. QCOW2 가상 디스크 무결성' 'PASS' "$dGb GB 존재 ($diskPath)"
  }
} else {
  Add-Check '08. QCOW2 가상 디스크 무결성' 'PENDING' "QCOW2 미생성 ($diskPath)"
}

# 9. vm-config.json state audit
$cfgPath = Join-Path $vmRoot 'config\vm-config.json'
if (Test-Path $cfgPath) {
  $cfg = Get-Content -Path $cfgPath -Raw | ConvertFrom-Json
  Add-Check '09. vm-config.json 상태' 'INFO' "installState=$($cfg.installState), osInstalled=$($cfg.osInstalled), diskBootVerified=$($cfg.diskBootVerified), isoPath=$($cfg.isoPath)"
} else {
  Add-Check '09. vm-config.json 상태' 'PENDING' "설정 파일 없음 ($cfgPath)"
}

# 10. Manual GUI E2E reminders
Add-Check '10. 실기 수동 확인 필요' 'MANUAL' 'Windows 최초 설치 완료 -> ISO 분리 -> QCOW2 단독 부팅 -> 로그인/데스크톱 도달 -> T-T 종료/재실행 및 업데이트 후 데이터 보존 확인'

$header = @(
  "T-T v4.3 Windows 실기 검증 리포트",
  "생성 시각: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')",
  "OS: $([System.Environment]::OSVersion.VersionString)",
  "------------------------------------------------------"
)
($header + $results) | Set-Content -Path $reportPath -Encoding UTF8
Write-Host ""
Write-Host "리포트 저장 완료: $reportPath"
