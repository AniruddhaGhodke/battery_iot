/**
 * Remote configuration: sends settings to a pack and tracks what came back.
 *
 *   dashboard ──HTTP──► ingest ──MQTT──► emspl/<id>/<slug>/config/set
 *                          ◄──MQTT───── emspl/<id>/<slug>/config/ack
 *
 * Ingest is the only process with broker credentials, so the browser never
 * holds them. Requests and outcomes live in config_requests.
 *
 * Status moves pending → sent → (restarting) → applied | rejected | timeout,
 * or straight to failed if the publish itself does not get through. A setting
 * that restarts the device is only "applied" once telemetry comes back, since
 * an acknowledgement alone does not prove the pack came up again.
 *
 * Firmware updates go the same way on their own pair of topics, with one more
 * step — sent → downloading → restarting → applied — and a stricter finish:
 * the pack must come back reporting the version we sent. A board that boots
 * the new image, fails its own health check and rolls itself back comes up on
 * the old version, which looks identical to a successful update from the
 * outside. Checking the version is what tells the two apart.
 */

import type { Sql } from "postgres";
import type { MqttClient } from "mqtt";
import {
  bmsWrites,
  type ConfigKey,
  type ConfigSettings,
  FIELD_BY_KEY,
  redactSecrets,
  unwritableParameters,
  isFinal,
  RESTART_GRACE_MS,
  type RequestStatus,
  validateSettings,
} from "../lib/pack-config.ts";
import {
  type FirmwareImage,
  firmwareUrl,
  parseOtaStatus,
  urlError,
  versionError,
} from "../lib/firmware.ts";
import {
  isVerifiable,
  REPORTED_FOR_FIELD,
  type ReportedSetpoints,
  setpointFaults,
  type SetpointScales,
} from "../lib/bms-setpoints.ts";

/**
 * The scales the integrity check reads raw counts with. Taken from the
 * field table rather than from configuration, so they are by construction
 * the same scales the values were encoded with.
 */
const SETPOINT_SCALES: SetpointScales = {
  volt: FIELD_BY_KEY.bms_over_discharge_v.canScale ?? 1,
  current: FIELD_BY_KEY.bms_over_current_a.canScale ?? 1,
  temp: FIELD_BY_KEY.bms_over_temperature_c.canScale ?? 1,
};
import {
  type ControlAction,
  type ControlValue,
  interlockError,
  type LatestReading,
  validateControl,
} from "../lib/pack-control.ts";

export type ConfigRequest = {
  id: number;
  deviceId: string;
  packId: number;
  /** A setting change, switching the channel, or a firmware update. */
  kind: "config" | "control" | "ota";
  settings: ConfigSettings;
  /** OTA only: the image being installed, and the version to expect back. */
  firmware: { id: number; version: string; sha256: string } | null;
  /**
   * BMS setpoints: what we told the pack, as raw counts, and what it has to
   * report back before this counts as applied. Empty for anything that only
   * touches the gateway.
   */
  expect: { key: string; reported: string; value: number }[];
  /**
   * Control only: the channel state this request is waiting to see. The BMS
   * does not answer a 0x07 any more than it answers a setpoint write, and
   * it will ignore a close while a protection is still latched — which is
   * exactly when someone is most likely to press the button. So the switch
   * is proven by the pack reporting the state, not by the gateway saying
   * it put the frame on the bus.
   */
  expectChannel: boolean | null;
  /**
   * Messages still waiting to be acknowledged.
   *
   * A set of settings goes out as several messages — one per BMS parameter,
   * plus one for the gateway's own settings — because the firmware refuses
   * a request that mixes them and reads one parameter per message. The
   * request is not finished until the last acknowledgement is in.
   */
  pendingAcks: number;
  /**
   * Readings seen from the pack since it acknowledged.
   *
   * Verification waits on evidence, not on a clock. A pack reporting once a
   * minute cannot disprove anything inside thirty seconds, and judging it
   * on elapsed time made success depend on where the command landed in the
   * reporting cycle — the same switch passing or failing by luck. The
   * timeouts below are now only a ceiling for a pack that has gone quiet.
   */
  readingsSinceAck: number;
  /** The last setpoints the pack broadcast while we were verifying. */
  lastReported?: ReportedSetpoints;
  status: RequestStatus;
  /** This setting restarts the device, so a silence is expected. */
  restarts: boolean;
  requestedAt: number;
  sentAt: number | null;
  ackedAt: number | null;
  ack: unknown;
  error: string | null;
};

export type CommandOptions = {
  /** Template with {slug}, e.g. emspl/a7f3c2/{slug}/config/set */
  setTopic: string;
  ackTopic: string;
  /** No acknowledgement within this and the request is given up on. */
  ackTimeoutMs: number;
  /** After an acknowledged restart, how long telemetry may take to return. */
  restartGraceMs: number;
  /** Templates for the control topics, kept apart from configuration. */
  controlSetTopic: string;
  controlAckTopic: string;
  /** A control command the firmware receives after this must be ignored. */
  controlExpiryMs: number;
  /** Refuse to open the channel above this current. */
  controlMaxCurrentA: number;
  /** Firmware updates (lib/firmware.ts). */
  otaCommandTopic: string;
  otaStatusTopic: string;
  /** Public HTTPS base the device downloads the image from. */
  firmwareBaseUrl: string;
  /** How long the download itself may take before we give up on it. */
  otaDownloadTimeoutMs: number;
  /** After "installed", how long the reboot and reconnect may take. */
  otaRestartGraceMs: number;
  /**
   * How long to wait for the BMS to broadcast a setpoint we wrote. Its
   * configuration groups come round every few seconds, so this only has to
   * cover a slow cycle plus the telemetry interval.
   */
  verifyTimeoutMs: number;
  /**
   * The channel state is in every reading, so this is short: a button the
   * user is watching should not sit "waiting" for two minutes.
   */
  controlVerifyTimeoutMs: number;
  /**
   * How many times the pack must report, after acknowledging, before a
   * disagreement counts as a refusal. Two: one broadcast may have been
   * composed before our write landed.
   */
  verifyReadings: number;
};

/** What the manager needs from the rest of ingest. */
export type CommandDeps = {
  /** What is needed to address a device, or null if it cannot be addressed. */
  resolve: (deviceId: string) => { packId: number; slug: string | null; uid: string | null } | null;
  /** Tells the alert engine not to call this pack offline while it restarts. */
  expectSilence: (deviceId: string, untilMs: number) => void;
  /** The pack's last reading, for the control interlock. */
  latest: (deviceId: string) => LatestReading | null;
  /**
   * We are about to change this pack's BMS setpoints. The alert engine
   * watches for limits changing underneath it, and this is what keeps our
   * own writes from being reported as someone else editing the pack.
   */
  settingsWritten?: (deviceId: string) => void;
};

export class ConfigError extends Error {
  readonly status: number;
  readonly details: string[];
  constructor(message: string, status = 400, details: string[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** Fills {slug} in a topic template. */
export function topicFor(template: string, slug: string): string {
  return template.replaceAll("{slug}", slug);
}

/** The template as a subscription pattern. */
export function subscriptionFor(template: string): string {
  return template.replaceAll("{slug}", "+");
}

export type ParsedAck = {
  deviceId: string | null;
  requestId: number | null;
  /** true accepted, false rejected, null the device did not say. */
  accepted: boolean | null;
  error: string | null;
  /** Heard, but still working on it: another acknowledgement is coming. */
  provisional: boolean;
  /** Which BMS parameter this answers, when the device says. */
  commandId: number | null;
};

const ACCEPTED = new Set([
  "accepted",
  "applied",
  "ok",
  "success",
  "done",
  // The supplier's wording for a parameter write: the frame is on the bus.
  // It is not a claim that the BMS took the value — that is what the
  // read-back check below is for.
  "sent_to_can_driver",
]);
const REJECTED = new Set([
  "rejected",
  "failed",
  "error",
  "invalid",
  "refused",
  // The pack tried new Wi-Fi credentials, could not reach the network or the
  // broker on them, and put the old ones back. A failure, and a safe one.
  "rejected_rolled_back",
  // Another credential change is already being tested.
  "busy",
  // Built without DEVICE_ENABLE_REMOTE_BMS_WRITES. A refusal, and one whose
  // reason names the build flag, so it reads clearly on the dashboard.
  "disabled",
]);

/**
 * Acknowledged, but not finished.
 *
 * A Wi-Fi credential change answers "pending" and only confirms once the
 * pack has reconnected on the new network — it has to leave the old one to
 * find out, so the answer arrives over a connection that does not exist
 * yet. Treating this as acceptance would call a change applied that may
 * still roll back; treating it as silence would time out mid-test.
 */
const PROVISIONAL = new Set(["pending", "testing", "in_progress"]);

/**
 * Reads an acknowledgement. Lenient on purpose: the firmware is not written
 * yet, so this accepts the shape in the README plus the obvious variants
 * rather than silently dropping an ack that says the right thing differently.
 */
export function parseAck(doc: unknown): ParsedAck {
  const out: ParsedAck = {
    deviceId: null,
    requestId: null,
    accepted: null,
    error: null,
    provisional: false,
    commandId: null,
  };
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return out;
  const d = doc as Record<string, unknown>;

  const id = d.device_id ?? d.deviceId;
  if (typeof id === "string" && id) out.deviceId = id;

  const rid = d.request_id ?? d.requestId;
  const ridNum = typeof rid === "string" ? Number(rid) : rid;
  if (typeof ridNum === "number" && Number.isInteger(ridNum) && ridNum > 0) out.requestId = ridNum;

  const raw = d.status ?? d.result ?? d.state;
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (PROVISIONAL.has(s)) out.provisional = true;
    else if (ACCEPTED.has(s)) out.accepted = true;
    else if (REJECTED.has(s)) out.accepted = false;
  }
  if (out.accepted === null) {
    const b = d.ok ?? d.accepted ?? d.success;
    if (typeof b === "boolean") out.accepted = b;
  }

  const err = d.error ?? d.message ?? d.reason;
  if (typeof err === "string" && err.trim()) out.error = err.trim().slice(0, 500);

  // Which parameter the device is answering about. It does not echo our
  // request_id on a BMS write, so this is the only thing that names the
  // field in a refusal.
  const cmd = d.command_id ?? d.bms_parameter_id;
  if (typeof cmd === "number" && Number.isInteger(cmd) && cmd >= 0) out.commandId = cmd;

  return out;
}

export class ConfigManager {
  private sql: Sql;
  private client: MqttClient;
  private opts: CommandOptions;
  private deps: CommandDeps;
  /** Requests still waiting on the device, by id. */
  private open = new Map<number, ConfigRequest>();
  /**
   * The limits each pack last broadcast, so a write can be checked against
   * what the pack would be running afterwards rather than in isolation.
   */
  private lastSetpoints = new Map<string, ReportedSetpoints>();

  readonly stats = { submitted: 0, sent: 0, applied: 0, rejected: 0, timedOut: 0, failed: 0 };

  constructor(sql: Sql, client: MqttClient, opts: CommandOptions, deps: CommandDeps) {
    this.sql = sql;
    this.client = client;
    this.opts = opts;
    this.deps = deps;
  }

  /**
   * Closes out anything left open by a previous process. Their in-flight
   * state is gone, so they cannot be matched to an acknowledgement any more.
   */
  async start() {
    try {
      const rows = await this.sql<{ id: string }[]>`
        update config_requests
           set status = 'timeout', error = 'ingest restarted before the device answered'
         where status in ('pending', 'sent', 'restarting')
        returning id`;
      if (rows.length) console.log(`[config] closed ${rows.length} request(s) left open by a restart`);
    } catch (e) {
      console.warn(`[config] could not close open requests: ${(e as Error).message}`);
    }
  }

  openRequests(): ConfigRequest[] {
    return [...this.open.values()];
  }

  /**
   * The checks every command shares: the pack exists, we know where to send
   * to, we know which board to address, and nothing else is in flight for it.
   */
  private address(deviceId: string): { packId: number; slug: string; uid: string } {
    const target = this.deps.resolve(deviceId);
    if (!target) throw new ConfigError(`unknown or disabled pack: ${deviceId}`, 404);
    if (!target.slug) {
      throw new ConfigError(
        `no topic known for ${deviceId} yet — it is recorded the first time the pack publishes telemetry`,
        409,
      );
    }
    if (!target.uid) {
      throw new ConfigError(
        `no hardware UID known for ${deviceId}. Commands name their target by UID (target_uid) because every pack shares one topic, so without it the device ignores them. The UID arrives with the first reading from firmware that reports one.`,
        409,
      );
    }
    for (const r of this.open.values()) {
      if (r.deviceId === deviceId) {
        throw new ConfigError(`request ${r.id} for ${deviceId} is still waiting for the device`, 409);
      }
    }
    return { packId: target.packId, slug: target.slug, uid: target.uid };
  }

  /**
   * Gives up on an open request.
   *
   * What this does and does not do is worth being exact about, because the
   * wording in the dashboard depends on it. It stops the server waiting and
   * frees the pack for another request. It does NOT recall anything: a
   * command already delivered will be acted on, and an OTA already
   * downloading will finish and flash. The broker may also still be holding
   * the message for an offline pack, which will receive it when it
   * reconnects — that is what `expires_at` is for on a channel command, and
   * why a configuration change has no such protection.
   */
  async cancel(id: number, requestedBy: string): Promise<ConfigRequest> {
    const req = this.open.get(id);
    if (!req) {
      // Either it finished already, or it is a row left open by a restart
      // of an older build. Close the row either way, so the dashboard stops
      // showing something nobody is waiting for.
      const rows = await this.sql<{ id: string }[]>`
        update config_requests
           set status = 'cancelled',
               error = ${`cancelled by ${requestedBy}`}
         where id = ${id}
           and status not in ('applied','rejected','timeout','failed','cancelled')
        returning id`;
      if (!rows.length) throw new ConfigError(`request ${id} is not open`, 409);
      console.log(`[config] #${id} cancelled by ${requestedBy} (no live state)`);
      throw new ConfigError(`request ${id} was already closed; the row is now cancelled`, 409);
    }

    const wasDownloading = req.status === "downloading";
    await this.finish(id, "cancelled", `cancelled by ${requestedBy}`, req.ack);
    console.log(`[config] #${id} ${req.deviceId} cancelled by ${requestedBy}`);
    if (wasDownloading) {
      console.warn(
        `[config] #${id} was already downloading — the pack will finish and flash it regardless`,
      );
    }
    return req;
  }

  /**
   * Starts a firmware update. The image is not sent over MQTT: the device is
   * told where to fetch it and what it must hash to, and pulls it itself.
   */
  async submitOta(deviceId: string, image: FirmwareImage, requestedBy: string): Promise<ConfigRequest> {
    const bad = versionError(image.version);
    if (bad) throw new ConfigError(bad, 400);
    if (!this.opts.firmwareBaseUrl) {
      throw new ConfigError(
        "no firmware URL is configured: set SITE_ADDRESS (or FIRMWARE_BASE_URL) on the ingest service so the device can be told where to download from",
        503,
      );
    }
    const url = firmwareUrl(this.opts.firmwareBaseUrl, image.sha256);
    const badUrl = urlError(url);
    if (badUrl) throw new ConfigError(badUrl, 400);

    const target = this.address(deviceId);

    const now = Date.now();
    const requested = {
      version: image.version,
      sha256: image.sha256,
      url,
      firmware_id: image.id,
    };
    const rows = await this.sql<{ id: string }[]>`
      insert into config_requests ${this.sql({
        pack_id: target.packId,
        device_id: deviceId,
        kind: "ota",
        firmware_id: image.id,
        requested: this.sql.json(requested as never),
        status: "pending",
        requested_by: requestedBy,
        requested_at: new Date(now),
      })} returning id`;
    const id = Number(rows[0].id);

    const req: ConfigRequest = {
      id,
      deviceId,
      packId: target.packId,
      kind: "ota",
      settings: {},
      expectChannel: null,
      pendingAcks: 1,
      readingsSinceAck: 0,
      expect: [],
      firmware: { id: image.id, version: image.version, sha256: image.sha256 },
      status: "pending",
      // It stops publishing while it downloads, then restarts.
      restarts: true,
      requestedAt: now,
      sentAt: null,
      ackedAt: null,
      ack: null,
      error: null,
    };
    this.open.set(id, req);
    this.stats.submitted++;

    // The download blocks the firmware's main loop and the reboot follows, so
    // the pack goes quiet for minutes. Told in advance, the alert engine will
    // not report it offline (ingest/alerts.ts, expectSilence).
    this.deps.expectSilence(deviceId, now + this.opts.otaDownloadTimeoutMs + this.opts.otaRestartGraceMs);

    const topic = topicFor(this.opts.otaCommandTopic, target.slug);
    const payload = JSON.stringify({
      target_uid: target.uid,
      version: image.version,
      url,
      sha256: image.sha256,
    });
    this.client.publish(topic, payload, { qos: 1, retain: false }, (err) => {
      if (err) void this.finish(id, "failed", `publish failed: ${err.message}`);
      else void this.markSent(id);
    });
    console.log(`[ota] #${id} ${deviceId} -> ${topic} ${payload}`);
    return req;
  }

  /**
   * A message on an OTA status topic. There is no request id in it — the
   * firmware does not echo one — so it is matched on the device UID it
   * reports, falling back to the topic it arrived on.
   */
  handleOtaStatus(topic: string, doc: unknown) {
    const s = parseOtaStatus(doc);
    const open = [...this.open.values()].filter((r) => r.kind === "ota" && !isFinal(r.status));
    let req = s.deviceUid
      ? (open.find((r) => this.deps.resolve(r.deviceId)?.uid === s.deviceUid) ?? null)
      : null;
    if (!req) {
      // Same caution as an ack with an unknown device: one pack's topic is
      // every pack's topic.
      const byTopic = open.filter((r) => this.topicMatches(r, topic));
      req = byTopic.length === 1 ? byTopic[0] : null;
    }
    if (!req) {
      console.warn(`[ota] unmatched status on ${topic}: ${JSON.stringify(doc).slice(0, 200)}`);
      return;
    }
    req.ack = doc;

    if (s.phase === "failed" || s.phase === "rejected") {
      // It is not going to restart after all, so stop holding off the
      // offline alert — if the pack is now dead we want to hear about it.
      this.deps.expectSilence(req.deviceId, Date.now() + 60_000);
      void this.finish(
        req.id,
        "rejected",
        s.message ?? `the device ${s.phase} the update`,
        doc,
      );
      return;
    }
    if (s.phase === "downloading") {
      if (req.status === "downloading") return;
      req.status = "downloading";
      void this.persist(req.id, { status: "downloading", ack: this.sql.json(doc as never) }, [
        "pending",
        "sent",
      ]);
      console.log(`[ota] #${req.id} ${req.deviceId} downloading ${s.version ?? ""}`.trimEnd());
      return;
    }
    if (s.phase === "installed") {
      req.status = "restarting";
      req.ackedAt = Date.now();
      void this.persist(
        req.id,
        {
          status: "restarting",
          acked_at: new Date(req.ackedAt),
          ack: this.sql.json(doc as never),
        },
        ["pending", "sent", "downloading"],
      );
      console.log(`[ota] #${req.id} ${req.deviceId} flashed, waiting for it to come back`);
      return;
    }
    console.warn(`[ota] #${req.id} ${req.deviceId} status not understood: ${JSON.stringify(doc).slice(0, 200)}`);
  }

  /**
   * Refuses a write that would leave the pack's protection inconsistent.
   *
   * Each field is range-checked on its own already. What that cannot catch
   * is a combination: a discharge recovery below the cut-off it releases is
   * two individually reasonable numbers that together make the pack trip,
   * close, and trip again — contactor chatter under load, which wears the
   * contacts out and can weld them shut.
   *
   * The check is against what the pack would be running afterwards: the
   * values it currently broadcasts, with this write applied over them. Only
   * faults this write would *introduce* are refused. A pack already running
   * a bad limit must stay correctable from here, which it would not be if
   * every write were refused for a fault that was there before.
   */
  private refuseInconsistent(deviceId: string, frames: { key: string; value: number }[]) {
    if (!frames.length) return;
    const current = this.lastSetpoints.get(deviceId);
    if (!current) return; // nothing to compare against yet

    const after: ReportedSetpoints = { ...current };
    for (const f of frames) {
      const reported = REPORTED_FOR_FIELD[f.key];
      if (reported) after[reported] = f.value;
    }

    const had = new Set(setpointFaults(current, SETPOINT_SCALES).map((f) => f.code));
    const introduced = setpointFaults(after, SETPOINT_SCALES).filter((f) => !had.has(f.code));
    if (introduced.length) {
      throw new ConfigError(
        "these settings would leave the pack's protection inconsistent",
        400,
        introduced.map((f) => f.message),
      );
    }
  }

  /** Validates, records and publishes. Throws ConfigError for a bad request. */
  async submit(deviceId: string, rawSettings: unknown, requestedBy: string): Promise<ConfigRequest> {
    const v = validateSettings(rawSettings);
    if (!v.ok) throw new ConfigError("invalid settings", 400, v.errors);

    const target = this.address(deviceId);
    // The BMS writes, already converted to the counts the protocol carries.
    const writes = bmsWrites(v.settings);
    const unwritable = unwritableParameters(writes);
    if (unwritable.length) throw new ConfigError("the device will not write these", 400, unwritable);
    this.refuseInconsistent(
      deviceId,
      writes.map((w) => ({ key: w.key, value: w.valueRaw })),
    );

    const now = Date.now();
    const rows = await this.sql<{ id: string }[]>`
      insert into config_requests ${this.sql({
        pack_id: target.packId,
        device_id: deviceId,
        kind: "config",
        requested: this.sql.json(redactSecrets(v.settings) as never),
        status: "pending",
        requested_by: requestedBy,
        requested_at: new Date(now),
      })} returning id`;
    const id = Number(rows[0].id);

    const req: ConfigRequest = {
      id,
      deviceId,
      packId: target.packId,
      kind: "config",
      settings: v.settings,
      firmware: null,
      expect: writes
        .filter((w) => isVerifiable(w.key))
        .map((w) => ({ key: w.key, reported: REPORTED_FOR_FIELD[w.key], value: w.valueRaw })),
      expectChannel: null,
      pendingAcks: 0,
      readingsSinceAck: 0,
      status: "pending",
      restarts: v.restarts,
      requestedAt: now,
      sentAt: null,
      ackedAt: null,
      ack: null,
      error: null,
    };
    this.open.set(id, req);
    this.stats.submitted++;
    // Say so before publishing, not after: the pack can broadcast the new
    // value before our own acknowledgement comes back.
    if (writes.length) this.deps.settingsWritten?.(deviceId);

    const topic = topicFor(this.opts.setTopic, target.slug);

    // One message per BMS parameter, and the gateway settings in a message
    // of their own. Not a style choice: the firmware refuses a request that
    // carries both (prepareBmsParameterAck, "Do not mix BMS CAN writes with
    // device configuration"), and it reads one bms_parameter_id per message,
    // so a batch would silently write only the first.
    //
    // target_uid is what makes a shared topic safe: every board checks it and
    // only the addressed one acts (firmware: commandTargetsThisDevice).
    const gateway: ConfigSettings = {};
    for (const [k, value] of Object.entries(v.settings)) {
      if (!FIELD_BY_KEY[k as ConfigKey]?.canCommand) gateway[k as ConfigKey] = value;
    }

    const messages: { body: Record<string, unknown>; label: string }[] = [];
    if (Object.keys(gateway).length) {
      messages.push({ body: { target_uid: target.uid, ...gateway }, label: "gateway settings" });
    }
    for (const w of writes) {
      messages.push({
        body: {
          target_uid: target.uid,
          bms_parameter_id: w.parameterId,
          value_raw: w.valueRaw,
          // The firmware will not act on a parameter write without this
          // exact string. It is a guard against a malformed or truncated
          // message writing a protection limit by accident.
          confirm_bms_write: "CONFIRM_BMS_PARAMETER_WRITE",
        },
        label: w.key,
      });
    }

    // Every message is acknowledged separately, so the request is not done
    // until the last one is in. Set before publishing: an ack can arrive
    // while we are still sending the rest.
    req.pendingAcks = messages.length;

    for (const m of messages) {
      // Not retained: a retained configuration would be redelivered on every
      // reconnect and reapplied, which is the wrong behaviour for a command.
      this.client.publish(topic, JSON.stringify(m.body), { qos: 1, retain: false }, (err) => {
        if (err) void this.finish(id, "failed", `publish failed: ${err.message}`);
        else void this.markSent(id);
      });
      // Logged from a redacted copy, never from what was published: a
      // gateway message carries the real Wi-Fi password, and this line
      // would otherwise put it in the container logs, where it would
      // outlive the request by weeks.
      const shown =
        m.label === "gateway settings"
          ? { target_uid: target.uid, ...redactSecrets(gateway) }
          : m.body;
      console.log(`[config] #${id} ${deviceId} -> ${topic} ${JSON.stringify(shown)}`);
    }
    return req;
  }

  /**
   * Switches the pack's channel. Separate from submit() because it carries an
   * expiry, is checked against live telemetry first, and goes out on its own
   * topic (lib/pack-control.ts).
   */
  async submitControl(
    deviceId: string,
    action: unknown,
    value: unknown,
    requestedBy: string,
  ): Promise<ConfigRequest> {
    const v = validateControl(action, value);
    if (!v.ok) throw new ConfigError(v.error, 400);

    const target = this.address(deviceId);

    // Checked here, on the server, against what the pack last reported — not
    // in the browser, which can be stale or bypassed.
    const blocked = interlockError(v.value, this.deps.latest(deviceId), this.opts.controlMaxCurrentA);
    if (blocked) throw new ConfigError(blocked, 409);

    const now = Date.now();
    const expiresAt = now + this.opts.controlExpiryMs;
    const requested = { action: v.spec.action, value: v.value };
    const rows = await this.sql<{ id: string }[]>`
      insert into config_requests ${this.sql({
        pack_id: target.packId,
        device_id: deviceId,
        kind: "control",
        requested: this.sql.json(requested as never),
        status: "pending",
        requested_by: requestedBy,
        requested_at: new Date(now),
        expires_at: new Date(expiresAt),
      })} returning id`;
    const id = Number(rows[0].id);

    const req: ConfigRequest = {
      id,
      deviceId,
      packId: target.packId,
      kind: "control",
      settings: {},
      firmware: null,
      expect: [],
      expectChannel: v.value === "on",
      pendingAcks: 1,
      readingsSinceAck: 0,
      status: "pending",
      restarts: false,
      requestedAt: now,
      sentAt: null,
      ackedAt: null,
      ack: null,
      error: null,
    };
    this.open.set(id, req);
    this.stats.submitted++;

    const topic = topicFor(this.opts.controlSetTopic, target.slug);
    const payload = JSON.stringify({
      target_uid: target.uid,
      ...requested,
      request_id: id,
      expires_at: expiresAt,
    });
    this.client.publish(topic, payload, { qos: 1, retain: false }, (err) => {
      if (err) void this.finish(id, "failed", `publish failed: ${err.message}`);
      else void this.markSent(id);
    });
    console.log(`[control] #${id} ${deviceId} -> ${topic} ${payload}`);
    return req;
  }

  private async markSent(id: number) {
    const req = this.open.get(id);
    if (!req || req.status !== "pending") return;
    req.status = "sent";
    req.sentAt = Date.now();
    this.stats.sent++;
    await this.persist(id, { status: "sent", sent_at: new Date(req.sentAt) }, ["pending"]);
  }

  /** An acknowledgement arrived on the ack topic. */
  handleAck(topic: string, doc: unknown) {
    const ack = parseAck(doc);
    const req = this.match(ack, topic);
    if (!req) {
      console.warn(`[config] unmatched acknowledgement on ${topic}: ${JSON.stringify(doc).slice(0, 200)}`);
      return;
    }
    req.ack = doc;
    req.ackedAt = Date.now();

    if (ack.accepted === false) {
      // One refusal fails the whole request, even if other parameters in it
      // went through. Saying "applied" because three of four landed would
      // leave the pack in a state nobody asked for and nobody can see.
      const which = ack.commandId === null ? "" : ` (command 0x${ack.commandId.toString(16)})`;
      void this.finish(
        req.id,
        "rejected",
        (ack.error ?? "the device rejected the settings") + which,
        doc,
      );
      return;
    }

    // A request that went out as several messages gets an acknowledgement
    // for each. Only the last one means the device has everything.
    if (req.pendingAcks > 1) {
      req.pendingAcks--;
      console.log(
        `[config] #${req.id} ${req.deviceId} acknowledged one of its writes, ${req.pendingAcks} still out`,
      );
      return;
    }
    req.pendingAcks = 0;

    if (ack.provisional) {
      // Wait for the second word. The pack is off testing the new network
      // and will say how it went; telemetry stops while it does, so the
      // offline alert is held off too.
      req.status = "restarting";
      const until = Date.now() + this.opts.restartGraceMs;
      this.deps.expectSilence(req.deviceId, until);
      void this.persist(
        req.id,
        { status: "restarting", acked_at: new Date(req.ackedAt), ack: this.sql.json(doc as never) },
        ["pending", "sent"],
      );
      console.log(
        `[config] #${req.id} ${req.deviceId} is testing the change and will report back: ${ack.error ?? "no detail"}`,
      );
      return;
    }
    // Accepted, or the device did not say — treat silence as acceptance but
    // keep its payload, since rejecting on ambiguity would be worse.
    if (req.restarts) {
      req.status = "restarting";
      const until = Date.now() + this.opts.restartGraceMs;
      this.deps.expectSilence(req.deviceId, until);
      void this.persist(
        req.id,
        {
          status: "restarting",
          acked_at: new Date(req.ackedAt),
          ack: this.sql.json(doc as never),
        },
        ["pending", "sent"],
      );
      console.log(`[config] #${req.id} ${req.deviceId} acknowledged, waiting for it to come back`);
    } else if (req.expectChannel !== null) {
      // The gateway has put 0x07 on the bus. Whether the BMS acted on it is
      // another question: it will not close the channel while a protection
      // is still latched, and it says nothing when it declines.
      req.status = "verifying";
      req.ackedAt = Date.now();
      void this.persist(
        req.id,
        { status: "verifying", acked_at: new Date(req.ackedAt), ack: this.sql.json(doc as never) },
        ["pending", "sent"],
      );
      console.log(
        `[control] #${req.id} ${req.deviceId} sent, waiting for the pack to report the channel ${req.expectChannel ? "closed" : "open"}`,
      );
    } else if (req.expect.length) {
      // The gateway has put the frames on CAN. The BMS does not answer a
      // write, so nothing is proven yet: wait for it to broadcast the
      // values. A setpoint it considers out of range is dropped silently,
      // and that is indistinguishable from success until it reports.
      req.status = "verifying";
      req.ackedAt = Date.now();
      void this.persist(
        req.id,
        { status: "verifying", acked_at: new Date(req.ackedAt), ack: this.sql.json(doc as never) },
        ["pending", "sent"],
      );
      console.log(
        `[config] #${req.id} ${req.deviceId} sent to the BMS, waiting for it to report back ${req.expect.map((e) => `${e.reported}=${e.value}`).join(" ")}`,
      );
    } else {
      void this.finish(req.id, "applied", ack.error, doc);
    }
  }

  /**
   * A reading arrived: a restarting pack is back. For a firmware update the
   * version it reports decides the outcome — a board that rolled itself back
   * is publishing again, but is not running what we sent.
   */
  onTelemetry(
    deviceId: string,
    firmwareVersion?: string | null,
    setpoints?: ReportedSetpoints | null,
    channelClosed?: boolean | null,
  ) {
    // Kept for the consistency check on the next write, whether or not
    // anything is outstanding for this pack.
    if (setpoints) this.lastSetpoints.set(deviceId, setpoints);
    for (const r of this.open.values()) {
      if (r.deviceId !== deviceId) continue;
      if (r.status === "verifying" && r.expectChannel !== null) {
        if (channelClosed === undefined || channelClosed === null) continue;
        r.readingsSinceAck++;
        if (channelClosed === r.expectChannel) {
          void this.finish(r.id, "applied", null, r.ack);
        } else if (r.readingsSinceAck >= this.opts.verifyReadings) {
          // Reported this many times and still disagreeing: that is the
          // BMS declining, not the server being impatient.
          void this.finish(
            r.id,
            "rejected",
            `the gateway sent the command, but the pack has reported ${r.readingsSinceAck} times since and still says its channel is ` +
              `${channelClosed ? "closed" : "open"}. The BMS will not switch while a protection is latched — check the alerts for what is still raised`,
            r.ack,
          );
        }
        continue;
      }
      if (r.status === "verifying") {
        if (!setpoints) continue; // nothing to check against yet
        r.lastReported = setpoints;
        r.readingsSinceAck++;
        // Only a match ends the wait. A broadcast that still shows the old
        // value proves nothing on its own: the BMS may not have applied it
        // yet, or the frame may have been composed before our write landed.
        // Judging a mismatch here would fail writes that were about to
        // succeed, so that verdict waits for the timeout.
        if (this.mismatches(r, setpoints).length === 0) {
          void this.finish(r.id, "applied", null, r.ack);
          console.log(`[config] #${r.id} ${deviceId} confirmed by the pack`);
        }
        continue;
      }
      if (r.status !== "restarting") continue;
      if (r.kind === "ota" && r.firmware) {
        if (!firmwareVersion) {
          // Nothing to compare against yet; wait for the grace period rather
          // than calling an update applied on no evidence.
          continue;
        }
        if (firmwareVersion !== r.firmware.version) {
          this.deps.expectSilence(deviceId, Date.now() + 60_000);
          void this.finish(
            r.id,
            "failed",
            `the pack came back running ${firmwareVersion}, not ${r.firmware.version} — the image was rejected on boot and it rolled back`,
            r.ack,
          );
          continue;
        }
        this.deps.expectSilence(deviceId, Date.now());
        void this.finish(r.id, "applied", null, r.ack);
        console.log(`[ota] #${r.id} ${deviceId} running ${firmwareVersion}`);
        continue;
      }
      void this.finish(r.id, "applied", null, r.ack);
      console.log(`[config] #${r.id} ${deviceId} telemetry resumed`);
    }
  }

  /** Which expected values the pack is not reporting, described for a human. */
  private mismatches(r: ConfigRequest, seen: ReportedSetpoints): string[] {
    const out: string[] = [];
    for (const e of r.expect) {
      const got = seen[e.reported as keyof ReportedSetpoints];
      if (got !== e.value) out.push(`${e.reported}=${got ?? "nothing"} not ${e.value}`);
    }
    return out;
  }

  /** Gives up on requests the device never answered. */
  tick(now = Date.now()) {
    for (const r of this.open.values()) {
      const ota = r.kind === "ota";
      if (r.status === "pending" || r.status === "sent") {
        // An OTA command the firmware rejects for a malformed field is only
        // written to its console — nothing comes back on MQTT — so a silent
        // timeout is the normal way a bad command ends. Say so.
        if (now - r.requestedAt >= this.opts.ackTimeoutMs) {
          void this.finish(
            r.id,
            "timeout",
            ota
              ? "the device never acknowledged the update. Either it is not subscribed to the OTA topic, or it refused the image and reported that only on its serial console — an empty OTA_ROOT_CA_CERT in its build does exactly that"
              : "no acknowledgement from the device",
          );
        }
      } else if (r.status === "verifying" && r.expectChannel !== null) {
        if (r.ackedAt !== null && now - r.ackedAt >= this.opts.controlVerifyTimeoutMs) {
          void this.finish(
            r.id,
            // Without a broadcast to judge by, this is silence, not a
            // refusal. Saying "the BMS will not close it" here blamed the
            // battery for the server being impatient.
            r.readingsSinceAck > 0 ? "rejected" : "timeout",
            r.readingsSinceAck > 0
              ? `the gateway sent the command, but the pack has reported ${r.readingsSinceAck} time(s) since and still disagrees`
              : "the gateway sent the command, but the pack has not reported since, so there is no way to tell whether the channel moved",
            r.ack,
          );
        }
      } else if (r.status === "verifying") {
        // Elapsed time alone is not a verdict: a pack reporting once a
        // minute may simply not have spoken yet. Call it rejected only once
        // it has reported and still disagrees; otherwise it is a timeout.
        const heardEnough = r.readingsSinceAck >= this.opts.verifyReadings;
        if (r.ackedAt !== null && now - r.ackedAt >= this.opts.verifyTimeoutMs) {
          const wrong = r.lastReported ? this.mismatches(r, r.lastReported) : [];
          if (wrong.length && !heardEnough) {
            // Heard from, but not enough to separate a refusal from a
            // broadcast composed before the write landed.
            void this.finish(
              r.id,
              "timeout",
              `the pack has reported ${r.readingsSinceAck} time(s) since, still showing ${wrong.join(", ")} — too few to tell a refusal from a slow broadcast`,
              r.ack,
            );
          } else if (wrong.length) {
            void this.finish(
              r.id,
              "rejected",
              `the BMS is still reporting ${wrong.join(", ")}. It did not take the value — most likely out of its own range, which it refuses without saying so`,
              r.ack,
            );
          } else {
            void this.finish(
              r.id,
              "timeout",
              "the gateway put the command on CAN, but the pack has not broadcast these settings since, so there is no way to tell whether the BMS took them",
              r.ack,
            );
          }
        }
      } else if (r.status === "downloading") {
        if (now - r.requestedAt >= this.opts.otaDownloadTimeoutMs) {
          this.deps.expectSilence(r.deviceId, now + 60_000);
          void this.finish(r.id, "timeout", "the download did not finish in time", r.ack);
        }
      } else if (r.status === "restarting" && r.ackedAt !== null) {
        const grace = ota ? this.opts.otaRestartGraceMs : this.opts.restartGraceMs;
        if (now - r.ackedAt >= grace) {
          this.deps.expectSilence(r.deviceId, now + 60_000);
          void this.finish(
            r.id,
            "timeout",
            ota
              ? "flashed, but the pack has not published since — it may be stuck on the new image, and should roll itself back"
              : "acknowledged, but telemetry did not resume",
            r.ack,
          );
        }
      }
    }
  }

  /** Matches an acknowledgement to an open request. */
  private match(ack: ParsedAck, topic: string): ConfigRequest | null {
    if (ack.requestId !== null) {
      const r = this.open.get(ack.requestId);
      return r && !isFinal(r.status) ? r : null;
    }
    // No request id in the payload: fall back to the device by name, then to
    // the topic it answered on. The topic fallback matters for a rename: the
    // device acknowledges under its new name, which is not the name the
    // request was sent to. Packs share a topic, though, so that fallback is
    // only safe when one request is open on it — with two it would be a coin
    // toss, and marking the wrong pack applied is worse than matching none.
    const open = [...this.open.values()].filter((r) => r.kind !== "ota" && !isFinal(r.status));
    let candidates = ack.deviceId ? open.filter((r) => r.deviceId === ack.deviceId) : [];
    if (!candidates.length) {
      const byTopic = open.filter((r) => this.topicMatches(r, topic));
      if (byTopic.length > 1) {
        console.warn(
          `[config] ${byTopic.length} requests are open on ${topic} and this acknowledgement names no device we know; leaving it unmatched`,
        );
        return null;
      }
      candidates = byTopic;
    }
    candidates.sort((a, b) => a.requestedAt - b.requestedAt);
    return candidates[0] ?? null;
  }

  private topicMatches(r: ConfigRequest, topic: string): boolean {
    const target = this.deps.resolve(r.deviceId);
    if (!target?.slug) return false;
    const template =
      r.kind === "control"
        ? this.opts.controlAckTopic
        : r.kind === "ota"
          ? this.opts.otaStatusTopic
          : this.opts.ackTopic;
    return topicFor(template, target.slug) === topic;
  }

  private async finish(id: number, status: RequestStatus, error?: string | null, ack?: unknown) {
    const req = this.open.get(id);
    if (!req) return;
    req.status = status;
    req.error = error ?? null;
    this.open.delete(id);
    if (status === "applied") this.stats.applied++;
    else if (status === "rejected") this.stats.rejected++;
    else if (status === "timeout") this.stats.timedOut++;
    else if (status === "failed") this.stats.failed++;

    const fields: Record<string, unknown> = { status, error: req.error };
    if (req.ackedAt !== null) fields.acked_at = new Date(req.ackedAt);
    if (ack !== undefined && ack !== null) fields.ack = this.sql.json(ack as never);
    await this.persist(id, fields);

    // Remember the interval we successfully set, so staleness and the offline
    // alert can follow it (lib/pack-config.ts).
    const interval = req.settings.telemetry_interval_ms;
    if (status === "applied" && typeof interval === "number") {
      try {
        await this.sql`
          update packs set telemetry_interval_ms = ${interval}
           where id = ${req.packId}`;
      } catch (e) {
        console.warn(`[config] could not record the interval: ${(e as Error).message}`);
      }
    }
    const tag = req.kind === "ota" ? "ota" : req.kind === "control" ? "control" : "config";
    console.log(`[${tag}] #${id} ${req.deviceId} ${status}${req.error ? `: ${req.error}` : ""}`);
  }

  /**
   * Writes a request's new state.
   *
   * `allowed` makes a step monotonic: it only moves the row forward from one
   * of those statuses. Two updates for the same request can be in flight at
   * once — a device on the same network can answer before the "sent" write
   * has landed — and the pool gives no ordering between connections, so
   * without this a late "sent" could overwrite "applied" and the page would
   * show a finished request as still waiting. The final write has no guard:
   * the outcome always wins.
   */
  private async persist(id: number, fields: Record<string, unknown>, allowed?: RequestStatus[]) {
    try {
      if (allowed) {
        await this.sql`
          update config_requests set ${this.sql(fields)}
           where id = ${id} and status = any(${allowed})`;
      } else {
        await this.sql`update config_requests set ${this.sql(fields)} where id = ${id}`;
      }
    } catch (e) {
      console.warn(`[config] could not update request ${id}: ${(e as Error).message}`);
    }
  }
}

export const RESTART_GRACE_DEFAULT_MS = RESTART_GRACE_MS;
