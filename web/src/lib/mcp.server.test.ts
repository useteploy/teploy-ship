import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WorkflowEvent } from "@neutron-build/workflow";
import type { ReadAuditEntry, ShipRuntime } from "teploy-ship/runtime";
import type { TokenCapability } from "teploy-ship/runtime";

/**
 * Lane 1.3b — Ship's inbound MCP server, at the handler seam: the flag, who
 * may call, where from, the three tools over the same services the JSON
 * endpoints use, strict arguments, and what never leaves. The protocol
 * framing and argument validation on their own are src/mcp-server.test.ts;
 * the route through the real router and middleware is
 * scripts/smoke-inbound-mcp.mjs against the built server.
 */

const MASTER = "mcp-tests-master-token";
process.env.SHIP_WEB_TOKEN = MASTER;
process.env.TEPLOY_SHIP_STATE = mkdtempSync(join(tmpdir(), "ship-mcp-"));
process.env.SHIP_STORE = "file";
// A secret this (web) process holds, planted in a run's output: the exact-value
// half of the redaction must rewrite it by value, whatever it looks like.
process.env.SHIP_LIVE_WEB_TOKEN = "web-side-secret-value-98765";
// The server is on for this suite unless a test says otherwise (each test
// passes its own env where the flag matters).
process.env.SHIP_MCP_SERVER = "on";

registerHooks({
  load(url, context, next) {
    if (/\.svg(\?|$)/.test(url)) return { format: "module", source: 'export default "/favicon.svg";', shortCircuit: true };
    return next(url, context);
  },
});

const { shipRuntime } = await import("./store.server.js");
const { signSession, SESSION_COOKIE, sameOrigin } = await import("./session.server.js");
const { handleMcp, originAllowed, visibleTools } = await import("./mcp.server.js");
const { ROUTE_ACCESS, SCOPED_TOKEN_ACCESS } = await import("./route-access.server.js");
const { middleware } = await import("../routes/_layout.js");
const route = (await import("../routes/api/mcp.js")) as { action: (args: { request: Request }) => Promise<Response>; loader: (args: { request: Request }) => Promise<Response> };
const runtime = (await shipRuntime()) as ShipRuntime;
const { MCP_BODY_LIMIT_BYTES } = await import("../../../dist/mcp-server.js");
const { liveWatchKey } = await import("../../../dist/live-view.js");
const { requestKey } = await import("../../../dist/workspace-requests.js");

type RouteLoader = (args: { request: Request; params: Record<string, string>; context: undefined }) => Promise<Response>;
async function loaderOf(path: string): Promise<RouteLoader> {
  return (await import(path)).loader as unknown as RouteLoader;
}
const listRoute = await loaderOf("../routes/api/runs/index.js");
const statusRoute = await loaderOf("../routes/api/runs/[id]/index.js");
const resultRoute = await loaderOf("../routes/api/runs/[id]/result.js");

// ── Fixtures ─────────────────────────────────────────────────────────────

const A = "https://github.com/acme/api.git";
const B = "https://github.com/other/api.git";
const AT = "2026-11-30T12:00:00.000Z";
/** A provider-token shape the pattern rules know. */
const PATTERN_SECRET = "sk-abcdefghijklmnopqrstuvwx";
/** This process's own secret (set above): rewritten by exact value. */
const ENV_SECRET = process.env.SHIP_LIVE_WEB_TOKEN;

async function writeRun(spec: { runId: string; repo: string; metaRepo: string; parent?: string; marker: string; tick: number; active?: boolean }): Promise<void> {
  const m = spec.marker;
  const updatedAt = new Date(Date.parse(AT) + spec.tick * 1000).toISOString();
  const input = { task: `${m} task text about ${PATTERN_SECRET}`, userMessage: `${m} task text about ${PATTERN_SECRET}`, mode: "scan", repo: spec.repo, ...(spec.parent ? { parentRunId: spec.parent } : {}) };
  const events: WorkflowEvent[] = [
    { v: 1, seq: 0, type: "run-started", at: AT, data: { workflow: "ship", input } },
    { v: 1, seq: 1, type: "step-completed", name: "repo-setup", at: AT, data: { result: { branch: `ship/${spec.runId}`, base: "main", headSha: "b".repeat(40), baseSha: "c".repeat(40) } } },
    { v: 1, seq: 2, type: "step-completed", name: "turn-0-exec", at: AT, data: { result: { exitCode: 0, stdout: `${m} output\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature\nTOKEN=${ENV_SECRET}\nSHIP_WEB_TOKEN=${MASTER}\n`, stderr: "" } } },
    { v: 1, seq: 3, type: "step-completed", name: "repo-push", at: AT, data: { result: { kind: "pushed", sha: "d".repeat(40), diff: `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+${m} new line\n` } } },
    { v: 1, seq: 4, type: "step-completed", name: "repo-pr", at: AT, data: { result: { url: `https://github.com/${spec.metaRepo}/pull/7`, number: 7 } } },
  ];
  if (!spec.active) {
    events.push({ v: 1, seq: 5, type: "run-completed", at: AT, data: { output: { summary: `${m} summary`, agentSummary: `${m} agent summary`, status: "finished", pr: `https://github.com/${spec.metaRepo}/pull/7`, usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 }, turns: 1 } } });
  }
  for (const event of events) await runtime.store.append(spec.runId, event);
  await runtime.saveMeta({ runId: spec.runId, task: `${m} task`, status: spec.active ? "running" : "completed", model: "zai/glm-5.3", createdAt: AT, updatedAt, claimedAt: AT, repo: spec.metaRepo });
}

await writeRun({ runId: "run-a", repo: A, metaRepo: "acme/api", marker: "AAA", tick: 0 });
await writeRun({ runId: "run-a2", repo: A, metaRepo: "acme/api", parent: "run-a", marker: "A2A2", tick: 1 });
await writeRun({ runId: "run-b", repo: B, metaRepo: "other/api", marker: "BBB", tick: 2 });
await writeRun({ runId: "run-leak", repo: A, metaRepo: "acme/api", marker: "LEAK", tick: 3, active: true });

const mint = (name: string, capabilities: TokenCapability[], repos: string[] = ["acme/api"]) => runtime.apiTokens.create({ name, capabilities, repos, createdBy: "admin" });
const tokStatus = await mint("status-only", ["runs:status"]);
const tokContent = await mint("reader", ["runs:content"]);
/** A token for the other repository: the list is scoped from both sides. */
const tokOther = await mint("other-repo", ["runs:content"], ["other/api"]);

/** Every marker a fixture hides in a content field; none may appear in a status payload. */
const MARKERS = ["AAA", "A2A2", "BBB", "LEAK", PATTERN_SECRET, ENV_SECRET!, "agent summary", "AAA output", "diff --git", "new line"];
/** The content view's own field names: none may be a key of a status payload. (Not `content`: that is the MCP envelope's own key for a tool's text.) */
const CONTENT_FIELDS = ["task", "plan", "question", "summary", "conversation", "diffs", "findings", "findingsNotes", "verification", "timeline", "steps", "message", "ancestors"];

// ── Helpers ──────────────────────────────────────────────────────────────

type Deps = Parameters<typeof handleMcp>[1];
const ON: NodeJS.ProcessEnv = { SHIP_MCP_SERVER: "on", SHIP_WEB_TOKEN: MASTER };

function request(body: unknown | undefined, headers: Record<string, string> = {}, method = "POST", url = "http://ship.internal/api/mcp"): Request {
  const payload = typeof body === "string" || body === undefined ? body : JSON.stringify(body);
  return new Request(url, { method, headers: { "content-type": "application/json", ...headers }, ...(payload !== undefined ? { body: payload } : {}) });
}
const bearer = (plaintext: string, headers: Record<string, string> = {}): Record<string, string> => ({ authorization: `Bearer ${plaintext}`, ...headers });
const rpc = (method: string, params?: unknown, id: string | number = 1): unknown => ({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
const call = (name: string, args?: unknown, id: string | number = 1): unknown => rpc("tools/call", { name, ...(args !== undefined ? { arguments: args } : {}) }, id);

interface Answer {
  status: number;
  text: string;
  headers: Headers;
  json: any;
}
async function send(req: Request, deps: Deps = {}): Promise<Answer> {
  const res = await handleMcp(req, deps);
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, text, headers: res.headers, json };
}
const tool = (plaintext: string, name: string, args?: unknown, deps: Deps = {}) => send(request(call(name, args), bearer(plaintext)), deps);
/** A protocol method that is not a tool call: initialize, ping, tools/list. */
const method = (plaintext: string, name: string, params?: unknown, deps: Deps = {}, headers: Record<string, string> = {}) => send(request(rpc(name, params), bearer(plaintext, headers)), deps);
/** The text of a tool result, with `isError` when it is one. */
function resultOf(answer: Answer): { text: string; isError: boolean } {
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.json?.error, undefined, `a protocol error where a tool result was expected: ${answer.text}`);
  const content = answer.json?.result?.content;
  assert.ok(Array.isArray(content) && content.length === 1 && content[0].type === "text", answer.text);
  return { text: content[0].text as string, isError: answer.json.result.isError === true };
}

async function answer(run: () => Promise<unknown>): Promise<Response> {
  let value: unknown;
  try {
    value = await run();
  } catch (thrown) {
    value = thrown;
  }
  assert.ok(value instanceof Response, `expected a Response, got ${typeof value}`);
  return value as Response;
}
/** A JSON endpoint as the same token sees it, for parity. */
async function rest(loader: RouteLoader, plaintext: string, path: string, id = "x"): Promise<{ status: number; text: string }> {
  const res = await answer(() => loader({ request: request(undefined, bearer(plaintext), "GET", `http://ship.internal${path}`), params: { id }, context: undefined }));
  return { status: res.status, text: await res.text() };
}

async function auditRows(): Promise<ReadAuditEntry[]> {
  return runtime.readAudit.recent(1_000_000);
}
/** `${runId}:${view}` for every row of one token, counted. */
async function auditFor(tokenId: string): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const row of await auditRows()) {
    if (row.tokenId !== tokenId) continue;
    const key = `${row.runId}:${row.view}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
function grown(before: Map<string, number>, after: Map<string, number>): string[] {
  const added: string[] = [];
  for (const [key, count] of after) for (let n = count - (before.get(key) ?? 0); n > 0; n--) added.push(key);
  return added.sort();
}

/** Every key anywhere in a JSON value. */
function keysEverywhere(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) keysEverywhere(item, into);
  else if (value !== null && typeof value === "object") for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    into.add(key);
    keysEverywhere(item, into);
  }
  return into;
}

/** The runtime config, as "a read caused no write" is measured against it. */
async function configSnapshot(): Promise<string> {
  const rows = await Promise.all((await runtime.config.list()).map(async (entry) => [entry.key, await runtime.config.get(entry.key)] as const));
  return JSON.stringify(rows);
}

// ── A. The endpoint ──────────────────────────────────────────────────────

test("flag off: POST /api/mcp is 404 for every caller, and so is GET — the answer an unknown path gets", async () => {
  for (const off of [{}, { SHIP_MCP_SERVER: "" }, { SHIP_MCP_SERVER: "0" }, { SHIP_MCP_SERVER: "off" }]) {
    const env = { SHIP_WEB_TOKEN: MASTER, ...off };
    for (const headers of [{}, bearer(tokContent.plaintext), bearer(MASTER), { cookie: `${SESSION_COOKIE}=${signSession({ user: "token", role: "admin" })}` }]) {
      for (const method of ["POST", "GET"]) {
        const res = await send(request(method === "POST" ? rpc("ping") : undefined, headers, method), { env });
        assert.equal(res.status, 404, `${method} ${JSON.stringify(Object.keys(headers))} ${JSON.stringify(off)}`);
        assert.deepEqual(res.json, { title: "not found" });
      }
    }
  }
  // The off answer says nothing about MCP, and the handler touched no store:
  // an unknown token is not looked up, a run is not read.
  const before = await configSnapshot();
  const res = await send(request(call("ship_run_status", { run_id: "run-a" }), bearer(tokContent.plaintext)), { env: { SHIP_WEB_TOKEN: MASTER } });
  assert.equal(res.status, 404);
  assert.equal(/mcp|tools|run-a/i.test(res.text), false);
  assert.equal(await configSnapshot(), before);
});

test("flag on: POST answers; GET and HEAD are 405 with Allow: POST; so is any other method the router sends to the action", async () => {
  assert.equal((await tool(tokContent.plaintext, "ship_run_status", { run_id: "run-a" })).status, 200);
  for (const method of ["GET", "HEAD"]) {
    const loader = await send(request(undefined, bearer(tokContent.plaintext), method));
    assert.equal(loader.status, 405, `${method} via the loader`);
    assert.equal(loader.headers.get("allow"), "POST");
    const action = await answer(() => route.loader({ request: request(undefined, bearer(tokContent.plaintext), method) }));
    assert.equal(action.status, 405, `${method} via the route's loader`);
    assert.equal(action.headers.get("allow"), "POST");
  }
  for (const method of ["PUT", "DELETE", "PATCH"]) {
    const res = await send(request(rpc("ping"), bearer(tokContent.plaintext), method));
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "POST", method);
  }
  // No session is ever opened: no Mcp-Session-Id is issued, whatever the client sends.
  const res = await method(tokContent.plaintext, "ping");
  assert.equal(res.headers.get("mcp-session-id"), null);
  assert.equal(res.headers.get("content-type"), "application/json");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("the layout exempts exactly /api/mcp and the table classifies it public: a scoped token's POST reaches the handler, and the handler is the gate", async () => {
  const layout = readFileSync(new URL("../routes/_layout.tsx", import.meta.url), "utf8");
  assert.ok(layout.includes('path === "/api/mcp"'), "the exemption is an exact match on the one path");
  assert.ok(!layout.includes('startsWith("/api/mcp"),') && !layout.includes('startsWith("/api/mcp")'), "a prefix exemption would open every future path under /api/mcp to no gate");
  assert.deepEqual([ROUTE_ACCESS["/api/mcp"].loader, ROUTE_ACCESS["/api/mcp"].action], ["public", "public"]);
  assert.equal((SCOPED_TOKEN_ACCESS as Record<string, unknown>)["/api/mcp"], undefined, "the per-route capability table does not govern it: the handler filters per tool");

  const through = async (req: Request): Promise<Response> => {
    let reached = false;
    const res = await middleware(req, {} as never, async () => {
      reached = true;
      return route.action({ request: req });
    });
    assert.equal(reached, true, "the middleware lets the request through to the handler");
    return res;
  };
  // A scoped token is a viewer; the middleware would refuse its POST as a mutation. Exempt, the handler answers.
  const asToken = await through(request(rpc("tools/list"), bearer(tokStatus.plaintext)));
  assert.equal(asToken.status, 200);
  assert.equal(((await asToken.json()) as { result: { tools: unknown[] } }).result.tools.length, 2);
  // Everyone else reaches the handler too, and the handler is what refuses them.
  assert.equal((await through(request(rpc("ping"), bearer(MASTER)))).status, 401);
  assert.equal((await through(request(rpc("ping")))).status, 401);
  const session = request(rpc("ping"), { cookie: `${SESSION_COOKIE}=${signSession({ user: "token", role: "admin" })}` });
  assert.equal((await through(session)).status, 401, "an admin session is nobody here");
  // With the flag off the answer through the middleware is the 404.
  const saved = process.env.SHIP_MCP_SERVER;
  process.env.SHIP_MCP_SERVER = "";
  try {
    assert.equal((await through(request(rpc("ping"), bearer(tokStatus.plaintext)))).status, 404);
  } finally {
    process.env.SHIP_MCP_SERVER = saved;
  }
});

// ── B. Who may call ──────────────────────────────────────────────────────

test("the master token is 401, a session is 401, nobody is 401 — only a scoped token authenticates", async () => {
  const expected = { error: "a scoped API token is required: send Authorization: Bearer tps_… (the master token and sessions are not accepted)" };
  const cases: Array<[string, Record<string, string>]> = [
    ["the master token", bearer(MASTER)],
    ["nobody", {}],
    ["an admin session", { cookie: `${SESSION_COOKIE}=${signSession({ user: "token", role: "admin" })}` }],
    ["an editor session", { cookie: `${SESSION_COOKIE}=${signSession({ user: "vic", role: "editor" }, "sso")}` }],
    ["the legacy master cookie", { cookie: `ship_token=${MASTER}` }],
    ["an unknown scoped token", bearer("tps_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")],
    ["the master token in a query-like header", { "x-api-key": MASTER }],
    ["a malformed bearer", { authorization: "Bearer not-a-token" }],
    ["a basic credential", { authorization: `Basic ${Buffer.from(`token:${MASTER}`).toString("base64")}` }],
  ];
  for (const [label, headers] of cases) {
    const res = await send(request(rpc("ping"), headers));
    assert.equal(res.status, 401, label);
    assert.deepEqual(res.json, expected, label);
    assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="teploy-ship"', label);
  }
  // A refused bearer is never rescued by a cookie beside it: no fallback, as a session route would have.
  const both = await send(request(rpc("ping"), { ...bearer("tps_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"), cookie: `${SESSION_COOKIE}=${signSession({ user: "token", role: "admin" })}` }));
  assert.equal(both.status, 401);
  // The master credential is refused BY NAME, not by shape: it is 401 even when an operator picked a value shaped like a scoped token.
  const saved = process.env.SHIP_WEB_TOKEN;
  const shaped = `tps_${"a".repeat(43)}`;
  process.env.SHIP_WEB_TOKEN = shaped;
  try {
    assert.equal((await send(request(rpc("ping"), bearer(shaped)), { env: { ...process.env, SHIP_WEB_TOKEN: shaped } })).status, 401);
  } finally {
    process.env.SHIP_WEB_TOKEN = saved;
  }
  // A valid scoped bearer decides, cookie or no cookie — even an admin's.
  const decisive = await send(request(rpc("ping"), bearer(tokStatus.plaintext, { cookie: `${SESSION_COOKIE}=${signSession({ user: "token", role: "admin" })}` })));
  assert.equal(decisive.status, 200);
  assert.deepEqual(decisive.json.result, {});
  // The refusal is a fixed sentence: no token value, the server's or the caller's, is ever in it.
  const refusedMaster = await send(request(rpc("ping"), bearer(MASTER)));
  assert.equal(refusedMaster.text.includes(MASTER), false);
});

test("a revoked token is refused on the next call — between a tools/list and the tools/call after it; so is an expired one", async () => {
  const live = await mint("short-lived", ["runs:content"]);
  assert.equal((await method(live.plaintext, "tools/list")).status, 200, "control: it works");
  assert.equal((await tool(live.plaintext, "ship_run_status", { run_id: "run-a" })).status, 200);
  await runtime.apiTokens.revoke(live.token.id, new Date());
  // The very next request, of every kind, is 401: the store is read on each one.
  assert.equal((await method(live.plaintext, "tools/list")).status, 401);
  assert.equal((await tool(live.plaintext, "ship_run_status", { run_id: "run-a" })).status, 401);
  assert.equal((await tool(live.plaintext, "ship_run_result", { run_id: "run-a" })).status, 401);
  assert.equal((await method(live.plaintext, "initialize")).status, 401);
  assert.equal((await method(live.plaintext, "ping")).status, 401);
  // And a revoked token's call wrote no audit row.
  const rows = await auditFor(live.token.id);
  assert.deepEqual([...rows.keys()].sort(), ["run-a:status"], "only the reads it made while live");

  const NOW = Date.now();
  const expiring = await runtime.apiTokens.create({ name: "expiring", capabilities: ["runs:status"], repos: ["acme/api"], createdBy: "admin", expiresAt: new Date(NOW + 60_000).toISOString() });
  assert.equal((await method(expiring.plaintext, "ping")).status, 200);
  const later = await send(request(rpc("ping"), bearer(expiring.plaintext)), { tokens: { store: runtime.apiTokens, now: () => NOW + 120_000, memo: new Map() } });
  assert.equal(later.status, 401, "expired at the instant, inclusive");
});

// ── B. Where from ────────────────────────────────────────────────────────

test("Origin: absent passes; the configured public origin passes — compared whole, scheme and port included", async () => {
  const env: NodeJS.ProcessEnv = { ...ON, SHIP_PUBLIC_URL: "https://ship.example.com" };
  assert.equal((await send(request(rpc("ping"), bearer(tokStatus.plaintext)), { env })).status, 200, "a non-browser client sends no Origin");
  assert.equal(originAllowed("https://ship.example.com", env), true);
  assert.equal(originAllowed("https://ship.example.com:443", env), true, "the default port made explicit is the same origin");
  assert.equal(originAllowed("HTTPS://SHIP.EXAMPLE.COM", env), true, "scheme and host are case-insensitive");
  assert.equal(originAllowed("https://ship.example.com/", env), true, "a trailing slash is the same origin to a URL parser");
  assert.equal(originAllowed("https://ship.example.com/dashboard", env), false, "an Origin is a serialized origin: a path is not one");
  assert.equal(originAllowed("http://ship.example.com", env), false, "http against a configured https is another origin");
  assert.equal(originAllowed("https://ship.example.com:8443", env), false, "another port is another origin");
  assert.equal(originAllowed("https://ship.example.com.evil.test", env), false, "a suffix is not the host");
  assert.equal(originAllowed("https://evil.test", env), false);
  assert.equal(originAllowed("null", env), false, "an opaque origin proves nothing");
  assert.equal(originAllowed("", env), false);
  assert.equal(originAllowed("https://user:pw@ship.example.com", env), false);
  assert.equal(originAllowed("ftp://ship.example.com", env), false);
  assert.equal(originAllowed("https://ship.example.com?x=1", env), false);
  assert.equal(originAllowed("https://ship.example.com/#frag", env), false);
  assert.equal(originAllowed("not a url", env), false);
  // A dedicated dashboard URL is an operator's origin too; its path is no part of it.
  assert.equal(originAllowed("http://100.1.2.3:7460", { ...ON, SHIP_PUBLIC_URL: "https://hooks.example.com", SHIP_DASHBOARD_URL: "http://100.1.2.3:7460/" }), true);
  // A malformed configured value allows nothing rather than everything.
  assert.equal(originAllowed("https://ship.example.com", { ...ON, SHIP_PUBLIC_URL: "not a url" }), false);
  assert.equal(originAllowed("https://ship.example.com", { ...ON, SHIP_PUBLIC_URL: "   " }), false);
  // Through the handler, the refusals are 403 before any token is read.
  const refused = await send(request(rpc("ping"), bearer(tokStatus.plaintext, { origin: "http://ship.example.com" })), { env });
  assert.equal(refused.status, 403);
  assert.deepEqual(refused.json, { error: "cross-origin request refused" });
  assert.equal((await send(request(rpc("ping"), bearer(tokStatus.plaintext, { origin: "https://ship.example.com" })), { env })).status, 200);
});

test("Origin, the rebinding shape: Origin == Host == attacker is refused — the pair the middleware's own check would have waved through", async () => {
  // DNS rebinding: the attacker's page is on attacker.example, whose address
  // is this server's. The browser sends Host: attacker.example and
  // Origin: http://attacker.example — equal, so a Host-equals-Origin check
  // passes. The endpoint must not use that check, and does not.
  const env: NodeJS.ProcessEnv = { ...ON, SHIP_PUBLIC_URL: "https://ship.example.com" };
  const url = "http://attacker.example:7460/api/mcp";
  const headers = bearer(tokContent.plaintext, { host: "attacker.example:7460", origin: "http://attacker.example:7460" });
  assert.equal(sameOrigin(request(rpc("ping"), headers, "POST", url)), true, "the control: the layout's rule accepts this pair — which is why the endpoint has its own");
  const res = await send(request(call("ship_run_result", { run_id: "run-a" }), headers, "POST", url), { env });
  assert.equal(res.status, 403, "the handler refuses it");
  assert.deepEqual(res.json, { error: "cross-origin request refused" });
  // With nothing configured the answer is the same: the request's own Host is never the reference.
  assert.equal((await send(request(rpc("ping"), headers, "POST", url), { env: { SHIP_WEB_TOKEN: MASTER, SHIP_MCP_SERVER: "on" } })).status, 403);
  // Behind a TLS-terminating proxy that rewrites Host to the internal address,
  // the real public origin still passes — the case Host-equals-Origin gets wrong the other way.
  const proxied = await send(request(rpc("ping"), bearer(tokStatus.plaintext, { host: "127.0.0.1:7460", origin: "https://ship.example.com" }), "POST", "http://127.0.0.1:7460/api/mcp"), { env });
  assert.equal(proxied.status, 200);
});

test("Origin: a loopback origin passes off production — a laptop dev server — and is refused in production unless it is the configured origin", async () => {
  const dev: NodeJS.ProcessEnv = { ...ON, NODE_ENV: "development" };
  const unset: NodeJS.ProcessEnv = { ...ON };
  const production: NodeJS.ProcessEnv = { ...ON, NODE_ENV: "production" };
  for (const origin of ["http://localhost:5173", "http://localhost:7460", "http://127.0.0.1:3000", "http://127.0.0.1:7460", "http://[::1]:7460", "https://localhost"]) {
    assert.equal(originAllowed(origin, dev), true, `${origin} in development`);
    assert.equal(originAllowed(origin, unset), true, `${origin} with NODE_ENV unset — the dev server does not set it`);
    assert.equal(originAllowed(origin, production), false, `${origin} in production`);
  }
  // Loopback is not any local-ish name: a private address, a .local host, or a subdomain of localhost is not this machine by rule.
  for (const origin of ["http://192.168.1.10:7460", "http://ship.lan:7460", "http://foo.localhost:3000", "http://0.0.0.0:7460"]) {
    assert.equal(originAllowed(origin, dev), false, origin);
  }
  // In production the loopback origin is fine when it IS the configured one.
  assert.equal(originAllowed("http://localhost:7460", { ...production, SHIP_PUBLIC_URL: "http://localhost:7460" }), true);
  // And never when it is not: a production process with no public URL configured allows no Origin at all.
  assert.equal(originAllowed("http://localhost:7460", production), false);
  // Through the handler.
  const devRequest = request(rpc("ping"), bearer(tokStatus.plaintext, { origin: "http://localhost:5173" }));
  assert.equal((await send(devRequest, { env: dev })).status, 200);
  assert.equal((await send(devRequest, { env: production })).status, 403);
});

// ── The protocol ─────────────────────────────────────────────────────────

test("initialize answers the negotiated version, the tools capability, the server's name and version, and the instructions", async () => {
  const res = await method(tokStatus.plaintext, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "claude-code", version: "1" } }, { env: { ...ON, SHIP_VERSION: "9.9.9" } });
  assert.equal(res.status, 200);
  assert.equal(res.json.id, 1);
  assert.equal(res.json.jsonrpc, "2.0");
  assert.deepEqual(res.json.result, {
    protocolVersion: "2025-11-25",
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "teploy-ship", version: "9.9.9" },
    instructions: res.json.result.instructions,
  });
  assert.match(res.json.result.instructions, /read-only/);
  assert.match(res.json.result.instructions, /best-effort/);
  // An older client is answered in its own version; one naming nothing, in the latest.
  assert.equal(result_protocol(await method(tokStatus.plaintext, "initialize", { protocolVersion: "2025-06-18" })), "2025-06-18");
  assert.equal(result_protocol(await method(tokStatus.plaintext, "initialize", { protocolVersion: "2024-11-05" })), "2025-11-25");
  assert.equal(result_protocol(await method(tokStatus.plaintext, "initialize")), "2025-11-25");
  // A protocolVersion that is not a string is invalid params, not a negotiation over garbage.
  const garbage = await method(tokStatus.plaintext, "initialize", { protocolVersion: 7 });
  assert.equal(garbage.status, 200);
  assert.equal(garbage.json.error.code, -32602);
  // The id is echoed as sent, string or number.
  assert.equal((await send(request(rpc("ping", undefined, "id-42"), bearer(tokStatus.plaintext)))).json.id, "id-42");
  assert.equal((await send(request(rpc("ping", undefined, 0), bearer(tokStatus.plaintext)))).json.id, 0);
});

function result_protocol(res: Answer): string {
  assert.equal(res.status, 200, res.text);
  return res.json.result.protocolVersion;
}

test("the transport's version header: a supported one passes, an unknown one is 400 before the body is read", async () => {
  for (const version of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
    assert.equal((await send(request(rpc("ping"), bearer(tokStatus.plaintext, { "mcp-protocol-version": version })))).status, 200, version);
  }
  for (const version of ["2024-11-05", "1999-01-01", "not-a-version"]) {
    const res = await send(request("this is not json", bearer(tokStatus.plaintext, { "mcp-protocol-version": version })));
    assert.equal(res.status, 400, version);
    assert.deepEqual(res.json, { error: "unsupported MCP protocol version" });
  }
});

test("tools/list shows only what the token's capabilities allow, with the schema the call will be held to", async () => {
  const status = await method(tokStatus.plaintext, "tools/list");
  const content = await method(tokContent.plaintext, "tools/list");
  const names = (res: Answer): string[] => res.json.result.tools.map((t: { name: string }) => t.name);
  assert.deepEqual(names(status), ["ship_runs_list", "ship_run_status"], "a status-only token does not see ship_run_result");
  assert.deepEqual(names(content), ["ship_runs_list", "ship_run_status", "ship_run_result"], "runs:content is the wider grant");
  assert.equal(JSON.stringify(status.json).includes("ship_run_result"), false, "not in the serialized listing at all");
  const listed = content.json.result.tools.find((t: { name: string }) => t.name === "ship_run_status");
  assert.deepEqual(listed.inputSchema, { type: "object", properties: { run_id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", description: listed.inputSchema.properties.run_id.description } }, required: ["run_id"], additionalProperties: false });
  assert.deepEqual(listed.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.equal(content.json.result.nextCursor, undefined, "three tools fit one page: no cursor is issued");
  // The listing is a function of the grant alone, and the call shares it.
  assert.deepEqual(visibleTools({ token: { id: "s", name: "s", capabilities: ["runs:status"], repos: [] } }).map((t) => t.name), ["ship_runs_list", "ship_run_status"]);
  assert.deepEqual(visibleTools({ token: undefined }), [], "no token, no tools");
});

// ── The tools ────────────────────────────────────────────────────────────

test("ship_runs_list is the status list view: scoped to the allowlist, newest first, filterable, bounded — and it never lists or counts a run the token cannot see", async () => {
  // No `arguments` key at all: the default list. (This was a defect once: the adapter read `arguments.limit`
  // before defaulting an absent `arguments` to `{}`, so the default call failed closed with -32603.)
  const { text } = resultOf(await tool(tokStatus.plaintext, "ship_runs_list"));
  const body = JSON.parse(text) as { runs: Array<Record<string, any>>; total: number; offset: number; limit: number };
  assert.deepEqual(Object.keys(body).sort(), ["limit", "offset", "runs", "total"], "no key counts anything but the caller's own runs");
  assert.deepEqual(body.runs.map((r) => r.runId), ["run-leak", "run-a2", "run-a"], "the acme runs, newest first");
  assert.equal(body.total, 3, "total counts what the caller can read");
  assert.ok(body.runs.every((r) => r.repo === "acme/api"));
  for (const marker of ["BBB", "other/api"]) assert.ok(!text.includes(marker), `the list carries "${marker}"`);
  // The same list the JSON endpoint serves, byte for byte.
  assert.equal(text, (await rest(listRoute, tokStatus.plaintext, "/api/runs")).text);
  // Filters and the limit.
  const failedRepo = JSON.parse(resultOf(await tool(tokStatus.plaintext, "ship_runs_list", { repo: "other/api" })).text) as { runs: unknown[]; total: number };
  assert.deepEqual(failedRepo, { runs: [], total: 0, offset: 0, limit: 20 }, "a repository outside the allowlist lists nothing — not an error, and not a hint that it exists");
  const two = JSON.parse(resultOf(await tool(tokStatus.plaintext, "ship_runs_list", { limit: 2 })).text) as { runs: { runId: string }[]; limit: number; total: number };
  assert.deepEqual(two.runs.map((r) => r.runId), ["run-leak", "run-a2"]);
  assert.equal(two.limit, 2);
  assert.equal(two.total, 3, "a page does not shrink the total");
  const byUrl = JSON.parse(resultOf(await tool(tokStatus.plaintext, "ship_runs_list", { repo: "https://github.com/Acme/API.git", limit: 1 })).text) as { runs: { runId: string }[] };
  assert.deepEqual(byUrl.runs.map((r) => r.runId), ["run-leak"], "a clone URL spells the same repository");
  // From the other side: a token for the other repository sees only it, and the acme runs are invisible to it.
  const other = JSON.parse(resultOf(await tool(tokOther.plaintext, "ship_runs_list")).text) as { runs: Array<Record<string, any>>; total: number };
  assert.deepEqual(other.runs.map((r) => r.runId), ["run-b"]);
  assert.equal(other.total, 1);
  for (const marker of ["AAA", "A2A2", "LEAK", "acme/api"]) assert.ok(!JSON.stringify(other).includes(marker), marker);
  // A list item carries no content field.
  for (const field of CONTENT_FIELDS) assert.equal(field in body.runs[0]!, false, `list item has a "${field}" field`);
});

test("ship_run_status is the status view: what a run is, and not one content field — asserted on the serialized response", async () => {
  const answer = await tool(tokStatus.plaintext, "ship_run_status", { run_id: "run-a" });
  assert.equal(answer.headers.get("content-type"), "application/json");
  // The whole JSON-RPC response, envelope included: no marker, no content key, anywhere.
  for (const marker of MARKERS) assert.ok(!answer.text.includes(marker), `status response carries "${marker}"`);
  for (const field of CONTENT_FIELDS) assert.equal(keysEverywhere(JSON.parse(answer.text)).has(field), false, `status response has a "${field}" key`);
  const { text, isError } = resultOf(answer);
  assert.equal(isError, false);
  const view = JSON.parse(text) as Record<string, any>;
  assert.equal(view.runId, "run-a");
  assert.equal(view.repo, "acme/api");
  assert.equal(view.state, "completed");
  assert.equal(view.outcome, "finished");
  assert.equal(view.model, "zai/glm-5.3");
  assert.deepEqual(view.pr, { number: 7, url: "https://github.com/acme/api/pull/7" });
  assert.deepEqual(view.branch, { name: "ship/run-a", checkedOut: "b".repeat(40), pushed: "d".repeat(40) });
  assert.deepEqual(view.usage, { inputTokens: 100, outputTokens: 50 });
  assert.equal(typeof view.cost.usd, "number");
  // Byte for byte the JSON endpoint's body, for the same token.
  assert.equal(text, (await rest(statusRoute, tokStatus.plaintext, "/api/runs/run-a", "run-a")).text);
  // A content token reads the status too.
  assert.equal(resultOf(await tool(tokContent.plaintext, "ship_run_status", { run_id: "run-a" })).isError, false);
});

test("a repo-A token gets the not-found error for a repo-B run on both tools — the same error an unknown run gets, and nothing is recorded", async () => {
  const before = await auditFor(tokContent.token.id);
  for (const name of ["ship_run_status", "ship_run_result"]) {
    const hidden = resultOf(await tool(tokContent.plaintext, name, { run_id: "run-b" }));
    const unknown = resultOf(await tool(tokContent.plaintext, name, { run_id: "run-nope" }));
    assert.equal(hidden.isError, true, name);
    assert.equal(unknown.isError, true, name);
    assert.equal(hidden.text.split("run-b").join("<id>"), unknown.text.split("run-nope").join("<id>"), `${name}: indistinguishable from an unknown run`);
    assert.match(hidden.text, /^no such run: run-b$/, `${name}: the service's own not-found sentence`);
    // The whole response is the same shape too.
    const hiddenWhole = (await tool(tokContent.plaintext, name, { run_id: "run-b" })).text;
    const unknownWhole = (await tool(tokContent.plaintext, name, { run_id: "run-nope" })).text;
    assert.equal(hiddenWhole.split("run-b").join("<id>"), unknownWhole.split("run-nope").join("<id>"));
  }
  for (const marker of ["BBB", "other/api", "agent summary"]) assert.ok(!(await tool(tokContent.plaintext, "ship_run_result", { run_id: "run-b" })).text.includes(marker), marker);
  assert.deepEqual(grown(before, await auditFor(tokContent.token.id)), [], "a refused read records nothing");
  // And from the other side, the same rule: the other repository's token cannot see run-a.
  assert.equal(resultOf(await tool(tokOther.plaintext, "ship_run_status", { run_id: "run-a" })).isError, true);
  assert.equal(resultOf(await tool(tokOther.plaintext, "ship_run_status", { run_id: "run-b" })).isError, false);
});

test("a status-only token does not see ship_run_result and is refused on call, with the capability named — the same refusal for a run it may read and one it may not", async () => {
  const before = await auditFor(tokStatus.token.id);
  const mine = resultOf(await tool(tokStatus.plaintext, "ship_run_result", { run_id: "run-a" }));
  const theirs = resultOf(await tool(tokStatus.plaintext, "ship_run_result", { run_id: "run-b" }));
  const unknown = resultOf(await tool(tokStatus.plaintext, "ship_run_result", { run_id: "run-nope" }));
  const sentence = "this tool needs the runs:content capability, which this token does not hold";
  for (const refused of [mine, theirs, unknown]) {
    assert.equal(refused.isError, true);
    assert.equal(refused.text, sentence, "the refusal is the capability's, and names it — before any run is looked for");
  }
  // The refusal is a tool result, not a protocol error: the call was well-formed.
  const whole = await tool(tokStatus.plaintext, "ship_run_result", { run_id: "run-a" });
  assert.equal(whole.json.error, undefined);
  assert.deepEqual(whole.json.result, { content: [{ type: "text", text: sentence }], isError: true });
  assert.deepEqual(grown(before, await auditFor(tokStatus.token.id)), [], "nothing was read, so nothing was recorded");
  // The status tools still work for it.
  assert.equal(resultOf(await tool(tokStatus.plaintext, "ship_run_status", { run_id: "run-a" })).isError, false);
});

test("ship_run_result is the content view, redacted — the JSON endpoint's own body — with the thread's earlier run, and its audit rows", async () => {
  const before = await auditFor(tokContent.token.id);
  const answer = await tool(tokContent.plaintext, "ship_run_result", { run_id: "run-a2" });
  // Taken before the JSON-endpoint parity read below, which records rows of its own for this token.
  assert.deepEqual(grown(before, await auditFor(tokContent.token.id)), ["run-a2:content", "run-a:content"], "the run and the ancestor whose content it served");
  const { text, isError } = resultOf(answer);
  assert.equal(isError, false);
  const { status, content } = JSON.parse(text) as { status: Record<string, any>; content: Record<string, any> };
  assert.equal(status.runId, "run-a2");
  assert.equal(content.task, "A2A2 task text about sk-[redacted]", "the task text, with the provider token rewritten");
  assert.equal(content.summary, "A2A2 agent summary");
  assert.match(content.diffs[0].diff, /A2A2 new line/);
  assert.deepEqual(content.ancestors.map((a: { runId: string }) => a.runId), ["run-a"], "the earlier run of the thread");
  for (const secret of [PATTERN_SECRET, ENV_SECRET!, MASTER, "Bearer eyJhbGciOiJIUzI1NiJ9"]) assert.ok(!answer.text.includes(secret), `"${secret}" survived redaction`);
  assert.match(answer.text, /sk-\[redacted\]/);
  // Byte for byte what GET /api/runs/run-a2/result serves the same token.
  assert.equal(text, (await rest(resultRoute, tokContent.plaintext, "/api/runs/run-a2/result", "run-a2")).text);
});

test("every answered call leaves the same read-audit rows as the JSON endpoint, tool for tool", async () => {
  // One fresh token per pair, so its rows are exactly its own reads.
  const pairs: Array<[string, (token: string) => Promise<Answer>, (token: string) => Promise<{ status: number; text: string }>]> = [
    ["ship_runs_list (limit 2)", (t) => tool(t, "ship_runs_list", { limit: 2 }), (t) => rest(listRoute, t, "/api/runs?limit=2")],
    ["ship_run_status", (t) => tool(t, "ship_run_status", { run_id: "run-a" }), (t) => rest(statusRoute, t, "/api/runs/run-a", "run-a")],
    ["ship_run_result (with an ancestor)", (t) => tool(t, "ship_run_result", { run_id: "run-a2" }), (t) => rest(resultRoute, t, "/api/runs/run-a2/result", "run-a2")],
  ];
  let n = 0;
  for (const [label, viaMcp, viaRest] of pairs) {
    const token = await mint(`parity-${n++}`, ["runs:content"]);
    const before = await auditFor(token.token.id);
    const mcp = await viaMcp(token.plaintext);
    assert.equal(mcp.status, 200, label);
    const afterMcp = await auditFor(token.token.id);
    const mcpRows = grown(before, afterMcp);
    assert.ok(mcpRows.length > 0, `${label}: the MCP call was recorded`);
    const json = await viaRest(token.plaintext);
    assert.equal(json.status, 200, label);
    const restRows = grown(afterMcp, await auditFor(token.token.id));
    assert.deepEqual(mcpRows, restRows, `${label}: the same rows, by run and view`);
    // And the same body.
    assert.equal(resultOf(mcp).text, json.text, `${label}: byte for byte the JSON endpoint's body`);
    // Every row names the token, a run it may read, and a view.
    for (const row of await auditRows()) {
      if (row.tokenId !== token.token.id) continue;
      assert.ok(["run-a", "run-a2", "run-leak"].includes(row.runId), `${label}: ${row.runId}`);
      assert.ok(row.view === "status" || row.view === "content");
    }
  }
  // A status token's list and status are recorded as status reads, and never as content.
  const statusToken = await mint("parity-status", ["runs:status"]);
  await tool(statusToken.plaintext, "ship_runs_list", { limit: 1 });
  await tool(statusToken.plaintext, "ship_run_status", { run_id: "run-a" });
  assert.deepEqual([...(await auditFor(statusToken.token.id)).keys()].sort(), ["run-a:status", "run-leak:status"]);
});

test("no writes: the runtime configuration is exactly what it was after every call of every tool", async () => {
  // An active run with a pull request is the shape whose page view, for a
  // person, queues a forge refresh and a live-view heartbeat.
  await runtime.config.remove(liveWatchKey("run-leak"));
  await runtime.config.remove(requestKey("run-leak"));
  const before = await configSnapshot();
  const calls: Array<[string, () => Promise<Answer>]> = [
    ["initialize", () => method(tokContent.plaintext, "initialize")],
    ["ping", () => method(tokContent.plaintext, "ping")],
    ["tools/list", () => method(tokContent.plaintext, "tools/list")],
    ["ship_runs_list", () => tool(tokContent.plaintext, "ship_runs_list")],
    ["ship_runs_list (filtered)", () => tool(tokContent.plaintext, "ship_runs_list", { repo: "acme/api", limit: 1 })],
    ["ship_run_status (active run)", () => tool(tokContent.plaintext, "ship_run_status", { run_id: "run-leak" })],
    ["ship_run_status", () => tool(tokStatus.plaintext, "ship_run_status", { run_id: "run-a" })],
    ["ship_run_result (active run)", () => tool(tokContent.plaintext, "ship_run_result", { run_id: "run-leak" })],
    ["ship_run_result", () => tool(tokContent.plaintext, "ship_run_result", { run_id: "run-a2" })],
    ["a refused call", () => tool(tokStatus.plaintext, "ship_run_result", { run_id: "run-a" })],
    ["a not-found call", () => tool(tokContent.plaintext, "ship_run_result", { run_id: "run-b" })],
    ["an invalid call", () => tool(tokContent.plaintext, "ship_run_status", { run_id: "nope", extra: 1 })],
    ["a 401", () => tool(MASTER, "ship_run_status", { run_id: "run-a" })],
  ];
  for (const [label, run] of calls) {
    const res = await run();
    assert.ok(res.status === 200 || res.status === 401, `${label}: ${res.status}`);
    assert.equal(await configSnapshot(), before, `${label}: wrote to the runtime config`);
  }
  assert.equal(await runtime.config.get(requestKey("run-leak")), undefined, "no forge request was queued for the worker");
  assert.equal(await runtime.config.get(liveWatchKey("run-leak")), undefined, "no watch heartbeat was written");
});

test("the adapter is thin: the tools call the run-read services and build no view, redaction or audit of their own", async () => {
  const source = readFileSync(new URL("./mcp.server.ts", import.meta.url), "utf8");
  for (const service of ["runListResponse(", "runStatusResponse(", "runResultResponse("]) assert.ok(source.includes(service), `${service} is called`);
  // Nothing here reads a run itself, scrubs a string, walks a thread or writes an audit row.
  assert.doesNotMatch(source, /from "\.\/workspace|timeline\.js|redact\.js|thread-chain|live-view/, "no second implementation of a view or of the redaction");
  assert.doesNotMatch(source, /readAudit\.record|recordRead\(/, "the audit is the service's");
  assert.doesNotMatch(source, /runtime\.(store|loadMeta|listMeta)\b/, "no direct store read");
  // And the only route to it is the one file, through the handler.
  const routeSource = readFileSync(new URL("../routes/api/mcp.tsx", import.meta.url), "utf8");
  assert.match(routeSource, /handleMcp\(request\)/);
  assert.doesNotMatch(routeSource, /currentUser|requireRouteRole|readCappedBody|JSON\.parse/, "the route adds no gate and no parsing of its own");
});

// ── D. Strict validation and what leaves ─────────────────────────────────

test("unknown, null and mistyped arguments are -32602, and unknown tools and params fields too — HTTP 200, in band, and nothing is read", async () => {
  const before = await configSnapshot();
  const auditBefore = (await auditRows()).length;
  const cases: Array<[string, unknown, RegExp]> = [
    ["unknown argument", call("ship_run_status", { run_id: "run-a", verbose: true }), /unknown argument "verbose"/],
    ["a misspelled argument", call("ship_runs_list", { limt: 5 }), /unknown argument "limt"/],
    ["camelCase for the schema's snake_case", call("ship_run_status", { runId: "run-a" }), /unknown argument "runId"/],
    ["null", call("ship_runs_list", { limit: null }), /must not be null/],
    ["a string for an integer", call("ship_runs_list", { limit: "5" }), /must be an integer/],
    ["a float", call("ship_runs_list", { limit: 2.5 }), /must be an integer/],
    ["a boolean", call("ship_runs_list", { limit: true }), /must be an integer/],
    ["over the maximum", call("ship_runs_list", { limit: 101 }), /must be at most 100/],
    ["under the minimum", call("ship_runs_list", { limit: 0 }), /must be at least 1/],
    ["a number for a string", call("ship_run_status", { run_id: 7 }), /must be a string/],
    ["a malformed run id", call("ship_run_status", { run_id: "../etc/passwd" }), /does not match the required shape/],
    ["a run id with a control character", call("ship_run_status", { run_id: "run-a\n" }), /must be a single line/],
    ["a required argument absent", call("ship_run_status"), /requires "run_id"/],
    ["arguments not an object", rpc("tools/call", { name: "ship_run_status", arguments: "run-a" }), /arguments must be an object/],
    ["arguments null", rpc("tools/call", { name: "ship_run_status", arguments: null }), /arguments must be an object/],
    ["no tool name", rpc("tools/call", {}), /needs a tool name/],
    ["an empty tool name", rpc("tools/call", { name: "" }), /needs a tool name/],
    ["an unknown field in params", rpc("tools/call", { name: "ship_run_status", tool_name: "x" }), /unknown field "tool_name"/],
    ["positional params", rpc("tools/call", ["ship_run_status"]), /params must be an object/],
    ["null params", rpc("tools/list", null), /params must be an object/],
    ["an unknown tool", call("ship_approve", { run_id: "run-a" }), /unknown tool: ship_approve/],
    ["an unknown tool the token could not call anyway", call("teploy_deploy"), /unknown tool: teploy_deploy/],
  ];
  for (const [label, body, want] of cases) {
    const res = await send(request(body, bearer(tokContent.plaintext)));
    assert.equal(res.status, 200, `${label}: an in-band protocol error`);
    assert.equal(res.json.jsonrpc, "2.0", label);
    assert.equal(res.json.id, 1, `${label}: the id is echoed`);
    assert.equal(res.json.error.code, -32602, label);
    assert.match(res.json.error.message, want, label);
    assert.equal(res.json.result, undefined, label);
    assert.deepEqual(Object.keys(res.json.error).sort(), ["code", "message"], label);
  }
  // A tool that exists but the token cannot call is refused on the capability — before the arguments are judged.
  const refused = await tool(tokStatus.plaintext, "ship_run_result", { run_id: "not even an id", extra: 1 });
  assert.equal(resultOf(refused).text, "this tool needs the runs:content capability, which this token does not hold");
  // Nothing above reached a run.
  assert.equal((await auditRows()).length, auditBefore, "no audit row for a refused call");
  assert.equal(await configSnapshot(), before);
});

test("a batch is refused with 400 and -32600; so is a body that is not one well-formed request; a notification is 202", async () => {
  const cases: Array<[string, unknown, number, number]> = [
    ["a batch of one", [rpc("ping")], 400, -32600],
    ["a batch of two", [rpc("ping"), rpc("tools/list")], 400, -32600],
    ["an empty batch", [], 400, -32600],
    ["malformed JSON", "{not json", 400, -32700],
    ["empty", "", 400, -32700],
    ["two concatenated objects", '{"jsonrpc":"2.0","id":1,"method":"ping"}{"jsonrpc":"2.0","id":2,"method":"ping"}', 400, -32700],
    ["a bare string", '"ping"', 400, -32600],
    ["wrong jsonrpc", { jsonrpc: "1.0", id: 1, method: "ping" }, 400, -32600],
    ["no method", { jsonrpc: "2.0", id: 1 }, 400, -32600],
    ["a null id", { jsonrpc: "2.0", id: null, method: "ping" }, 400, -32600],
    ["an object id", { jsonrpc: "2.0", id: { a: 1 }, method: "ping" }, 400, -32600],
  ];
  for (const [label, body, status, code] of cases) {
    const res = await send(request(body, bearer(tokContent.plaintext)));
    assert.equal(res.status, status, `${label}: ${res.text}`);
    assert.equal(res.headers.get("content-type"), "application/json", label);
    assert.equal(res.json.jsonrpc, "2.0", label);
    assert.equal(res.json.error.code, code, label);
    assert.equal(res.json.result, undefined, label);
  }
  // The id is echoed when it could be read.
  assert.equal((await send(request({ jsonrpc: "1.0", id: 7, method: "ping" }, bearer(tokContent.plaintext)))).json.id, 7);
  // A notification gets the transport's 202 and no body — and still needs the token.
  const notification = await send(request({ jsonrpc: "2.0", method: "notifications/initialized" }, bearer(tokContent.plaintext)));
  assert.equal(notification.status, 202);
  assert.equal(notification.text, "");
  assert.equal((await send(request({ jsonrpc: "2.0", method: "notifications/initialized" }))).status, 401);
  // An unknown method is -32601, in band.
  const unknown = await send(request(rpc("resources/list"), bearer(tokContent.plaintext)));
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.error.code, -32601);
  assert.match(unknown.json.error.message, /method not found: resources\/list/);
});

test("the body is capped, and the content type is required: 413 and 415 before anything is parsed", async () => {
  const headers = bearer(tokContent.plaintext);
  // Control: a body just under the cap is read and answered. (ping ignores its params.)
  const under = JSON.stringify(rpc("ping", { pad: "x".repeat(MCP_BODY_LIMIT_BYTES - 200) }));
  assert.ok(under.length < MCP_BODY_LIMIT_BYTES);
  assert.equal((await send(request(under, headers))).status, 200, "under the cap: served");
  const over = await send(request("x".repeat(MCP_BODY_LIMIT_BYTES + 1), headers));
  assert.equal(over.status, 413);
  assert.deepEqual(over.json, { error: "request body too large" });
  // A body over the cap with no content-length, streamed: abandoned the moment it crosses.
  const stream = new Request("http://ship.internal/api/mcp", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(MCP_BODY_LIMIT_BYTES + 1)));
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
  assert.equal((await send(stream)).status, 413);
  // Auth precedes the body: a caller without a token is 401 whatever it sends, and nothing of the body is read.
  const big = await send(request(rpc("ping", { pad: "x".repeat(MCP_BODY_LIMIT_BYTES) })));
  assert.equal(big.status, 401, "auth precedes the body");
  for (const [label, contentType] of [["plain text", "text/plain"], ["a form", "application/x-www-form-urlencoded"], ["SSE", "text/event-stream"]] as const) {
    const res = await send(request(rpc("ping"), bearer(tokContent.plaintext, { "content-type": contentType })));
    assert.equal(res.status, 415, label);
    assert.deepEqual(res.json, { error: "content-type must be application/json" }, label);
  }
  // No content type at all (a byte body, since a string body makes the Request set one).
  const bare = new Request("http://ship.internal/api/mcp", { method: "POST", headers: bearer(tokContent.plaintext), body: new TextEncoder().encode(JSON.stringify(rpc("ping"))) });
  assert.equal(bare.headers.get("content-type"), null);
  const missing = await send(bare);
  assert.equal(missing.status, 415, "missing");
  assert.deepEqual(missing.json, { error: "content-type must be application/json" });
  assert.equal((await send(request(rpc("ping"), bearer(tokContent.plaintext, { "content-type": "application/json; charset=utf-8", accept: "application/json, text/event-stream" })))).status, 200, "the shape Claude Code sends");
});

test("nothing internal leaves: a store that throws is -32603 'internal error' with no detail; the server log has the reason", async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const broken = { ...runtime, loadMeta: async (): Promise<never> => { throw new Error("pgwire closed the connection at /var/lib/ship/pg (token abc123)"); } };
    for (const name of ["ship_run_status", "ship_run_result"]) {
      const res = await tool(tokContent.plaintext, name, { run_id: "run-a" }, { runtime: broken });
      assert.equal(res.status, 200, `${name}: in band`);
      assert.deepEqual(res.json, { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "internal error" } }, name);
      assert.equal(/pgwire|\/var\/lib|abc123/.test(res.text), false, `${name}: no internal text in the response`);
    }
    const listing = await tool(tokContent.plaintext, "ship_runs_list", undefined, { runtime: { ...runtime, listMeta: async (): Promise<never> => { throw new Error("disk on fire"); } } });
    assert.equal(listing.json.error.code, -32603);
    assert.equal(listing.text.includes("disk on fire"), false);
    assert.ok(logged.some((line) => /pgwire/.test(line)) && logged.some((line) => /disk on fire/.test(line)), `the operator's log has the reasons: ${JSON.stringify(logged)}`);
  } finally {
    console.error = original;
  }
  // A read whose audit row cannot be written is refused by the service, with its own sentence, and nothing is served.
  const unauditable = { ...runtime, readAudit: { record: async (): Promise<void> => { throw new Error("disk full"); } } as unknown as ShipRuntime["readAudit"] };
  const refused = resultOf(await tool(tokContent.plaintext, "ship_run_result", { run_id: "run-a2" }, { runtime: unauditable }));
  assert.equal(refused.isError, true);
  assert.equal(refused.text, "the read could not be recorded, so it was not served — try again");
  assert.equal(/AAA|A2A2|disk full/.test((await tool(tokContent.plaintext, "ship_run_result", { run_id: "run-a2" }, { runtime: unauditable })).text), false, "not served unaudited, and the store's reason is not the client's");
  // A 503 that is not the audit's is still the service's own fixed sentence, as an error result.
  const unavailable = await tool(tokContent.plaintext, "ship_runs_list", undefined, { runtime: { loadMeta: runtime.loadMeta.bind(runtime) } });
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.json.error, undefined);
  assert.deepEqual(unavailable.json.result, { content: [{ type: "text", text: "run listing is not available" }], isError: true });
});
