import { tokenMay } from "teploy-ship/runtime";

// dist/mcp-server.js is pure by construction (see src/mcp-server.ts) — the
// same direct-from-dist import the discovery and incident routes use.
import {
  MCP_BODY_LIMIT_BYTES,
  MCP_INSTRUCTIONS,
  MCP_SERVER_NAME,
  MCP_SUPPORTED_PROTOCOLS,
  MCP_TOOLS,
  RPC_INTERNAL_ERROR,
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  callParams,
  errorMessageOf,
  initializeVersion,
  mcpServerEnabled,
  negotiatedProtocol,
  objectParams,
  parseRpcRequest,
  rpcError,
  rpcResult,
  toolError,
  toolListing,
  toolNamed,
  toolText,
  validateToolArguments,
} from "../../../dist/mcp-server.js";
import type { McpToolSpec, RpcId, RpcResponse } from "../../../dist/mcp-server.js";
import { shipVersion } from "../../../dist/version.js";
import { runListResponse, runResultResponse, runStatusResponse } from "./run-read.server.js";
import type { RunReadDeps } from "./run-read.server.js";
import { scopedTokenPrincipal, tokenMatches } from "./session.server.js";
import type { Principal, ScopedTokenDeps } from "./session.server.js";
import { shipRuntime } from "./store.server.js";
import { BodyTooLarge, readCappedBody } from "./webhook.server.js";

/**
 * Ship's inbound MCP server (lane 1.3b): `POST /api/mcp`, JSON-RPC 2.0 over
 * the Streamable HTTP transport, stateless. The protocol half — the framing,
 * the tools' schemas, the strict argument validation, the flag — is
 * src/mcp-server.ts; this file is the HTTP half: who may call, where from,
 * how much they may send, and the tools as thin adapters over the run-read
 * services the JSON endpoints call.
 *
 * ## One product service, three doors
 *
 * `ship_runs_list`, `ship_run_status` and `ship_run_result` call
 * `runListResponse`, `runStatusResponse` and `runResultResponse` — the exact
 * functions behind `GET /api/runs`, `/api/runs/<id>` and
 * `/api/runs/<id>/result` — and hand the caller their body as text. Nothing
 * about a view, a permission or a redaction is decided twice: the same
 * `mayViewRun` (a run outside the allowlist is "not found", the same as an
 * unknown run), the same `scrubDeep` at the boundary, the same read-audit
 * rows before anything is served, the same rule that a token's read causes
 * no write. A change to a view in run-read.server.ts is a change here, and
 * nowhere else.
 *
 * ## Who may call
 *
 * A scoped API token, presented as a bearer, and nothing else. The master
 * `SHIP_WEB_TOKEN` is refused by name and a session cookie is never read:
 * this endpoint exists so an agent can be given a bounded credential, and
 * the master credential must never be the one it is handed. The token is
 * verified against the store on every request, so a revocation or an expiry
 * takes effect on the next call with nothing to restart.
 *
 * ## Where from
 *
 * A browser that sends an `Origin` must be on the origin the operator
 * configured (`SHIP_PUBLIC_URL`, or `SHIP_DASHBOARD_URL`) — compared as a
 * full origin, scheme and port included, and never against the request's
 * own Host. A Host-equals-Origin check is what DNS rebinding defeats: the
 * attacker's page names a host that resolves to this server, so its Origin
 * and the Host it sends agree. Off the configured origin, a loopback origin
 * is accepted only where `NODE_ENV` is not `production` (the container image
 * sets it), so a browser-based client works against a laptop dev server and
 * a production container answers only its own origin.
 *
 * ## Why the layout's gate does not apply
 *
 * The route is exempt from the layout middleware's session gate by exact
 * path (routes/_layout.tsx), like the HMAC-authenticated intake routes: the
 * middleware would refuse a token's POST as a viewer's mutation, and its CSRF
 * check is the Host-equals-Origin rule this endpoint must not use. Every
 * gate the middleware would have applied is applied here, more strictly.
 *
 * ## What leaves
 *
 * Fixed sentences. A store that fails is the server log's to say; the client
 * gets "internal error" and the code -32603.
 */

export interface McpDeps {
  env?: NodeJS.ProcessEnv;
  /** The runtime the tools read. Defaults to the configured store. */
  runtime?: RunReadDeps["runtime"];
  /** Test seam: the token store and clock a bearer is verified against. Defaults to the configured store. */
  tokens?: ScopedTokenDeps;
  /** Test seam: the clock the read-audit rows are stamped with. */
  now?: () => number;
}

const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store" } as const;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

/** A plain 404 while the flag is off. Its body differs from the framework's unknown-path problem document, so a prober can tell this build has the route; it cannot tell whether the route is armed beyond that it answers nothing. */
function notFound(): Response {
  return json(404, { title: "not found" });
}

function methodNotAllowed(): Response {
  return json(405, { error: "the MCP endpoint accepts POST only" }, { allow: "POST" });
}

function unauthorized(): Response {
  return json(401, { error: "a scoped API token is required: send Authorization: Bearer tps_… (the master token and sessions are not accepted)" }, { "www-authenticate": 'Bearer realm="teploy-ship"' });
}

/** A JSON-RPC answer: 200 for everything the protocol reports in-band. */
function rpc(response: RpcResponse): Response {
  return json(200, response);
}

/**
 * Handle one request to the MCP endpoint. The order is the policy: the flag,
 * then the method, the transport's version, where it came from, who it is,
 * what it sent — and only then is the body read. Each refusal is answered
 * before the next thing is looked at, and nothing about a run is touched
 * until all of them have passed.
 */
export async function handleMcp(request: Request, deps: McpDeps = {}): Promise<Response> {
  const env = deps.env ?? process.env;
  if (!mcpServerEnabled(env)) return notFound();
  if (request.method.toUpperCase() !== "POST") return methodNotAllowed();

  // The transport's version header: optional on the first request, and a
  // present unknown version is a transport error rather than a silent answer
  // in a version the client did not ask for.
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && version.trim() !== "" && !MCP_SUPPORTED_PROTOCOLS.includes(version.trim())) return json(400, { error: "unsupported MCP protocol version" });

  const origin = request.headers.get("origin");
  if (origin !== null && origin.trim() !== "" && !originAllowed(origin, env)) return json(403, { error: "cross-origin request refused" });

  const principal = await scopedCaller(request, deps);
  if (principal === null) return unauthorized();

  const media = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (media !== "application/json") return json(415, { error: "content-type must be application/json" });

  let body: string;
  try {
    body = await readCappedBody(request, MCP_BODY_LIMIT_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLarge) return json(413, { error: "request body too large" });
    throw error;
  }

  const parsed = parseRpcRequest(body);
  if (parsed.kind === "refused") return json(parsed.status, parsed.response);
  if (parsed.kind === "notification") return new Response(null, { status: 202 });
  const { id, method, params } = parsed;

  if (method === "initialize") {
    const object = objectParams(params);
    if (!object.ok) return rpc(rpcError(id, RPC_INVALID_PARAMS, object.message));
    const requested = initializeVersion(object.value);
    if (!requested.ok) return rpc(rpcError(id, RPC_INVALID_PARAMS, requested.message));
    return rpc(
      rpcResult(id, {
        protocolVersion: negotiatedProtocol(requested.value),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, version: shipVersion(env) },
        instructions: MCP_INSTRUCTIONS,
      }),
    );
  }
  if (method === "ping") return rpc(rpcResult(id, {}));
  if (method === "tools/list") {
    const object = objectParams(params);
    if (!object.ok) return rpc(rpcError(id, RPC_INVALID_PARAMS, object.message));
    return rpc(rpcResult(id, { tools: visibleTools(principal).map(toolListing) }));
  }
  if (method === "tools/call") return callTool(id, params, principal, deps);
  return rpc(rpcError(id, RPC_METHOD_NOT_FOUND, `method not found: ${method.slice(0, 80)}`));
}

// ── Who ──────────────────────────────────────────────────────────────────

/**
 * The principal behind the request's bearer, or null. Only a scoped API
 * token counts: the master credential is refused by name before anything
 * else is consulted — whatever it happens to look like — and no cookie is
 * ever read, so a signed-in person is as nobody here as an anonymous caller.
 */
async function scopedCaller(request: Request, deps: McpDeps): Promise<Principal | null> {
  const auth = request.headers.get("authorization");
  if (auth === null || !/^bearer /i.test(auth)) return null;
  const presented = auth.slice(7).trim();
  if (tokenMatches(presented)) return null;
  return scopedTokenPrincipal(presented, deps.tokens);
}

/** The tools this token may see and call. The listing and the call share it, so the two cannot disagree. */
export function visibleTools(principal: Pick<Principal, "token">): McpToolSpec[] {
  if (principal.token === undefined) return [];
  return MCP_TOOLS.filter((tool) => tokenMay(principal.token!, tool.capability));
}

// ── Where from ───────────────────────────────────────────────────────────

/** `scheme://host:port`, lower-cased, the default port made explicit. Null for anything that is not a bare http(s) origin. */
function originKey(url: URL): string | null {
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "" || url.username !== "" || url.password !== "") return null;
  const port = url.port === "" ? (url.protocol === "https:" ? "443" : "80") : url.port;
  return `${url.protocol}//${url.hostname.toLowerCase()}:${port}`;
}

/** An `Origin` header's value. A serialized origin is scheme, host and port and nothing else. */
function requestOriginKey(origin: string): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") return null;
  return originKey(url);
}

/** The origin of a URL an operator configured. The path is no part of an origin. */
function configuredOriginKey(configured: string): string | null {
  try {
    return originKey(new URL(configured.trim()));
  } catch {
    return null;
  }
}

/** `localhost`, an IPv4 loopback address, or `[::1]` — a host that can only be this machine. */
function isLoopback(key: string): boolean {
  const host = new URL(key).hostname;
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * May a request that carries this `Origin` call the endpoint?
 *
 * The configured public origin, compared whole; or, off production, a
 * loopback origin. Never the request's own Host: under DNS rebinding the
 * attacker chooses it, so `Origin == Host` is the attack's shape, not a
 * proof of same-origin.
 */
export function originAllowed(origin: string, env: NodeJS.ProcessEnv): boolean {
  const key = requestOriginKey(origin);
  if (key === null) return false;
  for (const configured of [env.SHIP_PUBLIC_URL, env.SHIP_DASHBOARD_URL]) {
    if (configured !== undefined && configured.trim() !== "" && configuredOriginKey(configured) === key) return true;
  }
  return env.NODE_ENV !== "production" && isLoopback(key);
}

// ── The tools ────────────────────────────────────────────────────────────

async function callTool(id: RpcId, params: unknown, principal: Principal, deps: McpDeps): Promise<Response> {
  const object = objectParams(params);
  if (!object.ok) return rpc(rpcError(id, RPC_INVALID_PARAMS, object.message));
  const call = callParams(object.value);
  if (!call.ok) return rpc(rpcError(id, RPC_INVALID_PARAMS, call.message));
  const tool = toolNamed(call.value.name);
  if (tool === undefined) return rpc(rpcError(id, RPC_INVALID_PARAMS, `unknown tool: ${call.value.name.slice(0, 80)}`));
  // The same question the listing asked, asked again here: a tool is called
  // only under the capability it is listed under, and the refusal names it —
  // before any run is looked for, so it is the same for a run the token may
  // read and one it may not.
  if (principal.token === undefined || !tokenMay(principal.token, tool.capability)) {
    return rpc(rpcResult(id, toolError(`this tool needs the ${tool.capability} capability, which this token does not hold`)));
  }
  const problem = validateToolArguments(tool, call.value.args);
  if (problem !== null) return rpc(rpcError(id, RPC_INVALID_PARAMS, problem));
  // Validated: an object with exactly the schema's keys, absent being empty.
  const args = (call.value.args ?? {}) as Record<string, unknown>;

  let served: Response;
  try {
    served = await read(tool, principal, args, deps);
  } catch (error) {
    // The reason is the operator's to read. The client gets the code.
    console.error(`[mcp] ${tool.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    return rpc(rpcError(id, RPC_INTERNAL_ERROR, "internal error"));
  }
  return toolAnswer(id, tool, served);
}

/** The tool's read, through the one service the JSON endpoint goes through. */
async function read(tool: McpToolSpec, principal: Principal, args: Record<string, unknown>, deps: McpDeps): Promise<Response> {
  const readDeps: RunReadDeps = { runtime: deps.runtime ?? (await shipRuntime()), ...(deps.now !== undefined ? { now: deps.now } : {}) };
  switch (tool.name) {
    case "ship_runs_list": {
      const query = new URLSearchParams();
      if (typeof args.limit === "number") query.set("limit", String(args.limit));
      if (typeof args.repo === "string" && args.repo.trim() !== "") query.set("repo", args.repo.trim());
      return runListResponse(readDeps, principal, query);
    }
    case "ship_run_status":
      return runStatusResponse(readDeps, principal, String(args.run_id));
    case "ship_run_result":
      return runResultResponse(readDeps, principal, String(args.run_id));
    default:
      // MCP_TOOLS is closed; a name here without an adapter is a programming error, and fails closed.
      throw new Error(`no adapter for tool ${tool.name}`);
  }
}

/**
 * The service's `Response` as a tool result. A served read is its body, as
 * text, untouched — it was serialised once, through the one door, with the
 * redaction a token's content gets. A refusal (404, 400, the audit's 503)
 * is an error result carrying the service's own sentence, which is written
 * for the caller already. Anything else is internal, and says so and no
 * more.
 */
async function toolAnswer(id: RpcId, tool: McpToolSpec, served: Response): Promise<Response> {
  const text = await served.text();
  if (served.status === 200) return rpc(rpcResult(id, toolText(text)));
  if (served.status >= 500 && served.status !== 503) {
    console.error(`[mcp] ${tool.name} answered ${served.status}`);
    return rpc(rpcError(id, RPC_INTERNAL_ERROR, "internal error"));
  }
  return rpc(rpcResult(id, toolError(errorMessageOf(text, "the read was refused"))));
}
