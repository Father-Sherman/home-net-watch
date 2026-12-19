#!/usr/bin/env python3
"""
Home Net Watch bandwidth shaper (privileged helper).

Runs as root in its own systemd service, separate from the main dashboard so the
dashboard keeps its tight, unprivileged sandbox. This helper does only three
things, and only for devices you choose:

  1. Redirect a chosen device's internet traffic through the Pi, at the Ethernet
     (ARP) layer, without changing anything on the router or the device.
  2. Measure each chosen device's live upload/download.
  3. Optionally cap a device's speed, or give a device priority when the line is busy.

It is driven entirely by a config file the main app writes (data/shaper.json).
With no devices enrolled it does nothing at all: no redirection, no shaping, and
the kernel's forwarding/redirect settings are left at their defaults.

FAIL-OPEN is the whole point:
  * Clean stop / Pi reboot: on exit this helper sends corrective ARP so every
    enrolled device and the router immediately relearn each other's real address,
    then it removes all shaping. Internet resumes with no gap.
  * Crash / power loss: it simply stops refreshing the ARP entries. Each device's
    cache then expires on its own (about 1-5 minutes) and it falls back to the
    router by itself. Internet is never left permanently broken.

Nothing here listens on the network or opens anything to the outside world. It is
pure LAN layer-2 plus local files and the local `tc` / `ip` commands.

Usage:
  shaper.py --config data/shaper.json --stats data/shaper-stats.json
  shaper.py --config data/shaper.json --dry-run     # print the plan, change nothing
  shaper.py --config data/shaper.json --teardown    # restore everything and exit
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time

IFACE_DEFAULT = "eth0"
ETH_P_ARP = 0x0806
ARP_REFRESH_SEC = 2.0      # how often we remind devices/router of the redirect
STATS_WRITE_SEC = 1.0      # how often we publish live usage
RESTORE_BURSTS = 5         # corrective ARP packets sent per side on a clean stop
# Shape each pipe to a bit under the real line so the queue (and the "who waits"
# decision) forms on the Pi, not at the modem. Without this headroom the modem is
# the bottleneck and priority can't do anything. Per-device caps stay exact.
PIPE_HEADROOM = 0.92
# Priority tiers. A device at PRIORITY_TIER (1) joins the "priority pool", which is
# guaranteed PRIORITY_POOL_SHARE of each pipe (90%) whenever the line is contended;
# every other device shares the remaining 10% ("normal pool"). Either pool can still
# burst to the whole pipe when the other side is idle, so no bandwidth is wasted.
PRIORITY_TIER = 1
PRIORITY_POOL_SHARE = 0.90

MAC_RE = re.compile(r"^[0-9a-f]{2}(:[0-9a-f]{2}){5}$")
IP_RE = re.compile(r"^\d{1,3}(\.\d{1,3}){3}$")


# --------------------------------------------------------------------------
# small helpers
# --------------------------------------------------------------------------

def log(msg: str) -> None:
    print(f"[shaper] {msg}", flush=True)


def valid_mac(mac: str) -> bool:
    return isinstance(mac, str) and bool(MAC_RE.match(mac.lower()))


def valid_ip(ip: str) -> bool:
    if not isinstance(ip, str) or not IP_RE.match(ip):
        return False
    return all(0 <= int(p) <= 255 for p in ip.split("."))


def mac_bytes(mac: str) -> bytes:
    return bytes(int(b, 16) for b in mac.split(":"))


def ip_bytes(ip: str) -> bytes:
    return socket.inet_aton(ip)


def run(cmd: list[str], *, check: bool = True, dry: bool = False) -> int:
    """Run a system command. In dry-run mode just print it."""
    if dry:
        print("    " + " ".join(cmd))
        return 0
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0 and check:
        log(f"command failed ({res.returncode}): {' '.join(cmd)}\n{res.stderr.strip()}")
    return res.returncode


def write_atomic(path: str, data: str) -> None:
    d = os.path.dirname(path) or "."
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".tmp-", suffix=".json")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(data)
        os.chmod(tmp, 0o644)  # the unprivileged dashboard account reads this
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


# --------------------------------------------------------------------------
# config
# --------------------------------------------------------------------------

class Device:
    __slots__ = ("key", "ip", "mac", "down_kbit", "up_kbit", "priority", "suspended", "classid")

    def __init__(self, key, ip, mac, down_kbit, up_kbit, priority, suspended=False):
        self.key = key
        self.ip = ip
        self.mac = mac.lower()
        self.down_kbit = down_kbit    # None = measure only, no cap
        self.up_kbit = up_kbit
        self.priority = priority      # 1 = highest (served first on a busy line) .. 5 = lowest
        self.suspended = suspended    # True = internet cut off for this device
        self.classid = 0              # assigned when shaping is built (not for suspended)


class Config:
    def __init__(self, raw: dict):
        self.enabled = bool(raw.get("enabled", False))
        self.iface = raw.get("iface", IFACE_DEFAULT)
        # The router's address can be given by the app, but we auto-detect it from
        # the Pi's own routing/neighbour tables so the app never has to track it.
        self.router_ip = raw.get("routerIp") or detect_gateway_ip() or ""
        self.router_mac = (raw.get("routerMac") or (detect_mac(self.router_ip) if self.router_ip else "") or "").lower()
        # Real internet capacity in kbit/s, download and upload. These are what let
        # priority actually bite: the shaper caps the pipes just under them so the
        # queue (and the "who goes first" decision) lives on the Pi, not at the modem.
        # Unset (0) falls back to a high value, so caps still work but priority can't -
        # there is no contention to arbitrate until the real speeds are entered.
        self.downlink_kbit = int(raw.get("downlinkKbit") or 1_000_000)
        self.uplink_kbit = int(raw.get("uplinkKbit") or 1_000_000)
        # The LAN subnet, used to send all remaining local traffic to the low-priority
        # default classes so it yields to prioritized devices.
        self.lan_cidr = detect_lan_cidr(self.iface, self.router_ip)
        self.devices: list[Device] = []
        for d in raw.get("devices", []):
            if not (valid_ip(d.get("ip", "")) and valid_mac(d.get("mac", ""))):
                log(f"skipping device with bad ip/mac: {d!r}")
                continue
            self.devices.append(Device(
                key=d.get("key", d["mac"]),
                ip=d["ip"],
                mac=d["mac"],
                down_kbit=_pos_int(d.get("downKbit")),
                up_kbit=_pos_int(d.get("upKbit")),
                priority=int(d.get("priority", 3)),
                suspended=bool(d.get("suspended")),
            ))

    def router_ok(self) -> bool:
        return valid_ip(self.router_ip) and valid_mac(self.router_mac)

    def active(self) -> bool:
        return self.enabled and self.router_ok() and len(self.devices) > 0


def _pos_int(v):
    try:
        n = int(v)
        return n if n > 0 else None
    except (TypeError, ValueError):
        return None


def load_config(path: str) -> Config | None:
    try:
        with open(path) as f:
            return Config(json.load(f))
    except FileNotFoundError:
        return Config({})       # no file yet = dormant
    except Exception as e:
        log(f"could not read config {path}: {e}")
        return None             # leave the current state untouched


# --------------------------------------------------------------------------
# ARP redirection
# --------------------------------------------------------------------------

class Arp:
    """Sends ARP frames on the LAN to steer (or restore) a device's routing."""

    def __init__(self, iface: str, dry: bool = False):
        self.iface = iface
        self.dry = dry
        self.sock = None
        self.pi_mac = get_iface_mac(iface)
        if not self.dry:
            self.sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ARP))
            self.sock.bind((iface, ETH_P_ARP))

    def _frame(self, dst_mac, src_mac, oper, sender_ip, sender_mac, target_ip, target_mac):
        eth = mac_bytes(dst_mac) + mac_bytes(src_mac) + struct.pack("!H", ETH_P_ARP)
        arp = struct.pack(
            "!HHBBH", 1, 0x0800, 6, 4, oper
        ) + mac_bytes(sender_mac) + ip_bytes(sender_ip) + mac_bytes(target_mac) + ip_bytes(target_ip)
        return eth + arp

    def _send(self, frame):
        if self.dry:
            return
        self.sock.send(frame)

    def poison(self, dev: Device, router_ip: str) -> None:
        """Tell the device that the router's IP is at the Pi, and tell the router
        that the device's IP is at the Pi. Sent as both a reply and a request so
        caches on either OS update reliably."""
        # device <- "router_ip is at pi_mac"
        for oper in (2, 1):
            self._send(self._frame(dev.mac, self.pi_mac, oper, router_ip, self.pi_mac, dev.ip, dev.mac))

    def poison_router(self, dev: Device, router_mac: str, router_ip: str) -> None:
        # router <- "device_ip is at pi_mac"
        for oper in (2, 1):
            self._send(self._frame(router_mac, self.pi_mac, oper, dev.ip, self.pi_mac, router_ip, router_mac))

    def restore(self, dev: Device, router_ip: str, router_mac: str) -> None:
        """Undo the redirect: give the device the router's real address and give
        the router the device's real address. Sent several times for good measure."""
        for _ in range(RESTORE_BURSTS):
            # device <- "router_ip is at router_mac"  (spoofed source mac = the router)
            self._send(self._frame(dev.mac, router_mac, 2, router_ip, router_mac, dev.ip, dev.mac))
            # router <- "device_ip is at device_mac"
            self._send(self._frame(router_mac, dev.mac, 2, dev.ip, dev.mac, router_ip, router_mac))
            if not self.dry:
                time.sleep(0.05)

    def close(self):
        if self.sock:
            self.sock.close()
            self.sock = None


def get_iface_mac(iface: str) -> str:
    try:
        with open(f"/sys/class/net/{iface}/address") as f:
            return f.read().strip().lower()
    except OSError:
        return "00:00:00:00:00:00"


def detect_gateway_ip() -> str:
    """The default-route gateway IP (the home router), from `ip route`."""
    try:
        res = subprocess.run(["ip", "route", "show", "default"], capture_output=True, text=True)
        m = re.search(r"default via (\d{1,3}(?:\.\d{1,3}){3})", res.stdout)
        return m.group(1) if m else ""
    except Exception:
        return ""


def detect_lan_cidr(iface: str, fallback_ip: str = "") -> str:
    """The Pi's local subnet in CIDR form (e.g. 192.168.0.0/24), from the iface's
    own address. Falls back to a /24 around the router if that can't be read."""
    try:
        res = subprocess.run(["ip", "-o", "-f", "inet", "addr", "show", iface],
                             capture_output=True, text=True)
        m = re.search(r"inet (\d{1,3}(?:\.\d{1,3}){3})/(\d{1,2})", res.stdout)
        if m:
            return str(ipaddress.ip_network(f"{m.group(1)}/{m.group(2)}", strict=False))
    except Exception:
        pass
    if valid_ip(fallback_ip):
        a = fallback_ip.split(".")
        return f"{a[0]}.{a[1]}.{a[2]}.0/24"
    return ""


def detect_mac(ip: str) -> str:
    """The hardware address the Pi has learned for `ip`, from `ip neigh`.
    Pings once first so the neighbour entry is present."""
    if not valid_ip(ip):
        return ""
    try:
        res = subprocess.run(["ip", "neigh", "show", ip], capture_output=True, text=True)
        m = re.search(r"lladdr ([0-9a-f]{2}(?::[0-9a-f]{2}){5})", res.stdout.lower())
        if m:
            return m.group(1)
        subprocess.run(["ping", "-c", "1", "-W", "1", ip], capture_output=True)
        res = subprocess.run(["ip", "neigh", "show", ip], capture_output=True, text=True)
        m = re.search(r"lladdr ([0-9a-f]{2}(?::[0-9a-f]{2}){5})", res.stdout.lower())
        return m.group(1) if m else ""
    except Exception:
        return ""


# --------------------------------------------------------------------------
# kernel forwarding settings
# --------------------------------------------------------------------------

class Sysctls:
    """Turns on packet forwarding and turns OFF ICMP redirects (so the Pi does not
    tell a device to bypass it) while shaping is active, and restores both on exit."""

    KEYS = {
        "forward_all": "/proc/sys/net/ipv4/conf/all/forwarding",
        "redir_all": "/proc/sys/net/ipv4/conf/all/send_redirects",
    }

    def __init__(self, iface: str, dry: bool = False):
        self.dry = dry
        self.KEYS["redir_if"] = f"/proc/sys/net/ipv4/conf/{iface}/send_redirects"
        self.saved: dict[str, str] = {}

    def _read(self, path):
        try:
            with open(path) as f:
                return f.read().strip()
        except OSError:
            return None

    def _write(self, path, val):
        if self.dry:
            print(f"    echo {val} > {path}")
            return
        try:
            with open(path, "w") as f:
                f.write(val)
        except OSError as e:
            log(f"could not set {path}: {e}")

    def enable(self):
        for name, path in self.KEYS.items():
            cur = self._read(path)
            if cur is not None and name not in self.saved:
                self.saved[name] = cur
            self._write(path, "1" if name == "forward_all" else "0")

    def restore(self):
        for name, path in self.KEYS.items():
            if name in self.saved:
                self._write(path, self.saved[name])
        self.saved.clear()


# --------------------------------------------------------------------------
# traffic shaping (tc HTB on the single NIC's egress)
# --------------------------------------------------------------------------
#
# Both directions of a forwarded device's traffic leave the Pi on eth0, so one HTB
# tree on eth0 measures and shapes both - but download and upload are separate pipes
# (an internet link is usually faster down than up), so we model them separately:
#
#   root 1:1
#    |- download pipe 1:10  (ceil = real downlink)   <- packets to a LAN device
#    |   |- priority pool 1:12  (rate 90% of pipe, ceil = pipe)
#    |   |   |- 1:40,1:44,...  one leaf per PRIORITY-1 device
#    |   |- normal pool   1:13  (rate 10% of pipe, ceil = pipe)
#    |       |- 1:11  default-down  (prio 6, the Pi's own + unmanaged traffic)
#    |       |- 1:42,1:46,...  one leaf per non-priority-1 device (prio = device.priority)
#    |- upload pipe   1:20  (ceil = real uplink)      <- packets from a LAN device
#        |- priority pool 1:22  (rate 90% of pipe) -> priority-1 device upload leaves
#        |- normal pool   1:23  (rate 10% of pipe) -> 1:21 default-up + other upload leaves
#
# The two pools are the whole mechanism. Under contention HTB honours each pool's
# guaranteed rate, so the priority pool gets 90% of the pipe and the normal pool 10%;
# but each pool's ceiling is the full pipe, so whichever side is idle lets the other
# burst to 100% (no bandwidth wasted). Within a pool, leaves are ordered by prio, so a
# priority-2 device still beats a priority-3 device for the normal pool's share. A
# device's leaf has a tiny guaranteed rate (so a starved class still passes acks/DNS)
# and a ceiling of the whole pipe (or its own cap). With NO priority-1 device the
# priority pool is empty and the normal pool gets the whole pipe - back to plain
# prio ordering. Priority only bites when the pipe ceilings are the real line speed;
# otherwise the pipes sit at 1 Gbit and nothing ever contends.

class Shaper:
    def __init__(self, iface: str, downlink_kbit: int, uplink_kbit: int,
                 lan_cidr: str = "", dry: bool = False):
        self.iface = iface
        self.downlink = max(1000, downlink_kbit)
        self.uplink = max(1000, uplink_kbit)
        self.lan_cidr = lan_cidr or ""
        self.dry = dry
        self.built = False

    def _tc(self, args: list[str], check=True):
        run(["tc"] + args, check=check, dry=self.dry)

    def teardown(self):
        # Deleting the root qdisc removes every class and filter under it.
        self._tc(["qdisc", "del", "dev", self.iface, "root"], check=False)
        self.built = False

    def build(self, devices: list[Device]):
        self.teardown()
        # Pipe ceilings sit just under the real line (headroom) so the Pi is the
        # bottleneck and priority can bite; device caps below stay exact.
        down = max(1000, int(self.downlink * PIPE_HEADROOM))
        up = max(1000, int(self.uplink * PIPE_HEADROOM))
        total = down + up
        # Explicit quantum (~1 MTU) on every class so HTB does not warn about, or
        # mis-size, the quantum it would otherwise derive from the rate.
        q = ["quantum", "1514"]
        # tiny guaranteed floors so a starved class still passes acks/DNS
        floor_d = max(64, down // 1000)
        floor_u = max(64, up // 1000)
        # Split each pipe into a priority pool and a normal pool. The priority pool is
        # guaranteed 90% of the pipe when at least one priority-1 device is enrolled;
        # otherwise it is empty and the normal pool gets the whole pipe. Both pools
        # ceil at the full pipe, so whichever is idle lets the other burst to 100%.
        has_priority = any(d.priority == PRIORITY_TIER for d in devices)
        pshare = PRIORITY_POOL_SHARE if has_priority else 0.0
        pri_down = max(floor_d, int(down * pshare))
        nor_down = max(floor_d, down - pri_down)
        pri_up = max(floor_u, int(up * pshare))
        nor_up = max(floor_u, up - pri_up)
        # Unmatched packets (non-IP) fall to the default-up leaf (1:21, in the normal pool).
        self._tc(["qdisc", "add", "dev", self.iface, "root", "handle", "1:", "htb", "default", "21"])
        self._tc(["class", "add", "dev", self.iface, "parent", "1:", "classid", "1:1",
                  "htb", "rate", f"{total}kbit", "ceil", f"{total}kbit"] + q)
        # the two direction pipes
        self._tc(["class", "add", "dev", self.iface, "parent", "1:1", "classid", "1:10",
                  "htb", "rate", f"{down}kbit", "ceil", f"{down}kbit"] + q)
        self._tc(["class", "add", "dev", self.iface, "parent", "1:1", "classid", "1:20",
                  "htb", "rate", f"{up}kbit", "ceil", f"{up}kbit"] + q)
        # priority pool (1:12/1:22) and normal pool (1:13/1:23) under each pipe
        self._tc(["class", "add", "dev", self.iface, "parent", "1:10", "classid", "1:12",
                  "htb", "rate", f"{pri_down}kbit", "ceil", f"{down}kbit", "prio", "1"] + q)
        self._tc(["class", "add", "dev", self.iface, "parent", "1:10", "classid", "1:13",
                  "htb", "rate", f"{nor_down}kbit", "ceil", f"{down}kbit", "prio", "5"] + q)
        self._tc(["class", "add", "dev", self.iface, "parent", "1:20", "classid", "1:22",
                  "htb", "rate", f"{pri_up}kbit", "ceil", f"{up}kbit", "prio", "1"] + q)
        self._tc(["class", "add", "dev", self.iface, "parent", "1:20", "classid", "1:23",
                  "htb", "rate", f"{nor_up}kbit", "ceil", f"{up}kbit", "prio", "5"] + q)
        # lowest-priority default leaves (the Pi's own + unmanaged LAN traffic), in the normal pool
        self._tc(["class", "add", "dev", self.iface, "parent", "1:13", "classid", "1:11",
                  "htb", "rate", f"{floor_d}kbit", "ceil", f"{down}kbit", "prio", "6"] + q)
        self._tc(["class", "add", "dev", self.iface, "parent", "1:23", "classid", "1:21",
                  "htb", "rate", f"{floor_u}kbit", "ceil", f"{up}kbit", "prio", "6"] + q)
        self._tc(["qdisc", "add", "dev", self.iface, "parent", "1:11", "fq_codel"])
        self._tc(["qdisc", "add", "dev", self.iface, "parent", "1:21", "fq_codel"])
        # subnet catch-all -> default leaves (prio 2, tried after device-specific prio 1)
        if self.lan_cidr:
            self._tc(["filter", "add", "dev", self.iface, "parent", "1:", "protocol", "ip",
                      "prio", "2", "u32", "match", "ip", "dst", self.lan_cidr, "flowid", "1:11"])
            self._tc(["filter", "add", "dev", self.iface, "parent", "1:", "protocol", "ip",
                      "prio", "2", "u32", "match", "ip", "src", self.lan_cidr, "flowid", "1:21"])

        cid = 40
        for dev in devices:
            dev.classid = cid
            down_ceil = min(dev.down_kbit or down, down)
            up_ceil = min(dev.up_kbit or up, up)
            prio = str(dev.priority)
            # a priority-1 device's leaves live in the priority pool; everyone else in the normal pool
            in_priority = dev.priority == PRIORITY_TIER
            down_parent = "1:12" if in_priority else "1:13"
            up_parent = "1:22" if in_priority else "1:23"
            # download leaf under the download pipe's pool, upload leaf under the upload pipe's pool
            self._tc(["class", "add", "dev", self.iface, "parent", down_parent, "classid", f"1:{cid}",
                      "htb", "rate", f"{floor_d}kbit", "ceil", f"{down_ceil}kbit", "prio", prio] + q)
            self._tc(["class", "add", "dev", self.iface, "parent", up_parent, "classid", f"1:{cid+1}",
                      "htb", "rate", f"{floor_u}kbit", "ceil", f"{up_ceil}kbit", "prio", prio] + q)
            self._tc(["qdisc", "add", "dev", self.iface, "parent", f"1:{cid}", "fq_codel"])
            self._tc(["qdisc", "add", "dev", self.iface, "parent", f"1:{cid+1}", "fq_codel"])
            # device-specific filters (prio 1 beats the subnet catch-all):
            # dst=device -> its download leaf, src=device -> its upload leaf
            self._tc(["filter", "add", "dev", self.iface, "parent", "1:", "protocol", "ip",
                      "prio", "1", "u32", "match", "ip", "dst", f"{dev.ip}/32", "flowid", f"1:{cid}"])
            self._tc(["filter", "add", "dev", self.iface, "parent", "1:", "protocol", "ip",
                      "prio", "1", "u32", "match", "ip", "src", f"{dev.ip}/32", "flowid", f"1:{cid+1}"])
            cid += 2
        self.built = True

    def read_bytes(self) -> dict[int, int]:
        """classid number -> bytes sent, parsed from `tc -s class show`."""
        if self.dry:
            return {}
        res = subprocess.run(["tc", "-s", "class", "show", "dev", self.iface],
                             capture_output=True, text=True)
        return parse_class_bytes(res.stdout)


def parse_class_bytes(text: str) -> dict[int, int]:
    """Parse `tc -s class show` output into {leaf classid number: bytes}."""
    out: dict[int, int] = {}
    cur = None
    for line in text.splitlines():
        m = re.search(r"class htb 1:([0-9a-fx]+)", line)
        if m:
            try:
                cur = int(m.group(1), 16) if m.group(1).startswith("0x") else int(m.group(1))
            except ValueError:
                cur = None
            continue
        m = re.search(r"Sent (\d+) bytes", line)
        if m and cur is not None:
            out[cur] = int(m.group(1))
            cur = None
    return out


# --------------------------------------------------------------------------
# suspend (cut a device's internet) via nftables
# --------------------------------------------------------------------------
#
# A suspended device is ARP-redirected through the Pi (like a shaped one), but
# instead of being forwarded its traffic is DROPPED in the forward hook. The
# device stays on Wi-Fi and can still reach the Pi itself (so DNS still answers),
# but nothing beyond the Pi loads. Our rules live in their own table so they never
# disturb anything else, and the table is deleted on teardown.

NFT_TABLE = "hnw_shaper"


class Firewall:
    def __init__(self, dry: bool = False):
        self.dry = dry
        self.active_ips: list[str] = []

    def _nft(self, args: list[str], check=True):
        run(["nft"] + args, check=check, dry=self.dry)

    def apply(self, suspended_ips: list[str]):
        # Rebuild from scratch each time so the rules always match the config.
        self.teardown()
        if not suspended_ips:
            return
        self._nft(["add", "table", "ip", NFT_TABLE])
        self._nft(["add", "chain", "ip", NFT_TABLE, "forward",
                   "{ type filter hook forward priority -10 ; policy accept ; }"])
        for ip in suspended_ips:
            # drop this device's traffic in both directions (to and from the internet);
            # "counter" lets the dashboard/logs show how much was blocked.
            self._nft(["add", "rule", "ip", NFT_TABLE, "forward", "ip", "saddr", ip, "counter", "drop"])
            self._nft(["add", "rule", "ip", NFT_TABLE, "forward", "ip", "daddr", ip, "counter", "drop"])
        self.active_ips = list(suspended_ips)

    def teardown(self):
        # Delete our whole table; harmless if it doesn't exist.
        self._nft(["delete", "table", "ip", NFT_TABLE], check=False)
        self.active_ips = []


# --------------------------------------------------------------------------
# main loop
# --------------------------------------------------------------------------

class Runner:
    def __init__(self, config_path: str, stats_path: str, dry: bool = False):
        self.config_path = config_path
        self.stats_path = stats_path
        self.dry = dry
        self.cfg = Config({})
        self.arp: Arp | None = None
        self.sysctls: Sysctls | None = None
        self.shaper: Shaper | None = None
        self.firewall: Firewall | None = None
        self.iface = IFACE_DEFAULT
        self.prev_bytes: dict[int, int] = {}
        self.prev_ts = 0.0
        self.stop = False

    def _teardown_active(self):
        """Restore the network to normal and drop all shaping (fail-open)."""
        if self.arp and self.cfg.router_ok():
            for dev in self.cfg.devices:
                self.arp.restore(dev, self.cfg.router_ip, self.cfg.router_mac)
        if self.firewall:
            self.firewall.teardown()
        if self.shaper:
            self.shaper.teardown()
        if self.sysctls:
            self.sysctls.restore()
        self.arp = self.shaper = self.sysctls = self.firewall = None
        self.prev_bytes = {}

    def apply(self, cfg: Config):
        """Make the live state match the new config."""
        was_active = self.shaper is not None

        # Always restore the PREVIOUS set first (this uses the old self.cfg, so a
        # device being removed gets its corrective ARP), then switch to the new one.
        if was_active:
            self._teardown_active()
        self.cfg = cfg
        self.iface = cfg.iface

        if not cfg.active():
            if was_active:
                log("no devices enrolled - restoring normal network")
            self._write_dormant_stats()
            return

        suspended = [d for d in cfg.devices if d.suspended]
        shaped = [d for d in cfg.devices if not d.suspended]

        self.sysctls = Sysctls(self.iface, self.dry)
        self.sysctls.enable()
        self.shaper = Shaper(self.iface, cfg.downlink_kbit, cfg.uplink_kbit, cfg.lan_cidr, self.dry)
        self.shaper.build(shaped)          # suspended devices are dropped, not shaped
        self.firewall = Firewall(self.dry)
        self.firewall.apply([d.ip for d in suspended])
        self.arp = Arp(self.iface, self.dry)   # redirect ALL (shaped + suspended) through the Pi
        log(f"active: {len(shaped)} shaped, {len(suspended)} suspended on {self.iface}; "
            f"down {cfg.downlink_kbit} up {cfg.uplink_kbit} kbit; lan {cfg.lan_cidr}")

    def _write_dormant_stats(self):
        if self.dry:
            return
        try:
            write_atomic(self.stats_path, json.dumps({"ts": round(time.time() * 1000), "active": False, "devices": {}}))
        except Exception:
            pass

    def refresh_arp(self):
        if not self.arp:
            return
        for dev in self.cfg.devices:
            self.arp.poison(dev, self.cfg.router_ip)
            self.arp.poison_router(dev, self.cfg.router_mac, self.cfg.router_ip)

    def publish_stats(self):
        if not self.shaper or not self.shaper.built:
            return
        now = time.time()
        cur = self.shaper.read_bytes()
        dt = now - self.prev_ts if self.prev_ts else 0
        devices = {}
        for dev in self.cfg.devices:
            if dev.suspended:
                devices[dev.key] = {"ip": dev.ip, "downBitsPerSec": 0, "upBitsPerSec": 0,
                                    "downCapKbit": dev.down_kbit, "upCapKbit": dev.up_kbit,
                                    "priority": dev.priority, "suspended": True}
                continue
            dc, uc = dev.classid, dev.classid + 1
            down_b = cur.get(dc, 0)
            up_b = cur.get(uc, 0)
            down_bps = up_bps = 0
            if dt > 0:
                down_bps = max(0, (down_b - self.prev_bytes.get(dc, down_b))) * 8 / dt
                up_bps = max(0, (up_b - self.prev_bytes.get(uc, up_b))) * 8 / dt
            devices[dev.key] = {
                "ip": dev.ip,
                "downBitsPerSec": round(down_bps),
                "upBitsPerSec": round(up_bps),
                "downCapKbit": dev.down_kbit,
                "upCapKbit": dev.up_kbit,
                "priority": dev.priority,
                "suspended": False,
            }
        self.prev_bytes = cur
        self.prev_ts = now
        payload = {"ts": round(now * 1000), "active": True, "iface": self.iface, "devices": devices}
        try:
            write_atomic(self.stats_path, json.dumps(payload))
        except Exception as e:
            log(f"could not write stats: {e}")

    def run(self):
        signal.signal(signal.SIGTERM, self._on_signal)
        signal.signal(signal.SIGINT, self._on_signal)
        last_cfg_mtime = -1.0
        last_arp = 0.0
        last_stats = 0.0
        try:
            while not self.stop:
                try:
                    mtime = os.path.getmtime(self.config_path)
                except OSError:
                    mtime = 0.0
                if mtime != last_cfg_mtime:
                    cfg = load_config(self.config_path)
                    if cfg is not None:
                        try:
                            self.apply(cfg)
                        except Exception as e:
                            log(f"could not apply config, restoring normal network: {e}")
                            self._teardown_active()
                    last_cfg_mtime = mtime
                now = time.time()
                if self.arp and now - last_arp >= ARP_REFRESH_SEC:
                    self.refresh_arp()
                    last_arp = now
                if now - last_stats >= STATS_WRITE_SEC:
                    self.publish_stats()
                    last_stats = now
                time.sleep(0.25)
        finally:
            log("stopping - restoring normal network")
            self._teardown_active()
            if not self.dry:
                try:
                    write_atomic(self.stats_path, json.dumps({"ts": round(time.time()*1000), "active": False, "devices": {}}))
                except Exception:
                    pass

    def _on_signal(self, *_):
        self.stop = True


def main():
    ap = argparse.ArgumentParser(description="Home Net Watch bandwidth shaper")
    ap.add_argument("--config", default="data/shaper.json")
    ap.add_argument("--stats", default="data/shaper-stats.json")
    ap.add_argument("--dry-run", action="store_true", help="print the plan, change nothing")
    ap.add_argument("--teardown", action="store_true", help="restore the network and exit")
    args = ap.parse_args()

    if args.teardown:
        cfg = load_config(args.config) or Config({})
        r = Runner(args.config, args.stats, dry=False)
        r.cfg = cfg
        # Create every piece so leftover shaping/firewall/ARP is cleared unconditionally.
        r.arp = Arp(cfg.iface, False) if cfg.active() else None
        r.sysctls = Sysctls(cfg.iface, False)
        r.shaper = Shaper(cfg.iface, cfg.downlink_kbit, cfg.uplink_kbit, cfg.lan_cidr, False)
        r.firewall = Firewall(False)
        r._teardown_active()
        log("teardown complete")
        return

    if args.dry_run:
        cfg = load_config(args.config) or Config({})
        log(f"config enabled={cfg.enabled} router_ok={cfg.router_ok()} devices={len(cfg.devices)} active={cfg.active()}")
        if cfg.active():
            suspended = [d for d in cfg.devices if d.suspended]
            shaped = [d for d in cfg.devices if not d.suspended]
            print("  would set kernel forwarding on, ICMP redirects off:")
            Sysctls(cfg.iface, True).enable()
            print("  would build shaping:")
            Shaper(cfg.iface, cfg.downlink_kbit, cfg.uplink_kbit, cfg.lan_cidr, True).build(shaped)
            if suspended:
                print("  would cut internet (drop forwarded traffic) for:")
                Firewall(True).apply([d.ip for d in suspended])
            print("  would ARP-redirect each device's traffic through the Pi (and restore on stop).")
        else:
            print("  dormant: nothing would be changed on the network.")
        return

    r = Runner(args.config, args.stats, dry=False)
    r.run()


if __name__ == "__main__":
    main()
