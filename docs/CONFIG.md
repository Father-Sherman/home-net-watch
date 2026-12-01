# Settings

Most settings are on the dashboard. A few network details can be set in `/opt/homenetwatch/data/config.json`.
The file is optional, and updates never change it. After editing it, restart: `sudo systemctl restart homenetwatch`.

```json
{
  "upstreams": ["192.168.1.1", "1.1.1.1"],
  "networkOrder": ["Home Wi-Fi", "Guest Wi-Fi"],
  "router": {
    "model": "actiontec-c3000a",
    "url": "http://192.168.1.1",
    "username": "admin",
    "networks": { "SSID 1": "Home Wi-Fi", "SSID 1-5G": "Home Wi-Fi", "SSID 2": "Guest Wi-Fi" }
  }
}
```

| Setting | What it does | Default |
|---|---|---|
| `upstreams` | Where lookups are passed on to, in order. | Your router (found automatically), then Cloudflare `1.1.1.1` |
| `networkOrder` | Order of the Wi-Fi sections on the Devices screen. | Alphabetical |
| `router.model` | Read device names and Wi-Fi networks from the router. Only `actiontec-c3000a` is supported so far. | `none` |
| `router.url`, `router.username` | Router's address and admin username. | Your router, `admin` |
| `router.networks` | Router's connection labels → the network names to show. | none |

With a router model set, save its admin password with `sudo /opt/homenetwatch/scripts/set-router-password.sh`.
It's kept in a file only Home Net Watch's own account can read.

Advanced: environment variables `HNW_DNS_PORT`, `HNW_RETENTION_DAYS` (days of history kept, default 90),
`HNW_LAN_HOSTS` (extra names the dashboard answers to) and `HNW_UPSTREAMS` (comma-separated; overrides the file).
Set them with `sudo systemctl edit homenetwatch` (add `[Service]` and lines like `Environment=HNW_RETENTION_DAYS=30`),
which survives updates. Then `sudo systemctl restart homenetwatch`.

## Adding support for another router

`src/router.ts` reads the Actiontec C3000A's device table. Another model needs a similar reader that returns each
device's MAC address, IP address, name and connection. Contributions are welcome.
