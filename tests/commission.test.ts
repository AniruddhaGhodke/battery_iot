import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { wifiRequest } from "../lib/commission.ts";

describe("what the commissioning endpoint will accept", () => {
  it("takes a pack and a network", () => {
    const r = wifiRequest({
      device_id: "BMS_7823ADD5D8C4",
      wifi_ssid: "Nath_Bsnl",
      wifi_password: "cfcQW@251",
    });
    assert.deepEqual(r, {
      ok: true,
      deviceId: "BMS_7823ADD5D8C4",
      settings: { wifi_ssid: "Nath_Bsnl", wifi_password: "cfcQW@251" },
    });
  });

  it("carries nothing else across, whatever was sent", () => {
    // The point of the separate endpoint: it is reachable with only the
    // commissioning password, so it must not be a way to send anything a
    // commissioning login is not allowed to send.
    const r = wifiRequest({
      device_id: "P1",
      wifi_ssid: "Site",
      wifi_password: "12345678",
      settings: { bms_over_discharge_v: 2.9 },
      bms_over_discharge_v: 2.9,
      telemetry_interval_ms: 1000,
      device_id_new: "something",
    });
    assert.ok(r.ok);
    assert.deepEqual(Object.keys(r.settings).sort(), ["wifi_password", "wifi_ssid"]);
  });

  it("needs both halves", () => {
    assert.equal(wifiRequest({ device_id: "P1", wifi_ssid: "x" }).ok, false);
    assert.equal(wifiRequest({ device_id: "P1", wifi_password: "12345678" }).ok, false);
    assert.equal(wifiRequest({ device_id: "P1", wifi_ssid: "", wifi_password: "12345678" }).ok, false);
  });

  it("needs a pack", () => {
    assert.equal(wifiRequest({ wifi_ssid: "x", wifi_password: "12345678" }).ok, false);
    assert.equal(
      wifiRequest({ device_id: "   ", wifi_ssid: "x", wifi_password: "12345678" }).ok,
      false,
    );
  });

  it("ignores values that are not strings", () => {
    // A number here would otherwise reach the pack as a number and be
    // refused there, a minute later, for no reason anyone could see.
    assert.equal(wifiRequest({ device_id: "P1", wifi_ssid: "x", wifi_password: 12345678 }).ok, false);
    assert.equal(wifiRequest({ device_id: "P1", wifi_ssid: ["x"], wifi_password: "12345678" }).ok, false);
  });

  it("holds to the lengths the firmware holds to", () => {
    const long = "a".repeat(33);
    assert.equal(wifiRequest({ device_id: "P1", wifi_ssid: long, wifi_password: "12345678" }).ok, false);
    assert.equal(wifiRequest({ device_id: "P1", wifi_ssid: "x", wifi_password: "1234567" }).ok, false);
    assert.equal(
      wifiRequest({ device_id: "P1", wifi_ssid: "x", wifi_password: "a".repeat(64) }).ok,
      false,
    );
    assert.equal(
      wifiRequest({ device_id: "P1", wifi_ssid: "a".repeat(32), wifi_password: "a".repeat(63) }).ok,
      true,
    );
  });

  it("does not trim a password", () => {
    // A trailing space in a Wi-Fi password is legal and people do use one.
    const r = wifiRequest({ device_id: "P1", wifi_ssid: "x", wifi_password: "secret  " });
    assert.ok(r.ok);
    assert.equal(r.settings.wifi_password, "secret  ");
  });

  it("handles nothing at all", () => {
    assert.equal(wifiRequest(null).ok, false);
    assert.equal(wifiRequest(undefined).ok, false);
    assert.equal(wifiRequest("not an object").ok, false);
  });
});
