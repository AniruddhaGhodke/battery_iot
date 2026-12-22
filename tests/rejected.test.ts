import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { rejectedFix, rejectedLine } from "../lib/format.ts";
import { PackRegistry } from "../ingest/packs.ts";

/** Enough of a postgres client for the registry's constructor. */
const sqlStub = (() => {
  throw new Error("the registry must not touch the database in these tests");
}) as never;

describe("why a device is refused", () => {
  it("names the fix for each reason, not just the state", () => {
    assert.match(rejectedFix("disabled"), /enable/i);
    assert.match(rejectedFix("unregistered"), /no pack record/i);
    assert.match(rejectedFix("registerFailed"), /ingest log/i);
  });

  it("keeps the three reasons distinct", () => {
    const all = [rejectedFix("disabled"), rejectedFix("unregistered"), rejectedFix("registerFailed")];
    assert.equal(new Set(all).size, 3, "two reasons read the same, so the banner cannot tell them apart");
  });
});

describe("the banner line", () => {
  const now = Date.UTC(2026, 11, 22, 11, 0, 0);

  it("leads with how long it has been happening, not only the count", () => {
    // The real incident: 1189 readings discarded over about 100 minutes
    // while the pack row sat at enabled=false.
    const line = rejectedLine(
      { deviceId: "BMS_CC67AAD5D8C4", count: 1189, firstSeen: now - 100 * 60_000, reason: "disabled" },
      now,
    );
    assert.match(line, /BMS_CC67AAD5D8C4/);
    assert.match(line, /1189 readings/);
    assert.match(line, /1 h 40 min/);
    assert.match(line, /switched off in the database/);
  });

  it("says 'just now' for a board that has only this second been refused", () => {
    const line = rejectedLine({ deviceId: "X", count: 1, firstSeen: now - 2_000, reason: "unregistered" }, now);
    assert.match(line, /just now/);
    assert.match(line, /1 reading\b/, "singular for a single reading");
  });

  it("stays in minutes below the hour", () => {
    const line = rejectedLine({ deviceId: "X", count: 9, firstSeen: now - 7 * 60_000, reason: "disabled" }, now);
    assert.match(line, /7 min/);
    assert.doesNotMatch(line, / h /);
  });

  it("never shows a negative age if the clock steps backwards", () => {
    const line = rejectedLine({ deviceId: "X", count: 1, firstSeen: now + 60_000, reason: "disabled" }, now);
    assert.doesNotMatch(line, /-/, `negative duration in: ${line}`);
  });
});

describe("the registry's record of refusals", () => {
  it("counts repeats, keeps the first sighting, and moves lastSeen", () => {
    // The clock is driven by hand: three calls in the same millisecond
    // would make the firstSeen assertion pass even if it were being reset
    // on every refusal, which is the bug this test exists to catch.
    const realNow = Date.now;
    try {
      let t = 1_700_000_000_000;
      Date.now = () => t;
      const r = new PackRegistry(sqlStub, true);
      r.reject("BMS_X", "disabled");
      t += 60_000;
      r.reject("BMS_X", "disabled");
      t += 60_000;
      r.reject("BMS_X", "disabled");
      const u = r.unknown.get("BMS_X")!;
      assert.equal(u.count, 3);
      assert.equal(u.firstSeen, 1_700_000_000_000, "firstSeen must not move, it is how we show duration");
      assert.equal(u.lastSeen, 1_700_000_120_000, "lastSeen must follow the latest refusal");
    } finally {
      Date.now = realNow;
    }
  });

  it("reports the current reason, not the one it was first refused for", () => {
    const r = new PackRegistry(sqlStub, true);
    r.reject("BMS_X", "unregistered");
    r.reject("BMS_X", "disabled");
    assert.equal(r.unknown.get("BMS_X")!.reason, "disabled");
  });

  it("forgets a device once it is being accepted", () => {
    const r = new PackRegistry(sqlStub, true);
    r.reject("BMS_X", "disabled");
    assert.equal(r.unknown.size, 1);
    r.clearRejected("BMS_X");
    assert.equal(r.unknown.size, 0, "a fixed device must stop showing in the banner");
  });

  it("caps the map so a flood of junk ids cannot grow it without bound", () => {
    const r = new PackRegistry(sqlStub, true);
    for (let i = 0; i < 200; i++) r.reject(`junk_${i}`, "unregistered");
    assert.ok(r.unknown.size <= 50, `grew to ${r.unknown.size}`);
  });

  it("still counts repeats of a device already in the map once the cap is hit", () => {
    const r = new PackRegistry(sqlStub, true);
    r.reject("BMS_REAL", "disabled");
    for (let i = 0; i < 200; i++) r.reject(`junk_${i}`, "unregistered");
    r.reject("BMS_REAL", "disabled");
    assert.equal(r.unknown.get("BMS_REAL")!.count, 2, "the real device must not be starved by junk");
  });
});
