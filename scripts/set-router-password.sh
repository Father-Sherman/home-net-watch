#!/bin/bash
# Saves the router admin password on the Pi, readable only by the "homenetwatch" account.
# Run:  sudo /opt/homenetwatch/scripts/set-router-password.sh
# To remove it later:  sudo rm /opt/homenetwatch/data/router-password
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this with sudo."; exit 1; }
FILE=/opt/homenetwatch/data/router-password

IFS= read -rsp "Router admin password (from the router sticker): " PW; echo
[ -n "$PW" ] || { echo "Nothing typed; nothing saved."; exit 1; }

TMP=$(mktemp /opt/homenetwatch/data/.pw.XXXXXX)
printf '%s' "$PW" > "$TMP"
unset PW
chown homenetwatch:homenetwatch "$TMP"
chmod 600 "$TMP"
mv -f "$TMP" "$FILE"
echo "Saved."

# Ask Home Net Watch to check it against the router now.
RESULT=$(curl -fsS -X POST http://127.0.0.1:8080/api/router/sync \
  -H 'Origin: http://localhost:8080' -H 'Host: localhost:8080' -H 'Content-Type: application/json' \
  --data '{"login":true}' 2>/dev/null || true)
case "$RESULT" in
  *'"ok":true'*) echo "The router accepted it. $RESULT" ;;
  '') echo "Home Net Watch isn't running, so the password wasn't checked yet." ;;
  *) echo "The router check failed: $RESULT" ;;
esac
