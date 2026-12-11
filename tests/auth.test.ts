import assert from "node:assert/strict";
import { describe, it } from "node:test";

// The module reads COMMISSIONING_USERS once, at import, so this has to be
// set before it is loaded.
process.env.COMMISSIONING_USERS = "commission, fieldeng";
const { COMMISSIONING_KEYS, refuseCommissioning, requestUser, roleFor } = await import(
  "../lib/auth.ts"
);

/** A stand-in for the bits of Request this code touches. */
const withAuth = (header: string | null) => ({
  headers: { get: (n: string) => (n.toLowerCase() === "authorization" ? header : null) },
});

const basic = (user: string, pass = "x") =>
  withAuth(`Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`);

describe("who is asking", () => {
  it("reads the name out of a Basic header", () => {
    assert.equal(requestUser(basic("admin")), "admin");
    assert.equal(requestUser(basic("commission", "pw:with:colons")), "commission");
  });

  it("says unknown rather than guessing", () => {
    assert.equal(requestUser(withAuth(null)), "unknown");
    assert.equal(requestUser(withAuth("Bearer abc")), "unknown");
    assert.equal(requestUser(withAuth("Basic !!!not base64!!!")), "unknown");
    assert.equal(requestUser(basic("")), "unknown");
  });
});

describe("what they may do", () => {
  it("treats only the named logins as commissioning ones", () => {
    assert.equal(roleFor("commission"), "commissioning");
    assert.equal(roleFor("fieldeng"), "commissioning", "the list is comma-separated and trimmed");
    assert.equal(roleFor("admin"), "admin");
  });

  it("does not make unknown a restricted role by accident", () => {
    // An unauthenticated call reaching the app means Caddy was bypassed —
    // inside the compose network, say. Quietly treating that as a limited
    // user would be the wrong lesson to draw: it is not a commissioning
    // login, and the deployment is what has to keep it out.
    assert.equal(roleFor("unknown"), "admin");
  });

  it("lets a commissioning login set the Wi-Fi and nothing else", () => {
    assert.equal(refuseCommissioning("commissioning", ["wifi_ssid", "wifi_password"]), null);
    assert.equal(refuseCommissioning("commissioning", []), null);
  });

  it("refuses the rest, naming what was refused", () => {
    const why = refuseCommissioning("commissioning", ["wifi_ssid", "bms_over_discharge_v"]);
    assert.match(why ?? "", /bms_over_discharge_v/);
    assert.doesNotMatch(why ?? "", /wifi_ssid,/, "the allowed key is not listed as refused");
  });

  it("refuses a field nobody has thought about yet", () => {
    // The check is a whitelist. A setting added next year is refused by a
    // commissioning login until someone decides otherwise, which is the
    // safe direction for this list to fail in.
    assert.ok(refuseCommissioning("commissioning", ["some_future_setting"]));
  });

  it("does not restrict a full login", () => {
    assert.equal(refuseCommissioning("admin", ["bms_over_discharge_v", "telemetry_interval_ms"]), null);
  });

  it("keeps the allowed list to the two Wi-Fi fields", () => {
    // If this ever grows, it should be a decision someone made on purpose.
    assert.deepEqual([...COMMISSIONING_KEYS], ["wifi_ssid", "wifi_password"]);
  });
});
