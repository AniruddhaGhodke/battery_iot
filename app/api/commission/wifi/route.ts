import { NextResponse } from "next/server";

import { requestUser } from "@/lib/auth";
import { wifiRequest } from "@/lib/commission";
import { config } from "@/lib/config";
import { denyCustomer } from "@/lib/guard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Put a pack on a site's Wi-Fi, and nothing else.
 *
 * A separate endpoint from /api/config on purpose. Caddy guards this path
 * with a basic_auth block that only the commissioning login satisfies, so
 * reaching it at all means a second password was typed — even for an
 * administrator whose browser is already signed in. /api/config cannot do
 * that, because it has to stay open to everything else an admin sends.
 *
 * The whitelist here is not a duplicate of the role check in lib/auth.ts.
 * That one limits what a commissioning login may do; this one limits what
 * this endpoint will do for anybody, which is why it does not consult the
 * caller's role at all.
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
  const parsed = wifiRequest(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  try {
    const res = await fetch(`${config.ingestUrl}/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        device_id: parsed.deviceId,
        // Only ever these two keys, whatever else was in the body.
        settings: parsed.settings,
        requested_by: requestUser(req),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    return NextResponse.json(await res.json(), { status: res.status });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 503 });
  }
}
