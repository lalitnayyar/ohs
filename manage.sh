#!/usr/bin/env bash
# Admin tool for the Occupational Health Screening site (Docker).
# Run ./manage.sh help to see every command.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"
CONTAINER=ohs
BRANCH="${BRANCH:-main}"

c_ok=$'\033[32m'; c_warn=$'\033[33m'; c_err=$'\033[31m'; c_dim=$'\033[2m'; c_off=$'\033[0m'
say()  { printf '%s\n' "$*"; }
ok()   { printf '%s✔ %s%s\n' "$c_ok" "$*" "$c_off"; }
warn() { printf '%s! %s%s\n' "$c_warn" "$*" "$c_off"; }
die()  { printf '%s✘ %s%s\n' "$c_err" "$*" "$c_off" >&2; exit 1; }

# ---------- helpers ----------
compose_cmd() {
  if docker compose version >/dev/null 2>&1; then echo "docker compose"
  elif command -v docker-compose >/dev/null 2>&1; then echo "docker-compose"
  else die "Docker Compose not found. Install it: https://docs.docker.com/compose/install/"; fi
}
need_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is not installed. On Ubuntu: curl -fsSL https://get.docker.com | sh"
  docker info >/dev/null 2>&1 || die "Docker is installed but not running, or you need sudo. Try: sudo systemctl start docker"
}
need_env() { [[ -f .env ]] || die "No .env yet. Run: ./manage.sh setup"; }
env_get() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- || true; }
env_set() {
  local k="$1" v="$2"
  if grep -qE "^$k=" .env; then
    local tmp; tmp="$(mktemp)"; awk -v k="$k" -v v="$v" -F= 'BEGIN{OFS="="} $1==k{$0=k"="v} {print}' .env > "$tmp" && cat "$tmp" > .env && rm -f "$tmp"
  else echo "$k=$v" >> .env; fi
}
dc() {
  local mode bind profile=()
  mode="$(env_get MODE)"; mode="${mode:-caddy}"
  case "$mode" in direct) bind=0.0.0.0 ;; *) bind=127.0.0.1 ;; esac
  [[ "$mode" == caddy ]] && profile=(--profile caddy)
  BIND_ADDR="$bind" DOMAIN="$(env_get DOMAIN)" APP_PORT="$(local_port)" $(compose_cmd) "${profile[@]}" "$@"
}
site_url() {
  local mode; mode="$(env_get MODE)"
  case "$mode" in
    caddy) echo "https://$(env_get DOMAIN)" ;;
    direct) echo "http://$(curl -s --max-time 3 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}'):$(env_get APP_PORT)" ;;
    *) echo "http://127.0.0.1:$(env_get APP_PORT) (behind your own proxy)" ;;
  esac
}
wait_healthy() {
  say "Waiting for the site to start…"
  for _ in $(seq 1 40); do
    local s; s="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$CONTAINER" 2>/dev/null || echo missing)"
    [[ "$s" == healthy ]] && { ok "Site is healthy."; return 0; }
    [[ "$s" == exited || "$s" == dead ]] && break
    sleep 2
  done
  warn "The site did not report healthy. Last log lines:"; docker logs --tail 30 "$CONTAINER" 2>&1 || true
  return 1
}
fix_perms() { mkdir -p data seed backups exports; chown -R 1000:1000 data 2>/dev/null || sudo chown -R 1000:1000 data 2>/dev/null || true; }
admin_pw() { env_get ADMIN_PASSWORD; }
local_port() { local p; p="$(env_get APP_PORT)"; [[ "$p" =~ ^[0-9]+$ ]] && echo "$p" || echo 3000; }

# ---------- ports ----------
PORT_RANGE_START="${PORT_RANGE_START:-8100}"
PORT_RANGE_END="${PORT_RANGE_END:-8999}"
port_in_use() {
  local p="$1"
  if command -v ss >/dev/null 2>&1; then ss -ltnH 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$p\$"
  elif command -v netstat >/dev/null 2>&1; then netstat -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$p\$"
  else (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; fi
}
port_ours() {  # the port is held by this site's own container
  docker port "$CONTAINER" 3000 2>/dev/null | grep -qE ":$1\$"
}
find_free_port() {
  local p
  for p in $(seq "$PORT_RANGE_START" "$PORT_RANGE_END" | shuf 2>/dev/null || seq "$PORT_RANGE_START" "$PORT_RANGE_END"); do
    port_in_use "$p" || { echo "$p"; return 0; }
  done
  die "No free port between $PORT_RANGE_START and $PORT_RANGE_END."
}
valid_port() { [[ "$1" =~ ^[0-9]+$ ]] && (( $1 >= 1024 && $1 <= 65535 )); }
# Make sure APP_PORT is a free port (or already ours). Picks a new one when needed.
ensure_port() {
  local mode p; mode="$(env_get MODE)"
  [[ "$mode" == caddy ]] && return 0
  p="$(env_get APP_PORT)"
  if [[ -z "$p" || "$p" == auto ]]; then
    p="$(find_free_port)"; env_set APP_PORT "$p"; ok "Picked free port $p"
  elif ! valid_port "$p"; then
    die "APP_PORT=$p is not a valid port (use 1024-65535 or 'auto'). Fix with ./manage.sh port auto"
  elif port_in_use "$p" && ! port_ours "$p"; then
    local old="$p"; p="$(find_free_port)"; env_set APP_PORT "$p"
    warn "Port $old is used by another program; switched to free port $p"
  fi
  [[ "$mode" == direct ]] && open_firewall "$p"
  return 0
}
open_firewall() {
  local p="$1"
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw status 2>/dev/null | grep -qE "^$p/tcp +ALLOW" || { ufw allow "$p/tcp" >/dev/null && ok "Opened port $p in the ufw firewall"; }
  fi
}

# ---------- commands ----------
has_example_values() {
  [[ "$(env_get ADMIN_PASSWORD)" == "change-me-please" || -z "$(env_get ADMIN_PASSWORD)" ]] && return 0
  [[ "$(env_get MODE)" == caddy && ( "$(env_get DOMAIN)" == *example.com || -z "$(env_get DOMAIN)" ) ]] && return 0
  return 1
}

cmd_configure() {
  [[ -f .env ]] || cp .env.example .env
  local pw mode domain port
  read -rsp "Organiser password (min 8 characters): " pw; echo
  [[ ${#pw} -ge 8 ]] || die "Password too short."
  [[ "$pw" =~ ^[A-Za-z0-9._@#%+!-]+$ ]] || die "Use only letters, digits and . _ @ # % + ! - in the password."
  env_set ADMIN_PASSWORD "$pw"
  say "How should people reach the site?"
  say "  1) port   - http://VPS-IP:PORT on a free port picked for you (no 80/443, no domain needed)"
  say "  2) caddy  - HTTPS with your own domain (needs ports 80 and 443)"
  say "  3) proxy  - you already run nginx/Traefik in front"
  read -rp "Choose 1, 2 or 3 [1]: " mode
  case "${mode:-1}" in
    1) env_set MODE direct
       read -rp "Port [auto = pick a free one between $PORT_RANGE_START and $PORT_RANGE_END]: " port
       port="${port:-auto}"
       [[ "$port" == auto ]] || valid_port "$port" || die "Use a number from 1024 to 65535, or auto."
       [[ "$port" == 80 || "$port" == 443 ]] && die "Ports 80 and 443 are not used in this mode."
       env_set APP_PORT "$port" ;;
    2) env_set MODE caddy; read -rp "Domain name pointing to this VPS (e.g. ohs.example.com): " domain; [[ -n "$domain" ]] || die "A domain is needed for HTTPS."; env_set DOMAIN "$domain" ;;
    3) env_set MODE proxy; read -rp "Local port for your proxy to forward to [auto]: " port; port="${port:-auto}"
       [[ "$port" == auto ]] || valid_port "$port" || die "Use a number from 1024 to 65535, or auto."
       env_set APP_PORT "$port" ;;
    *) die "Unknown choice." ;;
  esac
  [[ "$(env_get MODE)" == caddy ]] || ensure_port
  chmod 600 .env
  ok "Saved settings to .env"
}

cmd_setup() {
  need_docker; compose_cmd >/dev/null
  if [[ ! -f .env ]]; then cmd_configure
  elif has_example_values; then warn ".env still has the example password or domain. Let's set them now."; cmd_configure
  else ok ".env is already configured (change it any time with ./manage.sh configure)."; fi
  fix_perms
  if [[ ! -f seed/roster.json && ! -f data/db.json ]]; then
    warn "No participant list yet. Copy it to seed/roster.json (see README), or the site starts empty."
  fi
  say "Next: ./manage.sh deploy"
}

cmd_deploy() {
  need_docker; need_env
  has_example_values && die ".env still has the example password or domain. Run: ./manage.sh configure"
  [[ -f seed/roster.json || -f data/db.json ]] || warn "No participant list (seed/roster.json): the site will start EMPTY. Stop and run ./manage.sh seed FILE first if that's not what you want."
  fix_perms
  ensure_port
  [[ -f data/db.json ]] && cmd_backup quiet || true
  say "Building and starting containers…"
  dc up -d --build --remove-orphans
  wait_healthy || die "Deploy finished but the site is not healthy. See: ./manage.sh logs"
  ok "Live at $(site_url)"
}

cmd_update() {
  need_env
  command -v git >/dev/null || die "git is not installed."
  [[ -d .git ]] || die "This folder is not a git clone. Clone it with: git clone https://github.com/lalitnayyar/ohs.git"
  cmd_backup quiet || true
  local before after; before="$(git rev-parse --short HEAD)"
  say "Pulling latest code from origin/$BRANCH…"
  git fetch --quiet origin "$BRANCH"
  if ! git diff --quiet || ! git diff --cached --quiet; then
    warn "You have local code changes; stashing them first (see: git stash list)."; git stash push -m "manage.sh update $(date +%F_%T)" >/dev/null
  fi
  git merge --ff-only "origin/$BRANCH" || die "Could not fast-forward. Resolve with git, then run ./manage.sh deploy."
  after="$(git rev-parse --short HEAD)"
  [[ "$before" == "$after" ]] && ok "Already up to date ($after)." || { ok "Updated $before → $after"; git --no-pager log --oneline "$before..$after" | sed 's/^/   /'; }
  cmd_deploy
}

cmd_start()   { need_env; ensure_port; dc up -d; wait_healthy || true; ok "Live at $(site_url)"; }
cmd_stop()    { need_env; dc stop; ok "Stopped."; }
cmd_restart() { need_env; dc restart; wait_healthy || true; }
cmd_down()    { need_env; dc down; ok "Containers removed. Data in ./data is kept."; }

cmd_status() {
  need_env
  say "Code:      $(git rev-parse --short HEAD 2>/dev/null || echo 'not a git clone') $(git log -1 --format='(%cr) %s' 2>/dev/null || true)"
  say "Mode:      $(env_get MODE)   URL: $(site_url)"
  dc ps
  local s; s="$(curl -s --max-time 5 "http://127.0.0.1:$(local_port)/api/stats" || true)"
  if [[ -n "$s" ]]; then
    echo "$s" | sed -E 's/.*"total":([0-9]+),"done":([0-9]+),"need":([0-9]+),"check":([0-9]+),"email":([0-9]+).*"registered":([0-9]+).*/Counts:    \1 participants · \2 mobile on file · \3 missing · \4 to check · \5 emails · \6 new registrations/'
  else
    warn "The site did not answer on port $(local_port)."
  fi
  say "Data:      $(du -sh data 2>/dev/null | cut -f1) in ./data   Backups: $(ls backups/*.json 2>/dev/null | wc -l) in ./backups"
  say "Disk free: $(df -h . | awk 'NR==2{print $4}')"
}

cmd_logs() { need_env; if [[ "${1:-}" == "-f" ]]; then dc logs -f --tail 100; else dc logs --tail "${1:-100}"; fi; }
cmd_shell() { docker exec -it "$CONTAINER" sh; }

cmd_backup() {
  mkdir -p backups
  [[ -f data/db.json ]] || { [[ "${1:-}" == quiet ]] || warn "No data/db.json yet, nothing to back up."; return 0; }
  local f="backups/db-$(date +%Y%m%d-%H%M%S).json"
  cp data/db.json "$f"
  local keep; keep="$(env_get KEEP_BACKUPS)"; keep="${keep:-30}"
  ls -1t backups/db-*.json 2>/dev/null | tail -n +"$((keep + 1))" | xargs -r rm -f
  [[ "${1:-}" == quiet ]] && say "${c_dim}Backup saved: $f${c_off}" || ok "Backup saved: $f"
}

cmd_backups() { ls -1t backups/*.json 2>/dev/null | head -n 50 || say "No backups yet."; }

cmd_restore() {
  local f="${1:-}"; [[ -n "$f" && -f "$f" ]] || die "Usage: ./manage.sh restore backups/db-YYYYmmdd-HHMMSS.json  (list with ./manage.sh backups)"
  grep -q '"people"' "$f" || die "$f does not look like a backup file."
  local n; n="$(grep -o '"name"' "$f" | wc -l)"
  read -rp "Replace current data with $f ($n participants)? A backup of the current data is made first. Type yes: " a
  [[ "$a" == yes ]] || die "Cancelled."
  cmd_backup quiet; need_env; dc stop ohs
  cp "$f" data/db.json; fix_perms
  dc up -d; wait_healthy || true; ok "Restored from $f"
}

cmd_export() {
  need_env; mkdir -p exports
  local f="exports/participants-$(date +%Y%m%d-%H%M%S).csv"
  curl -sf -H "Authorization: Bearer $(admin_pw)" "http://127.0.0.1:$(local_port)/api/export.csv" -o "$f" || die "Export failed. Is the site running? (./manage.sh status)"
  ok "Saved $f ($(($(wc -l < "$f") - 1)) participants)"
}

cmd_seed() {
  local f="${1:-}"; [[ -n "$f" && -f "$f" ]] || die "Usage: ./manage.sh seed /path/to/roster.json"
  grep -q '"people"' "$f" || die "$f is not a valid roster file (needs {\"people\": [...]})."
  say "$(grep -o '"name"' "$f" | wc -l) names in $f"
  mkdir -p seed; cp "$f" seed/roster.json; chmod 644 seed/roster.json
  if [[ -f data/db.json ]]; then
    warn "The site already has data, so the list is NOT loaded automatically."
    say  "To start over from this list (erases all changes people made): ./manage.sh reset-data"
  else ok "Saved. It loads on the next start: ./manage.sh deploy"; fi
}

cmd_reset_data() {
  need_env
  [[ -f seed/roster.json ]] || warn "No seed/roster.json: the site will start EMPTY."
  read -rp "This erases every number, email and registration people added. A backup is made first. Type ERASE to continue: " a
  [[ "$a" == ERASE ]] || die "Cancelled."
  cmd_backup; dc stop ohs; rm -f data/db.json; dc up -d; wait_healthy || true; ok "Data reset from the participant list."
}

cmd_password() {
  need_env; local pw
  read -rsp "New organiser password (min 8 characters): " pw; echo
  [[ ${#pw} -ge 8 ]] || die "Password too short."
  [[ "$pw" =~ ^[A-Za-z0-9._@#%+!-]+$ ]] || die "Use only letters, digits and . _ @ # % + ! - in the password."
  env_set ADMIN_PASSWORD "$pw"; chmod 600 .env
  dc up -d --force-recreate ohs >/dev/null; wait_healthy || true; ok "Password changed. Organisers must sign in again."
}

cmd_config() { need_env; sed -E 's/^(ADMIN_PASSWORD=).*/\1********/' .env; }

cmd_port() {
  need_env; local p="${1:-auto}"
  [[ "$p" == auto ]] || valid_port "$p" || die "Usage: ./manage.sh port [auto|1024-65535]"
  [[ "$(env_get MODE)" == proxy ]] || env_set MODE direct
  if [[ "$p" != auto ]] && port_in_use "$p" && ! port_ours "$p"; then die "Port $p is already used by another program. Try: ./manage.sh port auto"; fi
  env_set APP_PORT "$p"
  cmd_deploy
}

cmd_domain() {
  need_env; local d="${1:-}"; [[ -n "$d" ]] || die "Usage: ./manage.sh domain ohs.example.com"
  env_set MODE caddy; env_set DOMAIN "$d"; cmd_deploy
}

cmd_cron() {
  local line="15 2 * * * cd $APP_DIR && ./manage.sh backup >> $APP_DIR/backups/cron.log 2>&1"
  if crontab -l 2>/dev/null | grep -qF "$APP_DIR && ./manage.sh backup"; then ok "Daily backup is already scheduled."
  else (crontab -l 2>/dev/null; echo "$line") | crontab -; ok "Daily backup scheduled at 02:15."; fi
}

cmd_clean() { docker image prune -f >/dev/null; docker builder prune -f >/dev/null 2>&1 || true; ok "Removed unused Docker images and build cache."; }

cmd_version() { git --no-pager log -5 --format='%h  %cd  %s' --date=short 2>/dev/null || say "Not a git clone."; }

cmd_help() {
  cat <<EOF
Occupational Health Screening site, admin commands

First time
  setup               Check Docker and create .env (asks password, domain or port)
  configure           Change password, HTTPS domain or port in .env
  seed FILE           Copy the participant list (roster.json) into place
  deploy              Build and start the site (also rebuilds after changes)

Everyday
  status              Containers, URL, participant counts, disk and backups
  logs [N|-f]         Show the last N log lines, or follow with -f
  update              Back up, pull latest code from git ($BRANCH), redeploy
  export              Save all participants to exports/*.csv (full details)

Service
  start | stop | restart
  down                Remove containers (keeps data)
  shell               Open a shell inside the app container

Data
  backup              Copy data to backups/ (keeps KEEP_BACKUPS files)
  backups             List backups
  restore FILE        Put a backup back (backs up current data first)
  reset-data          Erase all changes and reload the participant list
  cron                Schedule a daily backup at 02:15

Settings
  password            Change the organiser password
  port [N|auto]       Serve on port N, or pick a free port ($PORT_RANGE_START-$PORT_RANGE_END)
  domain NAME         Switch to HTTPS with this domain (needs ports 80/443)
  config              Show settings (password hidden)
  clean               Remove unused Docker images
  version             Show recent code versions
EOF
}

case "${1:-help}" in
  setup) cmd_setup ;;            configure) cmd_configure ;;    deploy) cmd_deploy ;;          update|pull) cmd_update ;;
  start) cmd_start ;;            stop) cmd_stop ;;              restart) cmd_restart ;;
  down) cmd_down ;;              status) cmd_status ;;          logs) shift; cmd_logs "${1:-}" ;;
  shell) cmd_shell ;;            backup) cmd_backup ;;          backups) cmd_backups ;;
  restore) shift; cmd_restore "${1:-}" ;;                       export) cmd_export ;;
  seed) shift; cmd_seed "${1:-}" ;;                             reset-data) cmd_reset_data ;;
  password) cmd_password ;;      config) cmd_config ;;          domain) shift; cmd_domain "${1:-}" ;;
  cron) cmd_cron ;;              clean) cmd_clean ;;            version) cmd_version ;;
  port) shift; cmd_port "${1:-auto}" ;;
  help|-h|--help) cmd_help ;;
  *) cmd_help; die "Unknown command: $1" ;;
esac
