const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const GUEST_EXECUTABLE_EXTENSIONS = new Set(['.appimage', '.sh']);
const WINDOWS_EXECUTABLE_EXTENSIONS = new Set(['.exe', '.msi']);

function launchGuestFile(targetPath, {
  confirmed = false,
  platform = process.platform,
  spawnFn = spawn,
  chmodFn = fs.chmodSync,
  existsFn = fs.existsSync
} = {}) {
  const target = String(targetPath || '');
  const ext = path.extname(target).toLowerCase();

  if (platform === 'win32') return { handled: false };

  if (WINDOWS_EXECUTABLE_EXTENSIONS.has(ext)) {
    return {
      handled: true,
      ok: false,
      supported: false,
      error: 'Windows 실행 파일은 T-T OS 내부에서 직접 실행할 수 없습니다. Linux용 프로그램을 사용해 주세요.'
    };
  }

  if (!GUEST_EXECUTABLE_EXTENSIONS.has(ext)) return { handled: false };
  if (!path.isAbsolute(target)) {
    return { handled: true, ok: false, error: '실행 파일 경로가 올바르지 않습니다.' };
  }
  if (!existsFn(target)) {
    return { handled: true, ok: false, error: '실행 파일을 찾을 수 없습니다.' };
  }
  if (!confirmed) {
    return {
      handled: true,
      ok: false,
      needsConfirmation: true,
      filename: path.basename(target),
      targetPath: target,
      reason: '다운로드한 Linux 실행 파일입니다. 신뢰할 수 있는 출처의 파일인지 확인한 뒤 실행하세요.'
    };
  }

  try {
    if (ext === '.appimage') chmodFn(target, 0o755);
    const child = ext === '.appimage'
      ? spawnFn(target, [], { detached: true, stdio: 'ignore', cwd: path.dirname(target) })
      : spawnFn('/bin/bash', [target], { detached: true, stdio: 'ignore', cwd: path.dirname(target) });
    child?.unref?.();
    return { handled: true, ok: true, targetPath: target, guestNative: true };
  } catch (err) {
    return { handled: true, ok: false, error: err?.message || String(err) };
  }
}

module.exports = { launchGuestFile, GUEST_EXECUTABLE_EXTENSIONS, WINDOWS_EXECUTABLE_EXTENSIONS };
