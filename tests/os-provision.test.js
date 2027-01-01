// Provisioning tests for the WSL-free Windows portable build and Linux ISO builder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { OsProvisioner } = require('../electron/osProvisioner');
const { launchGuestFile } = require('../electron/guestFileLauncher');

function isoBytes() {
  const b = Buffer.alloc(0x10000);
  b.write('CD001', 0x8001);
  return b;
}

function fakeSpawn(seen, { exit = 0 } = {}) {
  return (cmd, args, options = {}) => {
    seen.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      child.stdout.emit('data', '[4/7] rootfs\n');
      if (exit === 0) {
        const out = options.env && options.env.TT_OS_OUT_DIR
          ? options.env.TT_OS_OUT_DIR
          : args[args.length - 1];
        fs.mkdirSync(out, { recursive: true });
        const data = isoBytes();
        fs.writeFileSync(path.join(out, 'T-T-OS-x64.iso'), data);
        fs.writeFileSync(path.join(out, 'T-T-OS-x64.iso.sha256'), crypto.createHash('sha256').update(data).digest('hex'));
        fs.writeFileSync(path.join(out, 'T-T-OS-x64.iso.build-version'), '2027.01.02-iso10\n');
      } else {
        child.stderr.emit('data', 'Could not resolve archive.ubuntu.com\n');
      }
      child.emit('exit', exit);
    });
    return child;
  };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ttos-'));
const projectRoot = path.join(__dirname, '..');

function provisioner(root, seen = [], opts = {}, platform = 'linux') {
  return new OsProvisioner(root, {
    platform,
    spawnFn: fakeSpawn(seen, opts),
    projectRoot,
    bundledIsoDir: path.join(root, 'bundled')
  });
}

const run = (p, extra = {}) => p.ensureIsoBuiltOnce({ minIsoBytes: 1, ...extra });

async function writeIsoBundle(dir, version = '2027.01.02-iso10') {
  fs.mkdirSync(dir, { recursive: true });
  const iso = path.join(dir, 'T-T-OS-x64.iso');
  fs.writeFileSync(iso, isoBytes());
  fs.truncateSync(iso, 200 * 1024 * 1024);
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(iso)) hash.update(chunk);
  fs.writeFileSync(iso + '.sha256', hash.digest('hex') + '  T-T-OS-x64.iso\n');
  fs.writeFileSync(iso + '.build-version', version + '\n');
  return iso;
}

function forbiddenWsl() {
  let calls = 0;
  return {
    get calls() { return calls; },
    async detect() { calls++; throw new Error('WSL must not be invoked by the portable build'); },
    async prepare() { calls++; throw new Error('WSL must not be invoked by the portable build'); }
  };
}

test('Windows portable provisioning imports the bundled ISO without WSL', async () => {
  const root = tmp();
  const bundled = path.join(root, 'bundled');
  await writeIsoBundle(bundled);
  const wsl = forbiddenWsl();
  const p = new OsProvisioner(path.join(root, 'user-data'), {
    platform: 'win32',
    projectRoot,
    bundledIsoDir: bundled,
    wslSetup: wsl,
    spawnFn: fakeSpawn([])
  });

  const result = await run(p);
  assert.equal(result.ok, true, result.error || 'bundled ISO should be imported');
  assert.equal(result.bundled, true);
  assert.equal(fs.existsSync(p.dirs.isoPath), true);
  assert.equal(wsl.calls, 0, 'Windows portable provisioning must never call WSL');
});

test('Windows portable provisioning fails clearly when its bundled ISO is missing and never falls back to WSL', async () => {
  const root = tmp();
  const wsl = forbiddenWsl();
  const p = new OsProvisioner(path.join(root, 'user-data'), {
    platform: 'win32',
    projectRoot,
    bundledIsoDir: path.join(root, 'missing-bundle'),
    wslSetup: wsl,
    spawnFn: fakeSpawn([])
  });

  const result = await run(p);
  assert.equal(result.ok, false);
  assert.match(result.error, /ISO|Setup/i);
  assert.equal(wsl.calls, 0);
});

test('Windows portable provisioning rejects a corrupt bundled ISO without invoking WSL', async () => {
  const root = tmp();
  const bundled = path.join(root, 'bundled');
  const iso = await writeIsoBundle(bundled);
  fs.writeFileSync(iso + '.sha256', '0'.repeat(64) + '\n');
  const wsl = forbiddenWsl();
  const p = new OsProvisioner(path.join(root, 'user-data'), {
    platform: 'win32',
    projectRoot,
    bundledIsoDir: bundled,
    wslSetup: wsl,
    spawnFn: fakeSpawn([])
  });

  const result = await run(p);
  assert.equal(result.ok, false);
  assert.match(result.error, /SHA256|체크섬|무결성/i);
  assert.equal(wsl.calls, 0);
});

test('valid Linux-host ISO is reused; ISO without SHA256 is rebuilt', async () => {
  const root = tmp();
  const seen = [];
  await run(provisioner(root, seen));
  const reused = await run(provisioner(root, seen));
  assert.equal(reused.reused, true);
  assert.equal(seen.length, 1);

  fs.unlinkSync(path.join(root, 'os', 'iso', 'T-T-OS-x64.iso.sha256'));
  const rebuilt = await run(provisioner(root, seen));
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.reused, false);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].cmd, 'bash');
});

test('failed Linux-host ISO build reports an error and a retry succeeds', async () => {
  const root = tmp();
  const seen = [];
  const first = provisioner(root, seen, { exit: 100 });
  const failed = await run(first);
  assert.equal(failed.ok, false);
  assert.equal(first.state.phase, 'error');

  const retry = await run(provisioner(root, seen), { forceRetry: true });
  assert.equal(retry.ok, true);
  assert.equal(seen.length, 2);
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
  assert.match(builder, /persistent ignore_uuid/);
  assert.match(builder, /tt-os-home-persistence\.service/);
  assert.match(persistence, /writable\|casper-rw/);
  assert.match(persistence, /findmnt -rn -o SOURCE,TARGET/);
  assert.match(persistenceUnit, /Before=lightdm\.service display-manager\.service/);
  assert.match(persistenceCheck, /writable\|casper-rw/);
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
  assert.match(builder, /cp -a "\$APP_STAGE" "\$ROOTFS\/opt\/tt-os"/);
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
  assert.doesNotMatch(persistence, /mkfs|parted|wipefs|\/dev\/vda|\/dev\/sda/);
  assert.match(persistence, /findmnt -rn -o SOURCE,TARGET/);
  assert.doesNotMatch(persistence, /mkfs|parted|wipefs|\\/dev\\/vda|\\/dev\\/sda/);
  assert.match(persistenceUnit, /Before=lightdm\.service display-manager\.service/);
});
