const { app, BrowserWindow, ipcMain, protocol, net, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { execFile } = require('child_process');
const { ensureDirectories, assertSafeAppId, resolveInside, sanitizeFileName, appendLog } = require('./storage');
const { TTDatabase } = require('./database');
const { AppStoreManager } = require('./appStore');
const { BackupManager } = require('./backupManager');
const { BrowserManager } = require('./browserManager');
const winBridge = require('./windowsBridge');
const explorerFs = require('./explorerFs');
const { VmManager } = require('./vmManager');
const { getLocalVmRootDir } = require('./vmConfig');
const { OFFICIAL_MS_DOWNLOAD_PAGE, validateIsoFile } = require('./isoManager');
const { OsProvisioner } = require('./osProvisioner');
const { VmDisplayBridge } = require('./vmDisplayBridge');

protocol.registerSchemesAsPrivileged([
  { scheme: 'mlos-app', privileges: { standard: true, secure: true, supportFetchAPI: true } }
]);

let db = null;
let store = null;
let backups = null;
let browser = null;
let mainWin = null;
let vm = null;
let vmDisplay = null;
let osProv = null;

function assertTrustedSender(event) {
  if (!mainWin || event.sender !== mainWin.webContents) {
    throw new Error('허용되지 않은 IPC 요청 출처입니다.');
  }
}

function handleSafe(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    assertTrustedSender(event);
    return fn(event, ...args);
  });
}

function createWindow() {
  const paths = ensureDirectories();
  app.setPath('userData', paths.browserProfile);

  mainWin = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 640,
    minHeight: 480,
    title: 'T-T',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  browser = new BrowserManager(mainWin, db);
  let quittingAfterVmShutdown = false;
  mainWin.on('close', async (e) => {
    // Intercept close while VM is running so QCOW2 writes flush safely via ACPI
    if (vm && vm.proc && !quittingAfterVmShutdown) {
      e.preventDefault();
      quittingAfterVmShutdown = true;
      try { mainWin.webContents.send('vm:status', { state: 'stopping', bootProgress: 0, message: '가상 OS를 안전하게 저장하고 종료하는 중…' }); } catch {}
      try { await vm.stopGraceful(15000); } catch {}
      mainWin.destroy();
    }
  });
  mainWin.on('closed', () => { browser?.destroyAll(); });
  mainWin.loadFile(path.join(__dirname, '..', 'app', 'index.html'));
}

// Register safe internal protocol mlos-app://<appId>/<file>
function registerAppProtocol() {
  const paths = ensureDirectories();
  protocol.handle('mlos-app', (req) => {
    try {
      const u = new URL(req.url);
      const appId = assertSafeAppId(u.hostname);
      const appDir = resolveInside(paths.apps, appId);
      const rel = (u.pathname || '/index.html').replace(/^\/+/, '') || 'index.html';
      const target = resolveInside(appDir, rel);
      return net.fetch(pathToFileURL(target).toString());
    } catch (err) {
      appendLog('WARN', `Blocked mlos-app request: ${req.url} (${err.message})`);
      return new Response('Forbidden', { status: 403 });
    }
  });
}

// Settings & State
handleSafe('mlos:get-paths', () => ensureDirectories());
handleSafe('mlos:load-state', () => db.getSetting('mlos_state'));
handleSafe('mlos:save-state', (_e, jsonStr) => {
  db.setSetting('mlos_state', String(jsonStr));
  return true;
});

// Unified Virtual & Real App Files
handleSafe('files:list', () => db.listFileMeta());
handleSafe('files:list-real', (_e, area = 'downloads') => {
  const paths = ensureDirectories();
  const root = area === 'user-files' ? paths.userFiles : paths.downloads;
  if (!fs.existsSync(root)) return [];
  const items = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, ent.name);
    let st = { size: 0, mtime: new Date() };
    try { st = fs.statSync(full); } catch {}
    items.push({
      name: ent.name,
      path: full,
      area,
      isDirectory: ent.isDirectory(),
      kind: ent.isDirectory() ? 'folder' : winBridge.classifyFileKind(full),
      sizeBytes: st.size,
      modifiedAt: st.mtime.toISOString()
    });
  }
  return items.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
});
handleSafe('files:write', (_e, { key, content, isImageDataUrl }) => {
  const safeName = sanitizeFileName(key);
  const paths = ensureDirectories();
  const fp = resolveInside(paths.userFiles, safeName);
  if (isImageDataUrl && typeof content === 'string' && content.startsWith('data:image/')) {
    const buf = Buffer.from(content.split(',')[1] || '', 'base64');
    fs.writeFileSync(fp, buf);
    db.upsertFileMeta({ file_key: safeName, storage_type: 'image', file_path: fp, mime_type: 'image/png', size_bytes: buf.length });
  } else {
    const buf = Buffer.from(String(content ?? ''), 'utf8');
    fs.writeFileSync(fp, buf);
    db.upsertFileMeta({ file_key: safeName, storage_type: 'text', file_path: fp, mime_type: 'text/plain', size_bytes: buf.length });
  }
  return { key: safeName, path: fp };
});
handleSafe('files:rename', (_e, { oldKey, newKey }) => {
  const paths = ensureDirectories();
  const oldSafe = sanitizeFileName(oldKey);
  const newSafe = sanitizeFileName(newKey);
  const oldPath = resolveInside(paths.userFiles, oldSafe);
  const newPath = resolveInside(paths.userFiles, newSafe);
  if (fs.existsSync(oldPath)) fs.renameSync(oldPath, newPath);
  const size = fs.existsSync(newPath) ? fs.statSync(newPath).size : 0;
  db.renameFileMeta(oldSafe, newSafe, newPath, size);
  return { oldKey: oldSafe, newKey: newSafe };
});
handleSafe('files:delete', (_e, key) => {
  const safeName = sanitizeFileName(key);
  const fp = resolveInside(ensureDirectories().userFiles, safeName);
  if (fs.existsSync(fp)) fs.rmSync(fp, { force: true });
  db.deleteFileMeta(safeName);
  return true;
});
handleSafe('files:reveal', (_e, { area, name }) => {
  const paths = ensureDirectories();
  const root = area === 'user-files' ? paths.userFiles : paths.downloads;
  const target = resolveInside(root, sanitizeFileName(name));
  if (fs.existsSync(target)) { shell.showItemInFolder(target); return true; }
  return false;
});

// Downloads IPC
handleSafe('downloads:list', () => browser.listDownloads());
handleSafe('downloads:pause', (_e, id) => browser.pauseDownload(id));
handleSafe('downloads:resume', (_e, id) => browser.resumeDownload(id));
handleSafe('downloads:cancel', (_e, id) => browser.cancelDownload(id));
handleSafe('downloads:delete', (_e, id) => browser.deleteDownload(id));
handleSafe('downloads:open-folder', () => browser.openDownloadsFolder());

// Windows Integration IPC (strictly allowlisted, confirmed execution)
handleSafe('win:list-programs', () => winBridge.listInstalledPrograms());
handleSafe('win:read-shortcut', (_e, lnkPath) => winBridge.resolveShortcutLink(lnkPath));
handleSafe('win:launch-program', (_e, { targetPath, confirmed }) => winBridge.launchProgram(targetPath, Boolean(confirmed)));
handleSafe('win:get-running', () => winBridge.getRunningProcessNames());
handleSafe('win:list-shortcuts', () => db.listWindowsShortcuts());
handleSafe('win:save-shortcut', (_e, sc) => { db.saveWindowsShortcut(sc); return true; });
handleSafe('win:delete-shortcut', (_e, id) => { db.deleteWindowsShortcut(id); return true; });

// Desktop Groups & File Associations IPC
handleSafe('desktop:list-groups', () => db.listDesktopGroups());
handleSafe('desktop:save-group', (_e, g) => { db.saveDesktopGroup(g); return true; });
handleSafe('desktop:delete-group', (_e, id) => { db.deleteDesktopGroup(id); return true; });
handleSafe('desktop:list-associations', () => db.listAssociations());
handleSafe('desktop:set-association', (_e, { ext, appId, displayName }) => { db.setAssociation(ext, appId, displayName); return true; });

// Media Player IPC
handleSafe('media:list-playlists', () => db.listPlaylists());
handleSafe('media:save-playlist', (_e, pl) => { db.savePlaylist(pl); return true; });
handleSafe('media:delete-playlist', (_e, id) => { db.deletePlaylist(id); return true; });
handleSafe('media:get-state', () => db.getMediaState());
handleSafe('media:save-state', (_e, st) => { db.saveMediaState(st); return true; });
handleSafe('media:pick-files', async () => {
  const res = await dialog.showOpenDialog(mainWin, {
    title: 'T-T 미디어 파일 선택',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '미디어 파일', extensions: ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac', 'mp4', 'webm', 'mov'] },
      { name: '오디오', extensions: ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac'] },
      { name: '동영상', extensions: ['mp4', 'webm', 'mov'] }
    ]
  });
  if (res.canceled) return [];
  return res.filePaths.map(fp => ({
    name: path.basename(fp),
    path: fp,
    url: pathToFileURL(fp).toString(),
    kind: winBridge.classifyFileKind(fp)
  }));
});


// Native window fullscreen support for Media Player video fullscreen
let prevWinBounds = null;
handleSafe('window:set-fullscreen', (_e, flag) => {
  if (!mainWin) return false;
  const want = Boolean(flag);
  if (want && !mainWin.isFullScreen()) {
    prevWinBounds = mainWin.getBounds();
    mainWin.setFullScreen(true);
  } else if (!want && mainWin.isFullScreen()) {
    mainWin.setFullScreen(false);
    if (prevWinBounds) {
      mainWin.setBounds(prevWinBounds);
      prevWinBounds = null;
    }
  }
  return mainWin.isFullScreen();
});
handleSafe('window:is-fullscreen', () => Boolean(mainWin && mainWin.isFullScreen()));


// Real Downloads disk operations (rename, delete, open, safe ZIP extract)
handleSafe('files:rename-real', (_e, { area, oldName, newName }) => {
  const paths = ensureDirectories();
  const root = area === 'user-files' ? paths.userFiles : paths.downloads;
  const oldSafe = sanitizeFileName(oldName);
  const newSafe = sanitizeFileName(newName);
  const oldPath = resolveInside(root, oldSafe);
  const newPath = resolveInside(root, newSafe);
  if (!fs.existsSync(oldPath)) throw new Error('원본 파일을 찾을 수 없습니다.');
  if (fs.existsSync(newPath)) throw new Error('같은 이름의 파일이 이미 있습니다.');
  fs.renameSync(oldPath, newPath);
  return { ok: true, oldName: oldSafe, newName: newSafe, path: newPath };
});

handleSafe('files:delete-real', (_e, { area, name }) => {
  const paths = ensureDirectories();
  const root = area === 'user-files' ? paths.userFiles : paths.downloads;
  const safe = sanitizeFileName(name);
  const target = resolveInside(root, safe);
  if (!fs.existsSync(target)) return { ok: false, error: '파일이 존재하지 않습니다.' };
  fs.rmSync(target, { recursive: true, force: true });
  return { ok: true, name: safe };
});

handleSafe('files:open-real', async (_e, { area, name, confirmed }) => {
  const paths = ensureDirectories();
  const root = area === 'user-files' ? paths.userFiles : paths.downloads;
  const safe = sanitizeFileName(name);
  const target = resolveInside(root, safe);
  if (!fs.existsSync(target)) return { ok: false, error: '파일을 찾을 수 없습니다.' };
  const ext = path.extname(target).toLowerCase();
  if (ext === '.rar') {
    return { ok: false, error: 'RAR 압축 해제는 별도 압축 프로그램(예: 7-Zip/반디집)이 필요합니다.' };
  }
  if (ext === '.exe' || ext === '.msi') {
    return winBridge.launchProgram(target, Boolean(confirmed));
  }
  const err = await shell.openPath(target);
  return err ? { ok: false, error: err } : { ok: true, path: target };
});

handleSafe('files:extract-zip', (_e, { area, name }) => {
  const paths = ensureDirectories();
  const root = area === 'user-files' ? paths.userFiles : paths.downloads;
  const safe = sanitizeFileName(name);
  const zipPath = resolveInside(root, safe);
  if (!fs.existsSync(zipPath)) return Promise.resolve({ ok: false, error: 'ZIP 파일을 찾을 수 없습니다.' });
  const ext = path.extname(zipPath).toLowerCase();
  if (ext === '.rar') {
    return Promise.resolve({ ok: false, error: 'RAR 압축 해제는 별도 압축 프로그램이 필요합니다.' });
  }
  if (ext !== '.zip') {
    return Promise.resolve({ ok: false, error: '.zip 파일만 압축 해제할 수 있습니다.' });
  }
  const outName = path.basename(safe, '.zip');
  const outDir = resolveInside(root, sanitizeFileName(outName));
  if (process.platform === 'win32') {
    const psQuote = s => "'" + String(s).replace(/'/g, "''") + "'";
    const script = `Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath ${psQuote(outDir)} -Force`;
    return new Promise(resolve => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 60000 }, (err) => {
        if (err) return resolve({ ok: false, error: err.message });
        resolve({ ok: true, outDir });
      });
    });
  }
  return new Promise(resolve => {
    execFile('unzip', ['-o', zipPath, '-d', outDir], { timeout: 60000 }, (err) => {
      if (err) return resolve({ ok: false, error: err.message });
      resolve({ ok: true, outDir });
    });
  });
});

handleSafe('downloads:reveal', (_e, id) => browser.revealDownload(id));
handleSafe('downloads:open', (_e, { id, confirmed }) => browser.openDownload(id, Boolean(confirmed), winBridge));

handleSafe('win:pick-exe', async () => {
  const res = await dialog.showOpenDialog(mainWin, {
    title: 'Windows 실행 파일(.exe) 선택',
    properties: ['openFile'],
    filters: [{ name: '실행 파일', extensions: ['exe', 'lnk'] }]
  });
  if (res.canceled || !res.filePaths.length) return null;
  const fp = res.filePaths[0];
  return {
    shortcut_id: 'wsc_' + Date.now(),
    label: path.basename(fp, path.extname(fp)),
    target_path: fp,
    icon_hint: 'app',
    is_on_desktop: 1
  };
});


// Real Desktop folder management IPC (safe, non-destructive to installed apps)
const { isProtectedSystemPath } = require('./storage');
handleSafe('desktop:mkdir-fs', (_e, { name }) => {
  const paths = ensureDirectories();
  const safe = sanitizeFileName(name || '새 폴더');
  let folderName = safe;
  let i = 1;
  let target = resolveInside(paths.desktop, folderName);
  while (fs.existsSync(target)) {
    folderName = `${safe} (${i++})`;
    target = resolveInside(paths.desktop, folderName);
  }
  fs.mkdirSync(target, { recursive: false });
  notifyDesktopFsChanged('rename', folderName);
  return { ok: true, name: folderName, path: target };
});

handleSafe('desktop:rename-fs', (_e, { oldName, newName }) => {
  const paths = ensureDirectories();
  const oldP = resolveInside(paths.desktop, sanitizeFileName(oldName));
  const newP = resolveInside(paths.desktop, sanitizeFileName(newName));
  if (isProtectedSystemPath(oldP) || isProtectedSystemPath(newP)) throw new Error('시스템 폴더는 변경할 수 없습니다.');
  if (!fs.existsSync(oldP)) return { ok: false, error: '원본 폴더가 없습니다.' };
  if (fs.existsSync(newP)) return { ok: false, error: '같은 이름이 이미 존재합니다.' };
  explorerFs.renameOrMoveSync(oldP, newP);
  notifyDesktopFsChanged('rename', path.basename(newP));
  return { ok: true, name: path.basename(newP), path: newP };
});

handleSafe('desktop:delete-fs', (_e, { name }) => {
  const paths = ensureDirectories();
  const target = resolveInside(paths.desktop, sanitizeFileName(name));
  if (isProtectedSystemPath(target)) throw new Error('시스템 폴더는 삭제할 수 없습니다.');
  if (!fs.existsSync(target)) return { ok: false, error: '대상이 존재하지 않습니다.' };
  fs.rmSync(target, { recursive: true, force: true });
  notifyDesktopFsChanged('rename', path.basename(target));
  return { ok: true };
});

function notifyDesktopFsChanged(eventType = 'change', filename = '') {
  try {
    mainWin?.webContents.send('desktop:fs-changed', { eventType, filename: filename || '' });
  } catch {}
}

handleSafe('desktop:get-path', () => ensureDirectories().desktop);

handleSafe('desktop:list-fs', () => {
  const paths = ensureDirectories();
  if (!paths.desktop || !fs.existsSync(paths.desktop)) return [];
  const entries = fs.readdirSync(paths.desktop, { withFileTypes: true }).map(ent => {
    const full = path.join(paths.desktop, ent.name);
    let sizeBytes = 0;
    let modifiedAt = '';
    try {
      const st = fs.lstatSync(full);
      sizeBytes = ent.isDirectory() ? 0 : st.size;
      modifiedAt = st.mtime.toISOString();
    } catch {}
    return {
      name: ent.name,
      path: full,
      parent: paths.desktop,
      isDirectory: ent.isDirectory(),
      isShortcut: explorerFs.isShortcutFile(ent.name),
      kind: ent.isDirectory() ? 'folder' : winBridge.classifyFileKind(ent.name),
      sizeBytes,
      modifiedAt
    };
  });
  return explorerFs.dedupeEntriesByPath(entries);
});

handleSafe('downloads:get-dir', () => browser.getDownloadDir());
handleSafe('downloads:pick-dir', async () => {
  const res = await dialog.showOpenDialog(mainWin, {
    title: '기본 다운로드 폴더 선택',
    properties: ['openDirectory', 'createDirectory']
  });
  if (res.canceled || !res.filePaths.length) return null;
  return browser.setDownloadDir(res.filePaths[0]);
});


// Exact path-based Windows Explorer filesystem IPC
function getExplorerRoots() {
  const paths = ensureDirectories();
  const safeGet = (k) => { try { return app.getPath(k); } catch { return ''; } };
  return {
    home: safeGet('home'),
    desktop: paths.desktop || safeGet('desktop'),
    documents: safeGet('documents'),
    downloads: browser ? browser.getDownloadDir() : (safeGet('downloads') || paths.downloads),
    pictures: safeGet('pictures'),
    music: safeGet('music'),
    videos: safeGet('videos'),
    userFiles: paths.userFiles
  };
}
function getAllowedRootList() {
  return Object.values(getExplorerRoots()).filter(Boolean);
}

handleSafe('explorer:get-roots', () => getExplorerRoots());
handleSafe('explorer:list-dir', (_e, dirPath) =>
  explorerFs.listDirectoryExact(getAllowedRootList(), dirPath, winBridge.classifyFileKind)
);
handleSafe('explorer:mkdir-unique', (_e, { parentDir, baseName }) => {
  const res = explorerFs.createFolderUnique(getAllowedRootList(), parentDir, baseName || '새 폴더');
  notifyDesktopFsChanged('rename', res.name || '');
  return res;
});
handleSafe('explorer:rename-exact', (_e, { itemPath, newName }) => {
  const res = explorerFs.renameExact(getAllowedRootList(), itemPath, newName);
  notifyDesktopFsChanged('rename', res.name || '');
  return res;
});
handleSafe('explorer:move-shortcut', (_e, { lnkPath, destParentDir }) => {
  const res = explorerFs.moveShortcutOnly(getAllowedRootList(), lnkPath, destParentDir);
  notifyDesktopFsChanged('rename', res.name || '');
  return res;
});
handleSafe('explorer:move-exact', (_e, { srcPath, destParentDir }) => {
  const res = explorerFs.moveWithAutoNumber(getAllowedRootList(), srcPath, destParentDir);
  notifyDesktopFsChanged('rename', res.name || '');
  return res;
});
handleSafe('explorer:move-virtual-to-path', (_e, payload) => {
  const { name, content, isImageDataUrl, existingPath, isDirectory, destParentDir } = payload || {};
  const roots = getExplorerRoots();
  // Try locating existing file in userFiles automatically if existingPath wasn't passed
  let resolvedExisting = existingPath || null;
  if (!resolvedExisting && name && roots.userFiles) {
    const candidate = path.join(roots.userFiles, explorerFs.sanitizeBaseName(name));
    if (fs.existsSync(candidate)) resolvedExisting = candidate;
  }
  const targetDir = destParentDir || roots.desktop;
  const res = explorerFs.writeOrMoveVirtualToDir(
    getAllowedRootList(),
    { name, content, isImageDataUrl, existingPath: resolvedExisting, isDirectory },
    targetDir
  );
  notifyDesktopFsChanged('rename', res.name || '');
  return res;
});
handleSafe('explorer:copy-exact', (_e, { srcPath, destParentDir }) => {
  const res = explorerFs.copyWithAutoNumber(getAllowedRootList(), srcPath, destParentDir);
  notifyDesktopFsChanged('rename', res.name || '');
  return res;
});
handleSafe('explorer:delete-exact', (_e, itemPath) => {
  const res = explorerFs.deleteExact(getAllowedRootList(), itemPath);
  notifyDesktopFsChanged('rename', '');
  return res;
});
handleSafe('explorer:trash-item', async (_e, itemPath) => {
  const allowed = getAllowedRootList();
  const target = explorerFs.assertAllowedPath(allowed, itemPath);
  if (!fs.existsSync(target)) return { ok: false, error: '항목이 존재하지 않습니다.' };
  const isRoot = allowed.some(r => r && explorerFs.isSamePath(r, target));
  if (isRoot) throw new Error('기본 시스템 폴더는 휴지통으로 이동할 수 없습니다.');
  await shell.trashItem(target);
  notifyDesktopFsChanged('rename', path.basename(target));
  return { ok: true, trashedPath: target };
});
handleSafe('explorer:import-external', (_e, { srcPaths, destParentDir }) => {
  const res = explorerFs.importExternalFiles(getAllowedRootList(), srcPaths, destParentDir);
  if (res.results && res.results.length) notifyDesktopFsChanged('rename', '');
  return res;
});


handleSafe('explorer:get-properties', (_e, itemPath) =>
  explorerFs.getProperties(getAllowedRootList(), itemPath, winBridge.classifyFileKind)
);
handleSafe('explorer:batch-move', (_e, { srcPaths, destParentDir }) =>
  explorerFs.batchMove(getAllowedRootList(), srcPaths, destParentDir)
);
handleSafe('explorer:batch-copy', (_e, { srcPaths, destParentDir }) =>
  explorerFs.batchCopy(getAllowedRootList(), srcPaths, destParentDir)
);
handleSafe('explorer:batch-delete', (_e, itemPaths) =>
  explorerFs.batchDelete(getAllowedRootList(), itemPaths)
);
handleSafe('explorer:open-item', async (_e, { itemPath, confirmed }) => {
  const target = explorerFs.assertAllowedPath(getAllowedRootList(), itemPath);
  if (!fs.existsSync(target)) return { ok: false, error: '파일을 찾을 수 없습니다.' };
  const ext = path.extname(target).toLowerCase();
  if (ext === '.exe' || ext === '.msi') {
    return winBridge.launchProgram(target, Boolean(confirmed));
  }
  const err = await shell.openPath(target);
  return err ? { ok: false, error: err } : { ok: true, path: target };
});


// Native Windows EXE / MSI / LNK / file icon extraction via Electron app.getFileIcon
handleSafe('win:get-file-icon', async (_e, filePath) => {
  try {
    if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) return null;
    const img = await app.getFileIcon(filePath, { size: 'normal' });
    return img.isEmpty() ? null : img.toDataURL();
  } catch {
    return null;
  }
});

// Safe display info (read-only real screen metrics)
handleSafe('display:get-info', () => {
  const { screen } = require('electron');
  const d = screen.getPrimaryDisplay();
  return {
    width: d.size.width,
    height: d.size.height,
    scaleFactor: d.scaleFactor,
    canChangeHardwareResolution: false,
    note: '모니터 하드웨어 해상도는 Windows 디스플레이 설정에서 변경해야 합니다.'
  };
});

// Live Desktop filesystem watcher (debounced) to sync external Windows Explorer changes
let desktopWatcher = null;
function startDesktopWatcher() {
  try {
    const deskDir = ensureDirectories().desktop;
    if (!deskDir || !fs.existsSync(deskDir) || desktopWatcher) return;
    let timer = null;
    desktopWatcher = fs.watch(deskDir, { persistent: false }, (eventType, filename) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        mainWin?.webContents.send('desktop:fs-changed', { eventType, filename: filename || '' });
      }, 180);
    });
  } catch {}
}

// App Store IPC
handleSafe('store:catalog', () => store.listCatalog());
handleSafe('store:history', () => db.listHistory(60));
handleSafe('store:install', (_e, appId) => store.installOrUpdate(appId, 'install', (id, pct, msg) => {
  mainWin?.webContents.send('store:progress', { appId: id, pct, msg });
}));
handleSafe('store:update', (_e, appId) => store.installOrUpdate(appId, 'update', (id, pct, msg) => {
  mainWin?.webContents.send('store:progress', { appId: id, pct, msg });
}));
handleSafe('store:uninstall', (_e, { appId, deleteUserData }) => store.uninstall(appId, Boolean(deleteUserData)));
handleSafe('store:launch-url', (_e, appId) => store.getLaunchUrl(appId));

// App-specific settings IPC
handleSafe('app-settings:get', (_e, { appId, key }) => db.getAppSetting(assertSafeAppId(appId), String(key)));
handleSafe('app-settings:set', (_e, { appId, key, value }) => {
  db.setAppSetting(assertSafeAppId(appId), String(key), String(value));
  return true;
});

// Full Backup & Restore IPC
handleSafe('backup:create', (_e, opts) => backups.createFullBackup(opts || {}));
handleSafe('backup:list', () => backups.listBackups());
handleSafe('backup:restore', (_e, backupName) => backups.restoreFullBackup(backupName));

// WebContentsView Browser IPC
handleSafe('browser:open-tab', (_e, { tabId, url, bounds }) => browser.ensureTab(String(tabId), String(url || ''), bounds));
handleSafe('browser:show-tab', (_e, { tabId, bounds }) => browser.showTab(String(tabId), bounds));
handleSafe('browser:sync-bounds', (_e, { tabId, bounds }) => browser.syncBounds(String(tabId), bounds));
handleSafe('browser:hide-all', () => browser.hideAll());
handleSafe('browser:show-active', () => browser.showActive());
handleSafe('browser:nav', (_e, { tabId, action }) => browser.nav(String(tabId), String(action)));
handleSafe('browser:close-tab', (_e, tabId) => browser.closeTab(String(tabId)));


// Persistent QEMU/WHPX Virtual Machine IPC (isolated from host PC by default)
handleSafe('vm:probe', () => vm.probeEnvironment());
handleSafe('vm:get-config', () => vm.getConfig());
handleSafe('vm:update-config', (_e, partial) => {
  const cfg = vm.updateConfig(partial);
  if (vmDisplay && cfg.vncPort) vmDisplay.updateVncPort(cfg.vncPort);
  return cfg;
});
handleSafe('vm:get-recommendation', () => vm.getRecommendation());
let isoDownloadWin = null;
let activeIsoDownloadItem = null;

function openOfficialIsoDownloaderWindow() {
  if (!vm) return { ok: false, error: 'VM 관리자가 초기화되지 않았습니다.' };
  const isoDir = vm.dirs.iso;
  const targetPath = path.join(isoDir, 'Windows11.iso');
  const partPath = `${targetPath}.part`;
  fs.mkdirSync(isoDir, { recursive: true });

  if (isoDownloadWin && !isoDownloadWin.isDestroyed()) {
    isoDownloadWin.focus();
    return { ok: true, alreadyOpen: true, targetPath };
  }

  isoDownloadWin = new BrowserWindow({
    width: 960,
    height: 700,
    parent: mainWin || undefined,
    title: 'Microsoft 공식 Windows 11 ISO 자동 저장',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  const ses = isoDownloadWin.webContents.session;
  const onWillDownload = (_evt, item) => {
    const fileName = String(item.getFilename() || '').toLowerCase();
    if (!fileName.endsWith('.iso')) return;
    activeIsoDownloadItem = item;
    // Automatically save to %LOCALAPPDATA%\T-T\vm\iso\Windows11.iso.part (NO file save dialog!)
    item.setSavePath(partPath);
    mainWin?.webContents.send('vm:iso-progress', {
      state: 'downloading', progress: 0, receivedBytes: 0, totalBytes: item.getTotalBytes(),
      message: 'Microsoft 공식 서버에서 Windows 11 ISO를 자동 저장 중…'
    });
    item.on('updated', (_e, state) => {
      if (state === 'progressing') {
        const total = item.getTotalBytes();
        const recv = item.getReceivedBytes();
        const pct = total > 0 ? Math.min(99, Math.round((recv / total) * 100)) : 0;
        mainWin?.webContents.send('vm:iso-progress', {
          state: 'downloading', progress: pct, receivedBytes: recv, totalBytes: total, targetPath,
          message: `Windows 11 ISO 자동 다운로드 중… ${pct}%`
        });
      }
    });
    item.once('done', (_e, state) => {
      activeIsoDownloadItem = null;
      if (state === 'completed') {
        mainWin?.webContents.send('vm:iso-progress', {
          state: 'verifying', progress: 99, targetPath,
          message: '다운로드된 ISO 파일의 부팅 헤더 및 무결성을 검사하는 중…'
        });
        const check = validateIsoFile(partPath);
        if (!check.valid) {
          try { fs.unlinkSync(partPath); } catch {}
          mainWin?.webContents.send('vm:iso-progress', {
            state: 'error', progress: 0, lastError: check.reason || 'ISO 무결성 검사 실패',
            message: check.reason || 'ISO 무결성 검사 실패'
          });
          return;
        }
        try {
          if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
          fs.renameSync(partPath, targetPath);
        } catch (renErr) {
          mainWin?.webContents.send('vm:iso-progress', {
            state: 'error', progress: 0, lastError: renErr.message,
            message: `ISO 저장 오류: ${renErr.message}`
          });
          return;
        }
        vm.updateConfig({ isoPath: targetPath, installState: 'installing' });
        mainWin?.webContents.send('vm:iso-progress', {
          state: 'ready', progress: 100, targetPath, isoPath: targetPath,
          message: 'Windows 11 ISO 자동 준비 완료! 가상 컴퓨터 설치를 시작합니다.'
        });
        if (isoDownloadWin && !isoDownloadWin.isDestroyed()) {
          isoDownloadWin.close();
        }
      } else {
        try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
        mainWin?.webContents.send('vm:iso-progress', {
          state: 'error', progress: 0,
          lastError: `다운로드가 완료되지 않았습니다 (${state}). 다시 시도해 주세요.`,
          message: `다운로드 중단 (${state})`
        });
      }
    });
  };

  ses.on('will-download', onWillDownload);
  isoDownloadWin.on('closed', () => {
    try { ses.removeListener('will-download', onWillDownload); } catch {}
    isoDownloadWin = null;
  });
  isoDownloadWin.loadURL(OFFICIAL_MS_DOWNLOAD_PAGE);
  return { ok: true, targetPath, officialDownloadPage: OFFICIAL_MS_DOWNLOAD_PAGE };
}

handleSafe('vm:get-iso-status', () => vm.probeEnvironment().then(env => env.iso));
handleSafe('vm:pick-iso', async () => {
  const { verifyIsoArtifact } = require('./osProvisioner');
  const defaultIso = path.join(vm.ttRootDir, 'os', 'iso', 'T-T-OS-x64.iso');
  const defaultCheck = verifyIsoArtifact(defaultIso, `${defaultIso}.sha256`, { checkHash: false });
  if (defaultCheck.valid) {
    const config = vm.updateConfig({ isoPath: defaultIso, osInstalled: false, installState: 'none' });
    return { ok: true, isoPath: defaultIso, defaultSelected: true, config };
  }
  const res = await dialog.showOpenDialog(mainWin, {
    title: 'T-T OS ISO 선택',
    properties: ['openFile'],
    filters: [{ name: 'T-T OS ISO', extensions: ['iso'] }]
  });
  if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
  const selected = res.filePaths[0];
  const check = verifyIsoArtifact(selected, '', { checkHash: false });
  if (!check.valid) return { ok: false, error: `선택한 ISO를 사용할 수 없습니다: ${check.reason}` };
  const config = vm.updateConfig({ isoPath: selected, osInstalled: false, installState: 'none' });
  return { ok: true, isoPath: selected, config };
});
handleSafe('vm:pick-shared-folder', async () => {
  const res = await dialog.showOpenDialog(mainWin, {
    title: '가상 머신과 공유할 폴더 선택 (명시적 승인 · 읽기 전용)',
    properties: ['openDirectory']
  });
  if (res.canceled || !res.filePaths.length) return null;
  const sharedFolderPath = res.filePaths[0];
  vm.updateConfig({ sharedFolderEnabled: true, sharedFolderPath });
  return sharedFolderPath;
});
handleSafe('vm:create-disk', (_e, opts) => vm.createDisk(opts || {}));
handleSafe('vm:get-disk-usage', () => vm.getDiskUsage());
handleSafe('vm:start', (_e, opts) => vm.start(opts || {}));
handleSafe('vm:boot-now', async () => {
  const env = await vm.probeEnvironment();
  if (!env.qemuInstalled) return { ok: false, phase: 'needs-setup', error: 'QEMU 실행 엔진이 설치되어 있지 않습니다.', env };
  if (!env.disk.diskExists) return { ok: false, phase: 'needs-setup', error: '영구 가상 디스크(QCOW2)가 없습니다.', env };
  // Never spawn a duplicate QEMU process when already running; just reconnect display bridge
  const res = vm.isRunning()
    ? { ok: true, alreadyRunning: true }
    : await vm.start({});
  let wsUrl = '';
  const cfg = vm.getConfig();
  if (res.ok && cfg.displayMode !== 'external' && vmDisplay) {
    vmDisplay.updateVncPort(cfg.vncPort || 5901);
    const bridgeInfo = await vmDisplay.start();
    wsUrl = bridgeInfo.wsUrl;
  }
  return { ...res, phase: res.ok ? 'running' : (res.needsIso ? 'needs-iso' : 'error'), env, wsUrl, config: cfg };
});
handleSafe('vm:reconnect-display', async () => {
  if (!vm || !vm.isRunning()) {
    return { ok: false, error: '실행 중인 가상 머신이 없습니다.' };
  }
  const cfg = vm.getConfig();
  if (cfg.displayMode === 'external' || !vmDisplay) {
    return { ok: true, wsUrl: '', config: cfg };
  }
  vmDisplay.updateVncPort(cfg.vncPort || 5901);
  const bridgeInfo = await vmDisplay.start();
  return { ok: true, wsUrl: bridgeInfo.wsUrl, alreadyRunning: true, config: cfg };
});
handleSafe('vm:verify-disk-boot', async () => {
  if (!vm) return { ok: false, error: 'VM 관리자가 초기화되지 않았습니다.' };
  const env = await vm.probeEnvironment();
  if (!env.disk?.diskExists) return { ok: false, error: '영구 가상 디스크(QCOW2)가 없습니다.' };
  if (vm.isRunning()) {
    return { ok: false, error: '먼저 현재 실행 중인 가상 머신을 정상 종료한 뒤 디스크 부팅 검증을 실행해 주세요.' };
  }
  const res = await vm.start({ diskOnly: true });
  let wsUrl = '';
  const cfg = vm.getConfig();
  if (res.ok && cfg.displayMode !== 'external' && vmDisplay) {
    vmDisplay.updateVncPort(cfg.vncPort || 5901);
    const bridgeInfo = await vmDisplay.start();
    wsUrl = bridgeInfo.wsUrl;
  }
  return { ...res, phase: res.ok ? 'running' : 'error', wsUrl, config: cfg };
});
handleSafe('vm:stop-graceful', () => vm.stopGraceful());
handleSafe('vm:force-stop', () => vm.forceStop());
handleSafe('vm:list-snapshots', () => vm.listSnapshots());
handleSafe('vm:create-snapshot', (_e, name) => vm.createSnapshot(name));
handleSafe('vm:restore-snapshot', (_e, tag) => vm.restoreSnapshot(tag));
handleSafe('vm:delete-snapshot', (_e, tag) => vm.deleteSnapshot(tag));
handleSafe('vm:backup-disk', (_e, label) => vm.backupDisk(label));
handleSafe('vm:list-backups', () => vm.listBackups());
handleSafe('vm:restore-backup', (_e, fileName) => vm.restoreBackup(fileName));
handleSafe('vm:get-logs', () => vm.readRecentLogs());
handleSafe('vm:open-iso-guide', () => shell.openExternal(OFFICIAL_MS_DOWNLOAD_PAGE));
handleSafe('vm:mark-os-installed', async () => {
  const health = await vm.checkDiskHealth();
  if (!health.exists || health.corrupted) {
    return { ok: false, error: health.error || '가상 디스크를 확인할 수 없습니다.', health };
  }
  if (!health.meetsMinSize) {
    return {
      ok: false,
      error: `가상 디스크에 아직 Windows 설치 데이터가 충분하지 않습니다 (${health.actualGb} GB / 최소 ${health.minInstalledGb} GB 필요). Windows 설치를 완료한 뒤 다시 눌러 주세요.`,
      health
    };
  }
  // Never mark osInstalled=true based on disk size alone!
  // Require actual disk-only boot verification (QMP status=running + VNC connected without ISO).
  if (!health.diskBootVerified) {
    return {
      ok: false,
      needsBootVerify: true,
      error: '디스크 용량만으로는 설치 완료를 확정할 수 없습니다. 먼저 ISO 없이 가상 디스크(QCOW2)로 실제 부팅 성공 여부를 확인해 주세요.',
      health
    };
  }
  const cfg = vm.updateConfig({
    osInstalled: true,
    installState: 'installed',
    installedAt: new Date().toISOString(),
    isoPath: ''
  });
  return { ok: true, config: cfg, health };
});


// Standalone T-T OS ISO first-run provisioning IPC
handleSafe('os:probe', () => osProv.probe());
handleSafe('os:ensure-ready', () => runOsProvision());
handleSafe('os:retry', () => (osProv.state.phase === 'needs-reboot' ? askOsReboot() : runOsProvision({ forceRetry: true, allowSetup: true })));
handleSafe('os:open-distro', () => osProv.openDistro());
handleSafe('os:launch-iso-test', () => osProv.launchIsoInQemu());
handleSafe('os:stop-iso-test', () => osProv.stopIsoQemu());
handleSafe('os:get-state', () => osProv.state);
handleSafe('os:get-logs', () => osProv.readLogs());

// T-T OS provisioning: native dialogs carry the two decisions Windows needs from the person.
async function askOsReboot() {
  const { response } = await dialog.showMessageBox(mainWin, {
    type: 'info', title: 'T-T OS 준비', buttons: ['지금 다시 시작', '나중에'], defaultId: 1, cancelId: 1,
    message: 'Windows를 다시 시작해야 합니다.',
    detail: '작업 중인 내용을 저장한 뒤 다시 시작해 주세요. 다시 로그인하면 T-T가 열리고 준비를 이어갑니다.'
  });
  if (response === 0) return { ok: await osProv.wslSetup.rebootNow() };
  return { ok: false, phase: 'needs-reboot' };
}

async function runOsProvision({ forceRetry = false, allowSetup = false } = {}) {
  let res = await osProv.ensureIsoBuiltOnce({ forceRetry, allowSetup });
  if (res.phase === 'needs-wsl' && !allowSetup) {
    const { response } = await dialog.showMessageBox(mainWin, {
      type: 'question', title: 'T-T OS 준비', buttons: ['설치 시작', '나중에'], defaultId: 0, cancelId: 1,
      message: 'T-T OS를 만들려면 WSL2가 필요합니다.',
      detail: '설치를 시작하면 Windows 관리자 권한 창이 열립니다. 설치 후 Windows를 다시 시작해야 할 수 있습니다.'
    });
    if (response === 0) res = await osProv.ensureIsoBuiltOnce({ allowSetup: true });
  }
  if (res.phase === 'needs-reboot') {
    const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    if (app.isPackaged) await osProv.wslSetup.registerResume(exe);
    return askOsReboot();
  }
  return res;
}

app.whenReady().then(() => {
  registerAppProtocol();
  db = new TTDatabase();
  backups = new BackupManager(db);
  const appDataRoot = ensureDirectories().root;
  const vmRoot = getLocalVmRootDir(appDataRoot);
  vm = new VmManager(vmRoot, (status) => {
    try { mainWin?.webContents.send('vm:status', status); } catch {}
  }, {
    legacyAppDataRoot: appDataRoot,
    onIsoProgress: (prog) => {
      try { mainWin?.webContents.send('vm:iso-progress', prog); } catch {}
    }
  });
  osProv = new OsProvisioner(vmRoot, {
    projectRoot: app.isPackaged ? process.resourcesPath : path.join(__dirname, '..'),
    onProgress: (st) => {
      try { mainWin?.webContents.send('os:progress', st); } catch {}
    }
  });
  vmDisplay = new VmDisplayBridge(vm.getConfig().vncPort || 5901, (disp) => {
    try { mainWin?.webContents.send('vm:display-status', disp); } catch {}
  });
  const packagesRoot = app.isPackaged
    ? path.join(process.resourcesPath, 'app-packages')
    : path.join(__dirname, '..', 'app-packages');
  store = new AppStoreManager(db, packagesRoot);
  createWindow();
  startDesktopWatcher();

  // T-T itself IS the virtual computer: auto-boot background QEMU engine when ready
  mainWin.webContents.once('did-finish-load', async () => {
    // Non-blocking first-run standalone T-T OS ISO auto-provisioning
    // Windows only: the same app also runs inside T-T OS, which must not build itself.
    if (osProv && process.platform === 'win32' && process.env.TT_SKIP_AUTO_OS_PROVISION !== '1') {
      osProv.probe().then((report) => {
        if (!report?.iso?.valid) {
          runOsProvision().catch((err) => {
            osProv.log('ERROR', `Auto-provision failed: ${err?.message || err}`);
          });
        }
      }).catch((err) => {
        try { osProv.log('ERROR', `Auto-probe failed: ${err?.message || err}`); } catch {}
      });
    }
    if (!vm) return;
    try {
      const env = await vm.probeEnvironment();
      mainWin?.webContents.send('vm:boot-state', { phase: 'probed', env });
      // One-click experience: auto-create persistent QCOW2 disk on first launch when QEMU is present
      if (env.qemuInstalled && !env.disk.diskExists) {
        mainWin?.webContents.send('vm:boot-state', { phase: 'creating-disk', env });
        try {
          await vm.createDisk({});
          env.disk = vm.getDiskUsage();
        } catch (diskErr) {
          mainWin?.webContents.send('vm:boot-state', { phase: 'needs-setup', env, error: diskErr.message });
          return;
        }
      }
      const currentCfg = vm.getConfig();
      if (env.qemuInstalled && env.disk.diskExists && !currentCfg.osInstalled && !env.iso?.valid && !currentCfg.isoPath) {
        mainWin?.webContents.send('vm:boot-state', {
          phase: 'needs-iso',
          env,
          config: currentCfg,
          resumingInstall: currentCfg.installState === 'installing'
        });
      } else if (env.qemuInstalled && env.disk.diskExists) {
        mainWin?.webContents.send('vm:boot-state', { phase: 'starting', env });
        const res = await vm.start({});
        let wsUrl = '';
        const cfg = vm.getConfig();
        if (res.ok && cfg.displayMode !== 'external' && vmDisplay) {
          vmDisplay.updateVncPort(cfg.vncPort || 5901);
          const bridgeInfo = await vmDisplay.start();
          wsUrl = bridgeInfo.wsUrl;
        }
        mainWin?.webContents.send('vm:boot-state', { phase: res.ok ? 'running' : 'error', res, env, wsUrl, config: cfg });
      } else {
        mainWin?.webContents.send('vm:boot-state', { phase: 'needs-setup', env });
      }
    } catch (err) {
      mainWin?.webContents.send('vm:boot-state', { phase: 'error', error: err.message });
    }
  });
});

app.on('before-quit', () => {
  // Ask running VM to shut down cleanly via ACPI so QCOW2 writes flush safely
  if (vm && vm.proc) { vm.stopGraceful(3000).catch(() => {}); }
  vmDisplay?.stop();
  browser?.destroyAll();
  db?.close();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
