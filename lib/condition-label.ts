/** Human names for alert conditions. Shared by ingest and the web app. */

import type { Alarms } from "./telemetry";

export const ALARM_LABELS: Record<keyof Alarms, string> = {
  over_current: "Over-current",
  over_discharge: "Over-discharge (low voltage)",
  over_charge: "Over-charge (high voltage)",
  over_temperature: "Over-temperature",
  cell_string_error: "Cell string error",
};

export function conditionLabel(condition: string): string {
  if (condition.startsWith("alarm:")) {
    const k = condition.slice(6) as keyof Alarms;
    return ALARM_LABELS[k] ?? k;
  }
  switch (condition) {
    case "cell:silent":
      return "Cell not reporting";
    case "cell:spread":
      return "High cell imbalance";
    case "channel:open":
      return "Channel open (relays off)";
    case "channel:stuck":
      return "Channel still open - not recovering";
    case "channel:flap":
      return "Channel tripping repeatedly";
    case "channel:welded":
      return "Current flowing through an open channel";
    case "setpoint:unsafe":
      return "BMS protection limit not usable";
    case "setpoint:changed":
      return "BMS limits changed outside the dashboard";
    case "temp:high":
      return "Temperature near the trip point";
    case "temp:rise":
      return "Temperature climbing fast";
    case "current:high":
      return "Current near the trip point";
    case "cell:low":
      return "Cell near the over-discharge cut-off";
    case "offline":
      return "Pack offline";
    case "bms:silent":
      return "BMS not reporting (gateway online)";
    case "system:mqtt":
      return "MQTT broker unreachable";
    case "system:db":
      return "Database unreachable";
    default:
      return condition;
  }
}
