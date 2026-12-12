import Image from "next/image";
import Link from "next/link";

import { Commission } from "@/components/Commission";
import { type ConfigurablePack, listConfigurablePacks } from "@/lib/config-data";
import { headers } from "next/headers";
import { isCustomerRequest } from "@/lib/guard";
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function CommissionPage() {
  // Not available on a customer login. The routes behind this page
  // refuse them too; this only avoids rendering a screen they cannot
  // use.
  if (isCustomerRequest({ headers: await headers() })) redirect("/");
  let packs: ConfigurablePack[] = [];
  let error: string | null = null;
  try {
    packs = await listConfigurablePacks();
  } catch (e) {
    error = (e as Error).message;
  }

  return (
    <div className="mx-auto max-w-xl px-4 py-5 sm:px-6">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-line pb-4">
        <div className="flex items-center gap-3">
          <Image src="/em-logo.png" alt="Exergi Murphy" width={64} height={45} priority />
          <div>
            <h1 className="text-lg font-semibold text-brand-dark">Commission Wi-Fi</h1>
            <p className="text-xs text-ink-3">Put a pack on the network it will live on</p>
          </div>
        </div>
        <nav className="flex items-center gap-2">
          <Link
            href="/"
            className="rounded-lg border border-line bg-white px-3 py-2 text-sm text-ink-2 hover:border-brand-light"
          >
            ← Dashboard
          </Link>
        </nav>
      </header>

      {error ? (
        <p className="mt-4 rounded-xl border border-crit/40 bg-crit-bg p-4 text-sm text-crit">
          Cannot reach the database: {error}
        </p>
      ) : (
        <div className="mt-4">
          <Commission packs={packs} />
        </div>
      )}
    </div>
  );
}
