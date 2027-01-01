param(
    [ValidateSet('installer', 'portable')]
    [string]$Target = 'installer'
)

# T-T Windows packaging pipeline. The Ubuntu ISO is prebuilt on GitHub Linux runners.
# Select -Target portable for a single-file portable executable or installer for NSIS.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

$currentStep = '[1/7] Check Node.js environment'
Write-Host "--- $currentStep ---"

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $nodeCommand) {
    throw 'Node.js is not available. The GitHub Actions workflow must use actions/setup-node first.'
}
Write-Host ("Node.js: " + (& node --version))

$vmDisplayJs = @(
    (Join-Path $root 'electron\vmDisplayBridge.js'),
    (Join-Path $root 'electron\main.js'),
    (Join-Path $root 'electron\preload.js'),
    (Join-Path $root 'electron\guestFileLauncher.js')
)
foreach ($jsFile in $vmDisplayJs) {
    & node --check $jsFile
    if ($LASTEXITCODE -ne 0) {
        throw "JavaScript syntax check failed: $jsFile"
    }
}
Write-Host '[OK] VM display bridge and Electron IPC files pass JavaScript syntax checks.'

$currentStep = '[2/7] Install project dependencies and verify native binaries'
Write-Host "--- $currentStep ---"
& npm install --no-audit --no-fund --ignore-scripts
if ($LASTEXITCODE -ne 0) {
    throw "npm install failed with exit code $LASTEXITCODE"
}

$sqlitePrebuild = Join-Path $root 'node_modules\better-sqlite3\prebuilds\win32-x64.node'
if (-not (Test-Path -LiteralPath $sqlitePrebuild -PathType Leaf)) {
    throw "better-sqlite3 Windows x64 N-API binary is missing: $sqlitePrebuild"
}
Write-Host '[OK] better-sqlite3 Windows x64 prebuilt binary found.'

$electronExe = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path -LiteralPath $electronExe -PathType Leaf)) {
    Write-Host '[INFO] Downloading Electron runtime binary...'
    & node (Join-Path $root 'node_modules\electron\install.js')
    if ($LASTEXITCODE -ne 0) {
        throw "Electron runtime download failed with exit code $LASTEXITCODE"
    }
}
if (-not (Test-Path -LiteralPath $electronExe -PathType Leaf)) {
    throw 'Electron runtime binary is still missing after installation.'
}

$currentStep = '[3/7] Prepare and verify bundled QEMU'
Write-Host "--- $currentStep ---"
$qemuPrep = Join-Path $root 'scripts\prepare-qemu.ps1'
if (-not (Test-Path -LiteralPath $qemuPrep -PathType Leaf)) {
    throw "QEMU preparation script is missing: $qemuPrep"
}
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $qemuPrep
if ($LASTEXITCODE -ne 0) {
    throw "QEMU preparation failed with exit code $LASTEXITCODE"
}

& node --test (Join-Path $root 'tests\os-provision.test.js')
if ($LASTEXITCODE -ne 0) {
    throw "OS provisioning tests failed with exit code $LASTEXITCODE"
}

# The packaged app may build an ISO on first launch, so keep its builder script LF-only.
$isoBuilder = Join-Path $root 'tt-os-iso\build-tt-iso.sh'
if (-not (Test-Path -LiteralPath $isoBuilder -PathType Leaf)) {
    throw "The runtime ISO builder script is missing: $isoBuilder"
}
$isoBuilderText = [System.IO.File]::ReadAllText($isoBuilder)
if ($isoBuilderText.Contains("`r")) {
    throw 'tt-os-iso/build-tt-iso.sh must use LF line endings. The ISO will not be built during this installer build.'
}
$gitBash = Join-Path $env:ProgramFiles 'Git\bin\bash.exe'
if (-not (Test-Path -LiteralPath $gitBash -PathType Leaf)) {
    throw "Git Bash is required to syntax-check the T-T OS boot scripts: $gitBash"
}
$bootScripts = @(
    $isoBuilder,
    (Join-Path $root 'tt-os-iso\overlay\usr\local\bin\tt-os-session.sh'),
    (Join-Path $root 'tt-os-iso\overlay\usr\local\bin\tt-os-set-resolution.sh'),
    (Join-Path $root 'tt-os-iso\overlay\usr\local\bin\tt-os-home-persistence.sh'),
    (Join-Path $root 'tt-os-iso\overlay\usr\local\bin\tt-os-check-persistence.sh'),
    (Join-Path $root 'tt-os-iso\overlay\usr\local\bin\tt-os-launch.sh')
)
foreach ($bootScript in $bootScripts) {
    if (-not (Test-Path -LiteralPath $bootScript -PathType Leaf)) {
        throw "Required T-T OS boot script is missing: $bootScript"
    }
    & $gitBash -n $bootScript
    if ($LASTEXITCODE -ne 0) {
        throw "Bash syntax check failed: $bootScript"
    }
}
Write-Host '[OK] T-T OS boot scripts pass Bash syntax validation. ISO build remains deferred to first-run provisioning.'

$currentStep = '[4/7] Bundle noVNC for offline use'
Write-Host "--- $currentStep ---"
& npm run bundle:novnc
if ($LASTEXITCODE -ne 0) {
    throw "noVNC bundling failed with exit code $LASTEXITCODE"
}

$currentStep = '[5/7] Verify all required installer components'
Write-Host "--- $currentStep ---"
& node (Join-Path $root 'scripts\verify-bundle.js') --strict "--mode=$Target"
if ($LASTEXITCODE -ne 0) {
    throw "Strict bundle verification failed with exit code $LASTEXITCODE"
}

$distDir = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
$outputName = if ($Target -eq 'portable') { 'T-T Portable.exe' } else { 'T-T Setup.exe' }
$outputExe = Join-Path $distDir $outputName
$shaFile = "$outputExe.sha256"
$unpackedDir = Join-Path $distDir 'win-unpacked'
$electronBuilderTarget = if ($Target -eq 'portable') { 'portable' } else { 'nsis' }

$currentStep = "[6/7] Build T-T Windows $Target package"
Write-Host "--- $currentStep ---"

foreach ($pathToRemove in @($outputExe, $shaFile)) {
    if (Test-Path -LiteralPath $pathToRemove) {
        Remove-Item -LiteralPath $pathToRemove -Force
    }
}
if (Test-Path -LiteralPath $unpackedDir) {
    Remove-Item -LiteralPath $unpackedDir -Recurse -Force
}

# npmRebuild=false is configured in package.json. Do not pass -c.npmRebuild=false:
# electron-builder interprets that syntax as a config-file path.
& npx --no-install electron-builder --win $electronBuilderTarget --x64 --publish never
if ($LASTEXITCODE -ne 0) {
    throw "electron-builder ($electronBuilderTarget) failed with exit code $LASTEXITCODE"
}

$currentStep = "[7/7] Verify final T-T $Target package, embedded ISO and SHA-256"
Write-Host "--- $currentStep ---"
if (-not (Test-Path -LiteralPath $outputExe -PathType Leaf)) {
    throw "T-T output executable was not created: $outputExe"
}

$outputInfo = Get-Item -LiteralPath $outputExe
if ($outputInfo.Length -lt 10MB) {
    throw "T-T executable is unexpectedly small: $($outputInfo.Length) bytes"
}

$packedResources = Join-Path $unpackedDir 'resources'
$packedAppDir = Join-Path $packedResources 'app'
$packedAppManifest = Join-Path $packedAppDir 'package.json'
$packedMain = Join-Path $packedAppDir 'electron\main.js'
$packedIndex = Join-Path $packedAppDir 'app\index.html'
$packedNoVncRfb = Join-Path $packedAppDir 'app\vendor\novnc\core\rfb.js'
$packedNoVncLoader = Join-Path $packedAppDir 'app\vendor\novnc\loader.js'
$packedSqlite = Join-Path $packedAppDir 'node_modules\better-sqlite3\prebuilds\win32-x64.node'
$packedQemuDir = Join-Path $packedResources 'qemu'
$packedQemu = Join-Path $packedQemuDir 'qemu-system-x86_64.exe'
$packedQemuImg = Join-Path $packedQemuDir 'qemu-img.exe'
$packedIso = Join-Path $packedResources 'tt-os-iso\prebuilt\T-T-OS-x64.iso'
$packedIsoSha = Join-Path $packedResources 'tt-os-iso\prebuilt\T-T-OS-x64.iso.sha256'
$packedIsoVersion = Join-Path $packedResources 'tt-os-iso\prebuilt\T-T-OS-x64.iso.build-version'

foreach ($requiredFile in @(
    $packedAppManifest,
    $packedMain,
    $packedIndex,
    $packedNoVncRfb,
    $packedNoVncLoader,
    $packedSqlite,
    $packedQemu,
    $packedQemuImg,
    $packedIso,
    $packedIsoSha,
    $packedIsoVersion
)) {
    if (-not (Test-Path -LiteralPath $requiredFile -PathType Leaf)) {
        throw "Required packaged file is missing: $requiredFile"
    }
}

$packedVersion = (Get-Content -LiteralPath $packedIsoVersion -Raw).Trim()
if ($packedVersion -ne '2027.01.01-gui9') {
    throw "Packaged T-T OS ISO version mismatch: $packedVersion"
}
$isoHash = (Get-FileHash -LiteralPath $packedIso -Algorithm SHA256).Hash.ToLowerInvariant()
$expectedIsoHash = ((Get-Content -LiteralPath $packedIsoSha -Raw).Trim() -split '\\s+')[0].ToLowerInvariant()
if ($isoHash -ne $expectedIsoHash) {
    throw 'Packaged T-T OS ISO SHA256 verification failed.'
}
if ((Get-Item -LiteralPath $packedIso).Length -lt 200MB) {
    throw 'Packaged T-T OS ISO is smaller than the minimum expected size.'
}

$packagedManifest = Get-Content -LiteralPath $packedAppManifest -Raw | ConvertFrom-Json
if ($packagedManifest.main -ne 'electron/main.js') {
    throw "Packaged package.json has an unexpected main entry: $($packagedManifest.main)"
}
Write-Host '[OK] Electron app, noVNC, SQLite, QEMU and the verified prebuilt T-T OS ISO are present.'

$qemuDlls = @(Get-ChildItem -LiteralPath $packedQemuDir -Filter '*.dll' -File)
if ($qemuDlls.Count -eq 0) {
    throw 'Bundled QEMU runtime DLLs are missing.'
}
if (-not (Test-Path -LiteralPath (Join-Path $packedQemuDir 'share') -PathType Container)) {
    throw 'Bundled QEMU share directory is missing.'
}

& $packedQemu --version | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw 'Packaged qemu-system-x86_64.exe failed its execution test.'
}
& $packedQemuImg --version | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw 'Packaged qemu-img.exe failed its execution test.'
}
Write-Host "[OK] Packaged QEMU run tests passed; DLL count: $($qemuDlls.Count)."

$sha256 = (Get-FileHash -LiteralPath $outputExe -Algorithm SHA256).Hash.ToLowerInvariant()
"$sha256  $outputName" | Set-Content -LiteralPath $shaFile -Encoding Ascii

Write-Host '======================================================'
Write-Host "SUCCESS: $outputExe"
Write-Host "Size: $($outputInfo.Length) bytes"
Write-Host "SHA256: $sha256"
Write-Host "Checksum: $shaFile"
Write-Host "Build target: Windows $Target"
Write-Host 'T-T OS ISO: prebuilt by GitHub Linux runner and embedded in the portable package'
Write-Host 'WSL: not required on the user's Windows PC'
Write-Host '======================================================'
