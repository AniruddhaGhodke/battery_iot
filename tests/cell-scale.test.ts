import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { cellHeightPct, cellScale } from "../lib/cell-scale.ts";

// jalgav2's real limits: over_discharge 200 raw, over_charge 345 raw, at a
// volt scale of 100 counts per volt. So the bar runs 2.00 V to 3.45 V.
const JALGAV2 = { over_discharge: 200, over_charge: 345 } as never;

describe("cellScale", () => {
  it("reads a pack's own cut-offs as the window", () => {
    const s = cellScale(JALGAV2);
    assert.deepEqual(s, { lowV: 2, highV: 3.45 });
  });

  it("scales each pack against its own limits, not a constant", () => {
    // testing120 ran a different pair: 240 and 355.
    const s = cellScale({ over_discharge: 240, over_charge: 355 } as never);
    assert.deepEqual(s, { lowV: 2.4, highV: 3.55 });
  });

  it("returns null when the pack has reported nothing", () => {
    assert.equal(cellScale(null), null);
    assert.equal(cellScale(undefined), null);
    assert.equal(cellScale({} as never), null);
  });

  it("returns null when only one of the two limits is known", () => {
    assert.equal(cellScale({ over_discharge: 200 } as never), null);
    assert.equal(cellScale({ over_charge: 345 } as never), null);
  });

  it("refuses limits the wrong way round rather than drawing upside down", () => {
    assert.equal(cellScale({ over_discharge: 345, over_charge: 200 } as never), null);
  });

  it("refuses equal limits rather than dividing by zero", () => {
    assert.equal(cellScale({ over_discharge: 300, over_charge: 300 } as never), null);
  });
});

describe("cellHeightPct", () => {
  const s = { lowV: 2, highV: 3.45 };

  it("puts a cell at the over-charge cut-off at the top", () => {
    assert.equal(cellHeightPct(3.45, s), 100);
  });

  it("puts a cell at the over-discharge cut-off at the bottom", () => {
    assert.equal(cellHeightPct(2, s), 0);
  });

  it("places a working cell where it really sits", () => {
    // jalgav2 at 3.256 V: most of the way up, as it should read at 57 % SOC.
    assert.equal(Math.round(cellHeightPct(3.256, s)), 87);
  });

  it("separates a healthy cell from one near the floor", () => {
    // The old spread scaling drew these identically when they were the only
    // two cells in the pack. That was the bug.
    const healthy = cellHeightPct(3.3, s);
    const nearlyFlat = cellHeightPct(2.4, s);
    assert.ok(healthy - nearlyFlat > 50, `expected a wide gap, got ${healthy - nearlyFlat}`);
  });

  it("clamps past either cut-off instead of overflowing the bar", () => {
    assert.equal(cellHeightPct(3.9, s), 100);
    assert.equal(cellHeightPct(1.2, s), 0);
  });

  it("is monotonic, so a higher cell never draws shorter", () => {
    const vs = [2.0, 2.4, 2.9, 3.1, 3.25, 3.3, 3.45];
    const hs = vs.map((v) => cellHeightPct(v, s));
    for (let i = 1; i < hs.length; i++) {
      assert.ok(hs[i] >= hs[i - 1], `${vs[i]}V drew shorter than ${vs[i - 1]}V`);
    }
  });
});
