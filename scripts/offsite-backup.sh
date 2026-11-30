#!/usr/bin/env bash
# Copies the daily backups and every uploaded file off this server, so losing the disk does not lose them (the
# server's own backups sit on the same disk as the database). Run daily by cron (setup-vps.sh installs it when
# BACKUP_REMOTE is set), after the server's own backup, which runs just after 00:00 UTC.
#
#   BACKUP_REMOTE=b2:my-bucket/wuzie bash scripts/offsite-backup.sh
#
# BACKUP_REMOTE is an rclone remote and path (`rclone config` sets up S3, Backblaze B2, Google Drive, SFTP…).
# The backups are already encrypted with WHATSAPP_ENCRYPTION_KEY; uploads are customer files, so use a private bucket.
# Keep the key itself somewhere else again: without it no backup can be read.
set -euo pipefail

APP_DIR="${APP_DIR:-/var/www/whatsapp-bot}"
[ -f "$APP_DIR/.env" ] && set -a && . "$APP_DIR/.env" && set +a
DATA_DIR="${WHATSAPP_SENDER_HOME:-$HOME/.whatsapp_sender_web}"
: "${BACKUP_REMOTE:?Set BACKUP_REMOTE to an rclone remote, e.g. b2:my-bucket/wuzie}"
command -v rclone >/dev/null || { echo "rclone is not installed (apt-get install rclone)." >&2; exit 1; }

# Each day's folder once (the server keeps 7; the remote keeps every day until you prune it there).
rclone copy "$DATA_DIR/backups" "$BACKUP_REMOTE/backups" --exclude ".work-*/**" --exclude "restore-tests.log"
# Uploads (media library, campaign sheets, payment QRs) are the same files from day to day: mirrored, not copied daily.
rclone sync "$APP_DIR/server/uploads" "$BACKUP_REMOTE/uploads"
echo "Off-site copy done: $(date -u +%FT%TZ) -> $BACKUP_REMOTE"
