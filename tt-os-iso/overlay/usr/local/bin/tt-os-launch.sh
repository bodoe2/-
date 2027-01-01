#!/usr/bin/env bash
# T-T v5.1 Native Electron OS Launcher
# Strictly launches the Linux x64 Electron app fullscreen.
# NEVER silently substitutes Chromium and claims success.

set -u
export LANG=ko_KR.UTF-8
export ELECTRON_DISABLE_SANDBOX=1
export TT_OS_KIOSK=1

APP_DIR="/opt/tt-os"
ELECTRON_BIN="$APP_DIR/node_modules/electron/dist/electron"
LOG_FILE="/var/log/tt-os.log"

log_msg() {
  local line="[$(date -Is)] $1"
  echo "$line" >> "$LOG_FILE" 2>/dev/null || echo "$line" >> /tmp/tt-os.log
}

show_fatal_error() {
  local reason="$1"
  log_msg "[FATAL] $reason"
  if command -v xmessage >/dev/null 2>&1; then
    xmessage -center -title "T-T OS 실행 오류" -buttons "확인:0" "T-T OS를 시작하지 못했습니다.\n\n$reason\n\n자세한 로그: $LOG_FILE\n\nISO를 다시 준비한 뒤 재부팅해 주세요." || true
  fi
  sleep 5
  exit 1
}

# Check persistence status and record clearly before launching T-T
if [[ -x /usr/local/bin/tt-os-check-persistence.sh ]]; then
  /usr/local/bin/tt-os-check-persistence.sh >> "$LOG_FILE" 2>&1 || true
fi

if [[ ! -f "$ELECTRON_BIN" ]]; then
  show_fatal_error "Linux용 Electron 바이너리가 없습니다: $ELECTRON_BIN"
fi
if [[ ! -x "$ELECTRON_BIN" ]]; then
  show_fatal_error "Electron 실행 권한이 없습니다: $ELECTRON_BIN"
fi

# Reject non-ELF (e.g., Windows PE .exe) binaries immediately
MAGIC="$(head -c 4 "$ELECTRON_BIN" 2>/dev/null | od -An -tx1 | tr -d ' \n')"
if [[ "$MAGIC" != "7f454c46" ]]; then
  show_fatal_error "Electron 바이너리가 Linux ELF x64 형식이 아닙니다 (magic=$MAGIC)."
fi

RETRY_COUNT=0
MAX_RETRIES=3

while true; do
  log_msg "Starting T-T OS native Electron fullscreen (attempt $((RETRY_COUNT + 1))/$MAX_RETRIES)"
  "$ELECTRON_BIN" "$APP_DIR" --no-sandbox --kiosk --fullscreen >> "$LOG_FILE" 2>&1
  EXIT_CODE=$?
  log_msg "T-T Electron exited with code=$EXIT_CODE"

  if [[ "$EXIT_CODE" -eq 0 ]]; then
    # Normal exit — restart T-T shell cleanly
    RETRY_COUNT=0
    sleep 1
    continue
  fi

  RETRY_COUNT=$((RETRY_COUNT + 1))
  if [[ "$RETRY_COUNT" -ge "$MAX_RETRIES" ]]; then
    show_fatal_error "T-T Electron 앱이 ${MAX_RETRIES}회 연속 비정상 종료되었습니다 (마지막 종료 코드: $EXIT_CODE)."
  fi
  sleep 2
done
