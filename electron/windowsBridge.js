const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { shell } = require('electron');
const { appendLog } = require('./storage');

const ALLOWED_EXEC_EXTS = new Set(['.exe', '.msi', '.lnk']);

const BUILTIN_WINDOWS_APPS = [
  { id: 'win_notepad', label: '메모장', exe: 'notepad.exe', iconHint: 'doc' },
  { id: 'win_calc', label: '계산기', exe: 'calc.exe', iconHint: 'calc' },
  { id: 'win_paint', label: '그림판', exe: 'mspaint.exe', iconHint: 'paint' },
  { id: 'win_explorer', label: '파일 탐색기', exe: 'explorer.exe', iconHint: 'folder' }
];

function classifyFileKind(filePath) {
  if (!filePath) return 'file';
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.lnk') return 'shortcut';
  if (ext === '.exe' || ext === '.msi') return 'executable';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'].includes(ext)) return 'image';
  if (['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac', '.wma'].includes(ext)) return 'audio';
  if (['.mp4', '.webm', '.mov', '.mkv', '.avi'].includes(ext)) return 'video';
  if (['.txt', '.md', '.log', '.json', '.csv', '.pdf', '.doc', '.docx'].includes(ext)) return 'document';
  return 'file';
}

function validateExecutablePath(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('실행 경로가 비어 있습니다.');
  }
  const raw = targetPath.trim();
  if (raw.includes('\0') || /[;&|`$<>]/.test(raw)) {
    throw new Error('허용되지 않은 문자가 포함된 경로입니다.');
  }
  const normalized = path.normalize(raw);
  const ext = path.extname(normalized).toLowerCase();
  if (!ALLOWED_EXEC_EXTS.has(ext)) {
    throw new Error(`실행이 허용되지 않은 확장자입니다: ${ext || '(없음)'}`);
  }
  if (!path.isAbsolute(normalized)) {
    throw new Error('절대 경로만 검증할 수 있습니다.');
  }
  if (normalized.startsWith('\\\\')) {
    throw new Error('네트워크 UNC 경로의 직접 실행은 차단되었습니다.');
  }
  if (!fs.existsSync(normalized)) {
    throw new Error('파일을 찾을 수 없습니다.');
  }
  return { normalized, ext };
}

function resolveShortcutLink(lnkPath) {
  if (process.platform !== 'win32') {
    return { supported: false, error: 'Windows 환경에서만 .lnk 바로가기를 읽을 수 있습니다.' };
  }
  const { normalized, ext } = validateExecutablePath(lnkPath);
  if (ext !== '.lnk') throw new Error('.lnk 파일만 읽을 수 있습니다.');
  const details = shell.readShortcutLink(normalized);
  return {
    supported: true,
    shortcutPath: normalized,
    target: details.target || '',
    args: details.args || '',
    cwd: details.cwd || '',
    description: details.description || ''
  };
}

function collectLnkFiles(rootDir, maxItems = 120) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length && out.length < maxItems) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (out.length >= maxItems) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.name.toLowerCase().endsWith('.lnk')) {
        const lower = ent.name.toLowerCase();
        if (lower.includes('uninstall') || lower.includes('제거')) continue;
        out.push({
          label: path.basename(ent.name, '.lnk'),
          shortcutPath: full
        });
      }
    }
  }
  return out;
}

function listInstalledPrograms() {
  if (process.platform !== 'win32') {
    return {
      supported: false,
      platform: process.platform,
      message: '현재 환경은 Windows가 아닙니다. Windows에서 T-T를 실행하면 설치된 프로그램과 .lnk 바로가기를 검색할 수 있습니다.',
      programs: []
    };
  }

  const results = [];
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const sys32 = path.join(winDir, 'System32');
  for (const app of BUILTIN_WINDOWS_APPS) {
    const p1 = path.join(sys32, app.exe);
    const p2 = path.join(winDir, app.exe);
    const found = fs.existsSync(p1) ? p1 : (fs.existsSync(p2) ? p2 : null);
    if (found) {
      results.push({
        id: app.id,
        label: app.label,
        targetPath: found,
        shortcutPath: '',
        source: 'windows-builtin',
        iconHint: app.iconHint
      });
    }
  }

  const startMenuDirs = [
    process.env.PROGRAMDATA ? path.join(process.env.PROGRAMDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : '',
    process.env.APPDATA ? path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : ''
  ].filter(Boolean);

  const seen = new Set(results.map(r => r.label.toLowerCase()));
  for (const sm of startMenuDirs) {
    for (const item of collectLnkFiles(sm, 100)) {
      if (seen.has(item.label.toLowerCase())) continue;
      try {
        const info = shell.readShortcutLink(item.shortcutPath);
        if (!info.target || !info.target.toLowerCase().endsWith('.exe')) continue;
        seen.add(item.label.toLowerCase());
        results.push({
          id: 'lnk_' + Buffer.from(item.shortcutPath).toString('base64url').slice(0, 18),
          label: item.label,
          targetPath: info.target,
          shortcutPath: item.shortcutPath,
          source: 'start-menu',
          iconHint: 'app'
        });
      } catch {}
    }
  }

  return { supported: true, platform: 'win32', message: '', programs: results };
}

async function launchProgram(targetPath, confirmed = false) {
  if (process.platform !== 'win32') {
    return { ok: false, supported: false, error: '실제 Windows 프로그램 실행은 Windows 환경에서만 동작합니다.' };
  }
  const { normalized, ext } = validateExecutablePath(targetPath);

  if (!confirmed) {
    return {
      ok: false,
      needsConfirmation: true,
      targetPath: normalized,
      name: path.basename(normalized),
      ext,
      reason: ext === '.msi'
        ? '설치 패키지(.msi)를 수동으로 실행하려고 합니다. 신뢰하는 파일인지 확인하세요.'
        : '외부 실행 파일을 시작하려고 합니다. 신뢰하는 프로그램인지 확인하세요.'
    };
  }

  appendLog('INFO', `User confirmed launch: ${normalized}`);
  if (ext === '.lnk' || ext === '.msi') {
    const errMsg = await shell.openPath(normalized);
    if (errMsg) return { ok: false, error: errMsg };
    return { ok: true, targetPath: normalized, method: 'shell.openPath' };
  }

  const child = spawn(normalized, [], {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: false
  });
  child.unref();
  return { ok: true, targetPath: normalized, method: 'spawn-detached' };
}

function getRunningProcessNames() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve({ supported: false, names: [] });
    execFile('tasklist.exe', ['/FO', 'CSV', '/NH'], { timeout: 4000 }, (err, stdout) => {
      if (err) return resolve({ supported: true, names: [] });
      const names = new Set();
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const m = line.match(/^"([^"]+)"/);
        if (m) names.add(m[1].toLowerCase());
      }
      resolve({ supported: true, names: [...names] });
    });
  });
}

module.exports = {
  classifyFileKind,
  validateExecutablePath,
  resolveShortcutLink,
  listInstalledPrograms,
  launchProgram,
  getRunningProcessNames
};
