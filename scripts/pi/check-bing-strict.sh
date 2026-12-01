#!/bin/bash
# Checks which Bing addresses actually filter explicit search results.
# Run on the Pi:  bash /opt/homenetwatch/scripts/pi/check-bing-strict.sh
# "filters" = safe to use in PINNED_ADDRESSES (src/blocking.ts); "NOT filtering" = don't use.
UA="Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36 EdgA/131.0"
ips=$( { getent ahostsv4 strict.bing.com | cut -d' ' -f1; echo 150.171.28.16; echo 204.79.197.220; } | sort -u)
for ip in $ips; do
  n=$(curl -s -m 15 -A "$UA" --resolve "www.bing.com:443:$ip" "https://www.bing.com/search?q=xxx+videos&setlang=en" \
      | grep -oE "<cite>.{0,120}</cite>" | grep -ciE "xvideos|xnxx|pornhub|xhamster")
  if [ "$n" = "0" ]; then echo "$ip  filters"; else echo "$ip  NOT filtering ($n adult results)"; fi
done
