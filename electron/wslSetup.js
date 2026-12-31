/**
 * WSL2 / Ubuntu-24.04 detection and setup, run from inside the app.
 * Every external command goes through `run`, so the flow can be tested without Windows.
 */
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const DISTRO = 'Ubuntu-24.04';
const UAC_CANCELLED = 1223;

/** Never rejects: returns { code, out }. */
function defaultRun(cmd, args, { timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, WSL_UTF8: '1' };
    execFile(cmd, args, { timeout, env, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = `${stdout || ''}\n${stderr || ''}`.replace(/\0/g, '');
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out });
    });
  });
}

const RE_VIRTUALIZATION = /0x80370102|HCS_E_HYPERV_NOT_INSTALLED/i;
const RE_FEATURE_PENDING = /0x8007019e|0x80370114|0x8004032d|HCS_E_SERVICE_NOT_AVAILABLE|WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|reboot|재부팅|다시 시작/i;

const TEXT = {
  needsWsl: 'WSL2가 필요합니다. "설치 시작"을 누르면 Windows 관리자 권한 창이 열립니다. "예"를 눌러 승인해 주세요.',
  uac: '관리자 권한 요청이 취소되어 WSL2를 설치하지 못했습니다. 다시 시도하고 권한 창에서 "예"를 눌러 주세요.',
  reboot: 'WSL2 설치를 마치려면 Windows를 다시 시작해야 합니다. 다시 로그인하면 T-T가 열리고 준비를 이어갑니다.',
  virtualization: 'PC의 가상화 기능이 꺼져 있어 WSL2를 실행할 수 없습니다. PC의 BIOS/UEFI 설정에서 가상화(Intel VT-x 또는 AMD SVM)를 켠 뒤 다시 시도해 주세요.',
  init: 'Ubuntu 첫 설정이 자동으로 끝나지 않았습니다. "Ubuntu 열기"를 누르고, 열린 창에서 사용자 이름과 암호를 만든 뒤 "다시 시도"를 눌러 주세요.'
};

class WslSetup {
  constructor({ run = defaultRun, log = () => {}, uptime = () => os.uptime(), now = () => Date.now() } = {}) {
    this.run = run;
    this.log = log;
    this.uptime = uptime;
    this.now = now;
    const sys = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    this.wslExe = path.win32.join(sys, 'wsl.exe');
    this.powershell = path.win32.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    this.reg = path.win32.join(sys, 'reg.exe');
    this.shutdown = path.win32.join(sys, 'shutdown.exe');
  }

  async wsl(args, timeout) {
    const r = await this.run(this.wslExe, args, { timeout });
    this.log('WSL', `wsl ${args.join(' ')} -> ${r.code}`);
    return r;
  }

  async listDistros() {
    // Exits non-zero when WSL is installed but has no distribution yet.
    const r = await this.wsl(['-l', '-q']);
    if (r.code !== 0) return [];
    return r.out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  }

  async hasDistro() {
    return (await this.listDistros()).some(d => d.toLowerCase() === DISTRO.toLowerCase());
  }

  /** Read-only. status: ready | wsl-missing | distro-missing | wsl1 | distro-broken */
  async detect() {
    if ((await this.wsl(['--status'])).code !== 0) return { status: 'wsl-missing' };
    if (!(await this.hasDistro())) return { status: 'distro-missing' };
    const table = (await this.wsl(['-l', '-v'])).out;
    const row = table.split(/\r?\n/).map(l => l.replace('*', '').trim().split(/\s+/)).find(c => c[0] === DISTRO);
    if (row && row[row.length - 1] === '1') return { status: 'wsl1' };
    const t = await this.wsl(['-d', DISTRO, '-u', 'root', '--exec', 'true'], 120000);
    return t.code === 0 ? { status: 'ready' } : { status: 'distro-broken', out: t.out };
  }

  /** Runs one elevated PowerShell (Windows shows the UAC prompt). */
  async installWslElevated() {
    const inner = [
      `& '${this.wslExe}' --install --no-distribution`,
      'if ($LASTEXITCODE -ne 0) {',
      '  dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart',
      '  $a = $LASTEXITCODE',
      '  dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart',
      '  $b = $LASTEXITCODE',
      '  if (($a -ne 0 -and $a -ne 3010) -or ($b -ne 0 -and $b -ne 3010)) { exit 1 }',
      '  exit 3010',
      '}',
      'exit 0'
    ].join('\n');
    const encoded = Buffer.from(inner, 'utf16le').toString('base64');
    const outer = `try { $p = Start-Process -FilePath '${this.powershell}' -ArgumentList '-NoProfile','-EncodedCommand','${encoded}' -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode } catch { exit ${UAC_CANCELLED} }`;
    const r = await this.run(this.powershell, ['-NoProfile', '-NonInteractive', '-Command', outer], { timeout: 30 * 60 * 1000 });
    this.log('WSL', `elevated WSL install -> ${r.code}`);
    return r.code;
  }

  async installDistro() {
    let r = await this.wsl(['--install', '-d', DISTRO, '--no-launch'], 45 * 60 * 1000);
    if (r.code !== 0 && !RE_VIRTUALIZATION.test(r.out)) {
      r = await this.wsl(['--install', '-d', DISTRO, '--no-launch', '--web-download'], 45 * 60 * 1000);
    }
    if (await this.hasDistro()) return { code: 0, out: r.out };
    // Store (appx) images register only on first launch; `install --root` needs no user input.
    const launcher = await this.run('ubuntu2404.exe', ['install', '--root'], { timeout: 20 * 60 * 1000 });
    this.log('WSL', `ubuntu2404 install --root -> ${launcher.code}`);
    return { code: r.code, out: `${r.out}\n${launcher.out}` };
  }

  /** True while a requested reboot has not happened yet. */
  rebootPending(requestedAt) {
    return Boolean(requestedAt) && this.now() - this.uptime() * 1000 < requestedAt;
  }

  /**
   * Brings the machine to a usable Ubuntu-24.04.
   * allowAdmin must only be true after the person agreed in the app.
   */
  async prepare({ allowAdmin = false, rebootRequestedAt = 0, onStep = () => {} } = {}) {
    const stop = (phase, message, extra = {}) => ({ ok: false, phase, message, ...extra });
    const reboot = () => stop('needs-reboot', TEXT.reboot, {
      rebootRequestedAt: this.rebootPending(rebootRequestedAt) ? rebootRequestedAt : this.now()
    });
    if (this.rebootPending(rebootRequestedAt)) return reboot();
    const rebooted = Boolean(rebootRequestedAt);

    onStep('WSL2 설치 여부 확인 중…');
    let d = await this.detect();
    if (d.status === 'wsl-missing') {
      if (!allowAdmin) return stop('needs-wsl', TEXT.needsWsl);
      onStep('관리자 권한 승인 대기 · WSL2 설치 중…');
      const code = await this.installWslElevated();
      if (code === UAC_CANCELLED) return stop('needs-wsl', TEXT.uac);
      if (code === 3010) return reboot();
      if (code !== 0) return stop('error', `WSL2 설치에 실패했습니다 (코드: ${code}). Windows 업데이트를 마친 뒤 다시 시도해 주세요.`);
      d = await this.detect();
      if (d.status === 'wsl-missing') return reboot();
    }

    let out = d.out || '';
    if (d.status === 'distro-missing') {
      onStep('Ubuntu 24.04 내려받아 설치 중… (몇 분 걸릴 수 있습니다)');
      const r = await this.installDistro();
      out = r.out;
      d = await this.detect();
      out += d.out || '';
    }
    if (d.status === 'wsl1') {
      onStep('Ubuntu 24.04를 WSL2로 전환 중…');
      const r = await this.wsl(['--set-version', DISTRO, '2'], 30 * 60 * 1000);
      out = r.out;
      d = await this.detect();
      out += d.out || '';
    }
    if (d.status === 'ready') return { ok: true, phase: 'wsl-ready' };

    if (RE_VIRTUALIZATION.test(out) || RE_FEATURE_PENDING.test(out)) {
      // Before any reboot the Windows feature may simply be missing: enable it once.
      if (!rebooted) {
        if (!allowAdmin) return stop('needs-wsl', TEXT.needsWsl);
        onStep('관리자 권한 승인 대기 · Windows 가상화 구성 요소 설치 중…');
        const code = await this.installWslElevated();
        if (code === UAC_CANCELLED) return stop('needs-wsl', TEXT.uac);
        return reboot();
      }
      if (RE_VIRTUALIZATION.test(out)) return stop('error', TEXT.virtualization);
    }
    if (d.status === 'distro-broken') return stop('needs-init', TEXT.init);
    const tail = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(-2).join(' / ');
    return stop('error', `Ubuntu 24.04 설치에 실패했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요. ${tail}`.trim());
  }

  /** Re-opens T-T once after the next sign-in. */
  async registerResume(exePath) {
    const r = await this.run(this.reg, ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce',
      '/v', 'TTOSProvisionResume', '/t', 'REG_SZ', '/d', `"${exePath}"`, '/f']);
    this.log('WSL', `register resume -> ${r.code}`);
    return r.code === 0;
  }

  async rebootNow() {
    return (await this.run(this.shutdown, ['/r', '/t', '5'])).code === 0;
  }
}

module.exports = { WslSetup, DISTRO, UAC_CANCELLED, TEXT, defaultRun };
