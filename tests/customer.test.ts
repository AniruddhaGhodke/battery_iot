import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseReading } from "../lib/telemetry.ts";

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Both modules read their env once, at import, so these come first.
process.env.COMMISSIONING_USERS = "commission, fieldeng";
process.env.CUSTOMER_PACKS = "acme:jalgav2|jalgav3, mayekar:testing120, newcust, fieldeng:jalgav2";

// Caddy's own login file. "forgotten" has a password line but no entry
// in CUSTOMER_PACKS above — the half-finished setup this guards against.
const loginFile = join(mkdtempSync(join(tmpdir(), "cust-")), "customers.caddy");
writeFileSync(
  loginFile,
  ["# a comment", "", "acme $2a$14$hashhashhash", "forgotten $2a$14$otherhash"].join("\n"),
);
process.env.CUSTOMER_LOGINS_FILE = loginFile;

const { customerPacks, maySeePack, refuseCommissioning, roleFor } = await import("../lib/auth.ts");
const { allowedForCustomer, customerPoints, customerReading, customerSummary, packAccess } =
  await import("../lib/customer-view.ts");

const basic = (user: string) => ({
  headers: {
    get: (n: string) =>
      n.toLowerCase() === "authorization"
        ? `Basic ${Buffer.from(`${user}:pw`).toString("base64")}`
        : null,
  },
});

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);

function reading() {
  return parseReading(
    {
      device_id: "jalgav2",
      device_uid: "C070AAD5D8C4",
      firmware_version: "1.3.5",
      // Schema 4: sign and state of charge both arrive correct, so -12.5 A
      // and 64% here are what the dashboard shows. The legacy normalisations
      // have their own tests in telemetry.test.ts; this fixture is about
      // what a customer is shown, not about scaling.
      schema: 4,
      unix_timestamp: NOW / 1000,
      system_status: "ONLINE",
      telemetry: {
        total_voltage_v: 182.4,
        total_current_a: -12.5,
        soc_percent: 64,
        remaining_capacity_ah: 180,
        host_temp_c: 31,
        cell_voltages_v: [3.2, 3.25, 3.19, 0],
        module_temps_c: [29.2, 30.1],
      },
      alarms: {
        over_current: false,
        over_discharge: true,
        over_charge: false,
        over_temperature: false,
        cell_string_error: false,
      },
    },
    "jalgav2",
    "emspl/a7f3c2/pack1/telemetry",
    NOW,
  );
}

describe("who is a customer", () => {
  it("treats a name listed in CUSTOMER_PACKS as a customer", () => {
    assert.equal(roleFor("acme"), "customer");
    assert.equal(roleFor("mayekar"), "customer");
  });

  it("leaves the existing roles alone", () => {
    assert.equal(roleFor("admin"), "admin");
    assert.equal(roleFor("commission"), "commissioning");
  });

  it("resolves a name in both lists toward the role that can do less", () => {
    // fieldeng is in COMMISSIONING_USERS and in CUSTOMER_PACKS. That is a
    // mistake in the deploy config, and it must not grant Wi-Fi writes.
    assert.equal(roleFor("fieldeng"), "customer");
    assert.equal(refuseCommissioning("customer", ["wifi_ssid"]), "a customer login cannot change settings");
  });

  it("treats a name in Caddy's login file as a customer even when CUSTOMER_PACKS forgot it", () => {
    // The half-finished setup: a password line exists, the pack mapping
    // does not. This must not fall through to admin.
    assert.equal(roleFor("forgotten"), "customer");
    assert.equal(customerPacks("forgotten").size, 0);
    assert.equal(maySeePack("customer", "forgotten", "jalgav2"), false);
  });

  it("ignores comments and blank lines in the login file", () => {
    assert.equal(roleFor("#"), "admin");
    assert.equal(roleFor("a"), "admin");
  });

  it("gives a customer with no packs listed nothing, not everything", () => {
    assert.equal(roleFor("newcust"), "customer");
    assert.equal(customerPacks("newcust").size, 0);
    assert.equal(maySeePack("customer", "newcust", "jalgav2"), false);
  });
});

describe("which packs a customer may see", () => {
  it("allows their own and refuses everyone else's", () => {
    assert.equal(maySeePack("customer", "acme", "jalgav2"), true);
    assert.equal(maySeePack("customer", "acme", "jalgav3"), true);
    assert.equal(maySeePack("customer", "acme", "testing120"), false);
    assert.equal(maySeePack("customer", "mayekar", "jalgav2"), false);
  });

  it("does not restrict admin or commissioning logins", () => {
    assert.equal(maySeePack("admin", "admin", "testing120"), true);
    assert.equal(maySeePack("commissioning", "commission", "testing120"), true);
  });

  it("decides a request from its Authorization header", () => {
    assert.equal(packAccess(basic("acme"), "jalgav2"), "redact");
    assert.equal(packAccess(basic("acme"), "testing120"), "deny");
    assert.equal(packAccess(basic("admin"), "testing120"), "full");
  });
});

describe("what a customer is sent", () => {
  it("strips cell detail, spread and alarms from a reading", () => {
    const r = reading();
    // The fixture has to carry the things we claim to remove, or this
    // test passes for the wrong reason.
    assert.ok(r.cells.length > 0);
    assert.ok(r.spreadMv !== null);
    assert.ok(r.activeAlarms.length > 0);

    const c = customerReading(r);
    assert.deepEqual(c.cells, []);
    assert.deepEqual(c.silentCells, []);
    assert.equal(c.cellMin, null);
    assert.equal(c.cellMax, null);
    assert.equal(c.cellAvg, null);
    assert.equal(c.spreadMv, null);
    assert.equal(c.sumMismatchV, null);
    assert.deepEqual(c.activeAlarms, []);
    assert.equal(Object.values(c.alarms).some(Boolean), false);
  });

  it("strips the hardware and network identity", () => {
    const c = customerReading(reading());
    assert.equal(c.deviceUid, null);
    assert.equal(c.firmwareVersion, null);
    assert.equal(c.bmsSetpoints, null);
    assert.equal(c.topic, "");
  });

  it("keeps what a customer is there to see", () => {
    const c = customerReading(reading());
    assert.equal(c.voltage, 182.4);
    assert.equal(c.current, -12.5);
    assert.equal(c.soc, 64);
    assert.equal(c.moduleTemps.length, 2);
    assert.equal(c.packId, "jalgav2");
  });

  it("strips spread and alarm counts from a pack summary", () => {
    const s = customerSummary({
      packId: "jalgav2",
      label: "Jalgaon 2",
      site: "Jalgaon",
      online: true,
      lastSeen: NOW,
      messages: 10,
      seriesCount: 57,
      voltage: 182.4,
      current: -12.5,
      soc: 64,
      spreadMv: 71,
      activeAlarms: ["over_discharge"],
      telemetryIntervalMs: 20_000,
    });
    assert.equal(s.spreadMv, null);
    assert.deepEqual(s.activeAlarms, []);
    assert.equal(s.voltage, 182.4);
    assert.equal(s.online, true);
  });

  it("flattens the cell-derived chart series", () => {
    const [p] = customerPoints([
      {
        t: NOW,
        voltage: 182.4,
        current: -12.5,
        power: -2280,
        soc: 64,
        cellMin: 3.19,
        cellMax: 3.25,
        spreadMv: 60,
        spreadMax: 71,
        maxTemp: 30.1,
      },
    ]);
    assert.equal(p.cellMin, null);
    assert.equal(p.cellMax, null);
    assert.equal(p.spreadMv, null);
    assert.equal(p.spreadMax, null);
    assert.equal(p.voltage, 182.4);
    assert.equal(p.soc, 64);
  });
});

describe("what a customer may reach", () => {
  it("allows the dashboard and the pack reads", () => {
    assert.equal(allowedForCustomer("/"), true);
    assert.equal(allowedForCustomer("/api/packs"), true);
    assert.equal(allowedForCustomer("/api/packs/jalgav2"), true);
    assert.equal(allowedForCustomer("/api/packs/jalgav2/recent"), true);
    assert.equal(allowedForCustomer("/api/packs/jalgav2/history"), true);
  });

  it("refuses the operator pages and every write endpoint", () => {
    for (const p of [
      "/settings",
      "/firmware",
      "/alerts",
      "/commission",
      "/api/config",
      "/api/control",
      "/api/cancel",
      "/api/firmware",
      "/api/ota",
      "/api/alerts",
      "/api/commission/wifi",
    ]) {
      assert.equal(allowedForCustomer(p), false, `${p} should not be reachable`);
    }
  });

  it("refuses /api/status, which names the broker and every pack", () => {
    assert.equal(allowedForCustomer("/api/status"), false);
  });

  it("refuses a route nobody has thought about yet", () => {
    // The point of an allow-list: this passes today and keeps passing
    // when someone adds an endpoint next month without reading this file.
    assert.equal(allowedForCustomer("/api/export"), false);
    assert.equal(allowedForCustomer("/api/packs/jalgav2/cells"), false);
    assert.equal(allowedForCustomer("/debug"), false);
  });
});

describe("every route decides about customers", () => {
  // The allow-list in proxy.ts used to make this automatic: a new route
  // was refused until someone opened it. The guards are now per-handler,
  // which is sturdier but forgettable, so this test does the
  // remembering. A new route either calls a guard or is named here.
  const CUSTOMER_OPEN = new Set([
    "app/page.tsx", // the dashboard, drawn in its reduced form
    "app/api/packs/route.ts", // filtered to the caller's packs
    "app/api/packs/[id]/route.ts", // packAccess
    "app/api/packs/[id]/recent/route.ts", // packAccess
    "app/api/packs/[id]/history/route.ts", // packAccess
    // Firmware images: served to packs with no credentials at all, and
    // Caddy answers these without reaching the app. Nothing about a
    // customer's battery is in them.
    "app/firmware/[file]/route.ts",
  ]);
  const GUARDS = ["denyCustomer", "isCustomerRequest", "packAccess", "customerPacks"];

  it("guards or deliberately opens every route and page", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((e) => {
        const p = `${dir}/${e}`;
        return statSync(p).isDirectory() ? walk(p) : p;
      });

    const unguarded = walk("app")
      .filter((f) => f.endsWith("route.ts") || f.endsWith("page.tsx"))
      .filter((f) => !CUSTOMER_OPEN.has(f))
      .filter((f) => !GUARDS.some((g) => readFileSync(f, "utf8").includes(g)));

    assert.deepEqual(
      unguarded,
      [],
      `these decide nothing about customer logins — add a guard, or list them in CUSTOMER_OPEN:\n  ${unguarded.join("\n  ")}`,
    );
  });
});
