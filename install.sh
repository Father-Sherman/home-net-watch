#!/bin/bash
# Home Net Watch installer for a Raspberry Pi (64-bit Raspberry Pi OS or another Debian-based Linux).
#
#   curl -fsSL https://github.com/Father-Sherman/home-net-watch/releases/latest/download/install.sh | sudo bash
#
# Run the same command again any time to update. Your history, device names, rules and passwords are kept.
# What it changes, and how to undo it: docs/UNINSTALL.md.
#
# Everything is inside main(), so nothing runs unless the whole file downloaded.
set -euo pipefail

REPO="Father-Sherman/home-net-watch"
NODE_MAJOR=22
NODE_MIN="22.13.0"   # first version with node:sqlite switched on by default
APP=/opt/homenetwatch

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\n\033[31m%s\033[0m\n' "$*" >&2; exit 1; }
version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }   # $1 >= $2
have_tty() { (: </dev/tty) 2>/dev/null; }
pi_address() { ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit }}'; }

install_node() {
  local arch="$1" tmp base file latest cur
  tmp=$(mktemp -d)
  base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file=$(grep -o "node-v[0-9.]*-linux-${arch}\.tar\.xz" "$tmp/SHASUMS256.txt" | head -1)
  [ -n "$file" ] || { rm -rf "$tmp"; die "Couldn't find a Node.js download for this system."; }
  latest=$(echo "$file" | sed -E 's/^node-v([0-9.]+)-.*/\1/')
  cur=$(node -v 2>/dev/null | sed 's/^v//' || true)
  local where
  where=$(command -v node || true)
  if [ -n "$cur" ] && version_ge "$cur" "$NODE_MIN"; then
    # Keep a Node.js someone else installed. Update our own copy (in /usr/local) to get security fixes.
    if [ "$where" != /usr/local/bin/node ] || [ "$cur" = "$latest" ]; then
      echo "Node.js $cur is installed."; rm -rf "$tmp"; return
    fi
  fi
  echo "Downloading Node.js $latest from nodejs.org"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c --quiet -) \
    || { rm -rf "$tmp"; die "The Node.js download didn't match its published checksum. Nothing was installed."; }
  tar -xJf "$tmp/$file" -C /usr/local --strip-components=1 --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE'
  rm -rf "$tmp"
  echo "Installed Node.js $(/usr/local/bin/node -v)."
}

main() {
  [ "$(id -u)" = 0 ] || die "Run this with sudo (see the command at the top of this file)."
  command -v apt-get >/dev/null || die "This installer needs a Debian-based system such as Raspberry Pi OS."
  local arch
  case "$(uname -m)" in
    aarch64|arm64) arch=arm64 ;;
    x86_64|amd64) arch=x64 ;;
    *) die "Unsupported processor ($(uname -m)). Use a 64-bit OS: Raspberry Pi OS (64-bit) on a Pi 3, 4 or 5." ;;
  esac

  say "1/6  Installing the tools it needs"
  apt-get update -qq </dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates xz-utils openssl rsync iproute2 </dev/null >/dev/null

  say "2/6  Checking Node.js"
  install_node "$arch"

  say "3/6  Checking nothing else is using the DNS port"
  if ss -lnup 2>/dev/null | grep -q ':53 ' && ! systemctl is-active --quiet homenetwatch; then
    ss -lnup | grep ':53 ' || true
    die "Another program is already answering DNS on this machine (port 53). Turn it off first (for example: sudo systemctl disable --now dnsmasq), then run this again."
  fi

  say "4/6  Downloading Home Net Watch"
  local work
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  if [ -n "${HNW_SOURCE:-}" ]; then
    tar -xzf "$HNW_SOURCE" -C "$work"   # for testing a release file before publishing it
  else
    curl -fsSL "https://github.com/$REPO/releases/latest/download/home-net-watch.tar.gz" -o "$work/hnw.tar.gz"
    tar -xzf "$work/hnw.tar.gz" -C "$work"
  fi
  [ -f "$work/home-net-watch/scripts/pi/install.sh" ] || die "The download looks incomplete. Try again in a minute."

  say "5/6  Installing (this takes a few minutes the first time)"
  bash "$work/home-net-watch/scripts/pi/install.sh" </dev/null

  say "6/6  Security"
  if [ ! -f "$APP/data/tls/server.crt" ]; then
    echo "Making this Pi's own https certificate, so the dashboard can be opened safely from your phone."
    bash "$APP/scripts/pi/make-cert.sh" </dev/null
    systemctl restart homenetwatch
  fi
  if [ ! -f "$APP/data/dashboard-password" ]; then
    echo "Choose the password for opening the dashboard from your phone or computer."
    local tries=0
    if have_tty; then
      until bash "$APP/scripts/set-dashboard-password.sh" </dev/tty; do
        tries=$((tries + 1))
        [ "$tries" -lt 3 ] || { echo "Set it later with: sudo $APP/scripts/set-dashboard-password.sh"; break; }
        echo "Let's try that again."
      done
    else
      echo "No keyboard here, so no password was set. Set it with: sudo $APP/scripts/set-dashboard-password.sh"
    fi
  fi

  local ip
  ip=$(pi_address)
  say "Done. Home Net Watch is running."
  cat <<EOF

  Dashboard:  https://${ip:-<this Pi's address>}   (from a phone or computer on your home network)

  Next steps (details in the install guide: https://github.com/$REPO/blob/main/docs/INSTALL.md):
   1. Reserve this Pi's address (${ip:-see your router}) in your router, so it never changes.
   2. In your router, set the home network's DNS server to ${ip:-this Pi's address}.
   3. On each phone or computer you'll check from, open http://${ip:-<address>}/homenetwatch-ca.crt and install
      that certificate (the guide shows how), then open https://${ip:-<address>} and sign in.

  To update later, run the same install command again.
EOF
}

main "$@"
