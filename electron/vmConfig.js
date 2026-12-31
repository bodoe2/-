const os = require('os');
const path = require('path');
const fs = require('fs');

function getLocalVmRootDir(fallbackRootDir = '') {
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localApp, 'T-T');
  }
  return fallbackRootDir || path.join(os.homedir(), '.local', 'share', 'T-T');
}

function getVmDirs(ttRootDir) {
  const vmRoot = path.join(ttRootDir, 'vm');
  const disks = path.join(vmRoot, 'disks');
  const snapshots = path.join(disks, 'snapshots');
  const iso = path.join(vmRoot, 'iso');
  const backups = path.join(vmRoot, 'backups');
  const configDir = path.join(vmRoot, 'config');
  const logs = path.join(ttRootDir, 'logs');
  return {
    root: ttRootDir,
    vmRoot,
    disks,
    defaultDiskPath: path.join(disks, 'tt-windows.qcow2'),
    snapshots,
    iso,
    defaultIsoPath: path.join(iso, 'Windows11.iso'),
    backups,
    configDir,
    configFile: path.join(configDir, 'vm-config.json'),
    logs,
    logFile: path.join(logs, 'qemu.log')
  };
}

function ensureVmDirs(ttRootDir) {
  const dirs = getVmDirs(ttRootDir);
  [dirs.root, dirs.vmRoot, dirs.disks, dirs.snapshots, dirs.iso, dirs.backups, dirs.configDir, dirs.logs].forEach(d => {
    fs.mkdirSync(d, { recursive: true });
  });
  return dirs;
}

/**
 * If a previous T-T version stored the QCOW2 disk under %APPDATA%\T-T\vm,
 * keep using it safely rather than creating a blank disk and hiding user data.
 */
function findLegacyDiskPath(legacyAppDataRoot = '') {
  if (!legacyAppDataRoot) return '';
  const legacyDisk = path.join(legacyAppDataRoot, 'vm', 'disks', 'tt-windows.qcow2');
  try {
    if (fs.existsSync(legacyDisk)) return legacyDisk;
  } catch {}
  return '';
}

function getHostSpecs() {
  const cpuCount = Math.max(1, (os.cpus() || []).length || 1);
  const totalRamMb = Math.max(1024, Math.floor(os.totalmem() / (1024 * 1024)));
  const freeRamMb = Math.max(512, Math.floor(os.freemem() / (1024 * 1024)));
  return {
    platform: process.platform,
    arch: process.arch,
    cpuCount,
    totalRamMb,
    freeRamMb,
    hostname: os.hostname()
  };
}

/**
 * Recommends safe VM CPU/RAM/disk values while ALWAYS reserving resources
 * so host Windows stays responsive.
 */
function recommendVmResources(host = getHostSpecs()) {
  const cpuCount = Math.max(1, Number(host.cpuCount) || 1);
  const totalRamMb = Math.max(1024, Number(host.totalRamMb) || 4096);

  const vmCores = cpuCount >= 4
    ? Math.max(2, Math.min(8, cpuCount - 2))
    : Math.max(1, Math.floor(cpuCount / 2));

  const rawRam = totalRamMb >= 8192
    ? Math.min(16384, totalRamMb - 4096, Math.floor(totalRamMb * 0.6))
    : Math.floor(totalRamMb * 0.5);
  const vmRamMb = Math.max(2048, Math.floor(rawRam / 512) * 512);

  return {
    cpuCores: vmCores,
    memoryMb: vmRamMb,
    diskSizeGb: 64,
    accel: process.platform === 'win32' ? 'whpx' : 'tcg',
    networkEnabled: true,
    clipboardSharing: false,
    sharedFolderEnabled: false,
    sharedFolderPath: '',
    diskInterface: 'virtio',
    qmpPort: 4444,
    vncPort: 5901,
    displayMode: 'embedded',
    displayProfile: 'balanced',
    colorDepth: 32,
    maxFps: 30,
    preferCompressed: true,
    vga: 'virtio',
    installState: 'none', // none | installing | installed
    osInstalled: false,
    installedAt: '',
    diskBootVerified: false,
    lastDiskBootVerifiedAt: ''
  };
}

function validateVmConfig(rawCfg = {}, host = getHostSpecs(), defaultDiskPath = '') {
  const rec = recommendVmResources(host);
  const maxSafeCores = Math.max(1, host.cpuCount - (host.cpuCount >= 4 ? 2 : 1));
  const maxSafeRamMb = Math.max(2048, Math.floor((host.totalRamMb - Math.min(4096, Math.floor(host.totalRamMb * 0.35))) / 512) * 512);

  const cpuCores = Math.max(1, Math.min(maxSafeCores, Math.round(Number(rawCfg.cpuCores) || rec.cpuCores)));
  const memoryMb = Math.max(1024, Math.min(maxSafeRamMb, Math.round((Number(rawCfg.memoryMb) || rec.memoryMb) / 256) * 256));
  const diskSizeGb = Math.max(20, Math.min(512, Math.round(Number(rawCfg.diskSizeGb) || rec.diskSizeGb)));
  const accel = ['whpx', 'tcg', 'auto'].includes(rawCfg.accel) ? rawCfg.accel : 'auto';
  const qmpPort = Math.max(1025, Math.min(65535, Math.round(Number(rawCfg.qmpPort) || 4444)));
  const vncPort = Math.max(5900, Math.min(5999, Math.round(Number(rawCfg.vncPort) || 5901)));
  const displayMode = rawCfg.displayMode === 'external' ? 'external' : 'embedded';
  const displayProfile = ['high', 'balanced', 'low'].includes(rawCfg.displayProfile) ? rawCfg.displayProfile : 'balanced';
  const colorDepth = Number(rawCfg.colorDepth) === 16 ? 16 : (displayProfile === 'low' && rawCfg.colorDepth === undefined ? 16 : 32);
  const defaultFps = displayProfile === 'high' ? 60 : (displayProfile === 'low' ? 15 : 30);
  const maxFps = Math.max(10, Math.min(60, Math.round(Number(rawCfg.maxFps) || defaultFps)));
  const preferCompressed = rawCfg.preferCompressed !== false;
  const vga = ['virtio', 'std', 'qxl'].includes(rawCfg.vga) ? rawCfg.vga : 'virtio';
  const diskInterface = ['virtio', 'ide', 'sata'].includes(rawCfg.diskInterface) ? rawCfg.diskInterface : 'virtio';

  const osInstalled = Boolean(rawCfg.osInstalled);
  let installState = ['none', 'installing', 'installed'].includes(rawCfg.installState)
    ? rawCfg.installState
    : (osInstalled ? 'installed' : 'none');
  if (osInstalled && installState !== 'installed') installState = 'installed';
  if (!osInstalled && installState === 'installed') installState = 'none';

  return {
    qemuPath: typeof rawCfg.qemuPath === 'string' ? rawCfg.qemuPath.trim() : '',
    qemuImgPath: typeof rawCfg.qemuImgPath === 'string' ? rawCfg.qemuImgPath.trim() : '',
    diskPath: (typeof rawCfg.diskPath === 'string' && rawCfg.diskPath.trim()) ? rawCfg.diskPath.trim() : defaultDiskPath,
    isoPath: typeof rawCfg.isoPath === 'string' ? rawCfg.isoPath.trim() : '',
    cpuCores,
    memoryMb,
    diskSizeGb,
    accel,
    diskInterface,
    qmpPort,
    vncPort,
    displayMode,
    displayProfile,
    colorDepth,
    maxFps,
    preferCompressed,
    vga,
    installState,
    osInstalled,
    installedAt: typeof rawCfg.installedAt === 'string' ? rawCfg.installedAt : '',
    diskBootVerified: Boolean(rawCfg.diskBootVerified),
    lastDiskBootVerifiedAt: typeof rawCfg.lastDiskBootVerifiedAt === 'string' ? rawCfg.lastDiskBootVerifiedAt : '',
    networkEnabled: rawCfg.networkEnabled !== false,
    clipboardSharing: Boolean(rawCfg.clipboardSharing),
    sharedFolderEnabled: Boolean(rawCfg.sharedFolderEnabled) && Boolean(rawCfg.sharedFolderPath),
    sharedFolderPath: (Boolean(rawCfg.sharedFolderEnabled) && typeof rawCfg.sharedFolderPath === 'string')
      ? rawCfg.sharedFolderPath.trim()
      : ''
  };
}

function loadVmConfig(ttRootDir, { legacyAppDataRoot = '' } = {}) {
  const dirs = ensureVmDirs(ttRootDir);
  const host = getHostSpecs();
  let parsed = {};
  if (fs.existsSync(dirs.configFile)) {
    try { parsed = JSON.parse(fs.readFileSync(dirs.configFile, 'utf8')); } catch {}
  } else if (legacyAppDataRoot) {
    const legacyCfgFile = path.join(legacyAppDataRoot, 'vm', 'config', 'vm-config.json');
    if (fs.existsSync(legacyCfgFile)) {
      try { parsed = JSON.parse(fs.readFileSync(legacyCfgFile, 'utf8')); } catch {}
    }
  }
  const effectiveDefaultDisk = (!fs.existsSync(dirs.defaultDiskPath) && legacyAppDataRoot)
    ? (findLegacyDiskPath(legacyAppDataRoot) || dirs.defaultDiskPath)
    : dirs.defaultDiskPath;
  return validateVmConfig(parsed, host, effectiveDefaultDisk);
}

function saveVmConfig(ttRootDir, partial, opts = {}) {
  const dirs = ensureVmDirs(ttRootDir);
  const current = loadVmConfig(ttRootDir, opts);
  const merged = validateVmConfig({ ...current, ...(partial || {}) }, getHostSpecs(), current.diskPath || dirs.defaultDiskPath);
  fs.writeFileSync(dirs.configFile, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

module.exports = {
  getLocalVmRootDir,
  getVmDirs,
  ensureVmDirs,
  findLegacyDiskPath,
  getHostSpecs,
  recommendVmResources,
  validateVmConfig,
  loadVmConfig,
  saveVmConfig
};
