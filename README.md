# Occupational Health Screening registration site

A small website where participants find their name and add their mobile number (email optional), or register if they are not on the list. Names, mobile numbers and emails can each be used only once; the server checks this before saving. Organisers sign in with a password to see full details, edit or remove entries, and export a CSV.

- **Dashboard:** `/#dashboard`
- **Add my number:** `/#update` (send this link to participants)
- **New registration:** `/#register`
- **Participant list:** `/#list`

No sign-in is needed for participants. To change a mobile number that is already on file, they must type its last 4 digits, so other people can't overwrite it.

## What you need

- A VPS with Docker and Docker Compose (Hostinger's Docker template has both).
- By default the site runs on a **free port picked automatically** (8100 to 8999), at `http://VPS-IP:PORT`. Ports 80 and 443 are not used. `./manage.sh status` shows the address.
- If the VPS has a firewall in Hostinger's panel, allow that port there too (`ufw` is opened automatically).
- Optional HTTPS: a domain with an **A record pointing to the VPS IP**, and ports 80 and 443 free (`./manage.sh domain NAME`).

## First install

Install into `/docker/ohs`, where Hostinger's Docker Manager looks for projects:

```bash
git clone https://github.com/lalitnayyar/ohs.git /docker/ohs
cd /docker/ohs
chmod +x manage.sh
./manage.sh                # opens the menu: choose 1 (setup), then 2 (deploy)
```

Copy the participant list to the VPS. It is **not** in git because it contains phone numbers. From your PC:

```bash
scp roster.json root@YOUR_VPS_IP:/docker/ohs/seed/roster.json
```

or use menu option 12 (`./manage.sh seed /path/to/roster.json`). The format is in `seed/roster.example.json`.

Already installed somewhere else, such as `~/ohs`? Menu option 24 (`./manage.sh move-to-docker`) moves it to `/docker/ohs` with its data and redeploys.

## The menu

Run `./manage.sh` with no command for a numbered menu covering setup, deploy, update from GitHub, status, logs, backups and restore, CSV export, password, port and domain changes. Every option is also a direct command (`./manage.sh help`).

## Everyday admin

| Command | What it does |
|---|---|
| `./manage.sh status` | Containers, URL, participant counts, disk and backups |
| `./manage.sh logs -f` | Follow the live log |
| `./manage.sh update` | Back up, pull the latest code from GitHub, rebuild and restart |
| `./manage.sh export` | Save all participants with full details to `exports/*.csv` |
| `./manage.sh backup` / `backups` / `restore FILE` | Manage backups in `backups/` |
| `./manage.sh restart` / `stop` / `start` / `down` | Control the service |
| `./manage.sh password` | Change the organiser password |
| `./manage.sh port auto` / `port 8150` | Move the site to a free port, or a port you choose |
| `./manage.sh configure` | Change password, port or domain |
| `./manage.sh domain ohs.example.com` | Switch to HTTPS on a domain (needs 80/443) |
| `./manage.sh reset-data` | Erase all changes and reload the participant list |
| `./manage.sh help` | Every command |

## Where things live

- `data/db.json`: the live data. The app also writes a daily copy to `data/backups/`.
- `backups/`: copies made by `manage.sh` before every deploy/update and by the daily cron.
- `.env`: settings and the organiser password (never committed).

## Run without Docker (for testing)

```bash
ADMIN_PASSWORD=choose-a-password PORT=3000 node server.js
```

Needs Node.js 18 or newer. There are no npm dependencies.
