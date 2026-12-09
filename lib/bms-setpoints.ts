/**
 * The limits the BMS says it is running, as raw 16-bit counts.
 *
 * The BMS broadcasts its own configuration in sending groups 1, 2, 5 and 6,
 * and the gateway forwards those numbers untouched. They are deliberately not
 * converted to engineering units here, because nothing we have says what the
 * units are:
 *
 *   - The protocol document (V9.8, page 19) lists all 28 host commands and
 *     gives units for exactly three of them.
 *   - Where it does describe a range it is plausible but not decisive:
 *     "differential pressure setting value 0-5V" against a 16-bit field
 *     suggests millivolts, and nothing states whether a current limit is
 *     amps or tenths of an amp.
 *   - The document and the working firmware already disagree: group 4 byte
 *     4-5 is "battery capacity percentage" in the document and is decoded as
 *     remaining capacity in amp-hours by the firmware, and group 5's
 *     "remaining capacity" is decoded as state of charge.
 *
 * A protection limit written ten times too high is not a cosmetic bug — it
 * is the over-current trip that no longer trips. So these are displayed as
 * raw counts beside the value a human can read off the BMS's own screen, and
 * the scale for each field is fixed from that comparison before any write
 * path is enabled.
 */

/** What the gateway can report, keyed as it sends them. */
export const REPORTED_KEYS = [
  "over_discharge",
  "over_current",
  "pack_capacity",
  "series_count",
  "over_charge",
  "over_temperature",
  "charge_recovery",
  "discharge_recovery",
  "balance_start",
  // From bms_additional_raw, which the gateway added later. Same idea: raw
  // counts, straight off the wire. Having these observable is what lets a
  // written setpoint be verified rather than assumed.
  "low_voltage_power_off_protection",
  "low_voltage_power_off_delay",
  "precharge_delay",
  "differential_pressure",
  "low_temperature_setting",
  "hall_sensor_type",
  "fan_start",
  "ptc_start",
  "default_channel_state",
  "mos_status",
] as const;

export type ReportedKey = (typeof REPORTED_KEYS)[number];

export type ReportedSetpoints = Partial<Record<ReportedKey, number>>;

/** Which dashboard field each reported value belongs to. */
export const REPORTED_FOR_FIELD: Record<string, ReportedKey> = {
  bms_over_discharge_v: "over_discharge",
  bms_over_current_a: "over_current",
  bms_capacity_ah: "pack_capacity",
  bms_series_count: "series_count",
  bms_over_charge_v: "over_charge",
  bms_over_temperature_c: "over_temperature",
  bms_charge_recovery_v: "charge_recovery",
  bms_discharge_recovery_v: "discharge_recovery",
  bms_balance_start_v: "balance_start",
  bms_power_off_v: "low_voltage_power_off_protection",
  bms_power_off_delay_s: "low_voltage_power_off_delay",
  bms_precharge_delay_s: "precharge_delay",
  bms_cell_diff_v: "differential_pressure",
  bms_low_temperature_c: "low_temperature_setting",
  bms_hall_sensor: "hall_sensor_type",
  bms_fan_start_c: "fan_start",
  bms_ptc_start_c: "ptc_start",
  bms_power_on_default: "default_channel_state",
};

/**
 * The fields the pack does not broadcast, so a write to them cannot be
 * checked. bms_auto_balance is the one that matters: the protocol has no
 * read-back for it, so the dashboard has to say the write was sent rather
 * than claim it was applied.
 */
export function isVerifiable(fieldKey: string): boolean {
  return fieldKey in REPORTED_FOR_FIELD;
}

/**
 * Reads the `bms_setpoints_raw` object out of a telemetry payload. Returns
 * null when the pack sends none — firmware before this change does not, and
 * an absent group must not read as a limit of zero.
 */
export function parseReportedSetpoints(...docs: unknown[]): ReportedSetpoints | null {
  const out: ReportedSetpoints = {};
  for (const doc of docs) mergeReported(out, doc);
  return Object.keys(out).length ? out : null;
}

function mergeReported(out: ReportedSetpoints, v: unknown): void {
  if (!v || typeof v !== "object" || Array.isArray(v)) return;
  const d = v as Record<string, unknown>;
  for (const k of REPORTED_KEYS) {
    const n = d[k];
    // 16-bit counts off the wire; anything else is not from this protocol.
    if (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 65_535) {
      out[k] = n;
    }
  }
}

/** True when two readings of the setpoints differ. */
export function setpointsDiffer(a: ReportedSetpoints | null, b: ReportedSetpoints | null): boolean {
  if (a === null || b === null) return a !== b;
  return REPORTED_KEYS.some((k) => a[k] !== b[k]);
}

/**
 * What each setpoint is allowed to be, in engineering units.
 *
 * Two jobs. A threshold derived from a setpoint uses it to decide whether
 * the pack's own number can be trusted — a scale that is wrong, or an
 * EEPROM that has lost its contents, reads as a limit far outside these.
 * And `setpointFaults` uses it to say so out loud, because a protection
 * limit that is nonsense is protection that is not there.
 *
 * The bounds are deliberately wide: this is "could a sane person have set
 * this on an LFP pack", not "is this the right value for this pack". A
 * narrow band here would cry wolf on every unusual but deliberate setting.
 */
export type SetpointBand = {
  /** Which scale turns the raw count into the unit below. */
  scale: "volt" | "current" | "temp" | "none";
  min: number;
  max: number;
  label: string;
  unit: string;
  /** What is lost when this one is wrong. */
  protects: string;
};

export const SETPOINT_BANDS: Partial<Record<ReportedKey, SetpointBand>> = {
  over_discharge: {
    scale: "volt", min: 1.5, max: 3.2, label: "over-discharge cut-off", unit: "V/cell",
    protects: "the pack can be run flat",
  },
  over_charge: {
    scale: "volt", min: 3.3, max: 3.9, label: "over-charge cut-off", unit: "V/cell",
    protects: "cells can be driven above their ceiling",
  },
  discharge_recovery: {
    scale: "volt", min: 1.6, max: 3.4, label: "discharge recovery", unit: "V/cell",
    protects: "the pack may not come back after a low-voltage trip",
  },
  charge_recovery: {
    scale: "volt", min: 3.0, max: 3.8, label: "charge recovery", unit: "V/cell",
    protects: "charging may not resume after a high-voltage trip",
  },
  low_voltage_power_off_protection: {
    scale: "volt", min: 1.4, max: 3.4, label: "low-voltage power-off", unit: "V/cell",
    protects: "the pack may not shut down before the cells are damaged",
  },
  over_current: {
    scale: "current", min: 1, max: 2_000, label: "over-current trip", unit: "A",
    protects: "there is no current limit",
  },
  over_temperature: {
    scale: "temp", min: 20, max: 100, label: "over-temperature trip", unit: "C",
    protects: "there is no thermal cut-off",
  },
  series_count: {
    scale: "none", min: 1, max: 192, label: "series count", unit: "cells",
    protects: "the pack's own cell arithmetic is wrong",
  },
};

/** Raw count to engineering units, for a band's scale. */
export type SetpointScales = { volt: number; current: number; temp: number };

export function setpointValue(band: SetpointBand, raw: number, scales: SetpointScales): number {
  return band.scale === "none" ? raw : raw / scales[band.scale];
}

/** True when the raw count lands inside the band. */
export function withinBand(key: ReportedKey, raw: number, scales: SetpointScales): boolean {
  const band = SETPOINT_BANDS[key];
  if (!band) return true;
  const v = setpointValue(band, raw, scales);
  return v >= band.min && v <= band.max;
}

/**
 * Everything wrong with the limits a pack says it is running, in words.
 *
 * Covers two kinds of wrong. A value outside its band is not a setting
 * anyone would choose, so either the scale is misunderstood or the BMS has
 * lost its configuration. A pair the wrong way round is worse than either
 * value alone: a recovery point below the cut-off it releases means the
 * pack trips, recovers, trips again — contactor chatter under load, which
 * wears the contacts out and can weld them.
 */
export type SetpointFault = {
  /**
   * Stable name for the kind of fault, so the same fault can be recognised
   * across two sets of values. A write is refused for the faults it would
   * introduce, not for ones the pack already has — otherwise a pack with a
   * bad limit could never be corrected from here.
   */
  code: string;
  message: string;
};

export function setpointFaults(seen: ReportedSetpoints, scales: SetpointScales): SetpointFault[] {
  const out: SetpointFault[] = [];
  const val = (k: ReportedKey): number | null => {
    const raw = seen[k];
    const band = SETPOINT_BANDS[k];
    return raw === undefined || !band ? null : setpointValue(band, raw, scales);
  };

  for (const key of Object.keys(SETPOINT_BANDS) as ReportedKey[]) {
    const band = SETPOINT_BANDS[key];
    const raw = seen[key];
    if (!band || raw === undefined) continue;
    const v = setpointValue(band, raw, scales);
    if (v < band.min || v > band.max) {
      out.push({
        code: `band:${key}`,
        message:
          `${band.label} reads ${fmt(v)} ${band.unit} (${raw} raw), outside the sane range of ` +
          `${band.min}-${band.max} ${band.unit} — ${band.protects}`,
      });
    }
  }

  const od = val("over_discharge");
  const dr = val("discharge_recovery");
  if (od !== null && dr !== null && dr <= od) {
    out.push({
      code: "pair:discharge",
      message:
        `discharge recovery ${fmt(dr)} V/cell is not above the over-discharge cut-off ` +
        `${fmt(od)} V/cell — the pack will trip and re-close repeatedly instead of staying off`,
    });
  }

  const oc = val("over_charge");
  const cr = val("charge_recovery");
  if (oc !== null && cr !== null && cr >= oc) {
    out.push({
      code: "pair:charge",
      message:
        `charge recovery ${fmt(cr)} V/cell is not below the over-charge cut-off ` +
        `${fmt(oc)} V/cell — charging will restart the moment it trips`,
    });
  }

  return out;
}

function fmt(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}
