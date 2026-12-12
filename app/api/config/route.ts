import { NextResponse } from "next/server";

import { refuseCommissioning, requestUser, roleFor } from "@/lib/auth";
import { config } from "@/lib/config";
import { listConfigRequests, listConfigurablePacks } from "@/lib/config-data";
import { denyCustomer } from "@/lib/guard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Packs that can be configured, and the recent request history. */
export async function GET(req: Request) {
  const refused = denyCustomer(req);
  if (refused) return refused;
  const device = new URL(req.url).searchParams.get("device") ?? undefined;
  try {
    const [packs, requests] = await Promise.all([
      listConfigurablePacks(),
      listConfigRequests(20, device),
    ]);
    return NextResponse.json({ packs, requests });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 503 });
  }
}

/**
 * Hands a configuration request to ingest, which owns the broker connection.
 * The browser never holds MQTT credentials, so this proxy is the only route
 * from the dashboard to a device.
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
  // Identity comes from the proxy's basic auth, not from the browser: a
  // client-supplied name would be worthless in an audit trail.
  const requestedBy = requestUser(req);
  const role = roleFor(requestedBy);

  const refusal = refuseCommissioning(
    role,
    Object.keys((b.settings ?? {}) as Record<string, unknown>),
  );
  if (refusal) return NextResponse.json({ error: refusal }, { status: 403 });

  try {
    const res = await fetch(`${config.ingestUrl}/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        device_id: b.device_id,
        settings: b.settings,
        requested_by: requestedBy,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    return NextResponse.json(await res.json(), { status: res.status });
  } catch (e) {
    return NextResponse.json(
      { error: `cannot reach ingest: ${(e as Error).message}` },
      { status: 503 },
    );
  }
}
