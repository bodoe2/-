const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { ensureDirectories, appendLog } = require('./storage');

const SCHEMA_V4 = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS installed_apps (
  app_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  icon TEXT DEFAULT '📦',
  description TEXT DEFAULT '',
  author TEXT DEFAULT '',
  api_version TEXT DEFAULT '3.7',
  permissions TEXT DEFAULT '[]',
  install_path TEXT NOT NULL,
  size_bytes INTEGER DEFAULT 0,
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  app_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (app_id, key)
);

CREATE TABLE IF NOT EXISTS file_metadata (
  file_key TEXT PRIMARY KEY,
  storage_type TEXT NOT NULL,
  file_path TEXT NOT NULL,
  mime_type TEXT DEFAULT 'text/plain',
  size_bytes INTEGER DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS browser_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  title TEXT DEFAULT '',
  visited_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS browser_downloads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  save_path TEXT NOT NULL,
  size_bytes INTEGER DEFAULT 0,
  downloaded_at TEXT NOT NULL,
  status TEXT DEFAULT 'completed',
  total_bytes INTEGER DEFAULT 0,
  received_bytes INTEGER DEFAULT 0,
  source_url TEXT DEFAULT '',
  mime_type TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS install_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id TEXT NOT NULL,
  action TEXT NOT NULL,
  from_version TEXT,
  to_version TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS desktop_groups (
  group_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  x INTEGER DEFAULT 120,
  y INTEGER DEFAULT 80,
  items_json TEXT DEFAULT '[]',
  is_open INTEGER DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS file_associations (
  ext TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  display_name TEXT DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS windows_shortcuts (
  shortcut_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  target_path TEXT NOT NULL,
  args TEXT DEFAULT '',
  working_dir TEXT DEFAULT '',
  icon_hint TEXT DEFAULT 'app',
  is_on_desktop INTEGER DEFAULT 1,
  x INTEGER,
  y INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_playlists (
  playlist_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  items_json TEXT DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_track_key TEXT DEFAULT '',
  last_position_sec REAL DEFAULT 0,
  volume REAL DEFAULT 0.8,
  shuffle INTEGER DEFAULT 0,
  repeat_mode TEXT DEFAULT 'off',
  updated_at TEXT NOT NULL
);
`;

const DEFAULT_ASSOCIATIONS = [
  ['.txt', 'Notepad', '메모장'],
  ['.md', 'Notepad', '메모장'],
  ['.log', 'Notepad', '메모장'],
  ['.json', 'Notepad', '메모장'],
  ['.csv', 'Notepad', '메모장'],
  ['.png', 'Image Viewer', '이미지 뷰어'],
  ['.jpg', 'Image Viewer', '이미지 뷰어'],
  ['.jpeg', 'Image Viewer', '이미지 뷰어'],
  ['.gif', 'Image Viewer', '이미지 뷰어'],
  ['.webp', 'Image Viewer', '이미지 뷰어'],
  ['.bmp', 'Image Viewer', '이미지 뷰어'],
  ['.mp3', 'Media Player', 'Media Player'],
  ['.wav', 'Media Player', 'Media Player'],
  ['.flac', 'Media Player', 'Media Player'],
  ['.m4a', 'Media Player', 'Media Player'],
  ['.ogg', 'Media Player', 'Media Player'],
  ['.aac', 'Media Player', 'Media Player'],
  ['.mp4', 'Media Player', 'Media Player'],
  ['.webm', 'Media Player', 'Media Player'],
  ['.mov', 'Media Player', 'Media Player'],
  ['.exe', 'windows:confirm-exec', 'Windows 실행 (확인 필요)'],
  ['.msi', 'windows:confirm-exec', 'Windows 설치 (확인 필요)'],
  ['.lnk', 'windows:shortcut', 'Windows 바로가기']
];

class TTDatabase {
  constructor() {
    this.paths = ensureDirectories();
    this.createPreMigrationBackupIfNeeded();
    this.db = new Database(this.paths.dbFile);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
    appendLog('INFO', `T-T SQLite v4 ready: ${this.paths.dbFile}`);
  }

  createPreMigrationBackupIfNeeded() {
    try {
      if (!fs.existsSync(this.paths.dbFile)) return;
      const checkDb = new Database(this.paths.dbFile, { readonly: true });
      let ver = 0;
      try {
        const row = checkDb.prepare('SELECT MAX(version) as v FROM schema_migrations').get();
        ver = row && row.v ? Number(row.v) : 0;
      } catch {}
      checkDb.close();
      if (ver < 4) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const dst = path.join(this.paths.backups, `tt_pre_v4_migration_${stamp}.sqlite`);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(this.paths.dbFile, dst);
        appendLog('INFO', `Pre-migration backup created: ${dst}`);
      }
    } catch (err) {
      appendLog('WARN', `Pre-migration backup skipped: ${err.message}`);
    }
  }

  migrate() {
    this.db.exec(SCHEMA_V4);
    const appCols = new Set(
      this.db.prepare("PRAGMA table_info(installed_apps)").all().map(c => c.name)
    );
    const dlCols = new Set(
      this.db.prepare("PRAGMA table_info(browser_downloads)").all().map(c => c.name)
    );
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      if (!appCols.has('author')) this.db.exec("ALTER TABLE installed_apps ADD COLUMN author TEXT DEFAULT ''");
      if (!appCols.has('api_version')) this.db.exec("ALTER TABLE installed_apps ADD COLUMN api_version TEXT DEFAULT '3.7'");
      if (!appCols.has('permissions')) this.db.exec("ALTER TABLE installed_apps ADD COLUMN permissions TEXT DEFAULT '[]'");

      if (!dlCols.has('status')) this.db.exec("ALTER TABLE browser_downloads ADD COLUMN status TEXT DEFAULT 'completed'");
      if (!dlCols.has('total_bytes')) this.db.exec("ALTER TABLE browser_downloads ADD COLUMN total_bytes INTEGER DEFAULT 0");
      if (!dlCols.has('received_bytes')) this.db.exec("ALTER TABLE browser_downloads ADD COLUMN received_bytes INTEGER DEFAULT 0");
      if (!dlCols.has('source_url')) this.db.exec("ALTER TABLE browser_downloads ADD COLUMN source_url TEXT DEFAULT ''");
      if (!dlCols.has('mime_type')) this.db.exec("ALTER TABLE browser_downloads ADD COLUMN mime_type TEXT DEFAULT ''");

      const insAssoc = this.db.prepare(
        "INSERT OR IGNORE INTO file_associations (ext, app_id, display_name, updated_at) VALUES (?, ?, ?, ?)"
      );
      for (const [ext, appId, displayName] of DEFAULT_ASSOCIATIONS) {
        insAssoc.run(ext, appId, displayName, now);
      }

      this.db.prepare(
        "INSERT OR IGNORE INTO media_state (id, last_track_key, last_position_sec, volume, shuffle, repeat_mode, updated_at) VALUES (1, '', 0, 0.8, 0, 'off', ?)"
      ).run(now);

      this.db.prepare(
        "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (4, ?)"
      ).run(now);
    });
    tx();
  }

  integrityCheck() {
    const row = this.db.prepare('PRAGMA integrity_check').get();
    return row && (row.integrity_check === 'ok' || Object.values(row)[0] === 'ok');
  }

  getSetting(key) {
    const row = this.db.prepare('SELECT value FROM user_settings WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  getAllSettings() {
    const rows = this.db.prepare('SELECT key, value FROM user_settings').all();
    const out = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  setSetting(key, value) {
    this.db.prepare(
      `INSERT INTO user_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(key, String(value), new Date().toISOString());
  }

  getAppSetting(appId, key) {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE app_id = ? AND key = ?').get(appId, key);
    return row ? row.value : null;
  }

  setAppSetting(appId, key, value) {
    this.db.prepare(
      `INSERT INTO app_settings (app_id, key, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(app_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(appId, key, String(value), new Date().toISOString());
  }

  deleteAppSettings(appId) {
    this.db.prepare('DELETE FROM app_settings WHERE app_id = ?').run(appId);
  }

  recordInstallTx(appInfo, action, fromVersion) {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO installed_apps
         (app_id, name, version, icon, description, author, api_version, permissions, install_path, size_bytes, installed_at, updated_at)
         VALUES (@app_id, @name, @version, @icon, @description, @author, @api_version, @permissions, @install_path, @size_bytes, @now, @now)
         ON CONFLICT(app_id) DO UPDATE SET
           name = excluded.name,
           version = excluded.version,
           icon = excluded.icon,
           description = excluded.description,
           author = excluded.author,
           api_version = excluded.api_version,
           permissions = excluded.permissions,
           install_path = excluded.install_path,
           size_bytes = excluded.size_bytes,
           updated_at = excluded.updated_at`
      ).run({ ...appInfo, now });

      this.db.prepare(
        'INSERT INTO install_history (app_id, action, from_version, to_version, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(appInfo.app_id, action, fromVersion || null, appInfo.version, now);
    });
    tx();
  }

  recordUninstallTx(appId, fromVersion, deleteSettings) {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM installed_apps WHERE app_id = ?').run(appId);
      if (deleteSettings) {
        this.db.prepare('DELETE FROM app_settings WHERE app_id = ?').run(appId);
      }
      this.db.prepare(
        'INSERT INTO install_history (app_id, action, from_version, to_version, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(appId, deleteSettings ? 'UNINSTALL_PURGE' : 'UNINSTALL_KEEP_DATA', fromVersion || null, null, now);
    });
    tx();
  }

  listInstalledApps() {
    return this.db.prepare('SELECT * FROM installed_apps ORDER BY name ASC').all();
  }

  getInstalledApp(appId) {
    return this.db.prepare('SELECT * FROM installed_apps WHERE app_id = ?').get(appId);
  }

  listHistory(limit = 60) {
    return this.db.prepare('SELECT * FROM install_history ORDER BY id DESC LIMIT ?').all(limit);
  }

  upsertFileMeta(meta) {
    this.db.prepare(
      `INSERT INTO file_metadata (file_key, storage_type, file_path, mime_type, size_bytes, updated_at)
       VALUES (@file_key, @storage_type, @file_path, @mime_type, @size_bytes, @now)
       ON CONFLICT(file_key) DO UPDATE SET
         storage_type = excluded.storage_type,
         file_path = excluded.file_path,
         mime_type = excluded.mime_type,
         size_bytes = excluded.size_bytes,
         updated_at = excluded.updated_at`
    ).run({ ...meta, now: new Date().toISOString() });
  }

  renameFileMeta(oldKey, newKey, newPath, sizeBytes) {
    const tx = this.db.transaction(() => {
      const old = this.db.prepare('SELECT * FROM file_metadata WHERE file_key = ?').get(oldKey);
      this.db.prepare('DELETE FROM file_metadata WHERE file_key = ?').run(oldKey);
      this.upsertFileMeta({
        file_key: newKey,
        storage_type: old ? old.storage_type : 'text',
        file_path: newPath,
        mime_type: old ? old.mime_type : 'text/plain',
        size_bytes: sizeBytes
      });
    });
    tx();
  }

  deleteFileMeta(fileKey) {
    this.db.prepare('DELETE FROM file_metadata WHERE file_key = ?').run(fileKey);
  }

  listFileMeta() {
    return this.db.prepare('SELECT * FROM file_metadata ORDER BY file_key ASC').all();
  }

  // Browser downloads
  recordDownload(dl) {
    const info = this.db.prepare(
      `INSERT INTO browser_downloads (filename, save_path, size_bytes, downloaded_at, status, total_bytes, received_bytes, source_url, mime_type)
       VALUES (@filename, @save_path, @size_bytes, @downloaded_at, @status, @total_bytes, @received_bytes, @source_url, @mime_type)`
    ).run({
      filename: dl.filename,
      save_path: dl.save_path,
      size_bytes: dl.size_bytes || 0,
      downloaded_at: dl.downloaded_at || new Date().toISOString(),
      status: dl.status || 'completed',
      total_bytes: dl.total_bytes || 0,
      received_bytes: dl.received_bytes || 0,
      source_url: dl.source_url || '',
      mime_type: dl.mime_type || ''
    });
    return info.lastInsertRowid;
  }

  updateDownload(id, patch) {
    const cur = this.db.prepare('SELECT * FROM browser_downloads WHERE id = ?').get(id);
    if (!cur) return;
    this.db.prepare(
      `UPDATE browser_downloads SET
        filename = ?, save_path = ?, size_bytes = ?, status = ?, total_bytes = ?, received_bytes = ?
       WHERE id = ?`
    ).run(
      patch.filename ?? cur.filename,
      patch.save_path ?? cur.save_path,
      patch.size_bytes ?? cur.size_bytes,
      patch.status ?? cur.status,
      patch.total_bytes ?? cur.total_bytes,
      patch.received_bytes ?? cur.received_bytes,
      id
    );
  }

  listDownloads(limit = 100) {
    return this.db.prepare('SELECT * FROM browser_downloads ORDER BY id DESC LIMIT ?').all(limit);
  }

  getDownload(id) {
    return this.db.prepare('SELECT * FROM browser_downloads WHERE id = ?').get(id);
  }

  deleteDownload(id) {
    this.db.prepare('DELETE FROM browser_downloads WHERE id = ?').run(id);
  }

  // Desktop groups
  listDesktopGroups() {
    return this.db.prepare('SELECT * FROM desktop_groups ORDER BY name ASC').all().map(r => ({
      ...r,
      items: JSON.parse(r.items_json || '[]'),
      is_open: Boolean(r.is_open)
    }));
  }

  saveDesktopGroup(group) {
    this.db.prepare(
      `INSERT INTO desktop_groups (group_id, name, x, y, items_json, is_open, updated_at)
       VALUES (@group_id, @name, @x, @y, @items_json, @is_open, @now)
       ON CONFLICT(group_id) DO UPDATE SET
         name = excluded.name, x = excluded.x, y = excluded.y,
         items_json = excluded.items_json, is_open = excluded.is_open, updated_at = excluded.updated_at`
    ).run({
      group_id: String(group.group_id),
      name: String(group.name || '새 그룹'),
      x: Number(group.x) || 120,
      y: Number(group.y) || 80,
      items_json: JSON.stringify(Array.isArray(group.items) ? group.items : []),
      is_open: group.is_open ? 1 : 0,
      now: new Date().toISOString()
    });
  }

  deleteDesktopGroup(groupId) {
    this.db.prepare('DELETE FROM desktop_groups WHERE group_id = ?').run(String(groupId));
  }

  // File associations
  listAssociations() {
    return this.db.prepare('SELECT * FROM file_associations ORDER BY ext ASC').all();
  }

  setAssociation(ext, appId, displayName = '') {
    const normExt = String(ext || '').trim().toLowerCase();
    const safeExt = normExt.startsWith('.') ? normExt : '.' + normExt;
    this.db.prepare(
      `INSERT INTO file_associations (ext, app_id, display_name, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(ext) DO UPDATE SET app_id = excluded.app_id, display_name = excluded.display_name, updated_at = excluded.updated_at`
    ).run(safeExt, String(appId), String(displayName || appId), new Date().toISOString());
  }

  // Windows shortcuts
  listWindowsShortcuts() {
    return this.db.prepare('SELECT * FROM windows_shortcuts ORDER BY label ASC').all();
  }

  saveWindowsShortcut(sc) {
    this.db.prepare(
      `INSERT INTO windows_shortcuts (shortcut_id, label, target_path, args, working_dir, icon_hint, is_on_desktop, x, y, updated_at)
       VALUES (@shortcut_id, @label, @target_path, @args, @working_dir, @icon_hint, @is_on_desktop, @x, @y, @now)
       ON CONFLICT(shortcut_id) DO UPDATE SET
         label = excluded.label, target_path = excluded.target_path, args = excluded.args,
         working_dir = excluded.working_dir, icon_hint = excluded.icon_hint,
         is_on_desktop = excluded.is_on_desktop, x = excluded.x, y = excluded.y, updated_at = excluded.updated_at`
    ).run({
      shortcut_id: String(sc.shortcut_id),
      label: String(sc.label || '바로가기'),
      target_path: String(sc.target_path || ''),
      args: String(sc.args || ''),
      working_dir: String(sc.working_dir || ''),
      icon_hint: String(sc.icon_hint || 'app'),
      is_on_desktop: sc.is_on_desktop ? 1 : 0,
      x: Number.isFinite(sc.x) ? Math.round(sc.x) : null,
      y: Number.isFinite(sc.y) ? Math.round(sc.y) : null,
      now: new Date().toISOString()
    });
  }

  deleteWindowsShortcut(shortcutId) {
    this.db.prepare('DELETE FROM windows_shortcuts WHERE shortcut_id = ?').run(String(shortcutId));
  }

  // Media playlists & state
  listPlaylists() {
    return this.db.prepare('SELECT * FROM media_playlists ORDER BY name ASC').all().map(r => ({
      ...r,
      items: JSON.parse(r.items_json || '[]')
    }));
  }

  savePlaylist(pl) {
    this.db.prepare(
      `INSERT INTO media_playlists (playlist_id, name, items_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(playlist_id) DO UPDATE SET name = excluded.name, items_json = excluded.items_json, updated_at = excluded.updated_at`
    ).run(String(pl.playlist_id), String(pl.name || '재생 목록'), JSON.stringify(pl.items || []), new Date().toISOString());
  }

  deletePlaylist(playlistId) {
    this.db.prepare('DELETE FROM media_playlists WHERE playlist_id = ?').run(String(playlistId));
  }

  getMediaState() {
    return this.db.prepare('SELECT * FROM media_state WHERE id = 1').get();
  }

  saveMediaState(st) {
    this.db.prepare(
      `UPDATE media_state SET last_track_key = ?, last_position_sec = ?, volume = ?, shuffle = ?, repeat_mode = ?, updated_at = ?
       WHERE id = 1`
    ).run(
      String(st.last_track_key || ''),
      Math.max(0, Number(st.last_position_sec) || 0),
      Math.min(1, Math.max(0, Number(st.volume ?? 0.8))),
      st.shuffle ? 1 : 0,
      ['off', 'all', 'one'].includes(st.repeat_mode) ? st.repeat_mode : 'off',
      new Date().toISOString()
    );
  }

  async backupToFile(destFile) {
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    await this.db.backup(destFile);
    return destFile;
  }

  reopenFromFile(srcFile) {
    this.close();
    fs.copyFileSync(srcFile, this.paths.dbFile);
    this.db = new Database(this.paths.dbFile);
    this.db.pragma('journal_mode = WAL');
    this.migrate();
    return this.integrityCheck();
  }

  close() {
    try { this.db.close(); } catch {}
  }
}

module.exports = { TTDatabase, MLOSDatabase: TTDatabase, SCHEMA_V4, DEFAULT_ASSOCIATIONS };
