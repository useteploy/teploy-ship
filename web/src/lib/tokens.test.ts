import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryApiTokenStore, MemoryReadAuditStore } from "teploy-ship/runtime";
import type { ShipRuntime, TokenCapability } from "teploy-ship/runtime";

const MASTER = "token-admin-tests-master-token";
process.env.SHIP_WEB_TOKEN = MASTER;
process.env.TEPLOY_SHIP_STATE = mkdtempSync(join(tmpdir(), "ship-token-admin-"));
process.env.SHIP_STORE = "file";

registerHooks({
  load(url, context, next) {
    if (/\.svg(\?|$)/.test(url)) return { format: "module", source: 'export default "/favicon.svg";', shortCircuit: true };
    return next(url, context);
  },
});

const { shipRuntime } = await import("./store.server.js");
const { issueSession, SESSION_COOKIE, currentUser } = await import("./session.server.js");
/** One live session per principal shape, minted once: a session is a server-side record now, and its cookie names it. */
const VIEWER_COOKIE = `${SESSION_COOKIE}=${await issueSession({ user: "viewer", role: "viewer" }, "sso")}`;
const EDITOR_COOKIE = `${SESSION_COOKIE}=${await issueSession({ user: "editor", role: "editor" }, "sso")}`;
const ADMIN_ACCOUNT_COOKIE = `${SESSION_COOKIE}=${await issueSession({ user: "ada", role: "admin" }, "sso")}`;
const { createToken, listTokens, revokeToken, tokenInputOf } = await import("./tokens.server.js");
const { middleware } = await import("../routes/_layout.js");
const tokensRoute = await import("../routes/api/tokens/index.js");
const revokeRoute = await import("../routes/api/tokens/[id]/revoke.js");
/** The framework's handler arguments, built the way the framework builds them. */
const listArgs = (request: Request): Parameters<typeof tokensRoute.loader>[0] => ({ request, params: {}, context: undefined }) as unknown as Parameters<typeof tokensRoute.loader>[0];
const mintArgs = (request: Request): Parameters<typeof tokensRoute.action>[0] => ({ request, params: {}, context: undefined }) as unknown as Parameters<typeof tokensRoute.action>[0];
const revokeArgs = (request: Request, id: string): Parameters<typeof revokeRoute.action>[0] => ({ request, params: { id }, context: undefined }) as unknown as Parameters<typeof revokeRoute.action>[0];
const settings = (await import("../routes/settings.js")) as unknown as {
  loader: (args: { request: Request; params: Record<string, string> }) => Promise<unknown>;
  action: (args: { request: Request; params: Record<string, string> }) => Promise<unknown>;
};
const runtime = (await shipRuntime()) as ShipRuntime;

const NOW = new Date("2026-11-30T12:00:00.000Z");

type Who = "master" | "viewer" | "editor" | "scoped";
function as(who: Who, path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("sec-fetch-site", "same-origin");
  if (who === "master") headers.set("authorization", `Bearer ${MASTER}`);
  else if (who === "viewer") headers.set("cookie", VIEWER_COOKIE);
  else if (who === "editor") headers.set("cookie", EDITOR_COOKIE);
  return new Request(`http://ship.internal${path}`, { ...init, headers });
}
/** A request carrying whatever scoped token `mint` last returned. */
let scopedBearer = "";
function scoped(path: string, init: RequestInit = {}): Request {
  return new Request(`http://ship.internal${path}`, { ...init, headers: { "sec-fetch-site": "same-origin", authorization: `Bearer ${scopedBearer}`, ...(init.headers as Record<string, string> | undefined) } });
}
/** A request carrying one given bearer and nothing else that identifies anyone. */
function bearer(plaintext: string, path = "/api/tokens"): Request {
  return new Request(`http://ship.internal${path}`, { headers: { authorization: `Bearer ${plaintext}` } });
}

async function mint(): Promise<string> {
  const { plaintext } = await runtime.apiTokens.create({ name: `t-${Math.random()}`, capabilities: ["runs:status", "runs:content"], repos: ["acme/api"], createdBy: "admin" });
  scopedBearer = plaintext;
  return plaintext;
}

/** What a handler answered: its Response, or the data it returned. */
async function outcome(run: () => Promise<unknown>): Promise<Response | { data: unknown }> {
  let value: unknown;
  try {
    value = await run();
  } catch (thrown) {
    value = thrown;
  }
  return value instanceof Response ? value : { data: value };
}
const statusOf = async (run: () => Promise<unknown>): Promise<number | string> => {
  const got = await outcome(run);
  return got instanceof Response ? got.status : "returned";
};

// ── The service ──────────────────────────────────────────────────────────

test("tokenInputOf: capabilities have no default, repos accept a list or a textarea, a date means the end of that day", () => {
  assert.throws(() => tokenInputOf({ name: "x" }), /at least one capability/, "absent capabilities are not 'all' or a guess");
  assert.throws(() => tokenInputOf({ name: "x", capabilities: "runs:status" }), /at least one capability/, "a bare string is not a list");
  const fromText = tokenInputOf({ name: " x ", capabilities: ["runs:status"], repos: "acme/api\nother/web, https://github.com/Acme/API.git" });
  assert.deepEqual(fromText.capabilities, ["runs:status"]);
  assert.equal(fromText.repos.length, 3, "newlines and commas both separate");
  const endOfDay = tokenInputOf({ name: "x", capabilities: ["runs:status"], repos: ["a/b"], expiresAt: "2027-01-31" });
  assert.equal(endOfDay.expiresAt, "2027-01-31T23:59:59.999Z", "a person who picks a date means 'through that day'");
  assert.equal(tokenInputOf({ name: "x", capabilities: ["runs:status"], repos: ["a/b"], expiresAt: "2027-03-01T00:00:00Z" }).expiresAt, "2027-03-01T00:00:00Z", "an instant is taken as given");
  assert.equal(tokenInputOf({ name: "x", capabilities: ["runs:status"], repos: ["a/b"], expiresAt: "  " }).expiresAt, "", "blank is never");
  assert.throws(() => tokenInputOf({ name: "x", capabilities: ["runs:status"], repos: ["a/b"], expiresAt: "2027-02-30" }), /real date/);
});

test("the service mints through the store, so every validation applies, and returns the plaintext exactly once", async () => {
  const deps = { tokens: new MemoryApiTokenStore(), audit: new MemoryReadAuditStore() };
  const created = await createToken(deps, { name: "ci", capabilities: ["runs:content"], repos: ["https://github.com/Acme/API.git"] }, "token", NOW);
  assert.match(created.plaintext, /^tps_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(created.token.capabilities, ["runs:status", "runs:content"], "content is stored as the wider grant it is");
  assert.deepEqual(created.token.repos, ["acme/api"]);
  assert.equal(created.token.createdBy, "token");
  const listed = await listTokens(deps, NOW);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.state, "active");
  assert.ok(!JSON.stringify(listed).includes(created.plaintext), "the listing carries no plaintext");
  assert.equal(Object.keys(listed[0]!.token).includes("tokenHash"), false, "and no hash");
  await assert.rejects(createToken(deps, { name: "x", capabilities: ["runs:status"], repos: [] }, "token", NOW), /at least one repository/);
  await assert.rejects(createToken(deps, { name: "x", capabilities: ["runs:status"], repos: ["a/b"], expiresAt: "2020-01-01" }, "token", NOW), /already in the past/);
});

test("listTokens judges each token's state now and counts its reads from the audit", async () => {
  const deps = { tokens: new MemoryApiTokenStore(), audit: new MemoryReadAuditStore() };
  const live = await deps.tokens.create({ name: "live", capabilities: ["runs:status"], repos: ["a/b"], createdBy: "t" }, NOW);
  const short = await deps.tokens.create({ name: "short", capabilities: ["runs:status"], repos: ["a/b"], createdBy: "t", expiresAt: "2026-11-30T13:00:00.000Z" }, NOW);
  const gone = await deps.tokens.create({ name: "gone", capabilities: ["runs:status"], repos: ["a/b"], createdBy: "t" }, NOW);
  await deps.audit.record({ tokenId: live.token.id, runId: "r1", view: "status", at: NOW.toISOString() });
  await deps.audit.record({ tokenId: live.token.id, runId: "r2", view: "status", at: NOW.toISOString() });
  await deps.tokens.revoke(gone.token.id, NOW);

  const atnoon = new Map((await listTokens(deps, NOW)).map((row) => [row.token.name, row]));
  assert.deepEqual([atnoon.get("live")!.state, atnoon.get("live")!.reads], ["active", 2]);
  assert.deepEqual([atnoon.get("short")!.state, atnoon.get("short")!.reads], ["active", 0]);
  assert.equal(atnoon.get("gone")!.state, "revoked");
  const later = new Map((await listTokens(deps, new Date("2026-11-30T13:00:00.000Z"))).map((row) => [row.token.name, row]));
  assert.equal(later.get("short")!.state, "expired", "expired at the instant, inclusive");
  // Without an audit store there is no count to show, and nothing pretends otherwise.
  const bare = await listTokens({ tokens: deps.tokens }, NOW);
  assert.equal(bare.every((row) => row.reads === undefined), true);
  assert.equal(short.token.name, "short");
});

test("revokeToken revokes by id, keeps the first time, and says null for an unknown id", async () => {
  const deps = { tokens: new MemoryApiTokenStore() };
  const { token } = await deps.tokens.create({ name: "x", capabilities: ["runs:status"], repos: ["a/b"], createdBy: "t" }, NOW);
  assert.equal((await revokeToken(deps, token.id, new Date(NOW.getTime() + 1000)))?.revokedAt, new Date(NOW.getTime() + 1000).toISOString());
  assert.equal((await revokeToken(deps, token.id, new Date(NOW.getTime() + 5000)))?.revokedAt, new Date(NOW.getTime() + 1000).toISOString(), "the first revocation stands");
  assert.equal(await revokeToken(deps, "no-such-id", NOW), null);
  await assert.rejects(revokeToken(deps, "", NOW), /token id is required/);
  await assert.rejects(revokeToken(deps, undefined, NOW), /token id is required/);
});

// ── The JSON API ─────────────────────────────────────────────────────────

test("an admin lists, mints and revokes over /api/tokens; the mint answer carries the plaintext once and is never cached", async () => {
  const empty = await outcome(() => tokensRoute.loader(listArgs(as("master", "/api/tokens"))));
  assert.ok(empty instanceof Response);
  assert.equal(empty.status, 200);
  assert.deepEqual((await empty.json() as { tokens: unknown[] }).tokens.filter((t) => (t as { name: string }).name === "ci-status"), []);

  const minted = await outcome(() =>
    tokensRoute.action(mintArgs(as("master", "/api/tokens", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "ci-status", capabilities: ["runs:status"], repos: ["acme/api"] }) }))),
  );
  assert.ok(minted instanceof Response);
  assert.equal(minted.status, 201);
  assert.equal(minted.headers.get("cache-control"), "no-store", "the one answer that carries the secret is not stored");
  const created = (await minted.json()) as { token: { id: string; name: string; capabilities: TokenCapability[]; repos: string[]; createdBy: string }; plaintext: string };
  assert.equal(created.token.name, "ci-status");
  assert.deepEqual(created.token.capabilities, ["runs:status"]);
  assert.deepEqual(created.token.repos, ["acme/api"]);
  assert.equal(created.token.createdBy, "token", "the minting admin's identity");
  assert.match(created.plaintext, /^tps_/);

  // It works as a bearer at once, as its own principal.
  const principal = await currentUser(bearer(created.plaintext));
  assert.equal(principal?.user, `token:${created.token.id}`);
  assert.deepEqual(principal?.token?.capabilities, ["runs:status"]);

  const listed = await outcome(() => tokensRoute.loader(listArgs(as("master", "/api/tokens"))));
  assert.ok(listed instanceof Response);
  const listedText = await listed.text();
  assert.ok(!listedText.includes("tokenHash"), "no hash is listed");
  const listing = JSON.parse(listedText) as { tokens: Array<{ token: { id: string }; state: string; reads: number }> };
  const mine = listing.tokens.find((row) => row.token.id === created.token.id)!;
  assert.equal(mine.state, "active");
  assert.equal(mine.reads, 0);

  const revoked = await outcome(() => revokeRoute.action(revokeArgs(as("master", `/api/tokens/${created.token.id}/revoke`, { method: "POST" }), created.token.id)));
  assert.ok(revoked instanceof Response);
  assert.equal(revoked.status, 200);
  assert.notEqual(((await revoked.json()) as { token: { revokedAt: string } }).token.revokedAt, "");
  assert.equal(await currentUser(bearer(created.plaintext)), null, "revoked: it authenticates nobody on its next request");
  assert.equal(await statusOf(() => revokeRoute.action(revokeArgs(as("master", "/api/tokens/no-such-id/revoke", { method: "POST" }), "no-such-id"))), 404);
});

test("a bad mint request is a 400 with the reason, and nothing is created", async () => {
  const before = (await runtime.apiTokens.list()).length;
  const post = (body: string): Promise<number | string> =>
    statusOf(() => tokensRoute.action(mintArgs(as("master", "/api/tokens", { method: "POST", body }))));
  assert.equal(await post(JSON.stringify({ capabilities: ["runs:status"], repos: ["a/b"] })), 400, "no name");
  assert.equal(await post(JSON.stringify({ name: "x", repos: ["a/b"] })), 400, "no capabilities — there is no default");
  assert.equal(await post(JSON.stringify({ name: "x", capabilities: ["runs:admin"], repos: ["a/b"] })), 400, "an unknown capability");
  assert.equal(await post(JSON.stringify({ name: "x", capabilities: ["runs:status"], repos: [] })), 400, "an empty allowlist");
  assert.equal(await post(JSON.stringify({ name: "x", capabilities: ["runs:status"], repos: ["a/b"], expiresAt: "2020-01-01" })), 400, "an expiry in the past");
  assert.equal(await post("not json"), 400);
  assert.equal(await post("[1,2]"), 400, "not an object");
  assert.equal((await runtime.apiTokens.list()).length, before, "nothing was created");
  const reason = await outcome(() => tokensRoute.action(mintArgs(as("master", "/api/tokens", { method: "POST", body: JSON.stringify({ name: "x", capabilities: ["runs:status"], repos: [] }) }))));
  assert.ok(reason instanceof Response);
  assert.match(((await reason.json()) as { error: string }).error, /at least one repository/, "the reason is a sentence an operator can act on");
});

// ── Acceptance: a scoped token gets 403 on settings and any write route ──

test("a scoped token gets 403 on /api/tokens and on /settings, by the middleware and by each handler alone, and mints nothing", async () => {
  await mint();
  const before = (await runtime.apiTokens.list()).length;
  const mintBody = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "escalate", capabilities: ["runs:content"], repos: ["acme/api"] }) };
  const any = (await runtime.apiTokens.list()).find((t) => t.revokedAt === "")!;

  // Layer 1: the middleware.
  for (const [method, path, init] of [["GET", "/api/tokens", {}], ["POST", "/api/tokens", mintBody], ["POST", `/api/tokens/${any.id}/revoke`, { method: "POST" }], ["GET", "/settings", {}], ["POST", "/settings", { method: "POST", body: new URLSearchParams({ intent: "token-create", name: "x", capabilities: "runs:status", repos: "a/b" }) }]] as const) {
    let reached = false;
    const response = await middleware(scoped(path, init), {} as never, async () => {
      reached = true;
      return new Response("handler");
    });
    assert.equal(reached, false, `${method} ${path} as a scoped token reached a handler`);
    assert.equal(response.status, 403, `${method} ${path} as a scoped token`);
  }
  // Layer 2: the handlers, called directly with no middleware in front.
  assert.equal(await statusOf(() => tokensRoute.loader(listArgs(scoped("/api/tokens")))), 403);
  assert.equal(await statusOf(() => tokensRoute.action(mintArgs(scoped("/api/tokens", mintBody)))), 403);
  assert.equal(await statusOf(() => revokeRoute.action(revokeArgs(scoped(`/api/tokens/${any.id}/revoke`, { method: "POST" }), any.id))), 403);
  const page = await outcome(() => settings.loader({ request: scoped("/settings"), params: {} }));
  assert.ok(page instanceof Response && page.status === 403, "the Settings page");
  assert.equal(await statusOf(() => settings.action({ request: scoped("/settings", { method: "POST", body: new URLSearchParams({ intent: "token-create", name: "x", capabilities: "runs:status", repos: "a/b" }) }), params: {} })), 403);
  assert.equal(await statusOf(() => settings.action({ request: scoped("/settings", { method: "POST", body: new URLSearchParams({ intent: "token-revoke", tokenId: any.id }) }), params: {} })), 403);
  // A page gets plain text, an API route a problem document — and nothing changed.
  assert.match(String(page instanceof Response ? await page.text() : ""), /admin role/);
  assert.equal((await runtime.apiTokens.list()).length, before, "no token was minted");
  assert.equal((await runtime.apiTokens.get(any.id))?.revokedAt, "", "and none was revoked");
});

test("a viewer or an editor is refused the same way; only the master credential and an admin account get through", async () => {
  await mint();
  for (const who of ["viewer", "editor"] as const) {
    assert.equal(await statusOf(() => tokensRoute.loader(listArgs(as(who, "/api/tokens")))), 403, `${who} list`);
    assert.equal(await statusOf(() => tokensRoute.action(mintArgs(as(who, "/api/tokens", { method: "POST", body: "{}" })))), 403, `${who} mint`);
    assert.equal(await statusOf(() => settings.loader({ request: as(who, "/settings"), params: {} })), 403, `${who} settings`);
    assert.equal(await statusOf(() => settings.action({ request: as(who, "/settings", { method: "POST", body: new URLSearchParams({ intent: "token-create", name: "x", capabilities: "runs:status", repos: "a/b" }) }), params: {} })), 403, `${who} settings mint`);
  }
  // An admin ACCOUNT (a cookie) is an admin too: the gate is the role, not the credential.
  const adminCookie = new Request("http://ship.internal/api/tokens", { headers: { cookie: ADMIN_ACCOUNT_COOKIE } });
  assert.equal(await statusOf(() => tokensRoute.loader(listArgs(adminCookie))), 200);
});

// ── The Settings page ────────────────────────────────────────────────────

test("the Settings action mints and revokes through the same service, and hands the plaintext to the page exactly once", async () => {
  const form = (fields: Record<string, string>): Request => as("master", "/settings", { method: "POST", body: new URLSearchParams(fields) });
  const minted = await outcome(() => settings.action({ request: form({ intent: "token-create", name: "from-the-page", capabilities: "runs:status", repos: "acme/api\nacme/web", expiresAt: "2027-01-31" }), params: {} }));
  assert.ok(!(minted instanceof Response), "an app-mode action returns data, not a Response");
  const created = (minted as { data: { created: { token: { name: string; repos: string[]; expiresAt: string }; plaintext: string } } }).data.created;
  assert.equal(created.token.name, "from-the-page");
  assert.deepEqual(created.token.repos, ["acme/api", "acme/web"]);
  assert.equal(created.token.expiresAt, "2027-01-31T23:59:59.999Z");
  assert.match(created.plaintext, /^tps_/);

  // The page lists it — without the plaintext.
  const page = (await outcome(() => settings.loader({ request: as("master", "/settings"), params: {} }))) as { data: { tokens: Array<{ token: { id: string; name: string }; state: string }> } };
  const row = page.data.tokens.find((entry) => entry.token.name === "from-the-page")!;
  assert.equal(row.state, "active");
  assert.ok(!JSON.stringify(page.data).includes(created.plaintext));

  const revoked = await outcome(() => settings.action({ request: form({ intent: "token-revoke", tokenId: row.token.id }), params: {} }));
  assert.match((revoked as { data: { ok: string } }).data.ok, /Revoked from-the-page/);
  assert.equal((await runtime.apiTokens.get(row.token.id))?.revokedAt !== "", true);
  const missing = await outcome(() => settings.action({ request: form({ intent: "token-revoke", tokenId: "no-such-id" }), params: {} }));
  assert.match((missing as { data: { error: string } }).data.error, /No token has that id/);
});

test("an invalid token form is an error on the page, not a crash and not a half-made token", async () => {
  const before = (await runtime.apiTokens.list()).length;
  const form = (fields: Record<string, string>): Request => as("master", "/settings", { method: "POST", body: new URLSearchParams(fields) });
  const noCapabilities = await outcome(() => settings.action({ request: form({ intent: "token-create", name: "x", repos: "a/b" }), params: {} }));
  assert.match((noCapabilities as { data: { error: string } }).data.error, /at least one capability/);
  const badRepo = await outcome(() => settings.action({ request: form({ intent: "token-create", name: "x", capabilities: "runs:status", repos: "not a repo" }), params: {} }));
  assert.match((badRepo as { data: { error: string } }).data.error, /is not a repository/);
  assert.equal((await runtime.apiTokens.list()).length, before);
});
