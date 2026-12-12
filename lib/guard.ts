/**
 * The customer boundary, enforced in the handlers themselves.
 *
 * This used to live only in proxy.ts, as one allow-list in front of
 * everything. That was the nicer design and it worked in development,
 * but the proxy did not survive the CI build: the deployed image had no
 * `/_middleware` entry and no proxy code in its chunks, so every check
 * silently did nothing and a customer login saw the operator dashboard.
 *
 * A boundary that disappears when a build tool changes its mind is not a
 * boundary. These are ordinary function calls inside ordinary route
 * handlers — they are either in the bundle with the handler or the
 * handler is not there either. proxy.ts is kept as a second line, but
 * nothing depends on it any more.
 *
 * The cost is that every new route has to remember to call this, which
 * an allow-list did for free. tests/customer.test.ts closes that gap: it
 * reads the route files and fails when one neither guards nor is listed
 * as deliberately open to customers.
 */
import { NextResponse } from "next/server";
import { requestUser, roleFor } from "./auth.ts";

type HeaderBearing = { headers: { get(name: string): string | null } };

/**
 * Returns a 403 to send back when this is a customer login, or null to
 * carry on. Call it first in any handler a customer must not reach:
 *
 *   const no = denyCustomer(req);
 *   if (no) return no;
 */
export function denyCustomer(req: HeaderBearing): NextResponse | null {
  if (roleFor(requestUser(req)) !== "customer") return null;
  return NextResponse.json({ error: "not available on this login" }, { status: 403 });
}

/** True when the caller is a customer, for pages that redirect instead. */
export function isCustomerRequest(req: HeaderBearing): boolean {
  return roleFor(requestUser(req)) === "customer";
}
