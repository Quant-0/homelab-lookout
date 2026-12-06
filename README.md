# Homelab Lookout

**Your servers, network, power and services on one calm screen.**

Homelab Lookout reads your equipment and shows how it is doing: hardware health from the management controllers, Proxmox VMs and containers, NAS pools, the network, UPSes, smart plugs, your self-hosted apps, and what it all costs in power. It alerts you when something needs you, keeps a history, and never changes anything on a device.

![A tour of the sample lab: Home with what needs you, power and the internet, a device's details, the rack with its lights, services and VMs](docs/guide/img/demo.gif)

It is one Node.js file and a folder of static pages, with **no npm dependencies**. It runs as a Docker container (or Portainer stack), or directly on a small VM or a Raspberry Pi.

> All names, addresses and numbers in this repository and its screenshots are sample data.

---

## What it does

<table>
<tr>
<td width="50%" valign="top">

**See everything**
- **Home**: what needs you, power now and its cost, the internet, every device
- **Rack** drawn to scale with live lights, drives and patch cables
- **Services** with live status and the numbers that matter (34 integrations)
- **VMs and containers** from Proxmox, Docker and Portainer, with backups
- **Wall display** for a tablet or TV
- **Claude usage**: Claude Code tokens, plan limits and API cost, and Claude's status
- **Climate**: temperature, humidity and thermostats by room
- **Network security**: what the UniFi gateway blocks, and from where, on a world map

</td>
<td width="50%" valign="top">

**Know when something is wrong**
- **Alerts** to the installed app (push), ntfy, Telegram, Discord, e-mail, iMessage or a webhook
- **Incidents** with *Acknowledge* from the message itself
- **Check-ins** for backups and cron jobs, **maintenance windows**
- A storage **forecast** that warns before a disk is full
- A **monthly report** of uptime, problems and cost
- **Undo** any change in Admin, or go back to how it was
- **Metrics** for Prometheus/Grafana and Home Assistant

</td>
</tr>
</table>

| | |
|---|---|
| ![The rack with patch cables](docs/guide/img/rack.png) | ![Services](docs/guide/img/services.png) |
| **Rack**: fronts modelled on the real hardware, drives and ports lit live | **Services**: grouped cards with status and numbers from each app |
| ![VMs and containers](docs/guide/img/vms.png) | ![Monthly report](docs/guide/img/report.png) |
| **VMs**: CPU, memory, disk, network and the last backup of every guest | **Report**: uptime, problems, energy and storage growth per month |
| ![The wall display](docs/guide/img/wall.png) | ![Phone](docs/guide/img/phone-home.png) |
| **Wall display**: one screen readable across the room | **On a phone**: installable as an app, with push notifications |

## What it reads

| | |
|---|---|
| **Servers** | Redfish: Dell iDRAC, HPE iLO, Lenovo XClarity, Supermicro (power, PSUs, fans, temperatures, drives) |
| **Virtualisation** | Proxmox VE (nodes, VMs, containers, storage, ZFS, SMART, backups), Docker (socket proxy), Portainer |
| **Storage** | TrueNAS 25.04+, Synology DSM, QNAP and others over SNMPv3 |
| **Network** | UniFi (and Protect cameras, and what the gateway blocks: IPS and firewall over syslog or the API), TP-Link Omada, any SNMPv3 switch or router |
| **Power** | UPSes over NUT or SNMP, Shelly and Tasmota plugs, Home Assistant power sensors; electricity prices for Norway (spot or Norgespris, plus grid tariff) and elsewhere (fixed or by time of day, ENTSO-E spot prices across Europe, Tibber, Octopus Agile, or a Home Assistant sensor; any currency) |
| **Inside machines** | The **Lookout agent**: a small shell script for any Linux machine (memory as Linux counts it, filesystems, systemd services, pending updates) |
| **Climate** | Philips Hue Bridge (motion sensors' temperature), Home Assistant (sensors and thermostats), Shelly H&T, Zigbee2MQTT over MQTT |
| **Claude** | Claude Code's own logs through a small reporter (tokens, sessions, plan limits), a Claude Console organization's usage and cost, and status.claude.com |
| **Anything else** | Ping, TCP port, DNS lookup and web page checks; a custom JSON API card |

Read-only accounts are enough everywhere, and passwords are stored encrypted and never sent back to the browser.

## Install

Two ways, same program and features. [Which one?](docs/getting-started/installation.md)

### With Docker (or Portainer)

The image is public on `ghcr.io/quant-0/homelab-lookout`, for PCs and Raspberry Pi (amd64 and arm64), with no login needed.

**Portainer:** *Stacks → Add stack*, paste [`docker-compose.yml`](docker-compose.yml), and deploy. **Docker Compose:**

```sh
mkdir -p /opt/lookout && cd /opt/lookout
curl -fsSLO https://raw.githubusercontent.com/Quant-0/homelab-lookout/main/docker-compose.yml
docker compose up -d
docker logs lookout      # shows the address and a one-time setup code
```

If the server has more than one network, set `LOOKOUT_HOST` in the file to its LAN address first.

Open the address, enter the setup code and create your admin account. Your data stays in two host folders, `/opt/lookout/data` and `/opt/lookout/key`. The container runs as its own user, with a read-only image and only the permission that ping needs.

→ [Install with Docker in detail](docs/getting-started/install-docker.md): Portainer, settings, folders and permissions, updates, security

### Directly on Linux

A hardened systemd service on Debian or Ubuntu (a VM, an LXC container or a Raspberry Pi):

```sh
git clone https://github.com/Quant-0/homelab-lookout.git
cd homelab-lookout
sudo sh deploy/install.sh --host YOUR-SERVER-IP    # e.g. 192.168.1.20
```

The installer sets up Node.js, a dedicated system user, an encryption key, a local certificate authority and the service, and asks for the admin password.

→ [Install directly on Linux in detail](docs/getting-started/install-linux.md): options, where things live, environment

### Then

Open **https://YOUR-SERVER-IP:8443** (the log or the installer shows the exact address), trust the certificate (the page explains how), and add your first device under **Admin → Devices**, or let **Find devices** look for them. See [First steps](docs/getting-started/first-steps.md).

## Documentation

| Getting started | Features | Configuration |
|---|---|---|
| [Installation: Docker or Linux](docs/getting-started/installation.md) | [Home, rack and wall display](docs/features/home-and-wall.md) | [Admin overview](docs/configuration/admin.md) |
| [Install with Docker](docs/getting-started/install-docker.md) | [Devices and connections](docs/features/devices.md) | [Backups](docs/configuration/backups.md) |
| [Install directly on Linux](docs/getting-started/install-linux.md) | [Find devices](docs/features/find-devices.md) | [Security](docs/configuration/security.md) |
| [First steps: sign in, certificate, app](docs/getting-started/first-steps.md) | [Services and the status page](docs/features/services.md) | [Troubleshooting](docs/troubleshooting.md) |
| [Reverse proxy and a domain name](docs/getting-started/reverse-proxy.md) | [VMs and containers](docs/features/vms-and-containers.md) | [Development and tests](docs/development.md) |
| [Updating](docs/getting-started/updating.md) | [Linux agents](docs/features/linux-agents.md) | |
| | [Alerts and incidents](docs/features/alerts.md) | |
| | [Check-ins and maintenance](docs/features/checkins-and-maintenance.md) | |
| | [Power and energy](docs/features/energy.md) | |
| | [History and the monthly report](docs/features/history-and-reports.md) | |
| | [Metrics: Prometheus, Grafana, Home Assistant](docs/features/metrics.md) | |
| | [Docs, Updates, Log and undo](docs/features/docs-updates-log.md) | |

There is also an illustrated **user guide (PDF)** with every page explained, served by the dashboard at `/guide.pdf` (source in [docs/guide](docs/guide)).

## Security in short

- Login for everything (an optional public dashboard and status page show no addresses or secrets); passkeys and *keep me signed in* are optional.
- Secrets are encrypted at rest (AES-256-GCM, key outside the app) and write-only in the browser.
- Self-signed device certificates are pinned and checked before any password is sent.
- Strict CSP, CSRF tokens, same-origin checks, lockouts.
- Runs as its own user: a sandboxed systemd unit, or a container with a read-only image and no capabilities but ping's.
- It never changes a device, never installs updates, and the agent never runs commands.

→ [The full security model](docs/configuration/security.md)

## Project layout

```
server.js            the whole server: collectors, alerts, history, API, pages
public/              pages, styles and scripts (no build step), the agent's scripts
deploy/              installer, deploy command, systemd unit, package helper
deploy/docker/       the container's start script and health check
Dockerfile           the image (built by .github/workflows/docker.yml)
docker-compose.yml   the compose file, also for a Portainer stack
docs/                this documentation and the PDF guide's source
test/                end-to-end suites with mock devices and services
```

## License

[MIT](LICENSE). Third-party licences for the bundled font and icons are in [`public/licenses/`](public/licenses).

Found a security problem? Please report it privately, as described in [SECURITY.md](SECURITY.md).
