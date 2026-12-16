/**
 * The login surface (audit 2026-12, S-7).
 *
 * Three weaknesses, each pinned here against the route's real action:
 *   1. /login is exempt from the layout's gate, which also exempted it from
 *      the gate's cross-origin check — login CSRF.
 *   2. Without a declared proxy every client shares one rate-limit bucket,
 *      and any successful sign-in reset it.
 *   3. The master token signs in under ANY username, so a guess at it never
 *      accumulated in a per-username bucket: a fresh name per attempt kept
 *      every bucket under its limit and nothing ever slowed down.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MASTER = "login-hardening-master-token-0123456789";
process.env.SHIP_WEB_TOKEN = MASTER;
process.env.TEPLOY_SHIP_STATE = mkdtempSync(join(tmpdir(), "ship-login-hardening-"));
process.env.SHIP_STORE = "file";
delete process.env.SHIP_TRUST_PROXY;

const login = await import("../routes/login.js");
const { shipRuntime } = await import("./store.server.js");
const { LOGIN_FAILURES_KEY, loginFailureLimits, loginLimits, pendingDelay, resetRateLimits, storedHits, userKey } = await import("./ratelimit.server.js");

const PASSWORD = "correct horse battery staple";
await (await shipRuntime()).users.create("ada", PASSWORD, "editor");

const URL_ = "http://ship.test/login";
/** What a browser sends when the sign-in form on this origin is submitted. */
const SAME_ORIGIN = { origin: "http://ship.test", "sec-fetch-site": "same-origin" };

function post(username: string, password: string, headers: Record<string, string> = {}): Request {
  return new Request(URL_, { method: "POST", body: new URLSearchParams({ username, password }), headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });
}

function signIn(username: string, password: string, headers: Record<string, string> = {}): Promise<Response | { error: string }> {
  return login.action({ request: post(username, password, { ...SAME_ORIGIN, ...headers }) });
}

async function fails(promise: Promise<Response | { error: string }>): Promise<void> {
  const result = await promise;
  assert.ok(!(result instanceof Response), "a refused sign-in is a re-rendered form, not a redirect");
  assert.equal(result.error, "Wrong username or password.");
}

test("S-7: a cross-origin POST /login is refused before any credential is read; same-origin and non-browser callers still sign in", async () => {
  for (const [label, headers] of [
    ["Fetch Metadata says cross-site", { "sec-fetch-site": "cross-site" }],
    ["Fetch Metadata says same-site (a sibling subdomain)", { "sec-fetch-site": "same-site" }],
    ["Origin is another site, no Fetch Metadata", { origin: "https://evil.test", "sec-fetch-site": "" }],
    ["Origin is null (a sandboxed frame)", { origin: "null", "sec-fetch-site": "" }],
  ] as const) {
    // The attacker's own account: the victim would land signed in as the attacker, and whatever they then type into Ship is the attacker's to read.
    const result = await signIn("ada", PASSWORD, headers as Record<string, string>);
    assert.ok(result instanceof Response, `${label}: refused with a status`);
    assert.equal(result.status, 403, label);
    assert.equal(result.headers.get("set-cookie"), null, `${label}: no session was minted`);
  }

  // The form on this origin, and a program that sends no Origin at all.
  const form = await signIn("ada", PASSWORD);
  assert.ok(form instanceof Response);
  assert.equal(form.status, 302);
  assert.match(form.headers.get("set-cookie") ?? "", /^ship_session=/);
  const curl = await signIn("ada", PASSWORD, { origin: "", "sec-fetch-site": "" });
  assert.ok(curl instanceof Response && curl.status === 302, "a caller sending neither header is not a browser");
});

test("S-7: guesses at the master token under a fresh username each time are slowed by the process's failure bucket, and nobody is locked out", async (t) => {
  t.after(() => delete process.env.SHIP_TRUST_PROXY);
  // A declared proxy gives every attempt its own trustworthy client address,
  // so nothing but the bucket under test can slow them.
  process.env.SHIP_TRUST_PROXY = "1";
  resetRateLimits();
  const guess = (n: number) => signIn(`nobody-${n}`, `guess-${n}`, { "x-forwarded-for": `198.51.100.${n}` });

  for (let n = 1; n <= loginFailureLimits.limit; n += 1) await fails(guess(n));
  assert.equal(pendingDelay(LOGIN_FAILURES_KEY, Date.now(), loginFailureLimits), 0, "at the limit, nothing is slowed");

  await fails(guess(loginFailureLimits.limit + 1));
  const delay = pendingDelay(LOGIN_FAILURES_KEY, Date.now(), loginFailureLimits);
  assert.ok(delay > 0, "past the limit, every further attempt waits");
  assert.ok(delay <= 5000, "and the wait is capped: no outage button");
  // The gap this closes: not one per-username or per-client bucket is over
  // its limit, so before the failure bucket existed nothing slowed this.
  for (let n = 1; n <= loginFailureLimits.limit + 1; n += 1) {
    assert.equal(pendingDelay(userKey(`nobody-${n}`), Date.now(), loginLimits), 0);
    assert.equal(pendingDelay(`ip:198.51.100.${n}`, Date.now(), loginLimits), 0);
  }

  // Delay, never lockout: the real user still gets in, from anywhere.
  const ok = await signIn("ada", PASSWORD, { "x-forwarded-for": "203.0.113.9" });
  assert.ok(ok instanceof Response && ok.status === 302, "a legitimate sign-in during a flood succeeds");
  assert.equal(pendingDelay(LOGIN_FAILURES_KEY, Date.now(), loginFailureLimits), delay, "a success is not a failure: the bucket did not grow");
});

test("S-7: a successful sign-in clears only the caller's own buckets — never the shared one every unidentified client shares", async (t) => {
  t.after(() => delete process.env.SHIP_TRUST_PROXY);

  // With a trustworthy address the bucket is the caller's: cleared on success.
  process.env.SHIP_TRUST_PROXY = "1";
  resetRateLimits();
  const ip = { "x-forwarded-for": "203.0.113.9" };
  for (let n = 0; n < 3; n += 1) await fails(signIn("ada", "typo", ip));
  assert.ok(pendingDelay(userKey("ada"), Date.now(), loginLimits) === 0 && pendingDelay("ip:203.0.113.9", Date.now(), loginLimits) === 0, "control: three attempts are under the limit");
  const ok = await signIn("ada", PASSWORD, ip);
  assert.ok(ok instanceof Response && ok.status === 302);

  // Without one, every client is "unidentified": an attacker's count must
  // survive somebody else signing in — anyone holding any valid account
  // could otherwise reset it for them.
  delete process.env.SHIP_TRUST_PROXY;
  resetRateLimits();
  for (let n = 0; n <= loginLimits.limit; n += 1) await fails(signIn(`nobody-${n}`, "wrong"));
  assert.ok(pendingDelay("ip:unidentified", Date.now(), loginLimits) > 0, "control: the shared bucket is over its limit");
  await fails(signIn("ada", "typo"));
  assert.equal(storedHits(userKey("ada")), 1, "control: the typo landed in ada's (hashed) bucket");
  const theirs = await signIn("ada", PASSWORD);
  assert.ok(theirs instanceof Response && theirs.status === 302, "not locked out");
  assert.equal(storedHits(userKey("ada")), 0, "the username just proven is cleared");
  assert.ok(pendingDelay("ip:unidentified", Date.now(), loginLimits) > 0, "the shared bucket is nobody's to reset");
});
