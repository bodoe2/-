#!/usr/bin/env bash
# Initialize and mount the QEMU data disk as the persistent T-T user home.
# Only the dedicated blank VM disk (/dev/vda or /dev/sda) is considered.
set -euo pipefail

USER_HOME="/home/tt"
DISK=""
for candidate in /dev/vda /dev/sda; do
  if [[ -b "$candidate" ]]; then DISK="$candidate"; break; fi
done

if [[ -z "$DISK" ]]; then
  echo "[PERSISTENCE] No VM data disk found; continuing in volatile mode."
  exit 0
fi

PART="${DISK}1"
if [[ ! -b "$PART" ]]; then
  # Never repartition a disk that already contains a filesystem or partition table.
  if wipefs -n "$DISK" 2>/dev/null | grep -Eq '0x[0-9a-fA-F]+'; then
    echo "[PERSISTENCE] Refusing to format a non-empty disk: $DISK" >&2
    exit 1
  fi
  parted -s "$DISK" mklabel gpt
  parted -s "$DISK" mkpart primary ext4 1MiB 100%
  partprobe "$DISK" || true
  udevadm settle || true
  for _ in $(seq 1 20); do
    [[ -b "$PART" ]] && break
    sleep 0.25
  done
  [[ -b "$PART" ]] || { echo "[PERSISTENCE] Partition did not appear: $PART" >&2; exit 1; }
  mkfs.ext4 -F -L TT-HOME "$PART"
fi

LABEL="$(blkid -s LABEL -o value "$PART" 2>/dev/null || true)"
if [[ "$LABEL" != "TT-HOME" ]]; then
  echo "[PERSISTENCE] Refusing to mount unexpected partition $PART (label=$LABEL)." >&2
  exit 1
fi

mkdir -p "$USER_HOME" /mnt/tt-home
CURRENT_SOURCE="$(findmnt -n -o SOURCE --target "$USER_HOME" 2>/dev/null || true)"
if [[ "$CURRENT_SOURCE" == "$PART" ]]; then
  echo "[PERSISTENCE] T-T home is already mounted from $PART."
  exit 0
fi

mount "$PART" /mnt/tt-home
if [[ ! -f /mnt/tt-home/.tt-home-persistence ]]; then
  cp -a "$USER_HOME/." /mnt/tt-home/
  chown -R tt:tt /mnt/tt-home
  touch /mnt/tt-home/.tt-home-persistence
  sync
fi
umount /mnt/tt-home
mount "$PART" "$USER_HOME"
chmod 700 "$USER_HOME"
echo "[PERSISTENCE] T-T home is persistent on $PART."
