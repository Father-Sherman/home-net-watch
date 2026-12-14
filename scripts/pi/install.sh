#!/bin/bash
# Installs or updates Home Net Watch on the Pi. Run with sudo from the unpacked app folder:
#   sudo bash scripts/pi/install.sh
# The app lives in /opt/homenetwatch (owned by root, read-only to the app);
# only /opt/homenetwatch/data belongs to the "homenetwatch" account the app runs as.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
APP=/opt/homenetwatch

id homenetwatch >/dev/null 2>&1 || useradd --system --home-dir "$APP" --no-create-home --shell /usr/sbin/nologin homenetwatch

mkdir -p "$APP"
if [ "$SRC" != "$APP" ]; then
  # Copy the code; never touch data/ (history, rules, saved password).
  rsync -a --delete --exclude data --exclude node_modules "$SRC"/ "$APP"/
fi
chown -R root:root "$APP"
find "$APP" -path "$APP/data" -prune -o -type d -exec chmod 755 {} + -o -type f -exec chmod 644 {} +
chmod 755 "$APP"/scripts/*.sh "$APP"/scripts/pi/*.sh

install -d -o homenetwatch -g homenetwatch -m 700 "$APP/data"
install -d -o homenetwatch -g homenetwatch -m 700 "$APP/data/lists"
chown -R homenetwatch:homenetwatch "$APP/data"
chmod -R go-rwx "$APP/data"

cd "$APP"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error

# The service runs whichever Node.js is installed (normally /usr/local/bin/node).
NODE_BIN=$(command -v node)
sed "s|/usr/local/bin/node|$NODE_BIN|" "$APP/scripts/pi/homenetwatch.service" > /etc/systemd/system/homenetwatch.service
chmod 644 /etc/systemd/system/homenetwatch.service
systemctl daemon-reload
systemctl enable homenetwatch >/dev/null
systemctl restart homenetwatch

# Bandwidth shaper: a separate root service for per-device usage, caps and priority.
# It starts dormant (it does nothing until a device is enrolled from the dashboard)
# and restores the network on stop. Optional - skipped if Python 3 isn't present.
if command -v python3 >/dev/null 2>&1; then
  install -m 644 "$APP/scripts/pi/homenetwatch-shaper.service" /etc/systemd/system/homenetwatch-shaper.service
  systemctl daemon-reload
  systemctl enable homenetwatch-shaper >/dev/null
  systemctl restart homenetwatch-shaper || echo "Note: the bandwidth shaper service did not start; bandwidth control will be unavailable." >&2
else
  echo "Note: Python 3 not found; the optional bandwidth shaper was not installed." >&2
fi

sleep 8
if systemctl is-active --quiet homenetwatch; then
  echo "INSTALL-DONE"
else
  echo "Home Net Watch didn't start. The last messages were:" >&2
  journalctl -u homenetwatch -n 30 --no-pager >&2 || true
  exit 1
fi
