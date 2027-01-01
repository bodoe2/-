// Simulates Windows: fake wsl.exe / powershell results, real provisioner code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { WslSetup, DISTRO, UAC_CANCELLED } = require('../electron/wslSetup');
const { OsProvisioner } = require('../electron/osProvisioner');
const { launchGuestFile } = require('../electron/guestFileLauncher');

function machine({ wsl = true, distro = true, uac = 'ok', init = true, appx = false } = {}) {
  const m = { wsl, distro, calls: [], uptime: 10000, now: 20_000_000 };
  m.run = async (cmd, args) => {
    const a = args.join(' ');
    m.calls.push(`${path.win32.basename(cmd)} ${a}`);
    const ok = (out = '') => ({ code: 0, out });
    const fail = (code = 1, out = '') => ({ code, out });
    if (cmd.endsWith('powershell.exe')) {
      if (uac === 'cancel') return fail(UAC_CANCELLED);
      return fail(3010);
    }
    if (cmd === 'ubuntu2404.exe') { m.distro = true; return ok(); }
    if (a === '--status') return m.wsl ? ok() : fail();
    if (a === '-l -q') return m.distro ? ok(`${DISTRO}\n`) : fail(4294967295);
    if (a === '-l -v') return ok(`  NAME STATE VERSION\n* ${DISTRO} Stopped 2\n`);
    if (a.startsWith('--install -d')) { if (!appx) m.distro = true; return ok(); }
    if (a.endsWith('--exec true')) return init ? ok() : fail(1, 'first run not finished');
    return ok();
  };
  m.setup = new WslSetup({ run: m.run, uptime: () => m.uptime, now: () => m.now });
  return m;
}

function isoBytes() {
  const b = Buffer.alloc(0x10000);
  b.write('CD001', 0x8001);
  return b;
}

/** Fake build process that writes what build-tt-iso.sh would write. */
function fakeSpawn(seen, { exit = 0 } = {}) {
  return (cmd, args) => {
    seen.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      child.stdout.emit('data', '[4/7] rootfs\n');
      if (exit === 0) {
        const out = args[args.length - 1];
        const data = isoBytes();
        fs.writeFileSync(path.join(out, 'T-T-OS-x64.iso'), data);
        fs.writeFileSync(path.join(out, 'T-T-OS-x64.iso.sha256'), crypto.createHash('sha256').update(data).digest('hex'));
        fs.writeFileSync(path.join(out, 'T-T-OS-x64.iso.build-version'), '2027.01.01-gui9\n');
      } else child.stderr.emit('data', 'Could not resolve archive.ubuntu.com\n');
      child.emit('exit', exit);
    });
    return child;
  };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ttos-'));
const prov = (root, m, seen, opts) => new OsProvisioner(root, {
  platform: 'win32', wslSetup: m.setup, spawnFn: fakeSpawn(seen, opts), projectRoot: path.join(__dirname, '..'),
  // These tests cover the legacy WSL fallback; isolate them from the CI-downloaded bundled ISO.
  bundledIsoDir: path.join(root, 'no-bundled-iso')
});
const run = (p, extra = {}) => p.ensureIsoBuiltOnce({ minIsoBytes: 1, ...extra });

test('no WSL: asks first, never elevates on its own', async () => {
  const m = machine({ wsl: false, distro: false });
  const res = await run(prov(tmp(), m, []));
  assert.equal(res.phase, 'needs-wsl');
  assert.ok(!m.calls.some(c => c.startsWith('powershell')));
});

test('cancelled UAC is reported, not treated as success', async () => {
  const m = machine({ wsl: false, distro: false, uac: 'cancel' });
  const res = await run(prov(tmp(), m, []), { allowSetup: true });
  assert.equal(res.ok, false);
  assert.equal(res.phase, 'needs-wsl');
});

test('WSL install needs a reboot, then resumes and builds', async () => {
  const root = tmp(); const seen = [];
  const m = machine({ wsl: false, distro: false });
  assert.equal((await run(prov(root, m, seen), { allowSetup: true })).phase, 'needs-reboot');
  assert.equal((await run(prov(root, m, seen))).phase, 'needs-reboot', 'still pending without reboot');
  assert.equal(seen.length, 0);
  m.wsl = true; m.uptime = 1; m.now = 30_000_000;
  const res = await run(prov(root, m, seen));
  assert.equal(res.ok, true);
  assert.ok(m.calls.some(c => c.includes(`--install -d ${DISTRO} --no-launch`)));
});

test('missing distro installs without admin (store image path)', async () => {
  const seen = [];
  const m = machine({ distro: false, appx: true });
  const res = await run(prov(tmp(), m, seen));
  assert.equal(res.ok, true);
  assert.ok(m.calls.includes('ubuntu2404.exe install --root'));
  assert.deepEqual(seen[0].args.slice(0, 7), ['-d', DISTRO, '-u', 'root', '--exec', 'bash', '-c']);
});

test('distro that cannot start asks for its first-time setup', async () => {
  assert.equal((await run(prov(tmp(), machine({ init: false }), []))).phase, 'needs-init');
});

test('valid ISO is reused; ISO without SHA256 is rebuilt', async () => {
  const root = tmp(); const seen = [];
  await run(prov(root, machine(), seen));
  assert.equal((await run(prov(root, machine(), seen))).reused, true);
  assert.equal(seen.length, 1);
  fs.unlinkSync(path.join(root, 'os', 'iso', 'T-T-OS-x64.iso.sha256'));
  assert.equal((await run(prov(root, machine(), seen))).reused, false);
  assert.equal(seen.length, 2);
});

test('failed build shows an error and retry works', async () => {
  const root = tmp(); const seen = [];
  const p = prov(root, machine(), seen, { exit: 100 });
  assert.equal((await run(p)).ok, false);
  assert.equal(p.state.phase, 'error');
  assert.equal((await run(prov(root, machine(), seen), { forceRetry: true })).ok, true);
});


test('T-T OS boots directly to graphical kiosk session at full HD', () => {
  const root = path.join(__dirname, '..');
  const builder = fs.readFileSync(path.join(root, 'tt-os-iso', 'build-tt-iso.sh'), 'utf8');
  const session = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'usr', 'local', 'bin', 'tt-os-session.sh'), 'utf8');
  const resolution = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'usr', 'local', 'bin', 'tt-os-set-resolution.sh'), 'utf8');
  const launcher = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'usr', 'local', 'bin', 'tt-os-launch.sh'), 'utf8');
  const lightdm = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'etc', 'lightdm', 'lightdm.conf.d', '50-tt-autologin.conf'), 'utf8');
  const desktop = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'usr', 'share', 'xsessions', 'tt-kiosk.desktop'), 'utf8');
  const splash = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'usr', 'share', 'plymouth', 'themes', 'tt', 'tt.script'), 'utf8');
  const splashTheme = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'usr', 'share', 'plymouth', 'themes', 'tt', 'tt.plymouth'), 'utf8');
  const persistence = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'usr', 'local', 'bin', 'tt-os-home-persistence.sh'), 'utf8');
  const persistenceUnit = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'etc', 'systemd', 'system', 'tt-os-home-persistence.service'), 'utf8');
  const persistenceCheck = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'usr', 'local', 'bin', 'tt-os-check-persistence.sh'), 'utf8');

  assert.match(builder, /lightdm lightdm-gtk-greeter plymouth plymouth-theme-spinner/);
  assert.ok(builder.includes('getty@tty1.service'));
  assert.match(builder, /set timeout=0/);
  assert.match(session, /exec openbox-session/);
  assert.match(resolution, /1920x1080/);
  assert.match(resolution, /--primary/);
  assert.match(resolution, /--off/);
  assert.match(resolution, /Initial XRandR state/);
  assert.match(builder, /video=Virtual-1:1920x1080@60/);
  assert.match(launcher, /TT_OS_KIOSK=1/);
  assert.match(launcher, /xmessage -center/);
  assert.doesNotMatch(launcher, /printf.*T-T OS 실행 오류/);
  assert.match(lightdm, /autologin-session=tt-kiosk/);
  assert.ok(desktop.includes('Exec=/usr/local/bin/tt-os-session.sh'));
  assert.ok(builder.includes('default.plymouth'));
  assert.match(splash, /Window.SetBackgroundTopColor/);
  assert.match(splash, /Image.Text\("T-T"/);
  assert.match(splashTheme, /ModuleName=script/);
  assert.match(builder, /parted/);
  assert.match(builder, /tt-os-home-persistence\.service/);
  assert.match(persistence, /TT-HOME/);
  assert.match(persistence, /mount "\$PART" "\$USER_HOME"/);
  assert.match(persistenceUnit, /Before=lightdm\.service display-manager\.service/);
  assert.match(persistenceCheck, /TT-HOME/);
});


test('T-T guest OS takes over the host viewer in borderless fullscreen', () => {
  const root = path.join(__dirname, '..');
  const bridge = fs.readFileSync(path.join(root, 'electron', 'vmDisplayBridge.js'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'electron', 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'electron', 'preload.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'app', 'index.html'), 'utf8');

  assert.match(bridge, /displayAttached = false/);
  assert.match(bridge, /if \(!this\.displayAttached\)/);
  assert.match(bridge, /setDisplayAttached\(attached\)/);
  assert.match(main, /vm:display-attach/);
  assert.match(preload, /attachDisplay: \(attached\)/);
  assert.match(html, /#vm-guest-screen\s*\{[^}]*position:\s*fixed/);
  assert.match(html, /document\.body\.append\(guestScreen\)/);
  assert.match(html, /__TT_VM_WINDOW_ACTIVE/);
  assert.match(html, /#vm-guest-bar[^}]*display:\s*none\s*!important/s);
  assert.match(main, /mainWin\.setKiosk\(true\)/);
  assert.match(main, /mainWin\.setFullScreen\(true\)/);
  assert.match(main, /const isNativeGuest = process\.env\.TT_OS_KIOSK === '1'/);
  assert.match(main, /if \(!isNativeGuest\)\s*\{[\s\S]*?new VmManager/);
});


test('Linux guest downloads run only as confirmed Linux-native apps', () => {
  const calls = [];
  let chmodTarget = '';
  const spawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    return { unref() {} };
  };
  const common = {
    platform: 'linux',
    existsFn: () => true,
    spawnFn,
    chmodFn: (target) => { chmodTarget = target; }
  };

  const pending = launchGuestFile('/home/tt/Downloads/demo.AppImage', common);
  assert.equal(pending.handled, true);
  assert.equal(pending.needsConfirmation, true);
  assert.equal(calls.length, 0);

  const launched = launchGuestFile('/home/tt/Downloads/demo.AppImage', { ...common, confirmed: true });
  assert.equal(launched.ok, true);
  assert.equal(launched.guestNative, true);
  assert.equal(chmodTarget, '/home/tt/Downloads/demo.AppImage');
  assert.equal(calls[0].command, '/home/tt/Downloads/demo.AppImage');

  const script = launchGuestFile('/home/tt/Downloads/tool.sh', { ...common, confirmed: true });
  assert.equal(script.ok, true);
  assert.equal(calls[1].command, '/bin/bash');
  assert.deepEqual(calls[1].args, ['/home/tt/Downloads/tool.sh']);

  const windowsExe = launchGuestFile('/home/tt/Downloads/setup.exe', common);
  assert.equal(windowsExe.handled, true);
  assert.equal(windowsExe.ok, false);
  assert.match(windowsExe.error, /Windows 실행 파일/);
});

test('T-T OS ISO build marker advances to native desktop integration', () => {
  const root = path.join(__dirname, '..');
  const builder = fs.readFileSync(path.join(root, 'tt-os-iso', 'build-tt-iso.sh'), 'utf8');
  const provisioner = fs.readFileSync(path.join(root, 'electron', 'osProvisioner.js'), 'utf8');
  assert.match(builder, /2027\.01\.01-gui9/);
  assert.match(provisioner, /2027\.01\.01-gui9/);
});

test('QEMU virtio display requests a full-HD T-T desktop', () => {
  const { buildQemuArgs } = require('../electron/vmManager');
  const { args } = buildQemuArgs({
    cpuCores: 2,
    memoryMb: 4096,
    diskPath: 'tt-os.qcow2',
    diskInterface: 'virtio',
    networkEnabled: true,
    vga: 'virtio',
    displayMode: 'embedded',
    vncPort: 5901,
    qmpPort: 4444,
    accel: 'auto',
    clipboardSharing: false,
    sharedFolderEnabled: false
  }, { accelAvailable: 'tcg' });
  assert.ok(args.includes('virtio-vga,xres=1920,yres=1080'));
  assert.ok(args.includes('-vnc'));
  assert.ok(args.includes('127.0.0.1:1'));
});


test('Windows setup imports the verified bundled ISO without invoking WSL', async () => {
  const root = tmp();
  const bundled = path.join(root, 'bundled');
  const data = Buffer.alloc(0x10000);
  data.write('CD001', 0x8001);
  fs.mkdirSync(bundled, { recursive: true });
  const iso = path.join(bundled, 'T-T-OS-x64.iso');
  fs.writeFileSync(iso, data);
  fs.truncateSync(iso, 200 * 1024 * 1024);
  const bundledHash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(iso)) bundledHash.update(chunk);
  fs.writeFileSync(`${iso}.sha256`, bundledHash.digest('hex'));
  fs.writeFileSync(`${iso}.build-version`, '2027.01.01-gui9\\n');
  const m = machine({ wsl: false, distro: false });
  const p = new OsProvisioner(path.join(root, 'user-data'), {
    platform: 'win32',
    projectRoot: path.join(__dirname, '..'),
    bundledIsoDir: bundled,
    wslSetup: m.setup,
    spawnFn: fakeSpawn([])
  });
  const imported = await p.installBundledIsoIfAvailable();
  assert.equal(imported.ok, true, imported.reason || 'bundled ISO must verify and import');
  assert.equal(fs.existsSync(p.dirs.isoPath), true);
  assert.equal(fs.readFileSync(`${p.dirs.isoPath}.build-version`, 'utf8').trim(), '2027.01.01-gui9');
  assert.equal(m.calls.length, 0, 'bundled ISO import must not call wsl.exe');
});


test('ISO contains the complete existing T-T desktop application and persistent user data is stored outside the ISO', () => {
  const root = path.join(__dirname, '..');
  const builder = fs.readFileSync(path.join(root, 'tt-os-iso', 'build-tt-iso.sh'), 'utf8');
  const persistence = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'usr', 'local', 'bin', 'tt-os-home-persistence.sh'), 'utf8');
  const persistenceUnit = fs.readFileSync(path.join(root, 'tt-os-iso', 'overlay', 'etc', 'systemd', 'system', 'tt-os-home-persistence.service'), 'utf8');
  const { buildQemuArgs } = require('../electron/vmManager');

  // The ISO builder stages the existing project unchanged, including its HTML UI,
  // Electron main/preload code, app packages, and Linux runtime dependencies.
  for (const source of ['app', 'app-packages', 'electron', 'build']) {
    assert.match(builder, new RegExp('cp -r "\\$SRC_ROOT/' + source + '" "\\$APP_STAGE/"'));
  }
  assert.match(builder, /cp "\$SRC_ROOT\/package\.json" "\$APP_STAGE\/"/);
  assert.match(builder, /cp -a "\\$APP_STAGE" "\\$ROOTFS\/opt\/tt-os"/);
  assert.match(builder, /node_modules\/electron\/dist\/electron/);
  assert.match(builder, /better-sqlite3\/prebuilds\/linux-x64\.node/);

  // QEMU attaches a persistent QCOW2 disk; the guest initializes it once and
  // mounts it as /home/tt, keeping downloads, user files, app settings and DB data.
  const config = {
    cpuCores: 2, memoryMb: 4096, diskPath: 'T-T/vm/disks/tt-windows.qcow2',
    diskInterface: 'virtio', networkEnabled: true, vga: 'virtio',
    displayMode: 'embedded', vncPort: 5901, qmpPort: 4444,
    accel: 'tcg', clipboardSharing: false, sharedFolderEnabled: false
  };
  const { args } = buildQemuArgs(config, { accelAvailable: 'tcg', isoPath: 'T-T-OS-x64.iso' });
  const driveIndex = args.indexOf('-drive');
  assert.notEqual(driveIndex, -1);
  assert.match(args[driveIndex + 1], /file=T-T\/vm\/disks\/tt-windows\.qcow2,format=qcow2/);
  assert.ok(!args.includes('-snapshot'), 'persistent disk must never use QEMU snapshot mode');
  assert.match(persistence, /mkfs\.ext4 -F -L TT-HOME/);
  assert.match(persistence, /mount "\$PART" "\$USER_HOME"/);
  assert.match(persistence, /\.tt-home-persistence/);
  assert.match(persistenceUnit, /Before=lightdm\.service display-manager\.service/);
});
