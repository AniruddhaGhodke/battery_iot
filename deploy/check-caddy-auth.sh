#!/bin/sh
# Runs on the droplet, from the compose project directory.
#
# Waits for Caddy's admin API to answer, then hands the live config to
# check-caddy-auth.py.
#
#   exit 0  auth verified: every basic_auth has usable accounts
#   exit 1  auth is broken: the dashboard would refuse every login
#   exit 2  could not check: the admin API never answered
#
# The wait is the point. deploy.sh force-recreates Caddy immediately
# before this runs, and the admin API is not listening for the first
# moment or two after that. Without a retry the fetch returns empty, and
# on 17 December that was reported to the operator as "the dashboard will
# refuse every login. Fix this now." while the site was serving normally.
#
# Keep exit 2 distinct from exit 1 for the same reason: "I could not
# check" and "it is broken" must never print the same message.

set -u

tries=${CADDY_CHECK_TRIES:-15}
delay=${CADDY_CHECK_DELAY:-2}

i=1
while [ "$i" -le "$tries" ]; do
  config=$(docker compose exec -T caddy wget -qO- http://localhost:2019/config/ 2>/dev/null) || config=""
  case "$config" in
    ?*)
      printf '%s' "$config" | python3 check-caddy-auth.py
      exit $?
      ;;
  esac
  sleep "$delay"
  i=$((i + 1))
done

echo "Caddy's admin API did not answer after $((tries * delay))s." >&2
exit 2
