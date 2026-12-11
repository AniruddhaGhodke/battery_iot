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
export type Role = "admin" | "commissioning";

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

export function roleFor(user: string): Role {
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
  if (role !== "commissioning") return null;
  const forbidden = keys.filter((k) => !COMMISSIONING_KEYS.includes(k));
  if (!forbidden.length) return null;
  return `a commissioning login may only set ${COMMISSIONING_KEYS.join(" and ")}, not ${forbidden.join(", ")}`;
}
