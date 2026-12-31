# Claude Code / Ubuntu 24.04 빌드 가이드 (T-T v5.5)

기존 핑크 빈티지 T-T UI·디자인·앱 기능은 수정하지 마세요.

## 1. Linux 독립 OS ISO 빌드 (Ubuntu 24.04 / WSL2 Ubuntu)
```bash
npm install --no-audit --no-fund --ignore-scripts
npm run bundle:novnc
node scripts/verify-bundle.js --mode=linux --strict
bash tt-os-iso/verify-tt-os.sh --static
sudo bash tt-os-iso/build-tt-iso.sh
bash tt-os-iso/verify-tt-os.sh
```
산출물: `dist/T-T-OS-x64.iso`, `dist/T-T-OS-x64.iso.sha256`

## 2. Windows 설치 프로그램 빌드 (Windows PC)
```cmd
BUILD_T-T_AUTO.bat
```
또는 검증만 실행:
```bash
node scripts/verify-bundle.js --mode=windows --strict
```
산출물: `dist/T-T Setup.exe`, `dist/T-T Setup.exe.sha256`

## 3. QEMU 부팅 + persistence 영구 저장 테스트
```bash
sudo bash tt-os-iso/test-qemu-persistence.sh
```
