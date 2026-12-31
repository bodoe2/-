const fs = require('fs');
const path = require('path');
const { ensureDirectories, copyDirRecursive, getDirSizeBytes, appendLog } = require('./storage');

class BackupManager {
  constructor(db) {
    this.db = db;
    this.paths = ensureDirectories();
  }

  async createFullBackup({ includeBrowserProfile = false } = {}) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dirName = `tt_full_backup_${stamp}`;
    const backupDir = path.join(this.paths.backups, dirName);
    fs.mkdirSync(backupDir, { recursive: true });

    const included = ['database', 'user-files', 'app-data', 'apps'];
    await this.db.backupToFile(path.join(backupDir, 'database', 'tt.sqlite'));
    if (fs.existsSync(this.paths.userFiles)) copyDirRecursive(this.paths.userFiles, path.join(backupDir, 'user-files'));
    if (fs.existsSync(this.paths.appData)) copyDirRecursive(this.paths.appData, path.join(backupDir, 'app-data'));
    if (fs.existsSync(this.paths.apps)) copyDirRecursive(this.paths.apps, path.join(backupDir, 'apps'));

    if (includeBrowserProfile && fs.existsSync(this.paths.browserProfile)) {
      copyDirRecursive(this.paths.browserProfile, path.join(backupDir, 'browser-profile'));
      included.push('browser-profile');
    }

    const totalBytes = getDirSizeBytes(backupDir);
    const manifest = {
      appName: 'T-T',
      formatVersion: 4,
      createdAt: new Date().toISOString(),
      included,
      includeBrowserProfile,
      totalBytes
    };
    fs.writeFileSync(path.join(backupDir, 'backup-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    appendLog('INFO', `T-T full backup created: ${backupDir} (${totalBytes} bytes)`);
    return { name: dirName, path: backupDir, ...manifest };
  }

  listBackups() {
    if (!fs.existsSync(this.paths.backups)) return [];
    const results = [];
    for (const entry of fs.readdirSync(this.paths.backups, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(this.paths.backups, entry.name);
      const mp = path.join(full, 'backup-manifest.json');
      if (!fs.existsSync(mp)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(mp, 'utf8'));
        results.push({ name: entry.name, path: full, ...meta });
      } catch {}
    }
    return results.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  async restoreFullBackup(backupName) {
    const safeName = path.basename(String(backupName || ''));
    const backupDir = path.join(this.paths.backups, safeName);
    let dbSrc = path.join(backupDir, 'database', 'tt.sqlite');
    if (!fs.existsSync(dbSrc)) {
      const legacySrc = path.join(backupDir, 'database', 'mlos.sqlite');
      if (fs.existsSync(legacySrc)) dbSrc = legacySrc;
    }
    if (!fs.existsSync(dbSrc)) throw new Error('유효한 전체 백업이 아닙니다 (DB 누락).');

    const safety = await this.createFullBackup({ includeBrowserProfile: false });
    try {
      const ok = this.db.reopenFromFile(dbSrc);
      if (!ok) throw new Error('복원된 SQLite 무결성 검사 실패');

      for (const sub of ['user-files', 'app-data', 'apps']) {
        const srcSub = path.join(backupDir, sub);
        const dstSub = sub === 'user-files' ? this.paths.userFiles : (sub === 'app-data' ? this.paths.appData : this.paths.apps);
        if (fs.existsSync(srcSub)) {
          fs.rmSync(dstSub, { recursive: true, force: true });
          copyDirRecursive(srcSub, dstSub);
        }
      }
      const bpSrc = path.join(backupDir, 'browser-profile');
      if (fs.existsSync(bpSrc)) {
        fs.rmSync(this.paths.browserProfile, { recursive: true, force: true });
        copyDirRecursive(bpSrc, this.paths.browserProfile);
      }
      appendLog('INFO', `T-T full restore verified from ${safeName}`);
      return { restored: safeName, safetyBackup: safety.name, integrity: 'ok' };
    } catch (err) {
      appendLog('ERROR', `Restore failed (${err.message}), rolling back to ${safety.name}`);
      this.db.reopenFromFile(path.join(safety.path, 'database', 'tt.sqlite'));
      throw err;
    }
  }
}

module.exports = { BackupManager };
