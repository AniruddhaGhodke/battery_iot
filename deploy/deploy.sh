#!/usr/bin/env bash
# Release to the droplet: copy the compose files, pull the images for this
# commit, restart.
#
#   ./deploy/deploy.sh                 deploy the commit you are standing on
#   TAG=sha-abc1234 ./deploy/deploy.sh   a specific build (rollback)
#   TAG=latest ./deploy/deploy.sh        whatever built most recently
#
# Why not "latest": web and ingest are two independent jobs in the build
# matrix and publish at different times. Pulling "latest" a minute after a
# push can take a new web image against a month-old ingest, or the reverse,
# and the two halves disagree in ways that look like application bugs. This
# has caused four bad deploys.
#
# Pinning to this commit's sha tag removes the race by construction: either
# both images for that commit exist, or the deploy waits.

set -euo pipefail

cd "$(dirname "$0")"

HOST="${DEPLOY_HOST:-deploy@159.89.160.225}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/battery_iot_droplet}"
DIR=/opt/battery-iot
# docker/metadata-action tags every build sha-<7 chars>.
TAG="${TAG:-sha-$(git rev-parse --short=7 HEAD)}"
WAIT_MIN="${WAIT_MIN:-15}"

if [ -n "$(git status --porcelain)" ]; then
  echo "warning: working tree is dirty — deploying $TAG, which is the last commit, not what is on disk" >&2
fi

if [ "$TAG" != "latest" ] && ! git merge-base --is-ancestor HEAD "@{upstream}" 2>/dev/null; then
  echo "error: HEAD is not pushed, so no images will ever be built for $TAG. Push first." >&2
  exit 1
fi

# mosquitto/auth (the broker logins) lives only on the droplet and is not copied.
ssh -i "$KEY" "$HOST" "mkdir -p $DIR/mosquitto"
scp -i "$KEY" docker-compose.yml Caddyfile "$HOST:$DIR/"
scp -i "$KEY" mosquitto/mosquitto.conf mosquitto/acl "$HOST:$DIR/mosquitto/"
# Wait for BOTH images of this commit to exist before touching anything.
# A pull that half-succeeds is exactly the failure this is here to prevent,
# so the images are checked before compose is allowed near them.
echo "waiting for both images at $TAG (up to ${WAIT_MIN}m)..."
ssh -i "$KEY" "$HOST" "
  set -eu
  deadline=\$(( \$(date +%s) + $WAIT_MIN * 60 ))
  for img in ingest web; do
    ref=ghcr.io/aniruddhaghodke/battery-iot-\$img:$TAG
    until docker manifest inspect \$ref >/dev/null 2>&1; do
      if [ \$(date +%s) -ge \$deadline ]; then
        echo \"timed out waiting for \$ref — is the build still running?\" >&2
        exit 1
      fi
      sleep 15
    done
    echo \"  \$img ready\"
  done"

# Re-read the broker's ACL. The file is bind-mounted, so copying it over
# changes nothing by itself and compose has no reason to recreate the
# container: mosquitto goes on using the rules it read at startup. A topic
# added to the ACL but never reloaded is denied in silence at both ends,
# which is how the gateway status topic came to be published by nobody and
# subscribed by nobody for its first half hour.
ssh -i "$KEY" "$HOST" "cd $DIR && docker compose kill -s HUP mosquitto" >/dev/null 2>&1 \
  || echo "note: could not signal mosquitto (not running?); ACL changes may not be live" >&2

# The Caddyfile imports the customer logins, and Caddy refuses to start
# when a file it imports does not exist. Creating it empty here means a
# droplet that has never had a customer login still comes up, and a
# bind-mount of a missing path does not quietly become a directory.
ssh -i "$KEY" "$HOST" "cd $DIR && touch customers.caddy"

# Check the proxy config before anything is recreated. Caddy terminates
# TLS and carries basic auth for the whole dashboard, so a Caddyfile it
# refuses does not degrade the site, it removes it — and the failure would
# land halfway through a deploy, with the old container already gone.
# Validating first turns that into a message and an unchanged system.
ssh -i "$KEY" "$HOST" "cd $DIR && docker compose run --rm --no-deps --entrypoint caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile" \
  || { echo "Caddy rejected the config; nothing was changed." >&2; exit 1; }

ssh -i "$KEY" "$HOST" "cd $DIR && export TAG=$TAG && docker compose pull && docker compose up -d --remove-orphans"

# Make Caddy read the Caddyfile we just copied.
#
# The Caddyfile is bind-mounted, so changing it changes nothing about the
# service definition and `up -d` leaves the container running with the
# config it loaded at start. Earlier Caddyfile changes only took effect
# because something else — a new volume, a new environment variable —
# happened to force a recreate. One that changed only the file silently
# did not land, and the symptom was a page that had been added but
# answered as though it did not exist.
#
# Recreate rather than `caddy reload`. Reload was tried and locked
# everyone out of the dashboard: the Caddyfile's {$BASIC_AUTH_HASH} and
# friends are substituted when the config is adapted, by whichever
# process adapts it, and the reload resolved them to empty. basic_auth
# with an empty hash rejects every password, correct ones included, so
# the site asked for credentials and refused them in a loop.
#
# Recreating starts the container from the compose definition, which is
# the one place those variables are known to be right — it is how the
# container came up in the first place. It costs a second or two of
# downtime in a deploy that already recreates web and ingest.
ssh -i "$KEY" "$HOST" "cd $DIR && export TAG=$TAG && docker compose up -d --force-recreate caddy" \
  || { echo "Caddy did not come back up; the dashboard is down." >&2; exit 1; }

# Check that Caddy can actually admit somebody, by reading the config it
# is running rather than the file we hope it read. See the script for
# what this catches and why a request to the site cannot catch it.
# Bare filename: this script cd's into its own directory at the top, as
# the Caddyfile and compose copies above do.
scp -i "$KEY" check-caddy-auth.py check-caddy-auth.sh "$HOST:$DIR/"

# The wrapper waits for Caddy's admin API before reading anything, and
# separates "auth is broken" (1) from "could not check" (2). Those two
# used to share an exit code and a message, so a deploy that simply asked
# too early announced that every login would be refused.
auth_status=0
ssh -i "$KEY" "$HOST" "cd $DIR && sh check-caddy-auth.sh" || auth_status=$?

if [ "$auth_status" -eq 1 ]; then
  echo "Deployed, but Caddy is running an authenticator that can admit nobody:" >&2
  echo "the dashboard will refuse every login, correct passwords included." >&2
  echo "Check BASIC_AUTH_HASH and COMMISSION_AUTH_HASH in .env on the droplet," >&2
  echo "then: docker compose up -d --force-recreate caddy" >&2
  exit 1
elif [ "$auth_status" -ne 0 ]; then
  echo "Deployed. Could not verify Caddy's auth: its admin API did not answer." >&2
  echo "This is not evidence that anything is wrong -- the deploy itself" >&2
  echo "succeeded. To check by hand:" >&2
  echo "  ssh -i $KEY $HOST 'cd $DIR && sh check-caddy-auth.sh'" >&2
fi

ssh -i "$KEY" "$HOST" "cd $DIR && docker image prune -f && docker compose ps"
