"use client";

/**
 * Signing out of HTTP basic auth.
 *
 * There is no such thing, strictly. The browser holds the credential for
 * this origin and keeps sending it; no header or status code asks it to
 * forget. What does work is replacing that credential with one the
 * server rejects, which is what the fetch below is for — it is meant to
 * fail, and the 401 is the mechanism rather than an error.
 *
 * This is browser behaviour, not a standard, so it is best-effort:
 * reliable in Chrome, Edge and Firefox, unreliable in Safari. The page
 * it lands on says so, and tells the person to close the window, which
 * always works.
 *
 * The real fix is cookie sessions instead of basic auth. That is a
 * bigger change and it would move password checking out of Caddy and
 * into our own code, which is a trade worth making deliberately rather
 * than as a side effect of wanting a button.
 */
export function SignOut() {
  async function signOut() {
    try {
      await fetch("/", {
        headers: { Authorization: `Basic ${btoa(`signed-out:${Date.now()}`)}` },
        cache: "no-store",
      });
    } catch {
      // Being refused is the point. A network failure here changes
      // nothing, and the person should still land on the signed-out
      // page rather than be left looking at a dashboard.
    }
    // replace, not assign: Back should not return to a dashboard the
    // person has just signed out of.
    window.location.replace("/logged-out");
  }

  return (
    <button
      type="button"
      onClick={signOut}
      className="rounded-lg border border-line bg-white px-3 py-2 text-sm text-ink-2 transition hover:border-brand-light"
    >
      Sign out
    </button>
  );
}
