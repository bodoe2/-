# T-T OS (Linux 기반 진짜 독립 부팅 ISO) 안내

Windows ISO 없이, **전원을 켜거나 가상머신으로 부팅하면 여태 꾸민 핑크 빈티지 T-T 화면이 바로 OS 전체화면으로 실행되는 진짜 부팅 가능 ISO(`T-T-OS-x64.iso`)** 빌드 구성입니다.

## 구성 특징
- **기반 OS**: Ubuntu 24.04 (amd64) Live 이미지 (`debootstrap` + `casper` + `grub-mkrescue`, 영구 저장은 라벨 `writable` 파티션, Secure Boot 미지원)
- **자동 실행 흐름**: 부팅 → `tt` 자동 로그인 → X11 + Openbox(테두리 없음) → **T-T Electron 전체화면 바로 실행**
- **포함 요소**: 한글 폰트(`fonts-noto-cjk`), 네트워크(`NetworkManager`), 사운드(`pipewire`), 기존 `app/`·`app-packages/`·`electron/` 원본 그대로 보존
- **영구 저장**: `persistent` 부팅 옵션 포함 (라벨 `writable`인 ext4 파티션 연결 시 데이터 유지)
- **주의**: Linux 기반이므로 일반 Windows `.exe` 프로그램은 기본 실행되지 않으며, T-T 내장 앱과 웹 브라우저·Linux 앱 중심으로 사용합니다.

## 빌드 방법 (Windows PC)
1. 관리자 PowerShell에서 WSL2 Ubuntu 설치 (최초 1회, 설치 후 재부팅):
   ```powershell
   wsl --install -d Ubuntu-24.04
   ```
2. 프로젝트 폴더 안의 **`tt-os-iso\BUILD_T-T_ISO_WINDOWS.bat`**를 더블클릭합니다.
3. 완료되면 아래 경로에 실제 부팅 ISO와 SHA256 파일이 생성됩니다:
   - `dist\T-T-OS-x64.iso`
   - `dist\T-T-OS-x64.iso.sha256`

## 빌드 방법 (Linux PC)
```bash
sudo bash tt-os-iso/build-tt-iso.sh
```

## 부팅 테스트 방법
- **QEMU로 바로 테스트**:
  ```powershell
  & "C:\Program Files\qemu\qemu-system-x86_64.exe" -m 4096 -smp 2 -cdrom dist\T-T-OS-x64.iso -boot d
  ```
- **USB로 실제 PC 부팅**: Rufus 또는 Ventoy로 `dist\T-T-OS-x64.iso`를 USB에 구운 뒤 부팅 메뉴에서 선택하세요.
