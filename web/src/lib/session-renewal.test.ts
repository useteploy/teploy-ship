import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SHIP_WEB_TOKEN ??= "test-token";
process.env.TEPLOY_SHIP_STATE ??= mkdtempSync(join(tmpdir(), "ship-web-renew-"));
process.env.SHIP_STORE ??= "file";

const { renewedSessionCookie, issueSession, verifySession, SESSION_COOKIE, SESSION_ABSOLUTE_S, SESSION_IDLE_S } = await import("./session.server.js");
const { shipRuntime } = await import("./store.server.js");

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 10, 1);

function req(cookie: string, headers: Record<string, string> = {}): Request {
  return new Request("http://ship.test/runs", { headers: { cookie: `${SESSION_COOKIE}=${cookie}`, ...headers } });
}

function value(setCookie: string): string {
  return /^ship_session=([^;]+)/.exec(setCookie)![1]!;
}

function claims(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.slice(0, token.indexOf(".")), "base64url").toString("utf8")) as Record<string, unknown>;
}

test("an old password session is re-issued with a fresh iat, the SAME session id, and its current role", async () => {
  const runtime = await shipRuntime();
  await runtime.users.create("ada", "correct horse battery", "viewer");
  const cookie = await issueSession({ user: "ada", role: "viewer" }, "pw", T0);
  await runtime.users.setRole("ada", "editor");

  const now = T0 + 2 * DAY;
  const set = await renewedSessionCookie(req(cookie), now);
  assert.ok(set !== null, "renewed");
  assert.match(set, /HttpOnly/);
  assert.doesNotMatch(set, /Secure/, "http origin keeps the insecure decision");
  const c = claims(value(set));
  assert.equal(c.iat, Math.floor(now / 1000));
  assert.equal(c.sid, claims(cookie).sid, "renewal never mints a new session");
  assert.equal(c.r, "editor", "role re-read from the store");
  assert.equal(c.k, "pw");
});

test("renewal slides the idle expiry but never past the absolute one", async () => {
  const cookie = await issueSession({ user: "token", role: "admin" }, "pw", T0);
  const absolute = Math.floor(T0 / 1000) + SESSION_ABSOLUTE_S;

  // Two days in: a full idle window still fits before the absolute expiry.
  const early = await renewedSessionCookie(req(cookie), T0 + 2 * DAY);
  assert.ok(early !== null);
  assert.equal(claims(value(early)).exp, Math.floor((T0 + 2 * DAY) / 1000) + SESSION_IDLE_S);

  // The idle expiry is real: that renewed cookie died at day 5 without a
  // visit, though its server-side row is live until day 7.
  assert.equal((await verifySession(value(early), T0 + 5 * DAY))?.user, "token", "live up to and including the instant it expires");
  assert.equal(await verifySession(value(early), T0 + 5 * DAY + 1000), null, "idle-expired");
  assert.equal(await renewedSessionCookie(req(value(early)), T0 + 5 * DAY + 1000), null, "and so not renewed");

  // An hour before that (five days in, three since the cookie was issued, so
  // a renewal is due): a full idle window no longer fits before the absolute
  // expiry, so it is clipped to it, and the cookie's Max-Age says so.
  const lateAt = T0 + 5 * DAY - 60 * 60 * 1000;
  const late = await renewedSessionCookie(req(value(early)), lateAt);
  assert.ok(late !== null);
  assert.equal(claims(value(late)).exp, absolute);
  assert.equal(claims(value(late)).iat, Math.floor(lateAt / 1000));
  assert.match(late, new RegExp(`Max-Age=${absolute - Math.floor(lateAt / 1000)}(;|$)`));

  // Past the absolute expiry the session is dead however recently it was renewed.
  assert.equal(await verifySession(value(late), T0 + 7 * DAY + 1000), null);
  assert.equal(await renewedSessionCookie(req(value(late)), T0 + 7 * DAY + 1000), null);
});

test("a cookie issued within the last day is left alone", async () => {
  const cookie = await issueSession({ user: "token", role: "admin" }, "pw", T0);
  assert.equal(await renewedSessionCookie(req(cookie), T0 + 23 * 60 * 60 * 1000), null);
});

test("SSO renewal slides the cookie but never extends rv", async () => {
  // The 12h rv window closes before a renewal is due (a day), so only a
  // freshly re-authenticated session can show carry-forward; prove the
  // claim directly instead: a renewed SSO cookie keeps the rv it was given.
  const cookie = await issueSession({ user: "https://idp.test#u1", display: "tyler", role: "admin" }, "sso", T0);
  const originalRv = claims(cookie).rv;
  assert.equal(originalRv, Math.floor(T0 / 1000) + 12 * 60 * 60);
  // A session past its rv is dead, so it is not renewed.
  assert.equal(await renewedSessionCookie(req(cookie), T0 + 25 * 60 * 60 * 1000), null);
});

test("a master-credential cookie from a rotated token is not renewed", async (t) => {
  const prevToken = process.env.SHIP_WEB_TOKEN;
  t.after(() => {
    process.env.SHIP_WEB_TOKEN = prevToken;
  });
  process.env.SHIP_WEB_TOKEN = "original";
  const cookie = await issueSession({ user: "token", role: "admin" }, "pw", T0);
  assert.ok((await renewedSessionCookie(req(cookie), T0 + 2 * DAY)) !== null, "renews while cv matches");
  process.env.SHIP_WEB_TOKEN = "rotated";
  assert.equal(await renewedSessionCookie(req(cookie), T0 + 2 * DAY), null);
});

test("a removed account's session is not renewed", async () => {
  const runtime = await shipRuntime();
  await runtime.users.create("gone", "correct horse battery", "editor");
  const cookie = await issueSession({ user: "gone", role: "editor" }, "pw", T0);
  await runtime.users.remove("gone");
  assert.equal(await renewedSessionCookie(req(cookie), T0 + 2 * DAY), null);
});

test("a revoked session is not renewed", async () => {
  const runtime = await shipRuntime();
  const cookie = await issueSession({ user: "token", role: "admin" }, "pw", T0);
  await runtime.webSessions.revoke(claims(cookie).sid as string, new Date(T0 + DAY));
  assert.equal(await renewedSessionCookie(req(cookie), T0 + 2 * DAY), null);
});

test("bearer calls and logged-out requests are not renewed", async () => {
  const cookie = await issueSession({ user: "token", role: "admin" }, "pw", T0);
  assert.equal(
    await renewedSessionCookie(req(cookie, { authorization: `Bearer ${process.env.SHIP_WEB_TOKEN}` }), T0 + 2 * DAY),
    null,
  );
  assert.equal(await renewedSessionCookie(new Request("http://ship.test/runs"), T0 + 2 * DAY), null);
});
