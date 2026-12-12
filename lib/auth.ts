/**
 * Who is making a request, and what they are allowed to do.
 *
 * Caddy does the authentication and passes the Authorization header
 * through, so by the time a request reaches here the user name has already
 * been checked against a password. This file only decides what that name
 * is permitted to do — it is not an authentication boundary and must never
 * be the only thing standing between the internet and a command.
 */

/** What a logged-in person may do. */
export type Role = "admin" | "commissioning" | "customer";

/**
 * The names Caddy knows that are commissioning logins rather than full
 * ones, from COMMISSIONING_USERS: a comma-separated list. Adding a name
 * here does not create the login; that is a second `basic_auth` entry in
 * the Caddyfile. The two have to agree, which is why both are documented
 * together in the README.
 */
const COMMISSIONING = new Set(
  (process.env.COMMISSIONING_USERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

/**
 * Which packs each customer login may see, from CUSTOMER_PACKS.
 *
 * Format: `acme:jalgav2|jalgav3,mayekar:testing120`. Commas separate
 * customers, a colon separates the login name from its packs, and pipes
 * separate pack ids. A name that appears here is a customer login; one
 * that does not is not, so there is a single place to look to answer
 * "who can see this battery".
 *
 * A customer with no packs listed sees nothing rather than everything.
 * That is the direction this has to fail in: a typo in the deploy config
 * should lock someone out, never hand them another customer's fleet.
 */
function parseCustomerPacks(raw: string): Map<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    // No colon at all means somebody wrote a bare name. Register it with
    // an empty pack set: they are a customer, and they see nothing, which
    // is visible on the dashboard immediately and is safe meanwhile.
    const user = (colon === -1 ? trimmed : trimmed.slice(0, colon)).trim();
    if (!user) continue;
    const packs = (colon === -1 ? "" : trimmed.slice(colon + 1))
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean);
    const existing = out.get(user);
    out.set(user, new Set([...(existing ?? []), ...packs]));
  }
  return out;
}

const CUSTOMER_PACKS = parseCustomerPacks(process.env.CUSTOMER_PACKS ?? "");

/**
 * The customer logins Caddy knows, read from the same file Caddy does.
 *
 * Without this there is a failure mode that fails in the wrong
 * direction: a name with a password line but no CUSTOMER_PACKS entry is
 * not recognised as a customer, so it falls through to "admin" and a
 * customer is handed the whole fleet, the settings page and the
 * contactor. Forgetting half of a two-step setup should not do that.
 *
 * Reading Caddy's own file makes it the single answer to "who is a
 * customer", and CUSTOMER_PACKS only answers "which packs". Forget the
 * latter now and the customer sees an empty dashboard, which is wrong
 * in the direction that is safe and obvious.
 *
 * Parsed the way Caddy parses it: one entry per line, name first,
 * `#` comments and blank lines ignored.
 */
function readCustomerLogins(path: string): ReadonlySet<string> {
  // Not a static import of node:fs: Settings.tsx is a client component
  // and imports COMMISSIONING_KEYS from this file, so anything node-only
  // in here would be pulled into the browser bundle. getBuiltinModule
  // reaches fs without a module specifier a bundler can see, and is
  // simply undefined in a browser.
  const fs = process.getBuiltinModule?.("node:fs");
  if (!fs) return new Set<string>();
  let text: string;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (e) {
    // No file is the ordinary case in development and on a droplet with
    // no customer logins yet. Anything else — a permission problem, a
    // directory where the file should be — is worth saying out loud,
    // because silence here means customers quietly become admins.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[auth] could not read customer logins from ${path}:`, (e as Error).message);
    }
    return new Set<string>();
  }
  return new Set(
    text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.split(/\s+/)[0])
      .filter(Boolean),
  );
}

const CUSTOMER_LOGINS = readCustomerLogins(
  process.env.CUSTOMER_LOGINS_FILE ?? "/etc/caddy/customers.caddy",
);

/** Every name treated as a customer, from either source. */
function isCustomer(user: string): boolean {
  return CUSTOMER_LOGINS.has(user) || CUSTOMER_PACKS.has(user);
}

/** The packs a login may see, empty for anyone who is not a customer. */
export function customerPacks(user: string): ReadonlySet<string> {
  return CUSTOMER_PACKS.get(user) ?? new Set<string>();
}

/**
 * Whether this request may see this pack.
 *
 * Admin and commissioning logins see the whole fleet, as they always
 * have. A customer sees only what CUSTOMER_PACKS grants them.
 */
export function maySeePack(role: Role, user: string, packId: string): boolean {
  if (role !== "customer") return true;
  return customerPacks(user).has(packId);
}

/**
 * The only settings a commissioning login may change.
 *
 * The point of the role: an engineer standing next to a battery needs to
 * put that battery on the site's Wi-Fi, and nothing else. A single shared
 * password would also hand them setpoint writes, firmware rollouts and the
 * contactor on every other pack in the fleet.
 */
export const COMMISSIONING_KEYS: readonly string[] = ["wifi_ssid", "wifi_password"];

/** The user name from a Basic header, or "unknown" if there isn't one. */
export function requestUser(req: { headers: { get(name: string): string | null } }): string {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Basic ")) return "unknown";
  try {
    return atob(auth.slice(6)).split(":")[0] || "unknown";
  } catch {
    // Malformed header. Caddy would not have let it through, so this is
    // either a direct call inside the compose network or a broken client.
    return "unknown";
  }
}

/**
 * Customer is checked first on purpose. If a name is somehow in both
 * lists, that is a mistake in the deploy config, and the right way to
 * resolve it is toward the role that can do less.
 */
export function roleFor(user: string): Role {
  if (isCustomer(user)) return "customer";
  return COMMISSIONING.has(user) ? "commissioning" : "admin";
}

/**
 * Why this request is not allowed, or null if it is.
 *
 * Settings are checked by key rather than by a list of forbidden ones: a
 * field added later is refused until someone decides it belongs in a
 * commissioning login's hands, which is the safe direction for a list to
 * fail in.
 */
export function refuseCommissioning(role: Role, keys: string[]): string | null {
  // A customer login has no business setting anything. The middleware
  // already refuses the route, so reaching here means something changed;
  // say no twice rather than rely on one of them still being there.
  if (role === "customer") return "a customer login cannot change settings";
  if (role !== "commissioning") return null;
  const forbidden = keys.filter((k) => !COMMISSIONING_KEYS.includes(k));
  if (!forbidden.length) return null;
  return `a commissioning login may only set ${COMMISSIONING_KEYS.join(" and ")}, not ${forbidden.join(", ")}`;
}
