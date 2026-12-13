"use client";

/**
 * Signing out of HTTP basic auth.
 *
 * There is no such thing, and this button does not pretend otherwise.
 * It takes the person off the dashboard and tells them the one thing
 * that actually ends the session: close the browser.
 *
 * An earlier version tried the usual trick — send a credential the
 * server rejects, so the browser remembers that one instead. It worked,
 * in the sense that it ended the session. It also left the browser
 * resending the bad credential and refusing to prompt for a good one,
 * so the person could not sign back in without quitting the browser
 * anyway. A sign-out that locks you out is worse than no sign-out, and
 * on a dashboard customers use it is not an acceptable failure.
 *
 * The dependable version is cookie sessions instead of basic auth,
 * where signing out is deleting a cookie. That moves password checking
 * out of Caddy and into this app, which is a decision to take on its
 * own merits.
 */
export function SignOut() {
  function signOut() {
    // replace, not assign: Back should not return to a dashboard the
    // person has just left.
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
