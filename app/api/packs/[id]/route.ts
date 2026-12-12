import { NextResponse } from "next/server";
import { getPack } from "@/lib/data";
import { customerDetail, packAccess } from "@/lib/customer-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const access = packAccess(req, id);
  // Same answer as a pack that does not exist, deliberately.
  if (access === "deny") {
    return NextResponse.json({ error: `no data for ${id}` }, { status: 404 });
  }
  const pack = await getPack(id);
  if (!pack) {
    return NextResponse.json({ error: `no data for ${id}` }, { status: 404 });
  }
  return NextResponse.json(access === "redact" ? customerDetail(pack) : pack);
}
