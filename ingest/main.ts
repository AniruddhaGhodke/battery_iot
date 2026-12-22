/**
 * Ingest worker: the only process that talks to the MQTT broker.
 *
 *   broker ──► validate + parse ──► Writer (batched inserts) ──► Postgres
 *
 * Every accepted reading also goes to the alert engine (notifier.ts), which
 * sends WhatsApp messages for alarms, silent packs and outages.
 *
 * It is also the only process that publishes: remote configuration arrives
 * over HTTP from the web container and goes out on the config topic
 * (commands.ts), so the broker password never leaves this container.
 *
 * Also serves GET /status and /health on STATUS_PORT. In Docker that port
 * is only reachable from the web container, never published.
 *
 * Run: `npm run ingest:dev` (watch mode) or `node ingest/main.ts`.
 */

import http from "node:http";
import mqtt from "mqtt";
import postgres from "postgres";
import { migrate } from "../db/migrate.ts";
import type { IngestStatus } from "../lib/ingest-status.ts";
import { parseReading, PayloadError, type Reading } from "../lib/telemetry.ts";
import { ConfigError, ConfigManager, subscriptionFor } from "./commands.ts";
import { config } from "./config.ts";
import { diagnose } from "../lib/diagnose.ts";
import { gatherWindow } from "./diagnose-data.ts";
import { type DiagnoseFn, Notifier, sendTestAlert } from "./notifier.ts";
import { PackRegistry } from "./packs.ts";
import { Writer } from "./writer.ts";

// `node ingest.mjs --test-alert` (in the container) or `npm run alert:test`:
// send one WhatsApp test message and exit, without touching MQTT.
if (process.argv.includes("--test-alert")) {
  process.exit((await sendTestAlert(config.alerts)) ? 0 : 1);
}

const PACK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

const startedAt = Date.now();
const mqttStats: IngestStatus["mqtt"] = {
  connected: false,
  broker: config.mqttUrl,
  topic: config.mqttTopic,
  clientId: config.mqttClientId,
  connects: 0,
  disconnects: 0,
  lastError: null,
  lastMessageAt: null,
};
const msgStats: IngestStatus["messages"] = {
  received: 0,
  accepted: 0,
  rejected: { tooLarge: 0, notJson: 0, noDeviceId: 0, notAllowed: 0, badPayload: 0 },
  lastRejection: null,
};

const sql = postgres(config.databaseUrl, {
  max: 3,
  idle_timeout: 60,
  onnotice: () => {},
});

async function waitForDatabase() {
  for (let attempt = 1; ; attempt++) {
    try {
      const applied = await migrate(sql);
      if (applied.length) console.log(`[db] applied migrations: ${applied.join(", ")}`);
      return;
    } catch (e) {
      const msg = (e as Error).message;
      if (msg.startsWith("migration ")) throw e; // a broken migration won't fix itself
      const wait = Math.min(attempt * 2, 15);
      console.warn(`[db] not reachable (${msg}), retrying in ${wait} s`);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
}

await waitForDatabase();

const packs = new PackRegistry(sql, config.autoRegister);
await packs.start(config.allowedDevices);

const writer = new Writer(sql, {
  intervalMs: config.flushIntervalMs,
  maxRows: config.flushMaxRows,
  bufferMax: config.bufferMaxRows,
});
writer.start();

/** 24 h cause analysis for a raised battery alert (lib/diagnose.ts). */
const diagnoseAlert: DiagnoseFn = async (condition, deviceId) => {
  const id = packs.lookup(deviceId);
  if (typeof id !== "number") return null;
  const window = await gatherWindow(sql, id, deviceId, condition, config.alerts.spreadMv);
  return diagnose(condition, window);
};

const notifier = new Notifier(sql, config.alerts, undefined, diagnoseAlert);
await notifier.start();
const alertTimer = setInterval(() => {
  configs?.tick();
  notifier.tick(packs.enabledDevices(), {
    mqttConnected: mqttStats.connected,
    mqttError: mqttStats.lastError,
    // Only an outage while readings pile up; a single bad row also sets lastError.
    dbError: writer.stats.buffered > 0 ? writer.stats.lastError : null,
    buffered: writer.stats.buffered,
  });
}, 5_000);

// Where the pack's own segment sits in the telemetry topic, e.g. index 2 in
// emspl/a7f3c2/+/data. Used to learn which topic each device publishes on.
const SLUG_INDEX = config.mqttTopic.split("/").indexOf("+");
const ACK_SUBSCRIPTION = subscriptionFor(config.remoteConfig.ackTopic);
const CONTROL_ACK_SUBSCRIPTION = subscriptionFor(config.remoteConfig.controlAckTopic);
const OTA_STATUS_SUBSCRIPTION = subscriptionFor(config.remoteConfig.otaStatusTopic);
const GATEWAY_STATUS_SUBSCRIPTION = subscriptionFor(config.remoteConfig.gatewayStatusTopic);
const SUBSCRIPTIONS = [
  config.mqttTopic,
  ACK_SUBSCRIPTION,
  CONTROL_ACK_SUBSCRIPTION,
  OTA_STATUS_SUBSCRIPTION,
  GATEWAY_STATUS_SUBSCRIPTION,
];

/** Does this topic match a "prefix{slug}suffix" template? */
function matchesTemplate(template: string, topic: string): boolean {
  const [prefix, suffix = ""] = template.split("{slug}");
  return topic.startsWith(prefix) && topic.endsWith(suffix) && topic.length > prefix.length + suffix.length;
}

/** An acknowledgement topic rather than telemetry. */
function isAckTopic(topic: string): boolean {
  return (
    matchesTemplate(config.remoteConfig.ackTopic, topic) ||
    matchesTemplate(config.remoteConfig.controlAckTopic, topic)
  );
}

/** A firmware-update progress topic. */
function isOtaStatusTopic(topic: string): boolean {
  return matchesTemplate(config.remoteConfig.otaStatusTopic, topic);
}

/**
 * The gateway talking about itself.
 *
 * Checked before the OTA topic would be, because "…/ota/status" also ends
 * in "status" and the gateway template is the looser of the two.
 */
function isGatewayStatusTopic(topic: string): boolean {
  return (
    !isOtaStatusTopic(topic) && matchesTemplate(config.remoteConfig.gatewayStatusTopic, topic)
  );
}

let configs: ConfigManager | undefined;

/** Last known gateway state per pack, so only changes are logged. */
const gatewayUp = new Map<string, boolean>();

/**
 * A gateway's own report, which arrives whether or not the BMS is talking.
 *
 * This is the whole point of the topic: a board with its BMS switched off
 * and a board that has fallen off the network both send no telemetry. One
 * needs nobody, the other needs an engineer, and before this there was no
 * way to tell them apart without reading broker logs.
 *
 * The payload is the gateway's claim about itself, so it is trusted only
 * for what it is: evidence the board is powered and connected. It is
 * never used as evidence about the battery.
 */
function handleGatewayStatus(doc: unknown) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return;
  const d = doc as Record<string, unknown>;
  const uid = typeof d.device_uid === "string" ? d.device_uid.toUpperCase() : null;
  const deviceId = typeof d.device_id === "string" ? d.device_id : null;
  const byUid = uid ? packs.resolveUid(uid) : null;
  const name = byUid?.deviceId ?? (deviceId && packs.resolve(deviceId) ? deviceId : null);
  if (!name) return;

  // A last will, published by the broker on our behalf when the board
  // dropped. It says the gateway is gone, which is the opposite of the
  // heartbeat and must not be read as one.
  const up = d.gateway !== "down";

  // Logged on a change only. These arrive every 30 s per pack, and a line
  // each would bury everything else in the container log — but a gateway
  // appearing, vanishing or changing link is worth a line, and without
  // one there is no way to watch this working.
  const was = gatewayUp.get(name);
  if (was !== up) {
    gatewayUp.set(name, up);
    const how = up
      ? `up on ${d.link ?? "an unknown link"}${d.ssid ? ` (${d.ssid})` : ""}, firmware ${
          d.firmware ?? "unknown"
        }, CAN ${
          d.can_init === false ? "not started" : "started"
        }${
          typeof d.can_recoveries === "number" && d.can_recoveries > 0
            ? `, recovered ${d.can_recoveries}x`
            : ""
        }${
          typeof d.can_reboots === "number" && d.can_reboots > 0
            ? `, rebooted for a silent bus ${d.can_reboots}x since install`
            : ""
        }`
      : "down (last will from the broker)";
    console.log(`[gateway] ${name} ${how}`);
  }

  notifier.observeGateway(name, up, Date.now(), {
    firmware: typeof d.firmware === "string" ? d.firmware : null,
    link: typeof d.link === "string" ? d.link : null,
    ssid: typeof d.ssid === "string" && d.ssid ? d.ssid : null,
    canInit: typeof d.can_init === "boolean" ? d.can_init : null,
    bmsAgeMs: typeof d.bms_age_ms === "number" ? d.bms_age_ms : null,
    canRecoveries: typeof d.can_recoveries === "number" ? d.can_recoveries : null,
    canReboots: typeof d.can_reboots === "number" ? d.can_reboots : null,
  });
}

// The pack's last reported current, for the control interlock: the channel is
// not opened while the pack is carrying load (lib/pack-control.ts).
const lastReading = new Map<string, { currentA: number | null; at: number }>();

// Last arrival-time ts per pack. When the broker delivers a queued backlog
// (after an ingest restart) many messages arrive in the same millisecond;
// without this they would collide on (pack_id, ts) and be dropped as
// duplicates. Device-time readings are left alone: there a collision really
// is a duplicate (QoS 1 redelivery).
const lastArrivalTs = new Map<number, number>();

function parse(doc: unknown, deviceId: string, topic: string, receivedAt: number): Reading | null {
  try {
    return parseReading(doc, deviceId, topic, receivedAt, config.clockToleranceS, config.cellSilentMv / 1000, config.cellImplausibleMv / 1000);
  } catch (e) {
    msgStats.rejected.badPayload++;
    msgStats.lastRejection = `${deviceId}: ${e instanceof PayloadError ? e.message : (e as Error).message}`;
    return null;
  }
}

function store(packId: number | null, reading: Reading) {
  if (packId === null) {
    msgStats.rejected.notAllowed++;
    return;
  }
  if (reading.ts === reading.receivedAt) {
    const prev = lastArrivalTs.get(packId) ?? 0;
    if (reading.ts <= prev) reading.ts = prev + 1;
    lastArrivalTs.set(packId, reading.ts);
  }
  writer.push(packId, reading);
  msgStats.accepted++;
  notifier.observe(reading);
  lastReading.set(reading.packId, { currentA: reading.current, at: Date.now() });
  packs.noteIdentity(reading.packId, reading.deviceUid, reading.firmwareVersion, reading.timeSynced);
  packs.noteSetpoints(reading.packId, reading.bmsSetpoints);
  if (SLUG_INDEX >= 0) {
    const slug = reading.topic.split("/")[SLUG_INDEX];
    if (slug) packs.noteTopic(reading.packId, slug);
  }
  configs?.onTelemetry(
    reading.packId,
    reading.firmwareVersion,
    reading.bmsSetpoints,
    reading.channelClosed,
  );
}

function handleMessage(topic: string, payload: Buffer) {
  const receivedAt = Date.now();
  msgStats.received++;
  mqttStats.lastMessageAt = receivedAt;

  if (payload.length > config.maxPayloadBytes) {
    msgStats.rejected.tooLarge++;
    return;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(payload.toString("utf8"));
  } catch {
    msgStats.rejected.notJson++;
    return;
  }
  // Configuration acknowledgements share the connection but are not readings.
  if (isAckTopic(topic)) {
    configs?.handleAck(topic, doc);
    return;
  }
  if (isOtaStatusTopic(topic)) {
    configs?.handleOtaStatus(topic, doc);
    return;
  }
  if (isGatewayStatusTopic(topic)) {
    handleGatewayStatus(doc);
    return;
  }
  const deviceId =
    doc && typeof doc === "object" && !Array.isArray(doc)
      ? (doc as Record<string, unknown>).device_id
      : undefined;
  if (typeof deviceId !== "string" || !PACK_ID.test(deviceId)) {
    msgStats.rejected.noDeviceId++;
    return;
  }

  // The hardware UID identifies the board; device_id is a label it can be
  // told to change. Resolve on the UID where the firmware sends one.
  const rawUid = (doc as Record<string, unknown>).device_uid;
  const uid = typeof rawUid === "string" && /^[0-9A-Fa-f]{12}$/.test(rawUid.trim())
    ? rawUid.trim().toUpperCase()
    : null;

  const id = packs.lookupByIdentity(deviceId, uid);
  if (id === null) {
    msgStats.rejected.notAllowed++;
    return;
  }
  const reading = parse(doc, deviceId, topic, receivedAt);
  if (!reading) return;
  if (id === undefined) {
    // New device, auto-register on: registered only now its payload is valid.
    void packs.register(deviceId).then((pid) => {
      // A failed insert is as silent as a disabled row, and looks identical
      // in the counters, so record it as its own reason rather than letting
      // it vanish into notAllowed.
      if (pid === null) packs.reject(deviceId, "registerFailed");
      else packs.clearRejected(deviceId);
      store(pid, reading);
    });
  } else {
    packs.clearRejected(deviceId);
    store(id, reading);
  }
}

const client = mqtt.connect(config.mqttUrl, {
  clientId: config.mqttClientId,
  username: config.mqttUsername,
  password: config.mqttPassword,
  // Persistent session: the broker queues QoS 1 messages while we restart.
  clean: false,
  reconnectPeriod: 4000,
  // Keep retrying after "Not authorized" too (mqtt.js gives up by default),
  // so a fixed broker login is picked up without restarting ingest.
  reconnectOnConnackError: true,
  connectTimeout: 10_000,
});

client.on("connect", (ack) => {
  mqttStats.connected = true;
  mqttStats.connects++;
  mqttStats.lastError = null;
  // With a resumed session the broker remembers the subscription, but
  // subscribing again is harmless and covers a changed MQTT_TOPIC.
  client.subscribe(SUBSCRIPTIONS, { qos: 1 }, (err, granted) => {
    if (err) mqttStats.lastError = `subscribe failed: ${err.message}`;
    else {
      const refused = granted?.filter((g) => g.qos === 128).map((g) => g.topic) ?? [];
      if (refused.length) {
        // Almost always the ACL: see README, "Remote configuration".
        mqttStats.lastError = `broker refused subscription to ${refused.join(", ")}`;
      }
    }
  });
  console.log(
    `[mqtt] connected to ${config.mqttUrl} as ${config.mqttClientId}` +
      `${ack.sessionPresent ? " (resumed session)" : ""}, subscribed to ${SUBSCRIPTIONS.join(", ")}`,
  );
});
client.on("close", () => {
  if (mqttStats.connected) mqttStats.disconnects++;
  mqttStats.connected = false;
});
client.on("error", (err) => {
  // ENOTFOUND here is almost always DNS - see README, "No data".
  mqttStats.lastError = err.message;
  console.warn(`[mqtt] ${err.message}`);
});
configs = new ConfigManager(sql, client, config.remoteConfig, {
  resolve: (deviceId) => packs.resolve(deviceId),
  expectSilence: (deviceId, until) => notifier.expectSilence(deviceId, until),
  settingsWritten: (deviceId) => notifier.noteOwnWrite(deviceId),
  latest: (deviceId) => {
    const r = lastReading.get(deviceId);
    return r ? { currentA: r.currentA, ageMs: Date.now() - r.at } : null;
  },
});
await configs.start();

client.on("message", handleMessage);

if (!config.allowedDevices.length && !config.autoRegister && packs.count === 0) {
  console.warn(
    "[packs] no packs enabled: set ALLOWED_DEVICES, or AUTO_REGISTER_DEVICES=true on a private broker",
  );
}

function status(): IngestStatus {
  return {
    startedAt,
    uptimeS: Math.round((Date.now() - startedAt) / 1000),
    mqtt: mqttStats,
    messages: msgStats,
    writer: writer.stats,
    packs: {
      enabled: packs.count,
      autoRegister: config.autoRegister,
      unknown: [...packs.unknown.entries()].map(([deviceId, u]) => ({ deviceId, ...u })),
      // What each gateway last said about itself. Visible on /status so
      // the firmware version and link of a pack whose BMS is off can be
      // read without a broker log, which is the whole point of the topic.
      gateways: packs
        .enabledDevices()
        .map((deviceId) => ({ deviceId, ...(notifier.gateway(deviceId) ?? {}) }))
        .filter((g) => "at" in g),
    },
    alerts: { ...notifier.stats, active: notifier.active() },
    config: {
      ...(configs?.stats ?? { submitted: 0, sent: 0, applied: 0, rejected: 0, timedOut: 0, failed: 0 }),
      open: (configs?.openRequests() ?? []).map((r) => ({
        id: r.id,
        deviceId: r.deviceId,
        status: r.status,
        requestedAt: r.requestedAt,
      })),
    },
  };
}

function json(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
}

const MAX_BODY = 16 * 1024;

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new ConfigError("request body too large", 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new ConfigError("body is not JSON", 400));
      }
    });
    req.on("error", reject);
  });
}

/**
 * POST /config — the only way into the broker from outside this container.
 * Reachable from the web container alone; never published (compose).
 */
async function postConfig(req: http.IncomingMessage, res: http.ServerResponse) {
  try {
    const body = (await readJson(req)) as Record<string, unknown>;
    const deviceId = typeof body.device_id === "string" ? body.device_id.trim() : "";
    if (!deviceId) throw new ConfigError("device_id is required", 400);
    if (!configs) throw new ConfigError("ingest is still starting up", 503);
    const by = typeof body.requested_by === "string" && body.requested_by.trim()
      ? body.requested_by.trim().slice(0, 100)
      : "unknown";
    const r = await configs.submit(deviceId, body.settings, by);
    json(res, 202, {
      id: r.id,
      device_id: r.deviceId,
      status: r.status,
      settings: r.settings,
      restarts: r.restarts,
    });
  } catch (e) {
    if (e instanceof ConfigError) json(res, e.status, { error: e.message, details: e.details });
    else {
      console.warn(`[config] request failed: ${(e as Error).message}`);
      json(res, 500, { error: (e as Error).message });
    }
  }
}

/** POST /control — switching the channel. Same route in, different guards. */
async function postControl(req: http.IncomingMessage, res: http.ServerResponse) {
  try {
    const body = (await readJson(req)) as Record<string, unknown>;
    const deviceId = typeof body.device_id === "string" ? body.device_id.trim() : "";
    if (!deviceId) throw new ConfigError("device_id is required", 400);
    if (!configs) throw new ConfigError("ingest is still starting up", 503);
    const by = typeof body.requested_by === "string" && body.requested_by.trim()
      ? body.requested_by.trim().slice(0, 100)
      : "unknown";
    const r = await configs.submitControl(deviceId, body.action, body.value, by);
    json(res, 202, { id: r.id, device_id: r.deviceId, status: r.status, kind: r.kind });
  } catch (e) {
    if (e instanceof ConfigError) json(res, e.status, { error: e.message, details: e.details });
    else {
      console.warn(`[control] request failed: ${(e as Error).message}`);
      json(res, 500, { error: (e as Error).message });
    }
  }
}

/** POST /cancel — stop waiting on an open request. */
async function postCancel(req: http.IncomingMessage, res: http.ServerResponse) {
  try {
    const body = (await readJson(req)) as Record<string, unknown>;
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) throw new ConfigError("id is required", 400);
    if (!configs) throw new ConfigError("ingest is still starting up", 503);
    const by =
      typeof body.requested_by === "string" && body.requested_by.trim()
        ? body.requested_by.trim().slice(0, 100)
        : "unknown";
    const r = await configs.cancel(id, by);
    json(res, 200, { id: r.id, device_id: r.deviceId, status: r.status });
  } catch (e) {
    if (e instanceof ConfigError) json(res, e.status, { error: e.message, details: e.details });
    else {
      console.warn(`[config] cancel failed: ${(e as Error).message}`);
      json(res, 500, { error: (e as Error).message });
    }
  }
}

/**
 * POST /ota — start a firmware update. The body names an uploaded image by
 * id; its version and hash are read here rather than taken from the caller,
 * so a rollout can only ever install a file the server actually has.
 */
async function postOta(req: http.IncomingMessage, res: http.ServerResponse) {
  try {
    const body = (await readJson(req)) as Record<string, unknown>;
    const deviceId = typeof body.device_id === "string" ? body.device_id.trim() : "";
    if (!deviceId) throw new ConfigError("device_id is required", 400);
    const firmwareId = Number(body.firmware_id);
    if (!Number.isInteger(firmwareId) || firmwareId <= 0) {
      throw new ConfigError("firmware_id is required", 400);
    }
    if (!configs) throw new ConfigError("ingest is still starting up", 503);
    const by =
      typeof body.requested_by === "string" && body.requested_by.trim()
        ? body.requested_by.trim().slice(0, 100)
        : "unknown";

    const rows = await sql<
      { id: string; version: string; sha256: string; bytes: string }[]
    >`select id, version, sha256, bytes from firmware_images where id = ${firmwareId}`;
    if (!rows.length) throw new ConfigError(`no firmware image with id ${firmwareId}`, 404);
    const image = {
      id: Number(rows[0].id),
      version: rows[0].version,
      sha256: rows[0].sha256,
      bytes: Number(rows[0].bytes),
      originalName: null,
      notes: null,
      uploadedBy: "",
      uploadedAt: 0,
    };

    const r = await configs.submitOta(deviceId, image, by);
    json(res, 202, {
      id: r.id,
      device_id: r.deviceId,
      status: r.status,
      kind: r.kind,
      version: r.firmware?.version ?? null,
    });
  } catch (e) {
    if (e instanceof ConfigError) json(res, e.status, { error: e.message, details: e.details });
    else {
      console.warn(`[ota] request failed: ${(e as Error).message}`);
      json(res, 500, { error: (e as Error).message });
    }
  }
}

const server = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/ota") {
    void postOta(req, res);
  } else if (req.method === "POST" && req.url === "/control") {
    void postControl(req, res);
  } else if (req.method === "POST" && req.url === "/config") {
    void postConfig(req, res);
  } else if (req.method === "POST" && req.url === "/cancel") {
    void postCancel(req, res);
  } else if (req.url === "/health") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  } else if (req.url === "/status") {
    json(res, 200, status());
  } else {
    res.writeHead(404).end();
  }
});
server.listen(config.statusPort, () => {
  console.log(`[ingest] status on :${config.statusPort}/status`);
});

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`[ingest] ${signal}: flushing ${writer.stats.buffered} buffered readings`);
  await new Promise<void>((r) => client.end(false, {}, () => r()));
  await writer.drain();
  clearInterval(alertTimer);
  // Let a message being sent finish, but don't outlive Docker's grace period.
  await Promise.race([notifier.idle(), new Promise((r) => setTimeout(r, 5_000))]);
  packs.stop();
  server.close();
  await sql.end({ timeout: 5 });
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
