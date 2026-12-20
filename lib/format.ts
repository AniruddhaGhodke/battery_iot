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
