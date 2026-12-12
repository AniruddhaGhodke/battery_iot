/**
 * What a customer login is shown of a pack.
 *
 * Hiding a panel in the dashboard is a layout choice, not a boundary: the
 * numbers would still be in the JSON the browser fetched, one devtools
 * tab away. So the fields come off here, on the server, and the component
 * that no longer renders them is the cosmetic half of the same decision.
 *
 * What stays: voltage, current, power, state of charge, temperature,
 * whether the pack is online and when it was last heard from. That is
 * what a customer needs to see their battery working. What goes: the
 * per-cell detail and spread, the BMS alarm words, and the identity of
 * the hardware and its network.
 */
import type { PackDetail, PackSummary, Point } from "./data.ts";
import type { Alarms, Reading } from "./telemetry.ts";
import { customerPacks, requestUser, roleFor } from "./auth.ts";

/**
 * What a customer login is allowed to reach.
 *
 * This is an allow-list, and that is the whole point. A route added next
 * month — a new export, a new command endpoint, a debug page somebody
 * leaves in — is refused for customers until a person adds it here
 * deliberately. The alternative, a list of forbidden paths, is wrong by
 * default every time the app grows.
 *
 * Scoping to a customer's own packs is not done here: this decides which
 * paths exist for them, and the route handlers decide which rows and
 * which fields. Both are needed. A path being reachable says nothing
 * about the data behind it being theirs.
 *
 * It lives in lib/ rather than next to the proxy so the boundary can be
 * tested by plain node, without Next's path aliases.
 */
const CUSTOMER_PATHS: readonly (string | RegExp)[] = [
  "/",
  // Deliberately not /api/status: it carries the broker hostname, the
  // ingest error strings, every pack id in the fleet and the SSID each
  // gateway joined. The customer view gets its liveness from the pack's
  // own `online` and `lastSeen` instead, so there is nothing to redact.
  "/api/packs",
  /^\/api\/packs\/[^/]+$/,
  /^\/api\/packs\/[^/]+\/recent$/,
  /^\/api\/packs\/[^/]+\/history$/,
];

export function allowedForCustomer(pathname: string): boolean {
  return CUSTOMER_PATHS.some((p) => (typeof p === "string" ? p === pathname : p.test(pathname)));
}

/**
 * How a single-pack request should be answered.
 *
 * "deny" for a customer asking about a pack that is not theirs. The
 * caller answers that with the same 404 an unknown pack gets, not a 403:
 * a customer has no business learning that another customer's battery
 * exists, and a different status code for "exists but not yours" tells
 * them exactly that.
 */
export type PackAccess = "full" | "redact" | "deny";

export function packAccess(req: { headers: { get(n: string): string | null } }, packId: string): PackAccess {
  const user = requestUser(req);
  if (roleFor(user) !== "customer") return "full";
  return customerPacks(user).has(packId) ? "redact" : "deny";
}

const NO_ALARMS: Alarms = {
  over_current: false,
  over_discharge: false,
  over_charge: false,
  over_temperature: false,
  cell_string_error: false,
};

/** A pack in the list, with cell spread and alarm counts removed. */
export function customerSummary(p: PackSummary): PackSummary {
  return { ...p, spreadMv: null, activeAlarms: [] };
}

/**
 * One reading, stripped.
 *
 * Written as an explicit construction rather than `delete`ing keys from a
 * copy: the type then tells us at compile time if a field is added to
 * Reading later, instead of the new field quietly reaching customers.
 */
export function customerReading(r: Reading): Reading {
  return {
    ...r,
    // Per-cell detail and everything derived from it.
    cells: [],
    silentCells: [],
    cellMin: null,
    cellMax: null,
    cellAvg: null,
    spreadMv: null,
    sumMismatchV: null,
    // The BMS alarm words.
    alarms: NO_ALARMS,
    activeAlarms: [],
    // Hardware and network identity, which is the Device panel.
    deviceUid: null,
    firmwareVersion: null,
    bmsSetpoints: null,
    topic: "",
    seq: null,
    clockSkewS: null,
  };
}

export function customerDetail(d: PackDetail): PackDetail {
  return { ...d, latest: customerReading(d.latest) };
}

/** Chart points, with the cell-derived series flattened to null. */
export function customerPoints(points: Point[]): Point[] {
  return points.map((p) => ({
    ...p,
    cellMin: null,
    cellMax: null,
    spreadMv: null,
    spreadMax: null,
  }));
}
