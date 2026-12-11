/**
 * What the commissioning endpoint will accept, kept away from the route so
 * it can be tested without Next's module resolution — and so the rule is
 * one short function rather than something spread through a handler.
 */

export type WifiRequest =
  | { ok: true; deviceId: string; settings: { wifi_ssid: string; wifi_password: string } }
  | { ok: false; error: string };

/**
 * Read a Wi-Fi commissioning request out of whatever was posted.
 *
 * The returned settings are built from scratch rather than filtered from
 * the body: anything else the caller sent cannot survive, because nothing
 * copies it. That is the difference between a whitelist and a filter you
 * have to remember to update.
 */
export function wifiRequest(body: unknown): WifiRequest {
  const b = (body ?? {}) as Record<string, unknown>;

  const deviceId = typeof b.device_id === "string" ? b.device_id.trim() : "";
  if (!deviceId) return { ok: false, error: "no pack was named" };

  const ssid = typeof b.wifi_ssid === "string" ? b.wifi_ssid : "";
  const password = typeof b.wifi_password === "string" ? b.wifi_password : "";
  if (!ssid || !password) {
    return { ok: false, error: "both a network name and a password are needed" };
  }

  // The same limits the firmware enforces. Catching them here means a typo
  // is a message on the page rather than a request that goes out to a pack
  // and comes back refused a minute later.
  if (ssid.length > 32) return { ok: false, error: "a network name is at most 32 characters" };
  if (password.length < 8 || password.length > 63) {
    return { ok: false, error: "a WPA password is between 8 and 63 characters" };
  }

  return { ok: true, deviceId, settings: { wifi_ssid: ssid, wifi_password: password } };
}
