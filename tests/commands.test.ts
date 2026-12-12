import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MqttClient } from "mqtt";
import {
  ConfigError,
  ConfigManager,
  parseAck,
  subscriptionFor,
  topicFor,
} from "../ingest/commands.ts";
import {
  CONTROL_ACTIONS,
  CONTROL_BY_ACTION,
  interlockError,
  validateControl,
} from "../lib/pack-control.ts";
import {
  BMS_REMOTE_WRITABLE,
  bmsWrites,
  canEncode,
  CONFIG_FIELDS,
  fieldError,
  FIELD_BY_KEY,
  isFinal,
  redactSecrets,
  sendableFields,
  staleAfterMs,
  validateSettings,
} from "../lib/pack-config.ts";

const OPTS = {
  setTopic: "emspl/a7f3c2/{slug}/config/set",
  ackTopic: "emspl/a7f3c2/{slug}/config/ack",
  ackTimeoutMs: 20_000,
  restartGraceMs: 120_000,
  controlSetTopic: "emspl/a7f3c2/{slug}/control/set",
  controlAckTopic: "emspl/a7f3c2/{slug}/control/ack",
  controlExpiryMs: 60_000,
  controlMaxCurrentA: 5,
  otaCommandTopic: "emspl/a7f3c2/{slug}/ota/command",
  otaStatusTopic: "emspl/a7f3c2/{slug}/ota/status",
  firmwareBaseUrl: "https://bms.example.com",
  otaDownloadTimeoutMs: 900_000,
  otaRestartGraceMs: 300_000,
  verifyTimeoutMs: 120_000,
  controlVerifyTimeoutMs: 30_000,
  verifyReadings: 2,
};

const IMAGE = {
  id: 3,
  version: "1.1.0",
  sha256: "a".repeat(64),
  bytes: 1_200_000,
  originalName: "firmware.bin",
  notes: null,
  uploadedBy: "ameya",
  uploadedAt: 0,
};

/** Records inserts and updates, and hands back incrementing ids. */
function fakeSql() {
  const log: { text: string; values: unknown[] }[] = [];
  let nextId = 1;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql: any = (strings: unknown, ...values: unknown[]) => {
    if (!Array.isArray(strings) || !("raw" in strings)) return { helper: strings };
    const text = (strings as string[]).join("?").replace(/\s+/g, " ").trim();
    log.push({ text, values });
    if (text.startsWith("insert into config_requests")) {
      return Promise.resolve([{ id: String(nextId++) }]);
    }
    return Promise.resolve([]);
  };
  sql.json = (v: unknown) => ({ json: v });
  return { sql, log };
}

type Published = { topic: string; payload: string; opts: { qos?: number; retain?: boolean } };

function fakeClient(published: Published[], fail?: string) {
  return {
    publish: (
      topic: string,
      payload: string,
      opts: { qos?: number; retain?: boolean },
      cb: (e?: Error) => void,
    ) => {
      published.push({ topic, payload, opts });
      cb(fail ? new Error(fail) : undefined);
    },
  } as unknown as MqttClient;
}

function manager(over: Partial<{ slug: string | null; fail: string; currentA: number }> = {}) {
  const published: Published[] = [];
  const silences: { pack: string; until: number }[] = [];
  const writes: string[] = [];
  const { sql, log } = fakeSql();
  const m = new ConfigManager(sql, fakeClient(published, over.fail), OPTS, {
    resolve: (deviceId) =>
      deviceId === "P1"
        ? { packId: 7, slug: over.slug === undefined ? "pack1" : over.slug, uid: "AABBCCDDEEFF" }
        : null,
    expectSilence: (pack, until) => silences.push({ pack, until }),
    latest: () => ({ currentA: over.currentA ?? 0, ageMs: 1000 }),
    settingsWritten: (pack) => writes.push(pack),
  });
  return { m, published, silences, log, writes };
}

const settled = () => new Promise((r) => setImmediate(r));

describe("topics", () => {
  it("fills the slug and builds a subscription", () => {
    assert.equal(topicFor(OPTS.setTopic, "pack1"), "emspl/a7f3c2/pack1/config/set");
    assert.equal(subscriptionFor(OPTS.ackTopic), "emspl/a7f3c2/+/config/ack");
  });
});

describe("validation", () => {
  it("accepts the supported values", () => {
    const v = validateSettings({ can_baud_kbps: 250, telemetry_interval_ms: 5000 });
    assert.ok(v.ok);
    assert.deepEqual(v.settings, { can_baud_kbps: 250, telemetry_interval_ms: 5000 });
    assert.equal(v.restarts, true, "a bitrate change restarts the device");
  });

  it("rejects out-of-range, non-integer and unknown fields", () => {
    for (const bad of [
      { can_baud_kbps: 1000 },
      { telemetry_interval_ms: 999 },
      { telemetry_interval_ms: 300_001 },
      { telemetry_interval_ms: 1500.5 },
      { wifi_password: "hunter2" },
      {},
      "nope",
    ]) {
      assert.equal(validateSettings(bad).ok, false, JSON.stringify(bad));
    }
  });

  it("knows which settings restart the device", () => {
    const v = validateSettings({ telemetry_interval_ms: 10_000 });
    assert.ok(v.ok);
    assert.equal(v.restarts, false);
  });

  it("reports the bound in the message, so the UI can show it", () => {
    const e = fieldError(FIELD_BY_KEY.telemetry_interval_ms, 500);
    // en-IN groups in lakhs, which is what an Indian user expects to read.
    assert.match(e ?? "", /1,000–3,00,000 ms/);
  });
});

describe("staleAfterMs", () => {
  it("never shrinks below the default but follows a long interval", () => {
    assert.equal(staleAfterMs(null, 60_000), 60_000);
    assert.equal(staleAfterMs(5_000, 60_000), 60_000);
    assert.equal(staleAfterMs(300_000, 60_000), 900_000);
  });
});

describe("parseAck", () => {
  it("reads the documented shape", () => {
    const a = parseAck({ device_id: "P1", request_id: 4, status: "accepted" });
    assert.deepEqual(a, {
      deviceId: "P1",
      requestId: 4,
      accepted: true,
      error: null,
      provisional: false,
      commandId: null,
    });
  });

  it("accepts the obvious variants and a string request id", () => {
    assert.equal(parseAck({ result: "rejected", reason: "bad value" }).accepted, false);
    assert.equal(parseAck({ ok: true }).accepted, true);
    assert.equal(parseAck({ accepted: false }).accepted, false);
    assert.equal(parseAck({ request_id: "12" }).requestId, 12);
    assert.equal(parseAck({ status: "rejected", error: "out of range" }).error, "out of range");
  });

  it("says nothing rather than guessing when the device does not report a result", () => {
    assert.equal(parseAck({ device_id: "P1" }).accepted, null);
    assert.equal(parseAck("junk").deviceId, null);
  });
});

describe("submit", () => {
  it("publishes at QoS 1 without retain, and records the request", async () => {
    const { m, published, log } = manager();
    const r = await m.submit("P1", { telemetry_interval_ms: 10_000 }, "admin");
    await settled();

    assert.equal(published.length, 1);
    assert.equal(published[0].topic, "emspl/a7f3c2/pack1/config/set");
    assert.deepEqual(JSON.parse(published[0].payload), {
      target_uid: "AABBCCDDEEFF",
      telemetry_interval_ms: 10_000,
    });
    assert.equal(published[0].opts.qos, 1);
    assert.equal(published[0].opts.retain, false, "a retained command would be reapplied on reconnect");
    assert.equal(r.id, 1);
    assert.equal(m.openRequests()[0].status, "sent");
    assert.ok(log.some((q) => q.text.startsWith("insert into config_requests")));
  });

  it("refuses a pack it cannot address", async () => {
    await assert.rejects(
      () => manager().m.submit("NOPE", { telemetry_interval_ms: 5000 }, "admin"),
      (e: ConfigError) => e.status === 404,
    );
    await assert.rejects(
      () => manager({ slug: null }).m.submit("P1", { telemetry_interval_ms: 5000 }, "admin"),
      (e: ConfigError) => e.status === 409 && /no topic known/.test(e.message),
    );
  });

  it("reports validation errors without publishing", async () => {
    const { m, published } = manager();
    await assert.rejects(
      () => m.submit("P1", { telemetry_interval_ms: 10 }, "admin"),
      (e: ConfigError) => e.status === 400 && e.details.length === 1,
    );
    assert.equal(published.length, 0);
  });

  it("will not queue a second request for a pack that has not answered", async () => {
    const { m } = manager();
    await m.submit("P1", { telemetry_interval_ms: 10_000 }, "admin");
    await settled();
    await assert.rejects(
      () => m.submit("P1", { telemetry_interval_ms: 20_000 }, "admin"),
      (e: ConfigError) => e.status === 409,
    );
  });

  it("marks the request failed when the publish does not get through", async () => {
    const { m } = manager({ fail: "not authorized" });
    await m.submit("P1", { telemetry_interval_ms: 10_000 }, "admin");
    await settled();
    assert.equal(m.openRequests().length, 0);
    assert.equal(m.stats.failed, 1);
  });
});

describe("acknowledgement", () => {
  it("applies a non-restarting setting straight away", async () => {
    const { m } = manager();
    const r = await m.submit("P1", { telemetry_interval_ms: 10_000 }, "admin");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", request_id: r.id, status: "accepted" });
    await settled();
    assert.equal(m.stats.applied, 1);
    assert.equal(m.openRequests().length, 0);
  });

  it("waits for telemetry after a restart, and tells the alert engine to expect the gap", async () => {
    const { m, silences } = manager();
    const r = await m.submit("P1", { can_baud_kbps: 250 }, "admin");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", request_id: r.id, status: "accepted" });
    await settled();

    assert.equal(m.openRequests()[0].status, "restarting");
    assert.equal(m.stats.applied, 0, "not applied until the pack is back");
    assert.equal(silences.length, 1, "the offline alert must be suppressed meanwhile");
    assert.equal(silences[0].pack, "P1");

    m.onTelemetry("P1");
    await settled();
    assert.equal(m.stats.applied, 1);
    assert.equal(m.openRequests().length, 0);
  });

  it("records a rejection with the device's reason", async () => {
    const { m } = manager();
    const r = await m.submit("P1", { telemetry_interval_ms: 10_000 }, "admin");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", {
      device_id: "P1",
      request_id: r.id,
      status: "rejected",
      error: "interval out of range",
    });
    await settled();
    assert.equal(m.stats.rejected, 1);
  });

  it("matches on the device when the firmware sends no request id", async () => {
    const { m } = manager();
    await m.submit("P1", { telemetry_interval_ms: 10_000 }, "admin");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "accepted" });
    await settled();
    assert.equal(m.stats.applied, 1);
  });

  it("falls back to the topic when the payload names no device either", async () => {
    const { m } = manager();
    await m.submit("P1", { telemetry_interval_ms: 10_000 }, "admin");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { status: "accepted" });
    await settled();
    assert.equal(m.stats.applied, 1);
  });

  it("ignores an acknowledgement it cannot place", async () => {
    const { m } = manager();
    m.handleAck("emspl/a7f3c2/pack9/config/ack", { device_id: "OTHER", status: "accepted" });
    await settled();
    assert.equal(m.stats.applied, 0);
  });
});

describe("timeouts", () => {
  it("gives up when the device never answers", async () => {
    const { m } = manager();
    const r = await m.submit("P1", { telemetry_interval_ms: 10_000 }, "admin");
    await settled();
    m.tick(r.requestedAt + OPTS.ackTimeoutMs - 1);
    assert.equal(m.stats.timedOut, 0);
    m.tick(r.requestedAt + OPTS.ackTimeoutMs);
    await settled();
    assert.equal(m.stats.timedOut, 1);
  });

  it("gives up when an acknowledged restart never comes back", async () => {
    const { m } = manager();
    const r = await m.submit("P1", { can_baud_kbps: 250 }, "admin");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { request_id: r.id, status: "accepted" });
    await settled();
    const acked = m.openRequests()[0].ackedAt ?? 0;
    m.tick(acked + OPTS.restartGraceMs);
    await settled();
    assert.equal(m.stats.timedOut, 1);
    assert.equal(m.stats.applied, 0);
  });
});

describe("settable fields", () => {
  it("still refuses a value in the wrong units", () => {
    // 2500 was the old millivolt spelling. In volts it is far out of range,
    // and rejecting it is what stops 25.00 V reaching a protection limit.
    const v = validateSettings({ bms_over_discharge_v: 2500 });
    assert.equal(v.ok, false);
    assert.match(v.ok === false ? v.errors[0] : "", /must be 2–3 V\/cell/);
  });

  it("refuses the whole request if any field is bad", () => {
    const v = validateSettings({ telemetry_interval_ms: 5000, bms_over_charge_v: 3650 });
    assert.equal(v.ok, false);
  });

  it("exposes every field whose scale is confirmed", () => {
    const keys = sendableFields().map((f) => f.key);
    // 24 less the low-temperature limit, which is held back until its
    // encoding is settled (the pack reports 60 for it), plus the gateway
    // restart added for sites nobody can drive to.
    assert.equal(keys.length, 24);
    assert.equal(keys.includes("bms_low_temperature_c"), false);
    assert.deepEqual(keys.slice(0, 5), [
      "device_id",
      "wifi_ssid",
      "wifi_password",
      "can_baud_kbps",
      "telemetry_interval_ms",
    ]);
    assert.ok(keys.includes("bms_over_discharge_v"));
  });

  it("offers 250 kbps only, so the BMS link cannot be silenced from here", () => {
    const f = FIELD_BY_KEY.can_baud_kbps;
    assert.equal(f.kind, "enum");
    assert.deepEqual(f.kind === "enum" ? f.values : [], [250]);
    assert.equal(validateSettings({ can_baud_kbps: 500 }).ok, false);
    assert.equal(validateSettings({ can_baud_kbps: 250 }).ok, true);
  });

  it("gives every BMS field a CAN command id, so firmware knows what to write", () => {
    for (const f of CONFIG_FIELDS.filter((x) => x.target === "bms")) {
      assert.match(f.canCommand ?? "", /^0x[0-9A-F]{2}$/, `${f.key} has no CAN command`);
    }
  });

  it("keeps the inverted balance encoding from the protocol", () => {
    // 0x08 is the one command where 2 means on and 1 means off.
    const f = FIELD_BY_KEY.bms_auto_balance;
    assert.equal(f.kind, "bool");
    if (f.kind === "bool") {
      assert.equal(f.onValue, 2);
      assert.equal(f.offValue, 1);
    }
  });

  it("bounds every protection setpoint", () => {
    for (const f of CONFIG_FIELDS.filter((x) => x.group === "protection")) {
      assert.ok(f.kind === "range" || f.kind === "enum", `${f.key} is unbounded`);
      if (f.kind === "range") {
        assert.ok(f.min < f.max, `${f.key} has a nonsense range`);
        assert.ok(fieldError(f, f.min - 1) !== null, `${f.key} accepts below its minimum`);
        assert.ok(fieldError(f, f.max + 1) !== null, `${f.key} accepts above its maximum`);
      }
    }
  });
});

describe("channel control", () => {
  it("has one channel command, not separate charge and discharge", () => {
    // The 192S protocol reports both MOS states but offers only 0x07 to switch.
    assert.equal(CONTROL_ACTIONS.length, 1);
    assert.equal(CONTROL_ACTIONS[0].canCommand, "0x07");
    assert.equal(CONTROL_ACTIONS[0].onValue, 1);
    assert.equal(CONTROL_ACTIONS[0].offValue, 2);
  });

  it("sends the raw value the protocol wants for each direction", () => {
    const off = validateControl("channel", "off");
    assert.equal(off.ok && off.raw, 2);
    const on = validateControl("channel", "on");
    assert.equal(on.ok && on.raw, 1);
  });

  it("still refuses an action whose firmware is not there", () => {
    // Nothing is pending today. The guard is what stops an action being
    // offered in the dashboard before the gateway can carry it out.
    const spec = { ...CONTROL_ACTIONS[0], pending: true };
    const saved = CONTROL_BY_ACTION.channel;
    CONTROL_BY_ACTION.channel = spec;
    try {
      const v = validateControl("channel", "off");
      assert.equal(v.ok, false);
      assert.match(v.ok === false ? v.error : "", /does not forward this yet/);
    } finally {
      CONTROL_BY_ACTION.channel = saved;
    }
  });

  it("rejects an unknown action or value", () => {
    assert.equal(validateControl("explode", "on").ok, false);
    assert.equal(validateControl("channel", "maybe").ok, false);
  });

  describe("interlock", () => {
    const fresh = (currentA: number | null) => ({ currentA, ageMs: 1_000 });

    it("will not open the channel under load", () => {
      const e = interlockError("off", fresh(-42));
      assert.match(e ?? "", /42\.0 A/);
      assert.match(e ?? "", /arc and weld/);
    });

    it("allows opening at rest", () => {
      assert.equal(interlockError("off", fresh(0.4)), null);
      assert.equal(interlockError("off", fresh(-4.9)), null);
    });

    it("allows closing even under load, since an open channel carries nothing", () => {
      assert.equal(interlockError("on", fresh(-80)), null);
    });

    it("will not switch blind on stale or missing telemetry", () => {
      assert.match(interlockError("off", null) ?? "", /state is unknown/);
      assert.match(interlockError("on", null) ?? "", /state is unknown/);
      assert.match(interlockError("off", { currentA: 0, ageMs: 10 * 60_000 }) ?? "", /600 s old/);
    });

    it("will not open when the pack reports no current at all", () => {
      assert.match(interlockError("off", fresh(null)) ?? "", /not reporting current/);
    });
  });

  it("carries an expiry, so a queued command cannot fire late", async () => {
    // The firmware must drop a command past expires_at; the broker keeps
    // queued messages for an offline device for up to 14 days.
    const { m, published } = manager();
    // Reach past the pending flag the way enabling the field later will.
    const spec = CONTROL_ACTIONS[0];
    const wasPending = spec.pending;
    (spec as { pending: boolean }).pending = false;
    try {
      const before = Date.now();
      await m.submitControl("P1", "channel", "off", "admin");
      await settled();
      assert.equal(published.length, 1);
      assert.equal(published[0].topic, "emspl/a7f3c2/pack1/control/set");
      assert.equal(published[0].opts.retain, false);
      const body = JSON.parse(published[0].payload);
      assert.equal(body.action, "channel");
      assert.equal(body.value, "off");
      assert.ok(body.expires_at >= before + OPTS.controlExpiryMs);
      assert.ok(body.request_id > 0);
    } finally {
      (spec as { pending: boolean }).pending = wasPending;
    }
  });

  it("enforces the interlock on the server, not just in the browser", async () => {
    const spec = CONTROL_ACTIONS[0];
    const wasPending = spec.pending;
    (spec as { pending: boolean }).pending = false;
    try {
      const published: { topic: string; payload: string; opts: { retain?: boolean } }[] = [];
      const { sql } = fakeSql();
      const m = new ConfigManager(sql, fakeClient(published), OPTS, {
        resolve: () => ({ packId: 7, slug: "pack1", uid: "AABBCCDDEEFF" }),
        expectSilence: () => {},
        latest: () => ({ currentA: -60, ageMs: 500 }),
      });
      await assert.rejects(
        () => m.submitControl("P1", "channel", "off", "admin"),
        (e: ConfigError) => e.status === 409 && /arc and weld/.test(e.message),
      );
      assert.equal(published.length, 0, "nothing may be published when the interlock blocks");
    } finally {
      (spec as { pending: boolean }).pending = wasPending;
    }
  });
});

describe("firmware updates", () => {
  it("names the target by UID, with an https URL and the image's hash", async () => {
    const { m, published, silences } = manager();
    const req = await m.submitOta("P1", IMAGE, "ameya");
    await settled();
    assert.equal(published.length, 1);
    assert.equal(published[0].topic, "emspl/a7f3c2/pack1/ota/command");
    assert.equal(published[0].opts.retain, false, "a retained OTA command would reflash on reconnect");
    assert.deepEqual(JSON.parse(published[0].payload), {
      target_uid: "AABBCCDDEEFF",
      version: "1.1.0",
      url: `https://bms.example.com/firmware/${IMAGE.sha256}.bin`,
      sha256: IMAGE.sha256,
    });
    assert.equal(req.kind, "ota");
    // The download blocks the firmware's loop and the reboot follows, so the
    // pack is quiet for minutes: without this it would be reported offline.
    assert.equal(silences.length, 1);
    assert.ok(silences[0].until >= Date.now() + OPTS.otaDownloadTimeoutMs);
  });

  it("refuses to start without a configured firmware URL", async () => {
    const { sql } = fakeSql();
    const m = new ConfigManager(sql, fakeClient([]), { ...OPTS, firmwareBaseUrl: "" }, {
      resolve: () => ({ packId: 7, slug: "pack1", uid: "AABBCCDDEEFF" }),
      expectSilence: () => {},
      latest: () => null,
    });
    await assert.rejects(
      () => m.submitOta("P1", IMAGE, "ameya"),
      (e: ConfigError) => e.status === 503 && /SITE_ADDRESS/.test(e.message),
    );
  });

  it("refuses a URL the device would not fetch", async () => {
    const { sql } = fakeSql();
    const m = new ConfigManager(sql, fakeClient([]), { ...OPTS, firmwareBaseUrl: "http://bms.local" }, {
      resolve: () => ({ packId: 7, slug: "pack1", uid: "AABBCCDDEEFF" }),
      expectSilence: () => {},
      latest: () => null,
    });
    await assert.rejects(
      () => m.submitOta("P1", IMAGE, "ameya"),
      (e: ConfigError) => /HTTPS/.test(e.message),
    );
  });

  it("refuses a pack whose hardware UID is unknown", async () => {
    const { sql } = fakeSql();
    const published: Published[] = [];
    const m = new ConfigManager(sql, fakeClient(published), OPTS, {
      resolve: () => ({ packId: 7, slug: "pack1", uid: null }),
      expectSilence: () => {},
      latest: () => null,
    });
    for (const send of [
      () => m.submitOta("P1", IMAGE, "ameya"),
      () => m.submit("P1", { telemetry_interval_ms: 10_000 }, "ameya"),
    ]) {
      await assert.rejects(send, (e: ConfigError) => e.status === 409 && /target_uid/.test(e.message));
    }
    assert.equal(published.length, 0, "a command with no target_uid is ignored by every device");
  });

  it("follows the device from downloading to installed to applied", async () => {
    const { m, silences } = manager();
    const req = await m.submitOta("P1", IMAGE, "ameya");
    await settled();

    m.handleOtaStatus("emspl/a7f3c2/pack1/ota/status", {
      device_uid: "AABBCCDDEEFF",
      status: "downloading",
      version: "1.1.0",
      current_version: "1.0.0",
    });
    assert.equal(req.status, "downloading");

    m.handleOtaStatus("emspl/a7f3c2/pack1/ota/status", {
      device_uid: "AABBCCDDEEFF",
      status: "installed",
      version: "1.1.0",
    });
    assert.equal(req.status, "restarting", "flashed is not applied until it comes back");

    // Back, reporting the version we sent.
    m.onTelemetry("P1", "1.1.0");
    await settled();
    assert.equal(req.status, "applied");
    assert.equal(m.stats.applied, 1);
    // Normal offline alerting resumes as soon as it is back.
    assert.ok(silences.at(-1)!.until <= Date.now());
  });

  it("calls it failed when the pack comes back on the old version", async () => {
    const { m } = manager();
    const req = await m.submitOta("P1", IMAGE, "ameya");
    await settled();
    m.handleOtaStatus("emspl/a7f3c2/pack1/ota/status", {
      device_uid: "AABBCCDDEEFF",
      status: "installed",
      version: "1.1.0",
    });
    // A board that fails its own check on boot rolls back and publishes again
    // as if nothing happened. Only the version tells us.
    m.onTelemetry("P1", "1.0.0");
    await settled();
    assert.equal(req.status, "failed");
    assert.match(req.error ?? "", /rolled back/);
  });

  it("does not call an update applied with no version to check", async () => {
    const { m } = manager();
    const req = await m.submitOta("P1", IMAGE, "ameya");
    await settled();
    m.handleOtaStatus("emspl/a7f3c2/pack1/ota/status", {
      device_uid: "AABBCCDDEEFF",
      status: "installed",
      version: "1.1.0",
    });
    m.onTelemetry("P1", null);
    await settled();
    assert.equal(req.status, "restarting");
  });

  it("reports what the device said when it refuses", async () => {
    const { m } = manager();
    const req = await m.submitOta("P1", IMAGE, "ameya");
    await settled();
    m.handleOtaStatus("emspl/a7f3c2/pack1/ota/status", {
      device_uid: "AABBCCDDEEFF",
      status: "rejected",
      version: "1.1.0",
      message: "OTA root CA is not configured in include/otaCredentials.h",
    });
    await settled();
    assert.equal(req.status, "rejected");
    assert.match(req.error ?? "", /otaCredentials\.h/);
  });

  it("gives the download minutes, not the acknowledgement timeout", async () => {
    const { m } = manager();
    const req = await m.submitOta("P1", IMAGE, "ameya");
    await settled();
    m.handleOtaStatus("emspl/a7f3c2/pack1/ota/status", {
      device_uid: "AABBCCDDEEFF",
      status: "downloading",
    });
    m.tick(Date.now() + OPTS.ackTimeoutMs + 1000);
    assert.equal(req.status, "downloading", "a 1.5 MB download outlasts the ack timeout");
    m.tick(Date.now() + OPTS.otaDownloadTimeoutMs + 1000);
    await settled();
    assert.equal(req.status, "timeout");
  });

  it("explains a silent timeout, since a bad command is never answered", async () => {
    const { m } = manager();
    const req = await m.submitOta("P1", IMAGE, "ameya");
    await settled();
    m.tick(Date.now() + OPTS.ackTimeoutMs + 1);
    await settled();
    assert.equal(req.status, "timeout");
    assert.match(req.error ?? "", /reported that only on its serial console/);
  });

  it("will not start a second rollout while one is in flight", async () => {
    const { m } = manager();
    await m.submitOta("P1", IMAGE, "ameya");
    await settled();
    await assert.rejects(
      () => m.submitOta("P1", IMAGE, "ameya"),
      (e: ConfigError) => e.status === 409 && /still waiting/.test(e.message),
    );
    await assert.rejects(
      () => m.submit("P1", { telemetry_interval_ms: 10_000 }, "ameya"),
      (e: ConfigError) => e.status === 409,
    );
  });

  it("never lets a late write move a finished request backwards", async () => {
    const { m, log } = manager();
    await m.submitOta("P1", IMAGE, "ameya");
    await settled();
    // Two updates for one request can be in flight at once — a device on the
    // same network answers in under a millisecond — and the pool gives no
    // ordering between connections. Every step but the last is guarded so a
    // late "sent" cannot overwrite the outcome.
    const sent = log.find((l) => l.text.startsWith("update config_requests") && l.values.length > 1);
    assert.ok(sent, log.map((l) => l.text).join("\n"));
    assert.match(sent.text, /status = any\(/);
  });

  it("does not mistake a config acknowledgement for an OTA status", async () => {
    const { m } = manager();
    const req = await m.submitOta("P1", IMAGE, "ameya");
    await settled();
    // Same pack, same moment, a configuration ack arrives: it must not be
    // matched to the open rollout.
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "accepted" });
    await settled();
    assert.equal(req.status, "sent");
  });
});

describe("renaming a pack", () => {
  it("matches the acknowledgement that comes back under the new name", async () => {
    const { m } = manager();
    const req = await m.submit("P1", { device_id: "EM_PACK_40S_02" }, "ameya");
    await settled();
    // The device applies the rename and acknowledges as its new self.
    m.handleAck("emspl/a7f3c2/pack1/config/ack", {
      device_id: "EM_PACK_40S_02",
      status: "accepted",
      device_id_changed: true,
    });
    await settled();
    assert.equal(req.status, "applied", "the ack is matched on the topic when the name has changed");
  });

  it("refuses to guess when two packs share a topic", async () => {
    const { sql } = fakeSql();
    const published: Published[] = [];
    // Two boards, one hardcoded topic — which is how the firmware ships.
    const m = new ConfigManager(sql, fakeClient(published), OPTS, {
      resolve: (d: string) => ({ packId: d === "P1" ? 7 : 8, slug: "pack1", uid: `AABBCCDDEE0${d.at(-1)}` }),
      expectSilence: () => {},
      latest: () => null,
    });
    const a = await m.submit("P1", { device_id: "RENAMED_1" }, "ameya");
    const b = await m.submit("P2", { device_id: "RENAMED_2" }, "ameya");
    await settled();
    // An ack under a name we have never seen: it belongs to one of the two
    // renames and there is no way to tell which.
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "RENAMED_1", status: "accepted" });
    await settled();
    assert.equal(a.status, "sent");
    assert.equal(b.status, "sent");
  });

  it("sends the new name as text, within the firmware's own limits", () => {
    const v = validateSettings({ device_id: "EM_PACK_40S_02" });
    assert.ok(v.ok);
    assert.deepEqual(v.settings, { device_id: "EM_PACK_40S_02" });
    assert.equal(v.restarts, false);
    for (const bad of ["", "   ", "a b", "pack#1", "x".repeat(32), 42]) {
      assert.equal(validateSettings({ device_id: bad }).ok, false, JSON.stringify(bad));
    }
  });
});

describe("BMS setpoint units", () => {
  it("encodes in the resolution the wire carries, not millivolts", () => {
    const v = FIELD_BY_KEY.bms_over_discharge_v;
    // 2.3 * 100 is 229.99999999999997 in floating point. One count low on a
    // protection limit is a silly way to lose.
    assert.equal(canEncode(v, 2.3), 230);
    assert.equal(canEncode(FIELD_BY_KEY.bms_over_charge_v, 3.45), 345);
    assert.equal(canEncode(FIELD_BY_KEY.bms_over_current_a, 125), 1250);
    assert.equal(canEncode(FIELD_BY_KEY.bms_capacity_ah, 45), 450);
    assert.equal(canEncode(FIELD_BY_KEY.bms_series_count, 57), 57);
  });

  it("accepts the settings a real pack was found running", () => {
    // Read off a 57S pack's own configuration app.
    for (const [key, value] of [
      ["bms_over_discharge_v", 2.3],
      ["bms_over_charge_v", 3.45],
      ["bms_over_current_a", 125],
      ["bms_capacity_ah", 45],
      ["bms_charge_recovery_v", 3.3],
      ["bms_discharge_recovery_v", 2.55],
      ["bms_power_off_v", 2],
      ["bms_power_off_delay_s", 600],
      ["bms_cell_diff_v", 5],
      ["bms_precharge_delay_s", 2],
      ["bms_series_count", 57],
      ["bms_over_temperature_c", 60],
      ["bms_fan_start_c", 40],
      ["bms_ptc_start_c", 0],
      ["bms_hall_sensor", 2],
      // The one the original 3.70 V ceiling would have refused.
      ["bms_balance_start_v", 3.78],
    ] as const) {
      assert.equal(fieldError(FIELD_BY_KEY[key], value), null, `${key} = ${value}`);
    }
  });

  it("refuses a value finer than the wire can carry", () => {
    assert.match(fieldError(FIELD_BY_KEY.bms_over_discharge_v, 2.305) ?? "", /finest step/);
    assert.match(fieldError(FIELD_BY_KEY.bms_over_current_a, 125.55) ?? "", /finest step/);
    assert.equal(fieldError(FIELD_BY_KEY.bms_over_current_a, 125.5), null);
  });

  it("still refuses anything outside the field's range", () => {
    assert.notEqual(fieldError(FIELD_BY_KEY.bms_over_discharge_v, 2_500), null);
    assert.notEqual(fieldError(FIELD_BY_KEY.bms_over_charge_v, 4), null);
    assert.notEqual(fieldError(FIELD_BY_KEY.bms_capacity_ah, 9_000), null);
  });

  it("sends every BMS field whose scale a live pack has confirmed", () => {
    const bms = CONFIG_FIELDS.filter((f) => f.target === "bms");
    assert.equal(bms.length, 19);
    // One exception, and only one: the low-temperature limit, which the
    // pack reports as 60 — a value that fits neither reading of the
    // protocol's -100..0.
    assert.deepEqual(
      bms.filter((f) => f.pending).map((f) => f.key),
      ["bms_low_temperature_c"],
    );
    assert.equal(validateSettings({ bms_over_discharge_v: 2.3 }).ok, true);
  });

  it("turns settings into the frames the BMS expects", () => {
    // The values BMS_7823ADD5D8C4 reported on 9 Dec, sent back unchanged.
    const v = validateSettings({
      bms_over_discharge_v: 2.45,
      bms_over_charge_v: 3.55,
      bms_over_current_a: 30,
      bms_over_temperature_c: 45,
      bms_capacity_ah: 100,
      bms_series_count: 40,
    });
    assert.ok(v.ok);
    assert.deepEqual(
      bmsWrites(v.settings).map((w) => [w.key, w.parameterId, w.valueRaw]),
      [
        ["bms_over_discharge_v", 0x01, 245],
        ["bms_over_charge_v", 0x05, 355],
        ["bms_over_current_a", 0x02, 300],
        ["bms_over_temperature_c", 0x06, 450],
        ["bms_capacity_ah", 0x03, 1000],
        ["bms_series_count", 0x04, 40],
      ],
    );
  });

  it("keeps the inverted on/off encoding of the balancing command", () => {
    // 0x08 is the one command in the protocol where 2 is on and 1 is off.
    for (const value of [2, 1]) {
      const v = validateSettings({ bms_auto_balance: value });
      assert.ok(v.ok);
      assert.deepEqual(bmsWrites(v.settings), [
      { key: "bms_auto_balance", parameterId: 0x08, valueRaw: value },
    ]);
    }
  });

  it("leaves the gateway's own settings off the CAN bus", () => {
    const v = validateSettings({ telemetry_interval_ms: 30_000, device_id: "PACK_A" });
    assert.ok(v.ok);
    assert.deepEqual(bmsWrites(v.settings), []);
  });
});

describe("writing a setpoint to the BMS", () => {
  const sp = (over: Record<string, number> = {}) => ({
    over_discharge: 245,
    over_current: 300,
    over_temperature: 450,
    ...over,
  });

  it("publishes the frames and waits rather than calling it applied", async () => {
    const { m, published } = manager();
    const req = await m.submit("P1", { bms_over_discharge_v: 2.5 }, "ameya");
    await settled();
    assert.deepEqual(JSON.parse(published[0].payload), {
      target_uid: "AABBCCDDEEFF",
      bms_parameter_id: 1,
      value_raw: 250,
      confirm_bms_write: "CONFIRM_BMS_PARAMETER_WRITE",
    });

    // The gateway says it put the frame on CAN. That is not the BMS
    // agreeing to it.
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "accepted" });
    await settled();
    assert.equal(req.status, "verifying");
  });

  it("never mixes a gateway setting with a parameter write", async () => {
    // The firmware refuses a request carrying both, so a combined change
    // has to be split or neither half lands.
    const { m, published } = manager();
    await m.submit("P1", { telemetry_interval_ms: 30_000, bms_over_discharge_v: 2.5 }, "ameya");
    await settled();
    assert.equal(published.length, 2);
    const bodies = published.map((x) => JSON.parse(x.payload));
    assert.deepEqual(bodies[0], { target_uid: "AABBCCDDEEFF", telemetry_interval_ms: 30_000 });
    assert.deepEqual(bodies[1], {
      target_uid: "AABBCCDDEEFF",
      bms_parameter_id: 1,
      value_raw: 250,
      confirm_bms_write: "CONFIRM_BMS_PARAMETER_WRITE",
    });
    for (const b of bodies) {
      assert.equal(
        "bms_parameter_id" in b && "telemetry_interval_ms" in b,
        false,
        "no message may carry both",
      );
    }
  });

  it("would send a sub-zero temperature as a signed number", () => {
    // 0x18 is the one signed parameter. The firmware does the two's
    // complement itself; doing it here as well would send 65436 and be
    // refused as out of range. The field is held back for now, so this
    // checks the encoding rather than a publish.
    const f = FIELD_BY_KEY.bms_low_temperature_c;
    assert.equal(canEncode(f, -20), -20);
    assert.equal(BMS_REMOTE_WRITABLE.has(0x18), true);
  });

  it("names the parameter the device refused", async () => {
    const { m } = manager();
    const req = await m.submit("P1", { bms_over_discharge_v: 2.5 }, "ameya");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", {
      device_id: "P1",
      status: "rejected",
      reason: "BMS telemetry is stale",
      command_id: 1,
    });
    await settled();
    assert.equal(req.status, "rejected");
    assert.match(req.error ?? "", /stale/);
    assert.match(req.error ?? "", /0x1/);
  });

  it("does not finish while an acknowledgement is still out", async () => {
    const { m } = manager();
    const req = await m.submit(
      "P1",
      { bms_over_discharge_v: 2.5, bms_over_temperature_c: 50 },
      "ameya",
    );
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "sent_to_can_driver" });
    await settled();
    assert.equal(req.status, "sent", "one of two is not the whole request");
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "sent_to_can_driver" });
    await settled();
    assert.equal(req.status, "verifying");
  });

  it("is applied once the pack reports the value back", async () => {
    const { m } = manager();
    const req = await m.submit("P1", { bms_over_discharge_v: 2.5 }, "ameya");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "accepted" });
    await settled();

    // Still the old value: not yet.
    m.onTelemetry("P1", null, sp());
    await settled();
    assert.equal(req.status, "verifying");

    m.onTelemetry("P1", null, sp({ over_discharge: 250 }));
    await settled();
    assert.equal(req.status, "applied");
  });

  it("does not judge a mismatch until the wait is over", async () => {
    // A broadcast composed before our write landed still shows the old
    // value. Failing on that would reject writes that were about to work.
    const { m } = manager();
    const req = await m.submit("P1", { bms_over_discharge_v: 2.9 }, "ameya");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "accepted" });
    await settled();
    m.onTelemetry("P1", null, sp());
    await settled();
    assert.equal(req.status, "verifying");
    // It arrives a moment later.
    m.onTelemetry("P1", null, sp({ over_discharge: 290 }));
    await settled();
    assert.equal(req.status, "applied");
  });

  it("is rejected when the BMS is still reporting the old value at the end", async () => {
    // A setpoint outside the BMS's own range is dropped without a word.
    // The only way to know is that it goes on reporting the old one.
    const { m } = manager();
    const req = await m.submit("P1", { bms_over_discharge_v: 2.9 }, "ameya");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "accepted" });
    await settled();
    // Twice: one broadcast may predate the write, so a single mismatch is
    // not evidence. Two is.
    m.onTelemetry("P1", null, sp());
    m.onTelemetry("P1", null, sp());
    m.tick(Date.now() + OPTS.verifyTimeoutMs + 1000);
    await settled();
    assert.equal(req.status, "rejected");
    assert.match(req.error ?? "", /still reporting over_discharge=245 not 290/);
    assert.match(req.error ?? "", /out of its own range/);
  });

  it("times out rather than hanging when the pack never reports", async () => {
    const { m } = manager();
    const req = await m.submit("P1", { bms_over_discharge_v: 2.5 }, "ameya");
    await settled();
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "accepted" });
    await settled();
    m.tick(Date.now() + OPTS.verifyTimeoutMs + 1000);
    await settled();
    assert.equal(req.status, "timeout");
    assert.match(req.error ?? "", /has not broadcast these settings since/);
  });

  it("checks every field in one request before calling any of it applied", async () => {
    const { m } = manager();
    const req = await m.submit(
      "P1",
      { bms_over_discharge_v: 2.5, bms_over_temperature_c: 50 },
      "ameya",
    );
    await settled();
    // Two parameters means two messages, so two acknowledgements: the
    // firmware will not take both in one request.
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "sent_to_can_driver" });
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "sent_to_can_driver" });
    await settled();
    // One of the two took; the other did not, and that only counts once
    // the pack has had its chance.
    m.onTelemetry("P1", null, sp({ over_discharge: 250 }));
    await settled();
    assert.equal(req.status, "verifying");
    m.onTelemetry("P1", null, sp({ over_discharge: 250 }));
    await settled();
    m.tick(Date.now() + OPTS.verifyTimeoutMs + 1000);
    await settled();
    assert.equal(req.status, "rejected");
    assert.match(req.error ?? "", /over_temperature=450 not 500/);
    assert.equal(/over_discharge/.test(req.error ?? ""), false, "the one that took is not named");
  });

  it("refuses a parameter the firmware will not write", async () => {
    // Automatic balancing (0x08) is not on the supplier's allow-list, so
    // the device would refuse it. Better to say so before anything is
    // published than to half-apply a request and report a refusal later.
    const { m, published } = manager();
    await assert.rejects(
      () => m.submit("P1", { bms_auto_balance: 2 }, "ameya"),
      (e: Error & { details?: string[] }) => {
        assert.match(e.details?.join(" ") ?? "", /bms_auto_balance.*0x08/);
        return true;
      },
    );
    assert.equal(published.length, 0, "nothing goes out");
  });

  it("leaves a gateway-only change alone", async () => {
    const { m, published } = manager();
    const req = await m.submit("P1", { telemetry_interval_ms: 30_000 }, "ameya");
    await settled();
    assert.equal("bms_parameter_id" in JSON.parse(published[0].payload), false);
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "accepted" });
    await settled();
    assert.equal(req.status, "applied");
  });
});

describe("setpoint consistency", () => {
  /** Tells the manager what the pack is currently broadcasting. */
  function reporting(m: ConfigManager, seen: Record<string, number>) {
    m.onTelemetry("P1", null, seen);
  }

  const sane = {
    over_discharge: 250,
    discharge_recovery: 280,
    over_charge: 365,
    charge_recovery: 340,
    over_current: 1000,
    over_temperature: 550,
  };

  it("refuses a recovery point that would make the pack chatter", async () => {
    const { m } = manager();
    reporting(m, sane);
    // 2.40 V recovery against a 2.50 V cut-off: it would re-close straight
    // back into the condition that tripped it.
    await assert.rejects(
      () => m.submit("P1", { bms_discharge_recovery_v: 2.4 }, "ameya"),
      (e: ConfigError) => {
        assert.match(e.details.join(" "), /not above the over-discharge cut-off/);
        return true;
      },
    );
  });

  it("checks the write against what the pack would be running, not the write alone", async () => {
    const { m } = manager();
    reporting(m, sane);
    // Raising the cut-off above the recovery the pack already has is the
    // same fault approached from the other side.
    await assert.rejects(
      () => m.submit("P1", { bms_over_discharge_v: 2.9 }, "ameya"),
      (e: ConfigError) => /chatter|not above/.test(e.details.join(" ")),
    );
  });

  it("allows the pair when both move together", async () => {
    const { m, published } = manager();
    reporting(m, sane);
    const req = await m.submit(
      "P1",
      { bms_over_discharge_v: 2.9, bms_discharge_recovery_v: 3.1 },
      "ameya",
    );
    assert.ok(!isFinal(req.status), "the request should have gone out");
    // One message per parameter now, but still one request: the pair is
    // judged together before anything is published, which is what stops
    // half of it going out and leaving the pack inconsistent.
    assert.deepEqual(
      published.map((p) => {
        const b = JSON.parse(p.payload);
        return [b.bms_parameter_id, b.value_raw];
      }),
      [
        [0x01, 290],
        [0x0b, 310],
      ],
      "both halves of the pair should go out",
    );
  });

  it("still lets a pack with an existing bad limit be corrected", async () => {
    const { m } = manager();
    // No over-current limit at all: the pack is already unsafe. A write
    // that does not make it worse must still go through, or the dashboard
    // could never fix it.
    reporting(m, { ...sane, over_current: 0 });
    const req = await m.submit("P1", { bms_over_temperature_c: 50 }, "ameya");
    assert.ok(!isFinal(req.status));
  });

  it("says nothing when the pack has not broadcast its limits yet", async () => {
    const { m } = manager();
    const req = await m.submit("P1", { bms_discharge_recovery_v: 2.4 }, "ameya");
    assert.ok(!isFinal(req.status));
  });

  it("tells the alert engine about our own write before publishing", async () => {
    const { m, writes } = manager();
    reporting(m, sane);
    await m.submit("P1", { bms_over_temperature_c: 50 }, "ameya");
    assert.deepEqual(writes, ["P1"]);
  });

  it("says nothing to the alert engine about a gateway-only change", async () => {
    const { m, writes } = manager();
    await m.submit("P1", { telemetry_interval_ms: 30_000 }, "ameya");
    assert.deepEqual(writes, []);
  });
});

describe("channel control, end to end", () => {
  const ackTopic = "emspl/a7f3c2/pack1/control/ack";

  it("publishes the action, an expiry and the device it is for", async () => {
    const { m, published } = manager();
    await m.submitControl("P1", "channel", "off", "ameya");
    await settled();
    assert.equal(published[0].topic, "emspl/a7f3c2/pack1/control/set");
    const body = JSON.parse(published[0].payload);
    assert.equal(body.action, "channel");
    assert.equal(body.value, "off");
    assert.equal(body.target_uid, "AABBCCDDEEFF");
    assert.ok(body.expires_at > Date.now(), "a control command must carry an expiry");
    assert.equal(published[0].opts.retain, false, "a retained switch command would re-fire on reconnect");
  });

  it("does not call it applied on the gateway's word alone", async () => {
    const { m } = manager();
    const req = await m.submitControl("P1", "channel", "off", "ameya");
    await settled();
    m.handleAck(ackTopic, { device_id: "P1", status: "accepted", action: "channel", value: "off" });
    await settled();
    assert.equal(req.status, "verifying");
  });

  it("is applied once the pack reports the channel where it was asked to be", async () => {
    const { m } = manager();
    const req = await m.submitControl("P1", "channel", "off", "ameya");
    await settled();
    m.handleAck(ackTopic, { device_id: "P1", status: "accepted" });
    await settled();
    m.onTelemetry("P1", null, null, false); // channel open, as asked
    await settled();
    assert.equal(req.status, "applied");
  });

  it("ignores a reading that still shows the old state", async () => {
    const { m } = manager();
    const req = await m.submitControl("P1", "channel", "on", "ameya");
    await settled();
    m.handleAck(ackTopic, { device_id: "P1", status: "accepted" });
    await settled();
    m.onTelemetry("P1", null, null, false); // not closed yet
    await settled();
    assert.equal(req.status, "verifying", "one slow reading is not a failure");
    m.onTelemetry("P1", null, null, true);
    await settled();
    assert.equal(req.status, "applied");
  });

  it("fails the request when the BMS quietly declines to close", async () => {
    // The case that matters: asking to close while a protection is still
    // latched. The BMS ignores it and says nothing, so without the
    // read-back the dashboard would report a closed channel that is open.
    const { m } = manager();
    const req = await m.submitControl("P1", "channel", "on", "ameya");
    await settled();
    m.handleAck(ackTopic, { device_id: "P1", status: "accepted" });
    await settled();
    m.onTelemetry("P1", null, null, false);
    m.onTelemetry("P1", null, null, false);
    await settled();
    assert.equal(req.status, "rejected");
    assert.match(req.error ?? "", /still says its channel is open/);
    assert.match(req.error ?? "", /protection is latched/);
  });

  it("fails it when the gateway could not put the frame on the bus", async () => {
    const { m } = manager();
    const req = await m.submitControl("P1", "channel", "off", "ameya");
    await settled();
    m.handleAck(ackTopic, {
      device_id: "P1",
      status: "error",
      reason: "CAN write failed, the channel was not switched",
    });
    await settled();
    assert.equal(req.status, "rejected");
    assert.match(req.error ?? "", /CAN write failed/);
  });

  it("will not open the channel under load, before anything is published", async () => {
    const { m, published } = manager({ currentA: 42 });
    await assert.rejects(
      () => m.submitControl("P1", "channel", "off", "ameya"),
      (e: ConfigError) => {
        assert.equal(e.status, 409);
        assert.match(e.message, /opening the channel under load/);
        return true;
      },
    );
    assert.deepEqual(published, [], "nothing should reach the broker");
  });
});

describe("giving up on a request", () => {
  const ackTopic = "emspl/a7f3c2/pack1/config/ack";
  const otaTopic = "emspl/a7f3c2/pack1/ota/status";

  it("closes an open request as cancelled, naming who stopped waiting", async () => {
    const { m } = manager();
    const req = await m.submit("P1", { telemetry_interval_ms: 30_000 }, "ameya");
    await settled();
    await m.cancel(req.id, "ameya");
    assert.equal(req.status, "cancelled");
    assert.match(req.error ?? "", /cancelled by ameya/);
  });

  it("frees the pack for another request", async () => {
    const { m } = manager();
    const first = await m.submit("P1", { telemetry_interval_ms: 30_000 }, "ameya");
    await settled();
    // One open request per pack, so this is the thing cancelling has to fix.
    await assert.rejects(() => m.submit("P1", { telemetry_interval_ms: 20_000 }, "ameya"));
    await m.cancel(first.id, "ameya");
    const second = await m.submit("P1", { telemetry_interval_ms: 20_000 }, "ameya");
    assert.ok(!isFinal(second.status));
  });

  it("cancels a download, which does not stop the pack flashing it", async () => {
    const { m } = manager();
    const req = await m.submitOta("P1", IMAGE, "ameya");
    await settled();
    m.handleOtaStatus(otaTopic, { device_uid: "AABBCCDDEEFF", phase: "downloading" });
    await settled();
    assert.equal(req.status, "downloading");

    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
    try {
      await m.cancel(req.id, "ameya");
    } finally {
      console.warn = realWarn;
    }

    assert.equal(req.status, "cancelled");
    assert.ok(
      warnings.some((w) => /will finish and flash it regardless/.test(w)),
      "cancelling a download must say plainly that it changes nothing on the pack",
    );
  });

  it("refuses to cancel something already finished", async () => {
    const { m } = manager();
    const req = await m.submit("P1", { telemetry_interval_ms: 30_000 }, "ameya");
    await settled();
    m.handleAck(ackTopic, { device_id: "P1", status: "accepted" });
    await settled();
    assert.equal(req.status, "applied");
    await assert.rejects(
      () => m.cancel(req.id, "ameya"),
      (e: ConfigError) => e.status === 409,
    );
  });

  it("does not count a cancelled request as a failure", async () => {
    const { m } = manager();
    const before = m.stats.failed;
    const req = await m.submit("P1", { telemetry_interval_ms: 30_000 }, "ameya");
    await settled();
    await m.cancel(req.id, "ameya");
    assert.equal(m.stats.failed, before, "a person giving up is not the device failing");
  });
});

describe("verification waits on evidence, not on a clock", () => {
  /** The pack's reported setpoints, with overrides. */
  const sp = (over: Record<string, number> = {}) => ({
    over_discharge: 245,
    over_temperature: 450,
    ...over,
  });

  // The bug this guards: a pack reporting once a minute cannot disprove
  // anything inside the thirty-second control window, so whether a switch
  // "worked" came down to where it landed in the reporting cycle — the
  // same command passing and failing minutes apart, and the failure
  // blaming the BMS for a latched protection that did not exist.
  const ackTopic = "emspl/a7f3c2/pack1/config/ack";

  it("does not call a channel switch refused when the pack has not reported", async () => {
    const { m } = manager();
    const req = await m.submitControl("P1", "channel", "on", "ameya");
    await settled();
    m.handleAck(ackTopic, { device_id: "P1", status: "accepted" });
    await settled();
    // Slow pack: nothing at all before the window expires.
    m.tick(Date.now() + OPTS.controlVerifyTimeoutMs + 1000);
    await settled();
    assert.equal(req.status, "timeout", "silence is not a refusal");
    assert.match(req.error ?? "", /has not reported since/);
    assert.equal(
      /protection is latched/.test(req.error ?? ""),
      false,
      "must not assert a cause it has no evidence for",
    );
  });

  it("does not call a setpoint refused on a single stale-looking broadcast", async () => {
    const { m } = manager();
    const req = await m.submit("P1", { bms_over_discharge_v: 2.9 }, "ameya");
    await settled();
    m.handleAck(ackTopic, { device_id: "P1", status: "accepted" });
    await settled();
    // One broadcast, still the old value — it may have been composed
    // before the write landed.
    m.onTelemetry("P1", null, sp());
    m.tick(Date.now() + OPTS.verifyTimeoutMs + 1000);
    await settled();
    assert.equal(req.status, "timeout");
    assert.match(req.error ?? "", /too few to tell a refusal from a slow broadcast/);
  });
});

describe("the Wi-Fi password is not ours to keep", () => {
  it("never stores or logs it, but does send it", async () => {
    const { m, published, log } = manager();
    await m.submit("P1", { wifi_ssid: "Nath_Bsnl", wifi_password: "hunter2hunter2" }, "ameya");
    await settled();

    // The pack needs the real thing.
    const body = JSON.parse(published[0].payload);
    assert.equal(body.wifi_password, "hunter2hunter2");
    assert.equal(body.wifi_ssid, "Nath_Bsnl");

    // Nothing that outlives the request may carry it: not the row, not the
    // log line. The SSID is fine — it is broadcast over the air anyway.
    const persisted = JSON.stringify(log);
    assert.equal(
      /hunter2hunter2/.test(persisted),
      false,
      "the password reached the database",
    );
    assert.ok(/Nath_Bsnl/.test(persisted), "the SSID should still be recorded");
  });

  it("redacts it in the stored settings rather than dropping the field", () => {
    const red = redactSecrets({ wifi_ssid: "Nath_Bsnl", wifi_password: "hunter2hunter2" });
    assert.equal(red.wifi_password, "(not stored)");
    assert.equal(red.wifi_ssid, "Nath_Bsnl");
  });

  it("holds the firmware's own length limits", () => {
    assert.equal(validateSettings({ wifi_password: "short" }).ok, false, "WPA needs 8+");
    assert.equal(validateSettings({ wifi_ssid: "" }).ok, false);
    assert.equal(validateSettings({ wifi_ssid: "x".repeat(33) }).ok, false);
    assert.equal(validateSettings({ wifi_ssid: "Nath_Bsnl" }).ok, true);
    // Spaces are legal in an SSID and must not be rejected.
    assert.equal(validateSettings({ wifi_ssid: "Nath BSNL 5G" }).ok, true);
  });
});

describe("a change the pack has to go away and test", () => {
  const ackTopic = "emspl/a7f3c2/pack1/config/ack";

  it("waits for the second word rather than calling it applied", async () => {
    const { m, silences } = manager();
    const req = await m.submit("P1", { wifi_ssid: "New_Net", wifi_password: "password123" }, "ameya");
    await settled();

    // The pack must leave the current network to find out whether the new
    // one works, so its first answer cannot be the final one.
    m.handleAck(ackTopic, {
      device_id: "P1",
      status: "pending",
      reason: "Testing new Wi-Fi credentials.",
    });
    await settled();
    assert.equal(req.status, "restarting");
    assert.ok(silences.length > 0, "telemetry will stop, so the offline alert must be held");

    m.handleAck(ackTopic, {
      device_id: "P1",
      status: "accepted",
      reason: "New Wi-Fi credentials connected successfully and were saved to NVS",
    });
    await settled();
    assert.equal(req.status, "applied");
  });

  it("treats a rollback as the failure it is", async () => {
    const { m } = manager();
    const req = await m.submit("P1", { wifi_ssid: "Typo_Net", wifi_password: "password123" }, "ameya");
    await settled();
    m.handleAck(ackTopic, { device_id: "P1", status: "pending" });
    await settled();
    m.handleAck(ackTopic, {
      device_id: "P1",
      status: "rejected_rolled_back",
      reason: "New credentials failed; previous credentials restored",
    });
    await settled();
    assert.equal(req.status, "rejected");
    assert.match(req.error ?? "", /previous credentials restored/);
  });

  it("does not start a second change while one is being tested", async () => {
    const { m } = manager();
    const req = await m.submit("P1", { wifi_ssid: "A_Net", wifi_password: "password123" }, "ameya");
    await settled();
    m.handleAck(ackTopic, { device_id: "P1", status: "busy", reason: "Another change is in progress" });
    await settled();
    assert.equal(req.status, "rejected");
  });
});

describe("the low-temperature limit, which is signed", () => {
  // The field itself is held back (the pack reports 60 for it, which fits
  // neither sign), so validateSettings refuses it outright. The range
  // logic is still tested, because it is what will run the day the
  // encoding is confirmed and the field is let out.
  const low = FIELD_BY_KEY.bms_low_temperature_c;

  it("is not sendable while its encoding is unconfirmed", () => {
    const v = validateSettings({ bms_low_temperature_c: -20 });
    assert.equal(v.ok, false);
  });

  it("allows a value below zero once the field is let out", () => {
    assert.equal(fieldError(low, -20), null);
  });

  it("still refuses one outside the protocol's range", () => {
    assert.ok(fieldError(low, -120));
    assert.ok(fieldError(low, 5));
  });

  it("keeps every other parameter unsigned", () => {
    // A negative count anywhere else is refused by the device, so it has
    // no business leaving here.
    assert.equal(validateSettings({ bms_over_current_a: -30 }).ok, false);
  });
});

describe("restarting a gateway from the dashboard", () => {
  it("goes out as a gateway setting, on its own", async () => {
    // The way back from a board that has stopped hearing its BMS and
    // cannot fix itself, at a site nobody can drive to.
    const { m, published } = manager();
    await m.submit("P1", { reboot: 1 }, "ameya");
    await settled();
    assert.equal(published.length, 1);
    assert.deepEqual(JSON.parse(published[0].payload), {
      target_uid: "AABBCCDDEEFF",
      reboot: 1,
    });
  });

  it("is treated as a restart, so the pack is not called offline for it", async () => {
    const { m, silences } = manager();
    const req = await m.submit("P1", { reboot: 1 }, "ameya");
    await settled();
    assert.equal(req.restarts, true);
    m.handleAck("emspl/a7f3c2/pack1/config/ack", { device_id: "P1", status: "accepted" });
    await settled();
    assert.equal(req.status, "restarting");
    assert.equal(silences.length, 1, "the alert engine is told to expect silence");
  });

  it("sending it off does nothing to the pack", async () => {
    // The field is a toggle on a form, so it can be sent as 0. The
    // firmware ignores that, and nothing here should pretend otherwise.
    const { m, published } = manager();
    await m.submit("P1", { reboot: 0 }, "ameya");
    await settled();
    assert.deepEqual(JSON.parse(published[0].payload).reboot, 0);
  });
});

describe("the restart button's payload", () => {
  it("is a gateway setting and nothing else", async () => {
    // The button posts to /api/config with exactly this, so a mis-wired
    // button cannot carry a setpoint along with the restart.
    const { m, published } = manager();
    await m.submit("P1", { reboot: 1 }, "ameya");
    await settled();
    assert.deepEqual(Object.keys(JSON.parse(published[0].payload)).sort(), [
      "reboot",
      "target_uid",
    ]);
  });

  it("is still refused for a commissioning login", async () => {
    // Restarting a board is not part of putting it on a network, and the
    // commissioning endpoint builds its settings from scratch, so the key
    // cannot travel on it.
    const { wifiRequest } = await import("../lib/commission.ts");
    const r = wifiRequest({ device_id: "P1", wifi_ssid: "x", wifi_password: "12345678", reboot: 1 });
    assert.ok(r.ok);
    assert.deepEqual(Object.keys(r.settings).sort(), ["wifi_password", "wifi_ssid"]);
  });
});
