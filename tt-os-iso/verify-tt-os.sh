#!/usr/bin/env bash
# T-T OS ISO verification: source layout, safe persistence, boot configuration,
# and the actual application/runtime embedded inside filesystem.squashfs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
STATIC_ONLY=0
if [[ $# -gt 0 && "$1" == "--static" ]]; then STATIC_ONLY=1; fi
BUILD_VERSION="2027.01.02-iso10"

PASS=0
FAIL=0
check() {
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    echo "[OK] $label"
    PASS=$((PASS + 1))
  else
    echo "[FAIL] $label"
    FAIL=$((FAIL + 1))
  fi
}

echo "=== T-T OS ISO verification ==="
for f in \
  "$PROJECT_ROOT/app/index.html" \
  "$PROJECT_ROOT/electron/main.js" \
  "$PROJECT_ROOT/electron/preload.js" \
  "$PROJECT_ROOT/electron/database.js" \
  "$PROJECT_ROOT/app-packages" \
  "$PROJECT_ROOT/build/icon.ico" \
  "$PROJECT_ROOT/package.json"; do
  check "source payload exists: $(basename "$f")" test -e "$f"
done

check "ISO builder syntax" bash -n "$SCRIPT_DIR/build-tt-iso.sh"
check "native Electron launcher syntax" bash -n "$SCRIPT_DIR/overlay/usr/local/bin/tt-os-launch.sh"
check "T-T session syntax" bash -n "$SCRIPT_DIR/overlay/usr/local/bin/tt-os-session.sh"
check "display resolution script syntax" bash -n "$SCRIPT_DIR/overlay/usr/local/bin/tt-os-set-resolution.sh"
check "persistence detector syntax" bash -n "$SCRIPT_DIR/overlay/usr/local/bin/tt-os-home-persistence.sh"
check "persistence status syntax" bash -n "$SCRIPT_DIR/overlay/usr/local/bin/tt-os-check-persistence.sh"
check "T-T app is staged into /opt/tt-os" grep -Fq 'cp -a "$APP_STAGE" "$ROOTFS/opt/tt-os"' "$SCRIPT_DIR/build-tt-iso.sh"
check "original HTML/Electron/app packages are copied" grep -Fq 'cp -r "$SRC_ROOT/app" "$APP_STAGE/"' "$SCRIPT_DIR/build-tt-iso.sh"
check "Linux Electron ELF is verified" grep -Fq '7f454c46' "$SCRIPT_DIR/build-tt-iso.sh"
check "Linux SQLite N-API runtime is verified" grep -Fq 'prebuilds/linux-x64.node' "$SCRIPT_DIR/build-tt-iso.sh"
check "Casper persistent boot option is enabled" grep -Fq 'boot=casper persistent' "$SCRIPT_DIR/build-tt-iso.sh"
check "T-T LightDM autologin is configured" grep -Fq 'autologin-user=tt' "$SCRIPT_DIR/overlay/etc/lightdm/lightdm.conf.d/50-tt-autologin.conf"
check "T-T kiosk session is configured" grep -Fq 'Exec=/usr/local/bin/tt-os-session.sh' "$SCRIPT_DIR/overlay/usr/share/xsessions/tt-kiosk.desktop"
check "persistence partition label documented" grep -Eq 'writable|casper-rw' "$SCRIPT_DIR/overlay/usr/local/bin/tt-os-home-persistence.sh"
check "persistence script does not format or partition disks" bash -c "! grep -Eq '(^|[[:space:]])(mkfs|parted|wipefs|fdisk|sfdisk)([[:space:]]|$)' '$SCRIPT_DIR/overlay/usr/local/bin/tt-os-home-persistence.sh'"
check "version marker is current" grep -Fq "$BUILD_VERSION" "$SCRIPT_DIR/build-tt-iso.sh"
check "persistence.conf uses full-root overlay" grep -Fxq '/ union' "$SCRIPT_DIR/overlay/etc/skel/persistence.conf"

if command -v node >/dev/null 2>&1; then
  check "Electron main JS syntax" node --check "$PROJECT_ROOT/electron/main.js"
  check "Electron preload JS syntax" node --check "$PROJECT_ROOT/electron/preload.js"
fi

if [[ "$STATIC_ONLY" -eq 1 ]]; then
  echo "Static source verification only; ISO payload checks skipped."
else
  ISO="$PROJECT_ROOT/dist/T-T-OS-x64.iso"
  SHA="$ISO.sha256"
  VERSION_FILE="$ISO.build-version"
  check "generated ISO exists" test -s "$ISO"
  check "ISO SHA256 file exists" test -s "$SHA"
  check "ISO version marker exists" test -s "$VERSION_FILE"
  if [[ -f "$ISO" ]]; then
    SIZE="$(stat -c '%s' "$ISO")"
    if [[ "$SIZE" -ge 500000000 ]]; then
      echo "[OK] ISO size is plausible ($SIZE bytes)"
      PASS=$((PASS + 1))
    else
      echo "[FAIL] ISO is unexpectedly small ($SIZE bytes)"
      FAIL=$((FAIL + 1))
    fi
    if python3 - "$ISO" <<'PY'
import sys
with open(sys.argv[1], "rb") as f:
    f.seek(0x8001)
    assert f.read(5) == b"CD001"
PY
    then
      echo "[OK] ISO9660 CD001 signature"
      PASS=$((PASS + 1))
    else
      echo "[FAIL] ISO9660 CD001 signature"
      FAIL=$((FAIL + 1))
    fi
  fi
  if [[ -f "$SHA" ]]; then
    if (cd "$PROJECT_ROOT/dist" && sha256sum -c T-T-OS-x64.iso.sha256); then
      PASS=$((PASS + 1))
    else
      echo "[FAIL] ISO SHA256"
      FAIL=$((FAIL + 1))
    fi
  fi
  if [[ -f "$VERSION_FILE" ]]; then
    check "built ISO version matches source" grep -Fxq "$BUILD_VERSION" "$VERSION_FILE"
  fi

  if [[ -f "$ISO" ]] && command -v xorriso >/dev/null 2>&1 && command -v unsquashfs >/dev/null 2>&1; then
    TMP="$(mktemp -d)"
    trap 'rm -rf "$TMP"' EXIT
    SQUASH="$TMP/filesystem.squashfs"
    if xorriso -osirrox on -indev "$ISO" -extract /casper/filesystem.squashfs "$SQUASH" >/dev/null 2>&1 && [[ -s "$SQUASH" ]]; then
      echo "[OK] Live root filesystem extracted from ISO"
      PASS=$((PASS + 1))
      unsquashfs -cat "$SQUASH" opt/tt-os/app/index.html > "$TMP/index.html"
      check "original T-T HTML is embedded in ISO" test -s "$TMP/index.html"
      unsquashfs -cat "$SQUASH" opt/tt-os/electron/main.js > "$TMP/main.js"
      check "original T-T Electron app is embedded in ISO" test -s "$TMP/main.js"
      node --check "$TMP/main.js"
      unsquashfs -cat "$SQUASH" opt/tt-os/node_modules/electron/dist/electron > "$TMP/electron"
      check "Linux Electron executable is embedded (ELF x64)" bash -c "test \"\$(head -c 4 '$TMP/electron' | od -An -tx1 | tr -d ' \\n')\" = 7f454c46"
      unsquashfs -cat "$SQUASH" opt/tt-os/node_modules/better-sqlite3/prebuilds/linux-x64.node > "$TMP/sqlite.node"
      check "Linux better-sqlite3 native module is embedded (ELF)" bash -c "test \"\$(head -c 4 '$TMP/sqlite.node' | od -An -tx1 | tr -d ' \\n')\" = 7f454c46"
      unsquashfs -cat "$SQUASH" usr/local/bin/tt-os-launch.sh > "$TMP/launcher.sh"
      check "boot launcher in image starts the native T-T app" grep -Fq 'TT_OS_KIOSK=1' "$TMP/launcher.sh"
    else
      echo "[FAIL] Could not extract live filesystem from ISO"
      FAIL=$((FAIL + 1))
    fi
  else
    echo "[FAIL] xorriso/unsquashfs is required for ISO payload verification"
    FAIL=$((FAIL + 1))
  fi
fi

echo "Verification summary: $PASS passed / $FAIL failed"
if [[ "$FAIL" -gt 0 ]]; then exit 1; fi
