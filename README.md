# EM Battery Monitor

Live dashboard and history for Exergi Murphy battery packs. The ESP32 on each
pack publishes JSON over MQTT. An ingest worker stores every reading in
Postgres + TimescaleDB, and a Next.js app shows it.

```
ESP32 ──publish──► mosquitto on the droplet, 159-89-160-225.sslip.io:1883
                   (login required, topic emspl/a7f3c2/+/data)
                          │
                          ▼  QoS 1, persistent session
                 ingest (Node worker) ── validate, parse, batch once per second
                          │
                          ▼
                 Postgres + TimescaleDB
                   readings      every reading, compressed after 2 days, kept 90 days
                   readings_1h   hourly roll-up, kept forever
                   readings_1d   daily roll-up, kept forever
                   pack_latest   newest reading per pack
                          ▲
                          │  reads only
                 web (Next.js) ── /api/...  ──► Dashboard (/), polls every 3 s
```

Ingest is the only process that talks to the broker. The web app never
holds an MQTT connection, so it can be restarted or redeployed without
losing data. While ingest itself is down, the broker keeps its messages
(persistent session) and delivers them when it reconnects. While the
database is down, ingest buffers readings in memory.

Plan and reasoning: [PLAN.md](PLAN.md). What's left: [TODO.md](TODO.md).

## Run it

Needs Docker (with Compose) and, for development, Node 24 (`node -v`).

```bash
cp .env.example .env.local        # then edit: ALLOWED_DEVICES at least
```

**Everything in Docker:**

```bash
docker compose up -d --build      # db + web -> http://localhost:3100 (no ingest, see below)
docker compose down               # stop (data is kept in the dbdata volume)
```

**Development** (hot reload; only the database in Docker):

```bash
npm install
docker compose up -d db
npm run dev                       # dashboard on http://localhost:3100
```

**Ingest runs only on the server.** It shares `MQTT_CLIENT_ID` with any
local ingest, and two of them keep kicking each other off the broker (and
would store everything twice). Locally, ingest is behind a Compose profile,
so it only starts when asked. If you need one locally, stop the server's
first (`docker compose stop ingest` on the droplet), or give yours a
different `MQTT_CLIENT_ID` and accept a second copy of the data:

```bash
docker compose --profile ingest up -d --build   # or: npm run ingest:dev
docker compose logs -f ingest                   # see messages arriving
```

A local database without ingest gets no new readings. On a new one, run
`npm run migrate` once to create the tables.

Port 3100 because Grafana from the old Docker stack used 3000. The database
is on `localhost:5433` (user `bms`, password `bms_local`, database `bms`):

```bash
docker compose exec db psql -U bms -d bms
```

Other commands:

| Command | Does |
|---|---|
| `npm test` | Unit tests (payload parsing, time rules, row conversion) |
| `npm run lint` | Type check everything |
| `npm run alert:test` | Send one WhatsApp test message to `ALERT_RECIPIENTS` (needs the `WHATSAPP_*` settings in `.env.local`) |
| `npm run migrate` | Apply database migrations without starting ingest (ingest also does it at startup) |
| `npm run build:ingest` | Bundle ingest into `dist/ingest.mjs` (what the Docker image runs) |

## Deploy

Production runs on a DigitalOcean droplet (`159.89.160.225`, `/opt/battery-iot`)
from [`deploy/docker-compose.yml`](deploy/docker-compose.yml): db, the MQTT
broker (Mosquitto, port 1883), ingest, web, and Caddy for HTTPS on
https://159-89-160-225.sslip.io (basic auth).

1. Push to `main`. GitHub Actions ([`.github/workflows/docker.yml`](.github/workflows/docker.yml))
   builds both images and pushes them to GHCR, tagged `latest` and `sha-<commit>`.
   Images are never built on the droplet: `next build` needs more than its 1 GB.
2. When the workflow is green: `./deploy/deploy.sh` (needs `~/.ssh/battery_iot_droplet`).
   Rollback: `TAG=sha-abc1234 ./deploy/deploy.sh`.

Server settings and secrets live in `/opt/battery-iot/.env` on the droplet
only (template: [`deploy/.env.example`](deploy/.env.example)). After editing it,
run `docker compose up -d` there.

```bash
ssh -i ~/.ssh/battery_iot_droplet deploy@159.89.160.225
cd /opt/battery-iot
docker compose ps                    # health
docker compose logs -f ingest        # messages arriving
docker compose exec db psql -U bms -d bms
docker stats --no-stream             # memory against the mem_limits
```

### Broker accounts

The broker refuses anonymous clients. [`deploy/mosquitto/acl`](deploy/mosquitto/acl)
defines two accounts:

| User | May | Used by |
|---|---|---|
| `emspl-device` | publish to `emspl/a7f3c2/+/data` only | every pack (one shared login for now) |
| `bms-ingest` | subscribe to `emspl/a7f3c2/+/data` only | ingest (`MQTT_USERNAME` / `MQTT_PASSWORD` in `.env`) |

The passwords are only in `/opt/battery-iot/mosquitto/auth/passwd` (hashed)
on the droplet, plus `MQTT_PASSWORD` in `.env` for ingest. They are never in git. To set or
change one, on the droplet:

```bash
cd /opt/battery-iot
docker compose run --rm mosquitto mosquitto_passwd -b /mosquitto/auth/passwd <user> '<password>'
docker compose restart mosquitto     # reload logins (ingest reconnects by itself)
```

For `bms-ingest`, put the same password in `.env` as `MQTT_PASSWORD` and run
`docker compose up -d ingest`. For `emspl-device`, every pack must be
reflashed with the new password.

Per-pack accounts (each pack may only publish to its own topic) are a later
step; see TODO 7.

**Firmware settings:** host `159-89-160-225.sslip.io` (or `159.89.160.225`),
port **1883** plain TCP (no TLS yet; port 80 is the dashboard's), username
`emspl-device`, password from the droplet, topic `emspl/a7f3c2/<pack>/data`,
payload unchanged (schema 2, see [Payload](#payload)).

## Configuration (`.env.local`)

| Variable | Default | Meaning |
|---|---|---|
| `MQTT_URL` | `mqtt://159-89-160-225.sslip.io:1883` | Broker the device publishes to. On the droplet `mqtt://mosquitto:1883` |
| `MQTT_USERNAME` / `MQTT_PASSWORD` | empty | The `bms-ingest` login (see [Broker accounts](#broker-accounts)) |
| `MQTT_TOPIC` | `emspl/a7f3c2/+/data` | `+` matches one level |
| `MQTT_CLIENT_ID` | `bms-ingest-<hostname>` | Fixed, so the broker can keep the session. Must differ from the droplet's ingest |
| `ALLOWED_DEVICES` | empty | `device_id`s added to the `packs` table at startup. **Only enabled packs are stored** |
| `AUTO_REGISTER_DEVICES` | `false` | Store any new `device_id` once it sends a valid reading. On in production: the broker login already decides who can publish. A pack with `enabled = false` stays blocked |
| `STALE_AFTER_S` | 60 | No message for this long = offline |
| `CLOCK_TOLERANCE_S` | 300 | How close a synced device clock must be to arrival time to be used |
| `DATABASE_URL` | `postgres://bms:bms_local@localhost:5433/bms` | Set by Compose inside Docker |
| `ALERTS_ENABLED` | `false` | Send WhatsApp alerts. Off: alerts are only logged (see [WhatsApp alerts](#whatsapp-alerts)) |
| `WHATSAPP_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID` | empty | Meta Cloud API credentials. Secret |
| `WHATSAPP_TEMPLATE` / `WHATSAPP_TEMPLATE_LANG` | `battery_alert` / `en` | Approved template with 4 variables |
| `WHATSAPP_API_VERSION` | `v26.0` | Graph API version |
| `ALERT_RECIPIENTS` | empty | Numbers with country code, comma separated |
| `ALERT_MUTE_PACKS` | empty | `device_id`s that never alert |
| `ALERT_OFFLINE_MIN` | 10 | No reading this long = pack offline |
| `ALERT_CHANNEL_DEBOUNCE_S` | 30 | How long the channel must read open before alerting. Short, because a protection trip can close itself again once the pack cools |
| `ALERT_CHANNEL_STUCK_MIN` | 30 | Open this long is no longer a trip that will clear itself |
| `ALERT_CHANNEL_FLAP_TRIPS` / `ALERT_CHANNEL_FLAP_WINDOW_MIN` | 3 / 60 | Re-closes in a window above which the pack is judged to be closing into a fault |
| `ALERT_SETPOINT_DEBOUNCE_S` | 60 | A limit must read wrong this long: one garbled broadcast is not a configuration change |
| `ALERT_SETPOINT_CHANGE_HOLD_MIN` | 30 | How long an unexplained setpoint change stays raised |
| `ALERT_SETPOINT_WRITE_GRACE_MIN` | 15 | A change this soon after a write of ours is ours |
| `ALERT_TEMP_DEBOUNCE_S` | 30 | Temperature checks are short: a thermal event is not noise |
| `ALERT_TEMP_MARGIN_C` | 5 | How far below the pack's own trip point to warn |
| `ALERT_TEMP_FALLBACK_C` | 45 | Used when the pack reports no trip point |
| `ALERT_TEMP_CAP_C` | 55 | A derived threshold is never higher than this, so raising the BMS setpoint cannot switch the alert off |
| `BMS_TEMP_SCALE` | 10 | Raw count to °C for the reported setpoint. A value that scales to an implausible temperature is ignored in favour of the fallback |
| `ALERT_CURRENT_MARGIN_PCT` | 10 | How far below the pack's own over-current trip to warn. A percentage, because pack ratings differ by an order of magnitude |
| `ALERT_CURRENT_FALLBACK_A` | 0 (off) | Used when the pack reports no trip point. There is no amperage that is wrong for every pack, so this stays off rather than guessing |
| `ALERT_CURRENT_DEBOUNCE_S` / `BMS_CURRENT_SCALE` | 10 / 10 | Dwell before raising; raw count to amps |
| `ALERT_CELL_LOW_MARGIN_MV` | 100 | How far above the pack's own over-discharge cut-off to warn |
| `ALERT_CELL_LOW_FALLBACK_MV` | 2800 | Used when the pack reports no cut-off — below the LFP knee |
| `ALERT_CELL_LOW_FLOOR_MV` | 2500 | The warning never drops below this, so lowering the BMS cut-off cannot switch it off |
| `ALERT_CELL_LOW_DEBOUNCE_S` / `BMS_VOLT_SCALE` | 10 / 100 | Dwell before raising; raw count to volts (hundredths) |
| `ALERT_TEMP_RISE_C` / `ALERT_TEMP_RISE_WINDOW_S` | 5 / 60 | Rate-of-rise trigger |
| `ALERT_TEMP_RISE_DEBOUNCE_S` | 0 | Rate of rise raises on sight: the climb is already measured over a minute, so a second dwell filter only delays it past the end of a short excursion |
| `CELL_SILENT_MV` | 2000 | Below this, a channel counts as not reporting: left out of the spread, the minimum and the average, and raised as `cell:silent` |
| `CELL_IMPLAUSIBLE_MV` | 4000 | And at or above this. No LFP cell reaches 4 V, so a channel there is measuring a fault, not a cell — typically the high half of an open sense tap, whose low half trips `CELL_SILENT_MV` |
| `ALERT_SPREAD_MV` | 100 | Cell spread alert threshold |
| `ALERT_SPREAD_CLEAR_MV` | 80 % of the above | Where an imbalance alert clears. Set it lower to hold the alert until the pack is properly balanced rather than merely back under the limit; it is clamped to the raise threshold |
| `ALERT_DEBOUNCE_S` / `ALERT_CELL_DEBOUNCE_S` | 10 / 120 | How long a BMS flag / cell check must hold before it alerts |
| `ALERT_CLEAR_S` | 60 | How long an alert must be gone before "cleared" |
| `ALERT_SYSTEM_DOWN_MIN` | 3 | MQTT or database down this long = alert |
| `ALERT_COOLDOWN_MIN` | 15 | Same alert again within this time is not resent |
| `ALERT_MAX_PER_HOUR` | 60 | Cap on messages per hour, all recipients together |
| `ALERT_ANALYSIS_TIMEOUT_S` | 8 | Give up on the 24 h cause analysis after this and send the alert without it |
| `CONFIG_SET_TOPIC` / `CONFIG_ACK_TOPIC` | `emspl/a7f3c2/{slug}/config/set` / `…/ack` | Topic templates; `{slug}` is the pack's own segment |
| `CONFIG_ACK_TIMEOUT_S` | 20 | No acknowledgement within this and the request is given up on |
| `CONFIG_RESTART_GRACE_S` | 120 | How long telemetry may take to return after an acknowledged restart |
| `ALERT_BMS_SILENT_MIN` | 5 | Minutes without a reading, while the gateway is still checking in, before the BMS is called silent |
| `ALERT_GATEWAY_FRESH_S` | 90 | How long a gateway's heartbeat counts as current. Two missed ones (they come every 30 s) and the pack is judged by silence again |
| `CONFIG_VERIFY_TIMEOUT_S` | 120 | How long a BMS setpoint write waits for the pack to broadcast the new value back |
| `CONTROL_VERIFY_TIMEOUT_S` | 30 | How long a channel switch waits for the pack to report the new state |
| `CONFIG_VERIFY_READINGS` | 2 | Reports the pack must make, still disagreeing, before a write counts as refused rather than unproven |

### Changing a pack's Wi-Fi

`wifi_ssid` and `wifi_password` are ordinary settings on /settings, sent on
the same `config/set` topic. The firmware does the careful part: it keeps the
old credentials, tries the new ones, and only writes them to NVS once both
Wi-Fi **and** the broker reconnect. If either fails it goes back to what
worked and says `rejected_rolled_back`.

That means the acknowledgement arrives in two parts. First `pending` — the
pack is about to leave the network it is talking to us on, so it cannot
answer properly yet; ingest records that as `restarting` and holds off the
offline alert. Then `accepted`, `failed` or `rejected_rolled_back` once it
knows. Treating the first as success would report a change that may still
roll back.

**The password is not kept.** It goes in the published message and nowhere
else: `redactSecrets` replaces it with `(not stored)` in the database row and
in the log line, so it is not in any query, backup or container log. Nothing
here ever needs to read it back, and the firmware takes the same view —
"Password is not logged."

Two limits worth knowing. The firmware accepts a credential change **only
over Wi-Fi**, not over the mobile fallback, so a pack that is on cellular
because its Wi-Fi is wrong cannot be corrected remotely — which is backwards,
since the cellular link is exactly what survives a wrong SSID. And SSIDs are
case-sensitive: `Nath_Bsnl` and `NATH_BSNL` are different networks.

### Commissioning login

Every module runs the same firmware, so a new board has no site credentials
in it: it joins a commissioning hotspot (`abhivirus`), and whoever is
installing it puts it on the site's own Wi-Fi from /settings. That person
should not also be able to switch a contactor on a pack three districts
away, so there is a second login that can do the Wi-Fi fields and nothing
else.

Two settings, and they have to agree:

| Where | What |
| --- | --- |
| `COMMISSION_AUTH_USER`, `COMMISSION_AUTH_HASH` | the login Caddy authenticates |
| `COMMISSIONING_USERS` | the names the app treats as restricted |

A name Caddy knows but `COMMISSIONING_USERS` does not gets **full access** —
the app cannot tell the difference between a login nobody restricted and the
administrator. Set both, and keep the name the same in each.

Generate the hash on the droplet:

```sh
docker compose run --rm --no-deps --entrypoint caddy caddy hash-password
```

**Quote the hash in `.env`, with single quotes:**

```
COMMISSION_AUTH_HASH='$2a$14$...'
```

A bcrypt hash is full of `$`, and compose interpolates `$` in an env file.
Unquoted, `$2a$14$gU2U6...` becomes an empty variable named `gU2U6` and Caddy
receives a hash with holes in it. Nothing fails loudly — compose prints a
`variable is not set` warning that scrolls past in a deploy, Caddy starts
happily, and the only symptom is a login that never matches, which looks
exactly like a mistyped password. Single quotes stop the interpolation.
`BASIC_AUTH_HASH` is stored the same way, for the same reason.

`COMMISSION_AUTH_HASH` is required: compose stops before touching a container
if it is missing, rather than handing Caddy an empty hash mid-deploy and
finding out whether it still starts. To disable the login without removing
it, set the hash to bcrypt of a random string you throw away.

### The Caddy auth check in deploy.sh

`deploy/check-caddy-auth.sh` waits for Caddy's admin API, then
`check-caddy-auth.py` reads the **running** config and verifies every
`basic_auth` has usable accounts. It catches the 13 December lockout: when a
password variable is empty at adapt time Caddy drops the `accounts` key
entirely, and the config then parses, validates, starts, serves — and
refuses every password, correct ones included. An unauthenticated request
cannot detect this, because 401 is the right answer either way.

Three exit codes, and the difference matters:

| | meaning | deploy.sh |
| --- | --- | --- |
| 0 | auth verified | continues |
| 1 | auth is broken | fails loudly, names the `.env` keys to check |
| 2 | could not check | warns, says it is not evidence of a problem, continues |

1 and 2 used to share an exit code and a message. On 17 December a deploy
asked Caddy for its config immediately after force-recreating the container,
got nothing, and announced that the dashboard would refuse every login. It
was serving normally. Hence the wait, and hence the separate codes — **a
check that cannot tell must say so rather than assume the worst.** Don't
collapse them back.

**Ask for the admin API as `127.0.0.1`, never `localhost`.** Caddy binds it
on IPv4 only — in the container, `netstat -ltn` shows `127.0.0.1:2019` while
80 and 443 are on `:::`. Busybox `wget` tries `::1` first for the hostname
and gets "Connection refused". With the hostname this check never once
succeeded in reading a config: it was silent on 13 December, and on
17 December the retry made it visible by waiting a full 30 seconds before
giving up. Until that was fixed the lockout protection was inert — it had
never run.

### Signing out

The **Sign out** button in the dashboard header works for every login. What it
does is worth knowing, because it is not quite what the word implies.

HTTP basic auth has no logout. The browser holds the credential for the site
and keeps sending it until it is closed; nothing in the protocol asks it to
forget. So the button takes the person off the dashboard to `/logged-out` — a
page Caddy answers itself, outside every `basic_auth` block — and that page
says plainly that closing the browser is what finishes the job.

It does not claim to have ended a session, because it has not.

**A version that tried harder was removed, and should not be reintroduced
without a way to test it.** It sent a deliberately wrong credential so the
browser would remember that one instead. It did end the session — and it also
left the browser resending the bad credential and refusing to prompt for a
good one, so signing back in needed the browser quit anyway. A sign-out that
locks you out is worse than no sign-out.

If signing out needs to be dependable — most likely once customers are using
this on phones — the answer is cookie sessions rather than basic auth, where
signing out is deleting a cookie. That moves password checking out of Caddy
and into this app, which is a real decision and not a side effect of wanting
a button, so it has not been taken.

### Customer logins

A customer gets their own name and password and sees one screen: their own
packs, and the figures that say the battery is working — voltage, current,
power, state of charge, temperature, whether it is reporting and when it was
last heard from. Not the per-cell voltages, not the cell spread, not the BMS
alarm words, not the gateway's firmware, UID or network, and not the other
packs on the system.

Adding one takes two steps that must be done together.

**1. The login, on the droplet.** `deploy/customers.caddy` holds one
`name hash` line per customer. It is not in git — it holds password hashes,
and each droplet has its own:

```
cd /opt/battery-iot
docker compose run --rm --no-deps --entrypoint caddy caddy hash-password
printf 'acme <paste the hash>\n' >> customers.caddy
```

No quoting trouble here: this file is read by Caddy directly, not through
compose, so the `$` in a bcrypt hash means nothing to anyone on the way.

**2. Which packs they see, in `.env`.** Commas separate customers, a colon
separates the name from its packs, pipes separate pack ids:

```
CUSTOMER_PACKS='acme:jalgav2|jalgav3,mayekar:testing120'
```

Then `./deploy/deploy.sh`.

Both halves fail safely if you forget one. `customers.caddy` is the single
answer to *who is a customer* — the app reads the same file Caddy does — and
`CUSTOMER_PACKS` only answers *which packs*. So a name with a password line
but no `CUSTOMER_PACKS` entry is still a customer, and sees an empty
dashboard; it does not fall through to an administrator's view. A name in
`CUSTOMER_PACKS` with no password line simply cannot log in.

That is worth knowing when removing a customer: delete the `customers.caddy`
line. Deleting only the `CUSTOMER_PACKS` entry leaves a working login
looking at nothing, which is harmless but confusing.

For this to work the web container mounts `customers.caddy` too, read-only;
compose does that already.

What stops a customer reaching the rest of the system is in three places,
deliberately. Every operator route and page calls a guard from
`lib/guard.ts` and answers 403, or redirects to the dashboard. The pack
routes answer **404** for a pack that is not theirs, the same answer a pack
that does not exist gets, because a 403 would confirm it exists. And
`lib/customer-view.ts` strips the hidden fields from the JSON before it is
sent, so hiding a panel in the dashboard is not what keeps the numbers back.

`proxy.ts` holds the same allow-list and runs in front of all of it, but
nothing depends on it. It was the only guard in the first version of this,
and it did not survive the CI build — the deployed image had no
`/_middleware` entry and none of the proxy's code, so every check silently
passed and a customer login saw the full operator dashboard. The guards
were moved into the handlers because they cannot vanish that way: they are
in the same bundle as the code they protect. The build difference itself is
still unexplained, which is the reason not to trust it with anything.

Per-handler guards do have to be remembered, which the allow-list did for
free. `tests/customer.test.ts` reads every route and page and fails when one
neither guards nor appears in its `CUSTOMER_OPEN` list, so a new endpoint
cannot quietly skip the question.

### The Commission Wi-Fi page

/commission is one screen built for a phone held next to a battery: pick the
pack, type the network, send. It posts to `/api/commission/wifi`, which
builds the settings from scratch rather than filtering the body, so nothing
else can ride along on it whatever is posted.

Caddy guards `/commission*` and `/api/commission*` with a block that accepts
**only** the commissioning login. An administrator already signed in to the
dashboard is therefore challenged for the commissioning password before the
page opens, which is the point: changing the network a pack lives on should
not be something that happens by leaning on a laptop someone left logged in.
An engineer signed in as `commission` sees no second prompt, because that is
the login the block wants.

The password is bcrypt-compared by Caddy. The app never sees it and holds no
copy of the hash.

What the restricted login can do: set `wifi_ssid` and `wifi_password`, and
cancel a request. What it cannot: setpoints, firmware uploads, OTA rollouts,
channel control. The settings page hides those, but the refusal that counts
is in the API routes — the page is a convenience, not the boundary. The
allowed set is a whitelist, so a setting added later is refused until someone
decides it belongs there.

This is **authorisation, not authentication**. Caddy checks the password;
`lib/auth.ts` only decides what the resulting name may do. Anything that
reaches the app without going through Caddy — a call from inside the compose
network, say — arrives as `unknown` and is treated as an administrator,
because a limited role is the wrong thing to infer from a missing header. The
compose network not being reachable from outside is what keeps that honest.

### Two kinds of silence

A pack that sends nothing used to mean one thing: `offline`. It actually
covers two situations that need opposite responses.

| What is true | What you see |
| --- | --- |
| The gateway is reachable, the BMS is not | **BMS not reporting (gateway online)** |
| Nothing is heard from the board at all | **Pack offline** |

They are mutually exclusive — one situation, one alert — and the first is
far more common than it looks: a BMS switched off at the pack, asleep at low
charge, or unplugged from the CAN bus leaves a perfectly healthy gateway
with nothing to send. The firmware only publishes telemetry when it has a
BMS frame less than 3 s old (`main.cpp`, "Publish actual JSON only with
recent valid BMS data"), so a silent BMS silences the board completely.

What makes the distinction possible is a second topic, `…/{slug}/status`,
which is about the **gateway** rather than the battery:

```json
{ "device_uid": "C070AAD5D8C4", "device_id": "jalgav2", "gateway": "up",
  "firmware": "1.3.0", "link": "wifi", "can_init": true,
  "bms_age_ms": 740, "uptime_s": 18422 }
```

Retained, published every 30 s, and backed by an MQTT last will so the
broker publishes `{"gateway":"down"}` the moment the board drops rather than
leaving the server to infer it. Roughly 20 kB a day, which is nothing even
on a SIM.

It also carries the three things that are otherwise unknowable while
telemetry is stopped: which firmware is running, which link it is on, and
whether the CAN controller started. On 11 December `jalgav2` had its BMS
switched off on site, and establishing those three facts took an evening and
a reading of the supplier's source.

Firmware older than 1.3.0 sends no status, so nothing changes for it: those
packs still raise plain `offline`, as before.

`ssid` says which network the board actually joined — the site's or the
commissioning hotspot — which is the only question that matters while
someone is standing next to it.

### Moving a pack to another site

NVS wins over the compiled default, which strands a provisioned board the
moment it moves: it retries the old site's SSID for ever and never looks
for the hotspot, because its NVS is not empty. With no SIM that is a USB
cable at the customer's site, and moving a pack between sites is normal
rather than exceptional.

So from 1.3.3 the Wi-Fi retry alternates: about a minute on the stored
network, then about a minute on the commissioning hotspot, until one
answers. The stored network is still tried first and most often — a router
rebooting should not send a board wandering off — but the hotspot is always
reachable, which means a board can always be re-provisioned in the field.

**The topic has to be in the broker ACL**, for the device to write and ingest
to read:

```
user emspl-device
topic write emspl/a7f3c2/+/status
user bms-ingest
topic read  emspl/a7f3c2/+/status
```

Both denials are silent — a publish to a forbidden topic simply does not
arrive, and a refused subscription looks like a topic nobody uses. That is
the ACL working as intended, and it is worth remembering whenever a new
topic appears to do nothing at all. `deploy.sh` sends mosquitto a SIGHUP so
the file is re-read; without that, copying the ACL changes nothing.

One asymmetry: a last will is registered at connect time, so a board that
was already connected when the ACL changed keeps running without one until
it next reconnects. The 30-second heartbeat covers the gap.

### When the gateway goes deaf

The ESP32's CAN controller enters a bus-off state after enough transmissions
go unacknowledged — which is what happens when the gateway keeps sending
wake-up frames to a BMS that has been switched off at the pack. Bus-off
stops reception too, and this driver does not recover from it: the board
stays deaf after the BMS comes back, while `canBusInitStat` still reads
true, because it only records what happened at startup.

On 12 December that took a person standing at the pack. For a site nobody
can drive to, it would have taken the site.

From 1.3.1 the firmware climbs a ladder instead:

| After | It does |
| --- | --- |
| 60 s with no BMS frame | restarts the CAN controller, at most once a minute |
| 2 such restarts (~2 min) | restarts the board, **once** per outage |
| a BMS frame arriving | resets both counters |

Two restarts, not ten, and the number is measured rather than chosen. On
12 December `jalgav2`'s BMS was switched off and back on: nine controller
restarts changed nothing, and the reboot on the tenth brought telemetry
back in thirty seconds. `CANStop()` and `CANInit()` do not clear bus-off on
this chip — only a real reset does — so the other eight rungs were nine
minutes of a pack sitting dark for no reason. Two is kept because a
controller restart is nearly free and rules itself out in two minutes,
where a reboot costs the heartbeat as well as the telemetry.

`can_reboots` is counted in NVS and survives the reboot, unlike
`can_recoveries`, which is wiped by the restart that triggers it — the
first time this escalation fired, the one number that would have explained
it read zero.

The reboot is once per outage, not once a minute, because a BMS switched
off on purpose produces exactly the same silence — and rebooting hourly for
that would churn the one signal still working, the heartbeat saying the
gateway is fine. `can_recoveries` in the status payload makes a bus that
keeps dropping visible as a number.

There is also a **Restart the gateway** button on /settings, which sends
`{"reboot": 1}` and restarts the board in two seconds. It takes two
presses, like the channel buttons, because half a minute of blindness
should not follow a mis-click. It restarts the
gateway, not the BMS. The firmware handles it before any other parsing and
only when it is the whole message, so a reboot can never be a side effect
of writing something else.

### Giving up on a request

"Stop waiting" on /settings closes an open request and frees the pack for
another one. It recalls nothing. A command the pack already holds will be
acted on; an OTA already downloading will finish and flash; and a message the
broker is still holding for an offline pack will be delivered when it
reconnects. That last case is why a channel command carries `expires_at` and
a configuration change does not.

Cancelling is `cancelled`, not `failed`, because the two read differently:
failed means the pack tried and could not, cancelled means a person stopped
waiting.
| `CONTROL_SET_TOPIC` / `CONTROL_ACK_TOPIC` | `emspl/a7f3c2/{slug}/control/set` / `…/ack` | Channel control topics, deliberately separate from configuration |
| `CONTROL_EXPIRY_S` | 60 | A control command the firmware receives after this must be ignored |
| `CONTROL_MAX_CURRENT_A` | 5 | The channel is not opened above this current |
| `OTA_COMMAND_TOPIC` / `OTA_STATUS_TOPIC` | `emspl/a7f3c2/{slug}/ota/command` / `…/status` | Firmware update topics |
| `SITE_ADDRESS` | empty | Public HTTPS name. **Ingest needs it too**: it is the URL packs download firmware from |
| `FIRMWARE_BASE_URL` | from `SITE_ADDRESS` | Override if images are served from somewhere else |
| `FIRMWARE_DIR` | `/data/firmware` | Where uploaded images are stored (`.firmware` outside production) |
| `OTA_DOWNLOAD_TIMEOUT_MIN` | 15 | How long a pack may spend downloading an image |
| `OTA_RESTART_GRACE_MIN` | 5 | How long it may take to come back after flashing |
| `ALERT_TIMEZONE` / `ALERT_TIMEZONE_LABEL` | `Asia/Kolkata` / `IST` | Times in messages |

Restart ingest after editing `.env.local` (`docker compose up -d` or the
`npm run ingest:dev` terminal).

**Packs:** the `packs` table is the allowlist. To stop storing a pack
without deleting its history:

```sql
update packs set enabled = false where device_id = 'EM_PACK_16S_03';
```

Ingest re-reads the table every 30 s. A device page for this is in TODO.md.

## WhatsApp alerts

Ingest sends a WhatsApp message to everyone in `ALERT_RECIPIENTS` when:

| Alert | Raised when | Cleared when |
|---|---|---|
| BMS alarm flag (over-current, over-discharge, over-charge, over-temperature, cell string error) | the flag is set for 10 s | it is off for 60 s |
| Cell not reporting | a channel reads outside `CELL_SILENT_MV`–`CELL_IMPLAUSIBLE_MV` (2.00–4.00 V) for 2 min — an open sense tap, or a dead cell | gone for 2 min |
| High cell imbalance | spread ≥ `ALERT_SPREAD_MV` (100 mV) for 2 min | below `ALERT_SPREAD_CLEAR_MV`, default 80 % of that, for 2 min |
| Channel open (relays off) | the BMS reports its channel open for `ALERT_CHANNEL_DEBOUNCE_S` (30 s) | it reports the channel closed again |
| Channel still open — not recovering | the channel has been open continuously for `ALERT_CHANNEL_STUCK_MIN` (30 min) | it closes |
| Channel tripping repeatedly | it has re-closed `ALERT_CHANNEL_FLAP_TRIPS` (3) times inside `ALERT_CHANNEL_FLAP_WINDOW_MIN` (60 min) | the trips stop for a window |
| Current flowing through an open channel | more than 1 A while the BMS reports the channel open, on a pack already seen open and idle | the two agree again |
| BMS protection limit not usable | a limit the pack broadcasts is outside its sane band, or a recovery point sits the wrong side of the cut-off it releases, for `ALERT_SETPOINT_DEBOUNCE_S` (60 s) | the limits make sense again |
| BMS limits changed outside the dashboard | the pack's broadcast limits change with no write of ours in the last `ALERT_SETPOINT_WRITE_GRACE_MIN` (15 min) | after `ALERT_SETPOINT_CHANGE_HOLD_MIN` (30 min) |
| Temperature near the trip point | any sensor within `ALERT_TEMP_MARGIN_C` (5 °C) of the pack's own over-temperature setpoint, for 30 s | back below it |
| Temperature climbing fast | any sensor up `ALERT_TEMP_RISE_C` (5 °C) inside `ALERT_TEMP_RISE_WINDOW_S` (60 s), raised on sight | the climb stops |
| Current near the trip point | charge or discharge within `ALERT_CURRENT_MARGIN_PCT` (10 %) of the pack's own over-current setpoint, for 10 s. Off until a pack reports one, unless `ALERT_CURRENT_FALLBACK_A` is set | back below it |
| BMS not reporting, gateway online | the gateway's own heartbeat is current but no reading has arrived for `ALERT_BMS_SILENT_MIN` (5 min) | a reading arrives |
| Cell near the over-discharge cut-off | the lowest reporting cell within `ALERT_CELL_LOW_MARGIN_MV` (100 mV) of the pack's own cut-off, for 10 s, and never below `ALERT_CELL_LOW_FLOOR_MV` (2.50 V) | back above it |
| Pack offline | no reading for `ALERT_OFFLINE_MIN` (10 min) | the next reading ("back online") |
| MQTT broker unreachable | ingest disconnected for 3 min | connected for 60 s |
| Database unreachable | writes failing, readings piling up in memory, for 3 min | writes succeed for 60 s |

One message when an alert is raised and one when it clears, never one per
reading. Alarms that start together on one pack share a message. An alert
that comes back within 15 min of the last one it sent is not sent again
(flapping). Alarms in readings replayed from the device's offline buffer are
ignored. Raised alerts are kept in `alert_active`, so a restart or deploy
neither repeats them nor loses the "cleared" message. Every alert, sent or
not, is in `alert_log`:

```sql
select ts, pack, condition, kind, sent, error from alert_log order by ts desc limit 20;
```

### Guarding against the BMS itself

Most of the alerts above watch the battery. These watch the thing that is
supposed to be protecting it, because a BMS that has stopped protecting
correctly looks, from the outside, exactly like one that has nothing to do.

**A channel that never comes back.** The BMS re-closes its own channel on
its recovery setpoints (`0x0A`, `0x0B`) within seconds to minutes of a trip.
That is where auto-reclose belongs — in the device that measures the cells,
not in a server working from telemetry that is a few seconds old. What the
server adds is the case the BMS cannot report: a channel that has been open
for half an hour is not recovering on its own, and a pack that trips at 02:00
and is still off at 09:00 looks identical to one that recovered unless
something says otherwise.

**A channel that keeps coming back.** Repeated trip-and-reclose is not
recovery, it is the pack closing into a fault that has not gone away. Each
close is a fresh inrush, and that is how contacts weld. Three in an hour is
reported as a fault rather than as three recoveries.

**Current through an open channel.** The pack reporting its channel open
while 40 A flows means either the contacts are not opening or the state is
being read wrongly. These were indistinguishable before: a pack whose channel
bit is inverted looks the same. They are told apart by evidence — once a pack
has been seen reporting an open channel with nothing flowing, its bit is
known to read the right way round, and current through an "open" channel is
the contacts. Until then nothing is raised, because a wrong-way alert on
every healthy pack is worse than no alert.

**Protection limits that are not usable.** `SETPOINT_BANDS` in
`lib/bms-setpoints.ts` holds the range each limit can sanely take on an LFP
pack. The bands are wide on purpose — the question is "could someone have
meant this", not "is this the right value for this pack". A limit outside its
band means the protection it stands for is absent, whatever the BMS display
says. The same table already decides whether a reported setpoint is
trustworthy enough to derive an alert threshold from, so there is one
definition rather than two drifting apart.

Pairs are checked as well as values. A discharge recovery below the cut-off
it releases is two individually reasonable numbers that together make the
pack trip, close and trip again.

**Limits changing underneath us.** The pack broadcasts its configuration with
every reading. If it changes and no write of ours could account for it,
someone has edited the pack on the BMS app or the BMS has lost its settings —
either way the protection is no longer what was agreed. Our own writes are
excluded by `settingsWritten`, which ingest calls before publishing.

The same check runs **before** a write, not only after: a setpoint change is
refused if it would introduce one of these faults, judged against what the
pack would be running afterwards rather than against the write alone. Only
faults the write would introduce are refused — a pack already running a bad
limit has to stay correctable from here.

Two things are deliberately not built. There is no server-side auto-reclose:
the BMS owns that, our view is seconds stale, and the most common reason an
alert clears after a trip is the trip itself — current goes to zero the
moment the contactor opens, while the short that caused it is still there.
And there is no damaged-relay alert yet: the protocol says byte 8 of group 81
carries the charge and discharge MOS states, but not which bit is which or
which way round they read. Ingest logs every change to `mos_status` with the
channel state and current beside it, so two trips are enough to settle the
encoding from observation rather than assumption.

### Cause analysis

When a **battery** alert is raised — a BMS alarm flag, a silent cell or a
widening spread — ingest reads that pack's last 24 h and works out what the
data says about the cause before the message goes out. Offline and system
alerts are not analysed.

The one-line verdict goes into the WhatsApp message ahead of the readings;
the full report lives on the dashboard at **/alerts** (linked from the header),
with the figures it used, the ranked causes and what to check.

What it separates, per condition:

| Alert | The question it answers | How |
|---|---|---|
| Over-temperature | One hot spot, the duty cycle, or the ambient? | Compares temperature channels against their median, and peak temperature in the top vs bottom current quartile |
| Over-charge | One weak cell or the charger setpoint? | Looks for a cell that tops out first, and whether the spread widens above 85 % SOC |
| Over-discharge | Resistance or capacity? | A cell that sags only under load is resistance (or a bad joint); one that is low at rest is capacity |
| Over-current | Inrush or a recurring load? | Counts separate episodes in 24 h and the peak in each direction |
| Cell reading 0 V | Loose lead, broken lead, or dead channel? | Intermittent vs continuous zeros, and whether the affected positions are adjacent |
| High imbalance | Resistance, capacity, or balancing? | Load-dependent vs SOC-dependent spread, and the trend against the previous 7 days |

Every rule is deterministic — the same readings always give the same answer,
and `lib/diagnose.ts` has no network calls or model in it. Where the data
cannot separate two causes the report says `possible` or `unclear` rather
than picking one. It is worked out from stored telemetry alone, so it points
at what to check; it does not replace checking it.

The analysis runs before the message is sent and is dropped after
`ALERT_ANALYSIS_TIMEOUT_S` (8 s), because a late alert is worse than one with
no explanation. Reports are kept in `alert_log.analysis` as JSON:

```sql
select ts, pack, condition, analysis -> 'summary' from alert_log
where analysis is not null order by ts desc limit 10;
```

Live state: `/api/status` → `ingest.alerts` (sent, failed, last error, what is raised now).

Not covered: if the ingest container itself dies, or the whole droplet goes
down, nothing is left to send the alert. An outside uptime check on the
dashboard URL (UptimeRobot or similar) covers that.

### One-time setup with Meta (WhatsApp Cloud API)

1. **Business portfolio.** At business.facebook.com, create a business
   portfolio for Exergi Murphy (or use the existing one). Business
   verification is needed for higher sending limits; alerts to a handful of
   numbers work before it.
2. **App.** At developers.facebook.com: Create app → Business type → add the
   **WhatsApp** product. This creates a WhatsApp Business Account and a free
   test number (the test number can only message up to 5 numbers you add as
   allowed recipients: fine for trying it out).
3. **Sender number.** WhatsApp Manager → Phone numbers → add a number that is
   not on the WhatsApp app (a new SIM, or a landline that can take the OTP
   call). Set its display name, e.g. "EM Battery Monitor".
4. **Template.** WhatsApp Manager → Message templates → Create:
   category **Utility**, name `battery_alert`, language **English** (`en`),
   body exactly:

   ```
   Battery monitor alert: {{1}}
   Pack: {{2}}
   Details: {{3}}
   Time: {{4}}
   Open the dashboard for live readings.
   ```

   Sample values for review: `Over-temperature` / `EM_PACK_57S_01` /
   `182.4 V, -31.2 A, SOC 64%, max temp 48.3 C` / `14 Nov, 12:04 IST`.
   Approval usually takes minutes to hours.
5. **Permanent token.** Business settings → Users → System users → Add
   (admin) → Assign assets: the app and the WhatsApp account, full control →
   Generate token with `whatsapp_business_messaging` and
   `whatsapp_business_management`, expiry **Never**. (The token on the app's
   API setup page expires after 24 h: don't use it in production.)
6. **Settings.** In `/opt/battery-iot/.env` on the droplet: `ALERTS_ENABLED=true`,
   `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` (API setup page, *not* the
   phone number itself), `ALERT_RECIPIENTS`. Then `docker compose up -d ingest`.
7. **Test.**
   `docker compose exec ingest node ingest.mjs --test-alert` sends one test
   message to every recipient and prints Meta's answer for each.

| Error in the log | Fix |
|---|---|
| `code 190` | Token expired or wrong: use the System User token from step 5 |
| `code 132001` template not found | Name/language mismatch, or not approved yet |
| `code 132000` | Template doesn't have exactly 4 variables |
| `code 131030` | Test number: add the recipient under API setup → To |
| `code 133010` | Sender number not registered with the Cloud API |

Charges: Meta bills business-started messages per template category and
country; utility messages to Indian numbers cost a fraction of a rupee
each. See Meta's current pricing page.

## Remote configuration

The dashboard can send supported settings to a pack and show what the pack
answers. **/settings** (linked from the header) selects a device, sends only
the settings you tick, and tracks the result.

Ingest is the only process with broker credentials, so the browser never
holds them:

```
browser ──► /api/config (web) ──HTTP──► ingest ──MQTT──► emspl/a7f3c2/<slug>/config/set
                                           ◄──MQTT───── emspl/a7f3c2/<slug>/config/ack
```

| Purpose | Topic |
|---|---|
| Configuration command (ingest publishes) | `emspl/a7f3c2/<slug>/config/set` |
| Acknowledgement (device publishes) | `emspl/a7f3c2/<slug>/config/ack` |
| Channel control (ingest publishes) | `emspl/a7f3c2/<slug>/control/set` |
| Control acknowledgement (device publishes) | `emspl/a7f3c2/<slug>/control/ack` |
| Firmware update (ingest publishes) | `emspl/a7f3c2/<slug>/ota/command` |
| Update progress (device publishes) | `emspl/a7f3c2/<slug>/ota/status` |
| Telemetry (existing) | `emspl/a7f3c2/<slug>/data` |

`<slug>` is the pack's own topic segment. It is **learned from the telemetry
topic**, not configured by hand: the first reading from a pack records it in
`packs.topic_slug`. A pack that has never published cannot be configured, and
the settings page says so.

### Which device a command is for

The topic does not identify the pack. Every board the firmware has shipped so
far publishes on `emspl/a7f3c2/pack1/...` — the segment is hardcoded — so a
command on that topic reaches all of them. What separates them is
**`target_uid`**, a 12-hex-digit id the firmware derives from the ESP32's
eFuse MAC:

```json
{ "target_uid": "AABBCCDDEEFF", "telemetry_interval_ms": 30000 }
```

Each board compares it against its own UID and ignores anything that does not
match (`commandTargetsThisDevice` in the firmware's `main.cpp`). **Ingest puts
it on every command** — configuration, control and OTA. A command without it
is dropped by every pack and nothing is published back, so it looks exactly
like a device that is not listening.

The UID is therefore the pack's real identity, and `device_id` is only a label:

- It arrives in each payload as `device_uid` and is stored in `packs.device_uid`
  (unique). Readings are matched on it first, so a board that is renamed stays
  the same pack and keeps its history.
- A pack that has not reported one **cannot be sent anything**, and the pages
  say so. The firmware build running on a pack today may not send it; the first
  update to a build that does has to go on over USB.
- `device_id` is itself settable (below), which is how two boards that shipped
  with the same name are told apart without touching the hardware.

### Settings

Defined once in `lib/pack-config.ts` so the form and the server agree. Unknown
keys are rejected rather than forwarded — a device that receives a key it does
not understand may ignore the whole message. The browser is not trusted:
ingest validates every request again.

**Can be sent today** (the gateway's own behaviour):

| Key | Values | Restarts |
|---|---|---|
| `device_id` | 1–31 of `A–Z a–z 0–9 _ -` | no |
| `can_baud_kbps` | 250 only | yes |
| `telemetry_interval_ms` | 1,000–300,000 ms | no |

Renaming a pack with `device_id` changes only its label. The board keeps its
UID, so its readings keep going to the same row and its history is intact; the
packs table follows the new name on the next reading. The acknowledgement comes
back under the **new** name, which is why an ack is also matched on the topic
it arrived on.

250 is the only bitrate offered. The 192S protocol runs at 250 kHz and has no
bitrate command, so 500 would silence the BMS link; the field is kept only so
a pack can be put back if it is ever mis-set by other means.

**BMS protection setpoints** — these go to the BMS itself, on CAN id `0xF4`.
Each command is three bytes: the header below, then the value high byte, then
the low byte. The dashboard converts to raw counts before publishing and the
gateway does not scale anything, so there is only ever one copy of the scale
table (`canScale` in `lib/pack-config.ts`) and the number verified is the
number sent.

The units took the longest to settle. Each command is three bytes — a header
and a 16-bit value — and the protocol document (V9.8, page 19) gives units
for 3 of its 28 commands. Nothing in it says whether a current limit is amps
or tenths of an amp, and the document and the working firmware already
disagree about two telemetry fields: group 4's "battery capacity percentage"
is decoded as remaining amp-hours, and group 5's "remaining capacity" as
state of charge. A protection limit written ten times too high is an
over-current trip that never trips, so none of this is inferred.

The BMS's own configuration app answers half of it: it shows voltages to
0.01 V and current and capacity to 0.1, which is the resolution the wire
carries — hundredths of a volt, tenths of an amp — not the millivolts these
fields were first written in. `canScale` on each field does the conversion
and `canEncode` applies it. One pack was found running a balance-start of
3.78 V, which the original 3.70 V ceiling would have refused outright.

What settles the rest is the BMS itself. It broadcasts its own configuration in
sending groups 1, 2, 5 and 6, and the gateway forwards those numbers
**unscaled** as `bms_setpoints_raw` and `bms_additional_raw`. Ingest stores the
latest set on `packs.bms_setpoints` (written only when it changes, since it is
configuration arriving with every reading) and /settings shows each raw count
beside its field. Comparing one against the value on the BMS's own display
fixes that field's scale; see `lib/bms-setpoints.ts`.

| Key | CAN | Range | Group |
|---|---|---|---|
| `bms_over_discharge_v` | `0x01` | 2.00–3.00 V/cell (×100) | protection |
| `bms_over_charge_v` | `0x05` | 3.40–3.80 V/cell (×100) | protection |
| `bms_over_current_a` | `0x02` | 1–1,000 A, 0.1 steps (×10) | protection |
| `bms_over_temperature_c` | `0x06` | 0–100 °C, 0.1 steps (×10) | protection |
| `bms_low_temperature_c` | `0x18` | −100–0 °C, encoding unconfirmed | protection |
| `bms_discharge_recovery_v` | `0x0B` | 2.00–3.30 V/cell (×100) | protection |
| `bms_charge_recovery_v` | `0x0A` | 3.20–3.70 V/cell (×100) | protection |
| `bms_cell_diff_v` | `0x17` | 0–5.00 V (×100) | protection |
| `bms_power_off_v` | `0x0E` | 1.80–3.30 V/cell (×100) | protection |
| `bms_power_off_delay_s` | `0x0F` | 0–3,600 s | protection |
| `bms_auto_balance` | `0x08` | on / off | balancing |
| `bms_balance_start_v` | `0x11` | 3.00–3.90 V/cell (×100) | balancing |
| `bms_fan_start_c` | `0x1A` | 0–100 °C | thermal |
| `bms_ptc_start_c` | `0x1B` | 0–100 °C | thermal |
| `bms_capacity_ah` | `0x03` | 1–6,000 Ah, 0.1 steps (×10) | commissioning |
| `bms_series_count` | `0x04` | 1–192 | commissioning |
| `bms_hall_sensor` | `0x19` | 1, 2 or 3 | commissioning |
| `bms_power_on_default` | `0x0C` | on / off | commissioning |
| `bms_precharge_delay_s` | `0x16` | 0–600 s | commissioning |

### How a setpoint reaches the BMS

The server does the scaling; the gateway is a pipe. A setpoint change goes out
as **one `config/set` message per parameter**, and gateway settings travel in a
message of their own:

```json
{
  "target_uid": "cc67aad5d8c4",
  "bms_parameter_id": 1,
  "value_raw": 290,
  "confirm_bms_write": "CONFIRM_BMS_PARAMETER_WRITE"
}
```

`bms_parameter_id` is the command byte from the table above and `value_raw` is
the raw 16-bit count — already multiplied by that field's `canScale`, already
rounded. `confirm_bms_write` must be exactly that string or the device refuses
the write.

One parameter per message is the firmware's rule, not a preference: it reads a
single `bms_parameter_id` per request and refuses outright any request that
also carries `can_baud_kbps`, `telemetry_interval_ms` or `device_id`
(`prepareBmsParameterAck` in `src/main.cpp`). A request changing three
setpoints and the telemetry interval therefore becomes four messages, each
acknowledged separately; the request is not finished until the last one is in,
and any single refusal fails all of it rather than reporting success on a
half-applied change.

The gateway only writes commands on its own allow-list
(`isRemoteWritableBmsParameter` in `include/canService.h`): `0x01`–`0x06`,
`0x0A`, `0x0B`, `0x11` and `0x14`–`0x1B`. `0x08`, `0x0C`, `0x0E` and `0x0F` are
not on it, so the server refuses those with a 400 rather than publishing a
write that cannot land, and the settings page marks them. It also refuses a
write while BMS telemetry is stale (older than 3 s), which is how a parameter
write cannot be sent into a bus that is not answering.

`0x18` is the only signed parameter: it goes as a plain negative number and the
firmware encodes the two's complement itself. Sending the encoded form would be
refused as out of range.

The ack says `sent_to_can_driver` when the frame is on the bus — not that the
BMS took the value, which is what the read-back below is for — `rejected` with
a reason, or `disabled` on a build without `DEVICE_ENABLE_REMOTE_BMS_WRITES`.

Scaling lives on the server for one reason: a second copy in firmware is a
second copy to keep in step, and a factor-of-ten error on a protection
setpoint disables protection. There is one copy, and the value compared
against the read-back is the exact value that was sent.

Two things the protocol document still does not settle:

1. **Are the voltage setpoints per cell or per pack?** The fields above assume
   per cell, which is how a BMS protects cells, and the read-back agrees for
   `0x01`, `0x05`, `0x0A` and `0x0B` on the packs seen so far. `0x18` (low
   temperature) is now known to disagree: pack `7823ADD5D8C4` reports **60**
   for it, which is neither +60 °C nor −60 °C as a low-temperature limit. It
   is more likely 6.0 °C at scale 10, or an offset encoding. The firmware
   takes a signed −100..0 and does the two's complement itself, so the write
   path is ready, but the field stays unsendable until the BMS app and a
   read-back agree on one interpretation.
2. **`0x08` is encoded backwards from everything else.** Auto-balance uses
   `0x0002` for on and `0x0001` for off, while `0x07`, `0x0C`, `0x0D` and
   `0x15` all use `0x0001` for on. `lib/pack-config.ts` keeps the inversion.

### How a setpoint write is verified

The BMS does not answer a write. It also drops a value it considers out of its
own range **silently**, which is indistinguishable from success until it
broadcasts its configuration again. So an acknowledgement from the gateway only
proves the frames left the gateway, and the request goes to `verifying` rather
than `applied`.

From there ingest watches `bms_setpoints_raw` on every reading from that pack:

- every expected field reports the value that was sent → `applied`
- a mismatch → **nothing yet**, because the pack may still be broadcasting the
  old value from before the write. A refusal is declared only once the pack
  has reported `CONFIG_VERIFY_READINGS` (2) times and still disagrees —
  elapsed time is not evidence. A pack reporting once a minute cannot
  disprove anything inside a thirty-second window, and judging it on the
  clock made the same command pass or fail depending on where it landed in
  the reporting cycle, then blame the BMS for a latched protection that was
  never there
- still mismatched after `CONFIG_VERIFY_TIMEOUT_S` (120 s) → `rejected`, naming
  each field and the raw count it is still reporting ("the BMS is still
  reporting `over_discharge_protection=290 not 310`. It did not take the
  value — most likely out of its own range, which it refuses without saying
  so")
- the pack never broadcast those fields at all → `timeout`

A field the BMS does not broadcast cannot be verified this way
(`isVerifiable` in `lib/bms-setpoints.ts`); those finish on the gateway's
acknowledgement, as the gateway's own settings do.

### Channel control

**Where the state is shown.** The dashboard's **Relays** tile reports the
charge and discharge MOSFETs separately — "Both on", "Charge only",
"Discharge only" or "Both off" — from `mos_status`, with the per-relay detail
on the second line. It sits next to Current deliberately: 0.0 A means
something quite different depending on whether the relays are open, and
before this tile existed an isolated pack and an idle one looked identical.
Anything but both-on is styled as a warning, not a fault — a bench pack is
legitimately open, and a BMS opens a side on purpose when protecting itself.

`mos_status` is parsed from the telemetry payload alongside the readings, so
it is live, not a periodic configuration read. A pack that reports no usable
value falls back to the coarser `channelClosed` bit, and one that reports
neither shows "—" rather than "Open" — the dashboard should not assert a
state it was never told. See `relayView` in `lib/format.ts`.

**The bit mapping is inferred, and the inferred half is worth re-checking.**
That 3 means closed and 0 means open is certain: all five packs agreed on
20 December 2026 with no exceptions. Which *single* bit is which rests on one
observation — `testing120` read 1 on 13 December with its channel open, half
an hour into a charge with its top cell nearing the over-charge threshold,
and a charge-side trip leaves discharge enabled. That makes bit 0 discharge,
agreeing with the protocol document's "0x01 DischargeMOS". The document's
"0x10 chargeMOS" cannot be right — both-on would then read 17, and no pack
has ever reported 17 or 16. Treat it as a typo for 0x02. The next real
charge-side trip confirms or refutes this in one reading.

Opening and closing the pack's channel is a control action, not a setting, and
is handled separately (`lib/pack-control.ts`, the Channel control section on
/settings), with its own topic, its own ACL entry, an expiry, an interlock and
a confirmation step.

**The protocol has one channel command, not two.** `0x07` switches the channel
as a whole; there is no separate charge-relay and discharge-relay command,
even though the BMS reports the two MOS states separately (group 81, byte 8)
and logs "damaged charging relay" and "damaged discharge relay" as distinct
faults. Separate control would need the vendor to confirm an undocumented
command or another bus.

What makes it different from a setting:

| | Why |
|---|---|
| Its own topic `.../control/set` and ACL entry | Permission to configure a pack and permission to open its contactor can be separated — remove two lines from the ACL to keep one without the other |
| `expires_at` in the payload | The broker keeps queued messages for an offline device (persistence on, 14-day session expiry). **The firmware must ignore a command past its expiry** — otherwise a command sent and forgotten fires when the pack reconnects |
| Interlock before publishing | The channel is not opened above `CONTROL_MAX_CURRENT_A` (5 A). Breaking a contactor under load arcs and can weld the contacts. Checked on the server against the pack's last reading, never in the browser |
| Refuses on stale telemetry | Without a recent reading the pack's state is unknown, and switching blind is worse than not switching |
| Confirmation in the dashboard | Neither button acts on a single click |

The payload on `emspl/a7f3c2/<slug>/control/set`:

```json
{ "action": "channel", "value": "off", "request_id": 42, "expires_at": 1795435000000 }
```

Acknowledgements come back on `.../control/ack` in the same shape as a
configuration ack, and like a setpoint write they are **not** the end of it.
The gateway can only say it put `0x07` on the bus. The BMS will not close a
channel while a protection is still latched, and it declines without saying
so — which is exactly the moment someone reaches for the button. So the
request goes to `verifying` and the pack's own `bms_status.channel_closed`
decides it: matching state within `CONTROL_VERIFY_TIMEOUT_S` (30 s) is
`applied`, and anything else is `rejected` saying the channel did not move.

Three guards sit in front of that, in order:

| Where | What |
|---|---|
| Dashboard | Two clicks. The first arms one direction, the second sends; anything else cancels |
| Server | The interlock — not opened above `CONTROL_MAX_CURRENT_A` (5 A), nothing switched on telemetry older than two minutes. Checked before anything is published, never in the browser |
| Gateway | A command past `expires_at` is dropped, and a board whose clock is not synchronised refuses outright rather than assuming a queued command is fresh |

That last one is the one that is easy to get wrong. The broker keeps queued
messages for an offline pack, so without an expiry check a command sent and
forgotten fires when the board reconnects — possibly days later, possibly
under load. And a board with no clock cannot tell a stale command from a
fresh one, so it must refuse rather than guess: `src/controlManager.cpp`.

Set **`bms_power_on_default`** (`0x0C`) to match whatever you decide: a channel
opened remotely closes again on the next power cycle unless that says
otherwise. The two belong together.

### What the firmware must publish

There is no acknowledgement frame in the configuration payload spec, so this
is the contract. On `emspl/a7f3c2/<slug>/config/ack`:

```json
{
  "device_id": "EM_PACK_57S_01",
  "request_id": 42,
  "status": "accepted",
  "applied": { "telemetry_interval_ms": 30000 },
  "error": null
}
```

- `status` is `accepted` or `rejected`. `result`/`state` and a boolean
  `ok`/`accepted`/`success` are accepted too.
- `error` is shown to the user verbatim on a rejection — make it specific.
- **`request_id` is not sent today** (the payload spec has no field for it, so
  ingest does not add one). Without it an acknowledgement is matched to the
  oldest outstanding request for that device, which is ambiguous with two in
  flight. Ingest only allows one open request per pack because of this. Echoing
  a `request_id` back is a small firmware change that removes the limitation.

### Status

| Status | Meaning |
|---|---|
| `pending` | Accepted by the server, not yet published |
| `sent` | The broker accepted the publish — **not** proof the device applied it |
| `downloading` | OTA only: the pack is pulling the image over HTTPS |
| `restarting` | Acknowledged; waiting for the pack to come back |
| `verifying` | BMS setpoint only: the frames are on CAN, waiting for the pack to broadcast the new values back |
| `applied` | Acknowledged, and for a restart telemetry has resumed or the BMS has confirmed the value |
| `rejected` | The device refused it, or the BMS silently dropped the value, with the reason |
| `timeout` | No acknowledgement, it never came back after a restart, or it never broadcast the setpoint |
| `cancelled` | Someone stopped waiting. Note what this does **not** mean: a command already delivered is still acted on, and an OTA already downloading still flashes |
| `failed` | The publish itself did not get through (usually the ACL) |

History is in `config_requests`:

```sql
select id, device_id, requested, status, requested_by, error
  from config_requests order by requested_at desc limit 10;
```

Commands are published at **QoS 1 with retain off**. A retained configuration
would be redelivered and reapplied every time a device reconnected.

### Broker access

`deploy/mosquitto/acl` grants `bms-ingest` write on `+/config/set`,
`+/control/set` and `+/ota/command`, and read on the three the device answers
on; the device account is the mirror of that. Ingest is the only client
permitted to write those three, which is what stops anything else
reconfiguring, switching or reflashing a pack. They are separate entries so
the three permissions can be separated later. After changing the ACL:

```bash
docker compose restart mosquitto
```

A `failed` request with "not authorized", or `broker refused subscription` in
the ingest log, means the ACL was not picked up.

### Testing it

```bash
# from the droplet, pretending to be a pack
docker compose exec mosquitto mosquitto_sub -u bms-ingest -P "$MQTT_PASSWORD" \
  -t 'emspl/a7f3c2/+/config/set' -v
```

Send a change from /settings and the payload appears. To answer it:

```bash
docker compose exec mosquitto mosquitto_pub -u emspl-device -P '<device password>' \
  -t 'emspl/a7f3c2/pack1/config/ack' \
  -m '{"device_id":"EM_PACK_57S_01","status":"accepted"}'
```

The page moves to Applied within a couple of seconds.

### Not included

- **TLS.** The broker listens on plain 1883. Worth adding before configuration
  commands travel over untrusted networks.
- **Per-user identity.** `requested_by` comes from the basic-auth username in
  front of the dashboard, so today every row says `admin`. Real attribution
  needs app logins (TODO 3).
- **BMS setpoints and channel control.** The 192S protocol does accept these
  (`0x01`/`0x02`/`0x05`/`0x06` and `0x07` on CAN id `0xF4`), but the gateway
  firmware does not expose them over MQTT yet. `lib/pack-config.ts` is where
  they are added once it does.

## Firmware updates (OTA)

**/firmware** (linked from the settings header) uploads a build and installs it
on one pack. The image is not sent over MQTT: the pack is told where to fetch
it and what it must hash to, and downloads it itself.

```
browser ──► /api/firmware  upload, hashed and stored as <sha256>.bin
browser ──► /api/ota ──► ingest ──MQTT──► emspl/a7f3c2/<slug>/ota/command
                                 ◄──MQTT─ emspl/a7f3c2/<slug>/ota/status
pack    ──HTTPS──► https://<SITE_ADDRESS>/firmware/<sha256>.bin
```

The command is exactly what the firmware checks for:

```json
{
  "target_uid": "AABBCCDDEEFF",
  "version": "1.1.0",
  "url": "https://bms.example.com/firmware/<64 hex>.bin",
  "sha256": "<64 hex>"
}
```

### How an update is verified

The file name **is** its SHA-256, computed from the bytes as uploaded. The same
hash goes in the command, so the dashboard cannot serve one file and promise
another. The pack hashes what it actually wrote to flash and refuses to boot a
mismatch, and the upload is rejected here if it does not start with `0xE9` (an
ESP32 image) or will not fit the 1.9 MB OTA partition — which catches the
`.elf` or the wrong `firmware.bin` before a pack erases a partition for it.

Nothing is "applied" until the pack comes back **reporting the version that was
sent**. A build that fails its own check on boot rolls back to the previous one
and publishes again as if nothing happened; comparing `firmware_version` is the
only thing that tells those two apart, and a rollback is reported as `failed`.

### Serving the image

Images live in a Docker volume (`firmware`), written by `web` and served by
Caddy from `/firmware/*.bin` **outside basic auth** — the ESP32 cannot send
credentials. Only `<64 hex>.bin` is ever written there, so a name has to be an
image's own hash to exist at all: the URL is the capability. There is no
listing, and nothing else is served from that path.

`SITE_ADDRESS` is passed to **ingest** as well as Caddy, because ingest is what
puts the URL in the command. The device requires `https://` and at most 255
characters, so an internal address will not do.

### Before the first update

Two things on the firmware side, neither of which the server can do:

1. **`include/otaCredentials.h` is empty.** `OTA_ROOT_CA_CERT` has no
   certificate in it, and `otaService.cpp` refuses every update while that is
   true — it publishes `rejected` with "OTA root CA is not configured", which
   this page shows verbatim. Paste in the PEM root CA for the dashboard's
   certificate (Let's Encrypt: ISRG Root X1) and flash once over USB.
2. **The first update per board must go on over USB.** A board running a build
   that does not send `device_uid` cannot be addressed by `target_uid`, so it
   cannot be reached over the air at all.

Also worth knowing: downloads are **Wi-Fi only** in this firmware release. A
pack on the cellular backup keeps the command and waits for Wi-Fi.

### Timings

A download is minutes, not seconds, and the pack stops publishing for the whole
of it — the download blocks the firmware's main loop and the restart follows.
Ingest tells the alert engine to expect that silence, so no "pack offline"
message goes to WhatsApp for an update in progress. If the update fails, normal
alerting resumes within a minute.

| Setting | Default | What it covers |
|---|---|---|
| `CONFIG_ACK_TIMEOUT_S` | 20 | Waiting for the first word from the device |
| `CONFIG_VERIFY_TIMEOUT_S` | 120 | Waiting for the BMS to broadcast a setpoint back |
| `OTA_DOWNLOAD_TIMEOUT_MIN` | 15 | The download itself |
| `OTA_RESTART_GRACE_MIN` | 5 | Reboot, reconnect, clock sync |

A malformed command is the one case with no reply at all: the firmware only
writes the reason to its own console. The request then ends as `timeout`, and
says so.

## API

| Route | Returns |
|---|---|
| `GET /api/firmware` | Uploaded images and recent rollouts |
| `POST /api/firmware` | Stores an image (multipart: `image`, `version`, `notes`) |
| `POST /api/ota` | Starts an update: `{device_id, firmware_id}` |
| `GET /firmware/<sha256>.bin` | The image itself, for a device (no auth) |
| `GET /api/status` | Ingest (broker link, message counters, rejections, write buffer), database health and size |
| `GET /api/alerts?limit=&pack=` | Alert history with the cause analysis, plus what is raised right now |
| `GET /api/alerts/:id` | One alert and its full report |
| `GET /api/config` | Configurable packs and the recent request history |
| `POST /api/config` | Send settings to a pack (proxied to ingest, which owns the broker connection) |
| `GET /api/packs` | Every enabled pack that has sent data, with summary figures |
| `GET /api/packs/:id` | Latest full reading for one pack |
| `GET /api/packs/:id/recent?limit=360` | The last N raw readings, for the live charts |
| `GET /api/packs/:id/history?from=&to=` | Chart points for any range (epoch ms or ISO 8601; default last 24 h) |

`/history` returns at most ~800 points whatever the range:

| Range | Source |
|---|---|
| up to ~1 h | every raw reading |
| up to 3 days | raw readings averaged into 30 s – 5 min buckets, with min/max |
| up to ~2 years | hourly roll-up, re-bucketed |
| longer | daily roll-up |

The response says which (`source`, `bucketS`). The dashboard's range buttons
use it; `/?range=7d` opens a range directly.

## Payload

The device's JSON, schema 4:

```json
{
  "device_id": "EM_PACK_16S_03",
  "schema": 4,
  "unix_timestamp": 1790501119,
  "system_status": "ONLINE",
  "telemetry": {
    "total_voltage_v": 52.7, "total_current_a": 6.1, "soc_percent": 94.8,
    "remaining_capacity_ah": 9.4, "host_temp_c": 0,
    "cell_voltages_v": [3.299, 3.3, "...", 0, 0],
    "module_temps_c": [29.2, 28.7, 0, 0]
  },
  "alarms": { "over_current": false, "over_discharge": false,
              "over_charge": false, "over_temperature": false,
              "cell_string_error": false }
}
```

- The series count is detected from the data: trailing zero cells are padding.
  A zero *inside* the string is flagged as a sense-lead fault.
- Temperature channels reading exactly 0 are treated as not fitted.
- Cells are stored as whole millivolts (the device sends 3 decimals, so
  nothing is lost). A cell above 10 V or more than 256 cells rejects the
  message.
- Optional fields for the next firmware: `time_ok` (clock is NTP-synced),
  `replay` (sent from the offline buffer), `seq` (per-boot counter).

**Current sign: positive is charge, negative is discharge.** Everything
downstream depends on it — `power` is `voltage * current`, the
charging/idle/discharging label, and several of the diagnoses.

Bit 7 of the BMS status word is documented only as "Current polarity"
(Table 1 of the 192S CAN protocol), and the document never says which
polarity the set bit means. Firmware up to **1.3.3 guessed wrong** and
published charge as negative. It was caught on 13 December 2026, when the
60S pack charged from 192 V to 202 V over five hours while the dashboard
reported a negative current throughout.

**1.3.4** reads the bit correctly and publishes **schema 3**. Payloads on
schema 2 or below have their sign negated on the way in (`signedCurrent` in
`lib/telemetry.ts`), so a board on old firmware — one reflashed to an older
image, or returned from a shelf — still reads correctly without an update.
Do not remove that normalisation on the grounds that the fleet is current.

**History was not rewritten.** Readings stored before the fix still have the
old sign. `db/migrations/011_current_polarity.sql` records the cutoff in the
`data_notes` table rather than correcting the rows, so a chart spanning that
moment flips sign partway and the reason is on record.

The first version of that migration did `update readings set current =
-current, power = -power`, and it failed on the droplet:

```
migration 011_current_polarity.sql failed: tuple decompression limit exceeded by operation
```

`readings` has compressed chunks. Any DML touching them decompresses tuples
first, TimescaleDB caps that per transaction, and every migration here runs
inside one. Raising the cap would decompress the entire history into row
storage in a single transaction on a 1 vCPU / 1 GB droplet — the failed
attempt already cost several minutes of downtime, because `web` waits on
`ingest` being healthy and `ingest` applies the migrations.

To correct the history, if it is ever worth it:

1. Check free disk first. Decompressed, the rows are several times larger.
2. Work one chunk at a time, outside any transaction, from
   `show_chunks('readings')`.
3. Per chunk: `decompress_chunk()`, run the negation restricted to that
   chunk, then `compress_chunk()` before moving to the next.
4. Afterwards refresh both continuous aggregates — their min/max columns
   swap places under negation, so they must be recomputed, not patched:

```sql
CALL refresh_continuous_aggregate('readings_1h', NULL, NULL);
CALL refresh_continuous_aggregate('readings_1d', NULL, NULL);
```

None of that belongs in a migration, and none of it is needed for the
dashboard to be correct from the cutoff onwards.

**State of charge: the BMS sends whole percent.** 87 means 87%. The gateway
multiplied it by 0.1 anyway, so every pack reported a tenth of its real
charge from the start of the project until 17 December 2026.

It surfaced from two packs at once. `jalgav2` was holding 52.6 Ah of a
60.0 Ah pack and reporting **8.7%**; `testing120` was resting at
3.34–3.35 V per cell — full for LFP — with its remaining capacity equal to
its rated capacity, and reporting **10%**. A full pack reading exactly 10%
is a factor of ten, not calibration drift.

**1.3.5** drops the scale and publishes **schema 4**. Anything on schema 3
or below is multiplied by 10 on the way in (`correctedSoc` in
`lib/telemetry.ts`). The corrected value is deliberately **not clamped to
100** — a pack reporting 103% is saying something about its calibration, and
hiding that behind a clamp is how this bug survived as long as it did.

Only state of charge was wrong. `remaining_capacity_ah` and `pack_capacity`
use the same `0.1` in firmware and are both correct — they are where the
60.0 Ah figure above comes from. Don't "fix" them to match.

As with the current sign, the stored history was not rewritten, for the same
compressed-chunk reason; `db/migrations/012_soc_scale.sql` records the
cutoff in `data_notes`. Multiply any older `soc` by 10 to read it.

The lesson both of these share: `canService.h` carried
`// verify against BMS display` on both scales for months and nobody did. If
a scale in that file has a comment like that on it, it is unverified, and
the pack's own LCD settles it in seconds.

**Time.** Readings are filed under **arrival time** unless the firmware sends
`time_ok: true` and the device clock is plausible. Then device time is used,
which keeps replayed readings in the right place. Both times are always
stored. The current firmware's clock is 3.7 h behind, so today everything
uses arrival time and the dashboard shows the skew.

## No data showing?

The dashboard's empty state names the cause. The usual ones:

| Symptom | Cause |
|---|---|
| "Cannot reach the database" | `docker compose up -d db` |
| "The ingest service is not running" | `npm run ingest:dev`, or `docker compose up -d` |
| "Not connected to the MQTT broker", error `ENOTFOUND` | DNS. Some mobile carriers' DNS won't resolve the broker's hostname. Set DNS to `1.1.1.1` for that network, then restart ingest. Test with `nslookup 159-89-160-225.sslip.io` |
| "Not connected to the MQTT broker", `Not authorized` | Wrong `MQTT_USERNAME` / `MQTT_PASSWORD`; see [Broker accounts](#broker-accounts) |
| "Messages are arriving but all were rejected" | The `device_id` is not an enabled pack: add it to `ALLOWED_DEVICES`. The rejected ids are listed in `/api/status` under `ingest.packs.unknown` |
| Connected, nothing arriving | Device off, wrong login, or publishing to a different topic (the broker silently drops publishes the ACL doesn't allow). `docker compose logs mosquitto` on the droplet shows each device connecting |

`curl -s localhost:3100/api/status` shows the raw counters.

## Layout

```
ingest/main.ts            MQTT subscriber, validation, /status endpoint
ingest/writer.ts          batched inserts (once per second), buffer while the DB is down
ingest/packs.ts           packs table as allowlist, cached
ingest/alerts.ts          alert rules: when to raise and clear (pure, tested)
lib/diagnose.ts           24 h cause analysis: rules per condition (pure, tested)
lib/condition-label.ts    human names for conditions, shared by ingest and web
ingest/diagnose-data.ts   the SQL that gathers the 24 h window
lib/alerts-data.ts        alert history queries for the dashboard
app/alerts/               the alerts page and its full reports
ingest/notifier.ts        alerts -> WhatsApp queue, alert_active / alert_log
ingest/whatsapp.ts        Meta WhatsApp Cloud API template sender
ingest/commands.ts        remote configuration: publish, match acks, timeouts
lib/pack-config.ts        what may be set and within what bounds (shared)
lib/pack-control.ts       channel control: expiry, interlock, one command only
lib/config-data.ts        configuration queries for the dashboard
app/settings/             the settings page
db/migrations/*.sql       schema: hypertable, roll-ups, compression, retention
db/migrate.ts             migration runner (ingest runs it at startup)
lib/telemetry.ts          payload -> Reading, shared by ingest and web
lib/data.ts               database queries for the API routes
lib/ingest-status.ts      status types shared by ingest and web
app/api/...               route handlers
components/Dashboard.tsx  the page
components/CellBars.tsx   per-cell voltage bars
components/Sparkline.tsx  trend charts (plain SVG, min/max band)
docker/                   Dockerfiles for web and ingest
docker-compose.yml        db + ingest + web, memory caps match the 1 GB droplet
tests/                    node:test unit tests
```

### Devices whose readings are being discarded

A board can publish perfectly valid telemetry and have every message thrown
away, and until this check existed that state was invisible. A refused
device has no pack row, so it appears in no pack list, raises no alert and
triggers no offline banner — the only trace was a counter in
`/api/status`, which nobody reads when a board "isn't connecting".

On 22 December 2026 `BMS_CC67AAD5D8C4` published every five seconds for
ninety minutes while its `packs` row sat at `enabled = false`. The search
went to Wi-Fi, SSID capitalisation, NVS and firmware before anyone looked
at the counter that had been counting the whole time.

The dashboard now shows a banner for any device in
`status.ingest.packs.unknown`, above the pack list and outside the
pack-selected branch, so it is visible even when there are no packs at
all — which is the first-install case where it matters most. Each line
names the device, how many readings have been discarded, how long it has
been happening, and which of three fixes it needs:

| `reason` | What it means | Fix |
| --- | --- | --- |
| `disabled` | a `packs` row exists with `enabled = false` | `update packs set enabled = true where id = …` |
| `unregistered` | no row, and `AUTO_REGISTER_DEVICES` is off | insert the row, or set the env var |
| `registerFailed` | auto-register is on and the insert keeps failing | a database fault — read the ingest log |

The reason is refreshed on every refusal rather than kept from the first
sighting, so a row that is enabled and then disabled again reads as what is
true now. `firstSeen` is kept, because the duration is what distinguishes a
standing fault from a board that came up two seconds ago.

### Why "Pack back online" used to arrive while the dashboard said offline

The offline and bms:silent alerts are mutually exclusive — one silent pack,
one message. Which one you get depends on whether the gateway is still
checking in. That choice used to be re-made on every tick, so a gateway
that flapped rewrote the situation each minute:

```
21:39  gateway quiet, no readings        offline raised
21:40  gateway heartbeat returns         offline CLEARED - "Data resumed"
21:40  gateway up, readings still stale  bms:silent raised
21:41  gateway heartbeat goes stale      offline raised again
21:42                                    bms:silent cleared
```

Four messages for one event, and no telemetry arrived during any of it.
The pack had sent nothing since 21:29 and sent nothing for another twenty
minutes. The dashboard, which keys off actual readings, said offline the
whole time and was right.

The choice is now made once, when the alert is first raised, and latched
until a reading arrives. Only `observe()` moves `lastSeen`, so only a
reading can end either alert, and "resumed" means resumed. The wording
still follows the gateway — if it disappears mid-episode the detail says
so — but without a second round of messages.

Clear messages also used to quote the last stored reading as "Now:",
whatever its age. On 29 December one reported "Now: 189.4 V, 0.0 A, SOC
100%, cells 3.318-3.327 V" about a pack that had been silent for thirteen
minutes. Figures older than `bmsSilentMs` are now replaced with the time
of the last reading.

### A restart is not a pack coming back

`lastSeen` lives in memory and does not survive an ingest restart, so after
a boot `silentFor` is measured from `startedAt` and reads about zero for
every pack at once. Anything that treats that as "recently seen" will clear
the whole fleet's alerts on every restart.

That is what happened on 30 December. Ingest was restarting roughly every
49 minutes, and each restart produced:

```
13:57  ingest restarts    8 packs "back online"
14:07                     8 packs "offline"
```

Sixteen messages an hour about packs whose state never changed — while the
fleet was in fact entirely dark and sending nothing at all.

Two guards keep this out, and both are needed:

- `silent` includes `this.restored.has(key)`, so an alert restored from the
  database stays raised until the pack actually sends something.
- `fresh` requires `seen !== undefined`, not just a small `silentFor`.
  Nothing heard since boot is the opposite of fresh.

The `offlineMs` threshold still gives a quiet grace period at a genuine
cold start, so a pack that simply has not reported yet is not announced
offline the moment the server comes up.

### Node does not know about mem_limit

On 30 December ingest was being killed and restarted every 49 minutes.
It was not a crash and not the host running out of memory:

```
oom-kill: constraint=CONSTRAINT_MEMCG ... task=MainThread
Memory cgroup out of memory: Killed process  anon-rss: 145,784 kB
07:34:30 -> 08:23:38 UTC, 49 min 8 s apart
```

`CONSTRAINT_MEMCG` is the container's own cgroup limit, 150 MiB. The host
had 300 MB free throughout. `docker inspect` reported `exit=0` and
`oom=false`, because the process takes SIGTERM and shuts down cleanly, so
nothing in Docker's own output pointed at memory.

V8 sizes its heap from the host's memory, not from the container's
`mem_limit`. On this droplet that means Node believes it has most of
961 MB to play with and feels no pressure to collect at 140 MB, while the
cgroup kills it at 150 MiB. `NODE_OPTIONS=--max-old-space-size` on both
Node services tells it the real ceiling.

The visible symptom was alert spam: each restart cleared every pack's
offline alert and re-raised it ten minutes later, which arrived as eight
packs going offline and coming back twice an hour.

All the `mem_limit` values total 930 MiB against 961 MiB of RAM, so
raising a cap means taking it from another service. If ingest starts
failing with heap exhaustion rather than being killed, that is a genuine
leak and should be investigated rather than tuned around.
