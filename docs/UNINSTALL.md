# Removing Home Net Watch

Do these in order.

1. **Router first.** In your router's settings, set the home network's DNS back to automatic/default
   (undo step 4 of the install guide). Wait a few minutes, or turn each device's Wi-Fi off and on.
   If you skip this, websites stop loading once the Pi is gone.
2. **Remove it from the Pi:**
   ```
   sudo bash /opt/homenetwatch/scripts/pi/uninstall.sh
   ```
   This stops it, removes the program, its service, its certificate and its system account, and keeps a copy of
   your data in `/root` (add `--delete-data` to delete the data instead).
3. **Address reservation (optional).** Remove the Pi's reservation from the router's DHCP reservation list.
4. **Certificates.** Remove the "Home Net Watch" certificate from each phone or computer you installed it on:
   - iPhone/iPad: Settings → General → VPN & Device Management → Home Net Watch → Remove Profile.
   - Android: Settings → Security → Encryption & credentials → User credentials → Home Net Watch → Remove.
   - Windows: run `certmgr.msc` → Trusted Root Certification Authorities → Certificates → Home Net Watch → Delete.
   - Mac: Keychain Access → find "Home Net Watch" (under login or System) → Delete.

## What the installer changed

- Installed Node.js in `/usr/local` (only if a new enough one wasn't there), plus `curl`, `ca-certificates`,
  `xz-utils`, `openssl`, `rsync` and `iproute2` from the system's own packages.
- Created a system account `homenetwatch` with no login.
- Put the program in `/opt/homenetwatch`, its data in `/opt/homenetwatch/data`, and the certificate's private key
  in `/etc/homenetwatch`.
- Added the service `/etc/systemd/system/homenetwatch.service`, which starts at boot.

Nothing else on the Pi is changed.

## Running it on a Windows PC instead

1. Set the router's DNS back to automatic.
2. Stop it: run `scripts\stop.ps1` in the Home Net Watch folder, and remove any scheduled task you made to start it.
3. Remove the firewall rules (PowerShell as administrator):
   ```
   Remove-NetFirewallRule -DisplayName "Home Net Watch DNS (UDP)"
   Remove-NetFirewallRule -DisplayName "Home Net Watch DNS (TCP)"
   ```
4. Delete the Home Net Watch folder.
