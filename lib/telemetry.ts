/**
 * Device payload -> Reading.
 *
 * The ESP32 publishes engineering units (volts, amps, degC). This turns one
 * message into a normalised Reading and derives the checks worth showing:
 * detected series count, cell spread, and whether the cells add up to the
 * pack voltage.
 */

import { parseReportedSetpoints, type ReportedSetpoints } from "./bms-setpoints.ts";

export type Alarms = {
  over_current: boolean;
  over_discharge: boolean;
  over_charge: boolean;
  over_temperature: boolean;
  cell_string_error: boolean;
};

export type Reading = {
  packId: string;
  /**
   * Immutable hardware id from the board's eFuse MAC. Null on firmware older
   * than the one that sends it. This, not packId, is what a command targets.
   */
  deviceUid: string | null;
  /** Firmware version the board reports, for confirming an update landed. */
  firmwareVersion: string | null;
  /** The board says its clock is NTP-synced. */
  timeSynced: boolean;
  /** The limits the BMS reports for itself, as raw counts. Null if unsent. */
  bmsSetpoints: ReportedSetpoints | null;
  /**
   * Whether the BMS says its charge/discharge channel is closed — the path
   * the current flows through. Null when the pack does not report it, which
   * is every build before the status word was decoded.
   */
  channelClosed: boolean | null;
  topic: string;
  /**
   * Ordering time, epoch ms: deviceTime when the device says its clock is
   * NTP-synced and it is plausible, otherwise receivedAt. See orderingTime().
   */
  ts: number;
  /** Server arrival time, epoch ms. */
  receivedAt: number;
  /** What the device claims, epoch ms. Trusted only via orderingTime(). */
  deviceTime: number | null;
  /** deviceTime - receivedAt, seconds. Large = device clock is wrong. */
  clockSkewS: number | null;
  /** Firmware says its clock is NTP-synced (`time_ok: true`). */
  timeOk: boolean;
  /** Sent from the device's offline buffer after a reconnect (`replay: true`). */
  replay: boolean;
  /** Per-boot message counter (`seq`), for spotting gaps and duplicates. */
  seq: number | null;
  status: string;
  schema: number;

  voltage: number | null;
  current: number | null;
  power: number | null;
  soc: number | null;
  remainingAh: number | null;
  hostTemp: number | null;

  /** Cells inside the detected string, index 0 = cell 1. */
  cells: number[];
  /** 1-based positions inside the string that read 0 V (sense-lead fault). */
  silentCells: number[];
  seriesCount: number;
  cellMin: number | null;
  cellMax: number | null;
  cellAvg: number | null;
  /** max - min, millivolts. */
  spreadMv: number | null;
  /** sum(cells) - pack voltage, volts. Near zero when scaling is right. */
  sumMismatchV: number | null;

  /** Channels that report something; absent sensors read 0 and are dropped. */
  moduleTemps: { index: number; value: number }[];

  alarms: Alarms;
  activeAlarms: string[];
};

export class PayloadError extends Error {}

const MAX_CELLS = 256;
const MAX_CELL_V = 10;
// A "replay" older than this is a broken clock, not a buffered reading.
const MAX_REPLAY_AGE_MS = 30 * 86_400_000;

export const ALARM_KEYS: (keyof Alarms)[] = [
  "over_current",
  "over_discharge",
  "over_charge",
  "over_temperature",
  "cell_string_error",
];

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// Pack-level figures are stored as Postgres real. A value this large is a
// broken sensor or garbage, and one that does not fit real fails the whole
// database batch, so the field is dropped instead (like cells, below).
const MAX_MEASURE = 1e6;

function measure(v: unknown): number | null {
  const n = num(v);
  return n !== null && Math.abs(n) < MAX_MEASURE ? n : null;
}

/**
 * The first schema that publishes current with the correct sign.
 *
 * Bit 7 of the BMS status word is documented only as "Current polarity",
 * with no statement of which polarity the set bit means. Firmware up to
 * 1.3.3 read it as "discharging" and had it backwards, so every payload it
 * sent reports charge as negative and discharge as positive. Firmware 1.3.4
 * fixes the reading and publishes schema 3.
 *
 * Old boards are still in the field, and one of them may be reflashed to an
 * older image or come back from a shelf months from now, so the sign is
 * normalised here by schema rather than by assuming the fleet is current.
 * Everything downstream — power, the charging/discharging label, the
 * diagnoses — reads the corrected value.
 */
const FIRST_SIGNED_CURRENT_SCHEMA = 3;

export function signedCurrent(amps: number | null, schema: number): number | null {
  if (amps === null) return null;
  if (schema >= FIRST_SIGNED_CURRENT_SCHEMA) return amps;
  // -0 would format as "-0.0 A" and read as a discharge.
  return amps === 0 ? 0 : -amps;
}

/**
 * The first schema that publishes state of charge at the right scale.
 *
 * The BMS sends state of charge in whole percent — 87 means 87%. The gateway
 * multiplied it by 0.1 anyway, under a comment that said to verify the scale
 * against the pack's own screen, which nobody did. Every pack has therefore
 * reported a tenth of its real state of charge since the project started.
 *
 * Caught on 17 December 2026 by two packs at once: jalgav2 held 52.6 Ah of a
 * 60.0 Ah pack and reported 8.7%, and testing120 sat at 3.34-3.35 V per cell,
 * full, with its remaining capacity equal to its rated capacity, and reported
 * 10%. A full pack reading exactly 10% is a factor of ten, not drift.
 *
 * Firmware 1.3.5 drops the 0.1 and publishes schema 4. Anything older is
 * scaled here, so a board on an old image reads correctly without an update.
 *
 * Only state of charge was affected. remaining_capacity_ah and pack_capacity
 * use the same 0.1 and are both right — they are what the 60.0 Ah figure
 * above comes from.
 */
const FIRST_CORRECT_SOC_SCHEMA = 4;

export function correctedSoc(soc: number | null, schema: number): number | null {
  if (soc === null) return null;
  if (schema >= FIRST_CORRECT_SOC_SCHEMA) return soc;
  // Deliberately not clamped to 100. A pack reporting 103% is telling us
  // something about its calibration, and hiding that behind a clamp is how
  // the bug above survived this long.
  return round(soc * 10, 1);
}

/** Text Postgres accepts in text and jsonb: no NUL, no lone surrogates. */
function cleanText(s: string): string {
  return s.replaceAll("\0", "").toWellFormed();
}

function round(v: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

function deviceTimeMs(doc: Record<string, unknown>): number | null {
  const unix = num(doc.unix_timestamp);
  if (unix !== null) return unix * 1000;
  if (typeof doc.timestamp === "string") {
    const t = Date.parse(doc.timestamp);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/**
 * Which time a reading is filed under. Arrival time is safe but wrong for
 * readings replayed from the device's offline buffer; the device clock is
 * right for those but only once NTP works (the current firmware is hours
 * off). So: device time when the firmware says it is synced and it is not in
 * the future, and for live (non-replay) messages also close to arrival.
 */
export function orderingTime(
  receivedAt: number,
  deviceTime: number | null,
  timeOk: boolean,
  replay: boolean,
  toleranceS: number,
): number {
  if (!timeOk || deviceTime === null) return receivedAt;
  const skewMs = deviceTime - receivedAt;
  if (skewMs > toleranceS * 1000) return receivedAt;
  if (skewMs < -MAX_REPLAY_AGE_MS) return receivedAt;
  if (!replay && skewMs < -toleranceS * 1000) return receivedAt;
  return deviceTime;
}

/**
 * The channel bit out of the group 6 status word. Absent, or anything that
 * is not a boolean, reads as "not reported" rather than "open": a pack that
 * says nothing must not look like a pack with its contactor off.
 */
function parseChannelClosed(v: unknown): boolean | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const c = (v as Record<string, unknown>).channel_closed;
  return typeof c === "boolean" ? c : null;
}

/**
 * At or below this, a cell is treated as not reporting rather than as a
 * reading: excluded from the spread, the minimum and the average, and listed
 * as silent. Zero is a sense lead that has come off; anything up to 2 V is a
 * cell so far below the LFP knee that it is either disconnected or finished,
 * and either way including it would swamp the spread figure with one number.
 * Overridable with CELL_SILENT_MV.
 */
export const DEFAULT_SILENT_FLOOR_V = 2;

/**
 * And at or above this. No LFP cell reaches 4 V — 3.65 V is the charging
 * ceiling — so a channel reading above it is not measuring a cell. The
 * common cause is an open or high-resistance sense tap: the pair either side
 * of it splits its voltage arbitrarily, one channel reading near zero and
 * its neighbour reading impossibly high. Both ends have to be excluded, or
 * the one that is left swamps the spread on its own.
 * Overridable with CELL_IMPLAUSIBLE_MV.
 */
export const DEFAULT_IMPLAUSIBLE_V = 4;

export function parseReading(
  doc: unknown,
  packId: string,
  topic: string,
  receivedAt: number,
  clockToleranceS = 300,
  silentFloorV = DEFAULT_SILENT_FLOOR_V,
  implausibleV = DEFAULT_IMPLAUSIBLE_V,
): Reading {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new PayloadError("payload is not a JSON object");
  }
  const d = doc as Record<string, unknown>;
  const t = (d.telemetry ?? {}) as Record<string, unknown>;
  if (typeof t !== "object" || t === null) {
    throw new PayloadError("telemetry is missing");
  }

  // Cells: the device sends a fixed-size array padded with zeros. The string
  // ends at the last non-zero channel; a zero before that is a real fault.
  const rawCells = Array.isArray(t.cell_voltages_v)
    ? (t.cell_voltages_v as unknown[]).map((v) => num(v) ?? 0)
    : [];
  // Bounds keep one garbage payload from failing a whole database batch
  // (cells are stored as smallint millivolts).
  if (rawCells.length > MAX_CELLS) {
    throw new PayloadError(`${rawCells.length} cells, more than ${MAX_CELLS}`);
  }
  if (rawCells.some((v) => v < 0 || v > MAX_CELL_V)) {
    throw new PayloadError(`cell voltage outside 0–${MAX_CELL_V} V`);
  }
  // Trailing zeros are unused slots in a fixed-size array, not cells. This
  // trim stays at zero whatever the floor is: a last cell sitting at 1.9 V is
  // a real cell in trouble, not padding.
  let last = rawCells.length - 1;
  while (last >= 0 && rawCells[last] <= 0) last--;
  const cells = rawCells.slice(0, last + 1);
  const reporting = (v: number) => v > silentFloorV && v < implausibleV;
  const silentCells = cells.map((v, i) => (reporting(v) ? 0 : i + 1)).filter(Boolean);
  let live = cells.filter(reporting);
  // A pack where no channel is plausible is either in very deep trouble or
  // not really reporting. Either way, fall back to whatever is non-zero so
  // the figures are not simply blank on the reading that matters most.
  if (!live.length) live = cells.filter((v) => v > 0);

  const voltage = measure(t.total_voltage_v);
  const current = signedCurrent(measure(t.total_current_a), num(d.schema) ?? 1);

  let cellMin = null,
    cellMax = null,
    cellAvg = null,
    spreadMv = null,
    sumMismatchV = null;
  if (live.length) {
    cellMin = Math.min(...live);
    cellMax = Math.max(...live);
    cellAvg = round(live.reduce((a, b) => a + b, 0) / live.length, 4);
    spreadMv = Math.round((cellMax - cellMin) * 1000);
    if (voltage !== null && silentCells.length === 0) {
      sumMismatchV = round(cells.reduce((a, b) => a + b, 0) - voltage, 3);
    }
  }

  const moduleTemps = (Array.isArray(t.module_temps_c) ? t.module_temps_c : [])
    .map((v, i) => ({ index: i + 1, value: num(v) }))
    .filter(
      (m): m is { index: number; value: number } =>
        m.value !== null && m.value !== 0 && m.value > -60 && m.value < 300,
    );

  const a = (d.alarms ?? {}) as Record<string, unknown>;
  const alarms = Object.fromEntries(
    ALARM_KEYS.map((k) => [k, a[k] === true]),
  ) as Alarms;

  const uid = typeof d.device_uid === "string" ? cleanText(d.device_uid).trim() : "";
  const fw = typeof d.firmware_version === "string" ? cleanText(d.firmware_version).trim() : "";
  const deviceTime = deviceTimeMs(d);
  const hostTemp = measure(t.host_temp_c);
  const remainingAh = measure(t.remaining_capacity_ah);
  const timeOk = d.time_ok === true;
  const replay = d.replay === true;
  const seq = num(d.seq);

  return {
    packId,
    deviceUid: /^[0-9A-Fa-f]{12}$/.test(uid) ? uid.toUpperCase() : null,
    firmwareVersion: fw ? fw.slice(0, 32) : null,
    // The firmware sets this explicitly; older builds omit it and fake a clock.
    timeSynced: d.time_synced === true,
    bmsSetpoints: parseReportedSetpoints(d.bms_setpoints_raw, d.bms_additional_raw),
    channelClosed: parseChannelClosed(d.bms_status),
    topic,
    ts: orderingTime(receivedAt, deviceTime, timeOk, replay, clockToleranceS),
    receivedAt,
    deviceTime,
    clockSkewS:
      deviceTime === null ? null : Math.round((deviceTime - receivedAt) / 1000),
    timeOk,
    replay,
    seq: seq !== null && Number.isInteger(seq) && Math.abs(seq) < 2 ** 31 ? seq : null,
    status: typeof d.system_status === "string" ? cleanText(d.system_status) : "UNKNOWN",
    schema: num(d.schema) ?? 1,
    voltage,
    current,
    power: voltage !== null && current !== null ? round(voltage * current, 1) : null,
    soc: correctedSoc(measure(t.soc_percent), num(d.schema) ?? 1),
    remainingAh: remainingAh === null ? null : round(remainingAh, 2),
    // 0 almost always means "sensor not fitted", not 0 degC.
    hostTemp: hostTemp === 0 ? null : hostTemp,
    cells,
    silentCells,
    seriesCount: cells.length,
    cellMin,
    cellMax,
    cellAvg,
    spreadMv,
    sumMismatchV,
    moduleTemps,
    alarms,
    activeAlarms: ALARM_KEYS.filter((k) => alarms[k]),
  };
}
