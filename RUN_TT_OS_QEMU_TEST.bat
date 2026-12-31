@echo off
chcp 65001 >nul
title T-T v5.2 OS ISO QEMU 부팅 테스트
set "ISO=%~dp0dist\T-T-OS-x64.iso"
set "QEMU=C:\Program Files\qemu\qemu-system-x86_64.exe"
set "PERSIST=%~dp0dist\tt-persistence.img"

if not exist "%ISO%" (
  echo [오류] %ISO% 파일이 없습니다. 먼저 BUILD_T-T_OS_AUTO.bat을 실행해 주세요.
  pause
  exit /b 1
)
if not exist "%QEMU%" (
  echo [오류] QEMU가 없습니다: %QEMU%
  pause
  exit /b 1
)

echo [실행] T-T OS ISO를 QEMU에서 직접 부팅합니다...
if exist "%PERSIST%" (
  echo [영구 저장] 기존 persistence 이미지 연결됨: %PERSIST%
  "%QEMU%" -name "T-T OS v5.2" -m 4096 -smp 2 -machine q35 -accel whpx,kernel-irqchip=off -cdrom "%ISO%" -drive "file=%PERSIST%,format=raw,if=virtio" -boot d -vga virtio -usb -device usb-tablet -netdev user,id=net0 -device virtio-net-pci,netdev=net0
) else (
  echo [주의] %PERSIST% 파일이 없어 휘발성 모드로 부팅합니다 (재부팅 시 변경 사항 미보존).
  "%QEMU%" -name "T-T OS v5.2 (Volatile)" -m 4096 -smp 2 -machine q35 -accel whpx,kernel-irqchip=off -cdrom "%ISO%" -boot d -vga virtio -usb -device usb-tablet -netdev user,id=net0 -device virtio-net-pci,netdev=net0
)
pause
