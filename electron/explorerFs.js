const fs = require('fs');
const path = require('path');

function sanitizeBaseName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('이름이 비어 있습니다.');
  const base = path.basename(name.trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  if (!base || base === '.' || base === '..') throw new Error('유효하지 않은 이름입니다.');
  return base;
}

function canonicalKey(p) {
  const n = path.resolve(String(p || ''));
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function isSamePath(a, b) {
  return canonicalKey(a) === canonicalKey(b);
}

function isInsideOrEqual(rootDir, targetPath) {
  const r = canonicalKey(rootDir);
  const t = canonicalKey(targetPath);
  return t === r || t.startsWith(r + path.sep);
}

function assertAllowedPath(allowedRoots, targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('경로가 비어 있습니다.');
  }
  const resolved = path.resolve(targetPath);
  const ok = allowedRoots.some(root => root && isInsideOrEqual(root, resolved));
  if (!ok) throw new Error('허용된 사용자 폴더 밖의 경로입니다.');
  return resolved;
}

function renameOrMoveSync(src, dst) {
  try {
    fs.renameSync(src, dst);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      // Cross-drive move (e.g. D:\ -> C:\Users\...\Desktop on Windows)
      fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
      fs.rmSync(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

function isShortcutFile(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return ext === '.lnk' || ext === '.url';
}

function nextUniqueFolderName(parentDir, baseName = '새 폴더') {
  const safeBase = sanitizeBaseName(baseName);
  if (!fs.existsSync(path.join(parentDir, safeBase))) return safeBase;
  let n = 2;
  while (fs.existsSync(path.join(parentDir, `${safeBase} (${n})`))) {
    n++;
  }
  return `${safeBase} (${n})`;
}

function createFolderUnique(allowedRoots, parentDir, baseName = '새 폴더') {
  const parent = assertAllowedPath(allowedRoots, parentDir);
  if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) {
    throw new Error('상위 폴더를 찾을 수 없습니다.');
  }
  const name = nextUniqueFolderName(parent, baseName);
  const fullPath = path.join(parent, name);
  fs.mkdirSync(fullPath, { recursive: false });
  return { ok: true, name, path: fullPath, parent };
}

function listDirectoryExact(allowedRoots, dirPath, classifyFn) {
  const target = assertAllowedPath(allowedRoots, dirPath);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error('폴더를 찾을 수 없습니다.');
  }
  const entries = [];
  for (const ent of fs.readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, ent.name);
    let sizeBytes = 0;
    let modifiedAt = '';
    try {
      const st = fs.lstatSync(full);
      sizeBytes = ent.isDirectory() ? 0 : st.size;
      modifiedAt = st.mtime.toISOString();
    } catch {}
    entries.push({
      name: ent.name,
      path: full,
      parent: target,
      isDirectory: ent.isDirectory(),
      isShortcut: isShortcutFile(ent.name),
      kind: ent.isDirectory() ? 'folder' : (classifyFn ? classifyFn(ent.name) : 'file'),
      sizeBytes,
      modifiedAt
    });
  }
  return { path: target, entries: dedupeEntriesByPath(entries) };
}

function renameExact(allowedRoots, itemPath, newName) {
  const src = assertAllowedPath(allowedRoots, itemPath);
  if (!fs.existsSync(src)) throw new Error('원본 항목을 찾을 수 없습니다.');
  const safeNew = sanitizeBaseName(newName);
  const parent = path.dirname(src);
  const dst = path.join(parent, safeNew);
  if (isSamePath(src, dst)) return { ok: true, name: safeNew, path: dst };
  if (fs.existsSync(dst)) {
    throw new Error(`같은 위치에 '${safeNew}' 항목이 이미 있습니다.`);
  }
  renameOrMoveSync(src, dst);
  return { ok: true, name: safeNew, oldPath: src, path: dst };
}

function moveExact(allowedRoots, srcPath, destParentDir) {
  const src = assertAllowedPath(allowedRoots, srcPath);
  const dstParent = assertAllowedPath(allowedRoots, destParentDir);
  if (!fs.existsSync(src)) throw new Error('이동할 항목을 찾을 수 없습니다.');
  if (!fs.existsSync(dstParent) || !fs.statSync(dstParent).isDirectory()) {
    throw new Error('도착 폴더가 존재하지 않습니다.');
  }
  const st = fs.lstatSync(src);
  const name = path.basename(src);
  const dst = path.join(dstParent, name);
  if (isSamePath(src, dst)) return { ok: true, name, oldPath: src, path: dst, destParent: dstParent, unchanged: true };
  if (st.isDirectory() && isInsideOrEqual(src, dstParent)) {
    throw new Error('폴더를 자기 자신이나 하위 폴더 안으로 이동할 수 없습니다.');
  }
  if (fs.existsSync(dst)) {
    throw new Error(`도착 폴더에 '${name}' 항목이 이미 존재합니다. 기존 위치에 유지되었습니다.`);
  }
  renameOrMoveSync(src, dst);
  return { ok: true, name, oldPath: src, path: dst, destParent: dstParent, isShortcut: isShortcutFile(src) };
}

function deleteExact(allowedRoots, itemPath) {
  const target = assertAllowedPath(allowedRoots, itemPath);
  if (!fs.existsSync(target)) return { ok: false, error: '항목이 이미 없습니다.' };
  const isRoot = allowedRoots.some(r => r && isSamePath(r, target));
  if (isRoot) throw new Error('기본 시스템 폴더는 삭제할 수 없습니다.');
  fs.rmSync(target, { recursive: true, force: true });
  return { ok: true, deletedPath: target };
}

function nextUniqueFileName(parentDir, rawName, isCopy = false) {
  const safe = sanitizeBaseName(rawName);
  const ext = path.extname(safe);
  const stem = path.basename(safe, ext);
  const baseCandidate = isCopy ? `${stem} - 복사본${ext}` : safe;
  if (!isCopy && !fs.existsSync(path.join(parentDir, safe))) return safe;
  if (isCopy && !fs.existsSync(path.join(parentDir, baseCandidate))) return baseCandidate;
  let n = 2;
  while (fs.existsSync(path.join(parentDir, isCopy ? `${stem} - 복사본 (${n})${ext}` : `${stem} (${n})${ext}`))) {
    n++;
  }
  return isCopy ? `${stem} - 복사본 (${n})${ext}` : `${stem} (${n})${ext}`;
}

function moveWithAutoNumber(allowedRoots, srcPath, destParentDir) {
  const src = assertAllowedPath(allowedRoots, srcPath);
  const dstParent = assertAllowedPath(allowedRoots, destParentDir);
  if (!fs.existsSync(src)) throw new Error('이동할 항목을 찾을 수 없습니다.');
  if (!fs.existsSync(dstParent) || !fs.statSync(dstParent).isDirectory()) {
    throw new Error('도착 폴더가 존재하지 않습니다.');
  }
  const st = fs.lstatSync(src);
  const isDir = st.isDirectory();
  if (isDir && isInsideOrEqual(src, dstParent)) {
    throw new Error('폴더를 자기 자신이나 하위 폴더 안으로 이동할 수 없습니다.');
  }
  const origName = path.basename(src);
  if (isSamePath(path.dirname(src), dstParent)) {
    return { ok: true, name: origName, oldPath: src, path: src, destParent: dstParent, unchanged: true, isShortcut: isShortcutFile(src) };
  }
  const finalName = isDir
    ? nextUniqueFolderName(dstParent, origName)
    : nextUniqueFileName(dstParent, origName, false);
  const dst = path.join(dstParent, finalName);
  renameOrMoveSync(src, dst);
  return {
    ok: true,
    name: finalName,
    oldPath: src,
    path: dst,
    destParent: dstParent,
    renamed: finalName !== origName,
    isShortcut: isShortcutFile(src)
  };
}

function copyWithAutoNumber(allowedRoots, srcPath, destParentDir) {
  const src = assertAllowedPath(allowedRoots, srcPath);
  const dstParent = assertAllowedPath(allowedRoots, destParentDir);
  if (!fs.existsSync(src)) throw new Error('복사할 항목을 찾을 수 없습니다.');
  if (!fs.existsSync(dstParent) || !fs.statSync(dstParent).isDirectory()) {
    throw new Error('도착 폴더가 존재하지 않습니다.');
  }
  const st = fs.lstatSync(src);
  const isDir = st.isDirectory();
  if (isDir && isInsideOrEqual(src, dstParent)) {
    throw new Error('폴더를 자기 자신이나 하위 폴더 안으로 복사할 수 없습니다.');
  }
  const origName = path.basename(src);
  const finalName = isDir
    ? nextUniqueFolderName(dstParent, origName)
    : nextUniqueFileName(dstParent, origName, true);
  const dst = path.join(dstParent, finalName);
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
  return { ok: true, name: finalName, oldPath: src, path: dst, destParent: dstParent, isShortcut: isShortcutFile(src) };
}

function computeDirStats(dirPath, limit = 5000) {
  let totalBytes = 0;
  let fileCount = 0;
  let folderCount = 0;
  const stack = [dirPath];
  while (stack.length && (fileCount + folderCount) < limit) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        folderCount++;
        stack.push(full);
      } else {
        fileCount++;
        try { totalBytes += fs.lstatSync(full).size; } catch {}
      }
    }
  }
  return { totalBytes, fileCount, folderCount };
}

function getProperties(allowedRoots, itemPath, classifyFn) {
  const target = assertAllowedPath(allowedRoots, itemPath);
  if (!fs.existsSync(target)) throw new Error('항목을 찾을 수 없습니다.');
  const st = fs.lstatSync(target);
  const isDirectory = st.isDirectory();
  const name = path.basename(target);
  const kind = isDirectory ? '파일 폴더' : (classifyFn ? classifyFn(name) : '일반 파일');
  let sizeBytes = st.size;
  let fileCount = 0;
  let folderCount = 0;
  if (isDirectory) {
    const ds = computeDirStats(target);
    sizeBytes = ds.totalBytes;
    fileCount = ds.fileCount;
    folderCount = ds.folderCount;
  }
  const readOnly = (st.mode & 0o222) === 0;
  const hidden = name.startsWith('.');
  return {
    name,
    path: target,
    isDirectory,
    isShortcut: isShortcutFile(target),
    kind,
    sizeBytes,
    fileCount,
    folderCount,
    createdAt: (st.birthtime || st.ctime).toISOString(),
    modifiedAt: st.mtime.toISOString(),
    readOnly,
    hidden
  };
}

function batchMove(allowedRoots, srcPaths, destParentDir) {
  const results = [];
  const errors = [];
  for (const sp of (Array.isArray(srcPaths) ? srcPaths : [])) {
    try { results.push(moveWithAutoNumber(allowedRoots, sp, destParentDir)); }
    catch (err) { errors.push({ path: sp, error: err.message }); }
  }
  return { ok: errors.length === 0, results, errors };
}

function batchCopy(allowedRoots, srcPaths, destParentDir) {
  const results = [];
  const errors = [];
  for (const sp of (Array.isArray(srcPaths) ? srcPaths : [])) {
    try { results.push(copyWithAutoNumber(allowedRoots, sp, destParentDir)); }
    catch (err) { errors.push({ path: sp, error: err.message }); }
  }
  return { ok: errors.length === 0, results, errors };
}

function batchDelete(allowedRoots, itemPaths) {
  const results = [];
  const errors = [];
  for (const ip of (Array.isArray(itemPaths) ? itemPaths : [])) {
    try { results.push(deleteExact(allowedRoots, ip)); }
    catch (err) { errors.push({ path: ip, error: err.message }); }
  }
  return { ok: errors.length === 0, results, errors };
}

function dedupeEntriesByPath(entries) {
  const seen = new Set();
  const out = [];
  for (const ent of (Array.isArray(entries) ? entries : [])) {
    const key = canonicalKey(ent.path || ent.name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ent);
  }
  return out;
}

function moveShortcutOnly(allowedRoots, lnkPath, destParentDir) {
  const src = assertAllowedPath(allowedRoots, lnkPath);
  if (!isShortcutFile(src)) {
    throw new Error('바로가기(.lnk/.url) 파일만 바로가기 전용 이동을 사용할 수 있습니다.');
  }
  // Moves ONLY the shortcut file itself; NEVER touches the target EXE/installed program!
  const res = moveWithAutoNumber(allowedRoots, src, destParentDir);
  return { ...res, movedShortcutOnly: true, targetProgramUntouched: true };
}

function writeOrMoveVirtualToDir(allowedRoots, { name, content, isImageDataUrl, existingPath, isDirectory }, destParentDir) {
  const dstParent = assertAllowedPath(allowedRoots, destParentDir);
  if (!fs.existsSync(dstParent) || !fs.statSync(dstParent).isDirectory()) {
    fs.mkdirSync(dstParent, { recursive: true });
  }
  // 1. If the real file/folder already exists on disk in an allowed root, move it cleanly!
  if (existingPath && typeof existingPath === 'string') {
    const src = assertAllowedPath(allowedRoots, existingPath);
    if (fs.existsSync(src)) {
      if (isShortcutFile(src)) {
        return moveShortcutOnly(allowedRoots, src, dstParent);
      }
      return moveWithAutoNumber(allowedRoots, src, dstParent);
    }
  }
  // 2. If it's a virtual folder created inside T-T, create the real folder on disk
  if (isDirectory) {
    return createFolderUnique(allowedRoots, dstParent, name || '새 폴더');
  }
  // 3. Otherwise materialize the virtual file content onto the real destination folder
  const safeOrig = sanitizeBaseName(name || '새 파일.txt');
  const finalName = nextUniqueFileName(dstParent, safeOrig, false);
  const dst = path.join(dstParent, finalName);
  if (isImageDataUrl && typeof content === 'string' && content.startsWith('data:image/')) {
    const buf = Buffer.from(content.split(',')[1] || '', 'base64');
    fs.writeFileSync(dst, buf);
  } else {
    const buf = Buffer.from(String(content ?? ''), 'utf8');
    fs.writeFileSync(dst, buf);
  }
  return {
    ok: true,
    name: finalName,
    oldPath: existingPath || null,
    path: dst,
    destParent: dstParent,
    renamed: finalName !== safeOrig,
    materialized: true
  };
}


function importExternalFiles(allowedRoots, srcPaths, destParentDir) {
  const dstParent = assertAllowedPath(allowedRoots, destParentDir);
  if (!fs.existsSync(dstParent) || !fs.statSync(dstParent).isDirectory()) {
    fs.mkdirSync(dstParent, { recursive: true });
  }
  const results = [];
  const errors = [];
  for (const rawSrc of (Array.isArray(srcPaths) ? srcPaths : [])) {
    try {
      if (!rawSrc || typeof rawSrc !== 'string') continue;
      const src = path.resolve(rawSrc);
      if (!fs.existsSync(src)) {
        errors.push({ path: rawSrc, error: '원본 파일을 찾을 수 없습니다.' });
        continue;
      }
      const st = fs.lstatSync(src);
      const isDir = st.isDirectory();
      if (isDir && isInsideOrEqual(src, dstParent)) {
        errors.push({ path: src, error: '폴더를 자기 자신이나 하위 폴더 안으로 복사할 수 없습니다.' });
        continue;
      }
      const origName = path.basename(src);
      if (isSamePath(path.dirname(src), dstParent)) {
        results.push({ ok: true, name: origName, path: src, isDirectory: isDir, unchanged: true });
        continue;
      }
      const finalName = isDir
        ? nextUniqueFolderName(dstParent, origName)
        : nextUniqueFileName(dstParent, origName, false);
      const dst = path.join(dstParent, finalName);
      fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
      results.push({
        ok: true,
        name: finalName,
        oldPath: src,
        path: dst,
        destParent: dstParent,
        isDirectory: isDir,
        isShortcut: isShortcutFile(src),
        renamed: finalName !== origName
      });
    } catch (err) {
      errors.push({ path: rawSrc, error: err.message });
    }
  }
  return { ok: errors.length === 0, results, errors };
}

module.exports = {
  canonicalKey,
  isSamePath,
  isShortcutFile,
  renameOrMoveSync,
  dedupeEntriesByPath,
  moveShortcutOnly,
  writeOrMoveVirtualToDir,
  importExternalFiles,
  getProperties,
  batchMove,
  batchCopy,
  batchDelete,
  nextUniqueFileName,
  moveWithAutoNumber,
  copyWithAutoNumber,
  sanitizeBaseName,
  isInsideOrEqual,
  assertAllowedPath,
  nextUniqueFolderName,
  createFolderUnique,
  listDirectoryExact,
  renameExact,
  moveExact,
  deleteExact
};
