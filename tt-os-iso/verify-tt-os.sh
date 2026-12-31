#!/usr/bin/env bash
# T-T v5.1 OS Automated Verification Script
# Usage:
#   bash tt-os-iso/verify-tt-os.sh --static   # Run static checks only (offline safe)
#   bash tt-os-iso/verify-tt-os.sh            # Run static + ISO + optional QEMU boot check

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
STATIC_ONLY=0
if [[ "${1:-}" == "--static" ]]; then STATIC_ONLY=1; fi

PASS=0
FAIL=0
check() {
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then
    echo "[OK] $name"
    PASS=$((PASS + 1))
  else
    echo "[FAIL] $name"
    FAIL=$((FAIL + 1))
  fi
}

echo "=== T-T v5.1 독립 OS 자동 검증 ==="
check "BUILD_T-T_OS_AUTO.bat 존재" test -f "$PROJECT_ROOT/BUILD_T-T_OS_AUTO.bat"
check "build-tt-iso.sh 문법" bash -n "$SCRIPT_DIR/build-tt-iso.sh"
check "tt-os-launch.sh 문법" bash -n "$SCRIPT_DIR/overlay/usr/local/bin/tt-os-launch.sh"
check "tt-os-check-persistence.sh 문법" bash -n "$SCRIPT_DIR/overlay/usr/local/bin/tt-os-check-persistence.sh"
check "Chromium 대체 로직 제거됨" bash -c "! grep -q 'chromium --kiosk' '$SCRIPT_DIR/overlay/usr/local/bin/tt-os-launch.sh'"
check "Linux ELF x64 바이너리 검증 포함" grep -q "7f454c46" "$SCRIPT_DIR/overlay/usr/local/bin/tt-os-launch.sh"
check "자동 로그인 설정 존재" test -f "$SCRIPT_DIR/overlay/etc/systemd/system/getty@tty1.service.d/autologin.conf"
check "Openbox 무테두리 전체화면 rc.xml 유효성" python3 -c "import xml.etree.ElementTree as ET; ET.parse('$SCRIPT_DIR/overlay/etc/xdg/openbox/rc.xml')"
check "persistence.conf (/ union) 존재" grep -q "^/ union" "$SCRIPT_DIR/overlay/etc/skel/persistence.conf"
check "기존 T-T UI 원본 보존 (app/index.html)" test -f "$PROJECT_ROOT/app/index.html"

if [[ "$STATIC_ONLY" -eq 0 ]]; then
  ISO="$PROJECT_ROOT/dist/T-T-OS-x64.iso"
  check "dist/T-T-OS-x64.iso 생성 확인" test -f "$ISO"
  if [[ -f "$ISO" ]]; then
    check "ISO9660 CD001 부팅 헤더" python3 -c "f=open('$ISO','rb'); f.seek(0x8001); assert f.read(5)==b'CD001'"
    if [[ -f "$ISO.sha256" ]]; then
      check "ISO SHA256 일치" bash -c "cd '$PROJECT_ROOT/dist' && sha256sum -c T-T-OS-x64.iso.sha256"
    fi
  fi
fi

echo "검증 요약: 통과 ${PASS}건 / 실패 ${FAIL}건"
if [[ "$FAIL" -gt 0 ]]; then exit 1; fi
