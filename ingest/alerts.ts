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
 *   channel:stuck  the channel has stayed open long enough to need a person
 *   channel:flap   it has tripped and re-closed repeatedly in an hour
 *   channel:welded current is flowing through a channel the BMS calls open
 *   setpoint:unsafe   a protection limit the pack reports is not usable
 *   setpoint:changed  its limits changed and we did not change them
 *   temp:high      a sensor is near the BMS's own trip point
 *   temp:rise      a sensor is climbing fast, at any temperature
 *   current:high   current is near the BMS's own over-current trip
 *   cell:low       a cell is near the BMS's own over-discharge cut-off
 *   offline        nothing at all from a pack for offlineMs
 *   bms:silent     the gateway is reporting in, but the BMS is not
 *   system:mqtt    ingest has lost the MQTT broker
 *   system:db      the database refuses writes; readings pile up in memory
 */

import { ALARM_KEYS, type Reading } from "../lib/telemetry.ts";
import {
  REPORTED_KEYS,
  type ReportedKey,
  type ReportedSetpoints,
  type SetpointScales,
  setpointFaults,
  withinBand,
} from "../lib/bms-setpoints.ts";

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
  /**
   * How long the channel may stay open before it is treated as stuck
   * rather than as a trip that will clear itself. The BMS recovers on its
   * own recovery setpoints within seconds to minutes; past this, nothing
   * is going to recover it without a person.
   */
  channelStuckMs: number;
  /** Re-closes within the window above which the pack is judged to be flapping. */
  channelFlapTrips: number;
  channelFlapWindowMs: number;
  /**
   * A setpoint change inside this long after a write of our own is ours,
   * and not worth a message. Generous: the pack broadcasts its
   * configuration only now and then.
   */
  setpointWriteGraceMs: number;
  /**
   * An unexplained setpoint change is a moment, not a state, so it is held
   * raised this long. Long enough that the message is seen and the value
   * can be checked, short enough that it clears itself.
   */
  setpointChangeHoldMs: number;
  /** A setpoint condition must hold this long: one garbled broadcast is not news. */
  setpointDebounceMs: number;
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
  /**
   * No reading for this long, while the gateway is still checking in, =
   * the BMS has stopped talking.
   *
   * Shorter than offlineMs because this is a narrower claim and a surer
   * one: we are not inferring anything from silence, we are being told
   * the board is fine and the battery is not.
   */
  bmsSilentMs: number;
  /**
   * How long a gateway's own heartbeat stays good for.
   *
   * It arrives every 30 s, so two missed ones means it is gone — and from
   * that moment the pack is judged by silence again, as it was before any
   * of this existed.
   */
  gatewayFreshMs: number;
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
  private gatewaySeen = new Map<
    string,
    {
      at: number;
      firmware: string | null;
      link: string | null;
      /** The network it is actually on — the site's, or the hotspot. */
      ssid: string | null;
      canInit: boolean | null;
      bmsAgeMs: number | null;
      /**
       * How many times this board has restarted its CAN controller since
       * boot. Above zero means the bus has been dropping and the gateway
       * has been papering over it — worth seeing before it becomes an
       * outage.
       */
      canRecoveries: number | null;
      /** CAN-triggered reboots since install; survives the reboot itself. */
      canReboots: number | null;
    }
  >();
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
   * The limits each pack last broadcast, so a change can be noticed. Only
   * set from a reading, so the first reading after a restart establishes a
   * baseline rather than alerting on everything at once.
   */
  private lastSetpoints = new Map<string, ReportedSetpoints>();
  /** When the channel last went from open to closed, per pack, for flapping. */
  private channelCloses = new Map<string, number[]>();
  /**
   * Packs seen to report an open channel with no current flowing. That is
   * proof the channel bit means what we think it means, which is what lets
   * open-while-carrying-current be read as welded contacts rather than an
   * inverted bit.
   */
  private channelPolarityKnown = new Set<string>();
  /** Last known channel state per pack, to spot the open -> closed edge. */
  private channelWasClosed = new Map<string, boolean>();
  /** An unexplained setpoint change, held raised for a while so it is seen. */
  private setpointChange = new Map<string, { at: number; detail: string }>();
  /** When we last applied a setpoint write ourselves, per pack. */
  private lastOwnWrite = new Map<string, number>();

  /** The scales a raw setpoint count is read with. */
  private get scales(): SetpointScales {
    return {
      volt: this.opts.bmsVoltScale,
      current: this.opts.bmsCurrentScale,
      temp: this.opts.bmsTempScale,
    };
  }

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
      if (withinBand("over_temperature", raw, this.scales)) {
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

  /**
   * A gateway's own heartbeat, or its last will.
   *
   * Kept apart from lastSeen, which only a reading moves. Conflating them
   * would make a healthy gateway look like a healthy pack, which is the
   * confusion this whole topic exists to end.
   */
  observeGateway(
    pack: string,
    up: boolean,
    now: number,
    info: {
      firmware: string | null;
      link: string | null;
      /** The network it is actually on — the site's, or the hotspot. */
      ssid: string | null;
      canInit: boolean | null;
      bmsAgeMs: number | null;
      canRecoveries: number | null;
      canReboots: number | null;
    },
  ) {
    if (up) this.gatewaySeen.set(pack, { at: now, ...info });
    else this.gatewaySeen.delete(pack);
  }

  /** What a gateway last said about itself, for /status and the dashboard. */
  gateway(pack: string) {
    return this.gatewaySeen.get(pack) ?? null;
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
    // The channel: closed means current can flow.
    if (r.channelClosed !== null) {
      this.observeChannel(r, pack, summary, now);
    }
    this.observeSetpoints(r, pack, summary, now);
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
   * Everything the channel state tells us.
   *
   * Three failures hide behind one bit. The channel being open is the
   * ordinary one and clears itself when the BMS recovers. Staying open is
   * the one that needs a person, because nothing else will tell you: a pack
   * that trips at 02:00 and never comes back looks exactly like one that
   * recovered, from the outside. And tripping repeatedly is not a recovery
   * at all — it is the pack closing into a fault that is still there, which
   * is how contacts get welded.
   */
  private observeChannel(r: Reading, pack: string, summary: string, now: number) {
    const closed = r.channelClosed === true;
    const carrying = r.current !== null && Math.abs(r.current) > 1;

    // An open channel with nothing flowing is proof the bit reads the way
    // we think it does. Remember that: it is what separates welded contacts
    // from a bit that means the opposite, which look identical otherwise.
    if (!closed && !carrying) this.channelPolarityKnown.add(pack);
    const polarityKnown = this.channelPolarityKnown.has(pack);

    const welded = !closed && carrying && polarityKnown;
    const unknownPolarity = !closed && carrying && !polarityKnown;

    if (unknownPolarity && !this.warnedChannelPolarity.has(pack)) {
      this.warnedChannelPolarity.add(pack);
      console.warn(
        `[alerts] ${pack} reports its channel open while carrying ${r.current?.toFixed(1)} A, and has never been seen open with no current — the bit may be inverted, so channel alerts are held off until it is seen open and idle once`,
      );
    }

    // Trip counting: an open->closed transition is one recovery.
    const wasClosed = this.channelWasClosed.get(pack);
    if (wasClosed === false && closed) {
      const closes = this.channelCloses.get(pack) ?? [];
      closes.push(now);
      const cutoff = now - this.opts.channelFlapWindowMs;
      while (closes.length && closes[0] < cutoff) closes.shift();
      this.channelCloses.set(pack, closes);
    }
    this.channelWasClosed.set(pack, closed);

    this.setTruth(
      pack,
      "channel:open",
      !closed && !carrying,
      `The pack's charge/discharge channel is open, so no current can flow. ${summary}`,
      now,
    );

    this.setTruth(
      pack,
      "channel:welded",
      welded,
      `${Math.abs(r.current ?? 0).toFixed(1)} A is flowing through a channel the BMS reports as open. ` +
        `The contacts are not opening, or the state is being read wrongly — either way the pack cannot be ` +
        `relied on to disconnect itself. ${summary}`,
      now,
    );

    // Stuck open: the ordinary channel:open alert, still raised well after
    // anything self-recovering would have recovered.
    const open = this.states.get(keyOf(pack, "channel:open"));
    const openFor = open?.active ? now - open.since : 0;
    this.setTruth(
      pack,
      "channel:stuck",
      openFor >= this.opts.channelStuckMs,
      `The channel has been open for ${Math.round(openFor / 60_000)} minutes and has not recovered on its own. ` +
        `Something is holding it off — a protection that has not cleared, or a fault. ${summary}`,
      now,
    );

    const closes = this.channelCloses.get(pack) ?? [];
    this.setTruth(
      pack,
      "channel:flap",
      closes.length >= this.opts.channelFlapTrips,
      `The channel has re-closed ${closes.length} times in the last ` +
        `${Math.round(this.opts.channelFlapWindowMs / 60_000)} minutes. Repeated tripping means the pack is ` +
        `closing back into a fault that has not gone away, which wears the contacts and can weld them. ${summary}`,
      now,
    );
  }

  /**
   * The limits the pack says it is running.
   *
   * Two things worth a message. A limit that is not a usable number means
   * that protection is effectively absent, whatever the BMS display says.
   * And a limit that changes when we did not change it means someone edited
   * it on the BMS app, or the pack has lost its configuration — either way
   * the protection is no longer what anyone agreed it would be.
   */
  private observeSetpoints(r: Reading, pack: string, summary: string, now: number) {
    const seen = r.bmsSetpoints;
    if (!seen) return;

    const faults = setpointFaults(seen, this.scales);
    this.setTruth(
      pack,
      "setpoint:unsafe",
      faults.length > 0,
      `The pack is reporting protection limits that cannot be right: ${faults.map((f) => f.message).join("; ")}. ${summary}`,
      now,
    );

    const before = this.lastSetpoints.get(pack);
    this.lastSetpoints.set(pack, seen);

    // The relay state byte: logged with the context needed to decode it.
    // The protocol says byte 8 of group 81 holds the charge and discharge
    // MOS states separately, but not which bit is which or which way round
    // they read. Two of these lines — one with the channel closed and
    // current flowing, one with it open — settle it, and a damaged-relay
    // alert can be built on something observed rather than assumed.
    if (before && before.mos_status !== seen.mos_status) {
      console.log(
        `[alerts] ${pack} mos_status ${before.mos_status ?? "-"} -> ${seen.mos_status ?? "-"} ` +
          `while channel ${r.channelClosed === null ? "unknown" : r.channelClosed ? "closed" : "open"} ` +
          `and current ${r.current === null ? "unknown" : `${r.current.toFixed(1)} A`}`,
      );
    }
    if (before) {
      const changed = REPORTED_KEYS.filter(
        // mos_status is live state, not configuration: it changes whenever
        // the relays do, which is not news.
        (k) => k !== "mos_status" && before[k] !== seen[k],
      );
      if (changed.length) {
        const ours = this.lastOwnWrite.get(pack);
        const expected = ours !== undefined && now - ours <= this.opts.setpointWriteGraceMs;
        const words = changed.map((k) => `${k} ${before[k] ?? "-"} -> ${seen[k] ?? "-"}`).join(", ");
        if (expected) {
          console.log(`[alerts] ${pack} setpoints changed after our own write: ${words}`);
        } else {
          this.setpointChange.set(pack, { at: now, detail: words });
          console.warn(`[alerts] ${pack} setpoints changed and we did not change them: ${words}`);
        }
      }
    }

    const change = this.setpointChange.get(pack);
    const holding = change !== undefined && now - change.at <= this.opts.setpointChangeHoldMs;
    this.setTruth(
      pack,
      "setpoint:changed",
      holding,
      change
        ? `The pack's protection limits changed and the change did not come from here: ${change.detail} ` +
          `(raw counts). Someone has edited them on the BMS, or the BMS has lost its settings. ${summary}`
        : summary,
      now,
    );
  }

  /**
   * A setpoint write of ours was applied to this pack, so the change about
   * to appear in its broadcast is expected rather than someone else's.
   */
  noteOwnWrite(pack: string, at = Date.now()) {
    this.lastOwnWrite.set(pack, at);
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
      const restarting = until !== undefined && now < until;
      // Restored "offline" stays raised until the pack actually sends.
      const silent = this.restored.has(key) || silentFor >= this.opts.offlineMs;
      // Asking a pack to restart stops a NEW offline alert being raised
      // for the minute or two it is away. It must not clear one that is
      // already raised: a pack that went quiet on its own hours ago is
      // still quiet, and an OTA sent to investigate it is not news that
      // it came back. Doing that announced "Data resumed" about a pack
      // that had sent nothing for five and a half hours, which is a
      // worse failure than the silence it was reporting.
      //
      // Only a reading clears this now — observe() is the one place that
      // moves lastSeen — so the "resumed" wording is true whenever it
      // appears.
      const alreadyRaised = this.states.get(key)?.truth === true;
      const last = seen ?? this.startedAt;

      // Two different silences, and only one of them needs an engineer.
      //
      // A gateway that is checking in while no readings arrive means the
      // board, its network and its CAN controller are all fine and the
      // BMS has stopped talking — switched off at the pack, asleep, or
      // disconnected from the bus. A gateway that has gone quiet too
      // means we know nothing at all.
      //
      // Before the gateway said anything about itself these looked
      // identical, and on 11 December telling them apart took an evening
      // and a reading of the firmware source.
      const gw = this.gatewaySeen.get(pack);
      const gatewayUp = gw !== undefined && now - gw.at <= this.opts.gatewayFreshMs;

      // Mutually exclusive: one situation, one alert. Raising both would
      // send two messages about one pack and leave the reader deciding
      // which to believe.
      //
      // Which of the two it is depends on the gateway, and the gateway can
      // come and go while the pack stays silent. So the choice is made once,
      // when the alert is first raised, and then LATCHED until a reading
      // actually arrives. Letting it switch mid-episode meant a flapping
      // gateway rewrote the situation every minute:
      //
      //   21:39  gateway quiet, no readings        offline raised
      //   21:40  gateway heartbeat returns         offline CLEARED - "Data resumed"
      //   21:40  gateway up, readings still stale  bms:silent raised
      //   21:41  gateway heartbeat goes stale      offline raised again
      //   21:42                                    bms:silent cleared
      //
      // Four messages, one event, and no telemetry arrived at any point in
      // it. The pack had sent nothing since 21:29 and was still sending
      // nothing at 21:50, while the phone said it was back.
      //
      // The invariant that prevents this: while no reading is arriving, the
      // state does not change. Only observe() moves lastSeen, so only a
      // reading can end either alert, and "resumed" means resumed.
      // "Fresh" means a reading has actually arrived, not that silentFor
      // looks small. lastSeen is empty after a restart, so silentFor is
      // measured from startedAt and reads about zero for every pack in the
      // fleet at once. Taking that as freshness cleared every restored
      // alert on every boot and re-raised it offlineMs later:
      //
      //   13:57  ingest restarts   8 packs "back online"
      //   14:07                    8 packs "offline"
      //
      // on a 49-minute restart cycle, which is sixteen messages an hour
      // about packs whose state never changed. seen === undefined means
      // nothing has been heard since boot, which is the opposite of fresh.
      // The offlineMs threshold still gives a quiet grace period at a cold
      // start, and restored alerts are held up by `silent` below.
      const fresh = seen !== undefined && silentFor < this.opts.bmsSilentMs;
      const silentAlreadyRaised = this.states.get(keyOf(pack, "bms:silent"))?.truth === true;

      let offline = false;
      let bmsSilent = false;
      if (!fresh) {
        if (alreadyRaised) offline = true;
        else if (silentAlreadyRaised) bmsSilent = true;
        else if (gatewayUp && !restarting) bmsSilent = silentFor >= this.opts.bmsSilentMs;
        else offline = silent && !gatewayUp && (!restarting || alreadyRaised);
      }

      this.setTruth(pack, "offline", offline, seen === undefined ? `No data since ingest started at ${clock(last)}.` : `No data since ${clock(last)}.`, now);
      this.setTruth(
        pack,
        "bms:silent",
        bmsSilent,
        // The condition latches, so by the time this is read the gateway may
        // have gone too. Say which is true now rather than repeating what was
        // true when it was raised.
        gatewayUp
          ? `The gateway is online${gw?.link ? ` on ${gw.link}` : ""}${
              gw?.canInit === false ? ", but its CAN controller did not start" : ""
            }, and has had nothing from the BMS since ${clock(last)}. Check whether the BMS is switched on.`
          : `Nothing from the BMS since ${clock(last)}, and the gateway has stopped checking in as well.`,
        now,
      );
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
    // Welded, stuck and flapping are all channel states; the same short
    // delay keeps a single odd reading from raising any of them.
    if (condition.startsWith("channel:")) return this.opts.channelDebounceMs;
    // A setpoint read is configuration, and one garbled broadcast is not a
    // configuration change.
    if (condition.startsWith("setpoint:")) return this.opts.setpointDebounceMs;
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
      if (withinBand("over_current", raw, this.scales)) {
        return tripA * (1 - this.opts.currentMarginPct / 100);
      }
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
      if (withinBand("over_discharge", raw, this.scales)) {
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
      // "Now:" has to mean now. The figures quoted here come from the last
      // stored reading, which on a pack that has gone quiet is whatever it
      // last managed to send. On 29 Dec a clear said "Now: 189.4 V, 0.0 A,
      // SOC 100%, cells 3.318-3.327 V" about a pack that had sent nothing
      // for thirteen minutes - comforting numbers from before the problem.
      // On a pack with a real fault that is actively misleading.
      const seenAt = s.pack ? this.lastSeen.get(s.pack) : undefined;
      const age = seenAt === undefined ? Infinity : now - seenAt;
      const figures = r && s.pack && age <= this.opts.bmsSilentMs
        ? ` Now: ${readingSummary(r)}`
        : seenAt !== undefined
          ? ` No reading since ${clock(seenAt)}.`
          : "";
      detail = s.condition === "offline"
        // Only a reading clears this (see the latch above), so "resumed" is
        // true whenever this runs. Guarded anyway: the day that stops being
        // true, this should go quiet rather than start lying again.
        ? age <= this.opts.bmsSilentMs
          ? `Data resumed after ${duration(now - s.since)} offline.`
          : `No longer reported offline, but no reading has arrived.${figures}`
        : `${lasted}${figures}`;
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
