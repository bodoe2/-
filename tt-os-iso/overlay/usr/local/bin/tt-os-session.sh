#!/usr/bin/env bash
# LightDM launches this session directly; no interactive shell/tty is involved.
set -euo pipefail

export LANG=ko_KR.UTF-8
export LANGUAGE=ko_KR:ko
export XDG_CURRENT_DESKTOP=T-T
export DESKTOP_SESSION=tt-kiosk
export TT_OS_KIOSK=1
export ELECTRON_DISABLE_SANDBOX=1

xset s off >/dev/null 2>&1 || true
xset s noblank >/dev/null 2>&1 || true
xset -dpms >/dev/null 2>&1 || true
/usr/local/bin/tt-os-set-resolution.sh >> /var/log/tt-os.log 2>&1 || true

# Openbox autostart launches the original T-T Electron shell in kiosk mode.
exec openbox-session
