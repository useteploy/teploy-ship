/**
 * Server-side session revocation (audit 2026-12, S-2 and S-3).
 *
 * Every test here failed on the stateless-cookie code: logout cleared only the
 * browser's copy, a password change revoked nothing, and the signing key was
 * SHA-256 of SHIP_WEB_TOKEN when SHIP_SESSION_SECRET was unset.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE = mkdtempSync(join(tmpdir(), "ship-web-revoke-"));
process.env.TEPLOY_SHIP_STATE = STATE;
process.env.SHIP_STORE = "file";
process.env.SHIP_WEB_TOKEN = "revocation-tests-master-token";
delete process.env.SHIP_SESSION_SECRET;

const { currentUser, issueSession, verifySession, signSession, SESSION_COOKIE } = await import("./session.server.js");
const { shipRuntime } = await import("./store.server.js");
const logout = await import("../routes/logout.js");
const account = await import("../routes/account.js");
const settings = await import("../routes/settings.js");

const ADMIN_BEARER = { authorization: `Bearer ${process.env.SHIP_WEB_TOKEN}` };

function withCookie(cookie: string, init: RequestInit = {}, path = "/runs"): Request {
  return new Request(`http://ship.test${path}`, { ...init, headers: { cookie: `${SESSION_COOKIE}=${cookie}`, ...(init.headers as Record<string, string> | undefined) } });
}

function post(path: string, cookie: string, fields: Record<string, string>): Request {
  return withCookie(cookie, { method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded" } }, path);
}

function claims(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.slice(0, token.indexOf(".")), "base64url").toString("utf8")) as Record<string, unknown>;
}

test("logout ends the session server-side: a copy of the cookie stops working", async () => {
  const cookie = await issueSession({ user: "token", role: "admin" });
  assert.equal((await currentUser(withCookie(cookie)))?.user, "token", "signed in");

  const res = await logout.action({ request: post("/logout", cookie, {}) });
  assert.equal(res.status, 302);
  assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=0/);

  // The attacker kept a copy of the cookie (a HAR file, a shared machine).
  assert.equal(await currentUser(withCookie(cookie)), null, "the copied cookie is dead");
});

test("changing your password ends every OTHER session of that account, and keeps this one", async () => {
  const runtime = await shipRuntime();
  await runtime.users.create("ada", "first-password-1", "editor");
  const laptop = await issueSession({ user: "ada", role: "editor" });
  const stolen = await issueSession({ user: "ada", role: "editor" });
  const other = await issueSession({ user: "token", role: "admin" });

  const result = await account.action({ request: post("/account", laptop, { current: "first-password-1", next: "second-password-2" }) });
  assert.match(result.ok ?? "", /Password changed\. Signed out 1 other session/);

  assert.equal((await currentUser(withCookie(laptop)))?.user, "ada", "the browser that changed it stays signed in");
  assert.equal(await currentUser(withCookie(stolen)), null, "the other session of that account is dead");
  assert.equal((await currentUser(withCookie(other)))?.user, "token", "another identity's sessions are untouched");
});

test("an admin password reset ends every session the account holds", async () => {
  const runtime = await shipRuntime();
  await runtime.users.create("bob", "bob-password-1", "viewer");
  const bob = await issueSession({ user: "bob", role: "viewer" });
  const result = await settings.action({
    request: new Request("http://ship.test/settings", { method: "POST", headers: ADMIN_BEARER, body: new URLSearchParams({ intent: "password", username: "bob", password: "bob-password-2" }) }),
  });
  assert.match((result as { ok?: string }).ok ?? "", /Password reset for bob; signed out 1 session/);
  assert.equal(await currentUser(withCookie(bob)), null);
});

test("removing an account revokes its sessions, so a new account with the same name inherits none", async () => {
  const runtime = await shipRuntime();
  await runtime.users.create("carol", "carol-password-1", "editor");
  const old = await issueSession({ user: "carol", role: "editor" });
  await settings.action({
    request: new Request("http://ship.test/settings", { method: "POST", headers: ADMIN_BEARER, body: new URLSearchParams({ intent: "delete", username: "carol" }) }),
  });
  await runtime.users.create("carol", "someone-else-entirely", "editor");
  assert.equal(await currentUser(withCookie(old)), null);
});

test("sign out everywhere else ends the identity's other sessions", async () => {
  const mine = await issueSession({ user: "token", role: "admin" });
  const theirs = await issueSession({ user: "token", role: "admin" });
  const result = await account.action({ request: post("/account", mine, { intent: "signout-others" }) });
  assert.match(result.ok ?? "", /Signed out \d+ other session/);
  assert.equal((await currentUser(withCookie(mine)))?.user, "token");
  assert.equal(await currentUser(withCookie(theirs)), null);
});

test("a correctly signed cookie is refused when its session id was never issued", async () => {
  const forged = signSession({ user: "token", role: "admin" }, "pw", { sid: "AAAAAAAAAAAAAAAAAAAAAA" });
  assert.equal(await verifySession(forged), null);
  assert.equal(await currentUser(withCookie(forged)), null);
});

test("a signed cookie cannot be re-pointed at another user's live session id", async () => {
  const runtime = await shipRuntime();
  await runtime.users.create("dave", "dave-password-1", "admin");
  const viewerCookie = await issueSession({ user: "token", role: "admin" });
  // Same sid, different user claim: the row says whose session it is.
  const repointed = signSession({ user: "dave", role: "admin" }, "pw", { sid: claims(viewerCookie).sid as string });
  assert.equal(await verifySession(repointed), null);
});

test("a cookie from before server-side sessions (no sid) is refused", async () => {
  const forged = signSession({ user: "token", role: "admin" }, "pw", { sid: "" });
  assert.equal(await verifySession(forged), null);
});

test("an unavailable session store fails closed", async () => {
  const cookie = await issueSession({ user: "token", role: "admin" });
  const broken = { verify: async () => { throw new Error("store down"); } } as never;
  assert.equal(await verifySession(cookie, Date.now(), { sessions: broken }), null);
});

test("S-3: with SHIP_SESSION_SECRET unset, the signing key is a random file in the state dir, not the master token", async () => {
  const path = join(STATE, "session-secret");
  const stored = readFileSync(path, "utf8").trim();
  assert.equal(stored.length, 64, "32 random bytes, hex");
  assert.equal(statSync(path).mode & 0o777, 0o600);

  const cookie = await issueSession({ user: "token", role: "admin" });
  const payload = cookie.slice(0, cookie.indexOf("."));
  const sig = cookie.slice(cookie.indexOf(".") + 1);
  const fromToken = createHmac("sha256", createHash("sha256").update(`ship-session:${process.env.SHIP_WEB_TOKEN}`).digest()).update(payload).digest("base64url");
  const fromFile = createHmac("sha256", createHash("sha256").update(`ship-session:${stored}`).digest()).update(payload).digest("base64url");
  assert.notEqual(sig, fromToken, "the old derivation would have made a cookie an offline oracle for the token");
  assert.equal(sig, fromFile);
});

test("S-3: SHIP_SESSION_SECRET still overrides, and a short one is refused", async (t) => {
  t.after(() => delete process.env.SHIP_SESSION_SECRET);
  process.env.SHIP_SESSION_SECRET = "short";
  await assert.rejects(issueSession({ user: "token", role: "admin" }), /SHIP_SESSION_SECRET is 5 characters/);
  process.env.SHIP_SESSION_SECRET = "x".repeat(40);
  const cookie = await issueSession({ user: "token", role: "admin" });
  assert.equal((await verifySession(cookie))?.user, "token");
});

test("review: an open /events stream closes when its session is revoked", async () => {
  const events = await import("../routes/events.js");
  events.eventsStream.recheckMs = 20;
  const cookie = await issueSession({ user: "token", role: "admin" });
  const keep = await issueSession({ user: "token", role: "admin" });
  const open = async (value: string) => {
    const response = await events.loader({ request: withCookie(value, {}, "/events") });
    assert.equal(response.status, 200);
    return response.body!.getReader();
  };
  const revoked = await open(cookie);
  const live = await open(keep);
  assert.match(new TextDecoder().decode((await revoked.read()).value), /connected/);
  assert.match(new TextDecoder().decode((await live.read()).value), /connected/);

  await logout.action({ request: post("/logout", cookie, {}) });
  const ended = await Promise.race([
    revoked.read().then((r) => r.done),
    new Promise<string>((resolve) => setTimeout(() => resolve("still open"), 2000)),
  ]);
  assert.equal(ended, true, "the revoked session's stream ends");
  const other = await Promise.race([
    live.read().then((r) => (r.done ? "closed" : "data")),
    new Promise<string>((resolve) => setTimeout(() => resolve("open"), 200)),
  ]);
  assert.equal(other, "open", "another session's stream is untouched");
  await live.cancel();
});
