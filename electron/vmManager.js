const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { ensureVmDirs, getHostSpecs, recommendVmResources, loadVmConfig, saveVmConfig } = require('./vmConfig');
const { verifyIsoArtifact, REQUIRED_TT_OS_BUILD_VERSION } = require('./osProvisioner');

// Real Windows 11 clean install uses ~12-20 GB; 100 MB is completely insufficient.
const MIN_WIN11_INSTALLED_BYTES = 6 * 1024 * 1024 * 1024;
const BOOT_STABILITY_MS = 15000;


/**
 * Strictly separates QEMU process liveness, QMP status, VNC display connection,
 * and actual Windows guest OS readiness (only confirmed by Guest Agent).
 */
function classifyGuestBootState({ qemuAlive = false, qmpStatus = 'unknown', vncConnected = false, guestAgentReady = false, osInstalled = false } = {}) {
  let guestOsState = 'unknown';
  let verificationLevel = 'unverified';

  if (guestAgentReady) {
    guestOsState = 'windows-ready';
    verificationLevel = 'guest-agent';
  } else if (qemuAlive && qmpStatus === 'running' && vncConnected) {
    guestOsState = osInstalled ? 'awaiting-guest-agent' : 'awaiting-setup';
    verificationLevel = 'disk-boot-qmp-vnc';
  } else if (qemuAlive) {
    guestOsState = 'booting-hypervisor';
    verificationLevel = 'qemu-only';
  }

  return {
    qemuAlive: Boolean(qemuAlive),
    qmpStatus: String(qmpStatus || 'unknown'),
    vncConnected: Boolean(vncConnected),
    guestAgentReady: Boolean(guestAgentReady),
    guestOsState,
    verificationLevel
  };
}

function formatQemuSpawnError(err, qemuBin, bundle = null) {
  const code = err && err.code ? String(err.code) : '';
  if (code === 'ENOENT') {
    return `QEMU 실행 파일 경로를 찾을 수 없습니다: ${qemuBin || '(알 수 없음)'}`;
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return `QEMU 실행 권한이 없거나 보안 프로그램(백신/Defender)에 의해 차단되었습니다: ${qemuBin}`;
  }
  if (bundle && !bundle.ok && bundle.missing?.length) {
    return `QEMU 필수 구성 요소가 누락되었습니다: ${bundle.missing.join(', ')}`;
  }
  return `QEMU 실행 오류 (${code || 'unknown'}): ${err?.message || err}`;
}

function formatQemuExitError(code, signal, bundle = null) {
  const num = typeof code === 'number' ? code >>> 0 : null;
  if (num === 0xC0000135) {
    const missing = bundle?.missing?.length ? ` (감지된 누락: ${bundle.missing.join(', ')})` : '';
    return `QEMU 필수 DLL을 찾지 못해 종료되었습니다 (0xC0000135 STATUS_DLL_NOT_FOUND)${missing}.`;
  }
  if (num === 0xC000007B) {
    return 'QEMU DLL 아키텍처 불일치(32/64비트)로 종료되었습니다 (0xC000007B STATUS_INVALID_IMAGE_FORMAT).';
  }
  if (num === 0xC0000142) {
    return 'QEMU DLL 초기화 실패로 종료되었습니다 (0xC0000142).';
  }
  if (num === 0xC0000022) {
    return 'QEMU 파일 접근 권한 거부로 종료되었습니다 (0xC0000022 ACCESS_DENIED).';
  }
  return `가상 머신이 비정상 종료되었습니다 (코드: ${code ?? signal}). 로그를 확인하세요.`;
}

const LOW_DISK_WARN_GB = 10;
const LOW_DISK_CRIT_GB = 4;

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30000, ...opts }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stdout, stderr }));
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function findBinary(candidates) {
  for (const c of candidates) {
    if (!c) continue;
    try {
      if (path.isAbsolute(c)) {
        if (fs.existsSync(c)) return c;
      } else {
        return c;
      }
    } catch {}
  }
  return '';
}

function verifyQemuBundle(qemuDir) {
  if (!qemuDir || !fs.existsSync(qemuDir)) {
    return { ok: false, dir: qemuDir || '', missing: ['qemu directory'], dllCount: 0, hasShareDir: false };
  }
  const winExe = process.platform === 'win32';
  const reqFiles = winExe ? ['qemu-system-x86_64.exe', 'qemu-img.exe'] : ['qemu-system-x86_64', 'qemu-img'];
  const missing = [];
  for (const rf of reqFiles) {
    if (!fs.existsSync(path.join(qemuDir, rf))) missing.push(rf);
  }
  let dllCount = 0;
  let hasShareDir = false;
  try {
    const entries = fs.readdirSync(qemuDir, { withFileTypes: true });
    dllCount = entries.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.dll')).length;
    hasShareDir = entries.some(e => e.isDirectory() && e.name.toLowerCase() === 'share');
    if (winExe && dllCount === 0) missing.push('QEMU runtime DLLs (*.dll)');
    if (winExe && !hasShareDir) missing.push('share/ firmware & keymap data directory');
  } catch (err) {
    missing.push(`directory read error: ${err.message}`);
  }
  return { ok: missing.length === 0, dir: qemuDir, missing, dllCount, hasShareDir };
}

function candidateQemuPaths() {
  const winExe = process.platform === 'win32' ? 'qemu-system-x86_64.exe' : 'qemu-system-x86_64';
  const resQemu = process.resourcesPath ? path.join(process.resourcesPath, 'qemu', winExe) : '';
  const devQemu = path.join(__dirname, '..', 'resources', 'qemu', winExe);
  const localApp = process.env.LOCALAPPDATA || '';
  const prog = process.env.PROGRAMFILES || 'C:\\Program Files';
  const prog86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  // Always prioritize T-T's own bundled resources/qemu directory first.
  return [
    resQemu,
    devQemu,
    process.platform === 'win32' ? path.join(prog, 'qemu', winExe) : '',
    process.platform === 'win32' ? path.join(prog86, 'qemu', winExe) : '',
    process.platform === 'win32' && localApp ? path.join(localApp, 'Programs', 'qemu', winExe) : '',
    process.platform !== 'win32' ? '/usr/bin/qemu-system-x86_64' : ''
  ].filter(Boolean);
}

function candidateQemuImgPaths(qemuBin = '') {
  const imgExe = process.platform === 'win32' ? 'qemu-img.exe' : 'qemu-img';
  const resImg = process.resourcesPath ? path.join(process.resourcesPath, 'qemu', imgExe) : '';
  const devImg = path.join(__dirname, '..', 'resources', 'qemu', imgExe);
  const fromQemu = qemuBin && path.isAbsolute(qemuBin) ? path.join(path.dirname(qemuBin), imgExe) : '';
  const prog = process.env.PROGRAMFILES || 'C:\\Program Files';
  const prog86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  return [
    resImg,
    devImg,
    fromQemu,
    process.platform === 'win32' ? path.join(prog, 'qemu', imgExe) : '',
    process.platform === 'win32' ? path.join(prog86, 'qemu', imgExe) : '',
    process.platform !== 'win32' ? '/usr/bin/qemu-img' : ''
  ].filter(Boolean);
}

/**
 * Pure function that builds safe, isolated QEMU CLI args.
 * - Persistent QCOW2 disk (NEVER uses -snapshot!)
 * - Strict host isolation (NO shared folder or clipboard unless explicitly approved)
 * - NAT networking controlled independently
 * - WHPX with automatic TCG fallback
 * - QMP bound strictly to 127.0.0.1 for graceful ACPI shutdown
 */
function buildQemuArgs(config, { accelAvailable = 'tcg', isoPath = '' } = {}) {
  const useAccel = config.accel === 'auto'
    ? (accelAvailable === 'whpx' ? 'whpx' : 'tcg')
    : (config.accel === 'whpx' && accelAvailable === 'whpx' ? 'whpx' : 'tcg');

  const activeIso = isoPath === '' ? '' : (isoPath || config.isoPath);
  const args = [
    '-name', 'T-T OS',
    '-machine', 'q35',
    '-m', String(config.memoryMb),
    '-smp', String(config.cpuCores),
    '-rtc', 'base=localtime,clock=host',
    '-boot', activeIso ? 'order=cd' : 'order=c'
  ];

  if (useAccel === 'whpx') {
    args.push('-accel', 'whpx,kernel-irqchip=off');
  } else {
    args.push('-accel', 'tcg,thread=multi');
  }

  // Persistent QCOW2 virtual disk (NO -snapshot auto-reset!)
  const iface = config.diskInterface === 'ide' ? 'ide' : 'virtio';
  args.push('-drive', `file=${config.diskPath},format=qcow2,if=${iface},cache=writeback,discard=unmap`);

  // Attach Windows ISO ONLY while OS is not yet installed
  if (activeIso) {
    args.push('-cdrom', activeIso);
  }

  // Network isolation: NAT user networking when enabled, completely offline (-nic none) otherwise
  if (config.networkEnabled) {
    args.push('-netdev', 'user,id=net0', '-device', 'virtio-net-pci,netdev=net0');
  } else {
    args.push('-nic', 'none');
  }

  // Graphics & input: embedded localhost VNC (renders inside T-T window!) by default
  const vgaType = ['virtio', 'std', 'qxl'].includes(config.vga) ? config.vga : 'virtio';
  if (vgaType === 'virtio') {
    // QEMU's virtio-vga defaults to 1280x800. Declare the intended desktop
    // geometry explicitly so the live T-T session does not boot as a tiny panel.
    args.push('-device', 'virtio-vga,xres=1920,yres=1080');
  } else {
    args.push('-vga', vgaType);
  }
  args.push('-usb', '-device', 'usb-tablet');
  if (config.displayMode !== 'external') {
    const vncDisplay = Math.max(0, (Number(config.vncPort) || 5901) - 5900);
    args.push('-display', 'none', '-vnc', `127.0.0.1:${vncDisplay}`);
  }

  // Localhost-only QMP control socket for graceful ACPI shutdown & status checks
  args.push('-qmp', `tcp:127.0.0.1:${config.qmpPort},server=on,wait=off`);

  // Host clipboard / shared folder remain DISABLED by default unless explicitly approved
  if (config.clipboardSharing) {
    args.push('-device', 'virtio-serial-pci', '-chardev', 'qemu-vdagent,id=vdagent,name=vdagent,clipboard=on', '-device', 'virtserialport,chardev=vdagent,name=com.redhat.spice.0');
  }

  if (config.sharedFolderEnabled && config.sharedFolderPath) {
    // Only mounted when user explicitly opts in and picks a folder
    args.push('-drive', `file=fat:ro:${config.sharedFolderPath},format=raw,if=ide`);
  }

  return { args, effectiveAccel: useAccel };
}

function sendQmpCommand(port, command, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let buf = '';
    let greeted = false;
    let capsSent = false;
    let done = false;

    const finish = (err, data) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve(data);
    };

    const timer = setTimeout(() => finish(new Error('QMP 응답 시간 초과')), timeoutMs);

    socket.on('error', err => finish(err));
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.QMP && !greeted) {
            greeted = true;
            socket.write(JSON.stringify({ execute: 'qmp_capabilities' }) + '\n');
          } else if (greeted && !capsSent && msg.return !== undefined) {
            capsSent = true;
            socket.write(JSON.stringify({ execute: command }) + '\n');
          } else if (capsSent && (msg.return !== undefined || msg.error)) {
            if (msg.error) return finish(new Error(msg.error.desc || 'QMP 오류'));
            return finish(null, msg.return);
          }
        } catch {}
      }
    });
  });
}

function parseSnapshotListOutput(stdout) {
  const rows = [];
  const lines = String(stdout || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Snapshot list') || trimmed.startsWith('ID') || trimmed.startsWith('---')) continue;
    // Example: "1         clean-install  2.1 GiB  2027-01-01 03:00:00  00:00:00.000"
    const m = trimmed.match(/^(\d+)\s+(\S+)\s+([\d.]+\s*[KMGTP]?i?B)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/);
    if (m) {
      rows.push({ id: m[1], tag: m[2], vmSize: m[3], date: m[4] });
    }
  }
  return rows;
}


function waitForVncPort(port, timeoutMs = 12000) {
  const start = Date.now();
  return new Promise(resolve => {
    const tryOnce = () => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      let finished = false;
      const done = (ok) => {
        if (finished) return;
        finished = true;
        try { sock.destroy(); } catch {}
        if (ok) return resolve(true);
        if (Date.now() - start >= timeoutMs) return resolve(false);
        setTimeout(tryOnce, 350);
      };
      sock.setTimeout(600);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
    };
    tryOnce();
  });
}

class VmManager {
  constructor(ttRootDir, onStatus = null, opts = {}) {
    this.ttRootDir = ttRootDir;
    this.legacyAppDataRoot = opts.legacyAppDataRoot || '';
    this.dirs = ensureVmDirs(ttRootDir);
    this.onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    this.onIsoProgress = typeof opts.onIsoProgress === 'function' ? opts.onIsoProgress : () => {};
    this.ttIsoPath = path.join(this.ttRootDir, 'os', 'iso', 'T-T-OS-x64.iso');
    this.ttIsoShaPath = `${this.ttIsoPath}.sha256`;
    this.legacyTtIsoPath = path.join(this.ttRootDir, 'vm', 'iso', 'T-T-OS-x64.iso');
    this.legacyTtIsoShaPath = `${this.legacyTtIsoPath}.sha256`;
    this.proc = null;
    this.state = 'stopped'; // stopped | starting | running | stopping | error
    this.lastError = '';
    this.bootProgress = 0;
    this.effectiveAccel = '';
    this.startedAt = null;
    this.displayState = 'idle'; // idle | connecting | connected | disconnected
    this.displayError = '';
    this.qmpStatus = 'unknown';
    this.guestAgentReady = false;
    this.verificationLevel = 'unverified';
    this.forceStopped = false;
  }

  async checkDiskHealth() {
    const cfg = this.getConfig();
    if (!fs.existsSync(cfg.diskPath)) {
      return {
        ok: false, exists: false, bootable: false, corrupted: false,
        format: '', sizeBytes: 0, actualGb: 0, minInstalledGb: 6,
        installState: cfg.installState || 'none',
        error: '영구 가상 디스크(QCOW2)가 없습니다.'
      };
    }
    const sizeBytes = fs.statSync(cfg.diskPath).size;
    const actualGb = +(sizeBytes / (1024 ** 3)).toFixed(2);
    let format = '';
    const { qemuImgBin } = await this.resolveBinaries(cfg);
    if (qemuImgBin) {
      try {
        const infoRes = await execFileAsync(qemuImgBin, ['info', '--output=json', cfg.diskPath], { timeout: 10000 });
        const info = JSON.parse(infoRes.stdout || '{}');
        format = String(info.format || '');
        if (format && format !== 'qcow2') {
          return {
            ok: false, exists: true, corrupted: true, bootable: false,
            format, sizeBytes, actualGb, minInstalledGb: 6,
            installState: cfg.installState || 'none',
            error: `가상 디스크 포맷이 qcow2가 아닙니다 (감지된 포맷: ${format}).`
          };
        }
      } catch (err) {
        this.log('WARN', `qemu-img info warning: ${err.message}`);
      }
      try {
        await execFileAsync(qemuImgBin, ['check', cfg.diskPath], { timeout: 20000 });
      } catch (err) {
        const msg = String(err.stderr || err.stdout || err.message || '');
        if (/corrupt|error|leaks/i.test(msg)) {
          this.log('ERROR', `QCOW2 integrity check failed: ${msg}`);
          return {
            ok: false, exists: true, corrupted: true, bootable: false,
            format, sizeBytes, actualGb, minInstalledGb: 6,
            installState: cfg.installState || 'none',
            error: '가상 디스크(QCOW2) 손상이 감지되었습니다. 백업 복구를 권장합니다.'
          };
        }
      }
    }
    // Realistic threshold: an actual Windows installation is at least 6 GB on QCOW2.
    // Size alone NEVER auto-sets osInstalled=true; user confirmation after Setup reboot is also required.
    const meetsMinSize = sizeBytes >= MIN_WIN11_INSTALLED_BYTES;
    return {
      ok: true,
      exists: true,
      corrupted: false,
      format: format || 'qcow2',
      sizeBytes,
      actualGb,
      minInstalledGb: 6,
      meetsMinSize,
      diskBootVerified: Boolean(cfg.diskBootVerified),
      bootable: Boolean(cfg.diskBootVerified && meetsMinSize),
      installState: cfg.installState || 'none'
    };
  }

  isRunning() {
    return Boolean(this.proc && (this.state === 'starting' || this.state === 'running'));
  }

  log(level, msg) {
    try {
      const line = `[${new Date().toISOString()}] [${level}] ${msg}\n`;
      fs.appendFileSync(this.dirs.logFile, line, 'utf8');
    } catch {}
  }

  emitStatus(extra = {}) {
    const payload = {
      state: this.state,
      bootProgress: this.bootProgress,
      lastError: this.lastError,
      effectiveAccel: this.effectiveAccel,
      startedAt: this.startedAt,
      displayState: this.displayState,
      displayError: this.displayError,
      qmpStatus: this.qmpStatus,
      guestAgentReady: this.guestAgentReady,
      verificationLevel: this.verificationLevel,
      bootStates: classifyGuestBootState({
        qemuAlive: this.isRunning(),
        qmpStatus: this.qmpStatus,
        vncConnected: this.displayState === 'connected',
        guestAgentReady: this.guestAgentReady,
        osInstalled: Boolean(this.getConfig().osInstalled)
      }),
      forceStopped: this.forceStopped,
      pid: this.proc ? this.proc.pid : null,
      ...extra
    };
    try { this.onStatus(payload); } catch {}
    return payload;
  }

  getConfig() {
    return loadVmConfig(this.ttRootDir, { legacyAppDataRoot: this.legacyAppDataRoot });
  }

  updateConfig(partial) {
    return saveVmConfig(this.ttRootDir, partial, { legacyAppDataRoot: this.legacyAppDataRoot });
  }

  getRecommendation() {
    const host = getHostSpecs();
    return { host, recommended: recommendVmResources(host) };
  }

  async resolveBinaries(_cfg = this.getConfig()) {
    let qemuBin = findBinary(candidateQemuPaths());
    let qemuImgBin = findBinary(candidateQemuImgPaths(qemuBin));

    // Only check PATH as a final fallback in development environments
    if (!qemuBin) {
      const cmd = process.platform === 'win32' ? 'qemu-system-x86_64.exe' : 'qemu-system-x86_64';
      try {
        await execFileAsync(cmd, ['--version'], { timeout: 5000 });
        qemuBin = cmd;
      } catch {}
    }
    if (!qemuImgBin) {
      const cmd = process.platform === 'win32' ? 'qemu-img.exe' : 'qemu-img';
      try {
        await execFileAsync(cmd, ['--version'], { timeout: 5000 });
        qemuImgBin = cmd;
      } catch {}
    }
    const bundle = qemuBin && path.isAbsolute(qemuBin)
      ? verifyQemuBundle(path.dirname(qemuBin))
      : { ok: Boolean(qemuBin), dir: '', missing: qemuBin ? [] : ['qemu-system-x86_64.exe'], dllCount: 0, hasShareDir: false };
    const isBundled = Boolean(
      qemuBin && path.isAbsolute(qemuBin) && (
        (process.resourcesPath && qemuBin.startsWith(path.join(process.resourcesPath, 'qemu'))) ||
        qemuBin.startsWith(path.join(__dirname, '..', 'resources', 'qemu'))
      )
    );
    return { qemuBin, qemuImgBin, bundle, isBundled };
  }

  async checkWhpxSupport(qemuBin) {
    if (process.platform !== 'win32') return { supported: false, reason: 'WHPX는 Windows 호스트에서만 지원됩니다.' };
    if (!qemuBin) return { supported: false, reason: 'QEMU 실행 파일이 설치되어 있지 않습니다.' };
    try {
      const { stdout } = await execFileAsync(qemuBin, ['-accel', 'help'], { timeout: 5000 });
      if (/\bwhpx\b/i.test(stdout)) {
        return { supported: true, reason: 'WHPX 가속 지원됨' };
      }
      return { supported: false, reason: '이 QEMU 빌드에 WHPX 지원이 없습니다 (TCG 소프트웨어 에뮬레이션 사용).' };
    } catch (err) {
      return { supported: false, reason: `WHPX 확인 실패: ${err.message}` };
    }
  }

  getDiskUsage(cfg = this.getConfig()) {
    const diskExists = Boolean(cfg.diskPath && fs.existsSync(cfg.diskPath));
    let actualBytes = 0;
    if (diskExists) {
      try { actualBytes = fs.statSync(cfg.diskPath).size; } catch {}
    }
    let hostFreeBytes = 0;
    let hostTotalBytes = 0;
    try {
      const targetDir = diskExists ? path.dirname(cfg.diskPath) : this.dirs.disks;
      if (typeof fs.statfsSync === 'function') {
        const st = fs.statfsSync(targetDir);
        hostFreeBytes = st.bavail * st.bsize;
        hostTotalBytes = st.blocks * st.bsize;
      }
    } catch {}
    const hostFreeGb = hostFreeBytes ? +(hostFreeBytes / (1024 ** 3)).toFixed(2) : null;
    let warningLevel = 'ok';
    let warningMessage = '';
    if (hostFreeGb !== null) {
      if (hostFreeGb < LOW_DISK_CRIT_GB) {
        warningLevel = 'critical';
        warningMessage = `디스크 공간 매우 부족 (${hostFreeGb} GB 남음). 백업/불필요한 파일 정리가 필요합니다.`;
      } else if (hostFreeGb < LOW_DISK_WARN_GB) {
        warningLevel = 'warn';
        warningMessage = `디스크 공간 부족 주의 (${hostFreeGb} GB 남음).`;
      }
    }
    return {
      diskPath: cfg.diskPath,
      diskExists,
      actualBytes,
      actualGb: +(actualBytes / (1024 ** 3)).toFixed(2),
      virtualGb: cfg.diskSizeGb,
      hostFreeBytes,
      hostFreeGb,
      hostTotalBytes,
      warningLevel,
      warningMessage
    };
  }

  verifyManagedTtIso(isoPath, shaPath = '') {
    const check = verifyIsoArtifact(isoPath, shaPath, { checkHash: false });
    if (!check.valid) return check;
    const managedPaths = [this.ttIsoPath, this.legacyTtIsoPath].filter(Boolean).map(p => path.resolve(p));
    if (!managedPaths.includes(path.resolve(isoPath))) return check;
    let buildVersion = '';
    try { buildVersion = fs.readFileSync(`${isoPath}.build-version`, 'utf8').trim(); } catch {}
    if (buildVersion !== REQUIRED_TT_OS_BUILD_VERSION) {
      return { ...check, valid: false, status: 'outdated', reason: 'T-T OS 이미지가 구버전입니다. Setup에서 새 T-T GUI 이미지를 준비해 주세요.' };
    }
    return check;
  }

  async probeEnvironment() {
    const cfg = this.getConfig();
    const host = getHostSpecs();
    const { qemuBin, qemuImgBin, bundle, isBundled } = await this.resolveBinaries(cfg);
    const whpx = await this.checkWhpxSupport(qemuBin);
    const disk = this.getDiskUsage(cfg);
    const isoCheck = this.verifyManagedTtIso(this.ttIsoPath, this.ttIsoShaPath);
    const legacyTtIsoCheck = this.verifyManagedTtIso(this.legacyTtIsoPath, this.legacyTtIsoShaPath);
    const legacyWindowsIso = cfg.isoPath && path.resolve(cfg.isoPath) === path.resolve(path.join(this.dirs.iso, 'Windows11.iso'));
    const configuredCheck = cfg.isoPath && !legacyWindowsIso && fs.existsSync(cfg.isoPath)
      ? this.verifyManagedTtIso(cfg.isoPath, '')
      : { valid: false };
    const defaultPath = isoCheck.valid ? this.ttIsoPath : (legacyTtIsoCheck.valid ? this.legacyTtIsoPath : this.ttIsoPath);
    const defaultCheck = isoCheck.valid ? isoCheck : legacyTtIsoCheck;
    const selectedPath = configuredCheck.valid ? cfg.isoPath : defaultPath;
    const selectedCheck = configuredCheck.valid ? configuredCheck : defaultCheck;
    const iso = {
      isoDir: path.dirname(defaultPath), targetPath: defaultPath,
      exists: Boolean(selectedCheck.valid), valid: Boolean(selectedCheck.valid),
      activePath: selectedCheck.valid ? selectedPath : '',
      status: selectedCheck.valid ? 'ready' : 'missing',
      reason: selectedCheck.reason || '', sizeBytes: selectedCheck.sizeBytes || 0
    };
    if (defaultCheck.valid && (!configuredCheck.valid || legacyWindowsIso)) {
      this.updateConfig({ isoPath: defaultPath, osInstalled: false, installState: 'none' });
    } else if (legacyWindowsIso) {
      this.updateConfig({ isoPath: '', osInstalled: false, installState: 'none' });
    }
    return {
      host,
      recommended: recommendVmResources(host),
      config: this.getConfig(),
      qemuInstalled: Boolean(qemuBin),
      qemuBin,
      qemuImgInstalled: Boolean(qemuImgBin),
      qemuImgBin,
      qemuBundled: isBundled,
      qemuBundle: bundle,
      whpx,
      disk,
      iso,
      status: this.emitStatus(),
      isolated: {
        sharedFolderDisabledByDefault: !cfg.sharedFolderEnabled,
        clipboardDisabledByDefault: !cfg.clipboardSharing,
        persistentDiskMode: true
      }
    };
  }

  async createDisk({ sizeGb } = {}) {
    if (this.proc) throw new Error('가상 머신이 실행 중일 때는 디스크를 새로 만들 수 없습니다.');
    const cfg = this.updateConfig(sizeGb ? { diskSizeGb: sizeGb } : {});
    const { qemuImgBin } = await this.resolveBinaries(cfg);
    if (!qemuImgBin) {
      throw new Error('qemu-img를 찾을 수 없습니다. QEMU를 먼저 설치하고 경로를 확인해 주세요.');
    }
    fs.mkdirSync(path.dirname(cfg.diskPath), { recursive: true });
    if (fs.existsSync(cfg.diskPath)) {
      return { ok: true, alreadyExists: true, diskPath: cfg.diskPath, usage: this.getDiskUsage(cfg) };
    }
    await execFileAsync(qemuImgBin, ['create', '-f', 'qcow2', cfg.diskPath, `${cfg.diskSizeGb}G`], { timeout: 30000 });
    this.log('INFO', `Created persistent QCOW2 disk: ${cfg.diskPath} (${cfg.diskSizeGb}G)`);
    return { ok: true, created: true, diskPath: cfg.diskPath, usage: this.getDiskUsage(cfg) };
  }

  async start({ isoPath, diskOnly = false } = {}) {
    // Single-instance guard: NEVER spawn duplicate VM processes
    if (this.proc && (this.state === 'starting' || this.state === 'running')) {
      return { ok: true, alreadyRunning: true, message: '가상 머신이 이미 실행 중입니다.' };
    }
    const cfg = isoPath !== undefined ? this.updateConfig({ isoPath }) : this.getConfig();
    const { qemuBin, bundle } = await this.resolveBinaries(cfg);
    if (!qemuBin) {
      const missingText = bundle?.missing?.length ? ` (누락: ${bundle.missing.join(', ')})` : '';
      this.state = 'error';
      this.lastError = `T-T 내부 QEMU 실행 엔진을 찾을 수 없습니다${missingText}. 설치 프로그램을 다시 실행해 복구해 주세요.`;
      this.emitStatus();
      return { ok: false, error: this.lastError };
    }
    if (bundle && !bundle.ok && process.platform === 'win32') {
      this.state = 'error';
      this.lastError = `T-T 내부 QEMU 필수 파일이 누락되었습니다: ${bundle.missing.join(', ')}.`;
      this.emitStatus();
      return { ok: false, error: this.lastError };
    }
    // T-T boots from its verified Linux live ISO, never a Windows installer.
    if (!diskOnly) {
      const legacyWindowsIso = cfg.isoPath && path.resolve(cfg.isoPath) === path.resolve(path.join(this.dirs.iso, 'Windows11.iso'));
      const defaultTtIso = fs.existsSync(this.ttIsoPath) ? this.ttIsoPath : this.legacyTtIsoPath;
      const chosenIso = cfg.isoPath && !legacyWindowsIso && fs.existsSync(cfg.isoPath) ? cfg.isoPath : defaultTtIso;
      const chosenSha = chosenIso === this.ttIsoPath ? this.ttIsoShaPath : (chosenIso === this.legacyTtIsoPath ? this.legacyTtIsoShaPath : '');
      const check = this.verifyManagedTtIso(chosenIso, chosenSha);
      if (!check.valid) {
        this.state = 'error';
        this.lastError = `T-T OS ISO를 찾을 수 없거나 검증에 실패했습니다: ${check.reason || 'ISO 파일을 선택해 주세요.'}`;
        this.emitStatus();
        return { ok: false, needsIso: true, error: this.lastError };
      }
      this.updateConfig({ isoPath: chosenIso, osInstalled: false, installState: 'none' });
    }
    if (!fs.existsSync(cfg.diskPath)) {
      this.state = 'error';
      this.lastError = '영구 가상 디스크(QCOW2)가 없습니다. [디스크 / 백업] 탭에서 먼저 생성해 주세요.';
      this.emitStatus();
      return { ok: false, error: this.lastError };
    }

    const activeCfg = this.getConfig();
    const whpx = await this.checkWhpxSupport(qemuBin);
    const { args, effectiveAccel } = buildQemuArgs(activeCfg, {
      accelAvailable: whpx.supported ? 'whpx' : 'tcg',
      isoPath: diskOnly ? '' : activeCfg.isoPath
    });

    this.state = 'starting';
    this.bootProgress = 15;
    this.lastError = '';
    this.forceStopped = false;
    this.effectiveAccel = effectiveAccel;
    this.startedAt = new Date().toISOString();
    this.log('INFO', `Launching QEMU (${effectiveAccel}): ${qemuBin} ${args.join(' ')}`);
    this.emitStatus();

    try {
      const child = spawn(qemuBin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = child;
      child.stdout?.on('data', d => this.log('STDOUT', String(d).trim()));
      child.stderr?.on('data', d => this.log('STDERR', String(d).trim()));

      // Verify guest display (VNC localhost port) separately from QEMU process liveness!
      this.displayState = cfg.displayMode === 'external' ? 'connected' : 'connecting';
      this.displayError = '';
      this.emitStatus();

      if (cfg.displayMode !== 'external') {
        waitForVncPort(cfg.vncPort || 5901, 15000).then(ready => {
          if (this.proc !== child) return;
          if (ready) {
            this.state = 'running';
            this.displayState = 'connected';
            this.displayError = '';
            this.bootProgress = 100;
            this.emitStatus();
            // Record real disk-only boot verification only after QEMU stays running via QMP + VNC
            if (diskOnly || activeCfg.osInstalled) {
              setTimeout(async () => {
                if (this.proc !== child || this.state !== 'running') return;
                try {
                  const st = await sendQmpCommand(activeCfg.qmpPort, 'query-status', 4000);
                  if (st && st.status) {
                    this.qmpStatus = String(st.status);
                  }
                  if (st && st.status === 'running') {
                    // Distinguishes QMP+VNC disk boot from true Guest Agent OS readiness
                    this.verificationLevel = this.guestAgentReady ? 'guest-agent' : 'disk-boot-qmp-vnc';
                    this.updateConfig({
                      diskBootVerified: true,
                      lastDiskBootVerifiedAt: new Date().toISOString()
                    });
                    this.emitStatus();
                    this.log('INFO', 'Disk-only boot verified (level=disk-boot-qmp-vnc; guest-agent not installed, Windows login screen still requires confirmation)');
                  }
                } catch (qErr) {
                  this.log('WARN', `Boot verification QMP check skipped: ${qErr.message}`);
                }
              }, BOOT_STABILITY_MS);
            }
          } else {
            // QEMU process IS alive, but guest display failed to connect!
            this.state = 'running';
            this.displayState = 'disconnected';
            this.displayError = 'QEMU 프로세스는 실행 중이지만 게스트 화면(VNC) 연결에 실패했습니다.';
            this.bootProgress = 85;
            this.log('ERROR', this.displayError);
            this.emitStatus();
          }
        });
      } else {
        setTimeout(() => {
          if (this.proc === child && this.state === 'starting') {
            this.state = 'running';
            this.bootProgress = 100;
            this.emitStatus();
          }
        }, 2000);
      }

      child.once('error', err => {
        const diag = formatQemuSpawnError(err, qemuBin, bundle);
        this.log('ERROR', `QEMU spawn error: ${diag}`);
        this.proc = null;
        this.state = 'error';
        this.bootProgress = 0;
        this.lastError = diag;
        this.emitStatus();
      });

      child.once('exit', (code, signal) => {
        this.log('INFO', `QEMU exited (code=${code}, signal=${signal})`);
        this.proc = null;
        this.bootProgress = 0;
        this.startedAt = null;
        this.qmpStatus = 'stopped';
        this.guestAgentReady = false;
        this.verificationLevel = 'unverified';
        if (this.forceStopped) {
          this.state = 'error';
          this.lastError = '가상 머신이 강제 종료되었습니다. 다음 부팅 시 디스크 검사(chkdsk) 및 백업 확인을 권장합니다.';
          this.log('WARN', this.lastError);
        } else if (this.state === 'stopping' || code === 0) {
          this.state = 'stopped';
        } else {
          this.state = 'error';
          this.lastError = formatQemuExitError(code, signal, bundle);
        }
        this.emitStatus();
      });

      return { ok: true, pid: child.pid, effectiveAccel, args };
    } catch (err) {
      this.proc = null;
      this.state = 'error';
      this.lastError = err.message;
      this.emitStatus();
      return { ok: false, error: err.message };
    }
  }

  async stopGraceful(timeoutMs = 20000) {
    if (!this.proc) {
      this.state = 'stopped';
      this.emitStatus();
      return { ok: true, alreadyStopped: true };
    }
    const cfg = this.getConfig();
    this.state = 'stopping';
    this.emitStatus();
    this.log('INFO', 'Sending ACPI graceful shutdown via QMP (system_powerdown)');
    try {
      await sendQmpCommand(cfg.qmpPort, 'system_powerdown', 4000);
    } catch (err) {
      this.log('WARN', `QMP graceful shutdown failed: ${err.message}`);
      return { ok: false, error: `정상 종료 신호 전송 실패: ${err.message}` };
    }

    const stopped = await new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      const check = setInterval(() => {
        if (!this.proc) {
          clearInterval(check);
          clearTimeout(timer);
          resolve(true);
        }
      }, 300);
    });
    return stopped
      ? { ok: true, graceful: true }
      : { ok: false, timeout: true, error: '가상 Windows가 아직 종료 중입니다. 잠시 기다려 주세요 (강제 종료 시 디스크 손상 위험).' };
  }

  forceStop() {
    if (!this.proc) return { ok: true, alreadyStopped: true };
    this.log('WARN', 'Force-stopping QEMU process by user request');
    this.forceStopped = true;
    this.state = 'stopping';
    try { this.proc.kill('SIGKILL'); } catch {
      try { this.proc.kill(); } catch {}
    }
    return { ok: true, forced: true };
  }

  async listSnapshots() {
    const cfg = this.getConfig();
    const { qemuImgBin } = await this.resolveBinaries(cfg);
    if (!qemuImgBin || !fs.existsSync(cfg.diskPath)) return [];
    try {
      const { stdout } = await execFileAsync(qemuImgBin, ['snapshot', '-l', cfg.diskPath]);
      return parseSnapshotListOutput(stdout);
    } catch {
      return [];
    }
  }

  async createSnapshot(name) {
    if (this.proc) throw new Error('안전한 스냅샷 생성을 위해 가상 머신을 먼저 정상 종료해 주세요.');
    const safeTag = String(name || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!safeTag) throw new Error('스냅샷 이름을 입력해 주세요 (영문/숫자/._-).');
    const cfg = this.getConfig();
    const { qemuImgBin } = await this.resolveBinaries(cfg);
    if (!qemuImgBin) throw new Error('qemu-img를 찾을 수 없습니다.');
    await execFileAsync(qemuImgBin, ['snapshot', '-c', safeTag, cfg.diskPath], { timeout: 60000 });
    this.log('INFO', `Created snapshot: ${safeTag}`);
    return { ok: true, tag: safeTag };
  }

  async restoreSnapshot(tag) {
    if (this.proc) throw new Error('스냅샷 복원 전에 가상 머신을 먼저 정상 종료해 주세요.');
    const cfg = this.getConfig();
    const { qemuImgBin } = await this.resolveBinaries(cfg);
    if (!qemuImgBin) throw new Error('qemu-img를 찾을 수 없습니다.');
    await execFileAsync(qemuImgBin, ['snapshot', '-a', String(tag), cfg.diskPath], { timeout: 60000 });
    this.log('INFO', `Restored snapshot: ${tag}`);
    return { ok: true, tag };
  }

  async deleteSnapshot(tag) {
    if (this.proc) throw new Error('스냅샷 삭제 전에 가상 머신을 먼저 정상 종료해 주세요.');
    const cfg = this.getConfig();
    const { qemuImgBin } = await this.resolveBinaries(cfg);
    if (!qemuImgBin) throw new Error('qemu-img를 찾을 수 없습니다.');
    await execFileAsync(qemuImgBin, ['snapshot', '-d', String(tag), cfg.diskPath], { timeout: 60000 });
    this.log('INFO', `Deleted snapshot: ${tag}`);
    return { ok: true, tag };
  }

  backupDisk(label = '') {
    if (this.proc) throw new Error('디스크 손상을 방지하려면 가상 머신을 먼저 정상 종료한 뒤 백업해 주세요.');
    const cfg = this.getConfig();
    if (!fs.existsSync(cfg.diskPath)) throw new Error('백업할 가상 디스크 파일이 없습니다.');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeLabel = String(label || 'backup').trim().replace(/[^a-zA-Z0-9가-힣._-]/g, '_');
    const fileName = `tt-vm-${safeLabel}-${stamp}.qcow2`;
    const dst = path.join(this.dirs.backups, fileName);
    const tmp = `${dst}.tmp`;
    fs.copyFileSync(cfg.diskPath, tmp);
    const sz = fs.statSync(tmp).size;
    if (sz <= 0) {
      try { fs.unlinkSync(tmp); } catch {}
      throw new Error('백업 파일이 비어 있습니다.');
    }
    fs.renameSync(tmp, dst);
    this.log('INFO', `Backed up QCOW2 disk atomically -> ${dst}`);
    return { ok: true, fileName, path: dst, sizeBytes: sz };
  }

  listBackups() {
    if (!fs.existsSync(this.dirs.backups)) return [];
    return fs.readdirSync(this.dirs.backups)
      .filter(f => f.toLowerCase().endsWith('.qcow2'))
      .map(f => {
        const full = path.join(this.dirs.backups, f);
        const st = fs.statSync(full);
        return { fileName: f, path: full, sizeBytes: st.size, createdAt: st.mtime.toISOString() };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  restoreBackup(fileName) {
    if (this.proc) throw new Error('백업 복구 전에 가상 머신을 먼저 정상 종료해 주세요.');
    const safe = path.basename(String(fileName || ''));
    const src = path.join(this.dirs.backups, safe);
    if (!fs.existsSync(src)) throw new Error('백업 파일을 찾을 수 없습니다.');
    const cfg = this.getConfig();
    let safetyBackup = '';
    if (fs.existsSync(cfg.diskPath)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      safetyBackup = path.join(this.dirs.backups, `tt-vm-pre-restore-${stamp}.qcow2`);
      const sTmp = `${safetyBackup}.tmp`;
      fs.copyFileSync(cfg.diskPath, sTmp);
      fs.renameSync(sTmp, safetyBackup);
    }
    const tmpDst = `${cfg.diskPath}.restore.tmp`;
    fs.copyFileSync(src, tmpDst);
    if (fs.statSync(tmpDst).size <= 0) {
      try { fs.unlinkSync(tmpDst); } catch {}
      throw new Error('복원할 백업 파일이 비어 있어 기존 디스크를 보호했습니다.');
    }
    fs.renameSync(tmpDst, cfg.diskPath);
    this.log('INFO', `Restored QCOW2 disk atomically from backup: ${src} (safety=${safetyBackup || 'none'})`);
    return { ok: true, fileName: safe, diskPath: cfg.diskPath, safetyBackup };
  }

  readRecentLogs(maxChars = 6000) {
    if (!fs.existsSync(this.dirs.logFile)) return '';
    try {
      const txt = fs.readFileSync(this.dirs.logFile, 'utf8');
      return txt.length > maxChars ? txt.slice(-maxChars) : txt;
    } catch {
      return '';
    }
  }
}

module.exports = {
  VmManager,
  buildQemuArgs,
  verifyQemuBundle,
  classifyGuestBootState,
  formatQemuSpawnError,
  formatQemuExitError,
  MIN_WIN11_INSTALLED_BYTES,
  parseSnapshotListOutput,
  sendQmpCommand
};
