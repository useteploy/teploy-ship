#!/usr/bin/env node
// Live check of the inbound MCP server (lane 1.3b) against the BUILT web app,
// on an isolated state dir: no credentials, no worker, no store but the file
// store, nothing reachable off this machine.
//
//   cd web && pnpm run build && cd ..
//   node scripts/smoke-inbound-mcp.mjs [port]
//
// It starts `pnpm run preview` in web/ — the prebuilt server bundle, the code
// the container runs — TWICE: once with SHIP_MCP_SERVER off and once on,
// seeds runs in two repositories, mints tokens over the real HTTP surface,
// and drives POST /api/mcp with the wire shape a static-header MCP client
// sends (initialize, notifications/initialized, tools/list, tools/call). It
// asserts every acceptance line of the lane through the server, the router
// and the layout middleware as wired. The unit suites pin the same behaviour
// at the function and handler seams; this is the proof that the exemption,
// the route and the handler meet.
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "web");
const PORT = Number(process.argv[2] ?? 47616);
const HOST = "127.0.0.1";
const BASE = `http://${HOST}:${PORT}`;
const MASTER = "smoke-mcp-master-token-0123456789abcdef";
const PUBLIC = "https://ship.example.com";
const AT = "2026-11-30T12:00:00.000Z";
const A = "https://github.com/acme/api.git";
const B = "https://github.com/other/api.git";
/** A provider-token shape the pattern rules know. */
const PRINTED = "sk-abcdefghijklmnopqrstuvwx";
/** Everything a content read must never hand a scoped token verbatim. */
const LEAKS = [PRINTED, MASTER];
const CONFIG_FILE = "runtime-config.json";
const MCP = "/api/mcp";

if (!existsSync(join(WEB, "dist", "server", "start", "entry.js"))) {
  console.error("web/dist is missing — run `pnpm run build` in web/ first");
  process.exit(2);
}

const state = mkdtempSync(join(tmpdir(), "ship-inbound-mcp-smoke-"));
mkdirSync(join(state, "runs"), { recursive: true });

/** A run in the shape the worker records, its log holding a printed secret where the content view reads. */
function seedRun(runId, reference, marker, seconds, { parentRunId } = {}) {
  const slug = reference.replace(/\.git$/, "").split("/").slice(-2).join("/").toLowerCase();
  const updatedAt = new Date(Date.parse(AT) + seconds * 1000).toISOString();
  const input = { task: `${marker} TASK about ${PRINTED}`, userMessage: `${marker} TASK`, mode: "scan", repo: reference, ...(parentRunId ? { parentRunId } : {}) };
  const events = [
    { v: 1, seq: 0, type: "run-started", at: AT, data: { workflow: "ship", input } },
    { v: 1, seq: 1, type: "step-completed", name: "repo-setup", at: AT, data: { result: { branch: `ship/${runId}`, base: "main", headSha: "a".repeat(40) } } },
    { v: 1, seq: 2, type: "step-completed", name: "turn-0-exec", at: AT, data: { result: { exitCode: 0, stdout: `${marker} OUTPUT\nSHIP_WEB_TOKEN=${MASTER}\n`, stderr: "" } } },
    { v: 1, seq: 3, type: "step-completed", name: "turn-0-think", at: AT, data: { result: { text: `${marker} THINKING` } } },
    { v: 1, seq: 4, type: "run-completed", at: AT, data: { output: { summary: `${marker} SUMMARY`, status: "finished", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } } },
  ];
  writeFileSync(join(state, "runs", `${runId}.events.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(join(state, "runs", `${runId}.meta.json`), JSON.stringify({ runId, task: `${marker} TASK`, status: "completed", model: "zai/glm-5.3", createdAt: AT, updatedAt, repo: slug }));
}
seedRun("smoke-a", A, "AAA", 0);
seedRun("smoke-child", A, "CHILD", 1, { parentRunId: "smoke-a" });
seedRun("smoke-b", B, "BBB", 2);
/** The repo-A runs, newest first. */
const ACME_NEWEST_FIRST = ["smoke-child", "smoke-a"];

let failures = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "ok   " : "FAIL "} ${label}${ok || !detail ? "" : ` — ${detail}`}`);
  if (!ok) failures += 1;
}

async function call(method, path, { bearer, body, headers = {} } = {}) {
  const h = { ...headers };
  if (bearer) h.authorization = `Bearer ${bearer}`;
  let payload;
  if (body !== undefined) {
    h["content-type"] ??= "application/json";
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }
  const response = await fetch(`${BASE}${path}`, { method, headers: h, body: payload, redirect: "manual" });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, text, headers: response.headers, json };
}

/** One JSON-RPC request the way a Streamable-HTTP client sends it: JSON in, a static bearer, both accepts named. */
const rpc = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
const toolCall = (name, args) => rpc("tools/call", { name, ...(args !== undefined ? { arguments: args } : {}) });
async function mcp(bearer, body, headers = {}) {
  return call("POST", MCP, { bearer, body, headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...headers } });
}
/** A tool result's text and isError; `error` is set when the answer is not a tool result. */
function toolResult(response) {
  const result = response.json?.result;
  if (response.status !== 200 || !result || !Array.isArray(result.content)) return { error: response.text.slice(0, 200) };
  return { text: result.content[0]?.text, isError: result.isError === true, error: undefined };
}

/** A request with a header fetch will not send as asked: a chosen Host, for the DNS-rebinding shape. */
function rawRequest({ method, path, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port: PORT, method, path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const configSnapshot = () => (existsSync(join(state, CONFIG_FILE)) ? readFileSync(join(state, CONFIG_FILE), "utf8") : "(absent)");
const auditRows = () =>
  existsSync(join(state, "read-audit.jsonl")) ? readFileSync(join(state, "read-audit.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
/** `${runId}:${view}` for one token's rows, counted — a multiset, since a list writes many. */
function rowsFor(tokenId) {
  const counts = new Map();
  for (const row of auditRows()) {
    if (row.tokenId !== tokenId) continue;
    const key = `${row.runId}:${row.view}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
/** The rows that appeared between two snapshots. */
function added(before, after) {
  const out = [];
  for (const [key, count] of after) for (let n = count - (before.get(key) ?? 0); n > 0; n--) out.push(key);
  return out.sort();
}

async function startServer(extraEnv) {
  const server = spawn("pnpm", ["run", "preview"], {
    cwd: WEB,
    env: { ...process.env, SHIP_WEB_PORT: String(PORT), SHIP_WEB_TOKEN: MASTER, SHIP_STORE: "file", TEPLOY_SHIP_STATE: state, SHIP_WEB_HOST: HOST, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (chunk) => { log += String(chunk); });
  server.stderr.on("data", (chunk) => { log += String(chunk); });
  const exited = new Promise((resolve) => server.once("exit", resolve));
  let up = false;
  for (let attempt = 0; attempt < 300 && !up; attempt++) {
    try { up = (await fetch(`${BASE}/health`)).ok; } catch { /* not listening yet */ }
    if (!up) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const stop = async () => {
    server.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 35_000))]);
    if (server.exitCode === null) server.kill("SIGKILL");
  };
  return { up, stop, log: () => log };
}

const mint = async (name, capabilities) => (await call("POST", "/api/tokens", { bearer: MASTER, body: { name, capabilities, repos: ["acme/api"] } })).json?.plaintext ?? "";
/** GET /api/tokens lists `{ token, state, reads? }` rows (tokens.server.ts listTokens). */
const listedTokens = async () => (await call("GET", "/api/tokens", { bearer: MASTER })).json?.tokens ?? [];
const tokenIdNamed = async (name) => (await listedTokens()).find((row) => row.token?.name === name)?.token?.id;
const tokenIds = async () => new Set((await listedTokens()).map((row) => row.token?.id));

/** Minted in phase 1; the plaintexts live in the store, so they survive the restart between phases. */
let statusToken = "";
let contentToken = "";

try {
  // ── Phase 1: the flag is off ─────────────────────────────────────────
  let server = await startServer({ SHIP_DISCOVERY: "on", SHIP_PUBLIC_URL: PUBLIC });
  try {
    check("phase 1: the built server comes up with SHIP_MCP_SERVER unset", server.up, server.log().slice(-300));
    statusToken = await mint("smoke-status", ["runs:status"]);
    contentToken = await mint("smoke-content", ["runs:content"]);
    check("phase 1: tokens mint over the real surface (tps_ plaintexts)", /^tps_/.test(statusToken) && /^tps_/.test(contentToken));

    const off = [await mcp(statusToken, rpc("ping")), await mcp(MASTER, rpc("ping")), await mcp(undefined, rpc("ping"))];
    check("flag off: POST /api/mcp is 404 for a scoped token, the master token and nobody", off.every((r) => r.status === 404), off.map((r) => r.status).join());
    const get = await call("GET", MCP, { bearer: statusToken });
    check("flag off: GET /api/mcp is 404 too, the answer an unknown path gets", get.status === 404);
    const doc = await call("GET", "/.well-known/teploy.json");
    check("flag off: the discovery document is served and does not advertise mcp", doc.status === 200 && Array.isArray(doc.json?.capabilities) && !doc.json.capabilities.includes("mcp"), doc.text.slice(0, 200));
  } finally {
    await server.stop();
  }

  // ── Phase 2: the flag is on ──────────────────────────────────────────
  server = await startServer({ SHIP_DISCOVERY: "on", SHIP_PUBLIC_URL: PUBLIC, SHIP_MCP_SERVER: "on" });
  try {
    check("phase 2: the built server comes up with SHIP_MCP_SERVER=on", server.up, server.log().slice(-300));
    check("the minted tokens still authenticate after the restart", (await mcp(contentToken, rpc("ping"))).status === 200 && (await mcp(statusToken, rpc("ping"))).status === 200);

    const doc = await call("GET", "/.well-known/teploy.json");
    check("flag on: the discovery document advertises mcp", doc.status === 200 && doc.json?.capabilities?.includes("mcp"), doc.text.slice(0, 200));

    // ── A. The endpoint ────────────────────────────────────────────────
    const get = await call("GET", MCP, { bearer: contentToken, headers: { accept: "text/event-stream" } });
    check("GET /api/mcp is 405 with Allow: POST — no server push, no stream", get.status === 405 && get.headers.get("allow") === "POST", `${get.status} ${get.text.slice(0, 80)}`);
    check("DELETE /api/mcp is 405 — there is no session to close", (await call("DELETE", MCP, { bearer: contentToken })).status === 405);

    // ── B. Who ─────────────────────────────────────────────────────────
    const ping = rpc("ping");
    check("the master token is 401", (await mcp(MASTER, ping)).status === 401);
    check("nobody is 401", (await mcp(undefined, ping)).status === 401);
    const login = await call("POST", "/login", { headers: { "content-type": "application/x-www-form-urlencoded" }, body: `username=token&password=${encodeURIComponent(MASTER)}` });
    const cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    check("control: an admin session signs in with the master token", cookie.includes("ship_session="), `${login.status}`);
    const withSession = await call("POST", MCP, { headers: { cookie, "content-type": "application/json", accept: "application/json" }, body: ping });
    check("a session cookie is 401 — the dashboard's own sign-in is nobody here", withSession.status === 401 && !withSession.text.includes(MASTER), `${withSession.status} ${withSession.text.slice(0, 120)}`);
    check("a 401 carries WWW-Authenticate: Bearer", /Bearer/.test((await mcp(MASTER, ping)).headers.get("www-authenticate") ?? ""));

    // ── B. Where from (Host is the internal address throughout) ────────
    check("Origin on the configured public origin passes, though Host is the internal address", (await mcp(contentToken, ping, { origin: PUBLIC })).status === 200);
    check("Origin elsewhere is 403 — before any token is read", (await mcp(contentToken, ping, { origin: "https://attacker.example" })).status === 403 && (await mcp(undefined, ping, { origin: "https://attacker.example" })).status === 403);
    check("Origin: null is 403", (await mcp(contentToken, ping, { origin: "null" })).status === 403);
    for (const port of [7460, PORT]) {
      const rebinding = await rawRequest({ method: "POST", path: MCP, headers: { host: `attacker.example:${port}`, origin: `http://attacker.example:${port}`, authorization: `Bearer ${contentToken}`, "content-type": "application/json" }, body: JSON.stringify(toolCall("ship_run_result", { run_id: "smoke-a" })) });
      check(`Origin == Host == attacker (the DNS-rebinding shape, port ${port}) is 403`, rebinding.status === 403, `${rebinding.status} ${rebinding.text.slice(0, 120)}`);
    }

    // ── The transport ──────────────────────────────────────────────────
    check("an unknown MCP-Protocol-Version is 400", (await mcp(contentToken, ping, { "mcp-protocol-version": "1999-01-01" })).status === 400);
    const init = await mcp(contentToken, rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "smoke" } }));
    check("initialize answers the client's protocol version, the tools capability and the server's name", init.status === 200 && init.json?.result?.protocolVersion === "2025-06-18" && init.json?.result?.capabilities?.tools && init.json?.result?.serverInfo?.name === "teploy-ship", init.text.slice(0, 300));
    const initialized = await mcp(contentToken, { jsonrpc: "2.0", method: "notifications/initialized" });
    check("notifications/initialized is 202 with no body", initialized.status === 202 && initialized.text === "");
    const pong = await mcp(contentToken, ping);
    check("ping answers an empty result, with the id echoed", pong.status === 200 && JSON.stringify(pong.json) === JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), pong.text.slice(0, 120));

    // ── C. The tools ───────────────────────────────────────────────────
    const statusList = (await mcp(statusToken, rpc("tools/list"))).json?.result?.tools?.map((t) => t.name) ?? [];
    const contentList = (await mcp(contentToken, rpc("tools/list"))).json?.result?.tools?.map((t) => t.name) ?? [];
    check("tools/list for a status-only token: two tools, and ship_run_result is not among them", JSON.stringify(statusList) === JSON.stringify(["ship_runs_list", "ship_run_status"]), JSON.stringify(statusList));
    check("tools/list for a runs:content token: three tools", JSON.stringify(contentList) === JSON.stringify(["ship_runs_list", "ship_run_status", "ship_run_result"]), JSON.stringify(contentList));

    const list = toolResult(await mcp(statusToken, toolCall("ship_runs_list")));
    const jsonList = await call("GET", "/api/runs", { bearer: statusToken });
    const listed = list.error ? [] : JSON.parse(list.text).runs.map((r) => r.runId);
    check("ship_runs_list is GET /api/runs, byte for byte: the allowlisted repository only, newest first", !list.error && list.text === jsonList.text && JSON.stringify(listed) === JSON.stringify(ACME_NEWEST_FIRST), (list.error ?? list.text).slice(0, 200));
    check("the list never names or counts the other repository's run", !/smoke-b|BBB|other\/api/.test(list.text ?? "") && (list.error ? 0 : JSON.parse(list.text).total) === ACME_NEWEST_FIRST.length);

    const status = toolResult(await mcp(statusToken, toolCall("ship_run_status", { run_id: "smoke-a" })));
    const jsonStatus = await call("GET", "/api/runs/smoke-a", { bearer: statusToken });
    check("ship_run_status is GET /api/runs/<id>, byte for byte", !status.error && status.text === jsonStatus.text && JSON.parse(status.text).runId === "smoke-a", (status.error ?? status.text).slice(0, 200));
    check("the status carries no content field and no run text (asserted on the serialized response)", !/"(task|summary|conversation|diffs|timeline|steps|ancestors|message)"/.test(status.text ?? "") && !/TASK|THINKING|SUMMARY|OUTPUT|sk-|smoke-mcp-master/.test(status.text ?? ""), (status.text ?? "").slice(0, 200));

    const result = toolResult(await mcp(contentToken, toolCall("ship_run_result", { run_id: "smoke-child" })));
    const jsonResult = await call("GET", "/api/runs/smoke-child/result", { bearer: contentToken });
    check("ship_run_result is GET /api/runs/<id>/result, byte for byte — the content view, with the thread's parent", !result.error && result.text === jsonResult.text && /CHILD TASK about sk-\[redacted\]/.test(result.text) && JSON.parse(result.text).content.ancestors[0]?.runId === "smoke-a", (result.error ?? result.text).slice(0, 200));
    check("and nothing a tool printed verbatim: no provider token, no master credential", !LEAKS.some((leak) => (result.text ?? "").includes(leak)));

    let parity = true;
    for (const name of ["ship_run_status", "ship_run_result"]) {
      const hidden = toolResult(await mcp(contentToken, toolCall(name, { run_id: "smoke-b" })));
      const unknown = toolResult(await mcp(contentToken, toolCall(name, { run_id: "run-nope" })));
      if (hidden.isError !== true || hidden.text?.split("smoke-b").join("x") !== unknown.text?.split("run-nope").join("x")) parity = false;
    }
    check("a repo-A token gets the unknown run's not-found for the repo-B run, on both tools", parity);
    const refusedOwn = toolResult(await mcp(statusToken, toolCall("ship_run_result", { run_id: "smoke-a" })));
    const refusedOther = toolResult(await mcp(statusToken, toolCall("ship_run_result", { run_id: "smoke-b" })));
    check("a status-only token is refused ship_run_result on call, naming the capability — the same for a run it may read and one it may not", refusedOwn.isError && refusedOwn.text === refusedOther.text && /runs:content/.test(refusedOwn.text), JSON.stringify([refusedOwn, refusedOther]).slice(0, 300));

    // ── Audit parity, with a dedicated token so its rows are exactly its reads.
    const parityToken = await mint("smoke-parity", ["runs:content"]);
    const parityId = await tokenIdNamed("smoke-parity");
    let auditParity = true;
    // `added` sorts, so each expectation is in sorted order too.
    const pairs = [
      [() => mcp(parityToken, toolCall("ship_run_status", { run_id: "smoke-a" })), () => call("GET", "/api/runs/smoke-a", { bearer: parityToken }), ["smoke-a:status"]],
      [() => mcp(parityToken, toolCall("ship_run_result", { run_id: "smoke-child" })), () => call("GET", "/api/runs/smoke-child/result", { bearer: parityToken }), ["smoke-a:content", "smoke-child:content"]],
      [() => mcp(parityToken, toolCall("ship_runs_list", { limit: 1 })), () => call("GET", "/api/runs?limit=1", { bearer: parityToken }), ["smoke-child:status"]],
    ];
    for (const [viaMcp, viaJson, expected] of pairs) {
      const before = rowsFor(parityId);
      if ((await viaMcp()).status !== 200) auditParity = false;
      const afterMcp = rowsFor(parityId);
      if ((await viaJson()).status !== 200) auditParity = false;
      const afterJson = rowsFor(parityId);
      const mcpRows = added(before, afterMcp);
      const jsonRows = added(afterMcp, afterJson);
      if (JSON.stringify(mcpRows) !== JSON.stringify(expected) || JSON.stringify(mcpRows) !== JSON.stringify(jsonRows)) auditParity = false;
    }
    check("every answered call leaves the same read-audit rows as the JSON endpoint: list, status, and a result with its ancestor", auditParity, JSON.stringify([...rowsFor(parityId)]));

    // ── No writes.
    const configBefore = configSnapshot();
    for (const [name, args] of [["ship_runs_list"], ["ship_run_status", { run_id: "smoke-a" }], ["ship_run_result", { run_id: "smoke-child" }]]) await mcp(parityToken, toolCall(name, args));
    for (const method of ["tools/list", "initialize", "ping"]) await mcp(parityToken, rpc(method));
    check("the runtime config is byte for byte unchanged after every call — no forge request, no watch heartbeat", configSnapshot() === configBefore);

    // ── D. Strictness ──────────────────────────────────────────────────
    const batch = await mcp(contentToken, [rpc("ping"), rpc("tools/list")]);
    check("a JSON-RPC batch is refused: 400, -32600", batch.status === 400 && batch.json?.error?.code === -32600, batch.text.slice(0, 120));
    const badArgs = await mcp(contentToken, toolCall("ship_run_status", { run_id: "smoke-a", verbose: true }));
    check("an unknown argument is -32602, in band", badArgs.status === 200 && badArgs.json?.error?.code === -32602 && /unknown argument "verbose"/.test(badArgs.json?.error?.message ?? ""), badArgs.text.slice(0, 160));
    const mistyped = await mcp(contentToken, toolCall("ship_runs_list", { limit: "5" }));
    check("a mistyped argument is -32602", mistyped.status === 200 && mistyped.json?.error?.code === -32602);
    check("a body over the cap is 413", (await mcp(contentToken, "x".repeat(70 * 1024))).status === 413);
    check("a non-JSON content type is 415", (await call("POST", MCP, { bearer: contentToken, headers: { "content-type": "application/x-www-form-urlencoded" }, body: "jsonrpc=2.0" })).status === 415);
    check("a malformed body is 400, -32700", (await mcp(contentToken, "{not json")).status === 400);

    // ── Revocation.
    check("the content token works right up to its revocation", (await mcp(contentToken, toolCall("ship_run_status", { run_id: "smoke-a" }))).status === 200);
    check("revoking answers 200", (await call("POST", `/api/tokens/${await tokenIdNamed("smoke-content")}/revoke`, { bearer: MASTER })).status === 200);
    check("a revoked token is 401 on its very next call — tools/call, tools/list and initialize alike", (await mcp(contentToken, toolCall("ship_run_status", { run_id: "smoke-a" }))).status === 401 && (await mcp(contentToken, rpc("tools/list"))).status === 401 && (await mcp(contentToken, rpc("initialize"))).status === 401);
    check("the status token still works", (await mcp(statusToken, rpc("tools/list"))).status === 200);

    // ── What is at rest, and what the server said ──────────────────────
    const rows = auditRows();
    const ids = await tokenIds();
    check("every audit row names a minted token, a run it may read, and a view", rows.length > 0 && rows.every((row) => ids.has(row.tokenId) && row.runId !== "smoke-b" && row.runId !== "run-nope" && (row.view === "status" || row.view === "content")), `${rows.length} rows`);
    const log = server.log();
    check("the server log holds no token plaintext, no master credential and no run text", !log.includes("tps_") && !LEAKS.some((leak) => log.includes(leak)) && !/TASK about/.test(log));
  } finally {
    await server.stop();
  }
} finally {
  rmSync(state, { recursive: true, force: true });
}

console.log(failures === 0 ? "\ninbound-mcp smoke passed" : `\ninbound-mcp smoke FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
