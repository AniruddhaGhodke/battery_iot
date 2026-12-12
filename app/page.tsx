import { headers } from "next/headers";
import Dashboard from "@/components/Dashboard";
import { requestUser, roleFor } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function Page() {
  // Caddy has already checked the password; this only reads the name off
  // the header it passed through, to decide how much of the screen to
  // draw. The data itself is filtered server-side either way.
  const h = await headers();
  const role = roleFor(requestUser({ headers: { get: (n: string) => h.get(n) } }));
  return <Dashboard role={role} />;
}
