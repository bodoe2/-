# T-T v4.0 설치 및 최초 실행 안내서

T-T는 자체 가상 컴퓨터 런처로, 실행 시 백그라운드 QEMU 엔진을 통해 영구 저장(QCOW2) Windows 게스트 화면을 T-T 메인 창 내부에 직접 표시합니다.

> **주의**: 저작권 및 배포 정책상 **QEMU 실행 파일**과 **Windows ISO / 정품 라이선스**는 프로젝트에 포함되지 않습니다. 사용자가 합법적으로 별도 준비해야 합니다.

## 1. Windows 설치 패키지 빌드 (T-T Setup.exe / T-T Portable.exe)

인터넷이 연결된 Windows PC 또는 GitHub Actions(`build-electron-windows.yml`)에서 아래 순서로 실행합니다.

```bash
npm install
npm run bundle:novnc
npm run build:win
```

- `npm install`: `electron`, `electron-builder`, `better-sqlite3`, `@novnc/novnc`를 설치합니다.
- `npm run bundle:novnc`: `node_modules/@novnc/novnc/core`를 `app/vendor/novnc/`로 복사해 오프라인 환경에서도 Tight/ZRLE 압축 noVNC를 사용할 수 있게 합니다. (미설치 시 내장 `OptimizedRfbClient`가 자동 대체 동작합니다.)
- `npm run build:win`: `dist/T-T Setup.exe` 및 `dist/T-T Portable.exe`를 생성합니다.

## 2. 필수 외부 구성 요소 준비 (Windows PC)

1. **Windows Hypervisor Platform (WHPX) 활성화**
   - `Windows 기능 켜기/끄기` → `Windows 하이퍼바이저 플랫폼` 체크 → 재부팅.
   - 미지원 PC에서는 자동으로 TCG 소프트웨어 에뮬레이션으로 폴백됩니다.
2. **QEMU 설치**
   - 공식 Windows용 QEMU(`qemu-system-x86_64.exe`, `qemu-img.exe`)를 `C:\Program Files\qemu\`에 설치합니다.
   - 다른 경로에 설치한 경우 T-T 최초 실행 화면의 **[QEMU 경로 지정]** 버튼으로 선택하세요.
3. **합법적 Windows ISO 준비**
   - Microsoft 공식 사이트에서 합법적으로 다운로드한 Windows 10/11 ISO 파일과 정품 라이선스를 준비합니다.

## 3. 최초 실행 흐름

1. `T-T Setup.exe` 설치 후 **`T-T.exe`** 실행 (또는 `T-T Portable.exe` 실행).
2. T-T가 자동으로 **QEMU 설치 여부**, **WHPX 지원**, **QCOW2 영구 디스크**를 점검합니다.
3. 안내 화면에서 순서대로 진행합니다.
   - **[QEMU 경로 지정]** (자동 탐색 실패 시)
   - **[영구 디스크 생성 (64GB)]** (QCOW2 영구 저장 디스크 생성, 기존 디스크 덮어쓰기 방지됨)
   - **[Windows ISO 선택]** (합법적으로 준비한 Windows ISO 연결)
   - **[화면 재연결 / 다시 부팅]** 클릭 → T-T 메인 화면 내부에 Windows 설치 화면 표시.
4. Windows 설치 완료 후에는 ISO 연결을 해제하고, T-T를 닫을 때 **안전 종료(ACPI)**로 종료하면 설치한 프로그램(Chrome, Discord 등)과 파일이 그대로 유지됩니다.

## 4. 백업 · 복구 및 보안 기본값

- **네트워크 격리**: VNC(`5901`)와 QMP(`4444`)는 `127.0.0.1` 로컬 전용으로만 열리며, WebSocket 브리지는 `crypto.timingSafeEqual` 토큰 인증과 `Origin` 검증을 적용합니다.
- **호스트 격리**: 공유 폴더와 클립보드 공유는 기본 **꺼짐(OFF)** 상태입니다.
- **안전 백업**: 복원 시 기존 QCOW2를 먼저 `tt-vm-pre-restore-<타임스탬프>.qcow2`로 자동 안전 백업합니다.
