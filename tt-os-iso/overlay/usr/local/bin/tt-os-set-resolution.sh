#!/usr/bin/env bash
# Keep the guest on one deterministic 1920x1080 virtual monitor.
# Disabling secondary connected outputs prevents a second desktop strip from
# extending beyond the noVNC viewport.
set -u

command -v xrandr >/dev/null 2>&1 || exit 0

MODE="1920x1080_60.00"
if ! xrandr --query 2>/dev/null | grep -Fq "$MODE"; then
  xrandr --newmode "$MODE" 148.50 1920 2008 2052 2200 1080 1084 1089 1125 -hsync +vsync >/dev/null 2>&1 || true
fi

mapfile -t CONNECTED < <(xrandr --query 2>/dev/null | awk '$2 == "connected" { print $1 }')
[ "${#CONNECTED[@]}" -gt 0 ] || exit 0

PRIMARY="${CONNECTED[0]}"
xrandr --addmode "$PRIMARY" "$MODE" >/dev/null 2>&1 || true

if xrandr --output "$PRIMARY" --mode "$MODE" --pos 0x0 --primary >/dev/null 2>&1; then
  for output in "${CONNECTED[@]}"; do
    [ "$output" = "$PRIMARY" ] || xrandr --output "$output" --off >/dev/null 2>&1 || true
  done
  xrandr --fb 1920x1080 >/dev/null 2>&1 || true
  exit 0
fi

# Driver fallback: use one preferred mode, but still disable every other output.
xrandr --output "$PRIMARY" --auto --pos 0x0 --primary >/dev/null 2>&1 || true
for output in "${CONNECTED[@]}"; do
  [ "$output" = "$PRIMARY" ] || xrandr --output "$output" --off >/dev/null 2>&1 || true
done
exit 0
