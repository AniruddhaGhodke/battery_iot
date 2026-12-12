import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { requestUser, roleFor } from "@/lib/auth";
import { allowedForCustomer } from "@/lib/customer-view";

/**
 * The path boundary for a customer login.
 *
 * Caddy authenticates; this decides which routes exist for the name it
 * let through. The allow-list itself is in lib/customer-view.ts, with
 * the field-level redaction, so the two halves of "what a customer sees"
 * sit together and can be tested without Next.
 *
 * This is one of two guards, not the only one. Route handlers still
 * check that a pack belongs to the caller and strip the fields a
 * customer may not have — a path being reachable says nothing about the
 * data behind it being theirs.
 */
export default function proxy(req: NextRequest) {
  const user = requestUser(req);
  if (roleFor(user) !== "customer") return NextResponse.next();

  const { pathname } = req.nextUrl;
  if (allowedForCustomer(pathname)) {
    // A customer may read and nothing else. Every write in this app is a
    // POST or DELETE, so refusing by method catches a command sent to a
    // path that happens to be readable.
    if (req.method === "GET" || req.method === "HEAD") return NextResponse.next();
    return deny(req, "a customer login is read-only");
  }

  return deny(req, "not available on this login");
}

function deny(req: NextRequest, reason: string) {
  if (req.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: reason }, { status: 403 });
  }
  // A page rather than an endpoint: send them to the one screen they do
  // have, instead of a bare 403 that looks like the system is broken.
  return NextResponse.redirect(new URL("/", req.url));
}

export const config = {
  /**
   * Everything except Next's own build output and the firmware images,
   * which packs fetch with no credentials at all and which Caddy serves
   * without ever reaching this app.
   */
  matcher: ["/((?!_next/static|_next/image|favicon.ico|firmware/).*)"],
};
