const path = require('path');
const fs = require('fs');
const { app } = require('electron');

const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{1,40}$/;

function getLegacyRootDir() {
  return path.join(app.getPath('appData'), 'MY LITTLE OS');
}

function getRootDir() {
  return path.join(app.getPath('appData'), 'T-T');
}

function getPaths() {
  const root = getRootDir();
  return {
    root,
    legacyRoot: getLegacyRootDir(),
    database: path.join(root, 'database'),
    dbFile: path.join(root, 'database', 'tt.sqlite'),
    legacyDbFile: path.join(root, 'database', 'mlos.sqlite'),
    apps: path.join(root, 'apps'),
    appData: path.join(root, 'app-data'),
    userFiles: path.join(root, 'user-files'),
    downloads: app.getPath('downloads'),
    desktop: resolveRealDesktopDir(process.env, () => app.getPath('desktop')).path,
    browserProfile: path.join(root, 'browser-profile'),
    backups: path.join(root, 'backups'),
    logs: path.join(root, 'logs'),
    logFile: path.join(root, 'logs', 'app.log')
  };
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else if (!fs.existsSync(d)) fs.copyFileSync(s, d);
  }
}

function migrateLegacyDataIfNeeded(p) {
  try {
    const legacy = p.legacyRoot;
    if (fs.existsSync(legacy) && legacy !== p.root) {
      const hasNewDb = fs.existsSync(p.dbFile);
      if (!hasNewDb) {
        copyDirRecursive(legacy, p.root);
      }
    }
    if (!fs.existsSync(p.dbFile) && fs.existsSync(p.legacyDbFile)) {
      fs.mkdirSync(p.database, { recursive: true });
      fs.copyFileSync(p.legacyDbFile, p.dbFile);
    }
  } catch {}
}

function ensureDirectories() {
  const p = getPaths();
  migrateLegacyDataIfNeeded(p);
  [
    p.root, p.database, p.apps, p.appData,
    p.userFiles, p.downloads, p.browserProfile, p.backups, p.logs
  ].forEach(dir => fs.mkdirSync(dir, { recursive: true }));
  return p;
}

function assertSafeAppId(appId) {
  if (typeof appId !== 'string' || !APP_ID_RE.test(appId)) {
    throw new Error(`유효하지 않은 앱 ID입니다: ${String(appId)}`);
  }
  return appId;
}

function resolveInside(rootDir, relativeName) {
  if (typeof relativeName !== 'string' || relativeName.includes('\0')) {
    throw new Error('유효하지 않은 경로입니다.');
  }
  const root = path.resolve(rootDir);
  const target = path.resolve(root, relativeName);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('허용된 경로 밖으로 접근할 수 없습니다.');
  }
  return target;
}

function sanitizeFileName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('파일 이름이 비어 있습니다.');
  const base = path.basename(name.trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  if (!base || base === '.' || base === '..') throw new Error('유효하지 않은 파일 이름입니다.');
  return base;
}

function appendLog(level, message) {
  try {
    const p = ensureDirectories();
    fs.appendFileSync(p.logFile, `[${new Date().toISOString()}] [${level}] ${message}\n`, 'utf8');
  } catch {}
}

function getDirSizeBytes(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) total += getDirSizeBytes(full);
    else total += fs.statSync(full).size;
  }
  return total;
}


function isProtectedSystemPath(targetPath) {
  const norm = path.resolve(String(targetPath || '')).toLowerCase();
  const winDir = (process.env.WINDIR || 'C:\\Windows').toLowerCase();
  const prog = (process.env.PROGRAMFILES || 'C:\\Program Files').toLowerCase();
  const prog86 = (process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)').toLowerCase();
  return [winDir, prog, prog86, 'c:\\'].some(s => norm === s || norm.startsWith(s + path.sep));
}


function resolveRealDesktopDir(env = process.env, knownFolderGetter = null) {
  const candidates = [];
  if (typeof knownFolderGetter === 'function') {
    try {
      const kf = knownFolderGetter();
      if (kf) candidates.push({ path: kf, source: 'known-folder' });
    } catch {}
  }
  for (const key of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
    if (env[key]) candidates.push({ path: path.join(env[key], 'Desktop'), source: key });
  }
  if (env.USERPROFILE) candidates.push({ path: path.join(env.USERPROFILE, 'Desktop'), source: 'USERPROFILE' });
  if (env.HOME) candidates.push({ path: path.join(env.HOME, 'Desktop'), source: 'HOME' });
  for (const c of candidates) {
    try {
      if (c.path && fs.existsSync(c.path) && fs.statSync(c.path).isDirectory()) {
        return c;
      }
    } catch {}
  }
  return candidates[0] || { path: path.join(env.USERPROFILE || env.HOME || '.', 'Desktop'), source: 'fallback' };
}

module.exports = {
  resolveRealDesktopDir,
  isProtectedSystemPath,
  APP_ID_RE,
  getRootDir,
  getLegacyRootDir,
  getPaths,
  ensureDirectories,
  assertSafeAppId,
  resolveInside,
  sanitizeFileName,
  appendLog,
  getDirSizeBytes,
  copyDirRecursive
};
