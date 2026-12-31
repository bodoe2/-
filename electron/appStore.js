const fs = require('fs');
const path = require('path');
const {
  ensureDirectories,
  assertSafeAppId,
  resolveInside,
  appendLog,
  getDirSizeBytes,
  copyDirRecursive
} = require('./storage');

const REQUIRED_MANIFEST_FIELDS = ['id', 'name', 'version', 'entry'];

function validateManifest(manifest, expectedId) {
  for (const field of REQUIRED_MANIFEST_FIELDS) {
    if (!manifest || typeof manifest[field] !== 'string' || !manifest[field].trim()) {
      throw new Error(`manifest.json 필수 필드 누락: ${field}`);
    }
  }
  assertSafeAppId(manifest.id);
  if (manifest.id !== expectedId) {
    throw new Error(`manifest.id(${manifest.id})와 패키지 폴더명(${expectedId})이 일치하지 않습니다.`);
  }
  return manifest;
}

class AppStoreManager {
  constructor(db, packagesRoot) {
    this.db = db;
    this.paths = ensureDirectories();
    this.packagesRoot = packagesRoot;
    this.stagingRoot = path.join(this.paths.apps, '.staging');
    this.backupRoot = path.join(this.paths.apps, '.rollback-backup');
  }

  listCatalog() {
    if (!fs.existsSync(this.packagesRoot)) return [];
    const installed = new Map(this.db.listInstalledApps().map(a => [a.app_id, a]));
    const catalog = [];
    for (const entry of fs.readdirSync(this.packagesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const manifestPath = path.join(this.packagesRoot, entry.name, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const inst = installed.get(manifest.id);
      const dataDir = path.join(this.paths.appData, manifest.id);
      catalog.push({
        ...manifest,
        installed: Boolean(inst),
        installedVersion: inst ? inst.version : null,
        sizeBytes: inst ? getDirSizeBytes(inst.install_path) : 0,
        dataBytes: inst ? getDirSizeBytes(dataDir) : 0,
        installPath: inst ? inst.install_path : null
      });
    }
    return catalog;
  }

  installOrUpdate(rawAppId, mode, sendProgress) {
    const appId = assertSafeAppId(rawAppId);
    const srcDir = resolveInside(this.packagesRoot, appId);
    const manifestPath = resolveInside(srcDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) throw new Error(`앱 패키지를 찾을 수 없습니다: ${appId}`);

    sendProgress?.(appId, 15, '임시 스테이징 폴더에 복사 중…');
    const stamp = Date.now();
    const stageDir = path.join(this.stagingRoot, `${appId}_${stamp}`);
    const backupDir = path.join(this.backupRoot, `${appId}_${stamp}`);
    const targetDir = resolveInside(this.paths.apps, appId);
    const dataDir = resolveInside(this.paths.appData, appId);
    const existing = this.db.getInstalledApp(appId);

    try {
      copyDirRecursive(srcDir, stageDir);

      sendProgress?.(appId, 40, 'manifest.json 및 진입 파일 검증 중…');
      const manifest = validateManifest(
        JSON.parse(fs.readFileSync(path.join(stageDir, 'manifest.json'), 'utf8')),
        appId
      );
      const entryPath = resolveInside(stageDir, manifest.entry);
      if (!fs.existsSync(entryPath)) throw new Error(`진입 파일이 없습니다: ${manifest.entry}`);

      if (fs.existsSync(targetDir)) {
        sendProgress?.(appId, 60, '기존 버전 백업 중…');
        fs.mkdirSync(this.backupRoot, { recursive: true });
        fs.renameSync(targetDir, backupDir);
      }

      sendProgress?.(appId, 78, '새 버전으로 교체 중…');
      fs.renameSync(stageDir, targetDir);
      fs.mkdirSync(dataDir, { recursive: true });

      const sizeBytes = getDirSizeBytes(targetDir);
      this.db.recordInstallTx({
        app_id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        icon: manifest.icon || '📦',
        description: manifest.description || '',
        author: manifest.author || '',
        api_version: manifest.apiVersion || '3.0',
        permissions: JSON.stringify(manifest.permissions || []),
        install_path: targetDir,
        size_bytes: sizeBytes
      }, existing ? (mode === 'update' ? 'UPDATE' : 'REINSTALL') : 'INSTALL', existing ? existing.version : null);

      if (fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
      sendProgress?.(appId, 100, '완료!');
      appendLog('INFO', `${mode.toUpperCase()} ${appId} -> ${manifest.version}`);
      return { appId, version: manifest.version, sizeBytes, installPath: targetDir };
    } catch (err) {
      // Rollback cleanly
      if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
      if (!fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
        fs.renameSync(backupDir, targetDir);
      }
      appendLog('ERROR', `Install/update failed for ${appId}: ${err.message}`);
      throw err;
    }
  }

  uninstall(rawAppId, deleteUserData = false) {
    const appId = assertSafeAppId(rawAppId);
    const existing = this.db.getInstalledApp(appId);
    const targetDir = resolveInside(this.paths.apps, appId);
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });

    if (deleteUserData) {
      const dataDir = resolveInside(this.paths.appData, appId);
      if (fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
    }

    this.db.recordUninstallTx(appId, existing ? existing.version : null, deleteUserData);
    appendLog('INFO', `UNINSTALL ${appId} (deleteUserData=${deleteUserData})`);
    return true;
  }

  getLaunchUrl(rawAppId) {
    const appId = assertSafeAppId(rawAppId);
    const inst = this.db.getInstalledApp(appId);
    if (!inst) throw new Error('설치되지 않은 앱입니다.');
    const manifest = JSON.parse(fs.readFileSync(resolveInside(inst.install_path, 'manifest.json'), 'utf8'));
    return `mlos-app://${appId}/${manifest.entry}`;
  }
}

module.exports = { AppStoreManager, validateManifest };
