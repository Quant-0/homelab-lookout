# Network security

What your UniFi gateway blocks, and from where: its **intrusion prevention** (IPS, the *Threat Detected and Blocked* events) and its **firewall rules**. It shows on a world map on the **Security** page, as a card on Home and as a panel on the wall display. One of your own machines that sets off an IPS signature is an alert.

Switch it on in **Admin → Devices → Network security**. The UniFi connection you already have in Devices is enough, with nothing to set up in UniFi; syslog adds more (firewall rules, client names, at once). With both, an event is counted once.

## Sources

| Source | What it gets | How |
|---|---|---|
| **The UniFi console** | The IPS events, read every 5 minutes from the console you already added in Devices (the system log on Network 10 and newer) | Tick it and choose the console. The same read-only local account is enough |
| **Syslog from the gateway** | Every IPS event and every firewall rule that has logging on, the moment it happens, with the client's name and UniFi's own country for the address | In UniFi Network: **Settings → CyberSecure → Traffic Logging → Activity Logging (Syslog) → SIEM Server**, with this server's address and the port chosen here (5514 by default, UDP and TCP). For a firewall rule, switch on *Syslog Logging* in the rule |

Blocks within your own networks (one VLAN to another, or a device to the gateway itself, such as an IoT rule) are left out: they have no place on the map. Tick *Also count blocks between my own networks* to keep them; unticking it again tidies away the ones kept.

Syslog is only accepted from private addresses, or only from the addresses and ranges you list (such as the gateway's, `192.168.1.1`). Lookout keeps the blocked and flagged events only, never allowed traffic. In Docker on the host's network (as in the compose file) the port needs nothing more; otherwise publish it (`5514:5514/udp`). Behind a reverse proxy on `127.0.0.1`, syslog listens on every address (set `SYSLOG_HOST` to choose one).

## Where addresses are

**Show on the map by**:

- **Country** (a database of about 8 MB): each country is shaded by how much came from it, or, for something going out, where it was going.
- **City** (about 130 MB): a dot per city as well; approximate.
- **Not at all**: UniFi still names the country for many events.

The database is DB-IP's free *IP to Country/City Lite* (CC BY 4.0, *IP geolocation by DB-IP*), downloaded when chosen and again each month: from DB-IP itself, or, when that is blocked (some DNS filters block `download.db-ip.com`), the same data as the npm package `@ip-location-db/dbip-…-mmdb`, which may be some months behind. Admin shows where it came from and when it was built. Look-ups happen on the server; no address is sent anywhere.

## How long it is kept

- **Each event**: 1 to 90 days (7 by default). The latest events, signatures and ports on the Security page come from these.
- **The counts** per hour, country and city: 7 days to 3 years (a year by default). The map and the totals come from these, so a year's map needs no year of events.

Admin shows the size these choices take: measured from the last week's events once there are some, a guess until then, and the size now. It is kept in `security.db` next to the history. **Delete what is kept** empties it.

## The Security page

The time span (24 hours, 7 days, 30 days, a year), and:

- **From inside your network** first, when one of your machines set off an IPS signature.
- The totals: blocked, by intrusion prevention, by firewall rules, and how many countries.
- The map: hover a country (or a city's dot) for its count; click it to find it in the list.
- The countries, the signatures and rules, and the ports most often hit.
- The latest events: when, what, in or out, the other end, where it is, the port, the signature or rule, and your machine.

**Zoom the map** with the mouse wheel or two fingers, drag to move it, or use the buttons in its corner (*Whole world* goes back).

**Click an address** (in the latest events, or a machine of yours reaching out) for what is known about it:

- **Who owns it**, from the regional internet registry's record (RDAP, through rdap.org): the owner, the network's name and range, its country, address, the abuse contact to report it to, and when it was registered.
- Its **name** (reverse DNS) and **where it is**; *Show on the map* zooms there.
- **What Lookout has seen from it**: how many events and when, the signatures and rules, the ports, and which of your machines were involved.
- Links to look it up further: AbuseIPDB, GreyNoise, Shodan, VirusTotal and Hurricane Electric's BGP pages (they open those websites, which then see the address).

Asking the registry sends only that address, and only when you click it; the answer is kept for a day.

It needs a login or a remembered device. On a public Home, visitors see the card's numbers and map but not which of your machines did what.

## Home and the wall

On Home, the **Network security** card has the last 24 hours: the number blocked, split by IPS and firewall, the top countries and a small map. Click it for the Security page.

On the wall, add the **Network security** panel (Customize → Add a panel). Its options: show IPS and firewall apart, and the top countries. One of your own machines is named first.

## Alert

The **Network threat** rule on the Alerts tab: one of your own machines (an IPS event going out) set off a signature. It is critical for a high-risk signature, and stays under *Needs you* for the time set in the rule (an hour by default). Blocked attempts from outside are not alerts: they happen all the time, and they were blocked. Untick *One of my own machines … is a Network threat* in Admin to leave it out of Needs you.
