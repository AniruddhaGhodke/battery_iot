import { NextResponse } from "next/server";

import { requestUser, roleFor } from "@/lib/auth";
import { config } from "@/lib/config";
import { denyCustomer } from "@/lib/guard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Switching a pack's channel. A separate route from /api/config so that the
 * two can be given different access later without untangling them, and so the
 * audit trail distinguishes a setpoint change from opening a contactor.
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

  const requestedBy = requestUser(req);
  if (roleFor(requestedBy) === "commissioning") {
    return NextResponse.json(
      { error: "a commissioning login may not switch a channel" },
      { status: 403 },
    );
  }

  try {
    const res = await fetch(`${config.ingestUrl}/control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        device_id: b.device_id,
        action: b.action,
        value: b.value,
        requested_by: requestedBy,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    return NextResponse.json(await res.json(), { status: res.status });
  } catch (e) {
    return NextResponse.json({ error: `cannot reach ingest: ${(e as Error).message}` }, { status: 503 });
  }
}
