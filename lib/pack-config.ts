/**
 * Remotely settable pack configuration: the one definition of what may be
 * sent, and within what bounds.
 *
 * Shared by ingest (which validates before publishing) and the web app
 * (which builds the form from it), so the dashboard can never offer a value
 * the server would reject. The server validates regardless — the browser is
 * not trusted.
 *
 * Two kinds of setting live here:
 *
 *   target "gateway"  the ESP32's own behaviour, e.g. how often it publishes
 *   target "bms"      forwarded to the BMS over CAN (ids from the 192S
 *                     protocol's "Host data receiving part", CAN id 0xF4)
 *
 * A field marked `pending` is defined but cannot be sent: the gateway
 * firmware does not forward it yet. Sending a key the firmware does not know
 * risks it ignoring the whole message, so `validateSettings` refuses them and
 * the dashboard shows them as awaiting firmware. Nothing here is pending now;
 * the flag is kept for the next field added ahead of its firmware.
 *
 * Values are engineering units — millivolts, amps, degrees. The raw CAN
 * encoding is the firmware's business, not the dashboard's, which keeps the
 * one thing the protocol document does not state (scaling) in the one place
 * that can verify it against the BMS's own broadcast.
 */

export type ConfigKey =
  // gateway
  | "device_id"
  | "reboot"
  | "wifi_ssid"
  | "wifi_password"
  | "can_baud_kbps"
  | "telemetry_interval_ms"
  // BMS protection setpoints
  | "bms_over_discharge_v"
  | "bms_over_charge_v"
  | "bms_over_current_a"
  | "bms_over_temperature_c"
  | "bms_low_temperature_c"
  | "bms_discharge_recovery_v"
  | "bms_charge_recovery_v"
  | "bms_cell_diff_v"
  | "bms_power_off_v"
  | "bms_power_off_delay_s"
  // balancing
  | "bms_auto_balance"
  | "bms_balance_start_v"
  // thermal management
  | "bms_fan_start_c"
  | "bms_ptc_start_c"
  // commissioning
  | "bms_capacity_ah"
  | "bms_series_count"
  | "bms_hall_sensor"
  | "bms_precharge_delay_s"
  | "bms_power_on_default";

export type FieldGroup = "gateway" | "protection" | "balancing" | "thermal" | "commissioning";

export const GROUP_LABEL: Record<FieldGroup, string> = {
  gateway: "Gateway",
  protection: "Protection setpoints",
  balancing: "Balancing",
  thermal: "Thermal management",
  commissioning: "Commissioning",
};

export const GROUP_HELP: Record<FieldGroup, string> = {
  gateway: "The ESP32's own behaviour. Does not touch the BMS.",
  protection:
    "The pack's last line of defence. Raising a limit reduces protection, and the BMS alarm flags the alerts rely on are generated against these values.",
  balancing: "How the BMS equalises cells.",
  thermal: "Fan and heater thresholds.",
  commissioning:
    "Describes the pack itself. Wrong values make every reading wrong — normally set once at build and left alone.",
};

type Common = {
  key: ConfigKey;
  label: string;
  unit: string;
  help: string;
  group: FieldGroup;
  target: "gateway" | "bms";
  /** The device restarts after accepting this, so telemetry stops for a while. */
  restarts: boolean;
  /** CAN command id in the 192S protocol, for whoever writes the firmware. */
  canCommand?: string;
  /**
   * Display units -> the 16-bit value the BMS wants. The BMS's own app shows
   * voltages to 0.01 V and current and capacity to 0.1, which is the
   * resolution the wire carries; see lib/bms-setpoints.ts. Absent means the
   * value goes as it reads.
   */
  canScale?: number;
  /**
   * The parameter takes a signed value.
   *
   * Only 0x18 does. The firmware accepts a plain negative number there and
   * encodes the two's complement itself; everywhere else a negative count
   * is refused by the device, so the unsigned range is the right check.
   */
  canSigned?: boolean;
  /** Firmware does not forward this yet, so it cannot be sent. */
  pending?: boolean;
  /**
   * Never store or log the value, and never show it back.
   *
   * A Wi-Fi password is sent so the device can use it and is then the
   * device's business, not ours. Keeping a copy in config_requests would
   * put it in every query, log line and backup of this database, for no
   * benefit — nothing here ever needs to read it again. The firmware takes
   * the same view and says so: "Password is not logged."
   */
  secret?: boolean;
};

export type FieldSpec = Common &
  (
    | { kind: "enum"; values: number[] }
    | { kind: "range"; min: number; max: number; step: number }
    | { kind: "bool"; onValue: number; offValue: number }
    // A string setting. `pattern` and `maxLength` mirror the firmware's own
    // check, so the dashboard refuses what the device would refuse.
    | { kind: "text"; pattern: RegExp; maxLength: number; placeholder: string }
  );

export const CONFIG_FIELDS: FieldSpec[] = [
  // ---- gateway -----------------------------------------------------------
  {
    key: "device_id",
    kind: "text",
    // Mirrors isValidDeviceId in the firmware's configManager.cpp.
    pattern: /^[A-Za-z0-9_-]{1,31}$/,
    maxLength: 31,
    placeholder: "EM_PACK_40S_01",
    label: "Device name",
    unit: "",
    help: "The name this pack reports itself as. Identity is the hardware UID, not this, so renaming keeps all of its history and is how two boards sharing a name are told apart.",
    group: "gateway",
    target: "gateway",
    restarts: false,
  },
  {
    key: "wifi_ssid",
    kind: "text",
    // 1..32 bytes is the 802.11 limit; the firmware stores 33 with the
    // terminator. Spaces are legal in an SSID, so only the length is checked.
    pattern: /^.{1,32}$/,
    maxLength: 32,
    placeholder: "Nath_Bsnl",
    label: "Wi-Fi network",
    unit: "",
    help: "Case-sensitive, exactly as the router broadcasts it. A wrong name here does not brick the pack — it falls back to the mobile network — but it does mean it stays on mobile data until corrected.",
    group: "gateway",
    target: "gateway",
    restarts: false,
  },
  {
    key: "wifi_password",
    kind: "text",
    pattern: /^.{8,63}$/,
    maxLength: 63,
    placeholder: "the network's password",
    label: "Wi-Fi password",
    unit: "",
    help: "Sent to the pack and not kept here. The pack tries the new network and only commits it once both Wi-Fi and the broker reconnect; if either fails it reverts to the credentials it had.",
    group: "gateway",
    target: "gateway",
    restarts: false,
    secret: true,
  },
  {
    key: "can_baud_kbps",
    kind: "enum",
    // 250 only. The 192S protocol runs at 250 kHz and has no bitrate command,
    // so 500 would silence the BMS link; it is not offered. Kept as a field so
    // a pack can be put back to 250 if it is ever changed by other means.
    values: [250],
    label: "CAN bitrate",
    unit: "kbps",
    help: "Fixed at 250 to match the 192S BMS. Sending it again is harmless and puts a mis-set pack back.",
    group: "gateway",
    target: "gateway",
    restarts: true,
  },
  {
    key: "telemetry_interval_ms",
    kind: "range",
    min: 1_000,
    max: 300_000,
    step: 1_000,
    label: "Telemetry interval",
    unit: "ms",
    help: "How often the pack publishes. Longer intervals delay alerts by the same amount.",
    group: "gateway",
    target: "gateway",
    restarts: false,
  },
  {
    key: "reboot",
    kind: "bool",
    onValue: 1,
    offValue: 0,
    label: "Restart the gateway",
    unit: "",
    help: "Restarts the board, not the BMS. The way back from a gateway that has stopped talking to its battery and cannot fix itself — which otherwise needs somebody at the site. Telemetry stops for about half a minute. Sending it off does nothing.",
    group: "gateway",
    target: "gateway",
    restarts: true,
  },

  // ---- BMS protection setpoints -------------------------------------------
  // Units and resolution come from the BMS's own configuration app, which
  // shows voltages to 0.01 V and current and capacity to 0.1 — so the wire
  // carries hundredths of a volt and tenths of an amp, not millivolts.
  // `canScale` converts; see lib/bms-setpoints.ts for why this is not taken
  // from the protocol document.
  {
    key: "bms_over_discharge_v",
    kind: "range",
    min: 2,
    max: 3,
    step: 0.01,
    canScale: 100,
    label: "Over-discharge cut-off",
    unit: "V/cell",
    help: "Per cell. Below about 2.50 V an LFP cell is into the knee with almost nothing left.",
    group: "protection",
    target: "bms",
    canCommand: "0x01",
    restarts: false,
  },
  {
    key: "bms_over_charge_v",
    kind: "range",
    min: 3.4,
    max: 3.8,
    step: 0.01,
    canScale: 100,
    label: "Over-charge cut-off",
    unit: "V/cell",
    help: "Per cell. 3.65 V is the usual LFP ceiling; above that costs cycle life quickly.",
    group: "protection",
    target: "bms",
    canCommand: "0x05",
    restarts: false,
  },
  {
    key: "bms_over_current_a",
    kind: "range",
    min: 1,
    max: 1_000,
    step: 0.1,
    canScale: 10,
    label: "Over-current limit",
    unit: "A",
    help: "Must sit below the contactor, fuse and cable rating, not just the cells'.",
    group: "protection",
    target: "bms",
    canCommand: "0x02",
    restarts: false,
  },
  {
    key: "bms_over_temperature_c",
    kind: "range",
    min: 0,
    max: 100,
    step: 0.1,
    canScale: 10,
    label: "Over-temperature limit",
    unit: "°C",
    help: "Raising this silences the over-temperature alert as well as the protection.",
    group: "protection",
    target: "bms",
    canCommand: "0x06",
    restarts: false,
  },
  {
    key: "bms_low_temperature_c",
    kind: "range",
    min: -100,
    max: 0,
    step: 1,
    // Scale and sign unconfirmed, and now actively contradicted: pack
    // 7823ADD5D8C4 reports 60 for this parameter. That is not a signed
    // low-temperature limit — neither +60 nor -60 °C is one — so it is
    // more likely 6.0 °C at scale 10, or an offset encoding. Sending our
    // -100..0 reading of it would write something nobody intended to a
    // charge-cutoff protection, so it stays unsendable until a pack is
    // seen agreeing with the BMS app on one interpretation.
    pending: true,
    label: "Low-temperature limit",
    unit: "°C",
    help: "Charging LFP below 0 °C plates lithium. The protocol allows −100 to 0, but this pack reports 60 for it, which fits neither sign — the encoding has to be confirmed against the BMS app before it can be written.",
    group: "protection",
    target: "bms",
    canCommand: "0x18",
    canSigned: true,
    restarts: false,
  },
  {
    key: "bms_discharge_recovery_v",
    kind: "range",
    min: 2,
    max: 3.3,
    step: 0.01,
    canScale: 100,
    label: "Discharge recovery",
    unit: "V/cell",
    help: "Where discharge protection releases. Set it above the cut-off or the pack will chatter.",
    group: "protection",
    target: "bms",
    canCommand: "0x0B",
    restarts: false,
  },
  {
    key: "bms_charge_recovery_v",
    kind: "range",
    min: 3.2,
    max: 3.7,
    step: 0.01,
    canScale: 100,
    label: "Charge recovery",
    unit: "V/cell",
    help: "Where charge protection releases. Set it below the cut-off.",
    group: "protection",
    target: "bms",
    canCommand: "0x0A",
    restarts: false,
  },
  {
    key: "bms_cell_diff_v",
    kind: "range",
    min: 0,
    max: 5,
    step: 0.01,
    canScale: 100,
    label: "Cell difference limit",
    unit: "V",
    help: "The BMS's own imbalance protection, and it ships effectively disabled at 5.00 V — no real spread will ever reach it. The dashboard's imbalance alert is separate and stays at ALERT_SPREAD_MV.",
    group: "protection",
    target: "bms",
    canCommand: "0x17",
    restarts: false,
  },
  {
    key: "bms_power_off_v",
    kind: "range",
    min: 1.8,
    max: 3.3,
    step: 0.01,
    canScale: 100,
    label: "Host power-off voltage",
    unit: "V/cell",
    help: "Where the BMS shuts its own electronics down to stop draining the pack.",
    group: "protection",
    target: "bms",
    canCommand: "0x0E",
    restarts: false,
  },
  {
    key: "bms_power_off_delay_s",
    kind: "range",
    min: 0,
    max: 3_600,
    step: 1,
    label: "Power-off delay",
    unit: "s",
    help: "How long the low-voltage condition must hold before the BMS shuts down.",
    group: "protection",
    target: "bms",
    canCommand: "0x0F",
    restarts: false,
  },

  // ---- balancing ----------------------------------------------------------
  {
    key: "bms_auto_balance",
    kind: "bool",
    // Note the inversion: 0x08 uses 0x0002 for on and 0x0001 for off, the
    // opposite of every other on/off command in the protocol.
    onValue: 2,
    offValue: 1,
    label: "Automatic balancing",
    unit: "",
    help: "Turning this off lets imbalance grow — the dashboard will keep reporting the spread, but nothing will act on it.",
    group: "balancing",
    target: "bms",
    canCommand: "0x08",
    restarts: false,
  },
  {
    key: "bms_balance_start_v",
    kind: "range",
    // Up to 3.90: a pack was found running 3.78, which the old 3.70 ceiling
    // would have refused.
    min: 3,
    max: 3.9,
    step: 0.01,
    canScale: 100,
    label: "Balance start voltage",
    unit: "V/cell",
    help: "Balancing only runs above this while charging.",
    group: "balancing",
    target: "bms",
    canCommand: "0x11",
    restarts: false,
  },

  // ---- thermal ------------------------------------------------------------
  {
    key: "bms_fan_start_c",
    kind: "range",
    min: 0,
    max: 100,
    step: 1,
    // Shown as a whole number in the BMS app, unlike the protection
    // temperature, which shows a decimal.
    label: "Fan start",
    unit: "°C",
    help: "Set it well below the over-temperature limit so cooling has a chance to work.",
    group: "thermal",
    target: "bms",
    canCommand: "0x1A",
    restarts: false,
  },
  {
    key: "bms_ptc_start_c",
    kind: "range",
    min: 0,
    max: 100,
    step: 1,
    label: "Heater start",
    unit: "°C",
    help: "Where the PTC heater comes on. Should sit above the low-temperature limit.",
    group: "thermal",
    target: "bms",
    canCommand: "0x1B",
    restarts: false,
  },

  // ---- commissioning ------------------------------------------------------
  {
    key: "bms_capacity_ah",
    kind: "range",
    // 6,553.5 is where tenths of an amp-hour stop fitting in 16 bits.
    min: 1,
    max: 6_000,
    step: 0.1,
    canScale: 10,
    label: "Pack capacity",
    unit: "Ah",
    help: "Changing this rescales SOC and every stored capacity figure.",
    group: "commissioning",
    target: "bms",
    canCommand: "0x03",
    restarts: false,
  },
  {
    key: "bms_series_count",
    kind: "range",
    min: 1,
    max: 192,
    step: 1,
    label: "Cells in series",
    unit: "cells",
    help: "Must match the hardware. A wrong value breaks every per-cell reading and the protection with it.",
    group: "commissioning",
    target: "bms",
    canCommand: "0x04",
    restarts: false,
  },
  {
    key: "bms_hall_sensor",
    kind: "enum",
    values: [1, 2, 3],
    label: "Hall sensor type",
    unit: "",
    help: "Must match the fitted current sensor; the protocol's default is 2. A wrong type makes every current reading wrong.",
    group: "commissioning",
    target: "bms",
    canCommand: "0x19",
    restarts: false,
  },
  {
    key: "bms_power_on_default",
    kind: "bool",
    onValue: 1,
    offValue: 2,
    label: "Channel state after power-on",
    unit: "",
    help: "What the channel does when the BMS powers up. Decide this together with channel control: switching the channel off remotely means nothing if a power cycle closes it again.",
    group: "commissioning",
    target: "bms",
    canCommand: "0x0C",
    restarts: false,
  },
  {
    key: "bms_precharge_delay_s",
    kind: "range",
    min: 0,
    max: 600,
    step: 1,
    label: "Pre-charge delay",
    unit: "s",
    help: "How long pre-charge runs before the main contactor closes.",
    group: "commissioning",
    target: "bms",
    canCommand: "0x16",
    restarts: false,
  },
];

export const FIELD_BY_KEY: Record<ConfigKey, FieldSpec> = Object.fromEntries(
  CONFIG_FIELDS.map((f) => [f.key, f]),
) as Record<ConfigKey, FieldSpec>;

/** Fields that can actually be sent today. */
export function sendableFields(): FieldSpec[] {
  return CONFIG_FIELDS.filter((f) => !f.pending);
}

export const FIELD_GROUPS: FieldGroup[] = ["gateway", "protection", "balancing", "thermal", "commissioning"];

/** Settings are numbers in engineering units, or text for a name. */
export type ConfigValue = number | string;

export type ConfigSettings = Partial<Record<ConfigKey, ConfigValue>>;

export type Validation =
  | { ok: true; settings: ConfigSettings; restarts: boolean }
  | { ok: false; errors: string[] };

/** Null when this value is acceptable for the field, otherwise why not. */
export function fieldError(f: FieldSpec, v: unknown): string | null {
  if (f.kind === "text") {
    if (typeof v !== "string") return `${f.label}: must be text`;
    const s = v.trim();
    if (!s) return `${f.label}: cannot be empty`;
    if (s.length > f.maxLength) return `${f.label}: at most ${f.maxLength} characters`;
    return f.pattern.test(s) ? null : `${f.label}: letters, digits, _ and - only`;
  }
  if (typeof v !== "number" || !Number.isFinite(v)) return `${f.label}: not a number`;
  if (f.kind === "enum") {
    return f.values.includes(v)
      ? null
      : `${f.label}: must be ${f.values.join(" or ")}${f.unit ? ` ${f.unit}` : ""}`;
  }
  if (f.kind === "bool") {
    return v === f.onValue || v === f.offValue ? null : `${f.label}: must be on or off`;
  }
  if (v < f.min || v > f.max) {
    return `${f.label}: must be ${f.min.toLocaleString("en-IN")}–${f.max.toLocaleString("en-IN")} ${f.unit}`;
  }
  // Resolution is whatever the wire can carry: a whole count after scaling.
  const scale = f.canScale ?? 1;
  const wire = v * scale;
  if (Math.abs(wire - Math.round(wire)) > 1e-6) {
    const finest = scale === 1 ? 1 : 1 / scale;
    return `${f.label}: the finest step is ${finest} ${f.unit}`.trimEnd();
  }
  // Signed parameters get the int16 range, unsigned ones the uint16 range.
  // Before this distinction existed the low-temperature limit was refused
  // here for every value it can legally take, since its whole range is
  // below zero.
  const lo = f.canSigned ? -32_768 : 0;
  const hi = f.canSigned ? 32_767 : 65_535;
  if (f.target === "bms" && (Math.round(wire) < lo || Math.round(wire) > hi)) {
    return `${f.label}: does not fit the 16-bit value the BMS takes`;
  }
  return null;
}

/**
 * The 16-bit number that goes on the wire for a value in display units.
 *
 * Rounded, because 2.3 * 100 is 229.99999999999997 in binary floating point
 * and a protection limit one count low for that reason would be a silly way
 * to lose. Callers validate with fieldError first; this does not re-check.
 */
export function canEncode(f: FieldSpec, v: number): number {
  return Math.round(v * (f.canScale ?? 1));
}

/** One BMS parameter write, in the shape the supplier's firmware parses. */
export type BmsWrite = { parameterId: number; valueRaw: number; key: ConfigKey };

/**
 * The parameters the device will actually put on the bus.
 *
 * This mirrors isRemoteWritableBmsParameter in the supplier's firmware. A
 * command outside it is refused there, so sending one gains nothing but a
 * round trip and a failed request: 0x08 (auto-balance), 0x0C, 0x0E and 0x0F
 * are not on their list. 0x07, the channel, is deliberately absent — it is
 * not a parameter write and travels on its own topic with an expiry.
 */
export const BMS_REMOTE_WRITABLE: ReadonlySet<number> = new Set([
  0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x0a, 0x0b, 0x11, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a,
  0x1b,
]);

/**
 * The settings with every secret replaced by a marker.
 *
 * Used for anything that outlives the request: the row in the database,
 * the log line, the history on /settings. The real value goes to the pack
 * and nowhere else. Storing a Wi-Fi password would put it in every query,
 * log and backup of this database to no purpose, since nothing here ever
 * reads it back.
 */
export function redactSecrets(settings: ConfigSettings): ConfigSettings {
  const out: ConfigSettings = {};
  for (const [k, v] of Object.entries(settings)) {
    out[k as ConfigKey] = FIELD_BY_KEY[k as ConfigKey]?.secret ? "(not stored)" : v;
  }
  return out;
}

/**
 * The BMS parameter writes a set of settings turns into.
 *
 * The conversion from what a person typed to what the wire carries happens
 * here, once, and the device is handed finished counts. The alternative —
 * sending 2.45 and letting the firmware scale it — would put the same table
 * in two places, and the two drifting apart would write a protection limit
 * a hundred times wrong with nothing to catch it. Here the value we send is
 * the value we later compare against what the BMS reports back.
 *
 * 0x18 is the one signed parameter (-100..0 °C). It goes as a plain negative
 * number: the firmware does the two's complement itself, and doing it here
 * as well would send 65436 and be rejected as out of range.
 *
 * Gateway settings have no CAN command and are left to the firmware's own
 * configuration handling, in a message of their own — the device refuses a
 * request that mixes the two.
 */
export function bmsWrites(settings: ConfigSettings): BmsWrite[] {
  const out: BmsWrite[] = [];
  for (const [k, v] of Object.entries(settings)) {
    const f = FIELD_BY_KEY[k as ConfigKey];
    if (!f?.canCommand || typeof v !== "number") continue;
    out.push({
      parameterId: Number.parseInt(f.canCommand, 16),
      valueRaw: canEncode(f, v),
      key: f.key,
    });
  }
  return out;
}

/** The writes the device will not accept, with the reason, for a 400. */
export function unwritableParameters(writes: BmsWrite[]): string[] {
  return writes
    .filter((w) => !BMS_REMOTE_WRITABLE.has(w.parameterId))
    .map(
      (w) =>
        `${w.key}: the firmware does not accept remote writes to command 0x${w.parameterId
          .toString(16)
          .padStart(2, "0")}`,
    );
}

/**
 * Checks a settings object from the dashboard. Unknown keys are an error
 * rather than being dropped, so a typo cannot silently send nothing, and
 * fields the firmware does not support yet are refused outright.
 */
export function validateSettings(input: unknown): Validation {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["settings must be a JSON object"] };
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (!entries.length) return { ok: false, errors: ["no settings to send"] };

  const errors: string[] = [];
  const settings: ConfigSettings = {};
  for (const [k, v] of entries) {
    const f = FIELD_BY_KEY[k as ConfigKey];
    if (!f) {
      errors.push(`${k}: not a setting this firmware supports`);
      continue;
    }
    if (f.pending) {
      errors.push(`${f.label}: the gateway firmware does not forward this yet`);
      continue;
    }
    const err = fieldError(f, v);
    if (err) errors.push(err);
    else settings[f.key] = f.kind === "text" ? (v as string).trim() : (v as number);
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    settings,
    restarts: Object.keys(settings).some((k) => FIELD_BY_KEY[k as ConfigKey].restarts),
  };
}

/** How long a pack may be silent after a restart before we call it offline. */
export const RESTART_GRACE_MS = 120_000;

/**
 * Staleness threshold for a pack publishing at this interval. The global
 * default suits the 5 s interval; a longer one must not read as offline.
 */
export function staleAfterMs(intervalMs: number | null, defaultMs: number): number {
  if (!intervalMs) return defaultMs;
  return Math.max(defaultMs, intervalMs * 3);
}

export type RequestStatus =
  | "pending"
  | "sent"
  // OTA only: the device is pulling the image over HTTPS.
  | "downloading"
  // BMS setpoints: the frame went out, waiting for the pack to report the
  // value back. The BMS does not acknowledge a CAN write, so this is the
  // only evidence that it took.
  | "verifying"
  | "restarting"
  | "applied"
  | "rejected"
  | "timeout"
  | "failed"
  // A person stopped waiting. Distinct from "failed", which means the pack
  // tried and could not: cancelling does not recall a command the pack has
  // already been handed.
  | "cancelled";

export const STATUS_LABEL: Record<RequestStatus, string> = {
  pending: "Pending",
  sent: "Sent, waiting for the device",
  downloading: "Downloading the image",
  verifying: "Sent, waiting for the pack to confirm it",
  restarting: "Reconnecting — waiting for the device",
  applied: "Applied",
  rejected: "Rejected by the device",
  timeout: "No response",
  failed: "Could not send",
  cancelled: "Cancelled",
};

/** Statuses that will not change again. */
export function isFinal(s: RequestStatus): boolean {
  return (
    s === "applied" ||
    s === "rejected" ||
    s === "timeout" ||
    s === "failed" ||
    s === "cancelled"
  );
}
