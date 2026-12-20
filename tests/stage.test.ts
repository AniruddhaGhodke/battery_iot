import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { channelView, currentStage, IDLE_BAND_A } from "../lib/format.ts";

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

describe("the charge/discharge channel", () => {
  // The relays. Closed means current can flow; open means the battery is
  // isolated. Until this tile existed a pack at 0.0 A looked identical
  // whether it was idle or isolated, which is why it sits next to Current.

  it("reads a closed channel as current being able to flow", () => {
    const v = channelView(true);
    assert.equal(v.value, "Closed");
    assert.equal(v.tone, "normal");
    assert.match(v.sub, /current can flow/);
  });

  it("reads an open channel as a warning, not a fault", () => {
    // A bench pack is legitimately open, and a BMS opens the channel on
    // purpose when protecting itself. Worth noticing, not worth alarming.
    const v = channelView(false);
    assert.equal(v.value, "Open");
    assert.equal(v.tone, "warn");
    assert.match(v.sub, /no current can flow/);
  });

  it("does not claim 'open' when the pack has reported nothing", () => {
    // The dangerous failure here is asserting a scary state we were never
    // told. Unknown has to read as unknown.
    for (const unknown of [null, undefined]) {
      const v = channelView(unknown);
      assert.equal(v.value, "—");
      assert.equal(v.tone, "normal");
      assert.doesNotMatch(v.value, /open/i);
    }
  });

  it("distinguishes an isolated pack from an idle one at the same current", () => {
    // Both read 0.0 A; only the channel tells them apart.
    assert.equal(currentStage(0), "idle");
    assert.notEqual(channelView(false).value, channelView(true).value);
  });
});
