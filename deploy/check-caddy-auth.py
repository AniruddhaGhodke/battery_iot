#!/usr/bin/env python3
"""Fail if Caddy is running with an authenticator that can admit nobody.

Reads Caddy's live config from its admin API on stdin and checks every
http_basic provider for usable accounts.

Why this exists. The Caddyfile writes passwords as {$BASIC_AUTH_HASH}
and friends, which are substituted when the config is adapted, by
whichever process does the adapting. Adapt it somewhere those variables
are not set and they resolve to empty — and Caddy does not then write an
empty account, it drops the `accounts` key altogether. The result parses,
validates, starts, and serves. It just refuses every password, including
the right ones, so the site asks for credentials and rejects them in a
loop.

That happened on 13 December and locked everyone out of the dashboard
until the container was recreated. Nothing in the deploy noticed; a
person trying to log in did. An unauthenticated request cannot catch it
either, because 401 is the correct answer whether the hashes are there
or not. The only place the difference is visible is the running config.
"""

import json
import sys


def providers(node):
    """Every http_basic provider anywhere in the config tree."""
    if isinstance(node, dict):
        if "http_basic" in node and isinstance(node["http_basic"], dict):
            yield node["http_basic"]
        for value in node.values():
            yield from providers(value)
    elif isinstance(node, list):
        for value in node:
            yield from providers(value)


def main() -> int:
    try:
        config = json.load(sys.stdin)
    except json.JSONDecodeError as e:
        # Exit 2, not 1. Not being able to read the config is not evidence
        # that the config is bad, and the caller says something very
        # different for each. On 17 December this returned 1 on an empty
        # read -- Caddy had just been recreated and its admin API was not
        # listening yet -- and the deploy announced that the dashboard
        # would refuse every login. It was serving fine. A check that
        # cannot tell must say so rather than assume the worst.
        print(f"Could not read Caddy's running config: {e}", file=sys.stderr)
        return 2

    found = 0
    for provider in providers(config):
        found += 1
        accounts = provider.get("accounts") or []
        if not accounts:
            print(
                "Caddy has a basic_auth with no accounts at all: every login "
                "would be refused, correct passwords included. The password "
                "variables were almost certainly empty when this config was "
                "adapted. Check BASIC_AUTH_HASH and COMMISSION_AUTH_HASH in "
                ".env, and recreate the container rather than reloading it.",
                file=sys.stderr,
            )
            return 1
        for account in accounts:
            if not account.get("password"):
                user = account.get("username", "<unnamed>")
                print(f"Caddy account {user!r} has an empty password hash.", file=sys.stderr)
                return 1

    if found == 0:
        print(
            "Caddy's running config has no basic_auth at all. The dashboard "
            "would be open to anyone who finds the address.",
            file=sys.stderr,
        )
        return 1

    print(f"Caddy auth looks right: {found} basic_auth providers, all with accounts.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
