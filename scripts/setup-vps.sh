#!/bin/bash
# First-time setup on a fresh Ubuntu/Debian VPS, as root, in one command:
#   curl -fsSL https://raw.githubusercontent.com/hp4274/whatsapp-bot/main/scripts/setup-vps.sh | sudo bash -s -- bot.example.com admin@example.com
# Args: [domain] [admin email]. With a domain (its DNS A record pointing here) Caddy gets HTTPS on its own;
# without one the app is served over plain HTTP on port 80. A private repo: set REPO_URL with a token in it.
# Safe to run again: it pulls, rebuilds and restarts, and keeps an existing .env (run again with a domain, it
# only swaps a PUBLIC_BASE_URL that is still the server's IP for https://<domain>).
# Later updates: sudo -u whatsapp bash /var/www/whatsapp-bot/scripts/deploy.sh
set -euo pipefail

main() {
  DOMAIN="${1:-}"
  ADMIN_EMAIL="${2:-admin@whatsapp.local}"
  ADMIN_PASSWORD="${ADMIN_PASSWORD:-admin@2210}"
  REPO_URL="${REPO_URL:-https://github.com/hp4274/whatsapp-bot.git}"
  APP_USER=whatsapp
  APP_DIR=/var/www/whatsapp-bot
  PORT=3000

  [ "$(id -u)" = 0 ] || { echo "Run as root (sudo)." >&2; exit 1; }
  export DEBIAN_FRONTEND=noninteractive

  echo "==> System packages"
  apt-get update -q
  apt-get install -yq curl git ufw openssl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https

  echo "==> Node.js 24"
  if ! node -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)' 2>/dev/null; then
    curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
    apt-get install -yq nodejs
  fi
  command -v pm2 >/dev/null || npm install -g pm2

  echo "==> Caddy (reverse proxy, automatic HTTPS)"
  if ! command -v caddy >/dev/null; then
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -q
    apt-get install -yq caddy
  fi

  echo "==> App user and code"
  id "$APP_USER" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$APP_USER"
  mkdir -p "$(dirname "$APP_DIR")"
  if [ -d "$APP_DIR/.git" ]; then
    sudo -u "$APP_USER" git -C "$APP_DIR" pull --ff-only
  else
    install -d -o "$APP_USER" -g "$APP_USER" "$APP_DIR"
    sudo -u "$APP_USER" git clone "$REPO_URL" "$APP_DIR"
  fi

  if [ ! -f "$APP_DIR/.env" ]; then
    echo "==> Writing $APP_DIR/.env"
    cat > "$APP_DIR/.env" <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=$PORT
TRUST_PROXY=1
PUBLIC_BASE_URL=$([ -n "$DOMAIN" ] && echo "https://$DOMAIN" || echo "http://$(curl -fsS4 https://ifconfig.me || hostname -I | cut -d' ' -f1)")
SUPER_ADMIN_EMAIL=$ADMIN_EMAIL
SUPER_ADMIN_PASSWORD=$ADMIN_PASSWORD
WHATSAPP_ENCRYPTION_KEY=$(openssl rand -hex 32)
# Where problems (a number banned, a backup failed, a crash loop) are posted; without it they only reach the logs.
OPS_ALERT_WEBHOOK=${OPS_ALERT_WEBHOOK:-}
EOF
    chown "$APP_USER:$APP_USER" "$APP_DIR/.env"
    chmod 600 "$APP_DIR/.env"
  fi
  # A domain added after a first run without one: links must show the domain, not the IP that run wrote.
  if [ -n "$DOMAIN" ] && grep -Eq '^PUBLIC_BASE_URL=https?://[0-9.]+(:[0-9]+)?/?$' "$APP_DIR/.env"; then
    echo "==> PUBLIC_BASE_URL -> https://$DOMAIN"
    sed -i "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=https://$DOMAIN|" "$APP_DIR/.env"
  fi

  echo "==> Install, build, start"
  sudo -u "$APP_USER" -H bash -c "cd '$APP_DIR' && npm --prefix server ci --omit=dev && npm --prefix web ci && npm run build \
    && pm2 startOrRestart ecosystem.config.cjs && pm2 save"
  env PATH="$PATH" pm2 startup systemd -u "$APP_USER" --hp "/home/$APP_USER" >/dev/null
  # Logs never fill the disk: rotate at 20 MB, keep 10 files, compressed.
  sudo -u "$APP_USER" -H bash -c 'pm2 module:list | grep -q pm2-logrotate || pm2 install pm2-logrotate;
    pm2 set pm2-logrotate:max_size 20M && pm2 set pm2-logrotate:retain 10 && pm2 set pm2-logrotate:compress true'

  # Off-site copy of the backups and uploads (scripts/offsite-backup.sh), when a remote is given:
  #   BACKUP_REMOTE=b2:bucket/wuzie bash setup-vps.sh … (set the remote up first: sudo -u whatsapp rclone config)
  if [ -n "${BACKUP_REMOTE:-}" ]; then
    echo "==> Daily off-site copy to $BACKUP_REMOTE"
    apt-get install -y rclone >/dev/null
    grep -q '^BACKUP_REMOTE=' "$APP_DIR/.env" || echo "BACKUP_REMOTE=$BACKUP_REMOTE" >> "$APP_DIR/.env"
    echo "30 1 * * * APP_DIR=$APP_DIR bash $APP_DIR/scripts/offsite-backup.sh >> /home/$APP_USER/offsite-backup.log 2>&1"       | crontab -u "$APP_USER" -
  else
    echo "NOTE: no BACKUP_REMOTE: backups stay on this disk only. See docs/OPS.md, Backups."
  fi

  echo "==> Caddy site"
  cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN:-:80} {
	encode gzip
	reverse_proxy 127.0.0.1:$PORT
}
EOF
  systemctl enable --now caddy
  systemctl reload caddy

  echo "==> Firewall and clock"
  ufw allow OpenSSH
  ufw allow 80/tcp # HTTPS certificate challenge and the redirect to HTTPS
  ufw allow 443/tcp
  ufw --force enable
  timedatectl set-ntp true || true

  echo
  echo "Done. Open: $(grep '^PUBLIC_BASE_URL=' "$APP_DIR/.env" | cut -d= -f2-)"
  echo "Super admin: $(grep '^SUPER_ADMIN_EMAIL=' "$APP_DIR/.env" | cut -d= -f2-) / the SUPER_ADMIN_PASSWORD in $APP_DIR/.env"
  echo "(.env re-applies that password on every start: change it there, then: sudo -u $APP_USER pm2 restart whatsapp-bot)"
  echo "Save WHATSAPP_ENCRYPTION_KEY from $APP_DIR/.env somewhere off this server: without it no backup can be read."
}
# A function body is parsed whole, so `git pull` replacing this file mid-run is safe.
main "$@"
exit
