import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const caddyfile = readFileSync("deploy/Caddyfile", "utf8");

/** The `handle /logged-out { … }` block, braces balanced. */
function loggedOutBlock(): string {
  const start = caddyfile.indexOf("handle /logged-out {");
  assert.notEqual(start, -1, "the signed-out page's handle block is gone");
  let depth = 0;
  for (let i = start; i < caddyfile.length; i++) {
    if (caddyfile[i] === "{") depth++;
    if (caddyfile[i] === "}") {
      depth--;
      if (depth === 0) return caddyfile.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced braces in the signed-out handle block");
}

describe("basic auth realms", () => {
  // A browser caches one credential per origin and realm. Two logins
  // that need different users must therefore sit in different realms,
  // or each one overwrites the other and the site asks for a password
  // on every page in turn. That is what a shared "restricted" realm
  // did here: signing in to commissioning logged you out of the
  // dashboard, and signing back in logged you out of commissioning.
  const realms = [...caddyfile.matchAll(/basic_auth\s+bcrypt\s+"([^"]+)"/g)].map((m) => m[1]);

  it("gives every basic_auth an explicit realm", () => {
    const blocks = [...caddyfile.matchAll(/^\s*basic_auth\b.*$/gm)].map((m) => m[0]);
    const withoutRealm = blocks.filter((b) => !/bcrypt\s+"[^"]+"/.test(b));
    assert.deepEqual(withoutRealm, [], "a basic_auth without a realm falls back to the shared default");
  });

  it("keeps the dashboard and commissioning in separate realms", () => {
    const dashboard = realms.filter((r) => /dashboard/i.test(r));
    const commissioning = realms.filter((r) => /commission/i.test(r));
    assert.ok(dashboard.length > 0, "no dashboard realm found");
    assert.ok(commissioning.length > 0, "no commissioning realm found");
    for (const d of dashboard) {
      assert.equal(commissioning.includes(d), false, `${d} is used for both logins`);
    }
  });

  it("uses one realm for both commissioning paths", () => {
    // The page and the endpoint it posts to are one protection space;
    // separate realms there would prompt twice for the same login.
    const commissioning = new Set(realms.filter((r) => /commission/i.test(r)));
    assert.equal(commissioning.size, 1);
  });
});

describe("the signed-out page", () => {
  it("is served without any basic_auth", () => {
    // The whole point of the page: somewhere to land that does not
    // challenge for a password. Put a basic_auth in here and signing
    // out shows a login prompt, which looks like it failed.
    assert.equal(loggedOutBlock().includes("basic_auth"), false);
  });

  it("is answered by Caddy and not proxied to the app", () => {
    // Proxied, the page would pull Next's scripts and stylesheets from
    // behind the auth wall. Those would 401 and it would render bare.
    const block = loggedOutBlock();
    assert.equal(block.includes("reverse_proxy"), false);
    assert.ok(block.includes("respond"));
  });

  it("has no braces in its inline HTML", () => {
    // Caddy substitutes {…} as a placeholder even inside a quoted
    // string, so a CSS rule written with braces would be silently
    // replaced with nothing and the page would arrive unstyled.
    // `caddy validate` does not catch this: the config stays valid.
    const body = loggedOutBlock().match(/respond `([\s\S]*?)` \d+/);
    assert.ok(body, "could not find the respond body");
    const html = body[1];
    assert.equal(html.includes("{"), false, "a { in the HTML will be eaten as a Caddy placeholder");
    assert.equal(html.includes("}"), false, "a } in the HTML will be eaten as a Caddy placeholder");
  });

  it("offers a way back in", () => {
    assert.ok(loggedOutBlock().includes('href="/"'));
  });

  it("tells the person what actually ends the session", () => {
    // Basic auth keeps the password until the browser closes. The page
    // has to say so: without it, someone on a shared machine walks away
    // believing they have signed out when they have not.
    assert.ok(/close the browser/i.test(loggedOutBlock()));
  });
});
