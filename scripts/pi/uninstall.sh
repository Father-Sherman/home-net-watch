#!/bin/bash
# Removes Home Net Watch from this machine.
#   sudo bash /opt/homenetwatch/scripts/pi/uninstall.sh            (keeps a copy of your data in /root)
#   sudo bash /opt/homenetwatch/scripts/pi/uninstall.sh --delete-data
#   Add --yes to skip the question below (for example when there's no keyboard).
#
# FIRST change your router's DNS setting back to automatic/default. If the router still sends the house's
# lookups to this machine after Home Net Watch is gone, websites stop loading.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this with sudo."; exit 1; }
APP=/opt/homenetwatch

DELETE_DATA=no; ASKED=no
for a in "$@"; do
  case "$a" in --delete-data) DELETE_DATA=yes ;; --yes) ASKED=yes ;; *) echo "Unknown option: $a"; exit 1 ;; esac
done
if [ "$ASKED" != yes ]; then
  (: </dev/tty) 2>/dev/null || { echo "No keyboard to confirm with. Set your router's DNS back first, then run this again with --yes."; exit 1; }
  read -rp "Have you set your router's DNS back to automatic? (yes/no) " OK < /dev/tty
  [ "$OK" = yes ] || { echo "Do that first (see docs/UNINSTALL.md). Nothing was changed."; exit 1; }
fi

# Stop the bandwidth shaper first so it restores the network (corrective ARP) before we remove it.
systemctl disable --now homenetwatch-shaper 2>/dev/null || true
rm -f /etc/systemd/system/homenetwatch-shaper.service
systemctl disable --now homenetwatch 2>/dev/null || true
rm -f /etc/systemd/system/homenetwatch.service
systemctl daemon-reload

if [ -d "$APP/data" ] && [ "$DELETE_DATA" != yes ]; then
  KEEP="/root/homenetwatch-data-$(date +%Y%m%d-%H%M%S)"
  cp -a "$APP/data" "$KEEP"
  chown -R root:root "$KEEP"
  chmod 700 "$KEEP"
  echo "Your data (history, names, rules) was copied to $KEEP. Delete it with: sudo rm -rf $KEEP"
fi
rm -rf "$APP" /etc/homenetwatch
id homenetwatch >/dev/null 2>&1 && userdel homenetwatch
echo "Home Net Watch is removed. Node.js was left installed (remove it with: sudo rm -rf /usr/local/bin/node /usr/local/bin/npm /usr/local/bin/npx /usr/local/lib/node_modules /usr/local/include/node)."
echo "Also remove the 'Home Net Watch' certificate from any phone or computer you installed it on."
