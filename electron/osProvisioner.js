const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { WslSetup, DISTRO } = require('./wslSetup');

const PINNED_QEMU_VERSION = '11.2.0';
const PINNED_QEMU_INSTALLER = 'qemu-w64-setup-20261218.exe';
const PINNED_QEMU_URL = `https://qemu.weilnetz.de/w64/${PINNED_QEMU_INSTALLER}`;
const PINNED_QEMU_SHA512_URL = `${PINNED_QEMU_URL}.sha512`;
const PINNED_WSL_DISTRO = DISTRO;
const ISO_FILENAME = 'T-T-OS-x64.iso';
const ISO_SHA_FILENAME = `${ISO_FILENAME}.sha256`;
const MIN_TT_OS_ISO_BYTES = 200 * 1024 * 1024; // Real Ubuntu 24.04 + Electron ISO is >= 200MB
const REQUIRED_TT_OS_BUILD_VERSION = '2027.01.02-iso10';
const ISO_HEADER_OFFSETS = [0x8001, 0x8801, 0x9001];

const STEP_LABELS = {
  1: '빌드 도구 및 Node.js 22 준비',
  2: 'T-T 원본 파일 복사 (디자인·기능 보존)',
  3: 'Linux x64 Electron · better-sqlite3 설치 및 검증',
  4: 'Ubuntu 24.04 (noble) 루트 파일시스템 생성',
  5: '커널 · GUI · 한글 폰트 · 오디오 · 네트워크 설치',
  6: '자동 로그인 · 전체화면 실행기 설정',
  7: '부팅 가능 ISO 패키징 및 SHA256 생성'
};

function parseBuildProgress(line) {
  const m = String(line || '').match(/\[(\d+)\/(\d+)\]\s*(.+)/);
  if (!m) return null;
  const idx = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isFinite(idx) || !Number.isFinite(total) || total <= 0 || idx < 1 || idx > total) {
    return null;
  }
  const pct = Math.min(92, Math.max(5, Math.round(((idx - 1) / total) * 85) + 8));
  return {
    stepIndex: idx,
    stepTotal: total,
    currentStep: m[3].trim() || STEP_LABELS[idx] || `${idx}/${total} 단계 진행 중`,
    progressPercent: pct
  };
}

function classifyBuildError(rawLog, code) {
  const text = String(rawLog || '');
  if (/Could not resolve|Temporary failure resolving|Failed to fetch|Network is unreachable|Connection refused|ENOTFOUND|ETIMEDOUT|curl: \(6\)|curl: \(7\)|curl: \(28\)/i.test(text)) {
    return '인터넷 연결이 끊어졌거나 Ubuntu/Node.js 저장소에 접속할 수 없습니다. 네트워크 상태를 확인한 뒤 다시 시도해 주세요.';
  }
  if (/No space left on device|ENOSPC/i.test(text)) {
    return '디스크 공간이 부족해 ISO 빌드를 완료할 수 없습니다. 최소 10GB 이상의 여유 공간을 확보한 뒤 다시 시도해 주세요.';
  }
  if (/Ubuntu 24\.04에서 실행해 주세요/i.test(text)) {
    return `빌드 환경이 ${PINNED_WSL_DISTRO}가 아닙니다. 로그를 확인한 뒤 다시 시도해 주세요.`;
  }
  if (/마운트가 해제되지 않았습니다|마운트가 남아 있습니다/i.test(text)) {
    return '이전 빌드의 chroot 마운트가 남아 있습니다. PC 또는 WSL2를 재시작한 뒤 다시 시도해 주세요.';
  }
  if (/better-sqlite3/i.test(text) && /오류|Error|누락/i.test(text)) {
    return 'better-sqlite3 Linux x64 네이티브 모듈 검증에 실패했습니다. 로그를 확인하고 다시 시도해 주세요.';
  }
  if (/Linux ELF 형식이 아닙니다|Electron 실행 파일이 없습니다/i.test(text)) {
    return 'Linux x64 Electron 바이너리 준비에 실패했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.';
  }
  return `T-T OS ISO 자동 빌드가 실패했습니다 (종료 코드: ${code}). 오류 로그를 확인한 뒤 다시 시도해 주세요.`;
}

function getProvisionDirs(baseRootDir = '') {
  const root = baseRootDir || (
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'T-T')
      : path.join(os.homedir(), '.local', 'share', 'T-T')
  );
  const osRoot = path.join(root, 'os');
  const isoDir = path.join(osRoot, 'iso');
  const buildDir = path.join(osRoot, 'build');
  const qemuDir = path.join(root, 'qemu');
  const logsDir = path.join(root, 'logs');
  const configDir = path.join(root, 'config');
  return {
    root,
    osRoot,
    isoDir,
    isoPath: path.join(isoDir, ISO_FILENAME),
    isoPartPath: path.join(isoDir, `${ISO_FILENAME}.part`),
    isoShaPath: path.join(isoDir, ISO_SHA_FILENAME),
    buildDir,
    qemuDir,
    logsDir,
    logFile: path.join(logsDir, 'os-provision.log'),
    configDir,
    stateFile: path.join(configDir, 'os-provision-state.json')
  };
}

function ensureProvisionDirs(baseRootDir = '') {
  const d = getProvisionDirs(baseRootDir);
  [d.root, d.osRoot, d.isoDir, d.buildDir, d.qemuDir, d.logsDir, d.configDir].forEach(dir => {
    fs.mkdirSync(dir, { recursive: true });
  });
  return d;
}

function checkCd001Signature(filePath) {
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 0x9800) return false;
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(6);
    for (const off of ISO_HEADER_OFFSETS) {
      fs.readSync(fd, buf, 0, 5, off);
      const sig = buf.subarray(0, 5).toString('ascii');
      if (sig === 'CD001') return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
  }
}

function computeSha256Sync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex').toLowerCase();
}

function readExpectedSha256(shaPath) {
  if (!shaPath || !fs.existsSync(shaPath)) return '';
  try {
    const raw = fs.readFileSync(shaPath, 'utf8').trim();
    const token = raw.split(/\s+/)[0] || '';
    return /^[a-f0-9]{64}$/i.test(token) ? token.toLowerCase() : '';
  } catch {
    return '';
  }
}

/**
 * Verifies an existing T-T OS ISO strictly:
 * existence, minimum size, ISO9660 CD001 header, and optional SHA256 file match.
 */
function verifyIsoArtifact(isoPath, shaPath = '', { minBytes = MIN_TT_OS_ISO_BYTES, checkHash = true } = {}) {
  if (!isoPath || !fs.existsSync(isoPath)) {
    return { valid: false, status: 'missing', sizeBytes: 0, reason: 'T-T OS ISO 파일이 아직 생성되지 않았습니다.' };
  }
  let sizeBytes = 0;
  try {
    const st = fs.statSync(isoPath);
    if (!st.isFile()) return { valid: false, status: 'corrupted', sizeBytes: 0, reason: 'ISO 경로가 일반 파일이 아닙니다.' };
    sizeBytes = st.size;
  } catch (err) {
    return { valid: false, status: 'corrupted', sizeBytes: 0, reason: err.message };
  }
  if (sizeBytes < minBytes) {
    return {
      valid: false,
      status: 'corrupted',
      sizeBytes,
      reason: `ISO 크기가 비정상적으로 작습니다 (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB). 불완전한 빌드일 수 있습니다.`
    };
  }
  if (!checkCd001Signature(isoPath)) {
    return {
      valid: false,
      status: 'corrupted',
      sizeBytes,
      reason: '유효한 ISO 9660 부팅 헤더(CD001)가 없습니다.'
    };
  }
  const expectedSha = readExpectedSha256(shaPath);
  if (checkHash && expectedSha) {
    const actualSha = computeSha256Sync(isoPath);
    if (actualSha !== expectedSha) {
      return {
        valid: false,
        status: 'corrupted',
        sizeBytes,
        sha256: actualSha,
        expectedSha256: expectedSha,
        reason: 'ISO SHA256 체크섬이 일치하지 않습니다.'
      };
    }
    return { valid: true, status: 'ready', sizeBytes, sha256: actualSha, isoPath };
  }
  const computedSha = checkHash ? computeSha256Sync(isoPath) : expectedSha;
  return { valid: true, status: 'ready', sizeBytes, sha256: computedSha || '', isoPath };
}

/** Provisioner check: the SHA256 file is required, and hashing does not block the UI. */
async function verifyIsoArtifactAsync(isoPath, shaPath, { minBytes = MIN_TT_OS_ISO_BYTES, checkHash = true } = {}) {
  const expected = readExpectedSha256(shaPath);
  if (!expected) {
    const exists = Boolean(isoPath) && fs.existsSync(isoPath);
    return { valid: false, status: exists ? 'corrupted' : 'missing', sizeBytes: 0, reason: exists ? 'SHA256 파일이 없어 빌드가 끝나지 않은 ISO로 판단했습니다.' : 'T-T OS ISO 파일이 아직 생성되지 않았습니다.' };
  }
  const base = verifyIsoArtifact(isoPath, '', { minBytes, checkHash: false });
  if (!base.valid || !checkHash) return { ...base, sha256: base.valid ? expected : '' };
  const hash = crypto.createHash('sha256');
  try {
    for await (const chunk of fs.createReadStream(isoPath, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  } catch (err) {
    return { valid: false, status: 'corrupted', sizeBytes: base.sizeBytes, reason: err.message };
  }
  if (hash.digest('hex') !== expected) {
    return { valid: false, status: 'corrupted', sizeBytes: base.sizeBytes, reason: 'ISO SHA256 체크섬이 일치하지 않습니다.' };
  }
  return { ...base, sha256: expected };
}

class OsProvisioner {
  constructor(baseRootDir = '', { projectRoot = '', onProgress = null, platform = process.platform, spawnFn = spawn, wslSetup = null, bundledIsoDir = '' } = {}) {
    this.platform = platform;
    this.spawnFn = spawnFn;
    this.wslSetup = wslSetup || new WslSetup({ log: (level, msg) => this.log(level, msg) });
    this.dirs = ensureProvisionDirs(baseRootDir);
    this.projectRoot = projectRoot || path.resolve(__dirname, '..');
    this.bundledIsoDir = bundledIsoDir || (process.resourcesPath
      ? path.join(process.resourcesPath, 'tt-os-iso', 'prebuilt')
      : path.join(this.projectRoot, 'tt-os-iso', 'prebuilt'));
    this.onProgress = typeof onProgress === 'function' ? onProgress : () => {};
    this.isoTestProc = null;
    this.activeBuildProc = null;
    this._activeBuildPromise = null;
    this.state = this.loadState();
  }

  log(level, msg) {
    try {
      const line = `[${new Date().toISOString()}] [${level}] ${msg}\n`;
      fs.appendFileSync(this.dirs.logFile, line, 'utf8');
    } catch {}
  }

  loadState() {
    const def = {
      phase: 'idle', // idle | checking | needs-wsl | needs-reboot | building-iso | verifying | ready | error
      qemuReady: false,
      qemuBin: '',
      wslReady: false,
      wslDistro: PINNED_WSL_DISTRO,
      requiresAdmin: false,
      requiresReboot: false,
      isoReady: false,
      isoVerified: false,
      isoReused: false,
      isoPath: '',
      isoSha256: '',
      isoSizeBytes: 0,
      progressPercent: 0,
      stepIndex: 0,
      stepTotal: 7,
      currentStep: '대기 중',
      lastLogLine: '',
      lastBuiltAt: '',
      lastError: '',
      rebootRequestedAt: 0,
      interrupted: false,
      qemuBootStatus: 'untested', // untested | running | exited | error (strictly separate from ISO verification)
      qemuLastExitCode: null,
      qemuLastError: ''
    };
    if (!fs.existsSync(this.dirs.stateFile)) return def;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.dirs.stateFile, 'utf8'));
      const merged = { ...def, ...parsed };
      // If previous run crashed mid-build/verify, mark interrupted so next launch recovers cleanly
      if (merged.phase === 'building-iso' || merged.phase === 'verifying' || merged.phase === 'downloading-qemu' || merged.phase === 'preparing-wsl') {
        merged.interrupted = true;
        merged.phase = 'idle';
        merged.isoReady = false;
        merged.isoVerified = false;
        merged.currentStep = '이전 빌드 중단 감지 · 자동 복구 준비';
        merged.progressPercent = 0;
      }
      // Never carry over transient running QEMU state across app restarts
      if (merged.qemuBootStatus === 'running') {
        merged.qemuBootStatus = 'untested';
      }
      return merged;
    } catch {
      return def;
    }
  }

  saveState(patch = {}) {
    this.state = { ...this.state, ...patch };
    fs.mkdirSync(this.dirs.configDir, { recursive: true });
    fs.writeFileSync(this.dirs.stateFile, JSON.stringify(this.state, null, 2), 'utf8');
    try { this.onProgress({ ...this.state }); } catch {}
    return this.state;
  }

  /**
   * Cleans up stale incomplete .part files without ever touching a valid ISO or user data.
   */
  cleanupIncompleteArtifacts() {
    const cleaned = [];
    if (fs.existsSync(this.dirs.isoPartPath)) {
      try {
        fs.unlinkSync(this.dirs.isoPartPath);
        cleaned.push(path.basename(this.dirs.isoPartPath));
      } catch {}
    }
    return cleaned;
  }

  findExistingQemu() {
    const exe = process.platform === 'win32' ? 'qemu-system-x86_64.exe' : 'qemu-system-x86_64';
    const candidates = [
      process.resourcesPath ? path.join(process.resourcesPath, 'qemu', exe) : '',
      path.join(this.projectRoot, 'qemu', exe),
      path.join(this.projectRoot, 'resources', 'qemu', exe),
      path.join(this.dirs.qemuDir, exe),
      process.platform === 'win32' ? path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'qemu', exe) : '',
      process.platform === 'win32' ? path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'qemu', exe) : '',
      process.platform !== 'win32' ? '/usr/bin/qemu-system-x86_64' : ''
    ].filter(Boolean);
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) return c;
      } catch {}
    }
    return '';
  }


  /**
   * Installs the CI-built, version-pinned ISO shipped inside T-T Setup.
   * This path is deliberately local-only: Windows users do not need WSL,
   * Ubuntu, a shell, or build tools on their machine.
   */
  async installBundledIsoIfAvailable() {
    const sourceIso = path.join(this.bundledIsoDir, ISO_FILENAME);
    const sourceSha = path.join(this.bundledIsoDir, ISO_SHA_FILENAME);
    const sourceVersion = path.join(this.bundledIsoDir, `${ISO_FILENAME}.build-version`);
    let version = '';
    try { version = fs.readFileSync(sourceVersion, 'utf8').trim(); } catch {}
    if (version !== REQUIRED_TT_OS_BUILD_VERSION) {
      return { ok: false, reason: 'Setup 안에 현재 버전의 T-T OS ISO가 포함되어 있지 않습니다.' };
    }
    const sourceCheck = await verifyIsoArtifactAsync(sourceIso, sourceSha);
    if (!sourceCheck.valid) return { ok: false, reason: sourceCheck.reason };
    const current = await verifyIsoArtifactAsync(this.dirs.isoPath, this.dirs.isoShaPath);
    let currentVersion = '';
    try { currentVersion = fs.readFileSync(`${this.dirs.isoPath}.build-version`, 'utf8').trim(); } catch {}
    if (current.valid && currentVersion === REQUIRED_TT_OS_BUILD_VERSION) {
      return { ok: true, reused: true, iso: current };
    }
    const tempIso = `${this.dirs.isoPath}.part`;
    const tempSha = `${this.dirs.isoShaPath}.part`;
    try {
      fs.copyFileSync(sourceIso, tempIso);
      fs.copyFileSync(sourceSha, tempSha);
      const copied = await verifyIsoArtifactAsync(tempIso, tempSha);
      if (!copied.valid) throw new Error(copied.reason);
      fs.renameSync(tempIso, this.dirs.isoPath);
      fs.renameSync(tempSha, this.dirs.isoShaPath);
      fs.copyFileSync(sourceVersion, `${this.dirs.isoPath}.build-version`);
      this.log('INFO', `Installed bundled T-T OS ISO (${copied.sizeBytes} bytes, sha256=${copied.sha256}).`);
      return { ok: true, reused: false, iso: { ...copied, isoPath: this.dirs.isoPath } };
    } catch (err) {
      for (const file of [tempIso, tempSha]) { try { fs.unlinkSync(file); } catch {} }
      this.log('ERROR', `Bundled ISO installation failed: ${err.message}`);
      return { ok: false, reason: err.message };
    }
  }

  /** Read-only check used by probe(); changes nothing on the machine. */
  async checkWslUbuntu() {
    if (this.platform !== 'win32') {
      return { required: false, available: true, distro: 'linux-host', status: 'ready' };
    }
    const d = await this.wslSetup.detect();
    return { required: true, available: d.status === 'ready', distro: PINNED_WSL_DISTRO, status: d.status };
  }

  /** Installs whatever WSL still lacks. Admin steps run only with allowSetup. */
  async prepareWsl({ allowSetup = false } = {}) {
    const res = await this.wslSetup.prepare({
      allowAdmin: allowSetup,
      rebootRequestedAt: this.state.rebootRequestedAt || 0,
      onStep: (currentStep) => this.saveState({ phase: 'preparing-wsl', currentStep, progressPercent: 1, stepIndex: 0, lastError: '', lastLogLine: '' })
    });
    if (res.ok) {
      this.saveState({ wslReady: true, rebootRequestedAt: 0, requiresAdmin: false, requiresReboot: false });
      return res;
    }
    const labels = {
      'needs-wsl': 'WSL2 설치 승인이 필요합니다',
      'needs-reboot': 'Windows 재부팅이 필요합니다',
      'needs-init': 'Ubuntu 첫 설정이 필요합니다',
      error: 'WSL2 준비 실패 · 재시도 가능'
    };
    this.saveState({
      phase: res.phase,
      wslReady: false,
      isoReady: false,
      isoVerified: false,
      progressPercent: 0,
      requiresAdmin: res.phase === 'needs-wsl',
      requiresReboot: res.phase === 'needs-reboot',
      rebootRequestedAt: res.rebootRequestedAt || 0,
      currentStep: labels[res.phase],
      lastError: res.message
    });
    this.log('WARN', `WSL not ready: ${res.phase} ${res.message}`);
    return { ok: false, phase: res.phase, error: res.message };
  }

  /** Opens the Ubuntu window for its one-time user name / password prompt. */
  openDistro() {
    const child = this.spawnFn('cmd.exe', ['/c', 'start', '""', 'wsl.exe', '-d', PINNED_WSL_DISTRO], { windowsHide: false, detached: true, stdio: 'ignore' });
    child.on?.('error', (err) => this.log('ERROR', `open distro: ${err.message}`));
    child.unref?.();
    return { ok: true };
  }

  resolveBuildScript() {
    const scriptPath = path.join(this.projectRoot, 'tt-os-iso', 'build-tt-iso.sh');
    return fs.existsSync(scriptPath) ? scriptPath : '';
  }

  async probe({ minIsoBytes = MIN_TT_OS_ISO_BYTES, checkHash = true } = {}) {
    ensureProvisionDirs(this.dirs.root);
    const cleaned = this.cleanupIncompleteArtifacts();
    if (cleaned.length > 0) {
      this.log('INFO', `Cleaned stale incomplete files: ${cleaned.join(', ')}`);
    }
    const qemuBin = this.findExistingQemu();
    await this.installBundledIsoIfAvailable();
    const isoArtifact = await verifyIsoArtifactAsync(this.dirs.isoPath, this.dirs.isoShaPath, { minBytes: minIsoBytes, checkHash });
    const wsl = isoArtifact.valid
      ? { required: false, available: true, distro: 'bundled-iso', status: 'not-required' }
      : await this.checkWslUbuntu();
    let isoBuildVersion = '';
    try { isoBuildVersion = fs.readFileSync(`${this.dirs.isoPath}.build-version`, 'utf8').trim(); } catch {}
    const iso = isoArtifact.valid && isoBuildVersion !== REQUIRED_TT_OS_BUILD_VERSION
      ? { ...isoArtifact, valid: false, status: 'outdated', reason: '기존 T-T OS ISO가 오래된 버전입니다. 새 GUI 부팅 이미지로 업데이트해야 합니다.' }
      : isoArtifact;

    const next = this.saveState({
      phase: iso.valid ? 'ready' : (this.state.interrupted ? 'idle' : 'checking'),
      qemuReady: Boolean(qemuBin),
      qemuBin,
      wslReady: Boolean(wsl.available),
      wslDistro: wsl.distro || PINNED_WSL_DISTRO,
      requiresAdmin: Boolean(wsl.requiresAdmin),
      requiresReboot: Boolean(wsl.requiresReboot),
      isoReady: Boolean(iso.valid),
      isoVerified: Boolean(iso.valid),
      isoReused: Boolean(iso.valid),
      isoPath: iso.valid ? this.dirs.isoPath : '',
      isoSha256: iso.valid ? (iso.sha256 || '') : '',
      isoSizeBytes: iso.valid ? iso.sizeBytes : 0,
      progressPercent: iso.valid ? 100 : 0,
      currentStep: iso.valid
        ? '검증된 T-T OS ISO 준비 완료 (재사용)'
        : (this.state.interrupted ? '이전 빌드 중단 감지 · 재시도 준비' : 'OS 빌드 환경 확인 중'),
      lastError: iso.valid ? '' : (iso.status === 'corrupted' || iso.status === 'outdated' ? iso.reason : '')
    });

    return {
      dirs: this.dirs,
      state: next,
      qemu: { ready: Boolean(qemuBin), bin: qemuBin, pinnedVersion: PINNED_QEMU_VERSION, installerUrl: PINNED_QEMU_URL, sha512Url: PINNED_QEMU_SHA512_URL },
      wsl,
      iso,
      cleanedIncomplete: cleaned
    };
  }

  async ensureIsoBuiltOnce({ minIsoBytes = MIN_TT_OS_ISO_BYTES, forceRetry = false, allowSetup = false } = {}) {
    if (this._activeBuildPromise) {
      this.log('INFO', 'ISO build already in progress; attaching to existing promise.');
      return this._activeBuildPromise;
    }

    const work = async () => {
      ensureProvisionDirs(this.dirs.root);
      const cleaned = this.cleanupIncompleteArtifacts();
      if (cleaned.length > 0) {
        this.log('INFO', `Recovered from previous run; removed: ${cleaned.join(', ')}`);
      }

      const existing = await verifyIsoArtifactAsync(this.dirs.isoPath, this.dirs.isoShaPath, { minBytes: minIsoBytes });
      const buildVersionPath = `${this.dirs.isoPath}.build-version`;
      let existingBuildVersion = '';
      try { existingBuildVersion = fs.readFileSync(buildVersionPath, 'utf8').trim(); } catch {}
      const existingIsCurrent = existing.valid && existingBuildVersion === REQUIRED_TT_OS_BUILD_VERSION;
      if (existingIsCurrent) {
        this.log('INFO', `Reusing verified existing T-T OS ISO: ${this.dirs.isoPath}`);
        this.saveState({
          phase: 'ready',
          isoReady: true,
          isoVerified: true,
          isoReused: true,
          isoPath: this.dirs.isoPath,
          isoSha256: existing.sha256 || '',
          isoSizeBytes: existing.sizeBytes,
          progressPercent: 100,
          stepIndex: 7,
          stepTotal: 7,
          currentStep: '기존 검증된 T-T OS ISO 재사용 중',
          interrupted: false,
          lastError: ''
        });
        return { ok: true, reused: true, iso: existing };
      }

      if (existing.valid && !existingIsCurrent) {
        this.log('INFO', `Existing T-T OS ISO build version "${existingBuildVersion || 'unknown'}" is older than required "${REQUIRED_TT_OS_BUILD_VERSION}"; rebuilding the guest OS image.`);
      }

      if (this.platform === 'win32') {
        const bundled = await this.installBundledIsoIfAvailable();
        const packaged = await verifyIsoArtifactAsync(this.dirs.isoPath, this.dirs.isoShaPath, { minBytes: minIsoBytes });
        let packagedVersion = '';
        try { packagedVersion = fs.readFileSync(`${this.dirs.isoPath}.build-version`, 'utf8').trim(); } catch {}
        if (packaged.valid && packagedVersion === REQUIRED_TT_OS_BUILD_VERSION) {
          this.saveState({ phase: 'ready', isoReady: true, isoVerified: true, isoReused: true, isoPath: this.dirs.isoPath, isoSha256: packaged.sha256 || '', isoSizeBytes: packaged.sizeBytes, progressPercent: 100, stepIndex: 7, stepTotal: 7, currentStep: 'Setup에 포함된 T-T OS ISO 검증 및 준비 완료', interrupted: false, lastError: '' });
          return { ok: true, reused: true, bundled: true, iso: packaged };
        }
        const reason = bundled.reason || 'Setup에 검증된 T-T OS ISO가 포함되어 있지 않습니다.';
        this.saveState({ phase: 'error', isoReady: false, isoVerified: false, currentStep: '내장 T-T OS ISO 준비 실패', lastError: reason });
        return { ok: false, error: reason };
      }

      const scriptPath = this.resolveBuildScript();
      if (!scriptPath) {
        const err = `OS 빌드 스크립트를 찾을 수 없습니다: ${path.join(this.projectRoot, 'tt-os-iso', 'build-tt-iso.sh')}`;
        this.saveState({
          phase: 'error',
          isoReady: false,
          isoVerified: false,
          progressPercent: 0,
          currentStep: '빌드 스크립트 누락',
          lastError: err
        });
        return { ok: false, error: err };
      }

      const wasInterrupted = Boolean(this.state.interrupted);
      this.saveState({
        phase: 'building-iso',
        isoReady: false,
        isoVerified: false,
        isoReused: false,
        lastError: '',
        interrupted: false,
        progressPercent: 3,
        stepIndex: 0,
        stepTotal: 7,
        currentStep: wasInterrupted
          ? '중단된 빌드를 안전하게 복구해 다시 시작하는 중…'
          : 'T-T 독립 OS ISO 자동 빌드 시작 중…',
        lastLogLine: ''
      });
      this.log('INFO', `Starting T-T OS ISO build (interruptedRecovery=${wasInterrupted}) -> ${this.dirs.isoPath}`);

      return new Promise((resolve) => {
        const env = { ...process.env, TT_OS_OUT_DIR: this.dirs.isoDir, TT_OS_BUILD_DIR: this.dirs.buildDir };
        let child;
        if (this.platform === 'win32') {
          // --exec skips the login shell, so Windows paths arrive unmangled as $1 and $2.
          child = this.spawnFn('wsl.exe', ['-d', PINNED_WSL_DISTRO, '-u', 'root', '--exec', 'bash', '-c',
            'TT_OS_OUT_DIR="$(wslpath -u "$2")" exec bash "$(wslpath -u "$1")"', 'tt-os', scriptPath, this.dirs.isoDir],
            { windowsHide: true, env: { ...env, WSL_UTF8: '1' } });
        } else {
          child = this.spawnFn('bash', [scriptPath], { env });
        }
        this.activeBuildProc = child;

        let tailBuffer = '';
        const handleChunk = (tag, chunk) => {
          const text = String(chunk || '');
          tailBuffer = (tailBuffer + text).slice(-12000);
          const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
          for (const line of lines) {
            this.log(tag, line);
            const prog = parseBuildProgress(line);
            if (prog) {
              this.saveState({
                phase: 'building-iso',
                ...prog,
                lastLogLine: line
              });
            } else {
              this.state.lastLogLine = line;
            }
          }
        };

        child.stdout?.on('data', d => handleChunk('BUILD', d));
        child.stderr?.on('data', d => handleChunk('BUILD_ERR', d));
        child.once('error', err => {
          this.activeBuildProc = null;
          this.saveState({
            phase: 'error',
            isoReady: false,
            isoVerified: false,
            currentStep: '빌드 프로세스 실행 오류',
            lastError: err.message
          });
          resolve({ ok: false, error: err.message });
        });
        child.once('exit', async (code) => {
          this.activeBuildProc = null;
          if (code !== 0) {
            const msg = classifyBuildError(tailBuffer, code);
            this.log('ERROR', `Build failed (code=${code}): ${msg}`);
            this.saveState({
              phase: 'error',
              isoReady: false,
              isoVerified: false,
              currentStep: 'ISO 빌드 실패 · 재시도 가능',
              lastError: msg
            });
            return resolve({ ok: false, exitCode: code, error: msg });
          }
          this.saveState({
            phase: 'verifying',
            progressPercent: 95,
            stepIndex: 7,
            stepTotal: 7,
            currentStep: '생성된 ISO 크기 · CD001 헤더 · SHA256 무결성 검증 중…'
          });
          const check = await verifyIsoArtifactAsync(this.dirs.isoPath, this.dirs.isoShaPath, { minBytes: minIsoBytes });
          let builtVersion = '';
          try { builtVersion = fs.readFileSync(buildVersionPath, 'utf8').trim(); } catch {}
          if (builtVersion !== REQUIRED_TT_OS_BUILD_VERSION) {
            const reason = `새 T-T OS GUI 이미지 버전 표시가 없습니다 (expected=${REQUIRED_TT_OS_BUILD_VERSION}, actual=${builtVersion || 'missing'}).`;
            this.saveState({ phase: 'error', isoReady: false, isoVerified: false, currentStep: '새 OS 이미지 버전 검증 실패', lastError: reason });
            return resolve({ ok: false, error: reason });
          }
          if (!check.valid) {
            this.log('ERROR', `ISO verification failed: ${check.reason}`);
            this.saveState({
              phase: 'error',
              isoReady: false,
              isoVerified: false,
              currentStep: 'ISO 무결성 검증 실패',
              lastError: check.reason
            });
            return resolve({ ok: false, error: check.reason });
          }
          this.log('INFO', `Verified T-T OS ISO ready: ${this.dirs.isoPath} (${check.sizeBytes} bytes, sha256=${check.sha256})`);
          this.saveState({
            phase: 'ready',
            isoReady: true,
            isoVerified: true,
            isoReused: false,
            isoPath: this.dirs.isoPath,
            isoSha256: check.sha256 || '',
            isoSizeBytes: check.sizeBytes,
            progressPercent: 100,
            stepIndex: 7,
            stepTotal: 7,
            currentStep: 'T-T OS ISO 생성 및 무결성 검증 완료',
            lastBuiltAt: new Date().toISOString(),
            lastError: ''
          });
          resolve({ ok: true, reused: false, iso: check });
        });
      });
    };

    this._activeBuildPromise = work().finally(() => {
      this._activeBuildPromise = null;
    });
    return this._activeBuildPromise;
  }

  launchIsoInQemu() {
    if (this.isoTestProc) return { ok: true, alreadyRunning: true, qemuBootStatus: 'running' };
    const qemuBin = this.findExistingQemu();
    if (!qemuBin) {
      this.saveState({ qemuBootStatus: 'error', qemuLastError: 'QEMU 실행 엔진이 준비되지 않았습니다.' });
      return { ok: false, error: 'QEMU 실행 엔진이 준비되지 않았습니다.' };
    }
    const check = verifyIsoArtifact(this.dirs.isoPath, this.dirs.isoShaPath);
    if (!check.valid) {
      this.saveState({ qemuBootStatus: 'error', qemuLastError: check.reason });
      return { ok: false, error: check.reason };
    }

    const accel = process.platform === 'win32' ? 'whpx,kernel-irqchip=off' : 'tcg,thread=multi';
    const args = [
      '-name', 'T-T OS Virtual Boot Test',
      '-machine', 'q35',
      '-accel', accel,
      '-m', '4096',
      '-smp', '2',
      '-cdrom', this.dirs.isoPath,
      '-boot', 'd',
      '-vga', 'virtio',
      '-usb', '-device', 'usb-tablet',
      '-netdev', 'user,id=net0', '-device', 'virtio-net-pci,netdev=net0'
    ];
    this.log('INFO', `Launching T-T OS ISO in QEMU: ${qemuBin} ${args.join(' ')}`);
    const child = spawn(qemuBin, args, { windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
    this.isoTestProc = child;
    this.saveState({ qemuBootStatus: 'running', qemuLastExitCode: null, qemuLastError: '' });
    child.once('error', (err) => {
      this.isoTestProc = null;
      this.saveState({ qemuBootStatus: 'error', qemuLastError: err.message });
    });
    child.once('exit', (code) => {
      this.log('INFO', `T-T OS QEMU test exited (code=${code})`);
      this.isoTestProc = null;
      this.saveState({ qemuBootStatus: code === 0 ? 'exited' : 'error', qemuLastExitCode: code });
    });
    return { ok: true, pid: child.pid, isoPath: this.dirs.isoPath, qemuBootStatus: 'running' };
  }

  stopIsoQemu() {
    if (!this.isoTestProc) return { ok: true, alreadyStopped: true };
    try { this.isoTestProc.kill(); } catch {}
    this.isoTestProc = null;
    this.saveState({ qemuBootStatus: 'exited', qemuLastExitCode: 0 });
    return { ok: true };
  }

  readLogs(maxChars = 6000) {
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
  PINNED_QEMU_VERSION,
  PINNED_QEMU_INSTALLER,
  PINNED_QEMU_URL,
  PINNED_QEMU_SHA512_URL,
  PINNED_WSL_DISTRO,
  ISO_FILENAME,
  ISO_SHA_FILENAME,
  MIN_TT_OS_ISO_BYTES,
  REQUIRED_TT_OS_BUILD_VERSION,
  STEP_LABELS,
  parseBuildProgress,
  classifyBuildError,
  getProvisionDirs,
  ensureProvisionDirs,
  checkCd001Signature,
  computeSha256Sync,
  verifyIsoArtifact,
  verifyIsoArtifactAsync,
  OsProvisioner
};
