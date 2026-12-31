const { WebContentsView, session, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { ensureDirectories, sanitizeFileName, resolveInside, appendLog } = require('./storage');

function isAllowedWebUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function uniquePath(dir, rawName) {
  const safe = sanitizeFileName(rawName || 'download.bin');
  const ext = path.extname(safe);
  const stem = path.basename(safe, ext);
  let candidate = safe;
  let i = 1;
  while (fs.existsSync(path.join(dir, candidate))) {
    candidate = `${stem} (${i++})${ext}`;
  }
  return { fileName: candidate, fullPath: path.join(dir, candidate) };
}

class BrowserManager {
  constructor(mainWin, db) {
    this.mainWin = mainWin;
    this.db = db;
    this.paths = ensureDirectories();
    this.downloadDir = (this.db && this.db.getSetting('download_dir')) || this.paths.downloads;
    this.tabs = new Map();
    this.activeTabId = null;
    this.lastBounds = null;
    this.activeDownloads = new Map();

    // Keep legacy partition name so existing logins/cookies survive T-T upgrades
    this.sess = session.fromPartition('persist:mylittleos');
    this.sess.on('will-download', (_event, item) => {
      const dlDir = this.getDownloadDir();
      fs.mkdirSync(dlDir, { recursive: true });
      const { fileName, fullPath } = uniquePath(dlDir, item.getFilename());
      item.setSavePath(fullPath); // Real disk path: %USERPROFILE%\Downloads\<file> (or user-selected dir); NEVER auto-execute

      const isExecutable = /\.(exe|msi|bat|cmd|ps1)$/i.test(fileName);
      const isZip = /\.zip$/i.test(fileName);
      const isRar = /\.rar$/i.test(fileName);
      const dbId = this.db.recordDownload({
        filename: fileName,
        save_path: fullPath,
        size_bytes: item.getTotalBytes() || 0,
        status: 'progressing',
        total_bytes: item.getTotalBytes() || 0,
        received_bytes: 0,
        source_url: item.getURL(),
        mime_type: item.getMimeType() || ''
      });

      this.activeDownloads.set(dbId, item);
      let lastBytes = 0;
      let lastAt = Date.now();
      let speedBps = 0;

      const emit = (status) => {
        const now = Date.now();
        const recv = item.getReceivedBytes() || 0;
        const dt = (now - lastAt) / 1000;
        if (dt >= 0.25 && recv >= lastBytes) {
          speedBps = Math.round((recv - lastBytes) / dt);
          lastBytes = recv;
          lastAt = now;
        }
        const payload = {
          id: dbId,
          filename: fileName,
          savePath: fullPath,
          sourceUrl: item.getURL(),
          totalBytes: item.getTotalBytes() || 0,
          receivedBytes: recv,
          speedBps: status === 'progressing' ? speedBps : 0,
          state: status,
          isPaused: item.isPaused(),
          canResume: item.canResume(),
          isExecutable,
          isZip,
          isRar
        };
        this.db.updateDownload(dbId, {
          filename: fileName,
          save_path: fullPath,
          size_bytes: Math.max(payload.totalBytes, payload.receivedBytes),
          status,
          total_bytes: payload.totalBytes,
          received_bytes: payload.receivedBytes
        });
        this.mainWin?.webContents.send('browser:download-updated', payload);
      };

      emit('progressing');
      appendLog('INFO', `Download started -> ${fullPath}`);
      item.on('updated', (_e, state) => emit(item.isPaused() ? 'paused' : state));
      item.once('done', (_e, state) => {
        this.activeDownloads.delete(dbId);
        emit(state);
        appendLog('INFO', `Download finished (${state}): ${fullPath}`);
      });
    });
  }

  pauseDownload(id) {
    const item = this.activeDownloads.get(Number(id));
    if (item && !item.isPaused()) { item.pause(); return true; }
    return false;
  }

  resumeDownload(id) {
    const item = this.activeDownloads.get(Number(id));
    if (item && item.canResume()) { item.resume(); return true; }
    return false;
  }

  cancelDownload(id) {
    const item = this.activeDownloads.get(Number(id));
    if (item) { item.cancel(); return true; }
    return false;
  }

  listDownloads() {
    return this.db.listDownloads(100);
  }

  revealDownload(id) {
    const row = this.db.getDownload(Number(id));
    if (!row || !row.save_path) return false;
    try {
      const safe = resolveInside(this.getDownloadDir(), path.basename(row.save_path));
      if (fs.existsSync(safe)) { shell.showItemInFolder(safe); return true; }
    } catch {}
    return false;
  }

  async openDownload(id, confirmed = false, winBridge = null) {
    const row = this.db.getDownload(Number(id));
    if (!row || !row.save_path) return { ok: false, error: '다운로드 기록을 찾을 수 없습니다.' };
    const safe = resolveInside(this.getDownloadDir(), path.basename(row.save_path));
    if (!fs.existsSync(safe)) return { ok: false, error: '디스크에 파일이 없습니다.' };
    const ext = path.extname(safe).toLowerCase();
    if (ext === '.exe' || ext === '.msi') {
      if (!confirmed) {
        return {
          ok: false,
          needsConfirmation: true,
          filename: path.basename(safe),
          targetPath: safe,
          reason: ext === '.msi'
            ? '다운로드한 설치 파일(.msi)입니다. 출처가 신뢰할 수 있을 때만 실행하세요. Windows 보안 확인(UAC)이 표시됩니다.'
            : '다운로드한 실행 파일(.exe)입니다. 출처가 신뢰할 수 있을 때만 실행하세요. Windows 보안 확인(UAC)이 표시됩니다.'
        };
      }
      if (winBridge) return winBridge.launchProgram(safe, true);
      const err = await shell.openPath(safe);
      return err ? { ok: false, error: err } : { ok: true, targetPath: safe };
    }
    const err = await shell.openPath(safe);
    return err ? { ok: false, error: err } : { ok: true, targetPath: safe };
  }

  deleteDownload(id) {
    const row = this.db.getDownload(Number(id));
    if (!row) return false;
    try {
      const safe = resolveInside(this.getDownloadDir(), path.basename(row.save_path));
      if (fs.existsSync(safe)) fs.rmSync(safe, { force: true });
    } catch {}
    this.db.deleteDownload(Number(id));
    return true;
  }

  getDownloadDir() {
    const saved = this.db ? this.db.getSetting('download_dir') : null;
    if (saved && fs.existsSync(saved)) return saved;
    return this.paths.downloads;
  }

  setDownloadDir(dir) {
    if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir)) {
      throw new Error('유효한 다운로드 폴더 경로가 아닙니다.');
    }
    this.downloadDir = dir;
    if (this.db) this.db.setSetting('download_dir', dir);
    return dir;
  }

  openDownloadsFolder() {
    const dlDir = this.getDownloadDir();
    fs.mkdirSync(dlDir, { recursive: true });
    return shell.openPath(dlDir);
  }

  emitState(tabId, patch) {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    const wc = entry.view.webContents;
    this.mainWin.webContents.send('browser:state', {
      tabId,
      url: patch.url ?? wc.getURL(),
      title: patch.title ?? wc.getTitle(),
      loading: patch.loading ?? wc.isLoading(),
      canGoBack: wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack(),
      canGoForward: wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward()
    });
  }

  ensureTab(tabId, initialUrl, bounds) {
    if (this.tabs.has(tabId)) {
      this.showTab(tabId, bounds);
      if (initialUrl && isAllowedWebUrl(initialUrl)) {
        this.tabs.get(tabId).view.webContents.loadURL(initialUrl);
      }
      return;
    }

    const view = new WebContentsView({
      webPreferences: {
        partition: 'persist:mylittleos',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });

    const wc = view.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      if (isAllowedWebUrl(url)) {
        this.mainWin.webContents.send('browser:request-new-tab', { url });
      }
      return { action: 'deny' };
    });

    wc.on('did-start-loading', () => this.emitState(tabId, { loading: true }));
    wc.on('did-stop-loading', () => this.emitState(tabId, { loading: false }));
    wc.on('did-navigate', (_e, url) => this.emitState(tabId, { url }));
    wc.on('did-navigate-in-page', (_e, url) => this.emitState(tabId, { url }));
    wc.on('page-title-updated', (_e, title) => this.emitState(tabId, { title }));

    this.mainWin.contentView.addChildView(view);
    this.tabs.set(tabId, { view });
    this.showTab(tabId, bounds);

    const target = isAllowedWebUrl(initialUrl) ? initialUrl : 'https://www.naver.com';
    wc.loadURL(target).catch(err => appendLog('WARN', `Browser load error: ${err.message}`));
  }

  showTab(tabId, bounds) {
    this.activeTabId = tabId;
    if (bounds) this.lastBounds = { ...bounds };
    for (const [id, { view }] of this.tabs.entries()) {
      const visible = id === tabId;
      view.setVisible(visible);
      if (visible && bounds) {
        view.setBounds({
          x: Math.max(0, Math.round(bounds.x)),
          y: Math.max(0, Math.round(bounds.y)),
          width: Math.max(100, Math.round(bounds.width)),
          height: Math.max(80, Math.round(bounds.height))
        });
      }
    }
  }

  syncBounds(tabId, bounds) {
    if (tabId === this.activeTabId && bounds) this.lastBounds = { ...bounds };
    const entry = this.tabs.get(tabId);
    if (!entry || !bounds) return;
    entry.view.setBounds({
      x: Math.max(0, Math.round(bounds.x)),
      y: Math.max(0, Math.round(bounds.y)),
      width: Math.max(100, Math.round(bounds.width)),
      height: Math.max(80, Math.round(bounds.height))
    });
  }

  hideAll() {
    for (const { view } of this.tabs.values()) view.setVisible(false);
  }

  showActive() {
    if (!this.activeTabId || !this.tabs.has(this.activeTabId)) return false;
    this.showTab(this.activeTabId, this.lastBounds);
    return true;
  }

  nav(tabId, action) {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    const wc = entry.view.webContents;
    if (action === 'back') {
      if (wc.navigationHistory?.canGoBack()) wc.navigationHistory.goBack();
      else if (wc.canGoBack()) wc.goBack();
    } else if (action === 'forward') {
      if (wc.navigationHistory?.canGoForward()) wc.navigationHistory.goForward();
      else if (wc.canGoForward()) wc.goForward();
    } else if (action === 'reload') {
      wc.reload();
    }
  }

  closeTab(tabId) {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    this.mainWin.contentView.removeChildView(entry.view);
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
    this.tabs.delete(tabId);
    if (this.activeTabId === tabId) this.activeTabId = null;
  }

  destroyAll() {
    for (const id of [...this.tabs.keys()]) this.closeTab(id);
  }
}

module.exports = { BrowserManager, isAllowedWebUrl };
