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
  # 127.0.0.1, not localhost. Caddy's admin API binds IPv4 only --
  # `netstat -ltn` in the container shows 127.0.0.1:2019 while 80 and 443
  # are on :::. Busybox wget resolves localhost to ::1 first and gets
  # "Connection refused", so with the hostname this check never once read a
  # config: it failed on 13 December, and again on 17 December after the
  # retry was added, which is how it was finally noticed.
  config=$(docker compose exec -T caddy wget -qO- http://127.0.0.1:2019/config/ 2>/dev/null) || config=""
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
