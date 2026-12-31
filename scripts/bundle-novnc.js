/**
 * Copies @novnc/novnc core modules from node_modules into app/vendor/novnc/
 * so the packaged T-T Windows installer works completely offline.
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const srcCore = path.join(root, 'node_modules', '@novnc', 'novnc', 'core');
const dstRoot = path.join(root, 'app', 'vendor', 'novnc');
const dstCore = path.join(dstRoot, 'core');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

if (!fs.existsSync(srcCore)) {
  console.warn('[bundle-novnc] @novnc/novnc 패키지를 찾을 수 없습니다.');
  console.warn('[bundle-novnc] 인터넷 연결 환경에서 `npm install` 실행 후 다시 `npm run bundle:novnc`를 실행하세요.');
  console.warn('[bundle-novnc] 미설치 상태에서는 내장 OptimizedRfbClient가 대체 모드로 동작합니다.');
  process.exit(0);
}

fs.rmSync(dstRoot, { recursive: true, force: true });
copyDir(srcCore, dstCore);

// Check if vendor/pako (needed by Tight/ZRLE compression in some @novnc versions) exists
const srcVendor = path.join(root, 'node_modules', '@novnc', 'novnc', 'vendor');
if (fs.existsSync(srcVendor)) {
  copyDir(srcVendor, path.join(dstRoot, 'vendor'));
}

const loader = `// Auto-generated offline loader for bundled @novnc/novnc
import RFB from './core/rfb.js';
window.TT_NOVNC_RFB = RFB;
`;
fs.writeFileSync(path.join(dstRoot, 'loader.js'), loader, 'utf8');
console.log('[bundle-novnc] @novnc/novnc 오프라인 번들링 완료:', dstRoot);
