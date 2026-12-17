/**
 * The voltage window the cell bars are drawn against.
 *
 * The bars used to be scaled to the pack's own spread, with a +/-20 mV
 * floor, which made a 4 mV imbalance visible but told you nothing about
 * where the cells actually sat. Two cells at 3.25 V and a pack about to trip
 * on over-discharge drew the same picture.
 *
 * They are now drawn against the pack's own protection limits: the
 * over-discharge cut-off at the bottom of the bar and the over-charge
 * cut-off at the top. A full bar means a cell is at the ceiling the BMS
 * will trip on, an empty one means it is at the floor. The limits come from
 * the pack's reported setpoints, so each pack is scaled against the limits
 * it is really running, not a constant someone typed here.
 *
 * Imbalance has not been given up: it moved to the colour, which stays
 * keyed to each cell's deviation from the pack average. Height answers
 * "how close to a trip", colour answers "how far from its neighbours".
 */

import { FIELD_BY_KEY } from "./pack-config.ts";
import { SETPOINT_BANDS, setpointValue, type ReportedSetpoints } from "./bms-setpoints.ts";

export type CellScale = {
  /** Volts per cell at the bottom of the bar: the over-discharge cut-off. */
  lowV: number;
  /** Volts per cell at the top of the bar: the over-charge cut-off. */
  highV: number;
};

/** The volt scale the raw setpoint counts are encoded with. */
const VOLT_SCALE = FIELD_BY_KEY.bms_over_discharge_v.canScale ?? 1;

const SCALES = { volt: VOLT_SCALE, current: 1, temp: 1 };

/**
 * The window to draw a pack's cells against, or null when its limits are
 * unknown or unusable — in which case the caller falls back to the old
 * spread scaling rather than inventing a window.
 */
export function cellScale(setpoints: ReportedSetpoints | null | undefined): CellScale | null {
  if (!setpoints) return null;

  const read = (key: "over_discharge" | "over_charge"): number | null => {
    const raw = setpoints[key];
    const band = SETPOINT_BANDS[key];
    if (raw === undefined || raw === null || !band) return null;
    const v = setpointValue(band, raw, SCALES);
    return Number.isFinite(v) ? v : null;
  };

  const lowV = read("over_discharge");
  const highV = read("over_charge");
  if (lowV === null || highV === null) return null;
  // A pack reporting limits the wrong way round, or equal, would divide by
  // zero or draw upside down. Refuse rather than render nonsense; the
  // setpoint integrity check reports the fault itself.
  if (!(highV > lowV)) return null;
  return { lowV, highV };
}

/**
 * Where a cell sits in its pack's window, 0-100. Clamped: a cell past
 * either cut-off is pinned to the end of the bar, because the bar cannot
 * show more than full and the colour already marks it.
 */
export function cellHeightPct(v: number, scale: CellScale): number {
  const pct = ((v - scale.lowV) / (scale.highV - scale.lowV)) * 100;
  if (!Number.isFinite(pct)) return 0;
  return Math.max(0, Math.min(100, pct));
}
