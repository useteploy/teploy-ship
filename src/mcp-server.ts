import type { TokenCapability } from "./api-tokens.js";

/**
 * Inbound MCP (lane 1.3b): the protocol half of Ship's MCP server, pure on
 * purpose — no env read at module level, no node imports — so the web route
 * imports it from dist/ the way it imports discovery.js, and the same tests
 * run in the root suite. The HTTP half (the Origin rule, scoped-token auth,
 * the body cap, and the tools as thin adapters over the run-read services)
 * is web/src/lib/mcp.server.ts.
 *
 * JSON-RPC 2.0 over the Streamable HTTP transport (MCP 2025-11-25),
 * request/response only: stateless, no sessions, no server push, GET is 405.
 * Hand-rolled like Dash's and Observe's servers — the surface is four
 * methods (initialize, ping, tools/list, tools/call), and a dependency-free
 * server is one fewer supply-chain input on a credential-bearing endpoint.
 *
 * Three rules, each pinned by a test in mcp-server.test.ts:
 *
 *   - One request per POST. A batch (a JSON array) is refused; so is a body
 *     that is not exactly one JSON-RPC request object.
 *   - Arguments are strict. Unknown, null or mistyped arguments are invalid
 *     params (-32602), never ignored: a tool that silently dropped a
 *     misspelled `limit` would answer a question the caller did not ask.
 *   - Nothing internal leaves. A refused request carries a fixed sentence;
 *     the reason a store failed is the server log's, not the client's.
 */

/** The one path the MCP server answers. Part of the family contract (Dash and Observe serve the same path). */
export const MCP_PATH = "/api/mcp";

/** What `initialize` calls itself. */
export const MCP_SERVER_NAME = "teploy-ship";

/** The protocol this server is written against, and answers with when the client names none it knows. */
export const MCP_LATEST_PROTOCOL = "2025-11-25";

/**
 * The versions a client may negotiate. Each later one kept what this server
 * speaks — initialize, ping, tools/list, tools/call over Streamable HTTP —
 * so a client that pins an older one is answered in its own version, as the
 * spec asks, rather than failed for being behind. A version outside this
 * list (in the `MCP-Protocol-Version` header) is a transport error.
 */
export const MCP_SUPPORTED_PROTOCOLS: readonly string[] = [MCP_LATEST_PROTOCOL, "2025-06-18", "2025-03-26"];

/**
 * Cap on one request body, applied before anything is parsed. The arguments
 * here are a run id, a repository and a limit; a tool call has no business
 * being larger, and a bound on what an authenticated client can make the
 * server hold is worth having whatever the size.
 */
export const MCP_BODY_LIMIT_BYTES = 64 * 1024;

/**
 * Whether the inbound MCP server is on. Off unless `SHIP_MCP_SERVER` says
 * so — the discovery flag's grammar, for the same reason: the operator turns
 * it on by name, and nothing else (a blank, a `0`, a typo) does.
 */
export function mcpServerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.SHIP_MCP_SERVER ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

// ── JSON-RPC 2.0 ─────────────────────────────────────────────────────────

/** JSON-RPC 2.0's codes; -32000 and below are the server's own. */
export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;

/** An id as JSON-RPC carries it: a string or a number. Null is "there was no id to echo". */
export type RpcId = string | number;

export interface RpcError {
  code: number;
  message: string;
}

export interface RpcResponse {
  jsonrpc: "2.0";
  id: RpcId | null;
  result?: unknown;
  error?: RpcError;
}

export function rpcResult(id: RpcId, result: unknown): RpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(id: RpcId | null, code: number, message: string): RpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** A tool's answer: text content, and `isError` only when the read was refused. */
export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
}

/** A served read: the JSON endpoint's own body, as text. */
export function toolText(text: string): McpToolResult {
  return { content: [{ type: "text", text }] };
}

/**
 * A refused or failed read, as a tool result rather than a protocol error:
 * the caller asked correctly for something that is not there or not its
 * to read, which is an answer the model can act on, not a fault in the call.
 */
export function toolError(text: string): McpToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

export type ParsedRpc =
  | { kind: "request"; id: RpcId; method: string; params: unknown }
  | { kind: "notification" }
  | { kind: "refused"; status: 400; response: RpcResponse };

function refused(response: RpcResponse): ParsedRpc {
  return { kind: "refused", status: 400, response };
}

/**
 * The one request in a body, or the refusal to answer it. A refusal is
 * HTTP 400 with a JSON-RPC error, as the transport specifies for a body that
 * is not a well-formed request: a parse error, a batch, a missing or wrong
 * `jsonrpc`, a `method` that is not a string, an `id` that is not a string
 * or a number. An error's id is the request's own when it could be read,
 * and null otherwise.
 *
 * A request with no `id` is a notification: nothing is answered for it
 * beyond the transport's 202.
 */
export function parseRpcRequest(body: string): ParsedRpc {
  let value: unknown;
  try {
    // JSON.parse is "exactly one value": a second concatenated object is a parse error.
    value = JSON.parse(body);
  } catch {
    return refused(rpcError(null, RPC_PARSE_ERROR, "parse error"));
  }
  if (Array.isArray(value)) {
    return refused(rpcError(null, RPC_INVALID_REQUEST, "invalid request: JSON-RPC batches are not supported; send one request per POST"));
  }
  if (value === null || typeof value !== "object") {
    return refused(rpcError(null, RPC_INVALID_REQUEST, "invalid request: one JSON-RPC request object is required"));
  }
  const request = value as Record<string, unknown>;
  const hasId = Object.prototype.hasOwnProperty.call(request, "id");
  const id = request.id;
  const idOk = !hasId || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
  const echo: RpcId | null = hasId && idOk ? (id as RpcId) : null;
  if (request.jsonrpc !== "2.0") return refused(rpcError(echo, RPC_INVALID_REQUEST, 'invalid request: "jsonrpc" must be "2.0"'));
  if (typeof request.method !== "string" || request.method === "") return refused(rpcError(echo, RPC_INVALID_REQUEST, "invalid request: method must be a non-empty string"));
  if (!idOk) return refused(rpcError(null, RPC_INVALID_REQUEST, "invalid request: id must be a string or a number"));
  if (!hasId) return { kind: "notification" };
  return { kind: "request", id: id as RpcId, method: request.method, params: request.params };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type ParamsOk<T> = { ok: true; value: T } | { ok: false; message: string };

/** `params` as a JSON object, absent being empty. MCP sends named parameters only; positional (array) or null params are invalid. */
export function objectParams(params: unknown): ParamsOk<Record<string, unknown>> {
  if (params === undefined) return { ok: true, value: {} };
  if (!isPlainObject(params)) return { ok: false, message: "invalid params: params must be an object" };
  return { ok: true, value: params };
}

/** `initialize` params: `protocolVersion`, when sent, must be a string. Everything else a client sends here (its capabilities, its info) is its business. */
export function initializeVersion(params: Record<string, unknown>): ParamsOk<string | undefined> {
  const version = params.protocolVersion;
  if (version === undefined) return { ok: true, value: undefined };
  if (typeof version !== "string") return { ok: false, message: "invalid params: protocolVersion must be a string" };
  return { ok: true, value: version };
}

/**
 * `tools/call` params: a tool `name`, and `arguments` as an object when
 * present. `_meta` is the protocol's reserved field (clients such as Claude
 * Code send it on every call) and is accepted and ignored. Nothing else is.
 */
export function callParams(params: Record<string, unknown>): ParamsOk<{ name: string; args: unknown }> {
  for (const key of Object.keys(params)) {
    if (key !== "name" && key !== "arguments" && key !== "_meta") return { ok: false, message: `invalid params: unknown field "${key}" in tools/call params` };
  }
  const name = params.name;
  if (typeof name !== "string" || name === "") return { ok: false, message: "invalid params: tools/call needs a tool name" };
  const args = params.arguments;
  if (args !== undefined && !isPlainObject(args)) return { ok: false, message: "invalid params: arguments must be an object" };
  return { ok: true, value: { name, args } };
}

/** The version to answer `initialize` with: the client's when it is one this server speaks, else the latest. */
export function negotiatedProtocol(requested: string | undefined): string {
  return requested !== undefined && MCP_SUPPORTED_PROTOCOLS.includes(requested) ? requested : MCP_LATEST_PROTOCOL;
}

/** The text of a response's error, for a caller that was refused; a fixed sentence when the body says nothing. */
export function errorMessageOf(body: string, fallback: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    const error = isPlainObject(parsed) ? parsed.error : undefined;
    return typeof error === "string" && error !== "" ? error : fallback;
  } catch {
    return fallback;
  }
}

// ── The tools ────────────────────────────────────────────────────────────

/** What the argument validator reads of a JSON-schema property: the subset the tool schemas use, and no more. */
export interface McpProperty {
  type: "string" | "integer";
  description?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

export interface McpInputSchema {
  type: "object";
  properties: Record<string, McpProperty>;
  required?: string[];
  additionalProperties: false;
}

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: McpInputSchema;
  /** The capability a token needs to see and call this tool. */
  capability: TokenCapability;
}

/** A run id as the stores accept them (file-store.ts assertSafeId). */
const RUN_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$";
const RUN_ID_ARGUMENT: McpProperty = { type: "string", pattern: RUN_ID_PATTERN, description: "The run's id, as ship_runs_list reports it (run-…)." };

/**
 * The three tools, and all there are. Each is a thin adapter over the same
 * service function the JSON endpoint calls (run-read.server.ts): the same
 * `mayViewRun`, the same redaction, the same read audit. A tool added here
 * is one more read of a view that already exists — never a second way to
 * build one, and never a write.
 */
export const MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: "ship_runs_list",
    description:
      "Recent runs of the repositories this token may read, newest first: the status view of each (run id, repository, state, times). " +
      "A run outside the token's allowlist is neither listed nor counted. Each run listed is one read, and is recorded as one.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", minLength: 1, maxLength: 512, description: "Only runs of this repository: an owner/name slug (acme/api) or its clone URL." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many runs to return. Defaults to 20; at most 100." },
      },
      additionalProperties: false,
    },
    capability: "runs:status",
  },
  {
    name: "ship_run_status",
    description:
      "What a run IS: repository, state, what it waits on, timestamps, cost and token usage, and the class of an error it ended with. " +
      "No task text, conversation, diff or output — those are a run's content, which this tool does not carry.",
    inputSchema: { type: "object", properties: { run_id: RUN_ID_ARGUMENT }, required: ["run_id"], additionalProperties: false },
    capability: "runs:status",
  },
  {
    name: "ship_run_result",
    description:
      "What a run SAID, beside its status: task, plan, conversation, diffs, summary, findings, verification output and timeline. " +
      "Redaction is best-effort and this may include secrets a tool printed. Needs the runs:content capability.",
    inputSchema: { type: "object", properties: { run_id: RUN_ID_ARGUMENT }, required: ["run_id"], additionalProperties: false },
    capability: "runs:content",
  },
];

export function toolNamed(name: string): McpToolSpec | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}

/** A tool as `tools/list` reports it. Every tool here is a read: the annotations say so, and the server has no write to annotate. */
export function toolListing(tool: McpToolSpec): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
}

/**
 * Validate a call's arguments against the tool's advertised schema, before
 * anything reads a run. Returns the sentence that refuses them, or null.
 *
 * Every argument sent must be one the schema names (a misspelling is not
 * ignored — it is refused), must not be null, and must be of its type
 * within its bounds. Control characters are refused in any string: a run
 * id or a repository never legitimately carries one.
 */
export function validateToolArguments(tool: McpToolSpec, args: unknown): string | null {
  const supplied = args === undefined ? {} : args;
  if (!isPlainObject(supplied)) return "arguments must be an object";
  const properties = tool.inputSchema.properties;
  for (const [key, value] of Object.entries(supplied)) {
    // Own properties only: a key such as "__proto__" or "constructor" must
    // not resolve to an inherited member and pass as a known argument.
    const property = Object.prototype.hasOwnProperty.call(properties, key) ? properties[key] : undefined;
    if (property === undefined) return `unknown argument "${key}" for ${tool.name}`;
    if (value === null) return `argument "${key}" of ${tool.name} must not be null`;
    const problem = scalarProblem(property, value);
    if (problem !== null) return `argument "${key}" of ${tool.name} ${problem}`;
  }
  for (const key of tool.inputSchema.required ?? []) {
    if (!Object.prototype.hasOwnProperty.call(supplied, key)) return `${tool.name} requires "${key}"`;
  }
  return null;
}

function scalarProblem(property: McpProperty, value: unknown): string | null {
  if (property.type === "string") {
    if (typeof value !== "string") return "must be a string";
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(value)) return "must be a single line";
    if (value.trim() !== value) return "must not have leading or trailing spaces";
    if (property.minLength !== undefined && value.length < property.minLength) return `must be at least ${property.minLength} characters`;
    if (property.maxLength !== undefined && value.length > property.maxLength) return `must be at most ${property.maxLength} characters`;
    // The shape is named in the refusal, so the model can correct the call.
    if (property.pattern !== undefined && !new RegExp(property.pattern).test(value)) return `does not match the required shape (${property.pattern})`;
    return null;
  }
  if (property.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) return "must be an integer";
    if (property.minimum !== undefined && value < property.minimum) return `must be at least ${property.minimum}`;
    if (property.maximum !== undefined && value > property.maximum) return `must be at most ${property.maximum}`;
    return null;
  }
  return null;
}

/** What `initialize` tells the model about this server. The one place the content caveat is said to the thing that will read the content. */
export const MCP_INSTRUCTIONS =
  "Teploy Ship, read-only. These tools read the runs of the repositories this token's allowlist names, and nothing else: nothing here can approve, launch, steer, cancel or fork a run. " +
  "ship_runs_list and ship_run_status return what a run is — its state, times, cost and error class. ship_run_result returns what a run said — task, conversation, diffs, output — and may include secrets that a tool printed: its redaction is best-effort. " +
  "A run outside the allowlist answers not found, the same as a run that never existed.";
