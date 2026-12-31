#!/usr/bin/env bash
# Detects whether this T-T OS session has a real persistent storage overlay
# (ext4 partition labeled 'writable', Ubuntu casper).
# Writes /run/tt-os-persistence-status.json for honest reporting.

set -u
STATUS_FILE="/run/tt-os-persistence-status.json"
PERSISTENT="false"
BACKING=""
WARNING="영구 저장 영역(writable 파티션)이 감지되지 않았습니다. 재부팅 시 새 파일·설정·앱 데이터가 사라질 수 있습니다."

# Ubuntu casper: 라벨이 writable 인 파티션이 실제로 마운트된 경우만 영구 저장으로 판정
DEV="$(readlink -f /dev/disk/by-label/writable 2>/dev/null || true)"
if [[ -b "$DEV" ]] && grep -q "^$DEV " /proc/mounts; then
  PERSISTENT="true"
  BACKING="$DEV"
  WARNING=""
fi

mkdir -p /run
cat > "$STATUS_FILE" << JSON
{
  "persistent": $PERSISTENT,
  "backing": "$BACKING",
  "checkedAt": "$(date -Is)",
  "warning": "$WARNING"
}
JSON

if [[ "$PERSISTENT" == "true" ]]; then
  echo "[PERSISTENCE] Active (backing=$BACKING)"
else
  echo "[PERSISTENCE] VOLATILE MODE - $WARNING"
fi
