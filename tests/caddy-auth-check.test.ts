import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// deploy/check-caddy-auth.py reads Caddy's live config and reports whether
// its basic_auth can admit anybody. deploy/check-caddy-auth.sh waits for the
// admin API and runs it.
//
// The distinction these tests exist for: "auth is broken" and "I could not
// check" must never share an exit code. They did, and on 17 December a
// deploy that merely asked Caddy too early -- the container had just been
// force-recreated and its admin API was not listening -- told the operator
// that the dashboard would refuse every login. It was serving normally.
// A check that cannot tell has to say so.

const DEPLOY = new URL("../deploy/", import.meta.url).pathname;

const BROKEN = 1;
const CANNOT_CHECK = 2;

function check(stdin: string) {
  return spawnSync("python3", ["check-caddy-auth.py"], {
    cwd: DEPLOY,
    input: stdin,
    encoding: "utf8",
  });
}

function config(httpBasic: unknown) {
  return JSON.stringify({
    apps: {
      http: {
        servers: {
          s: {
            routes: [
              { handle: [{ handler: "authentication", providers: { http_basic: httpBasic } }] },
            ],
          },
        },
      },
    },
  });
}

describe("check-caddy-auth.py", () => {
  it("passes a config whose accounts have real hashes", () => {
    const r = check(config({ accounts: [{ username: "admin", password: "$2a$14$abc" }] }));
    assert.equal(r.status, 0);
  });

  it("fails when the accounts key was dropped (the 13 December lockout)", () => {
    // Caddy does not write an empty account when the hash variable is
    // empty; it omits accounts entirely. The config then parses, validates,
    // starts, serves, and refuses every password.
    const r = check(config({}));
    assert.equal(r.status, BROKEN);
    assert.match(r.stderr, /no accounts at all/);
  });

  it("fails on an empty password hash", () => {
    const r = check(config({ accounts: [{ username: "admin", password: "" }] }));
    assert.equal(r.status, BROKEN);
  });

  it("fails when any one of several providers is unusable", () => {
    // The dashboard and commissioning have separate basic_auth blocks.
    // One good provider must not mask a broken one.
    const both = JSON.stringify({
      apps: {
        http: {
          servers: {
            s: {
              routes: [
                {
                  handle: [
                    {
                      handler: "authentication",
                      providers: { http_basic: { accounts: [{ username: "a", password: "$2a$x" }] } },
                    },
                  ],
                },
                { handle: [{ handler: "authentication", providers: { http_basic: {} } }] },
              ],
            },
          },
        },
      },
    });
    assert.equal(check(both).status, BROKEN);
  });

  it("fails when there is no basic_auth at all", () => {
    const open = JSON.stringify({ apps: { http: { servers: { s: { routes: [] } } } } });
    const r = check(open);
    assert.equal(r.status, BROKEN);
    assert.match(r.stderr, /open to anyone/);
  });

  it("reports 'could not check', not 'broken', on an empty read", () => {
    // This is the exact 17 December input.
    const r = check("");
    assert.equal(r.status, CANNOT_CHECK);
    assert.match(r.stderr, /Could not read/);
  });

  it("reports 'could not check' on unparseable output", () => {
    assert.equal(check("not json").status, CANNOT_CHECK);
  });
});

describe("check-caddy-auth.sh", () => {
  // Runs the wrapper with a stub `docker` on PATH, so the retry behaviour
  // can be exercised without a droplet.
  function runWrapper(makeDockerScript: (dir: string) => string, env: Record<string, string> = {}) {
    // Everything the stub needs lives in a fresh temp dir, so a counter
    // file cannot leak between runs and quietly stop testing the retry.
    const dir = mkdtempSync(join(tmpdir(), "caddychk-"));
    const docker = join(dir, "docker");
    writeFileSync(docker, makeDockerScript(dir));
    chmodSync(docker, 0o755);
    return spawnSync("sh", [join(DEPLOY, "check-caddy-auth.sh")], {
      cwd: DEPLOY,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CADDY_CHECK_DELAY: "0", ...env },
    });
  }

  it("passes once the admin API answers with a healthy config", () => {
    const cfg = config({ accounts: [{ username: "admin", password: "$2a$14$abc" }] });
    const r = runWrapper(() => `#!/bin/sh\ncat <<'EOF'\n${cfg}\nEOF\n`);
    assert.equal(r.status, 0);
  });

  it("keeps waiting while the admin API is not up yet, then succeeds", () => {
    // The real case: Caddy was force-recreated a moment ago. Empty for the
    // first two attempts, then answers.
    const cfg = config({ accounts: [{ username: "admin", password: "$2a$14$abc" }] });
    const r = runWrapper(
      (dir) => `#!/bin/sh
count="${dir}/attempts"
n=0
[ -f "$count" ] && n=$(cat "$count")
n=$((n+1)); echo $n > "$count"
[ "$n" -lt 3 ] && exit 1
cat <<'EOF'
${cfg}
EOF
`,
    );
    assert.equal(r.status, 0);
  });

  it("gives up with 'could not check', never with 'broken'", () => {
    const r = runWrapper(() => "#!/bin/sh\nexit 1\n", { CADDY_CHECK_TRIES: "2" });
    assert.equal(r.status, CANNOT_CHECK);
    assert.match(r.stderr, /did not answer/);
  });

  it("asks for the admin API by IPv4 address, not by hostname", () => {
    // Caddy's admin API binds 127.0.0.1 only. Busybox wget resolves
    // localhost to ::1 first and gets "Connection refused", so with the
    // hostname this check silently never read a config at all -- through
    // two incidents. The literal address is the fix; keep it.
    const src = readFileSync(join(DEPLOY, "check-caddy-auth.sh"), "utf8");
    assert.match(src, /http:\/\/127\.0\.0\.1:2019\/config\//);
    assert.doesNotMatch(src, /wget[^\n]*localhost:2019/);
  });

  it("still reports a genuinely broken config as broken", () => {
    const r = runWrapper(() => `#!/bin/sh\ncat <<'EOF'\n${config({})}\nEOF\n`);
    assert.equal(r.status, BROKEN);
  });
});
