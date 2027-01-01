#!/usr/bin/env bash
# Prefer a real 1920x1080 desktop mode on QEMU's virtual display.
# Fall back to the best mode advertised by the active virtual monitor.
set -u

command -v xrandr >/dev/null 2>&1 || exit 0

MODE="1920x1080_60.00"
if ! xrandr --query 2>/dev/null | grep -Fq "$MODE"; then
  xrandr --newmode "$MODE" 148.50 1920 2008 2052 2200 1080 1084 1089 1125 -hsync +vsync >/dev/null 2>&1 || true
fi

CONNECTED="$(xrandr --query 2>/dev/null | awk '$2 == "connected" { print $1 }')"
while IFS= read -r output; do
  [ -n "$output" ] || continue
  xrandr --addmode "$output" "$MODE" >/dev/null 2>&1 || true
  if xrandr --output "$output" --mode "$MODE" >/dev/null 2>&1; then
    xrandr --fb 1920x1080 >/dev/null 2>&1 || true
    exit 0
  fi
done <<EOF
$CONNECTED
EOF

# Some virtual display drivers expose only their own preferred mode list.
while IFS= read -r output; do
  [ -n "$output" ] || continue
  xrandr --output "$output" --auto >/dev/null 2>&1 || true
done <<EOF
$CONNECTED
EOF

exit 0
