import type { RejectReason } from "./ingest-status";

export function fmt(v: number | null | undefined, dp = 1, unit = ""): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${v.toFixed(dp)}${unit ? ` ${unit}` : ""}`;
}

export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function skew(s: number | null): string {
  if (s === null) return "—";
  const a = Math.abs(s);
  const dir = s < 0 ? "behind" : "ahead";
  if (a < 60) return `${a}s ${dir}`;
  if (a < 3600) return `${Math.round(a / 60)} min ${dir}`;
  return `${(a / 3600).toFixed(1)} h ${dir}`;
}

/** What a pack is doing right now, by the sign of its current. */
export type CurrentStage = "discharging" | "idle" | "charging";

/**
 * The dead band around zero, in amps.
 *
 * A hall sensor reads a little off zero even with nothing flowing, and a
 * pack sitting idle would otherwise flicker between charging and
 * discharging every few seconds. 0.2 A is below anything that matters on
 * a 100 Ah pack and comfortably above the noise we have seen.
 */
export const IDLE_BAND_A = 0.2;

/** Positive current is charge, negative is discharge, as the BMS reports it. */
export function currentStage(amps: number | null | undefined): CurrentStage | null {
  if (amps === null || amps === undefined || !Number.isFinite(amps)) return null;
  if (amps > IDLE_BAND_A) return "charging";
  if (amps < -IDLE_BAND_A) return "discharging";
  return "idle";
}

/**
 * How to show the pack's charge/discharge channel — its relays.
 *
 * Closed relays let current flow; open relays isolate the battery and
 * nothing can go in or out. The BMS reports this in its status word and
 * the alert engine already watches it, but until now the dashboard showed
 * no sign of it: a pack sitting at 0.0 A looked the same whether it was
 * simply idle or isolated. That is the gap this fills, so the tile sits
 * next to Current where the two read together.
 *
 * Open is a warning, not a fault. A pack on the bench is legitimately
 * open, and a BMS opens the channel deliberately when it protects itself.
 * It is worth noticing, not worth alarming over.
 */
export type ChannelView = { value: string; sub: string; tone: "normal" | "warn" };

export function channelView(closed: boolean | null | undefined): ChannelView {
  if (closed === null || closed === undefined) {
    // Not reported is not the same as open. Saying "open" here would have
    // the dashboard assert a dangerous-sounding state it has not been told.
    return { value: "—", sub: "not reported by this pack", tone: "normal" };
  }
  return closed
    ? { value: "Closed", sub: "relays on · current can flow", tone: "normal" }
    : { value: "Open", sub: "relays off · no current can flow", tone: "warn" };
}

/**
 * The two relays separately, from `mos_status`.
 *
 * The BMS operates a charge MOSFET and a discharge MOSFET independently —
 * a charge-side trip leaves discharge enabled, and vice versa — but the
 * single channel-closed bit collapses both into one word, so the dashboard
 * could not tell you which half had opened.
 *
 * `mos_status` arrives with every telemetry message (it is parsed from the
 * same payload, and ingest treats it as live state, not configuration), so
 * it is safe to show on a live tile.
 *
 * THE BIT MAPPING IS INFERRED, NOT DOCUMENTED. What is certain, from all
 * five packs on 20 December 2026, is that 3 means the channel is closed and
 * 0 means it is open — five for five, no exceptions. What is inferred is
 * which single bit is which: testing120 read 1 on 13 December with its
 * channel open, half an hour into a charge, with its top cell climbing
 * towards the over-charge threshold. A charge-side trip leaves the
 * discharge path enabled, which gives exactly one bit — bit 0. That agrees
 * with the protocol document's "0x01 DischargeMOS"; the document's
 * "0x10 chargeMOS" cannot be right, because both-on would then read 17 and
 * no pack has ever reported 17 or 16. It is near-certainly a typo for 0x02.
 *
 * So: 3 and 0 are reliable. 1 and 2 rest on one observation. If a pack ever
 * trips the charge side and this reads "charge off", that confirms it; if
 * it reads "discharge off" while the pack is plainly still able to
 * discharge, swap the two masks here and fix this comment.
 */
export const MOS_DISCHARGE = 0x01;
export const MOS_CHARGE = 0x02;

export type RelayView = {
  value: string;
  sub: string;
  tone: "normal" | "warn";
  /** Null where the pack reports no usable mos_status. */
  charge: boolean | null;
  discharge: boolean | null;
};

export function relayView(
  mosStatus: number | null | undefined,
  channelClosed: boolean | null | undefined,
): RelayView {
  const usable = typeof mosStatus === "number" && Number.isInteger(mosStatus) && mosStatus >= 0;
  if (!usable) {
    // Fall back to the channel bit, which is coarser but still true: it
    // just cannot say which relay. Better than showing nothing.
    const ch = channelView(channelClosed);
    return { ...ch, charge: null, discharge: null };
  }
  const charge = (mosStatus & MOS_CHARGE) !== 0;
  const discharge = (mosStatus & MOS_DISCHARGE) !== 0;
  const sub = `charge ${charge ? "on" : "off"} · discharge ${discharge ? "on" : "off"}`;
  if (charge && discharge) return { value: "Both on", sub, tone: "normal", charge, discharge };
  if (!charge && !discharge) return { value: "Both off", sub, tone: "warn", charge, discharge };
  return {
    value: charge ? "Charge only" : "Discharge only",
    sub,
    tone: "warn",
    charge,
    discharge,
  };
}

/**
 * How to describe a device whose readings ingest is throwing away.
 *
 * Written as an instruction rather than a status, because every one of
 * these is actionable and the point of showing it at all is that nobody
 * went looking. On 22 Dec 2026 a board published for ninety minutes with
 * its pack row disabled; the count sat in /api/status the whole time while
 * the search went to Wi-Fi, SSID capitalisation and firmware.
 */
export function rejectedFix(reason: RejectReason): string {
  switch (reason) {
    case "disabled":
      return "its pack is switched off in the database — enable it to start recording";
    case "unregistered":
      return "it has no pack record, and automatic registration is off";
    case "registerFailed":
      return "the server could not create its pack record — check the ingest log";
  }
}

/**
 * One line for the rejected-devices banner.
 *
 * The duration matters more than the count: "for 2 h" says this is a
 * standing fault rather than a board that came up seconds ago and is
 * still being registered.
 */
export function rejectedLine(
  d: { deviceId: string; count: number; firstSeen: number; reason: RejectReason },
  now: number,
): string {
  const mins = Math.max(0, Math.round((now - d.firstSeen) / 60000));
  const since = mins < 1 ? "just now" : mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h ${mins % 60} min`;
  const readings = `${d.count} reading${d.count === 1 ? "" : "s"}`;
  return `${d.deviceId} — ${readings} discarded over ${since}; ${rejectedFix(d.reason)}`;
}
