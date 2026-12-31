#!/usr/bin/env bash
# Creates a real Ubuntu casper ext4 persistence disk image (label=writable)
# and launches dist/T-T-OS-x64.iso in QEMU for boot + reboot persistence verification.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ISO="$PROJECT_ROOT/dist/T-T-OS-x64.iso"
PERSIST_IMG="$PROJECT_ROOT/dist/tt-persistence.img"

if [[ ! -f "$ISO" ]]; then
  echo "[오류] ISO 파일이 없습니다: $ISO"
  echo "먼저 sudo bash tt-os-iso/build-tt-iso.sh (또는 Windows에서 BUILD_T-T_OS_AUTO.bat)를 실행해 주세요."
  exit 1
fi

if [[ ! -f "$PERSIST_IMG" ]]; then
  echo "[1/2] 영구 저장용 persistence 이미지(4GB ext4, label=writable) 생성 중..."
  truncate -s 4G "$PERSIST_IMG"
  mkfs.ext4 -F -L writable "$PERSIST_IMG" >/dev/null
  echo "[OK] 생성 완료: $PERSIST_IMG"
else
  echo "[OK] 기존 persistence 이미지 재사용: $PERSIST_IMG"
fi

if ! command -v qemu-system-x86_64 >/dev/null 2>&1; then
  echo "[안내] qemu-system-x86_64가 설치되어 있지 않습니다. Windows에서는 RUN_TT_OS_QEMU_TEST.bat을 실행해 주세요."
  exit 0
fi

echo "[2/2] QEMU로 T-T OS ISO + persistence 영구 저장 디스크 부팅 중..."
exec qemu-system-x86_64 \
  -name "T-T OS v5.2 Persistence Test" \
  -m 4096 \
  -smp 2 \
  -machine q35 \
  -cdrom "$ISO" \
  -drive "file=$PERSIST_IMG,format=raw,if=virtio" \
  -boot d \
  -vga virtio \
  -usb -device usb-tablet \
  -netdev user,id=net0 -device virtio-net-pci,netdev=net0
