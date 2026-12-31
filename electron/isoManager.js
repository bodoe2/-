const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const OFFICIAL_MS_DOWNLOAD_PAGE = 'https://www.microsoft.com/ko-kr/software-download/windows11';
const OFFICIAL_MS_HOSTS = [
  'microsoft.com',
  'www.microsoft.com',
  'windowsupdate.com',
  'delivery.mp.microsoft.com',
  'software.download.prss.microsoft.com',
  'software-static.download.prss.microsoft.com',
  'download.microsoft.com',
  'fwlink.microsoft.com'
];

// Real Windows 11 ISO is typically 4.5GB - 6.5GB; reject tiny HTML/error pages.
const MIN_WINDOWS_ISO_BYTES = 3.5 * 1024 * 1024 * 1024;
const ISO_HEADER_OFFSETS = [0x8001, 0x8801, 0x9001];

function isOfficialMicrosoftUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return OFFICIAL_MS_HOSTS.some(allowed => host === allowed || host.endsWith('.' + allowed));
  } catch {
    return false;
  }
}

/**
 * Verifies ISO 9660 ("CD001") or UDF ("BEA01"/"NSR02"/"NSR03") volume descriptor signatures.
 * Guarantees an HTML error page or truncated download is never accepted as a valid Windows ISO.
 */
function checkIsoHeader(filePath) {
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 0x9800) {
      return { hasSignature: false, format: 'unknown', reason: '파일 크기가 너무 작습니다 (ISO 헤더 없음).' };
    }
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(6);
    for (const off of ISO_HEADER_OFFSETS) {
      fs.readSync(fd, buf, 0, 5, off);
      const sig = buf.subarray(0, 5).toString('ascii');
      if (sig === 'CD001') {
        return { hasSignature: true, format: 'ISO9660', offset: off };
      }
      if (sig === 'BEA01' || sig === 'NSR02' || sig === 'NSR03') {
        return { hasSignature: true, format: 'UDF', offset: off };
      }
    }
    // Check first 512 bytes to provide helpful error when an HTML error page was saved by mistake
    const head = Buffer.alloc(256);
    fs.readSync(fd, head, 0, 256, 0);
    const headText = head.toString('utf8').toLowerCase();
    if (headText.includes('<html') || headText.includes('<!doctype') || headText.includes('<head')) {
      return { hasSignature: false, format: 'html', reason: 'ISO 파일 대신 웹 페이지(HTML)가 다운로드되었습니다. 다운로드 링크 만료 또는 네트워크 차단 가능성이 있습니다.' };
    }
    return { hasSignature: false, format: 'unknown', reason: '유효한 ISO 9660 / UDF 부팅 헤더(CD001/BEA01/NSR02)가 없습니다.' };
  } catch (err) {
    return { hasSignature: false, format: 'error', reason: err.message };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function validateIsoFile(filePath, { minBytes = MIN_WINDOWS_ISO_BYTES, expectedSha256 = '' } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { valid: false, exists: false, sizeBytes: 0, reason: 'ISO 파일이 존재하지 않습니다.' };
  }
  let sizeBytes = 0;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { valid: false, exists: false, sizeBytes: 0, reason: 'ISO 경로가 일반 파일이 아닙니다.' };
    sizeBytes = st.size;
  } catch (err) {
    return { valid: false, exists: false, sizeBytes: 0, reason: err.message };
  }

  const header = checkIsoHeader(filePath);
  if (!header.hasSignature) {
    return {
      valid: false,
      exists: true,
      sizeBytes,
      format: header.format,
      reason: header.reason
    };
  }

  if (sizeBytes < minBytes) {
    const gb = (sizeBytes / (1024 ** 3)).toFixed(2);
    const minGb = (minBytes / (1024 ** 3)).toFixed(2);
    return {
      valid: false,
      exists: true,
      sizeBytes,
      format: header.format,
      reason: `ISO 파일이 불완전합니다 (${gb} GB / 최소 ${minGb} GB 필요). 다운로드가 중단되었을 수 있습니다.`
    };
  }

  if (expectedSha256) {
    return {
      valid: true,
      exists: true,
      sizeBytes,
      format: header.format,
      sha256Pending: true,
      expectedSha256: expectedSha256.toLowerCase()
    };
  }

  return {
    valid: true,
    exists: true,
    sizeBytes,
    format: header.format,
    sizeGb: +(sizeBytes / (1024 ** 3)).toFixed(2)
  };
}

function computeFileSha256(filePath, onProgress = null) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let total = 0;
    try { total = fs.statSync(filePath).size; } catch (err) { return reject(err); }
    let read = 0;
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => {
      hash.update(chunk);
      read += chunk.length;
      if (typeof onProgress === 'function' && total > 0) {
        onProgress(Math.round((read / total) * 100));
      }
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

function findExistingValidIso(isoDir, preferredName = 'Windows11.iso') {
  if (!isoDir) return { found: false, path: '', validation: null, invalidFound: [] };
  fs.mkdirSync(isoDir, { recursive: true });
  const preferredPath = path.join(isoDir, preferredName);
  const invalidFound = [];

  const checkList = [];
  if (fs.existsSync(preferredPath)) checkList.push(preferredPath);
  try {
    for (const ent of fs.readdirSync(isoDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (!ent.name.toLowerCase().endsWith('.iso')) continue;
      const full = path.join(isoDir, ent.name);
      if (full !== preferredPath) checkList.push(full);
    }
  } catch {}

  for (const fp of checkList) {
    const v = validateIsoFile(fp);
    if (v.valid) {
      return { found: true, path: fp, fileName: path.basename(fp), validation: v, invalidFound };
    }
    invalidFound.push({ path: fp, fileName: path.basename(fp), reason: v.reason, sizeBytes: v.sizeBytes });
  }
  return { found: false, path: preferredPath, fileName: preferredName, validation: null, invalidFound };
}

/**
 * Streams an official Microsoft HTTPS ISO download to `<targetPath>.part`,
 * reports live progress, rejects HTML/redirect errors, validates ISO9660/UDF + size,
 * and atomically promotes to `<targetPath>` only after verification succeeds.
 */
class IsoManager {
  constructor(isoDir, { preferredName = 'Windows11.iso', onProgress = null, log = null } = {}) {
    this.isoDir = isoDir;
    this.preferredName = preferredName;
    this.targetPath = path.join(isoDir, preferredName);
    this.partPath = `${this.targetPath}.part`;
    this.onProgress = typeof onProgress === 'function' ? onProgress : () => {};
    this.log = typeof log === 'function' ? log : () => {};
    this.activeReq = null;
    this.cancelled = false;
    this.state = 'idle'; // idle | downloading | verifying | ready | error | cancelled
    this.progress = 0;
    this.receivedBytes = 0;
    this.totalBytes = 0;
    this.lastError = '';
  }

  ensureIsoDir() {
    fs.mkdirSync(this.isoDir, { recursive: true });
    return this.isoDir;
  }

  getStatus() {
    this.ensureIsoDir();
    const existing = findExistingValidIso(this.isoDir, this.preferredName);
    return {
      isoDir: this.isoDir,
      targetPath: this.targetPath,
      officialDownloadPage: OFFICIAL_MS_DOWNLOAD_PAGE,
      exists: existing.found,
      valid: existing.found,
      activePath: existing.found ? existing.path : '',
      invalidFiles: existing.invalidFound,
      state: existing.found ? 'ready' : this.state,
      progress: existing.found ? 100 : this.progress,
      receivedBytes: this.receivedBytes,
      totalBytes: this.totalBytes,
      lastError: this.lastError
    };
  }

  emit(extra = {}) {
    const payload = {
      state: this.state,
      progress: this.progress,
      receivedBytes: this.receivedBytes,
      totalBytes: this.totalBytes,
      targetPath: this.targetPath,
      lastError: this.lastError,
      ...extra
    };
    try { this.onProgress(payload); } catch {}
    return payload;
  }


  /**
   * Safely removes downloaded .iso / .iso.part files ONLY inside this.isoDir
   * to reclaim disk space after Windows installation is verified.
   */
  deleteIsoFiles() {
    this.ensureIsoDir();
    const resolvedDir = path.resolve(this.isoDir);
    const removed = [];
    let freedBytes = 0;
    for (const ent of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const lower = ent.name.toLowerCase();
      if (!lower.endsWith('.iso') && !lower.endsWith('.iso.part')) continue;
      const full = path.resolve(resolvedDir, ent.name);
      if (!full.startsWith(resolvedDir + path.sep)) continue;
      try {
        freedBytes += fs.statSync(full).size;
        fs.unlinkSync(full);
        removed.push(ent.name);
      } catch (err) {
        this.log('WARN', `Failed to remove ISO file ${full}: ${err.message}`);
      }
    }
    if (removed.length) {
      this.state = 'idle';
      this.progress = 0;
      this.log('INFO', `Cleaned up ISO files (${(freedBytes / (1024 ** 3)).toFixed(2)} GB freed): ${removed.join(', ')}`);
    }
    return { ok: true, removed, freedBytes, freedGb: +(freedBytes / (1024 ** 3)).toFixed(2) };
  }

  cancel() {
    this.cancelled = true;
    if (this.activeReq) {
      try { this.activeReq.destroy(); } catch {}
      this.activeReq = null;
    }
    this.state = 'cancelled';
    this.emit({ message: 'ISO 다운로드가 취소되었습니다.' });
  }

  downloadFromOfficialUrl(url, { expectedSha256 = '', redirectsLeft = 6 } = {}) {
    this.ensureIsoDir();
    if (!isOfficialMicrosoftUrl(url)) {
      this.state = 'error';
      this.lastError = '보안 정책: 공식 Microsoft HTTPS 배포 주소가 아니므로 다운로드를 거부했습니다.';
      this.emit();
      return Promise.resolve({ ok: false, error: this.lastError });
    }
    if (this.state === 'downloading') {
      return Promise.resolve({ ok: false, error: '이미 ISO 다운로드가 진행 중입니다.' });
    }

    this.cancelled = false;
    this.state = 'downloading';
    this.lastError = '';
    this.progress = 0;
    this.emit({ message: 'Microsoft 공식 서버에 연결 중…' });

    const doRequest = (currentUrl, remaining) => new Promise((resolve, reject) => {
      if (this.cancelled) return reject(new Error('다운로드 취소됨'));
      if (!isOfficialMicrosoftUrl(currentUrl)) {
        return reject(new Error(`비공식 호스트로 리다이렉트되어 중단했습니다: ${currentUrl}`));
      }
      const mod = currentUrl.startsWith('https:') ? https : http;
      const req = mod.get(currentUrl, {
        headers: { 'User-Agent': 'T-T-VM-Setup/4.0' },
        timeout: 30000
      }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (remaining <= 0) return reject(new Error('리다이렉트 횟수가 너무 많습니다.'));
          const nextUrl = new URL(res.headers.location, currentUrl).toString();
          return doRequest(nextUrl, remaining - 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Microsoft 서버 응답 오류 (HTTP ${res.statusCode}). 다운로드 링크가 만료되었을 수 있습니다.`));
        }
        const ct = String(res.headers['content-type'] || '').toLowerCase();
        if (ct.includes('text/html')) {
          res.resume();
          return reject(new Error('서버가 ISO 대신 HTML 페이지를 반환했습니다. 공식 다운로드 링크가 만료되었거나 변경되었습니다.'));
        }
        const total = Number(res.headers['content-length']) || 0;
        this.totalBytes = total;
        this.receivedBytes = 0;

        const out = fs.createWriteStream(this.partPath);
        let lastEmitMs = 0;
        res.on('data', chunk => {
          this.receivedBytes += chunk.length;
          if (total > 0) {
            this.progress = Math.min(99, Math.round((this.receivedBytes / total) * 100));
          }
          const now = Date.now();
          if (now - lastEmitMs > 250) {
            lastEmitMs = now;
            this.emit();
          }
        });
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve({ totalBytes: this.receivedBytes })));
        out.on('error', err => { try { fs.unlinkSync(this.partPath); } catch {} reject(err); });
        res.on('error', err => { try { out.destroy(); } catch {} reject(err); });
      });

      this.activeReq = req;
      req.on('timeout', () => { req.destroy(new Error('다운로드 연결 시간 초과')); });
      req.on('error', reject);
    });

    return doRequest(url, redirectsLeft)
      .then(async () => {
        this.activeReq = null;
        this.state = 'verifying';
        this.progress = 99;
        this.emit({ message: '다운로드된 ISO 파일의 무결성을 검사하는 중…' });

        const check = validateIsoFile(this.partPath);
        if (!check.valid) {
          try { fs.unlinkSync(this.partPath); } catch {}
          throw new Error(check.reason || 'ISO 무결성 검사 실패');
        }
        if (expectedSha256) {
          const actual = await computeFileSha256(this.partPath);
          if (actual !== expectedSha256.toLowerCase()) {
            try { fs.unlinkSync(this.partPath); } catch {}
            throw new Error(`SHA256 해시가 일치하지 않습니다 (예상: ${expectedSha256}, 실제: ${actual}).`);
          }
        }
        fs.renameSync(this.partPath, this.targetPath);
        this.state = 'ready';
        this.progress = 100;
        this.log('INFO', `Official Windows ISO validated & saved -> ${this.targetPath}`);
        this.emit({ message: 'Windows ISO 자동 준비 완료!' });
        return { ok: true, isoPath: this.targetPath, validation: check };
      })
      .catch(err => {
        this.activeReq = null;
        this.state = this.cancelled ? 'cancelled' : 'error';
        this.lastError = err.message || 'ISO 다운로드 실패';
        this.log('ERROR', `ISO download failed: ${this.lastError}`);
        this.emit();
        return { ok: false, error: this.lastError };
      });
  }
}

module.exports = {
  OFFICIAL_MS_DOWNLOAD_PAGE,
  OFFICIAL_MS_HOSTS,
  MIN_WINDOWS_ISO_BYTES,
  isOfficialMicrosoftUrl,
  checkIsoHeader,
  validateIsoFile,
  computeFileSha256,
  findExistingValidIso,
  IsoManager
};
