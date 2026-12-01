/**
 * Alert rules: decides when something is worth a WhatsApp message.
 *
 * Pure state machine, no I/O, so it can be tested with fake clocks. The
 * notifier (notifier.ts) feeds it readings and a 5 s tick, and sends what
 * comes out.
 *
 * Every alert is a "condition" under a key (pack + what). A condition is
 * raised once it has been true for its debounce time, and cleared once it
 * has been false for its clear time. One message per raise, one per clear:
 * never one per reading.
 *
 *   alarm:<flag>   a BMS alarm flag from the payload (ALARM_KEYS)
 *   cell:silent    a channel reads outside the plausible band (bad tap, dead)
 *   cell:spread    max - min cell voltage above the threshold
 *   channel:open   the BMS says its charge/discharge channel is open
 *   temp:high      a sensor is near the BMS's own trip point
 *   temp:rise      a sensor is climbing fast, at any temperature
 *   current:high   current is near the BMS's own over-current trip
 *   cell:low       a cell is near the BMS's own over-discharge cut-off
 *   offline        no reading from a pack for offlineMs
 *   system:mqtt    ingest has lost the MQTT broker
 *   system:db      the database refuses writes; readings pile up in memory
 */

import { ALARM_KEYS, type Reading } from "../lib/telemetry.ts";

export { ALARM_LABELS, conditionLabel } from "../lib/condition-label.ts";

export type AlertOptions = {
  /** A BMS flag must be set this long before it is raised. */
  alarmDebounceMs: number;
  /** Cell checks must fail this long (spread jumps under load, at top of charge). */
  cellDebounceMs: number;
  /**
   * The channel must read open this long before it is raised. Short,
   * because a protection trip can clear itself: the BMS opens both relays
   * on over-temperature and closes them again once the pack cools, and a
   * long debounce would let the whole episode pass unreported. A pack
   * switched deliberately alerts too — an open channel is worth knowing
   * about however it got there.
   */
  channelDebounceMs: number;
  /** Temperature checks: short, because a real thermal event is not noise. */
  tempDebounceMs: number;
  /**
   * How far below the BMS's own over-temperature trip to raise, so the
   * warning arrives before the protection does rather than alongside it.
   */
  tempMarginC: number;
  /** Used when the pack does not report its trip point. */
  tempFallbackC: number;
  /**
   * A derived threshold is never allowed above this. The BMS trip point is
   * a setting someone can raise, and monitoring that quietly follows it
   * upwards is monitoring that can be switched off by accident.
   */
  tempCapC: number;
  /** Raw count to degrees for the reported over-temperature setpoint. */
  bmsTempScale: number;
  /**
   * Current, the same way: the trip point comes from the pack where it
   * reports one. The margin is a percentage rather than an absolute,
   * because pack ratings differ by an order of magnitude and 5 A is
   * either nothing or everything depending on which pack it is.
   */
  currentMarginPct: number;
  /**
   * Used when the pack reports no trip point. Zero turns the check off,
   * which is the right default: unlike temperature there is no amperage
   * that is wrong for every pack, and a guessed limit would either cry
   * wolf on a big pack or stay silent on a small one.
   */
  currentFallbackA: number;
  currentDebounceMs: number;
  /** Raw count to amps for the reported over-current setpoint. */
  bmsCurrentScale: number;
  /**
   * Cell voltage, against the pack's own over-discharge cut-off. The
   * margin is added rather than subtracted: this limit is approached from
   * above, as the pack empties.
   */
  cellLowMarginV: number;
  /** Used when the pack reports no cut-off. Below the LFP knee. */
  cellLowFallbackV: number;
  /**
   * A derived threshold is never allowed below this, so lowering the BMS
   * cut-off cannot quietly switch the warning off — the mirror of the cap
   * on the temperature limit.
   */
  cellLowFloorV: number;
  cellLowDebounceMs: number;
  /** Raw count to volts for the reported setpoints (hundredths). */
  bmsVoltScale: number;
  /** Raise temp:rise when a sensor climbs this much within the window. */
  tempRiseC: number;
  tempRiseWindowMs: number;
  /**
   * temp:rise has its own, shorter debounce. The condition already carries
   * a window of evidence — it is a climb measured over a minute, not an
   * instantaneous reading — so making it hold for another half minute is
   * the same filter applied twice. Worse, it does not survive it: on the
   * real event of 1 Dec the climb was above the threshold for about 24
   * seconds before the sensor cooled, so a 30 s debounce would have
   * swallowed exactly the event the rule exists to catch.
   */
  tempRiseDebounceMs: number;
  /** A raised condition must be false this long before it is cleared. */
  clearMs: number;
  /** No reading for this long = offline. */
  offlineMs: number;
  /** MQTT or database down this long = system alert. */
  systemDownMs: number;
  /** Raise cell:spread at this many mV. */
  spreadMv: number;
  /**
   * Clear cell:spread below this many mV. 0 means 80 % of the raise
   * threshold, which is the sensible default; set it lower to keep an
   * imbalance alert standing until the pack is properly balanced rather
   * than merely back under the limit. A value above the raise threshold
   * would clear an alert that is still true, so it is clamped.
   */
  spreadClearMv: number;
  /**
   * After a raise was sent, the same condition raised again within this time
   * is not sent (and neither is its clear). Stops a flapping flag spamming.
   */
  cooldownMs: number;
  /** device_ids that never alert (bench packs, packs being commissioned). */
  mutedPacks: string[];
};

export type AlertKind = "raised" | "cleared";

export type AlertEvent = {
  key: string;
  /** device_id, or null for system alerts. */
  pack: string | null;
  condition: string;
  kind: AlertKind;
  /** When it became true (raised) or how long it lasted (cleared). */
  since: number;
  at: number;
  /** False when the cooldown says not to send it. Still logged. */
  notify: boolean;
  /** One-line facts at the moment of the event. */
  detail: string;
};

/** What is restored from the database after a restart. */
export type ActiveRecord = { key: string; since: number; notified: boolean };

export type SystemHealth = {
  mqttConnected: boolean;
  mqttError: string | null;
  /** Writer's last error while readings are still buffered, else null. */
  dbError: string | null;
  buffered: number;
};

type State = {
  pack: string | null;
  condition: string;
  /** Current truth of the condition and when it last flipped. */
  truth: boolean;
  changedAt: number;
  detail: string;
  debounceMs: number;
  clearMs: number;
  active: boolean;
  since: number;
  notified: boolean;
};

const fmt = (v: number | null, dp: number, unit: string) =>
  v === null ? null : `${v.toFixed(dp)}${unit}`;

/** Pack figures for a message: one line, short. */
export function readingSummary(r: Reading): string {
  const parts = [
    fmt(r.voltage, 1, " V"),
    fmt(r.current, 1, " A"),
    r.soc === null ? null : `SOC ${Math.round(r.soc)}%`,
  ];
  if (r.cellMin !== null && r.cellMax !== null) {
    parts.push(`cells ${r.cellMin.toFixed(3)}-${r.cellMax.toFixed(3)} V (${r.spreadMv} mV spread)`);
  }
  const temps = r.moduleTemps.map((t) => t.value);
  if (r.hostTemp !== null) temps.push(r.hostTemp);
  if (temps.length) parts.push(`max temp ${Math.max(...temps).toFixed(1)} C`);
  return parts.filter(Boolean).join(", ");
}

export class AlertEngine {
  private opts: AlertOptions;
  private states = new Map<string, State>();
  /** Last time a raise was sent, per key (cooldown). */
  private lastNotified = new Map<string, number>();
  private lastSeen = new Map<string, number>();
  private lastReading = new Map<string, Reading>();
  /** Keys restored as active from the database, not yet re-confirmed. */
  private restored = new Set<string>();
  /**
   * Packs we have told to restart, and until when. A deliberate
   * configuration change must not raise an offline alert.
   */
  private expectedSilence = new Map<string, number>();
  /** Packs whose channel bit contradicts their current; warned once each. */
  private warnedChannelPolarity = new Set<string>();
  /** Recent (time, hottest sensor) per pack, for the rate-of-rise check. */
  private tempHistory = new Map<string, { at: number; c: number }[]>();
  /** Packs whose reported trip point did not make sense; warned once each. */
  private warnedTempSetpoint = new Set<string>();
  private warnedCurrentSetpoint = new Set<string>();
  private warnedCellLowSetpoint = new Set<string>();

  /**
   * Where temp:high fires for this pack.
   *
   * The BMS broadcasts its own over-temperature trip point, so the warning
   * tracks whatever the pack is actually set to rather than a number in our
   * config that drifts out of step with it. We raise a margin below the trip
   * so the message arrives before the protection cuts the channel.
   *
   * Two guards. A derived threshold is capped, because the trip point is a
   * setting and monitoring that follows it upwards without limit can be
   * disabled by raising it. And a value that does not land in a plausible
   * range is ignored, which is what keeps an unconfirmed scale factor from
   * silently turning this alert off — the fallback applies instead.
   */
  private tempLimitFor(r: Reading): { limit: number; from: "bms" | "default" } {
    const raw = r.bmsSetpoints?.over_temperature;
    if (raw !== undefined) {
      const tripC = raw / this.opts.bmsTempScale;
      if (tripC >= 20 && tripC <= 100) {
        return { limit: Math.min(tripC - this.opts.tempMarginC, this.opts.tempCapC), from: "bms" };
      }
      if (!this.warnedTempSetpoint.has(r.packId)) {
        this.warnedTempSetpoint.add(r.packId);
        console.warn(
          `[alerts] ${r.packId} reports an over-temperature trip of ${raw} raw, which is ${tripC} C at the configured scale — not plausible, so temp:high falls back to ${this.opts.tempFallbackC} C`,
        );
      }
    }
    return { limit: Math.min(this.opts.tempFallbackC, this.opts.tempCapC), from: "default" };
  }
  private startedAt: number;

  constructor(opts: AlertOptions, now: number, restored: ActiveRecord[] = []) {
    this.opts = opts;
    this.startedAt = now;
    for (const a of restored) {
      const [pack, condition] = splitKey(a.key);
      this.states.set(a.key, {
        pack,
        condition,
        // Assume still true until a reading says otherwise.
        truth: true,
        changedAt: now,
        detail: "",
        debounceMs: 0,
        clearMs: this.clearFor(condition),
        active: true,
        since: a.since,
        notified: a.notified,
      });
      this.restored.add(a.key);
      if (a.notified) this.lastNotified.set(a.key, a.since);
    }
  }

  /**
   * Do not call this pack offline before `untilMs` — it is restarting because
   * we asked it to (ingest/commands.ts).
   */
  expectSilence(pack: string, untilMs: number) {
    this.expectedSilence.set(pack, untilMs);
  }

  /** Raised conditions, for /status. */
  active(): { pack: string | null; condition: string; since: number; notified: boolean }[] {
    return [...this.states.values()]
      .filter((s) => s.active)
      .map((s) => ({ pack: s.pack, condition: s.condition, since: s.since, notified: s.notified }));
  }

  /** Feed one accepted reading. Returns events that are due right away. */
  observe(r: Reading, now: number): AlertEvent[] {
    const pack = r.packId;
    // A replayed reading is history from the device's offline buffer: it
    // proves the pack is back, but its alarms are not news any more.
    this.lastSeen.set(pack, now);
    this.restored.delete(keyOf(pack, "offline"));
    this.expectedSilence.delete(pack);
    if (this.opts.mutedPacks.includes(pack)) return [];
    this.setTruth(pack, "offline", false, "", now);
    if (r.replay) return this.step(now);

    this.lastReading.set(pack, r);
    const summary = readingSummary(r);
    for (const k of ALARM_KEYS) {
      this.setTruth(pack, `alarm:${k}`, r.alarms[k], summary, now);
    }
    this.setTruth(
      pack,
      "cell:silent",
      r.silentCells.length > 0,
      r.silentCells.length
        ? `${r.silentCells.length === 1 ? "Cell" : "Cells"} ${r.silentCells
            .map((n) => `${n} (${(r.cells[n - 1] ?? 0).toFixed(3)} V)`)
            .join(", ")} of ${r.seriesCount} not reporting — a sense lead off, or a dead cell. ${summary}`
        : summary,
      now,
    );
    // The channel: closed means current can flow. Only alert when the pack
    // agrees with itself — if it reports the channel open while current is
    // flowing, the bit means the opposite of what we think, and a wrong-way
    // alert firing on every healthy pack is worse than no alert at all.
    if (r.channelClosed !== null) {
      const contradicted = !r.channelClosed && r.current !== null && Math.abs(r.current) > 1;
      if (contradicted && !this.warnedChannelPolarity.has(pack)) {
        this.warnedChannelPolarity.add(pack);
        console.warn(
          `[alerts] ${pack} reports its channel open while carrying ${r.current?.toFixed(1)} A — the channel bit looks inverted, so channel alerts are suppressed for it`,
        );
      }
      this.setTruth(
        pack,
        "channel:open",
        !r.channelClosed && !contradicted,
        `The pack's charge/discharge channel is open, so no current can flow. ${summary}`,
        now,
      );
    }
    // Cell voltage, against the pack's own over-discharge cut-off. Uses
    // the lowest cell that is actually reporting: one below the silent
    // floor is a dead channel, and cell:silent has that.
    if (r.cellMin !== null) {
      const limit = this.cellLowLimitFor(r);
      this.setTruth(
        pack,
        "cell:low",
        r.cellMin <= limit,
        `Lowest cell ${r.cellMin.toFixed(3)} V, at or below the warning level of ${limit.toFixed(3)} V. ${summary}`,
        now,
      );
    }

    // Current, against the pack's own over-current trip where it reports
    // one. Magnitude: the limit applies to charge and discharge alike.
    if (r.current !== null) {
      const limit = this.currentLimitFor(r);
      if (limit !== null) {
        this.setTruth(
          pack,
          "current:high",
          Math.abs(r.current) >= limit,
          `${Math.abs(r.current).toFixed(1)} A, within ${this.opts.currentMarginPct}% of the trip point (${limit.toFixed(0)} A). ${summary}`,
          now,
        );
      }
    }

    // Temperature. Every sensor the pack reports, including the host.
    const temps = r.moduleTemps.map((t) => t.value);
    if (r.hostTemp !== null) temps.push(r.hostTemp);
    if (temps.length) {
      const hottest = Math.max(...temps);
      const { limit, from } = this.tempLimitFor(r);
      this.setTruth(
        pack,
        "temp:high",
        hottest >= limit,
        `${hottest.toFixed(1)} C, within ${this.opts.tempMarginC} C of the ${from === "bms" ? "pack's own" : "default"} trip point (${limit.toFixed(1)} C). ${summary}`,
        now,
      );

      // Rate of rise, which catches a thermal event while it is still cool.
      const history = this.tempHistory.get(pack) ?? [];
      history.push({ at: now, c: hottest });
      const cutoff = now - this.opts.tempRiseWindowMs;
      while (history.length > 1 && history[0].at < cutoff) history.shift();
      this.tempHistory.set(pack, history);
      const coolest = history.reduce((a, b) => (b.c < a.c ? b : a));
      const climb = hottest - coolest.c;
      const over = history.length > 1 && climb >= this.opts.tempRiseC && coolest.at < now;
      this.setTruth(
        pack,
        "temp:rise",
        over,
        `Up ${climb.toFixed(1)} C in ${Math.round((now - coolest.at) / 1000)} s, now ${hottest.toFixed(1)} C. ${summary}`,
        now,
      );
    }
    if (r.spreadMv !== null) {
      const spreadKey = keyOf(pack, "cell:spread");
      const raised = this.states.get(spreadKey)?.active ?? false;
      const limit = raised ? this.spreadClearAt() : this.opts.spreadMv;
      this.setTruth(pack, "cell:spread", r.spreadMv >= limit, `Spread ${r.spreadMv} mV (limit ${this.opts.spreadMv} mV). ${summary}`, now);
    }
    return this.step(now);
  }

  /**
   * Call every few seconds: checks for silent packs and system health, and
   * moves debounce and clear timers along.
   */
  tick(now: number, packs: string[], sys: SystemHealth): AlertEvent[] {
    // A pack that was disabled (or muted) drops its alerts without a message.
    for (const [key, s] of this.states) {
      if (s.pack !== null && (!packs.includes(s.pack) || this.opts.mutedPacks.includes(s.pack))) {
        this.states.delete(key);
        this.restored.delete(key);
      }
    }
    for (const pack of packs) {
      if (this.opts.mutedPacks.includes(pack)) continue;
      const key = keyOf(pack, "offline");
      const seen = this.lastSeen.get(pack);
      const silentFor = now - (seen ?? this.startedAt);
      const until = this.expectedSilence.get(pack);
      if (until !== undefined && now >= until) this.expectedSilence.delete(pack);
      // Restored "offline" stays raised until the pack actually sends.
      const offline =
        !(until !== undefined && now < until) &&
        (this.restored.has(key) || silentFor >= this.opts.offlineMs);
      const last = seen ?? this.startedAt;
      this.setTruth(pack, "offline", offline, seen === undefined ? `No data since ingest started at ${clock(last)}.` : `No data since ${clock(last)}.`, now);
    }
    this.setTruth(null, "system:mqtt", !sys.mqttConnected, sys.mqttError ? `Error: ${sys.mqttError}` : "Disconnected from the broker.", now);
    this.setTruth(
      null,
      "system:db",
      sys.dbError !== null,
      `${sys.buffered} readings waiting in memory. Error: ${sys.dbError ?? ""}`,
      now,
    );
    return this.step(now);
  }

  private debounceFor(condition: string): number {
    // Exact matches first. A prefix test placed above one of these will
    // swallow it silently and the condition will quietly use the wrong
    // delay — which is how cell:low first shipped with the 120 s meant for
    // cell:spread and never raised inside a two-minute test.
    if (condition === "cell:low") return this.opts.cellLowDebounceMs;
    if (condition === "channel:open") return this.opts.channelDebounceMs;
    if (condition === "current:high") return this.opts.currentDebounceMs;
    // A thermal event is not something to sit on, and unlike cell spread it
    // does not jump about under load.
    if (condition === "temp:rise") return this.opts.tempRiseDebounceMs;
    if (condition.startsWith("alarm:")) return this.opts.alarmDebounceMs;
    if (condition.startsWith("cell:")) return this.opts.cellDebounceMs;
    if (condition.startsWith("temp:")) return this.opts.tempDebounceMs;
    if (condition.startsWith("system:")) return this.opts.systemDownMs;
    return 0; // offline: the threshold already is the delay
  }

  /** Where a raised imbalance alert stops being true. */
  private spreadClearAt(): number {
    const configured = this.opts.spreadClearMv;
    if (configured <= 0) return this.opts.spreadMv * 0.8;
    // Clearing above the raise point would drop an alert whose condition is
    // still true, and it would immediately raise again.
    return Math.min(configured, this.opts.spreadMv);
  }

  /**
   * Where current:high fires, or null when there is nothing to go on. Same
   * shape as the temperature limit: the pack's own setting, a margin below
   * it, and a plausibility check so an unconfirmed scale cannot quietly
   * disable the rule by producing an absurd threshold.
   */
  private currentLimitFor(r: Reading): number | null {
    const raw = r.bmsSetpoints?.over_current;
    if (raw !== undefined) {
      const tripA = raw / this.opts.bmsCurrentScale;
      if (tripA >= 1 && tripA <= 2_000) return tripA * (1 - this.opts.currentMarginPct / 100);
      if (!this.warnedCurrentSetpoint.has(r.packId)) {
        this.warnedCurrentSetpoint.add(r.packId);
        console.warn(
          `[alerts] ${r.packId} reports an over-current trip of ${raw} raw, which is ${tripA} A at the configured scale — not plausible, so current:high uses ${this.opts.currentFallbackA || "nothing"}`,
        );
      }
    }
    return this.opts.currentFallbackA > 0 ? this.opts.currentFallbackA : null;
  }

  /** Where cell:low fires: a margin above the pack's own cut-off. */
  private cellLowLimitFor(r: Reading): number {
    const raw = r.bmsSetpoints?.over_discharge;
    if (raw !== undefined) {
      const cutoffV = raw / this.opts.bmsVoltScale;
      if (cutoffV >= 1.5 && cutoffV <= 3.2) {
        return Math.max(cutoffV + this.opts.cellLowMarginV, this.opts.cellLowFloorV);
      }
      if (!this.warnedCellLowSetpoint.has(r.packId)) {
        this.warnedCellLowSetpoint.add(r.packId);
        console.warn(
          `[alerts] ${r.packId} reports an over-discharge cut-off of ${raw} raw, which is ${cutoffV} V at the configured scale — not plausible, so cell:low falls back to ${this.opts.cellLowFallbackV} V`,
        );
      }
    }
    return Math.max(this.opts.cellLowFallbackV, this.opts.cellLowFloorV);
  }

  private clearFor(condition: string): number {
    // Back online is news the moment data arrives.
    if (condition === "offline") return 0;
    if (condition.startsWith("cell:")) return Math.max(this.opts.clearMs, this.opts.cellDebounceMs);
    return this.opts.clearMs;
  }

  private setTruth(pack: string | null, condition: string, truth: boolean, detail: string, now: number) {
    const key = keyOf(pack, condition);
    let s = this.states.get(key);
    if (!s) {
      if (!truth) return; // nothing to track
      s = {
        pack,
        condition,
        truth: false,
        changedAt: now,
        detail,
        debounceMs: this.debounceFor(condition),
        clearMs: this.clearFor(condition),
        active: false,
        since: now,
        notified: false,
      };
      this.states.set(key, s);
    }
    if (s.truth !== truth) {
      s.truth = truth;
      s.changedAt = now;
    }
    if (truth || !s.active) s.detail = detail;
    else if (detail) s.detail = detail; // latest figures for the "cleared" message
  }

  private step(now: number): AlertEvent[] {
    const events: AlertEvent[] = [];
    for (const [key, s] of this.states) {
      if (!s.active && s.truth && now - s.changedAt >= s.debounceMs) {
        const last = this.lastNotified.get(key);
        const notify = last === undefined || now - last >= this.opts.cooldownMs;
        s.active = true;
        // Offline counts from the last reading, not from when we noticed.
        s.since = s.condition === "offline"
          ? (this.lastSeen.get(s.pack ?? "") ?? this.startedAt)
          : s.changedAt;
        s.notified = notify;
        if (notify) this.lastNotified.set(key, now);
        events.push(this.event(key, s, "raised", now, notify));
      } else if (s.active && !s.truth && now - s.changedAt >= s.clearMs) {
        s.active = false;
        this.restored.delete(key);
        events.push(this.event(key, s, "cleared", now, s.notified));
        this.states.delete(key);
      } else if (!s.active && !s.truth) {
        this.states.delete(key); // blipped true, never raised
      }
    }
    return events;
  }

  private event(key: string, s: State, kind: AlertKind, now: number, notify: boolean): AlertEvent {
    let detail = s.detail;
    if (kind === "cleared") {
      // Until it went false, not until the clear delay ran out.
      const lasted = `Lasted ${duration(s.changedAt - s.since)}.`;
      const r = s.pack ? this.lastReading.get(s.pack) : undefined;
      detail = s.condition === "offline"
        ? `Data resumed after ${duration(now - s.since)} offline.`
        : r && s.pack ? `${lasted} Now: ${readingSummary(r)}` : lasted;
    } else if (s.condition === "offline") {
      detail = `${s.detail} Silent for ${duration(now - (this.lastSeen.get(s.pack ?? "") ?? this.startedAt))}.`;
    }
    return { key, pack: s.pack, condition: s.condition, kind, since: s.since, at: now, notify, detail };
  }
}

export function keyOf(pack: string | null, condition: string) {
  return `${pack ?? "system"}|${condition}`;
}

function splitKey(key: string): [string | null, string] {
  const i = key.indexOf("|");
  const pack = key.slice(0, i);
  return [pack === "system" ? null : pack, key.slice(i + 1)];
}

/** "3 min", "2 h 5 min", "45 s". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}

let timeZone = "Asia/Kolkata";
export function setAlertTimeZone(tz: string) {
  timeZone = tz;
}

/** "14 Nov, 12:04" in the alert time zone. */
export function clock(ms: number): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone,
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(ms);
}
