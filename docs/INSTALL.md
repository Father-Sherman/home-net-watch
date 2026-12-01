# Installing Home Net Watch

About 30 minutes. You'll need:

- A **Raspberry Pi 3, 4 or 5** with power supply and a microSD card (16 GB or more)
- A **network cable** from the Pi to your router (more reliable than Wi-Fi)
- A computer to set up the card, and access to your **router's settings** (its admin password is often on a sticker)

## 1. Prepare the Pi

1. On your computer, install **Raspberry Pi Imager** from raspberrypi.com/software.
2. Choose your Pi model, **Raspberry Pi OS Lite (64-bit)**, and your microSD card.
3. When it asks about settings, choose **Edit settings**:
   - set a username and password you'll remember,
   - under **Services**, turn on **SSH** (so you can reach the Pi from your computer).
4. Write the card, put it in the Pi, plug the Pi into the router with the cable, then plug in power.

## 2. Run the installer

From your computer, connect to the Pi (wait a couple of minutes after power-on):

```
ssh yourusername@raspberrypi.local
```

(Use the username you chose. If `raspberrypi.local` doesn't work, find the Pi's address in your router's device list.)

Then run:

```
curl -fsSL https://github.com/Father-Sherman/home-net-watch/releases/latest/download/install.sh | sudo bash
```

It installs everything, asks you to choose a **dashboard password**, and prints the Pi's address
(for example `192.168.1.50`). Write that address down.

## 3. Keep the Pi's address fixed

In your router's settings, find **DHCP reservation** (also called *address reservation* or *static lease*) and
reserve the Pi's current address for it. Otherwise the router may give it a different address later and the
filtering stops.

## 4. Send the house's lookups to the Pi

In your router's settings, find the **DNS server** setting for your home network. It's usually under **LAN**,
**DHCP** or **Network** settings, not the "WAN/Internet" one. Set the **primary DNS** to the Pi's address.

**Secondary DNS: your choice.**
- **Empty** (or the Pi's address again): if the Pi is off, the internet stops working, so nobody can get around the
  filter by unplugging it.
- **Your router's address**: if the Pi is off, the internet keeps working, but without filtering.

Devices pick up the change as they reconnect. Turning Wi-Fi off and on speeds it up.

**IPv6:** if your router hands out its own IPv6 DNS server, devices may use that and skip the Pi. If the Live page
stays quiet while devices are in use, turn off IPv6 DNS (or IPv6) for the home network in the router.

Help for common routers:
- **TP-Link:** Advanced → Network → DHCP Server → Primary DNS.
- **Netgear:** Advanced → Setup → LAN Setup → (DHCP) DNS server.
- **Google Nest Wifi / Google Wifi, Eero, and Netgear's "Internet Setup" DNS:** these only change the DNS the *router*
  uses; devices still ask the router. Filtering works, but every device shows up as the router, so per-device
  history, rules and limits don't. If you can, set the Pi's address as the DNS server on each child's device instead
  (Wi-Fi settings → the network → DNS → manual).
- **Comcast/Xfinity gateways** often don't allow changing DNS. Put your own router behind it, or set DNS on each device.
- **CenturyLink / Actiontec C3000A:** Advanced Setup → DHCP Settings → DHCP DNS Type → Custom Servers.

## 5. Open the dashboard from your phone or computer

The dashboard uses https with a certificate your Pi made for itself. Install that certificate once on each
device you'll check from, so the browser trusts it:

1. Open `http://<pi address>/homenetwatch-ca.crt` and save the file.
2. Install it:
   - **iPhone/iPad:** Settings → Profile Downloaded → Install. Then Settings → General → About → Certificate Trust
     Settings → turn on "Home Net Watch".
   - **Android:** Settings → Security → Encryption & credentials → Install a certificate → CA certificate.
   - **Windows:** double-click the file → Install Certificate → Local Machine → "Trusted Root Certification Authorities".
   - **Mac:** double-click it, then in Keychain Access set it to "Always Trust".
3. Open `https://<pi address>` and sign in with the dashboard password.

The certificate can only vouch for your Pi's address, not for any other website.

## 6. On the kids' devices

- Turn off **Private DNS** (Android: Settings → Network → Private DNS → Off) and **Secure DNS** in browsers.
- iPhones: turn off **iCloud Private Relay** if it's on (Home Net Watch also asks iPhones not to use it on your network).
- For cellular data, use the phone's own parental controls.

## If the Pi's address changes

The certificate is made for the Pi's address. If the address changes (for example after moving to a new router),
run `sudo /opt/homenetwatch/scripts/pi/make-cert.sh --new-ca`, then install the new certificate on your devices again
(step 5) and update the router's DNS setting (step 4).

## Then

- Name each device on its page as you work out whose it is.
- On the **Blocking** page, turn on the categories and SafeSearch, and add rules or time limits.
- Updating: run the install command from step 2 again. Your data is kept.
