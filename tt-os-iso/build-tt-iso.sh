#!/usr/bin/env bash
# T-T v5.1 Standalone OS (Ubuntu 24.04 amd64 Live ISO) Builder
# - Bundles real Linux x64 Electron binary (NEVER uses Windows .exe binary)
# - Verifies ELF x86-64 Electron + better-sqlite3 linux-x64.node N-API load
# - NO silent Chromium fallback masking Electron launch failures
# - Configures tty1 auto-login -> borderless Openbox -> fullscreen T-T OS
# - Configures live persistence detection & warning for volatile USB boots

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# Windows 드라이브(/mnt/c)에서는 debootstrap이 실패하므로 Linux 파일시스템에서 빌드
BUILD_DIR="/var/tmp/tt-os-build"
DIST_DIR="${TT_OS_OUT_DIR:-$PROJECT_ROOT/dist}"
# 설치된 앱에서는 원본이 resources/tt-os-src 아래에 있음
SRC_ROOT="$PROJECT_ROOT"
if [[ -d "$PROJECT_ROOT/tt-os-src" ]]; then SRC_ROOT="$PROJECT_ROOT/tt-os-src"; fi
ISO_NAME="T-T-OS-x64.iso"
ISO_OUT="$DIST_DIR/$ISO_NAME"
SHA_OUT="$ISO_OUT.sha256"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "[오류] root 권한이 필요합니다. 아래처럼 실행해 주세요:"
  echo "  sudo bash tt-os-iso/build-tt-iso.sh"
  exit 1
fi

echo "======================================================"
echo "  T-T v5.1 독립 OS 부팅 ISO 빌드 (Ubuntu 24.04 amd64)"
echo "======================================================"

mkdir -p "$DIST_DIR"
# 앱이 닫혀도 빌드가 계속될 수 있으므로 동시에 하나만 실행
exec 9>/var/lock/tt-os-build.lock
if ! flock -n 9; then
  echo "이미 실행 중인 빌드가 끝나기를 기다립니다..."
  flock 9
  if [[ -f "$ISO_OUT" && -f "$SHA_OUT" && -f "$ISO_OUT.build-version" ]] \
    && grep -Fxq '2027.01.01-gui9' "$ISO_OUT.build-version" \
    && (cd "$DIST_DIR" && sha256sum -c "$ISO_NAME.sha256" >/dev/null 2>&1); then exit 0; fi
fi
for m in dev/pts dev proc sys; do umount -l "$BUILD_DIR/rootfs/$m" 2>/dev/null || true; done
if grep -q " $BUILD_DIR/" /proc/mounts; then echo "[오류] $BUILD_DIR 아래 마운트가 남아 있습니다. 재부팅 후 다시 실행해 주세요."; exit 1; fi
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR"

if ! grep -q '^ID=ubuntu' /etc/os-release || ! grep -q 'VERSION_ID="24.04"' /etc/os-release; then
  echo "[오류] Ubuntu 24.04에서 실행해 주세요."
  exit 1
fi

echo "[1/7] live-build 및 빌드 도구 설치 중..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq debootstrap squashfs-tools xorriso mtools grub-pc-bin grub-efi-amd64-bin grub-common curl file ca-certificates xz-utils

# Electron 45는 Node 22.12 이상이 필요 (Ubuntu 24.04 기본 Node 18은 사용 불가)
NODE_DIR="/opt/tt-build-node"
NODE_URL="https://nodejs.org/dist/latest-v22.x"
NODE_TMP="$(mktemp -d)"
curl -fsSL "$NODE_URL/SHASUMS256.txt" -o "$NODE_TMP/SHASUMS256.txt"
NODE_FILE="$(grep -o 'node-v22[0-9.]*-linux-x64\.tar\.xz' "$NODE_TMP/SHASUMS256.txt" | head -n 1)"
curl -fsSL "$NODE_URL/$NODE_FILE" -o "$NODE_TMP/$NODE_FILE"
(cd "$NODE_TMP" && sha256sum -c --ignore-missing SHASUMS256.txt)
rm -rf "$NODE_DIR" && mkdir -p "$NODE_DIR"
tar -xJf "$NODE_TMP/$NODE_FILE" -C "$NODE_DIR" --strip-components=1
export PATH="$NODE_DIR/bin:$PATH"
rm -rf "$NODE_TMP"

echo "[2/7] T-T 앱 원본 복사 (디자인·기능 변경 없음)..."
APP_STAGE="$BUILD_DIR/app-stage"
mkdir -p "$APP_STAGE"
cp -r "$SRC_ROOT/app" "$APP_STAGE/"
cp -r "$SRC_ROOT/app-packages" "$APP_STAGE/"
cp -r "$SRC_ROOT/electron" "$APP_STAGE/"
cp -r "$SRC_ROOT/build" "$APP_STAGE/"
cp "$SRC_ROOT/package.json" "$APP_STAGE/"
if [[ -f "$SRC_ROOT/THIRD_PARTY_NOTICES.md" ]]; then
  cp "$SRC_ROOT/THIRD_PARTY_NOTICES.md" "$APP_STAGE/"
fi

echo "[3/7] Linux x64 Electron 및 better-sqlite3 N-API 바이너리 설치·검증 중..."
cd "$APP_STAGE"
npm install --no-audit --no-fund --ignore-scripts
ELECTRON_BIN="$APP_STAGE/node_modules/electron/dist/electron"
if [[ ! -f "$ELECTRON_BIN" && -f "$APP_STAGE/node_modules/electron/install.js" ]]; then
  node "$APP_STAGE/node_modules/electron/install.js"
fi

if [[ ! -x "$ELECTRON_BIN" ]]; then
  echo "[오류] Linux x64 Electron 실행 파일이 없습니다: $ELECTRON_BIN"
  exit 1
fi
BIN_MAGIC="$(head -c 4 "$ELECTRON_BIN" | od -An -tx1 | tr -d ' \n')"
if [[ "$BIN_MAGIC" != "7f454c46" ]]; then
  echo "[오류] Electron 바이너리가 Linux ELF 형식이 아닙니다 (magic=$BIN_MAGIC). Windows 바이너리는 사용할 수 없습니다."
  exit 1
fi
echo "[OK] Linux x64 Electron ELF 바이너리 확인됨"
if command -v ldd >/dev/null 2>&1; then
  MISSING_LIBS="$(ldd "$ELECTRON_BIN" | grep 'not found' || true)"
  if [[ -n "$MISSING_LIBS" ]]; then
    echo "[경고] 호스트 빌드 환경에서 누락된 Electron 공유 라이브러리 감지:"
    echo "$MISSING_LIBS"
  fi
fi

SQLITE_NODE="$APP_STAGE/node_modules/better-sqlite3/prebuilds/linux-x64.node"
if [[ ! -f "$SQLITE_NODE" ]]; then
  echo "[오류] better-sqlite3 Linux x64 N-API 바이너리가 누락되었습니다: $SQLITE_NODE"
  exit 1
fi
node -e "const DB=require('$APP_STAGE/node_modules/better-sqlite3'); const db=new DB(':memory:'); db.exec('CREATE TABLE t(x INT); INSERT INTO t VALUES(1);'); if(db.prepare('SELECT x FROM t').get().x!==1) process.exit(1);"
echo "[OK] better-sqlite3 Linux x64 인메모리 DB 로딩 검증 통과"

if [[ -f "$SRC_ROOT/scripts/bundle-novnc.js" ]]; then
  mkdir -p "$APP_STAGE/scripts"
  cp "$SRC_ROOT/scripts/bundle-novnc.js" "$APP_STAGE/scripts/"
  node "$APP_STAGE/scripts/bundle-novnc.js"
fi

echo "[4/7] Ubuntu 24.04(noble) 루트 파일시스템 생성 중..."
ROOTFS="$BUILD_DIR/rootfs"
ISO_DIR="$BUILD_DIR/iso"
MIRROR="${MIRROR:-http://archive.ubuntu.com/ubuntu}"
debootstrap --arch=amd64 --variant=minbase --components=main,universe,restricted,multiverse noble "$ROOTFS" "$MIRROR"
cat > "$ROOTFS/etc/apt/sources.list" << SOURCES
deb $MIRROR noble main universe restricted multiverse
deb $MIRROR noble-updates main universe restricted multiverse
deb http://security.ubuntu.com/ubuntu noble-security main universe restricted multiverse
SOURCES

cleanup() { for m in dev/pts dev proc sys; do umount -l "$ROOTFS/$m" 2>/dev/null || true; done; }
trap cleanup EXIT
mount --bind /dev "$ROOTFS/dev"
mount --bind /dev/pts "$ROOTFS/dev/pts"
mount -t proc proc "$ROOTFS/proc"
mount -t sysfs sys "$ROOTFS/sys"
cp --remove-destination /etc/resolv.conf "$ROOTFS/etc/resolv.conf"
printf '#!/bin/sh\nexit 101\n' > "$ROOTFS/usr/sbin/policy-rc.d"
chmod +x "$ROOTFS/usr/sbin/policy-rc.d"

echo "[5/7] 커널·GUI·Electron 라이브러리·한글 폰트·오디오·네트워크 설치 중..."
PACKAGES=(
  linux-image-generic casper initramfs-tools systemd-sysv libpam-systemd dbus-user-session udev
  xserver-xorg xserver-xorg-video-all xserver-xorg-input-all xinit openbox dbus-x11 unclutter x11-xserver-utils x11-utils xterm
  lightdm lightdm-gtk-greeter plymouth plymouth-theme-spinner
  network-manager wpasupplicant pipewire pipewire-pulse wireplumber alsa-utils
  fonts-noto-cjk fonts-noto-color-emoji locales
  libgtk-3-0t64 libnotify4 libnss3 libxss1 libxtst6 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64
  libdbus-1-3 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libpango-1.0-0 libcairo2 libglib2.0-0t64
  xdg-utils libatspi2.0-0t64 libdrm2 libgbm1 libasound2t64 libxkbfile1 libsecret-1-0
  sudo util-linux e2fsprogs parted file
)
chroot "$ROOTFS" apt-get update -qq
chroot "$ROOTFS" env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${PACKAGES[@]}"

echo "[6/7] 앱·자동 로그인·전체화면 실행기 복사 및 설정 중..."
mkdir -p "$ROOTFS/opt"
cp -a "$APP_STAGE" "$ROOTFS/opt/tt-os"
cp -r --no-preserve=ownership "$SCRIPT_DIR/overlay/." "$ROOTFS/"
chmod +x "$ROOTFS/usr/local/bin/tt-os-launch.sh" "$ROOTFS/usr/local/bin/tt-os-check-persistence.sh" "$ROOTFS/usr/local/bin/tt-os-home-persistence.sh" "$ROOTFS/usr/local/bin/tt-os-session.sh" "$ROOTFS/usr/local/bin/tt-os-set-resolution.sh"

cat > "$ROOTFS/etc/casper.conf" << 'CASPER'
export USERNAME="tt"
export USERFULLNAME="T-T"
export HOST="tt-os"
export BUILD_SYSTEM="Ubuntu"
export FLAVOUR="TT"
CASPER
mkdir -p "$ROOTFS/etc/netplan"
printf 'network:\n  version: 2\n  renderer: NetworkManager\n' > "$ROOTFS/etc/netplan/01-network-manager.yaml"
chmod 600 "$ROOTFS/etc/netplan/01-network-manager.yaml"

chroot "$ROOTFS" /bin/sh -e << 'HOOK'
echo "ko_KR.UTF-8 UTF-8" > /etc/locale.gen
locale-gen
update-locale LANG=ko_KR.UTF-8
printf 'XKBMODEL="pc105"\nXKBLAYOUT="kr"\n' > /etc/default/keyboard
id -u tt >/dev/null 2>&1 || useradd -m -s /bin/bash -G audio,video,netdev,plugdev,sudo tt
echo "tt:tt" | chpasswd
cp -n /etc/skel/.bashrc /etc/skel/.profile /home/tt/ 2>/dev/null || true
mkdir -p /home/tt/.config/T-T
touch /var/log/tt-os.log
chown -R tt:tt /home/tt /opt/tt-os /var/log/tt-os.log
apt-get clean
HOOK


# LightDM logs directly into the T-T kiosk session; no tty login shell is used.
rm -rf "$ROOTFS/etc/systemd/system/getty@tty1.service.d"
rm -f "$ROOTFS/home/tt/.bash_profile" "$ROOTFS/home/tt/.xinitrc"
mkdir -p "$ROOTFS/home/tt/.config/openbox" "$ROOTFS/etc/lightdm/lightdm.conf.d" "$ROOTFS/usr/share/xsessions"
cat > "$ROOTFS/etc/lightdm/lightdm.conf.d/50-tt-autologin.conf" << 'LIGHTDM'
[Seat:*]
autologin-user=tt
autologin-user-timeout=0
autologin-session=tt-kiosk
user-session=tt-kiosk
greeter-hide-users=true
allow-guest=false
LIGHTDM

cat > "$ROOTFS/usr/share/xsessions/tt-kiosk.desktop" << 'SESSION'
[Desktop Entry]
Name=T-T OS
Comment=Full-screen T-T desktop session
Exec=/usr/local/bin/tt-os-session.sh
Type=Application
DesktopNames=T-T
SESSION

cat > "$ROOTFS/home/tt/.config/openbox/autostart" << 'OPENBOX_AUTOSTART'
#!/bin/sh
xsetroot -solid '#f7e8ef' >/dev/null 2>&1 || true
unclutter -idle 1 -root >/dev/null 2>&1 &
sleep 1
exec /usr/local/bin/tt-os-launch.sh
OPENBOX_AUTOSTART
chmod 755 "$ROOTFS/home/tt/.config/openbox/autostart"
mkdir -p "$ROOTFS/etc/systemd/system/multi-user.target.wants"
ln -sfn ../tt-os-home-persistence.service "$ROOTFS/etc/systemd/system/multi-user.target.wants/tt-os-home-persistence.service"
chroot "$ROOTFS" chown -R tt:tt /home/tt

# Hide the text login on tty1 and let LightDM own the graphical boot session.
ln -sf /dev/null "$ROOTFS/etc/systemd/system/getty@tty1.service"
ln -sf /lib/systemd/system/lightdm.service "$ROOTFS/etc/systemd/system/display-manager.service"
ln -sfn /lib/systemd/system/graphical.target "$ROOTFS/etc/systemd/system/default.target"
printf '%s\n' '/usr/sbin/lightdm' > "$ROOTFS/etc/X11/default-display-manager"
# Ubuntu reads the active Plymouth theme from /lib/plymouth/themes/default.plymouth.
# Point that initramfs-visible entry at the T-T theme so no Ubuntu logo appears during boot.
mkdir -p "$ROOTFS/lib/plymouth/themes/tt"
cp "$ROOTFS/usr/share/plymouth/themes/tt/tt.plymouth" "$ROOTFS/lib/plymouth/themes/default.plymouth"
cp "$ROOTFS/usr/share/plymouth/themes/tt/tt.script" "$ROOTFS/lib/plymouth/themes/tt/tt.script"
cat > "$ROOTFS/etc/default/grub" << 'GRUB_DEFAULTS'
GRUB_DEFAULT=0
GRUB_TIMEOUT_STYLE=hidden
GRUB_TIMEOUT=0
GRUB_GFXMODE=auto
GRUB_GFXPAYLOAD_LINUX=keep
GRUB_CMDLINE_LINUX_DEFAULT="quiet splash loglevel=0 systemd.show_status=false rd.systemd.show_status=false vt.global_cursor_default=0 logo.nologo"
GRUB_DEFAULTS
chroot "$ROOTFS" update-initramfs -u -k all

rm -f "$ROOTFS/usr/sbin/policy-rc.d"
: > "$ROOTFS/etc/machine-id"
cleanup
trap - EXIT
if grep -q " $ROOTFS/" /proc/mounts; then echo "[오류] chroot 마운트가 해제되지 않았습니다."; exit 1; fi

echo "[7/7] dist/$ISO_NAME 생성 중..."
mkdir -p "$ISO_DIR/casper" "$ISO_DIR/boot/grub" "$ISO_DIR/.disk"
cp "$(ls -1 "$ROOTFS"/boot/vmlinuz-* | sort -V | tail -n 1)" "$ISO_DIR/casper/vmlinuz"
cp "$(ls -1 "$ROOTFS"/boot/initrd.img-* | sort -V | tail -n 1)" "$ISO_DIR/casper/initrd"
mksquashfs "$ROOTFS" "$ISO_DIR/casper/filesystem.squashfs" -comp xz -noappend
echo "T-T OS v5.3 (Ubuntu 24.04 amd64)" > "$ISO_DIR/.disk/info"
cat > "$ISO_DIR/boot/grub/grub.cfg" << 'GRUB'
set default=0
set timeout_style=hidden
set timeout=0
set gfxmode=auto
set gfxpayload=keep
menuentry "T-T OS" {
  linux /casper/vmlinuz boot=casper persistent ignore_uuid video=Virtual-1:1920x1080@60 quiet splash loglevel=0 systemd.show_status=false rd.systemd.show_status=false vt.global_cursor_default=0 logo.nologo
  initrd /casper/initrd
}
menuentry "T-T OS (문제 해결: 안전 그래픽, 부팅 로그 표시)" {
  linux /casper/vmlinuz boot=casper persistent ignore_uuid nomodeset
  initrd /casper/initrd
}
GRUB
rm -f "$SHA_OUT" "$ISO_OUT" "$ISO_OUT.part"
grub-mkrescue -o "$ISO_OUT.part" "$ISO_DIR" -- -volid TT_OS_V53
mv -f "$ISO_OUT.part" "$ISO_OUT"
(cd "$DIST_DIR" && sha256sum "$ISO_NAME" > "$ISO_NAME.sha256")
printf '%s\n' '2027.01.01-gui9' > "$ISO_OUT.build-version"

echo "======================================================"
echo "성공! T-T OS ISO 생성 완료"
echo "  ISO:    $ISO_OUT ($(du -h "$ISO_OUT" | awk '{print $1}'))"
echo "  SHA256: $(cat "$SHA_OUT")"
echo "======================================================"
