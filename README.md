# Home Net Watch

A small box on your home network that shows which sites and apps each device uses, and lets you
filter and limit them. It runs on a Raspberry Pi and is managed from a dashboard on your phone or computer.

- **See activity:** which sites and apps each device used, when, on a 30-day calendar.
- **Block categories:** adult sites, ads and trackers, and the usual ways around a filter (VPNs, proxies, private DNS).
- **Safe searching:** forces SafeSearch on Google, Bing and DuckDuckGo, YouTube Restricted Mode, and can hide search-result pictures.
- **Rules per device:** block an app or site always or on a schedule (for example, a bedtime cutoff).
- **Daily time limits:** give an app or site, such as YouTube, a daily allowance per device.
- **Approved sites only:** for a young child's device, only the sites you approve work.
- **Alerts:** a device's card turns red when it tries a blocked adult site, and amber when a new device joins.

It works by being the network's DNS server. Each time a device looks up a site, Home Net Watch records it
and decides whether to answer. It sees *which sites* a device visits, not pages, searches or messages.

## Install

You need a Raspberry Pi 3, 4 or 5 running **Raspberry Pi OS (64-bit)**, plugged into your router with a
network cable. Then run:

```
curl -fsSL https://github.com/Father-Sherman/home-net-watch/releases/latest/download/install.sh | sudo bash
```

The [install guide](docs/INSTALL.md) walks through everything, including the router step.
To remove it, see the [uninstall guide](docs/UNINSTALL.md). Optional settings are in [docs/CONFIG.md](docs/CONFIG.md).

## Limits, honestly

- Devices that get an **IPv6 DNS server** from the router can skip the Pi. If yours does, turn off IPv6 DNS
  (or IPv6) for the home network in the router's settings.
- Phones on **cellular data** aren't covered. Use the phone's own parental controls (Family Link, Screen Time) for that.
- A determined teenager can get around network filtering, for example with a VPN app or by setting their own DNS server.
  The "ways around this filter" list and the router's own settings make that harder, not impossible.
- While the Pi is off, nothing is filtered. The dashboard records when that happened.
- Time limits are estimates, based on when a device looks an app up.

## Security

- The dashboard only answers devices on your home network and needs a password. It uses https with a certificate
  made on your Pi, which can only vouch for your Pi.
- The app runs as its own locked-down account and can only write its own data folder.
- Nothing is sent anywhere except normal DNS lookups and the weekly blocklist downloads.

Found a security problem? Please open a private security advisory on GitHub instead of a public issue.

## For developers

```
npm install
npm test          # tests
npm run typecheck
npm start         # runs locally: dashboard at http://localhost:8080
```

Code map:
- `src/dnsProxy.ts`: the DNS server (UDP and TCP)
- `src/blocking.ts`: what to do with each lookup (rules, lists, SafeSearch, approved sites)
- `src/timeLimits.ts`: daily time allowances
- `src/devices.ts`: identifies devices by hardware (MAC) address
- `src/domains.ts`: groups addresses into sites and known apps
- `src/store.ts`: SQLite storage (`node:sqlite`, so nothing native to build)
- `src/server.ts`: dashboard API, sign-in and security checks; the pages are in `public/`
- `src/router.ts`: optional reading of an Actiontec C3000A router's device list
- `scripts/pi/`: the Raspberry Pi installer, service and certificate scripts

Blocklists are from [HaGeZi's DNS Blocklists](https://github.com/hagezi/dns-blocklists).

## License

MIT. See [LICENSE](LICENSE).
