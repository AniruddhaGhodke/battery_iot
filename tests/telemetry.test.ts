import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { correctedSoc, orderingTime, parseReading, PayloadError, signedCurrent } from "../lib/telemetry.ts";
import { currentStage } from "../lib/format.ts";
import { toRow, Writer } from "../ingest/writer.ts";

const NOW = Date.UTC(2026, 9, 3, 12, 0, 0);

function payload(extra: Record<string, unknown> = {}, telemetry: Record<string, unknown> = {}) {
  return {
    device_id: "EM_PACK_16S_03",
    schema: 2,
    unix_timestamp: NOW / 1000 - 13_320, // 3.7 h behind, like the real device
    system_status: "ONLINE",
    telemetry: {
      total_voltage_v: 13.2,
      total_current_a: -2.5,
      soc_percent: 80,
      remaining_capacity_ah: 8,
      host_temp_c: 0,
      cell_voltages_v: [3.3, 3.301, 3.299, 3.3, 0, 0],
      module_temps_c: [29.2, 0, 30.1, 0],
      ...telemetry,
    },
    alarms: { over_current: false, over_discharge: true, over_charge: false, over_temperature: true, cell_string_error: false },
    ...extra,
  };
}

describe("device identity", () => {
  it("reads the hardware UID, firmware version and clock state", () => {
    const r = parseReading(
      payload({ device_uid: "aabbccddeeff", firmware_version: "1.1.0", time_synced: true }),
      "P",
      "t",
      NOW,
    );
    // Normalised: the firmware sends it uppercase, but target_uid is compared
    // byte for byte, so one case has to win here.
    assert.equal(r.deviceUid, "AABBCCDDEEFF");
    assert.equal(r.firmwareVersion, "1.1.0");
    assert.equal(r.timeSynced, true);
  });

  it("ignores a UID that is not twelve hex digits", () => {
    for (const bad of ["", "ZZZZZZZZZZZZ", "AABBCCDDEE", "AABBCCDDEEFF00", 42, null]) {
      assert.equal(parseReading(payload({ device_uid: bad }), "P", "t", NOW).deviceUid, null);
    }
  });

  it("leaves the old firmware's payloads addressable only by name", () => {
    // The build running today sends none of these three fields.
    const r = parseReading(payload(), "P", "t", NOW);
    assert.equal(r.deviceUid, null);
    assert.equal(r.firmwareVersion, null);
    assert.equal(r.timeSynced, false);
  });
});

describe("parseReading", () => {
  it("cuts trailing padding and derives cell figures", () => {
    const r = parseReading(payload(), "P", "t", NOW);
    assert.deepEqual(r.cells, [3.3, 3.301, 3.299, 3.3]);
    assert.equal(r.seriesCount, 4);
    assert.equal(r.spreadMv, 2);
    assert.equal(r.sumMismatchV, 0);
    assert.deepEqual(r.silentCells, []);
  });

  it("flags a zero inside the string as a silent cell", () => {
    const r = parseReading(payload({}, { cell_voltages_v: [3.3, 0, 3.3, 0] }), "P", "t", NOW);
    assert.deepEqual(r.silentCells, [2]);
    assert.equal(r.sumMismatchV, null);
  });

  it("drops temperature channels reading 0", () => {
    const r = parseReading(payload(), "P", "t", NOW);
    assert.deepEqual(r.moduleTemps, [
      { index: 1, value: 29.2 },
      { index: 3, value: 30.1 },
    ]);
    assert.equal(r.hostTemp, null);
  });

  it("rejects cell voltages that would not fit the database", () => {
    assert.throws(() => parseReading(payload({}, { cell_voltages_v: [3.3, 99] }), "P", "t", NOW), PayloadError);
    assert.throws(
      () => parseReading(payload({}, { cell_voltages_v: Array(300).fill(3.3) }), "P", "t", NOW),
      PayloadError,
    );
  });

  it("drops pack figures too large for the database instead of failing the batch", () => {
    const r = parseReading(
      payload({}, { total_voltage_v: 1e300, total_current_a: -1e7, soc_percent: 1e39, remaining_capacity_ah: 1e300, host_temp_c: 1e300 }),
      "P", "t", NOW,
    );
    assert.equal(r.voltage, null);
    assert.equal(r.current, null);
    assert.equal(r.power, null);
    assert.equal(r.soc, null);
    assert.equal(r.remainingAh, null);
    assert.equal(r.hostTemp, null);
    assert.equal(r.sumMismatchV, null);
  });

  it("cleans status text Postgres would refuse (NUL, lone surrogate)", () => {
    assert.equal(parseReading(payload({ system_status: "ON\u0000LINE" }), "P", "t", NOW).status, "ONLINE");
    assert.equal(parseReading(payload({ system_status: "A\ud800B" }), "P", "t", NOW).status, "A\ufffdB");
  });

  it("files a reading from an unsynced clock under arrival time", () => {
    const r = parseReading(payload(), "P", "t", NOW);
    assert.equal(r.ts, NOW);
    assert.equal(r.clockSkewS, -13_320);
  });

  it("uses device time once the firmware says it is synced", () => {
    const r = parseReading(payload({ unix_timestamp: NOW / 1000 - 2, time_ok: true, seq: 7 }), "P", "t", NOW);
    assert.equal(r.ts, NOW - 2000);
    assert.equal(r.seq, 7);
  });
});

describe("orderingTime", () => {
  const tol = 300;
  it("ignores device time unless time_ok", () => {
    assert.equal(orderingTime(NOW, NOW - 1000, false, false, tol), NOW);
  });
  it("ignores a synced clock that is too far off for a live message", () => {
    assert.equal(orderingTime(NOW, NOW - 3_600_000, true, false, tol), NOW);
  });
  it("accepts an old device time for a replay", () => {
    assert.equal(orderingTime(NOW, NOW - 3_600_000, true, true, tol), NOW - 3_600_000);
  });
  it("never accepts a device time in the future", () => {
    assert.equal(orderingTime(NOW, NOW + 3_600_000, true, true, tol), NOW);
  });
  it("rejects a replay older than 30 days", () => {
    assert.equal(orderingTime(NOW, NOW - 40 * 86_400_000, true, true, tol), NOW);
  });
});

describe("toRow", () => {
  it("stores cells as millivolts and temperatures in 0.1 degC by channel", () => {
    const row = toRow(1, parseReading(payload(), "P", "t", NOW));
    assert.deepEqual(row.cells_mv, [3300, 3301, 3299, 3300]);
    assert.equal(row.cell_min_mv, 3299);
    assert.equal(row.cell_max_mv, 3301);
    assert.deepEqual(row.temps_dc, [292, null, 301]);
    assert.equal(row.temp_max_dc, 301);
  });

  it("packs alarms into a bitmask in ALARM_KEYS order", () => {
    const row = toRow(1, parseReading(payload(), "P", "t", NOW));
    // over_current=0, over_discharge=1, over_charge=2, over_temperature=3
    assert.equal(row.alarms, (1 << 1) | (1 << 3));
  });

  it("drops a device time that was never set", () => {
    const row = toRow(1, parseReading(payload({ unix_timestamp: 5 }), "P", "t", NOW));
    assert.equal(row.device_at, null);
  });
});

describe("Writer", () => {
  // Minimal stand-in for postgres.js: tx(rows, ...cols) builds a helper,
  // tx`...` runs a statement. Readings with voltage -1 are refused like a
  // value out of range (SQLSTATE 22003), failing the whole statement.
  function fakeSql() {
    const stored: { pack_id: number; voltage: number | null }[] = [];
    const tx = (first: unknown, ...rest: unknown[]) => {
      if (!(Array.isArray(first) && "raw" in first)) return { rows: first };
      if (!first[0].includes("insert into readings")) return { count: 0 };
      const rows = (rest[0] as { rows: { pack_id: number; voltage: number | null }[] }).rows;
      if (rows.some((r) => r.voltage === -1)) {
        throw Object.assign(new Error("value out of range"), { code: "22003" });
      }
      stored.push(...rows);
      return { count: rows.length };
    };
    const sql = { begin: async (fn: (t: typeof tx) => unknown) => fn(tx) };
    return { sql: sql as never, stored };
  }

  const reading = (voltage: number) => ({ ...parseReading(payload(), "P", "t", NOW), voltage });

  it("loses only the row the database refuses, not the rest of its batch", async () => {
    const { sql, stored } = fakeSql();
    const w = new Writer(sql, { intervalMs: 1000, maxRows: 100, bufferMax: 1000 });
    w.push(1, reading(13.2));
    w.push(2, reading(-1));
    w.push(3, reading(13.3));
    await w.flush();
    assert.deepEqual(stored.map((r) => r.pack_id), [1, 3]);
    assert.equal(w.stats.written, 2);
    assert.equal(w.stats.dropped, 1);
    assert.equal(w.stats.buffered, 0);
  });

  it("writes the whole batch in one statement when nothing is refused", async () => {
    const { sql, stored } = fakeSql();
    const w = new Writer(sql, { intervalMs: 1000, maxRows: 100, bufferMax: 1000 });
    w.push(1, reading(13.2));
    w.push(2, reading(13.3));
    await w.flush();
    assert.equal(stored.length, 2);
    assert.equal(w.stats.dropped, 0);
    assert.equal(w.stats.lastError, null);
  });
});

describe("BMS setpoints the pack reports", () => {
  it("passes the raw counts through without scaling them", () => {
    const r = parseReading(
      payload({
        bms_setpoints_raw: {
          groups_seen: 15,
          over_discharge: 2500,
          over_current: 1000,
          pack_capacity: 2610,
          series_count: 40,
          over_charge: 3650,
          over_temperature: 55,
          charge_recovery: 3400,
          discharge_recovery: 2800,
          balance_start: 3400,
        },
      }),
      "P",
      "t",
      NOW,
    );
    // Deliberately unconverted: nothing we have says whether over_current is
    // 1000 A or 100.0 A, and guessing wrong disables the trip.
    assert.equal(r.bmsSetpoints?.over_current, 1000);
    assert.equal(r.bmsSetpoints?.over_discharge, 2500);
    assert.equal(r.bmsSetpoints?.series_count, 40);
    // groups_seen is the firmware's own bookkeeping, not a setpoint.
    assert.equal("groups_seen" in (r.bmsSetpoints ?? {}), false);
  });

  it("is null when the pack sends none, so a gap never reads as a limit of zero", () => {
    assert.equal(parseReading(payload(), "P", "t", NOW).bmsSetpoints, null);
    assert.equal(parseReading(payload({ bms_setpoints_raw: {} }), "P", "t", NOW).bmsSetpoints, null);
    assert.equal(
      parseReading(payload({ bms_setpoints_raw: "nonsense" }), "P", "t", NOW).bmsSetpoints,
      null,
    );
  });

  it("drops values that cannot have come off a 16-bit wire", () => {
    const r = parseReading(
      payload({
        bms_setpoints_raw: { over_discharge: 2500, over_current: -1, pack_capacity: 70000, series_count: 1.5 },
      }),
      "P",
      "t",
      NOW,
    );
    assert.deepEqual(r.bmsSetpoints, { over_discharge: 2500 });
  });
});

describe("the floor below which a cell is not a reading", () => {
  it("treats a collapsed cell as silent, not as a very low reading", () => {
    // 1.8 V is far below the LFP knee: disconnected or finished, either way
    // not a measurement to average in.
    const r = parseReading(payload({}, { cell_voltages_v: [3.3, 1.8, 3.3, 3.31] }), "P", "t", NOW);
    assert.deepEqual(r.silentCells, [2]);
    assert.equal(r.cellMin, 3.3);
    assert.equal(r.cellMax, 3.31);
    // Without the floor this would read as a 1,510 mV spread and drown out
    // any real imbalance between the cells that are still reporting.
    assert.equal(r.spreadMv, 10);
  });

  it("still counts a cell just above the floor", () => {
    const r = parseReading(payload({}, { cell_voltages_v: [3.3, 2.01, 3.3, 3.3] }), "P", "t", NOW);
    assert.deepEqual(r.silentCells, []);
    assert.equal(r.cellMin, 2.01);
    assert.equal(r.spreadMv, 1290);
  });

  it("takes the floor from the caller", () => {
    const cells = { cell_voltages_v: [3.3, 2.5, 3.3, 3.3] };
    assert.deepEqual(parseReading(payload({}, cells), "P", "t", NOW).silentCells, []);
    assert.deepEqual(parseReading(payload({}, cells), "P", "t", NOW, 300, 2.8).silentCells, [2]);
  });

  it("falls back rather than going blank when every cell is under the floor", () => {
    const r = parseReading(payload({}, { cell_voltages_v: [1.2, 1.4, 1.3, 1.1] }), "P", "t", NOW);
    assert.deepEqual(r.silentCells, [1, 2, 3, 4]);
    assert.equal(r.cellMin, 1.1);
    assert.equal(r.cellMax, 1.4);
    assert.equal(r.spreadMv, 300);
  });

  it("still trims trailing zeros as unused slots, not as cells", () => {
    const r = parseReading(payload({}, { cell_voltages_v: [3.3, 3.3, 0, 0] }), "P", "t", NOW);
    assert.equal(r.seriesCount, 2);
    assert.deepEqual(r.silentCells, []);
  });
});

describe("the ceiling above which a cell is not a reading", () => {
  it("excludes an impossible reading at both ends of a broken tap", () => {
    // Exactly what pack BMS_CC67AAD5D8C4 showed: the tap between 30 and 31
    // open, so the pair's voltage splits arbitrarily across the two
    // channels. Neither number is a cell voltage.
    const cells = [3.201, 3.203, 5.496, 0.123, 3.201, 3.207];
    const r = parseReading(payload({}, { cell_voltages_v: cells }), "P", "t", NOW);
    assert.deepEqual(r.silentCells, [3, 4]);
    assert.equal(r.cellMin, 3.201);
    assert.equal(r.cellMax, 3.207);
    // 6 mV between the cells that are reporting, not the 5,373 mV that the
    // two faulty channels produce between them.
    assert.equal(r.spreadMv, 6);
  });

  it("still counts a cell just below the ceiling", () => {
    // 3.9 V is over-charged and wants an alarm, not to be filtered away.
    const r = parseReading(payload({}, { cell_voltages_v: [3.3, 3.9, 3.3, 3.3] }), "P", "t", NOW);
    assert.deepEqual(r.silentCells, []);
    assert.equal(r.cellMax, 3.9);
    assert.equal(r.spreadMv, 600);
  });

  it("takes the ceiling from the caller", () => {
    const cells = { cell_voltages_v: [3.3, 4.2, 3.3, 3.3] };
    assert.deepEqual(parseReading(payload({}, cells), "P", "t", NOW).silentCells, [2]);
    assert.deepEqual(parseReading(payload({}, cells), "P", "t", NOW, 300, 2, 4.5).silentCells, []);
  });
});

describe("current polarity", () => {
  // Firmware up to 1.3.3 read BMS status bit 7 ("Current polarity") as
  // "discharging" and had it backwards: it published charge as negative.
  // 1.3.4 fixes the reading and publishes schema 3. Both kinds of board can
  // be on the broker at once, so the sign is normalised by schema.
  const amps = (a: number, schema: number) =>
    parseReading(payload({ schema }, { total_current_a: a }), "P", "t", NOW).current;

  it("flips the sign on schema 2 and earlier", () => {
    // The old firmware sent -2.5 while the pack was charging.
    assert.equal(amps(-2.5, 2), 2.5);
    assert.equal(amps(2.5, 2), -2.5);
    assert.equal(amps(-2.5, 1), 2.5);
  });

  it("trusts schema 3 and later", () => {
    assert.equal(amps(-2.5, 3), -2.5);
    assert.equal(amps(2.5, 3), 2.5);
    assert.equal(amps(-2.5, 4), -2.5);
  });

  it("never produces negative zero, which would read as a discharge", () => {
    assert.equal(Object.is(amps(0, 2), -0), false);
    assert.equal(amps(0, 2), 0);
    assert.equal(currentStage(amps(0, 2)), "idle");
  });

  it("leaves a missing current missing rather than flipping null to zero", () => {
    assert.equal(amps(null as unknown as number, 2), null);
    assert.equal(signedCurrent(null, 2), null);
  });

  it("labels a charging pack as charging on both schemas", () => {
    // Same physical pack, same direction, two firmware generations.
    assert.equal(currentStage(amps(-9, 2)), "charging");
    assert.equal(currentStage(amps(9, 3)), "charging");
    assert.equal(currentStage(amps(9, 2)), "discharging");
    assert.equal(currentStage(amps(-9, 3)), "discharging");
  });

  it("carries the corrected sign into power", () => {
    // power = voltage x current, so it inherits the fix. A charging pack
    // must not be shown drawing power.
    const r = parseReading(
      payload({ schema: 2 }, { total_voltage_v: 200, total_current_a: -10 }),
      "P",
      "t",
      NOW,
    );
    assert.equal(r.current, 10);
    assert.equal(r.power, 2000);
  });
});

describe("state of charge scale", () => {
  // The BMS sends whole percent. The gateway multiplied by 0.1 anyway, so
  // every pack reported a tenth of its real charge. 1.3.5 drops the 0.1 and
  // publishes schema 4; older payloads are scaled on the way in.
  const soc = (v: number | null, schema: number) =>
    parseReading(payload({ schema }, { soc_percent: v }), "P", "t", NOW).soc;

  it("scales schema 3 and earlier by ten", () => {
    assert.equal(soc(8.7, 3), 87);
    assert.equal(soc(10, 2), 100);
    assert.equal(soc(4.6, 1), 46);
  });

  it("trusts schema 4 and later", () => {
    assert.equal(soc(87, 4), 87);
    assert.equal(soc(100, 4), 100);
    assert.equal(soc(87, 5), 87);
  });

  it("reproduces the two packs that exposed it", () => {
    // jalgav2: 52.6 Ah of a 60.0 Ah pack, reported as 8.7 %.
    assert.equal(soc(8.7, 2), 87);
    // testing120: full at 3.34-3.35 V per cell, reported as 10 %.
    assert.equal(soc(10, 2), 100);
  });

  it("does not clamp above 100, so a miscalibrated pack stays visible", () => {
    assert.equal(soc(10.3, 2), 103);
  });

  it("keeps zero and null as they are", () => {
    assert.equal(soc(0, 2), 0);
    assert.equal(soc(null, 2), null);
    assert.equal(correctedSoc(null, 2), null);
  });

  it("does not disturb the other capacity figures, which were always right", () => {
    // remaining_capacity_ah and pack_capacity use the same 0.1 in firmware
    // and are correct; only state of charge was wrong.
    const r = parseReading(
      payload({ schema: 2 }, { soc_percent: 8.7, remaining_capacity_ah: 52.6 }),
      "P",
      "t",
      NOW,
    );
    assert.equal(r.soc, 87);
    assert.equal(r.remainingAh, 52.6);
  });
});
