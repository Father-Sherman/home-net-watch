#!/bin/bash
# Sets the password for opening Home Net Watch from your phone or PC. Only a scrambled (hashed)
# copy is saved, readable only by the "homenetwatch" account. Setting it signs every device out.
# Run:  sudo /opt/homenetwatch/scripts/set-dashboard-password.sh
# To remove it (nobody can sign in):  sudo rm /opt/homenetwatch/data/dashboard-password
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this with sudo."; exit 1; }
APP=/opt/homenetwatch
FILE=$APP/data/dashboard-password

IFS= read -rsp "New dashboard password (at least 12 characters; a few words works well): " PW1; echo
IFS= read -rsp "Type it again: " PW2; echo
[ "$PW1" = "$PW2" ] || { echo "They didn't match; nothing saved."; exit 1; }

TMP=$(mktemp "$APP/data/.dpw.XXXXXX")
if ! printf '%s' "$PW1" | (cd "$APP" && node --disable-warning=ExperimentalWarning --import tsx scripts/pi/hash-password.ts) > "$TMP"; then
  rm -f "$TMP"; unset PW1 PW2; exit 1
fi
unset PW1 PW2
chown homenetwatch:homenetwatch "$TMP"
chmod 600 "$TMP"
mv -f "$TMP" "$FILE"
echo "DASHBOARD-PASSWORD-SAVED. Every device will need to sign in again."
