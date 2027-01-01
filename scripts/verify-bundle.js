/**
 * Checks required artifacts (QEMU, qemu-img, DLLs, share/, offline noVNC loader & rfb,
 * isoManager, better-sqlite3 N-API, VNC port match, NSIS %LOCALAPPDATA% data preservation,
 * and removal of manual QEMU/ISO picker buttons) before packaging T-T Setup.exe.
 * Pass --strict to exit with code 1 when ANY required component is missing.
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const strict = process.argv.includes('--strict');
const modeArg = process.argv.find(a => a.startsWith('--mode='));
const mode = modeArg ? modeArg.split('=')[1] : 'windows'; // windows | portable | installer | linux

const checks = [
  {
    name: 'noVNC offline bundle (app/vendor/novnc/core/rfb.js)',
    ok: () => fs.existsSync(path.join(root, 'app', 'vendor', 'novnc', 'core', 'rfb.js'))
  },
  {
    name: 'noVNC offline loader (app/vendor/novnc/loader.js)',
    ok: () => fs.existsSync(path.join(root, 'app', 'vendor', 'novnc', 'loader.js'))
  },
  {
    name: 'noVNC package (node_modules/@novnc/novnc/package.json)',
    ok: () => fs.existsSync(path.join(root, 'node_modules', '@novnc', 'novnc', 'package.json'))
  },
  {
    scope: 'windows',
    name: 'Bundled QEMU engine (resources/qemu/qemu-system-x86_64.exe)',
    ok: () => fs.existsSync(path.join(root, 'resources', 'qemu', 'qemu-system-x86_64.exe'))
  },
  {
    scope: 'windows',
    name: 'Bundled qemu-img (resources/qemu/qemu-img.exe)',
    ok: () => fs.existsSync(path.join(root, 'resources', 'qemu', 'qemu-img.exe'))
  },
  {
    scope: 'windows',
    name: 'Bundled QEMU runtime DLLs & share/ directory (resources/qemu/)',
    ok: () => {
      const qdir = path.join(root, 'resources', 'qemu');
      if (!fs.existsSync(qdir)) return false;
      const entries = fs.readdirSync(qdir, { withFileTypes: true });
      const hasDll = entries.some(e => e.isFile() && e.name.toLowerCase().endsWith('.dll'));
      const hasShare = entries.some(e => e.isDirectory() && e.name.toLowerCase() === 'share');
      return hasDll && hasShare;
    }
  },
  {
    name: 'ISO auto-preparation module (electron/isoManager.js)',
    ok: () => fs.existsSync(path.join(root, 'electron', 'isoManager.js'))
  },
  {
    name: 'T-T OS ISO picker is connected through UI, preload, and main process',
    ok: () => {
      const html = fs.readFileSync(path.join(root, 'app', 'index.html'), 'utf8');
      const preload = fs.readFileSync(path.join(root, 'electron', 'preload.js'), 'utf8');
      const main = fs.readFileSync(path.join(root, 'electron', 'main.js'), 'utf8');
      const handlerStart = main.indexOf("handleSafe('vm:pick-iso'");
      const handlerEnd = main.indexOf("handleSafe('vm:pick-shared-folder'", handlerStart);
      const pickerHandler = handlerStart >= 0
        ? main.slice(handlerStart, handlerEnd > handlerStart ? handlerEnd : undefined)
        : '';
      const uiPicker = html.includes('T-T OS ISO 선택') && /pickIso\s*\(/.test(html);
      const preloadApi = /pickIso:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('vm:pick-iso'\)/.test(preload);
      const verifiedFallback = pickerHandler.includes('verifyIsoArtifact')
        && pickerHandler.includes('showOpenDialog')
        && pickerHandler.includes('defaultSelected');
      return uiPicker && preloadApi && verifiedFallback && !/pickQemu\s*\(/.test(html);
    }
  },
  {
    name: 'Prebuilt, version-pinned T-T OS ISO shipped for WSL-free setup',
    ok: () => {
      const dir = path.join(root, 'tt-os-iso', 'prebuilt');
      const iso = path.join(dir, 'T-T-OS-x64.iso');
      const sha = path.join(dir, 'T-T-OS-x64.iso.sha256');
      const version = path.join(dir, 'T-T-OS-x64.iso.build-version');
      if (![iso, sha, version].every(f => fs.existsSync(f))) return false;
      const marker = fs.readFileSync(version, 'utf8').trim();
      const expected = require(path.join(root, 'electron', 'osProvisioner.js')).REQUIRED_TT_OS_BUILD_VERSION;
      return marker === expected && fs.statSync(iso).size >= 200 * 1024 * 1024;
    }
  },
  {
    name: 'GPLv2 / Third-Party Notice (THIRD_PARTY_NOTICES.md)',
    ok: () => fs.existsSync(path.join(root, 'THIRD_PARTY_NOTICES.md'))
  },
  {
    scope: 'installer',
    name: 'NSIS %LOCALAPPDATA% data-preservation hook (build/installer.nsh)',
    ok: () => {
      const p = path.join(root, 'build', 'installer.nsh');
      if (!fs.existsSync(p)) return false;
      const txt = fs.readFileSync(p, 'utf8');
      return txt.includes('$LOCALAPPDATA\\T-T\\vm\\iso')
        && txt.includes('$LOCALAPPDATA\\T-T\\vm\\disks')
        && !/\b(RMDir|Delete)\b/i.test(txt);
    }
  },
  {
    name: 'VNC port consistency (buildQemuArgs === VmDisplayBridge)',
    ok: () => {
      const { validateVmConfig, recommendVmResources } = require(path.join(root, 'electron', 'vmConfig.js'));
      const { buildQemuArgs } = require(path.join(root, 'electron', 'vmManager.js'));
      const { VmDisplayBridge } = require(path.join(root, 'electron', 'vmDisplayBridge.js'));
      const rec = recommendVmResources();
      const cfg = validateVmConfig({ vncPort: 5901, diskPath: path.join(root, 'dummy.qcow2') }, rec);
      const { args } = buildQemuArgs(cfg);
      const vncArg = args[args.indexOf('-vnc') + 1] || '';
      const disp = Number(vncArg.split(':')[1]);
      const br = new VmDisplayBridge(cfg.vncPort);
      return (5900 + disp) === br.vncPort && !args.includes('-snapshot');
    }
  },
  {
    name: 'Realistic Windows install threshold (>= 6GB, not 100MB)',
    ok: () => {
      const { MIN_WIN11_INSTALLED_BYTES } = require(path.join(root, 'electron', 'vmManager.js'));
      return MIN_WIN11_INSTALLED_BYTES >= 6 * 1024 * 1024 * 1024;
    }
  },
  {
    name: 'Real disk-only boot verification gate (QMP status + VNC + persistent disk)',
    ok: () => {
      const main = fs.readFileSync(path.join(root, 'electron', 'main.js'), 'utf8');
      const vm = fs.readFileSync(path.join(root, 'electron', 'vmManager.js'), 'utf8');
      const startsDiskOnly = main.includes('requireVm().start({ diskOnly: true })')
        || main.includes('vm.start({ diskOnly: true })');
      const verifyHandler = main.includes("handleSafe('vm:verify-disk-boot'")
        && startsDiskOnly;
      const qmpVerification = vm.includes("sendQmpCommand(activeCfg.qmpPort, 'query-status'")
        && /st\.status\s*===\s*'running'/.test(vm)
        && /diskBootVerified:\s*true/.test(vm)
        && vm.includes('lastDiskBootVerifiedAt');
      return verifyHandler && qmpVerification;
    }
  },
  {
    name: 'No -machine accel= / -accel conflict (QEMU 11.2 compat)',
    ok: () => {
      const { buildQemuArgs } = require(path.join(root, 'electron', 'vmManager.js'));
      const { args } = buildQemuArgs({ cpuCores: 2, memoryMb: 4096, diskPath: 'd.qcow2', vncPort: 5901, qmpPort: 4444, accel: 'auto' }, { accelAvailable: 'tcg' });
      const mach = args[args.indexOf('-machine') + 1] || '';
      return mach === 'q35' && args.includes('-accel');
    }
  },
  {
    name: 'Detailed QEMU error diagnostics (DLL/path/permission)',
    ok: () => {
      const { formatQemuSpawnError, formatQemuExitError } = require(path.join(root, 'electron', 'vmManager.js'));
      const d1 = formatQemuExitError(0xC0000135, null, { missing: ['libglib.dll'] });
      const d2 = formatQemuSpawnError({ code: 'EACCES', message: 'denied' }, 'C:\\qemu.exe');
      return d1.includes('0xC0000135') && d2.includes('권한');
    }
  },
  {
    name: 'tt-os-iso in extraResources (package.json, outside app.asar)',
    ok: () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      const extras = (pkg.build && pkg.build.extraResources) || [];
      return extras.some(e => e.to === 'tt-os-iso');
    }
  },
  {
    scope: 'installer',
    name: 'deleteAppDataOnUninstall === false (package.json)',
    ok: () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      return pkg.build && pkg.build.nsis && pkg.build.nsis.deleteAppDataOnUninstall === false;
    }
  },
  {
    name: 'better-sqlite3 ^13.x N-API Windows/Electron 45 compat (package.json)',
    ok: () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      return Boolean(pkg.dependencies && /^[\^~]?13\./.test(String(pkg.dependencies['better-sqlite3'] || '')));
    }
  }
];

let failed = 0;
const activeChecks = checks.filter(c => !c.scope || c.scope === mode || (mode === 'portable' && c.scope === 'windows') || (mode === 'installer' && c.scope === 'windows'));
console.log(`=== T-T 자동 빌드 검증 (${mode.toUpperCase()} / ${strict ? 'STRICT' : 'REPORT'}) ===`);
for (const c of activeChecks) {
  let pass = false;
  try { pass = Boolean(c.ok()); } catch { pass = false; }
  console.log(`${pass ? '[OK]' : '[MISSING/FAIL]'} ${c.name}`);
  if (!pass) failed++;
}
console.log(`검증 완료: 통과 ${activeChecks.length - failed}건 / 실패·누락 ${failed}건`);
if (strict && failed > 0) {
  console.error('필수 구성 요소가 누락되어 불완전한 Setup.exe 생성을 중단합니다.');
  process.exit(1);
}
