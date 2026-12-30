import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AlertEngine, type AlertEvent, type AlertOptions, duration, type SystemHealth } from "../ingest/alerts.ts";
import { Notifier, toMessages } from "../ingest/notifier.ts";
import { cleanParam, normalizeNumber, templateBody, WhatsAppError, WhatsAppSender } from "../ingest/whatsapp.ts";
import { parseReading } from "../lib/telemetry.ts";

const T0 = Date.UTC(2026, 10, 14, 6, 30, 0);
const S = 1000;
const MIN = 60 * S;

const OPTS: AlertOptions = {
  alarmDebounceMs: 10 * S,
  cellDebounceMs: 120 * S,
  channelDebounceMs: 30 * S,
  channelStuckMs: 30 * MIN,
  channelFlapTrips: 3,
  channelFlapWindowMs: 60 * MIN,
  setpointWriteGraceMs: 15 * MIN,
  setpointChangeHoldMs: 30 * MIN,
  setpointDebounceMs: 60 * S,
  tempDebounceMs: 30 * S,
  tempMarginC: 5,
  tempFallbackC: 45,
  tempCapC: 55,
  bmsTempScale: 10,
  currentMarginPct: 10,
  currentFallbackA: 0,
  currentDebounceMs: 10 * S,
  bmsCurrentScale: 10,
  cellLowMarginV: 0.1,
  cellLowFallbackV: 2.8,
  cellLowFloorV: 2.5,
  cellLowDebounceMs: 10 * S,
  bmsVoltScale: 100,
  tempRiseC: 5,
  tempRiseWindowMs: 60 * S,
  tempRiseDebounceMs: 0,
  clearMs: 60 * S,
  offlineMs: 10 * MIN,
  bmsSilentMs: 5 * MIN,
  gatewayFreshMs: 90 * S,
  systemDownMs: 3 * MIN,
  spreadMv: 100,
  spreadClearMv: 0,
  cooldownMs: 15 * MIN,
  mutedPacks: [],
};
const OK: SystemHealth = { mqttConnected: true, mqttError: null, dbError: null, buffered: 0 };

/** Events other than the setpoint-integrity ones, which have their own tests. */
const notSetpoint = (ev: AlertEvent[]) => ev.filter((x) => !x.condition.startsWith("setpoint:"));

type Opts = {
  alarms?: Record<string, boolean>;
  temps?: number[];
  tripRaw?: number;
  currentTripRaw?: number;
  dischargeCutRaw?: number;
  cells?: number[];
  replay?: boolean;
  pack?: string;
  channelClosed?: boolean;
  current?: number;
  /** Any reported setpoint, raw, for the integrity checks. */
  setpoints?: Record<string, number>;
};
function reading(at: number, o: Opts = {}) {
  return parseReading(
    {
      device_id: o.pack ?? "P1",
      // Schema 4: current sign and state of charge both arrive correct, so
      // the numbers below are the numbers the alert engine sees. The schema
      // normalisations have their own tests in telemetry.test.ts.
      schema: 4,
      replay: o.replay,
      bms_status: o.channelClosed === undefined ? undefined : { channel_closed: o.channelClosed },
      bms_setpoints_raw:
        o.tripRaw === undefined &&
        o.currentTripRaw === undefined &&
        o.dischargeCutRaw === undefined &&
        o.setpoints === undefined
          ? undefined
          : {
              over_temperature: o.tripRaw,
              over_current: o.currentTripRaw,
              over_discharge: o.dischargeCutRaw,
              ...o.setpoints,
            },
      telemetry: {
        total_voltage_v: 13.2,
        total_current_a: o.current ?? -2.5,
        soc_percent: 80,
        cell_voltages_v: o.cells ?? [3.3, 3.3, 3.3, 3.3],
        module_temps_c: o.temps ?? [30],
      },
      alarms: { over_current: false, over_discharge: false, over_charge: false, over_temperature: false, cell_string_error: false, ...o.alarms },
    },
    o.pack ?? "P1",
    "t",
    at,
  );
}

/** Feeds a reading every 5 s from `from` to `to`, ticking too; returns all events. */
function run(e: AlertEngine, from: number, to: number, o: Opts = {}) {
  const out = [];
  for (let t = from; t < to; t += 5 * S) {
    out.push(...e.observe(reading(t, o), t));
    out.push(...e.tick(t, [o.pack ?? "P1"], OK));
  }
  return out;
}

describe("AlertEngine", () => {
  it("raises a BMS alarm once after the debounce, and clears it once", () => {
    const e = new AlertEngine(OPTS, T0);
    const on = run(e, T0, T0 + 2 * MIN, { alarms: { over_temperature: true } });
    assert.equal(on.length, 1);
    assert.equal(on[0].kind, "raised");
    assert.equal(on[0].condition, "alarm:over_temperature");
    assert.equal(on[0].at - on[0].since, 10 * S);
    assert.match(on[0].detail, /13\.2 V/);
    assert.deepEqual(e.active().map((a) => a.condition), ["alarm:over_temperature"]);

    const off = run(e, T0 + 2 * MIN, T0 + 5 * MIN);
    assert.equal(off.length, 1);
    assert.equal(off[0].kind, "cleared");
    assert.match(off[0].detail, /Lasted 2 min/);
    assert.deepEqual(e.active(), []);
  });

  it("ignores a flag that flickers for less than the debounce", () => {
    const e = new AlertEngine(OPTS, T0);
    const ev = [
      ...run(e, T0, T0 + 5 * S, { alarms: { over_current: true } }),
      ...run(e, T0 + 5 * S, T0 + MIN),
    ];
    assert.deepEqual(ev, []);
  });

  it("does not resend a flapping alarm within the cooldown", () => {
    const e = new AlertEngine(OPTS, T0);
    let t = T0;
    const ev = [];
    for (let i = 0; i < 3; i++) {
      ev.push(...run(e, t, t + MIN, { alarms: { over_charge: true } }));
      ev.push(...run(e, t + MIN, t + 3 * MIN));
      t += 3 * MIN;
    }
    const raised = ev.filter((x) => x.kind === "raised");
    assert.equal(raised.length, 3);
    assert.deepEqual(raised.map((x) => x.notify), [true, false, false]);
    assert.deepEqual(ev.filter((x) => x.kind === "cleared").map((x) => x.notify), [true, false, false]);
  });

  it("ignores alarms in replayed readings", () => {
    const e = new AlertEngine(OPTS, T0);
    assert.deepEqual(run(e, T0, T0 + 2 * MIN, { alarms: { over_current: true }, replay: true }), []);
  });

  it("raises offline after the threshold and back online on the next reading", () => {
    const e = new AlertEngine(OPTS, T0);
    run(e, T0, T0 + MIN);
    const last = T0 + MIN - 5 * S;
    let ev = [];
    for (let t = T0 + MIN; t < T0 + 30 * MIN; t += 5 * S) ev.push(...e.tick(t, ["P1"], OK));
    assert.equal(ev.length, 1);
    assert.equal(ev[0].condition, "offline");
    assert.equal(ev[0].since, last);
    ev = e.observe(reading(T0 + 30 * MIN), T0 + 30 * MIN);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].kind, "cleared");
    assert.match(ev[0].detail, /resumed after 29 min/);
  });

  it("counts a pack that never sends since startup as offline", () => {
    const e = new AlertEngine(OPTS, T0);
    assert.equal(e.tick(T0 + 9 * MIN, ["P1"], OK).length, 0);
    const ev = e.tick(T0 + 10 * MIN, ["P1"], OK);
    assert.equal(ev.length, 1);
    assert.match(ev[0].detail, /since ingest started/);
  });

  it("raises cell imbalance only when it lasts, with hysteresis on clearing", () => {
    const e = new AlertEngine(OPTS, T0);
    const wide = [3.3, 3.3, 3.42, 3.3]; // 120 mV
    const ev = run(e, T0, T0 + 3 * MIN, { cells: wide });
    assert.equal(ev.length, 1);
    assert.equal(ev[0].condition, "cell:spread");
    // 90 mV is above 80 % of the limit: stays raised.
    assert.deepEqual(run(e, T0 + 3 * MIN, T0 + 10 * MIN, { cells: [3.3, 3.3, 3.39, 3.3] }), []);
    const off = run(e, T0 + 10 * MIN, T0 + 15 * MIN, { cells: [3.3, 3.3, 3.32, 3.3] });
    assert.equal(off.length, 1);
    assert.equal(off[0].kind, "cleared");
  });

  it("clears at a separately configured spread when one is set", () => {
    // Raise wide, clear narrow: the alert stands until the pack is properly
    // balanced, not merely back under the raise threshold.
    const e = new AlertEngine({ ...OPTS, spreadMv: 400, spreadClearMv: 100 }, T0);
    const ev = run(e, T0, T0 + 3 * MIN, { cells: [3.3, 3.3, 3.75, 3.3] }); // 450 mV
    assert.equal(ev.length, 1);
    assert.equal(ev[0].condition, "cell:spread");
    // 150 mV: under the 400 mV raise point, still over the 100 mV clear point.
    assert.deepEqual(run(e, T0 + 3 * MIN, T0 + 10 * MIN, { cells: [3.3, 3.3, 3.45, 3.3] }), []);
    const off = run(e, T0 + 10 * MIN, T0 + 15 * MIN, { cells: [3.3, 3.3, 3.38, 3.3] }); // 80 mV
    assert.equal(off.length, 1);
    assert.equal(off[0].kind, "cleared");
  });

  it("never clears above the raise threshold, however it is configured", () => {
    // A clear point above the raise point would drop an alert whose
    // condition is still true, and it would raise again on the next reading.
    const e = new AlertEngine({ ...OPTS, spreadMv: 100, spreadClearMv: 900 }, T0);
    assert.equal(run(e, T0, T0 + 3 * MIN, { cells: [3.3, 3.3, 3.45, 3.3] }).length, 1);
    assert.deepEqual(run(e, T0 + 3 * MIN, T0 + 10 * MIN, { cells: [3.3, 3.3, 3.42, 3.3] }), []);
  });

  it("raises the channel being open, and clears it when it closes", () => {
    const e = new AlertEngine(OPTS, T0);
    // Idle: nothing is flowing, so an open channel is believable.
    const ev = run(e, T0, T0 + 3 * MIN, { channelClosed: false, current: 0 });
    assert.equal(ev.length, 1);
    assert.equal(ev[0].condition, "channel:open");
    assert.match(ev[0].detail, /no current can flow/);

    const off = run(e, T0 + 3 * MIN, T0 + 8 * MIN, { channelClosed: true, current: -2.5 });
    assert.equal(off.length, 1);
    assert.equal(off[0].kind, "cleared");
  });

  it("says nothing about the channel on firmware that does not report it", () => {
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + 10 * MIN);
    assert.equal(ev.length, 0, "an absent bit must not read as an open channel");
  });

  it("will not alert on a channel bit the pack contradicts", () => {
    // Current is flowing, so the channel cannot really be open: the bit means
    // the opposite of what we think, and alerting would fire on every healthy
    // pack. The polarity is unverified until a pack confirms it.
    const e = new AlertEngine(OPTS, T0);
    assert.deepEqual(run(e, T0, T0 + 10 * MIN, { channelClosed: false, current: -12 }), []);
  });

  it("raises a silent cell with its position", () => {
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + 3 * MIN, { cells: [3.3, 0, 3.3, 3.3] });
    assert.equal(ev.length, 1);
    assert.equal(ev[0].condition, "cell:silent");
    assert.match(ev[0].detail, /Cell 2 \(0\.000 V\) of 4 not reporting/);
  });

  it("raises a cell that has collapsed, not only one reading zero", () => {
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + 3 * MIN, { cells: [3.3, 1.85, 3.3, 3.3] });
    assert.equal(ev.length, 1);
    assert.equal(ev[0].condition, "cell:silent");
    assert.match(ev[0].detail, /Cell 2 \(1\.850 V\)/);
    // And it is kept out of the spread, which would otherwise read 1,450 mV
    // and hide whatever the reporting cells are doing.
    assert.match(ev[0].detail, /0 mV spread/);
  });

  it("raises MQTT down after systemDownMs", () => {
    const e = new AlertEngine(OPTS, T0);
    const down = { ...OK, mqttConnected: false, mqttError: "ECONNREFUSED" };
    assert.deepEqual(e.tick(T0, [], down), []);
    assert.deepEqual(e.tick(T0 + 2 * MIN, [], down), []);
    const ev = e.tick(T0 + 3 * MIN, [], down);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].pack, null);
    assert.equal(ev[0].condition, "system:mqtt");
    assert.match(ev[0].detail, /ECONNREFUSED/);
  });

  it("restores raised alerts: no repeat, and the clear still comes", () => {
    const restored = [
      { key: "P1|alarm:over_temperature", since: T0 - 30 * MIN, notified: true },
      { key: "P1|offline", since: T0 - 60 * MIN, notified: true },
    ];
    const e = new AlertEngine(OPTS, T0, restored);
    // Pack still silent after restart: offline stays raised, nothing sent.
    assert.deepEqual(e.tick(T0 + 11 * MIN, ["P1"], OK), []);
    // Pack returns without the alarm: back online now, alarm cleared after clearMs.
    const ev = run(e, T0 + 12 * MIN, T0 + 14 * MIN);
    assert.deepEqual(ev.map((x) => `${x.condition}:${x.kind}`), ["offline:cleared", "alarm:over_temperature:cleared"]);
  });

  it("mutes listed packs", () => {
    const e = new AlertEngine({ ...OPTS, mutedPacks: ["P1"] }, T0);
    assert.deepEqual(run(e, T0, T0 + 2 * MIN, { alarms: { over_current: true } }), []);
    assert.deepEqual(e.tick(T0 + 20 * MIN, ["P1"], OK), []);
  });

  it("drops alerts of a pack that is no longer enabled, silently", () => {
    const e = new AlertEngine(OPTS, T0);
    run(e, T0, T0 + MIN, { alarms: { over_current: true } });
    assert.equal(e.active().length, 1);
    assert.deepEqual(e.tick(T0 + 2 * MIN, [], OK), []);
    assert.equal(e.active().length, 0);
  });
});

describe("toMessages", () => {
  it("groups simultaneous alarms of one pack into one message", () => {
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + MIN, { alarms: { over_charge: true, over_temperature: true } });
    const msgs = toMessages(ev, "IST");
    assert.equal(msgs.length, 1);
    const [headline, pack, details, time] = msgs[0].params;
    assert.equal(headline, "🔴 2 alerts: Over-charge (high voltage), Over-temperature");
    assert.equal(pack, "P1");
    assert.match(details, /SOC 80%/);
    assert.match(time, /IST$/);
  });
});

describe("WhatsApp", () => {
  const cfg = { token: "tok", phoneNumberId: "123", template: "battery_alert", language: "en", apiVersion: "v26.0" };

  it("builds a template message with clean variables", () => {
    const b = templateBody(cfg, "+91 98765-43210", ["a\nb", "x     y", ""]);
    assert.equal(b.to, "919876543210");
    assert.equal(b.template.name, "battery_alert");
    assert.deepEqual(b.template.components[0].parameters.map((p) => p.text), ["a b", "x y", "-"]);
    assert.equal(cleanParam("x".repeat(500)).length, 400);
    assert.equal(normalizeNumber("+1 (555) 010-9999"), "15550109999");
  });

  it("returns the message id, and explains Meta errors", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const ok = new WhatsAppSender(cfg, (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ messages: [{ id: "wamid.1" }] }), { status: 200 });
    }) as unknown as typeof fetch);
    assert.equal(await ok.send("919876543210", ["a", "b", "c", "d"]), "wamid.1");
    assert.equal(calls[0].url, "https://graph.facebook.com/v26.0/123/messages");
    assert.equal((calls[0].init.headers as Record<string, string>).authorization, "Bearer tok");

    const bad = new WhatsAppSender(cfg, (async () =>
      new Response(JSON.stringify({ error: { code: 132001, message: "Template name does not exist" } }), { status: 404 })) as unknown as typeof fetch);
    await assert.rejects(bad.send("1", []), (e: WhatsAppError) => !e.retryable && /template not found/.test(e.message));

    const busy = new WhatsAppSender(cfg, (async () => new Response("oops", { status: 503 })) as unknown as typeof fetch);
    await assert.rejects(busy.send("1", []), (e: WhatsAppError) => e.retryable);
  });
});

describe("duration", () => {
  it("reads naturally", () => {
    assert.equal(duration(45 * S), "45 s");
    assert.equal(duration(12 * MIN), "12 min");
    assert.equal(duration(125 * MIN), "2 h 5 min");
    assert.equal(duration(72 * 60 * MIN), "3 days");
  });
});

describe("Notifier", () => {
  function fakeSql() {
    const queries: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sql: any = (strings: unknown, ..._vals: unknown[]) => {
      if (!Array.isArray(strings) || !("raw" in strings)) return { helper: strings };
      queries.push((strings as string[]).join("?").replace(/\s+/g, " ").trim());
      return Promise.resolve([]);
    };
    sql.begin = async (fn: (tx: unknown) => Promise<unknown>) => fn(sql);
    sql.json = (v: unknown) => ({ json: v });
    return { sql, queries };
  }

  const base = {
    ...OPTS,
    enabled: true,
    recipients: ["+91 90000 00001", "+91 90000 00002"],
    whatsapp: { token: "t", phoneNumberId: "1", template: "battery_alert", language: "en", apiVersion: "v26.0" },
    timeZone: "Asia/Kolkata",
    timeZoneLabel: "IST",
    maxPerHour: 60,
    diagnosisTimeoutMs: 5000,
  };

  it("sends one message per recipient, logs it and saves the active set", async () => {
    const { sql, queries } = fakeSql();
    const sent: { to: string; params: string[] }[] = [];
    const sender = { send: async (to: string, params: string[]) => (sent.push({ to, params }), "id") };
    const n = new Notifier(sql, base, sender as unknown as WhatsAppSender);
    await n.start(T0);
    for (let t = T0; t < T0 + MIN; t += 5 * S) {
      n.observe(reading(t, { alarms: { over_current: true } }), t);
      n.tick(["P1"], OK, t);
    }
    await n.idle();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((s) => s.to), base.recipients);
    assert.equal(sent[0].params[0], "🔴 Over-current");
    assert.equal(n.stats.sent, 1);
    assert.ok(queries.some((q) => q.startsWith("insert into alert_log")));
    assert.ok(queries.some((q) => q.startsWith("insert into alert_active")));
    assert.equal(n.active().length, 1);
  });

  it("logs but does not send when alerts are off", async () => {
    const { sql } = fakeSql();
    let calls = 0;
    const sender = { send: async () => (calls++, "id") };
    const n = new Notifier(sql, { ...base, enabled: false }, sender as unknown as WhatsAppSender);
    await n.start(T0);
    for (let t = T0; t < T0 + MIN; t += 5 * S) n.observe(reading(t, { alarms: { over_current: true } }), t);
    await n.idle();
    assert.equal(calls, 0);
    assert.equal(n.stats.suppressed, 1);
  });

  it("counts a failed send without throwing", async () => {
    const { sql } = fakeSql();
    const sender = { send: async () => { throw new WhatsAppError("HTTP 400: nope", false); } };
    const n = new Notifier(sql, base, sender as unknown as WhatsAppSender);
    await n.start(T0);
    for (let t = T0; t < T0 + MIN; t += 5 * S) n.observe(reading(t, { alarms: { over_current: true } }), t);
    await n.idle();
    assert.equal(n.stats.failed, 1);
    assert.equal(n.stats.sent, 0);
    assert.match(n.stats.lastError ?? "", /91\*+0001: HTTP 400/);
  });
});

describe("analysis in the message", () => {
  const { Notifier: N } = { Notifier };

  it("puts the cause line first in the details variable, and logs the report", async () => {
    const { sql, queries } = (() => {
      const queries: string[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const s: any = (strings: unknown) => {
        if (!Array.isArray(strings) || !("raw" in strings)) return { helper: strings };
        queries.push((strings as string[]).join("?").replace(/\s+/g, " ").trim());
        return Promise.resolve([]);
      };
      s.begin = async (fn: (tx: unknown) => Promise<unknown>) => fn(s);
      s.json = (v: unknown) => ({ json: v });
      return { sql: s, queries };
    })();

    const sent: string[][] = [];
    const sender = { send: async (_to: string, p: string[]) => (sent.push(p), "id") };
    const diagnoseFn = async (condition: string, pack: string) => ({
      condition,
      summary: `Cell #7 sags under load on ${pack} — high internal resistance.`,
      confidence: "likely" as const,
      findings: [],
      causes: ["c"],
      actions: ["a"],
      window: { from: T0, to: T0 + MIN, readings: 8600 },
    });

    const n = new N(
      sql,
      { ...OPTS, enabled: true, recipients: ["919000000001"], timeZone: "Asia/Kolkata", timeZoneLabel: "IST",
        maxPerHour: 60, diagnosisTimeoutMs: 5000,
        whatsapp: { token: "t", phoneNumberId: "1", template: "battery_alert", language: "en", apiVersion: "v26.0" } },
      sender as unknown as WhatsAppSender,
      diagnoseFn,
    );
    await n.start(T0);
    for (let t = T0; t < T0 + MIN; t += 5 * S) n.observe(reading(t, { alarms: { over_discharge: true } }), t);
    await n.idle();

    assert.equal(sent.length, 1);
    assert.match(sent[0][2], /^Cell #7 sags under load on P1 — high internal resistance\./);
    assert.match(sent[0][2], /13\.2 V/, "the reading figures still follow the cause");
    assert.ok(sent[0][2].length <= 400);
    assert.equal(n.stats.analysed, 1);
    assert.ok(queries.some((q) => q.startsWith("insert into alert_log")));
  });

  it("sends the alert anyway when the analysis times out", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s: any = (strings: unknown) =>
      Array.isArray(strings) && "raw" in strings ? Promise.resolve([]) : { helper: strings };
    s.begin = async (fn: (tx: unknown) => Promise<unknown>) => fn(s);
    s.json = (v: unknown) => ({ json: v });

    const sent: string[][] = [];
    const sender = { send: async (_to: string, p: string[]) => (sent.push(p), "id") };
    const hang = () => new Promise<never>(() => {});
    const n = new N(
      s,
      { ...OPTS, enabled: true, recipients: ["919000000001"], timeZone: "Asia/Kolkata", timeZoneLabel: "IST",
        maxPerHour: 60, diagnosisTimeoutMs: 30,
        whatsapp: { token: "t", phoneNumberId: "1", template: "battery_alert", language: "en", apiVersion: "v26.0" } },
      sender as unknown as WhatsAppSender,
      hang,
    );
    await n.start(T0);
    for (let t = T0; t < T0 + MIN; t += 5 * S) n.observe(reading(t, { alarms: { over_discharge: true } }), t);
    await n.idle();

    assert.equal(sent.length, 1, "the alert still goes out");
    assert.match(sent[0][2], /13\.2 V/);
    assert.equal(n.stats.analysisFailed, 1);
  });
});

describe("temperature", () => {
  it("takes its threshold from the pack's own trip point", () => {
    // The BMS is set to trip at 35 C; we want to hear about it at 30.
    const e = new AlertEngine(OPTS, T0);
    assert.deepEqual(run(e, T0, T0 + 2 * MIN, { temps: [29.5], tripRaw: 350 }), []);
    const ev = run(e, T0 + 2 * MIN, T0 + 4 * MIN, { temps: [31], tripRaw: 350 });
    const high = ev.find((x) => x.condition === "temp:high");
    assert.ok(high);
    assert.match(high.detail, /pack's own trip point \(30\.0 C\)/);
  });

  it("falls back when the pack reports no trip point", () => {
    const e = new AlertEngine(OPTS, T0);
    assert.deepEqual(run(e, T0, T0 + 2 * MIN, { temps: [44] }), []);
    const ev = run(e, T0 + 2 * MIN, T0 + 4 * MIN, { temps: [46] });
    const high = ev.find((x) => x.condition === "temp:high");
    assert.ok(high);
    assert.match(high.detail, /default trip point \(45\.0 C\)/);
  });

  it("will not let a raised BMS trip point switch the alert off", () => {
    // Someone sets the BMS to 90 C. The derived threshold is capped, so
    // monitoring does not quietly follow a setting upwards.
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + 2 * MIN, { temps: [56], tripRaw: 900 });
    const high = ev.find((x) => x.condition === "temp:high");
    assert.ok(high);
    assert.match(high.detail, /\(55\.0 C\)/);
  });

  it("ignores a trip point that cannot be right, rather than trusting it", () => {
    // Raw 35 at a scale of 10 is 3.5 C. The scale is wrong, not the pack,
    // and a 3.5 C threshold would alert constantly while a misread of the
    // other kind would never alert at all.
    const e = new AlertEngine(OPTS, T0);
    // setpoint:unsafe fires too, and has its own test below; this one is
    // about the threshold falling back rather than following a bad number.
    assert.deepEqual(notSetpoint(run(e, T0, T0 + 2 * MIN, { temps: [30], tripRaw: 35 })), []);
    const ev = run(e, T0 + 2 * MIN, T0 + 4 * MIN, { temps: [46], tripRaw: 35 });
    const high = ev.find((x) => x.condition === "temp:high");
    assert.ok(high);
    assert.match(high.detail, /default trip point/);
  });

  it("catches a sensor climbing fast at any temperature", () => {
    // 26 to 35 in half a minute: the shape of the real event on 1 Dec,
    // which never came near any absolute limit.
    const e = new AlertEngine(OPTS, T0);
    run(e, T0, T0 + 1 * MIN, { temps: [26] });
    const ev = run(e, T0 + 1 * MIN, T0 + 2 * MIN, { temps: [35] });
    const rise = ev.filter((x) => x.condition === "temp:rise");
    assert.equal(rise.length, 1);
    assert.match(rise[0].detail, /Up 9\.0 C/);
  });

  it("does not call a slow drift a rise", () => {
    const e = new AlertEngine(OPTS, T0);
    let t = T0;
    for (const c of [26, 27, 28, 29, 30, 31]) {
      run(e, t, t + 5 * MIN, { temps: [c] });
      t += 5 * MIN;
    }
    // 5 C overall, but never 5 C inside the 60 s window.
    assert.equal(e.active().some((a) => a.condition === "temp:rise"), false);
  });
});

describe("the 1 December heat test, replayed", () => {
  it("raises before the sensor cools, which a 30 s debounce would not", () => {
    // The readings as they were recorded, 3 s apart, after a minute at 26.1.
    const e = new AlertEngine(OPTS, T0);
    let t = T0;
    const warm = () => {
      run(e, t, t + 3 * S, { temps: [26.1] });
      t += 3 * S;
    };
    for (let i = 0; i < 20; i++) warm();

    const events: { condition: string }[] = [];
    for (const c of [30.8, 32.3, 32.3, 33.2, 35.3, 33.9, 32.2, 31.1, 31.1]) {
      events.push(...run(e, t, t + 3 * S, { temps: [c] }));
      t += 3 * S;
    }
    const rise = events.filter((x) => x.condition === "temp:rise" );
    assert.equal(rise.length, 1, "the climb lasted about 24 s and must still raise");

    // And it stands down once the sensor is back where it started.
    const after: { condition: string; kind: string }[] = [];
    for (let i = 0; i < 40; i++) {
      after.push(...run(e, t, t + 3 * S, { temps: [26.2] }));
      t += 3 * S;
    }
    assert.ok(after.some((x) => x.condition === "temp:rise" && x.kind === "cleared"));
  });
});

describe("a protection trip that recovers on its own", () => {
  it("still reports the relays opening and closing", () => {
    // Over-temperature opens both relays; the pack cools and the BMS closes
    // them again about a minute later. The whole episode has to be
    // reported, not quietly missed because it ended.
    const e = new AlertEngine(OPTS, T0);
    run(e, T0, T0 + 2 * MIN, { channelClosed: true, current: -4 });
    const open = run(e, T0 + 2 * MIN, T0 + 3 * MIN, { channelClosed: false, current: 0 });
    assert.equal(open.filter((x) => x.condition === "channel:open" && x.kind === "raised").length, 1);
    const back = run(e, T0 + 3 * MIN, T0 + 5 * MIN, { channelClosed: true, current: -4 });
    assert.equal(back.filter((x) => x.condition === "channel:open" && x.kind === "cleared").length, 1);
  });
});

describe("current", () => {
  it("warns before the pack's own over-current trip", () => {
    // A pack set to trip at 125 A: warn from 112.5 A, charging or
    // discharging, so the message arrives before the contactor opens.
    const e = new AlertEngine(OPTS, T0);
    assert.deepEqual(run(e, T0, T0 + MIN, { current: -100, currentTripRaw: 1250 }), []);
    const ev = run(e, T0 + MIN, T0 + 2 * MIN, { current: -118, currentTripRaw: 1250 });
    assert.equal(ev.length, 1);
    assert.equal(ev[0].condition, "current:high");
    assert.match(ev[0].detail, /118\.0 A, within 10% of the trip point \(113 A\)/);
  });

  it("applies to charging as well as discharging", () => {
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + 2 * MIN, { current: 118, currentTripRaw: 1250 });
    assert.equal(ev.length, 1);
    assert.equal(ev[0].condition, "current:high");
  });

  it("stays off when nothing says what the limit is", () => {
    // No reported setpoint and no configured fallback: there is no
    // amperage that is wrong for every pack, so the rule does not guess.
    const e = new AlertEngine(OPTS, T0);
    assert.deepEqual(run(e, T0, T0 + 5 * MIN, { current: -400 }), []);
  });

  it("uses a configured fallback when there is one", () => {
    const e = new AlertEngine({ ...OPTS, currentFallbackA: 50 }, T0);
    const ev = run(e, T0, T0 + 2 * MIN, { current: -60 });
    assert.equal(ev.length, 1);
    assert.equal(ev[0].condition, "current:high");
  });

  it("ignores a trip point that cannot be right", () => {
    // Raw 125 at a scale of 10 is 12.5 A, which would alert on normal
    // load; raw 12500 would be 1,250 A and never alert. Neither is used.
    const e = new AlertEngine({ ...OPTS, currentFallbackA: 0 }, T0);
    assert.deepEqual(notSetpoint(run(e, T0, T0 + 5 * MIN, { current: -20, currentTripRaw: 30_000 })), []);
  });
});

describe("over-discharge", () => {
  it("warns above the pack's own cut-off, not when it is reached", () => {
    // Cut-off 2.30 V, so warn at 2.40 and leave time to act.
    const e = new AlertEngine(OPTS, T0);
    assert.deepEqual(run(e, T0, T0 + MIN, { cells: [3.3, 2.55, 3.3], dischargeCutRaw: 230 }), []);
    const ev = run(e, T0 + MIN, T0 + 2 * MIN, { cells: [3.3, 2.38, 3.3], dischargeCutRaw: 230 });
    const low = ev.find((x) => x.condition === "cell:low");
    assert.ok(low);
    // 2.30 + 0.10 is below the 2.50 floor, so the floor is what applies.
    assert.match(low.detail, /Lowest cell 2\.380 V, at or below the warning level of 2\.500 V/);
  });

  it("falls back below the LFP knee when no cut-off is reported", () => {
    const e = new AlertEngine(OPTS, T0);
    assert.deepEqual(run(e, T0, T0 + MIN, { cells: [3.3, 2.85, 3.3] }), []);
    const ev = run(e, T0 + MIN, T0 + 2 * MIN, { cells: [3.3, 2.79, 3.3] });
    assert.ok(ev.some((x) => x.condition === "cell:low"));
  });

  it("will not let a lowered cut-off switch the warning off", () => {
    // Someone sets the BMS to 1.80 V. The warning still fires at the floor
    // rather than following it down to a voltage that ruins cells.
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + 2 * MIN, { cells: [3.3, 2.49, 3.3], dischargeCutRaw: 180 });
    const low = ev.find((x) => x.condition === "cell:low");
    assert.ok(low);
    assert.match(low.detail, /warning level of 2\.500 V/);
  });

  it("leaves a dead channel to cell:silent", () => {
    // 0.123 V is the broken tap from 1 Dec, not an over-discharged cell:
    // it is excluded from cellMin, so this rule never sees it.
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + 3 * MIN, { cells: [3.3, 0.123, 3.3] });
    assert.deepEqual(ev.map((x) => x.condition), ["cell:silent"]);
  });
});

describe("channel integrity", () => {
  const openIdle = { channelClosed: false, current: 0 };
  const closed = { channelClosed: true, current: -20 };

  it("calls the channel stuck once it has been open far longer than a trip would last", () => {
    const e = new AlertEngine(OPTS, T0);
    const early = run(e, T0, T0 + 20 * MIN, openIdle);
    assert.ok(early.some((x) => x.condition === "channel:open" && x.kind === "raised"));
    assert.equal(early.filter((x) => x.condition === "channel:stuck").length, 0);

    const later = run(e, T0 + 20 * MIN, T0 + 35 * MIN, openIdle);
    const stuck = later.find((x) => x.condition === "channel:stuck" && x.kind === "raised");
    assert.ok(stuck, "stuck not raised after 30 minutes open");
    assert.match(stuck.detail, /has not recovered on its own/);
  });

  it("does not call it stuck when it recovers by itself", () => {
    const e = new AlertEngine(OPTS, T0);
    run(e, T0, T0 + 10 * MIN, openIdle);
    const back = run(e, T0 + 10 * MIN, T0 + 45 * MIN, closed);
    assert.equal(back.filter((x) => x.condition === "channel:stuck").length, 0);
    assert.ok(back.some((x) => x.condition === "channel:open" && x.kind === "cleared"));
  });

  it("raises flapping only once the trips repeat", () => {
    const e = new AlertEngine(OPTS, T0);
    let t = T0;
    /** One trip and recovery; returns the events from the recovery. */
    const trip = () => {
      run(e, t, t + 2 * MIN, openIdle);
      t += 2 * MIN;
      const ev = run(e, t, t + 2 * MIN, closed);
      t += 2 * MIN;
      return ev;
    };

    const first = trip();
    const second = trip();
    assert.deepEqual(
      [...first, ...second].filter((x) => x.condition === "channel:flap"),
      [],
      "two trips in an hour is not flapping",
    );

    const third = trip();
    const flap = third.find((x) => x.condition === "channel:flap" && x.kind === "raised");
    assert.ok(flap, "three re-closes in an hour should raise flapping");
    assert.match(flap.detail, /re-closed 3 times/);
  });

  it("reads current through an open channel as welded, once the bit is known good", () => {
    const e = new AlertEngine(OPTS, T0);
    // First prove the bit reads the right way round: open, nothing flowing.
    run(e, T0, T0 + 2 * MIN, openIdle);
    const ev = run(e, T0 + 2 * MIN, T0 + 4 * MIN, { channelClosed: false, current: -40 });
    const welded = ev.find((x) => x.condition === "channel:welded" && x.kind === "raised");
    assert.ok(welded, "welded not raised");
    assert.match(welded.detail, /40\.0 A is flowing through a channel the BMS reports as open/);
  });

  it("stays quiet when the bit may simply be inverted", () => {
    // Never seen open-and-idle, so open-with-current proves nothing: it is
    // as likely to be a pack whose bit means the opposite.
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + 5 * MIN, { channelClosed: false, current: -40 });
    assert.deepEqual(ev.filter((x) => x.condition.startsWith("channel:")), []);
  });
});

describe("setpoint integrity", () => {
  // A plausible, self-consistent set to vary one field at a time against.
  const sane = {
    over_discharge: 250,
    discharge_recovery: 280,
    over_charge: 365,
    charge_recovery: 340,
    over_current: 1000,
    over_temperature: 550,
    series_count: 16,
  };

  it("says nothing about limits that are all sane", () => {
    const e = new AlertEngine(OPTS, T0);
    assert.deepEqual(run(e, T0, T0 + 5 * MIN, { setpoints: sane }), []);
  });

  it("raises when a protection limit is not a usable number", () => {
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + 3 * MIN, { setpoints: { ...sane, over_current: 0 } });
    const bad = ev.find((x) => x.condition === "setpoint:unsafe" && x.kind === "raised");
    assert.ok(bad);
    assert.match(bad.detail, /over-current trip reads 0 A/);
    assert.match(bad.detail, /there is no current limit/);
  });

  it("catches a recovery point that would make the pack chatter", () => {
    const e = new AlertEngine(OPTS, T0);
    // Recovery below the cut-off it releases: trip, recover, trip again.
    const ev = run(e, T0, T0 + 3 * MIN, { setpoints: { ...sane, discharge_recovery: 240 } });
    const bad = ev.find((x) => x.condition === "setpoint:unsafe" && x.kind === "raised");
    assert.ok(bad);
    assert.match(bad.detail, /not above the over-discharge cut-off/);
  });

  it("raises when the limits change and the change did not come from here", () => {
    const e = new AlertEngine(OPTS, T0);
    run(e, T0, T0 + 3 * MIN, { setpoints: sane });
    const ev = run(e, T0 + 3 * MIN, T0 + 6 * MIN, { setpoints: { ...sane, over_temperature: 650 } });
    const changed = ev.find((x) => x.condition === "setpoint:changed" && x.kind === "raised");
    assert.ok(changed, "an unexplained change should be raised");
    assert.match(changed.detail, /over_temperature 550 -> 650/);
    assert.match(changed.detail, /did not come from here/);
  });

  it("says nothing when the change is one we just made", () => {
    const e = new AlertEngine(OPTS, T0);
    run(e, T0, T0 + 3 * MIN, { setpoints: sane });
    e.noteOwnWrite("P1", T0 + 3 * MIN);
    const ev = run(e, T0 + 3 * MIN, T0 + 6 * MIN, { setpoints: { ...sane, over_temperature: 650 } });
    assert.deepEqual(ev.filter((x) => x.condition === "setpoint:changed"), []);
  });

  it("treats the first reading as a baseline, not as a change", () => {
    const e = new AlertEngine(OPTS, T0);
    const ev = run(e, T0, T0 + 3 * MIN, { setpoints: sane });
    assert.deepEqual(ev.filter((x) => x.condition === "setpoint:changed"), []);
  });

  it("ignores the relay state, which changes whenever the relays do", () => {
    const e = new AlertEngine(OPTS, T0);
    run(e, T0, T0 + 3 * MIN, { setpoints: { ...sane, mos_status: 3 } });
    const ev = run(e, T0 + 3 * MIN, T0 + 6 * MIN, { setpoints: { ...sane, mos_status: 0 } });
    assert.deepEqual(ev.filter((x) => x.condition === "setpoint:changed"), []);
  });
});

describe("a restart we asked for, while the pack is already silent", () => {
  /** Ticks without feeding any reading, as a silent pack produces. */
  function idle(e: AlertEngine, from: number, to: number, step = 30 * S) {
    const out = [];
    for (let t = from; t < to; t += step) out.push(...e.tick(t, ["P1"], OK));
    return out;
  }

  it("keeps the offline alert raised through the restart grace", () => {
    // What happened to jalgav2 on 11 December: it went quiet at 11:25,
    // offline was raised, and an OTA sent five hours later to investigate
    // announced "Data resumed" — about a pack that had sent nothing at
    // all. A false all-clear is worse than the silence it reported.
    const e = new AlertEngine(OPTS, T0);
    e.observe(reading(T0), T0);

    const raised = idle(e, T0 + S, T0 + 30 * MIN);
    assert.equal(raised.filter((x) => x.condition === "offline" && x.kind === "raised").length, 1);

    // Now we send it an OTA, which grants it two minutes of silence.
    const at = T0 + 30 * MIN;
    e.expectSilence("P1", at + 2 * MIN);
    const during = idle(e, at, at + 2 * MIN, 10 * S);
    assert.deepEqual(
      during.filter((x) => x.condition === "offline"),
      [],
      "a restart we asked for is not evidence the pack came back",
    );
    assert.deepEqual(
      e.active().map((a) => a.condition),
      ["offline"],
      "it is still offline, because it is still silent",
    );
  });

  it("still suppresses a new offline alert while a healthy pack restarts", () => {
    // The original purpose, which has to keep working: a pack that was
    // fine and is away for a minute because we asked should not alert.
    const e = new AlertEngine(OPTS, T0);
    e.observe(reading(T0), T0);
    const at = T0 + MIN;
    e.expectSilence("P1", at + 30 * MIN);
    const ev = idle(e, at, at + 25 * MIN);
    assert.deepEqual(ev.filter((x) => x.condition === "offline"), []);
  });

  it("clears only when a reading actually arrives", () => {
    const e = new AlertEngine(OPTS, T0);
    e.observe(reading(T0), T0);
    idle(e, T0 + S, T0 + 30 * MIN);

    const back = T0 + 30 * MIN;
    const ev = [...e.observe(reading(back), back), ...e.tick(back, ["P1"], OK)];
    const cleared = ev.filter((x) => x.condition === "offline" && x.kind === "cleared");
    assert.equal(cleared.length, 1);
    assert.deepEqual(e.active(), []);
  });
});

describe("a gateway that is fine while its BMS is not", () => {
  const GW = {
    firmware: "1.3.3",
    link: "wifi",
    ssid: "Nath_Bsnl",
    canInit: true,
    bmsAgeMs: 0,
    canRecoveries: 0,
    canReboots: 0,
  };

  /** Ticks without readings; optionally keeps the gateway heartbeat alive. */
  function quiet(e: AlertEngine, from: number, to: number, heartbeat: boolean) {
    const out = [];
    for (let t = from; t < to; t += 30 * S) {
      if (heartbeat) e.observeGateway("P1", true, t, GW);
      out.push(...e.tick(t, ["P1"], OK));
    }
    return out;
  }

  it("says the BMS is silent, not that the pack is offline", () => {
    // 11 December: the BMS was switched off at the pack. The board was
    // online the whole time and answered commands in 42 ms.
    const e = new AlertEngine(OPTS, T0);
    e.observe(reading(T0), T0);
    e.observeGateway("P1", true, T0, GW);

    const ev = quiet(e, T0 + S, T0 + 20 * MIN, true);
    const raised = ev.filter((x) => x.kind === "raised");
    assert.deepEqual(
      raised.map((x) => x.condition),
      ["bms:silent"],
      "one alert, and it is the one that names the real problem",
    );
    assert.match(raised[0].detail, /gateway is online/);
    assert.match(raised[0].detail, /switched on/);
  });

  it("still calls it offline when the gateway stops reporting too", () => {
    const e = new AlertEngine(OPTS, T0);
    e.observe(reading(T0), T0);
    const ev = quiet(e, T0 + S, T0 + 20 * MIN, false);
    assert.deepEqual(
      ev.filter((x) => x.kind === "raised").map((x) => x.condition),
      ["offline"],
    );
  });

  it("does not change its mind when the gateway goes too", () => {
    // The BMS is switched off, then the board loses power as well.
    //
    // This used to clear bms:silent and raise offline. That reads as "the
    // problem went away, and here is a new one", when in truth one pack has
    // been silent throughout and has only got worse. The clear is the
    // damaging half: a green tick for a situation that did not improve.
    //
    // The state now latches until a reading arrives. The wording still
    // follows the gateway, so the detail says it has gone - but silently,
    // without a second round of messages.
    const e = new AlertEngine(AlertEngineOpts(), T0);
    e.observe(reading(T0), T0);
    const first = quiet(e, T0 + S, T0 + 20 * MIN, true);
    assert.deepEqual(first.filter((x) => x.kind === "raised").map((x) => x.condition), [
      "bms:silent",
    ]);

    // No more heartbeats. Past gatewayFreshMs it is simply gone.
    const then = quiet(e, T0 + 20 * MIN, T0 + 40 * MIN, false);
    assert.deepEqual(then, [], "a worsening silence is not two more messages");
    assert.deepEqual(
      e.active().map((x) => x.condition),
      ["bms:silent"],
      "still exactly one alert for one silent pack",
    );
  });

  it("does not announce 'back online' when only the gateway returns", () => {
    // 29 December, Beed. The pack stopped sending at 21:29. At 21:40 the
    // gateway's heartbeat came back for about a minute while no telemetry
    // did, and the phone said "Pack back online - data resumed after 11 min
    // offline". The dashboard went on showing it offline, correctly, and
    // the pack sent nothing for another twenty minutes.
    const e = new AlertEngine(AlertEngineOpts(), T0);
    e.observe(reading(T0), T0);

    const raised = quiet(e, T0 + S, T0 + 20 * MIN, false);
    assert.deepEqual(raised.filter((x) => x.kind === "raised").map((x) => x.condition), [
      "offline",
    ]);

    // The gateway comes back. No reading does.
    const during = quiet(e, T0 + 20 * MIN, T0 + 30 * MIN, true);
    assert.deepEqual(during, [], "a gateway heartbeat is not data");
    assert.deepEqual(
      e.active().map((x) => x.condition),
      ["offline"],
      "the pack is still offline, because it is still sending nothing",
    );
  });

  it("survives an ingest restart without telling you every pack came back", () => {
    // 30 December: ingest was restarting roughly every 49 minutes. Each
    // restart cleared the offline alert for all eight packs and re-raised
    // it ten minutes later - sixteen messages an hour about packs whose
    // state had not changed, while the fleet was in fact entirely dark.
    //
    // lastSeen does not survive a restart, so silentFor is measured from
    // startedAt and reads about zero for every pack at once. A restored
    // alert must not be cleared by that.
    const boot = T0 + 6 * 60 * MIN;
    const e = new AlertEngine(AlertEngineOpts(), boot, [
      { key: "P1|offline", since: T0, notified: true },
    ]);

    const ev = quiet(e, boot + S, boot + 30 * MIN, false);
    assert.deepEqual(
      ev.filter((x) => x.kind === "cleared"),
      [],
      "a restart is not a pack coming back",
    );
    assert.deepEqual(
      e.active().map((x) => x.condition),
      ["offline"],
      "the pack was offline before the restart and still is",
    );
  });

  it("still waits out the grace period at a cold start", () => {
    // No restored alerts and no readings: a pack that has simply not
    // reported yet must not be announced offline the moment we boot.
    const boot = T0 + 6 * 60 * MIN;
    const e = new AlertEngine(AlertEngineOpts(), boot, []);
    const early = quiet(e, boot + S, boot + 5 * MIN, false);
    assert.deepEqual(early, [], "nothing within the grace period");
    const later = quiet(e, boot + 5 * MIN, boot + 30 * MIN, false);
    assert.deepEqual(later.filter((x) => x.kind === "raised").map((x) => x.condition), [
      "offline",
    ]);
  });

  it("clears only on a reading, and then says so truthfully", () => {
    const e = new AlertEngine(AlertEngineOpts(), T0);
    e.observe(reading(T0), T0);
    quiet(e, T0 + S, T0 + 20 * MIN, false);
    assert.deepEqual(e.active().map((x) => x.condition), ["offline"]);

    const back = T0 + 25 * MIN;
    const ev = [...e.observe(reading(back), back), ...e.tick(back, ["P1"], OK)];
    const cleared = ev.filter((x) => x.kind === "cleared");
    assert.deepEqual(cleared.map((x) => x.condition), ["offline"]);
    assert.match(cleared[0].detail, /Data resumed/);
    assert.deepEqual(e.active(), [], "nothing left raised once it is actually reporting");
  });

  it("takes the last will as the gateway being gone, not as a heartbeat", () => {
    const e = new AlertEngine(AlertEngineOpts(), T0);
    e.observe(reading(T0), T0);
    e.observeGateway("P1", true, T0, GW);
    // The broker publishes the will when the board drops.
    e.observeGateway("P1", false, T0 + MIN, GW);
    const ev = quiet(e, T0 + MIN, T0 + 20 * MIN, false);
    assert.deepEqual(
      ev.filter((x) => x.kind === "raised").map((x) => x.condition),
      ["offline"],
    );
  });

  it("raises nothing at all while readings keep arriving", () => {
    const e = new AlertEngine(AlertEngineOpts(), T0);
    const ev = [];
    for (let t = T0; t < T0 + 30 * MIN; t += 20 * S) {
      e.observeGateway("P1", true, t, GW);
      ev.push(...e.observe(reading(t), t), ...e.tick(t, ["P1"], OK));
    }
    assert.deepEqual(ev, []);
  });

  it("clears once the BMS comes back", () => {
    const e = new AlertEngine(AlertEngineOpts(), T0);
    e.observe(reading(T0), T0);
    quiet(e, T0 + S, T0 + 20 * MIN, true);

    // Clears are held for clearMs like every other condition, so the
    // readings have to keep coming for a while before it is called off.
    const back = T0 + 20 * MIN;
    const ev = [];
    for (let t = back; t < back + 5 * MIN; t += 20 * S) {
      e.observeGateway("P1", true, t, GW);
      ev.push(...e.observe(reading(t), t), ...e.tick(t, ["P1"], OK));
    }
    assert.deepEqual(
      ev.map((x) => `${x.kind}:${x.condition}`),
      ["cleared:bms:silent"],
    );
    assert.deepEqual(e.active(), []);
  });
});

/** A fresh options object, so one test's engine cannot affect another's. */
function AlertEngineOpts() {
  return { ...OPTS };
}
