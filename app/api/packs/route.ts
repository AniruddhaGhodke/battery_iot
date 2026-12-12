import { NextResponse } from "next/server";
import { listPacks } from "@/lib/data";
import { requestUser, roleFor, customerPacks } from "@/lib/auth";
import { customerSummary } from "@/lib/customer-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  const packs = await listPacks();
  const user = requestUser(req);
  if (roleFor(user) !== "customer") return NextResponse.json(packs);

  // A customer sees their own packs and is not told the others exist.
  const mine = customerPacks(user);
  return NextResponse.json(packs.filter((p) => mine.has(p.packId)).map(customerSummary));
}
