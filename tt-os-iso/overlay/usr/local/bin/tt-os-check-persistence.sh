#!/usr/bin/env bash
# Reports whether T-T user files, downloads and settings are on the persistent VM disk.
set -u
STATUS_FILE="/run/tt-os-persistence-status.json"
PERSISTENT="false"
BACKING=""
WARNING="T-T 사용자 홈 저장 디스크가 감지되지 않았습니다. 현재 세션의 다운로드·설정은 재부팅 후 사라질 수 있습니다."

SOURCE="$(findmnt -n -o SOURCE --target /home/tt 2>/dev/null || true)"
if [[ -n "$SOURCE" ]]; then
  LABEL="$(blkid -s LABEL -o value "$SOURCE" 2>/dev/null || true)"
  if [[ "$LABEL" == "TT-HOME" ]]; then
    PERSISTENT="true"
    BACKING="$SOURCE"
    WARNING=""
  fi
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
  echo "[PERSISTENCE] Active (T-T home on $BACKING)"
else
  echo "[PERSISTENCE] VOLATILE MODE - $WARNING"
fi
