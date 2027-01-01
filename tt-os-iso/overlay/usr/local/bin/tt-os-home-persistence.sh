#!/usr/bin/env bash
# Casper manages the writable overlay for persistent live boots.
# This script ONLY detects that overlay. It never partitions, formats, or mounts
# a disk, because /dev/sda may be the user's internal drive or boot USB.
set -euo pipefail

LOG_FILE="/var/log/tt-os.log"
PERSIST_SOURCE="$(findmnt -rn -o SOURCE,TARGET 2>/dev/null | awk '$2 == "/cow" { print $1; exit }')"
PERSIST_SOURCE="${PERSIST_SOURCE%%\[*}"
PERSIST_LABEL=""
if [[ -n "$PERSIST_SOURCE" ]]; then
  PERSIST_LABEL="$(blkid -s LABEL -o value "$PERSIST_SOURCE" 2>/dev/null || true)"
fi

case "$PERSIST_LABEL" in
  writable|casper-rw)
    echo "[PERSISTENCE] Casper writable overlay detected: $PERSIST_SOURCE (label=$PERSIST_LABEL)" | tee -a "$LOG_FILE"
    ;;
  *)
    echo "[PERSISTENCE] VOLATILE MODE: no writable/casper-rw partition is mounted at /cow. No disk was changed." | tee -a "$LOG_FILE"
    ;;
esac
