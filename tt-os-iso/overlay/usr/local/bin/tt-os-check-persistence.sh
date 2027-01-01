#!/usr/bin/env bash
# Reports whether Casper mounted a persistent writable partition for the live OS.
set -euo pipefail

STATUS_FILE="/run/tt-os-persistence-status.json"
PERSIST_SOURCE="$(findmnt -rn -o SOURCE,TARGET 2>/dev/null | awk '$2 == "/cow" { print $1; exit }')"
PERSIST_SOURCE="${PERSIST_SOURCE%%\[*}"
PERSIST_LABEL=""
if [[ -n "$PERSIST_SOURCE" ]]; then
  PERSIST_LABEL="$(blkid -s LABEL -o value "$PERSIST_SOURCE" 2>/dev/null || true)"
fi

PERSISTENT="false"
BACKING=""
WARNING="저장용 writable 파티션이 없습니다. USB를 영속 저장 방식으로 만들거나 writable 파티션을 준비해야 변경 내용이 재부팅 후에도 남습니다."
case "$PERSIST_LABEL" in
  writable|casper-rw)
    PERSISTENT="true"
    BACKING="$PERSIST_SOURCE"
    WARNING=""
    ;;
esac

mkdir -p /run
SAFE_BACKING="$(printf '%s' "$BACKING" | tr -cd '[:alnum:]_./:-')"
cat > "$STATUS_FILE" << JSON
{
  "persistent": $PERSISTENT,
  "backing": "$SAFE_BACKING",
  "checkedAt": "$(date -Is)",
  "warning": "$WARNING"
}
JSON

if [[ "$PERSISTENT" == "true" ]]; then
  echo "[PERSISTENCE] Active (Casper overlay on $BACKING)"
else
  echo "[PERSISTENCE] VOLATILE MODE - $WARNING"
fi
