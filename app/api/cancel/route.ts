import { NextResponse } from "next/server";

import { requestUser } from "@/lib/auth";
import { config } from "@/lib/config";
import { denyCustomer } from "@/lib/guard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Giving up on an open request. Separate from /api/config so the audit
 * trail shows who stopped waiting, and so it can be restricted later
 * without touching the route that sends commands.
 */
export async function POST(req: Request) {
  const refused = denyCustomer(req);
  if (refused) return refused;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "body is not JSON" }, { status: 400 });
  }
  const b = (body ?? {}) as Record<string, unknown>;

  // Cancelling is left open to a commissioning login on purpose: a Wi-Fi
  // change that hangs would otherwise block them with no way out, and the
  // worst they can do with it is stop a rollout someone can start again.
  const requestedBy = requestUser(req);

  try {
    const res = await fetch(`${config.ingestUrl}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: b.id, requested_by: requestedBy }),
      signal: AbortSignal.timeout(15_000),
    });
    return NextResponse.json(await res.json(), { status: res.status });
  } catch (e) {
    return NextResponse.json({ error: `cannot reach ingest: ${(e as Error).message}` }, { status: 503 });
  }
}
