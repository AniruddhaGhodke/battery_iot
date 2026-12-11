import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { currentStage, IDLE_BAND_A } from "../lib/format.ts";

describe("what the pack is doing", () => {
  it("reads the sign of the current", () => {
    assert.equal(currentStage(12.5), "charging");
    assert.equal(currentStage(-40), "discharging");
    assert.equal(currentStage(0), "idle");
  });

  it("treats a trickle as idle", () => {
    // A hall sensor sits a little off zero. Without a dead band an idle
    // pack flips between charging and discharging every few seconds, and
    // the card becomes something you learn to ignore.
    assert.equal(currentStage(IDLE_BAND_A), "idle");
    assert.equal(currentStage(-IDLE_BAND_A), "idle");
    assert.equal(currentStage(0.19), "idle");
    assert.equal(currentStage(-0.19), "idle");
  });

  it("is just outside the band at the first real current", () => {
    assert.equal(currentStage(0.21), "charging");
    assert.equal(currentStage(-0.21), "discharging");
  });

  it("says nothing when it has no reading", () => {
    // Not "idle": a pack that has told us nothing is not a pack at rest,
    // and jalgav2 spent five hours proving the difference matters.
    assert.equal(currentStage(null), null);
    assert.equal(currentStage(undefined), null);
    assert.equal(currentStage(Number.NaN), null);
  });
});
