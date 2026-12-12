/** Ingest configuration, read once from the environment. */

import os from "node:os";

function list(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function int(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const config = {
  databaseUrl: process.env.DATABASE_URL || "postgres://bms:bms_local@localhost:5433/bms",

  // Our Mosquitto on the droplet. In Docker there, MQTT_URL is mqtt://mosquitto:1883.
  mqttUrl: process.env.MQTT_URL || "mqtt://159-89-160-225.sslip.io:1883",
  mqttUsername: process.env.MQTT_USERNAME || undefined,
  mqttPassword: process.env.MQTT_PASSWORD || undefined,
  mqttTopic: process.env.MQTT_TOPIC || "emspl/a7f3c2/+/data",
  // Fixed per machine, not random: the broker keeps a persistent session
  // under this id and queues messages while ingest restarts. Two ingest
  // processes must not share it, or they keep kicking each other off.
  mqttClientId: process.env.MQTT_CLIENT_ID || `bms-ingest-${os.hostname()}`,

  // Seeded into the packs table at startup. Packs can be enabled or disabled
  // in the database after that.
  allowedDevices: list(process.env.ALLOWED_DEVICES),
  // Register any unknown device_id automatically. Only sensible now that the
  // broker needs a login; still off by default.
  autoRegister: process.env.AUTO_REGISTER_DEVICES === "true",

  // Device clock is trusted for ordering only when it says it is synced and
  // is within this many seconds of arrival (see PLAN.md, "Time").
  clockToleranceS: int(process.env.CLOCK_TOLERANCE_S, 300),
  // Outside this band a cell counts as not reporting (lib/telemetry.ts).
  cellSilentMv: int(process.env.CELL_SILENT_MV, 2000),
  cellImplausibleMv: int(process.env.CELL_IMPLAUSIBLE_MV, 4000),

  flushIntervalMs: int(process.env.FLUSH_INTERVAL_MS, 1000),
  flushMaxRows: int(process.env.FLUSH_MAX_ROWS, 1000),
  // If the database is down, keep at most this many readings in memory.
  bufferMaxRows: int(process.env.BUFFER_MAX_ROWS, 50_000),

  // Remote configuration (ingest/commands.ts; README, "Remote configuration").
  // {slug} is the pack's own topic segment, learned from its telemetry topic.
  remoteConfig: {
    setTopic: process.env.CONFIG_SET_TOPIC || "emspl/a7f3c2/{slug}/config/set",
    ackTopic: process.env.CONFIG_ACK_TOPIC || "emspl/a7f3c2/{slug}/config/ack",
    // No acknowledgement within this and the request is given up on.
    ackTimeoutMs: int(process.env.CONFIG_ACK_TIMEOUT_S, 20) * 1000,
    // After an acknowledged restart, how long telemetry may take to return.
    restartGraceMs: int(process.env.CONFIG_RESTART_GRACE_S, 120) * 1000,
    // Switching the channel is a control action, not a setting: its own topic
    // and its own ACL entry (lib/pack-control.ts).
    controlSetTopic: process.env.CONTROL_SET_TOPIC || "emspl/a7f3c2/{slug}/control/set",
    controlAckTopic: process.env.CONTROL_ACK_TOPIC || "emspl/a7f3c2/{slug}/control/ack",
    // A control command the firmware receives after this is to be ignored.
    controlExpiryMs: int(process.env.CONTROL_EXPIRY_S, 60) * 1000,
    // Refuse to open the channel above this current.
    controlMaxCurrentA: int(process.env.CONTROL_MAX_CURRENT_A, 5),

    // Firmware updates (lib/firmware.ts). The device pulls the image over
    // HTTPS itself; we only tell it where and what hash to expect.
    otaCommandTopic: process.env.OTA_COMMAND_TOPIC || "emspl/a7f3c2/{slug}/ota/command",
    otaStatusTopic: process.env.OTA_STATUS_TOPIC || "emspl/a7f3c2/{slug}/ota/status",
    // What the gateway says about itself, as opposed to about the battery.
    // Retained and published every 30 s, so "the board is there" survives
    // the BMS being switched off.
    gatewayStatusTopic: process.env.GATEWAY_STATUS_TOPIC || "emspl/a7f3c2/{slug}/status",
    // Where the dashboard serves images from. Must be the public HTTPS name:
    // the device checks the scheme and pins the CA, so an internal address or
    // an http:// URL is refused before anything is downloaded.
    firmwareBaseUrl:
      process.env.FIRMWARE_BASE_URL ||
      (process.env.SITE_ADDRESS ? `https://${process.env.SITE_ADDRESS}` : ""),
    // A 1.5 MB image over a weak site connection is slow; the device says
    // nothing more until it finishes or fails.
    otaDownloadTimeoutMs: int(process.env.OTA_DOWNLOAD_TIMEOUT_MIN, 15) * 60_000,
    // After "installed" the board reboots, reconnects and re-syncs its clock.
    otaRestartGraceMs: int(process.env.OTA_RESTART_GRACE_MIN, 5) * 60_000,
    verifyTimeoutMs: int(process.env.CONFIG_VERIFY_TIMEOUT_S, 120) * 1000,
    controlVerifyTimeoutMs: int(process.env.CONTROL_VERIFY_TIMEOUT_S, 30) * 1000,
    verifyReadings: int(process.env.CONFIG_VERIFY_READINGS, 2),
  },

  statusPort: int(process.env.STATUS_PORT, 3101),

  // WhatsApp alerts (ingest/alerts.ts; README, "WhatsApp alerts"). Off unless
  // ALERTS_ENABLED=true, so a local ingest never messages anyone. When off,
  // alerts are still worked out, logged and stored in alert_log.
  alerts: {
    enabled: process.env.ALERTS_ENABLED === "true",
    recipients: list(process.env.ALERT_RECIPIENTS),
    whatsapp: {
      token: process.env.WHATSAPP_TOKEN || "",
      phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
      template: process.env.WHATSAPP_TEMPLATE || "battery_alert",
      language: process.env.WHATSAPP_TEMPLATE_LANG || "en",
      apiVersion: process.env.WHATSAPP_API_VERSION || "v26.0",
    },
    timeZone: process.env.ALERT_TIMEZONE || "Asia/Kolkata",
    timeZoneLabel: process.env.ALERT_TIMEZONE_LABEL ?? "IST",
    mutedPacks: list(process.env.ALERT_MUTE_PACKS),
    alarmDebounceMs: int(process.env.ALERT_DEBOUNCE_S, 10) * 1000,
    cellDebounceMs: int(process.env.ALERT_CELL_DEBOUNCE_S, 120) * 1000,
    channelDebounceMs: int(process.env.ALERT_CHANNEL_DEBOUNCE_S, 30) * 1000,
    channelStuckMs: int(process.env.ALERT_CHANNEL_STUCK_MIN, 30) * 60_000,
    channelFlapTrips: int(process.env.ALERT_CHANNEL_FLAP_TRIPS, 3),
    channelFlapWindowMs: int(process.env.ALERT_CHANNEL_FLAP_WINDOW_MIN, 60) * 60_000,
    setpointWriteGraceMs: int(process.env.ALERT_SETPOINT_WRITE_GRACE_MIN, 15) * 60_000,
    setpointChangeHoldMs: int(process.env.ALERT_SETPOINT_CHANGE_HOLD_MIN, 30) * 60_000,
    setpointDebounceMs: int(process.env.ALERT_SETPOINT_DEBOUNCE_S, 60) * 1000,
    // Temperature. The trip point comes from the pack itself where it
    // reports one; these are the margin, the fallback and the hard cap.
    tempDebounceMs: int(process.env.ALERT_TEMP_DEBOUNCE_S, 30) * 1000,
    tempMarginC: int(process.env.ALERT_TEMP_MARGIN_C, 5),
    tempFallbackC: int(process.env.ALERT_TEMP_FALLBACK_C, 45),
    tempCapC: int(process.env.ALERT_TEMP_CAP_C, 55),
    bmsTempScale: int(process.env.BMS_TEMP_SCALE, 10),
    currentMarginPct: int(process.env.ALERT_CURRENT_MARGIN_PCT, 10),
    // 0 = off until a pack reports its own trip point.
    currentFallbackA: int(process.env.ALERT_CURRENT_FALLBACK_A, 0),
    currentDebounceMs: int(process.env.ALERT_CURRENT_DEBOUNCE_S, 10) * 1000,
    bmsCurrentScale: int(process.env.BMS_CURRENT_SCALE, 10),
    cellLowMarginV: int(process.env.ALERT_CELL_LOW_MARGIN_MV, 100) / 1000,
    cellLowFallbackV: int(process.env.ALERT_CELL_LOW_FALLBACK_MV, 2800) / 1000,
    cellLowFloorV: int(process.env.ALERT_CELL_LOW_FLOOR_MV, 2500) / 1000,
    cellLowDebounceMs: int(process.env.ALERT_CELL_LOW_DEBOUNCE_S, 10) * 1000,
    bmsVoltScale: int(process.env.BMS_VOLT_SCALE, 100),
    tempRiseC: int(process.env.ALERT_TEMP_RISE_C, 5),
    tempRiseWindowMs: int(process.env.ALERT_TEMP_RISE_WINDOW_S, 60) * 1000,
    tempRiseDebounceMs: int(process.env.ALERT_TEMP_RISE_DEBOUNCE_S, 0) * 1000,
    clearMs: int(process.env.ALERT_CLEAR_S, 60) * 1000,
    offlineMs: int(process.env.ALERT_OFFLINE_MIN, 10) * 60_000,
    bmsSilentMs: int(process.env.ALERT_BMS_SILENT_MIN, 5) * 60_000,
    gatewayFreshMs: int(process.env.ALERT_GATEWAY_FRESH_S, 90) * 1_000,
    systemDownMs: int(process.env.ALERT_SYSTEM_DOWN_MIN, 3) * 60_000,
    spreadMv: int(process.env.ALERT_SPREAD_MV, 100),
    // 0 keeps the default of 80 % of the raise threshold.
    spreadClearMv: int(process.env.ALERT_SPREAD_CLEAR_MV, 0),
    cooldownMs: int(process.env.ALERT_COOLDOWN_MIN, 15) * 60_000,
    // Safety net against a runaway loop: messages per rolling hour, all recipients.
    maxPerHour: int(process.env.ALERT_MAX_PER_HOUR, 60),
    // The 24 h cause analysis runs before the message goes out; past this it
    // is dropped and the alert is sent without it.
    diagnosisTimeoutMs: int(process.env.ALERT_ANALYSIS_TIMEOUT_S, 8) * 1000,
  },
  // Payloads bigger than this are someone else's traffic, not ours.
  maxPayloadBytes: 64 * 1024,
};
