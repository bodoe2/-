#!/usr/bin/env bash
# Force a single 1920x1080 guest display and retain diagnostics for the host.
set -u

LOG_FILE="/var/log/tt-os.log"
log_display() {
  printf '[DISPLAY] %s\n' "$*" >> "$LOG_FILE" 2>/dev/null || true
}

if ! command -v xrandr >/dev/null 2>&1; then
  log_display "xrandr is unavailable; keeping the QEMU-provided display mode."
  exit 0
fi

# LightDM can start the session before the virtual output becomes queryable.
QUERY=""
for attempt in $(seq 1 30); do
  QUERY="$(xrandr --query 2>&1 || true)"
  if printf '%s\n' "$QUERY" | grep -qE ' connected( primary)?'; then
    break
  fi
  sleep 0.5
done
log_display "Initial XRandR state:"
printf '%s\n' "$QUERY" >> "$LOG_FILE" 2>/dev/null || true

mapfile -t CONNECTED < <(printf '%s\n' "$QUERY" | awk '$2 == "connected" { print $1 }')
if [ "${#CONNECTED[@]}" -eq 0 ]; then
  log_display "No connected virtual output found; QEMU preferred resolution will be used."
  exit 0
fi

PRIMARY="${CONNECTED[0]}"
MODE="1920x1080_60.00"
MODELINE=(148.50 1920 2008 2052 2200 1080 1084 1089 1125 -hsync +vsync)

# Prefer a native 1920x1080 mode if the QEMU display device exposed one.
OUTPUT_MODES="$(printf '%s\n' "$QUERY" | awk -v output="$PRIMARY" '
  $1 == output && $2 == "connected" { active=1; next }
  /^[^ ]/ { active=0 }
  active { print }
')"

TARGET_MODE=""
if printf '%s\n' "$OUTPUT_MODES" | grep -Eq '(^|[[:space:]])1920x1080([[:space:]]|$)'; then
  TARGET_MODE="1920x1080"
else
  if ! printf '%s\n' "$QUERY" | grep -Fq "$MODE"; then
    xrandr --newmode "$MODE" "${MODELINE[@]}" >> "$LOG_FILE" 2>&1 || true
  fi
  xrandr --addmode "$PRIMARY" "$MODE" >> "$LOG_FILE" 2>&1 || true
  TARGET_MODE="$MODE"
fi

if xrandr --output "$PRIMARY" --mode "$TARGET_MODE" --pos 0x0 --primary >> "$LOG_FILE" 2>&1; then
  for output in "${CONNECTED[@]}"; do
    [ "$output" = "$PRIMARY" ] || xrandr --output "$output" --off >> "$LOG_FILE" 2>&1 || true
  done
  xrandr --fb 1920x1080 >> "$LOG_FILE" 2>&1 || true
  log_display "Selected $PRIMARY at $TARGET_MODE; final XRandR state:"
else
  log_display "Could not select $TARGET_MODE; trying QEMU's preferred mode."
  xrandr --output "$PRIMARY" --auto --pos 0x0 --primary >> "$LOG_FILE" 2>&1 || true
  for output in "${CONNECTED[@]}"; do
    [ "$output" = "$PRIMARY" ] || xrandr --output "$output" --off >> "$LOG_FILE" 2>&1 || true
  done
  log_display "Fallback XRandR state:"
fi

xrandr --query >> "$LOG_FILE" 2>&1 || true
