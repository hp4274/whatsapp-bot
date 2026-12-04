#!/bin/bash
# Production update. Run on the server as the app's user: sudo -u whatsapp bash /var/www/whatsapp-bot/scripts/deploy.sh
#   ... deploy.sh --rollback   back to the commit before the last deploy (code only; the database snapshot taken
#                              before it is named at the end, to put back by hand if a migration went wrong).
set -e

APP_DIR=/var/www/whatsapp-bot
APP_NAME=whatsapp-bot

main() {
  echo "Updating WhatsApp Bot..."
  cd "$APP_DIR"

  # Run as anyone else (root, say) and pm2 starts a second copy with its own data folder: two processes then fight
  # over the same WhatsApp logins (docs/OPS.md "Server setup").
  local owner
  owner=$(stat -c %U "$APP_DIR")
  if [ "$(id -un)" != "$owner" ]; then
    echo "ERROR: run this as $owner, not $(id -un): sudo -u $owner bash $APP_DIR/scripts/deploy.sh" >&2
    exit 1
  fi

  # Where the data lives (.env may move it), for the snapshot below.
  local data_dir
  data_dir=$(grep -E '^WHATSAPP_SENDER_HOME=' .env 2>/dev/null | cut -d= -f2-)
  data_dir=${data_dir:-$HOME/.whatsapp_sender_web}

  local before
  before=$(git rev-parse HEAD)
  if [ "${1:-}" = "--rollback" ]; then
    local previous
    previous=$(cat .deploy-previous 2>/dev/null || true)
    [ -n "$previous" ] || { echo "ERROR: no earlier deploy recorded (.deploy-previous)." >&2; exit 1; }
    echo "Rolling back $(git rev-parse --short HEAD) -> $(git rev-parse --short "$previous")..."
    git reset --hard "$previous"
  else
    # Before anything changes (OPS7): the commit to roll back to, and the database as it is, consistent while the
    # server runs (SQLite's online backup). A release whose migration goes wrong can then be undone.
    echo "$before" > .deploy-previous
    if [ -f "$data_dir/messages.db" ]; then
      echo "Snapshot of the database before this deploy..."
      node --input-type=module -e "import { DatabaseSync, backup } from 'node:sqlite';
        const db = new DatabaseSync(process.argv[1], { readOnly: true }); await backup(db, process.argv[2]); db.close();" \
        "$data_dir/messages.db" "$data_dir/messages.db.pre-deploy" \
        || echo "WARNING: the database snapshot failed; deploying without one."
    fi
    if [ -n "${DEPLOY_SHA:-}" ]; then
      # CI's run: the exact commit it tested and built the frontend from.
      echo "Fetching $DEPLOY_SHA..."
      git fetch origin master
      git checkout -B master "$DEPLOY_SHA"
    else
      echo "Pulling latest git changes..."
      git pull
    fi
  fi
  if [ "$before" = "$(git rev-parse HEAD)" ]; then
    echo "Already up to date at $(git rev-parse --short HEAD): restarting anyway."
  else
    echo "Deploying $(git rev-parse --short "$before") -> $(git rev-parse --short HEAD):"
    git log --oneline "$before"..HEAD | head -20
  fi

  # npm audit runs in CI (.github/workflows/ci.yml), where a high-severity advisory stops the deploy before it starts.
  server_deps

  # The frontend only needs a rebuild when web/ differs from what the current build was made from. Compared with a
  # stamp, not with this run's pull: a run that pulled but died before building must not leave an old build forever.
  local web_tree
  web_tree=$(git rev-parse HEAD:web)
  if [ "$(cat web/dist/.web-tree 2>/dev/null)" != "$web_tree" ]; then
    # The build deletes the old page files, and a tab opened before the deploy loads them on its next page: they
    # stay beside the new ones (names are content hashes, so they never collide) (OPS7).
    local kept
    kept=$(mktemp -d)
    cp web/dist/web/browser/*.js "$kept"/ 2>/dev/null || true
    # The build that works with the code before this deploy, put back if the new code fails to start.
    rm -rf web/dist.prev
    cp -a web/dist web/dist.prev 2>/dev/null || true
    if [ -n "${WEB_DIST:-}" ] && [ -d "$WEB_DIST/web/browser" ]; then
      # CI built this exact commit (.github/workflows/ci.yml): building again here took 8+ minutes.
      echo "Using the frontend CI built..."
      rm -rf web/dist
      cp -r "$WEB_DIST" web/dist
    else
      echo "Building frontend..."
      npm --prefix web ci
      # The type-check worker has its own small heap and died on the VPS (ERR_WORKER_OUT_OF_MEMORY): run it in the
      # main process, whose heap NODE_OPTIONS can raise.
      NG_BUILD_PARALLEL_TS=0 NODE_OPTIONS=--max-old-space-size=3072 npm run build
    fi
    cp -n "$kept"/*.js web/dist/web/browser/ 2>/dev/null || true
    rm -rf "$kept"
    echo "$web_tree" > web/dist/.web-tree
  else
    echo "web/ unchanged: keeping the current build."
  fi

  if restart_and_check; then
    echo "Production update complete."
    pm2 status
    return 0
  fi

  # The new code did not start: put the last working commit, its dependencies and its frontend back, so the site stays
  # up. The deploy still fails, so it is seen. A migration the new code ran stays: the snapshot is named below.
  if [ "${1:-}" != "--rollback" ] && [ "$before" != "$(git rev-parse HEAD)" ]; then
    echo "Rolling back to $(git rev-parse --short "$before")..." >&2
    git checkout -B master "$before"
    server_deps
    if [ -d web/dist.prev ] && [ "$(cat web/dist/.web-tree 2>/dev/null)" != "$(git rev-parse HEAD:web)" ]; then
      rm -rf web/dist
      mv web/dist.prev web/dist
    fi
    if restart_and_check; then
      echo "Rolled back: $(git rev-parse --short HEAD) is running again." >&2
    else
      echo "ERROR: the rollback did not start either." >&2
    fi
    [ -f "$data_dir/messages.db.pre-deploy" ] \
      && echo "Database before this deploy: $data_dir/messages.db.pre-deploy (put it back by hand if a migration broke it)." >&2
  fi
  pm2 status
  exit 1
}

# Dev dependencies are screenshot scripts only; production never loads them. Skipped while the lock file is unchanged.
server_deps() {
  local lock
  lock=$(git rev-parse HEAD:server/package-lock.json)
  if [ "$(cat server/node_modules/.lock-tree 2>/dev/null)" != "$lock" ]; then
    echo "Installing server dependencies from the lock file..."
    npm --prefix server ci --omit=dev
    echo "$lock" > server/node_modules/.lock-tree
  else
    echo "server/package-lock.json unchanged: keeping server/node_modules."
  fi
}

# A boot that fails (say, the encryption-key gate) must not read as a finished deploy. And /api/health answers from
# whatever holds the port: a process older than this restart (pm2 did not restart it, or a stray copy under another
# user) would pass while the new code never runs, so its start time must be newer than the restart.
restart_and_check() {
  echo "Restarting application..."
  local restarted_after port health started
  local startup_timeout=180
  restarted_after=$(($(date +%s) * 1000))
  # ecosystem.config.cjs holds the restart rules (memory cap, backoff, max restarts).
  pm2 startOrRestart ecosystem.config.cjs
  echo "Waiting for the new code to answer..."
  port=$(grep -E '^PORT=' .env 2>/dev/null | cut -d= -f2)
  local deadline=$((SECONDS + startup_timeout))
  while [ "$SECONDS" -lt "$deadline" ]; do
    health=$(curl -fsS --max-time 3 "http://127.0.0.1:${port:-3000}/api/health" 2>/dev/null || true)
    started=$(echo "$health" | grep -o '"startedAt":[0-9]*' | cut -d: -f2)
    if [ -n "$started" ] && [ "$started" -ge "$restarted_after" ]; then
      return 0
    fi
    sleep 2
  done
  if [ -n "$health" ]; then
    echo "ERROR: an older server process is still answering on port ${port:-3000}, so the new code is not running." >&2
    echo "       pm2 did not restart it, or a second copy holds the port (often a root-run pm2: sudo pm2 delete $APP_NAME)." >&2
  else
    echo "ERROR: the app did not answer /api/health within ${startup_timeout}s. Check: pm2 logs $APP_NAME" >&2
  fi
  return 1
}

# A function body is parsed whole, so `git pull` replacing this file mid-run is safe.
main "$@"
exit
