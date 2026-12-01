import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MCP_BODY_LIMIT_BYTES,
  MCP_INSTRUCTIONS,
  MCP_LATEST_PROTOCOL,
  MCP_PATH,
  MCP_SERVER_NAME,
  MCP_SUPPORTED_PROTOCOLS,
  MCP_TOOLS,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  RPC_PARSE_ERROR,
  callParams,
  initializeVersion,
  errorMessageOf,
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
} from "./mcp-server.js";
import { TOKEN_CAPABILITIES } from "./api-tokens.js";

/**
 * Lane 1.3b — the protocol half of the inbound MCP server, pure: the flag,
 * JSON-RPC framing and the strict argument validation. What needs a store
 * (auth, the Origin rule, audit parity, no writes) is
 * web/src/lib/mcp.server.test.ts.
 */

// ── The flag ────────────────────────────────────────────────────────────

test("the MCP server is off unless SHIP_MCP_SERVER says on, by name", () => {
  for (const value of [undefined, "", "  ", "0", "off", "false", "no", "enabled", "trueish", "n"]) {
    assert.equal(mcpServerEnabled({ SHIP_MCP_SERVER: value }), false, `"${value}"`);
  }
  assert.equal(mcpServerEnabled({}), false);
  for (const value of ["1", "on", "true", "yes", "ON", " True ", "YES"]) assert.equal(mcpServerEnabled({ SHIP_MCP_SERVER: value }), true, `"${value}"`);
});

test("the path, the protocol and the body cap are the family's", () => {
  assert.equal(MCP_PATH, "/api/mcp", "Dash and Observe serve the same path");
  assert.equal(MCP_SERVER_NAME, "teploy-ship");
  assert.equal(MCP_LATEST_PROTOCOL, "2025-11-25");
  assert.equal(MCP_SUPPORTED_PROTOCOLS[0], MCP_LATEST_PROTOCOL);
  assert.ok(MCP_BODY_LIMIT_BYTES > 0 && MCP_BODY_LIMIT_BYTES <= 1024 * 1024);
});

// ── JSON-RPC framing ────────────────────────────────────────────────────

test("a well-formed request is one request: its id, method and params, as sent", () => {
  const string = parseRpcRequest('{"jsonrpc":"2.0","id":"call-1","method":"tools/list"}');
  assert.deepEqual(string, { kind: "request", id: "call-1", method: "tools/list", params: undefined });
  const number = parseRpcRequest('{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"ship_run_status","arguments":{"run_id":"run-a"}}}');
  assert.equal(number.kind, "request");
  if (number.kind !== "request") return;
  assert.equal(number.id, 7);
  assert.deepEqual(number.params, { name: "ship_run_status", arguments: { run_id: "run-a" } });
  assert.equal(rpcResult(number.id, { ok: true }).result !== undefined, true);
});

test("a body that is not one JSON value is a parse error", () => {
  for (const body of ["", "not json", "{", '{"jsonrpc":"2.0","id":1,"method":"ping"} {}', '{"jsonrpc":"2.0","id":1,"method":"ping"} trailing']) {
    const parsed = parseRpcRequest(body);
    assert.deepEqual(parsed, { kind: "refused", status: 400, response: { jsonrpc: "2.0", id: null, error: { code: RPC_PARSE_ERROR, message: "parse error" } } }, body);
  }
});

test("a JSON-RPC batch is refused, whatever is in it", () => {
  for (const body of ["[]", '[{"jsonrpc":"2.0","id":1,"method":"ping"}]', '[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"tools/list"}]']) {
    const parsed = parseRpcRequest(body);
    assert.equal(parsed.kind, "refused", body);
    if (parsed.kind !== "refused") continue;
    assert.equal(parsed.status, 400);
    assert.equal(parsed.response.error?.code, RPC_INVALID_REQUEST);
    assert.match(parsed.response.error?.message ?? "", /batches are not supported/);
    assert.equal(parsed.response.id, null, "a batch has no one id to answer");
  }
});

test("anything that is not a request object is an invalid request", () => {
  for (const body of ["null", "7", '"ping"', "true"]) {
    const parsed = parseRpcRequest(body);
    assert.equal(parsed.kind, "refused", body);
    if (parsed.kind !== "refused") continue;
    assert.equal(parsed.response.error?.code, RPC_INVALID_REQUEST);
    assert.equal(parsed.response.id, null);
  }
});

test("a wrong jsonrpc, a missing method or a bad id is invalid, with the request's own id when it could be read", () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ['{"jsonrpc":"1.0","id":3,"method":"ping"}', 3, /"jsonrpc" must be "2\.0"/],
    ['{"id":3,"method":"ping"}', 3, /"jsonrpc" must be "2\.0"/],
    ['{"jsonrpc":"2.0","id":3,"method":42}', 3, /method must be a non-empty string/],
    ['{"jsonrpc":"2.0","id":3}', 3, /method must be a non-empty string/],
    ['{"jsonrpc":"2.0","id":3,"method":""}', 3, /method must be a non-empty string/],
    ['{"jsonrpc":"2.0","id":null,"method":"ping"}', null, /id must be a string or a number/],
    ['{"jsonrpc":"2.0","id":{"x":1},"method":"ping"}', null, /id must be a string or a number/],
    ['{"jsonrpc":"2.0","id":[1],"method":"ping"}', null, /id must be a string or a number/],
    ['{"jsonrpc":"2.0","id":true,"method":"ping"}', null, /id must be a string or a number/],
  ];
  for (const [body, id, message] of cases) {
    const parsed = parseRpcRequest(body);
    assert.equal(parsed.kind, "refused", body);
    if (parsed.kind !== "refused") continue;
    assert.equal(parsed.status, 400, body);
    assert.equal(parsed.response.jsonrpc, "2.0");
    assert.equal(parsed.response.id, id, body);
    assert.equal(parsed.response.error?.code, RPC_INVALID_REQUEST, body);
    assert.match(parsed.response.error?.message ?? "", message, body);
  }
});

test("a request with no id is a notification: nothing to answer", () => {
  assert.deepEqual(parseRpcRequest('{"jsonrpc":"2.0","method":"notifications/initialized"}'), { kind: "notification" });
  assert.deepEqual(parseRpcRequest('{"jsonrpc":"2.0","method":"ping"}'), { kind: "notification" });
});

// ── params ──────────────────────────────────────────────────────────────

test("params are named or absent; null, positional or scalar params are invalid", () => {
  assert.deepEqual(objectParams(undefined), { ok: true, value: {} });
  assert.deepEqual(objectParams({ cursor: "x" }), { ok: true, value: { cursor: "x" } });
  for (const bad of [null, [], "x", 7, true]) assert.deepEqual(objectParams(bad), { ok: false, message: "invalid params: params must be an object" }, JSON.stringify(bad));
});

test("initialize takes a protocolVersion string or nothing", () => {
  assert.deepEqual(initializeVersion({}), { ok: true, value: undefined });
  assert.deepEqual(initializeVersion({ protocolVersion: "2025-06-18", capabilities: {} }), { ok: true, value: "2025-06-18" });
  for (const bad of [null, 7, {}, []]) assert.deepEqual(initializeVersion({ protocolVersion: bad }), { ok: false, message: "invalid params: protocolVersion must be a string" }, JSON.stringify(bad));
});

test("initialize is answered in the client's version when that is one this server speaks, else in the latest", () => {
  for (const version of MCP_SUPPORTED_PROTOCOLS) assert.equal(negotiatedProtocol(version), version, version);
  assert.equal(negotiatedProtocol("2024-11-05"), MCP_LATEST_PROTOCOL, "an older protocol than the Streamable transport");
  assert.equal(negotiatedProtocol("1999-01-01"), MCP_LATEST_PROTOCOL);
  assert.equal(negotiatedProtocol(""), MCP_LATEST_PROTOCOL);
  assert.equal(negotiatedProtocol(undefined), MCP_LATEST_PROTOCOL);
});

test("tools/call params are a name and arguments, and nothing else", () => {
  assert.deepEqual(callParams({ name: "ship_run_status" }), { ok: true, value: { name: "ship_run_status", args: undefined } });
  assert.deepEqual(callParams({ name: "ship_run_status", arguments: { run_id: "run-a" } }), { ok: true, value: { name: "ship_run_status", args: { run_id: "run-a" } } });
  for (const params of [{}, { name: "" }, { name: 7 }, { name: null }, { arguments: {} }]) assert.deepEqual(callParams(params as Record<string, unknown>), { ok: false, message: "invalid params: tools/call needs a tool name" }, JSON.stringify(params));
  for (const params of [{ name: "ship_run_status", arguments: null }, { name: "ship_run_status", arguments: [] }, { name: "ship_run_status", arguments: "run-a" }]) {
    assert.deepEqual(callParams(params), { ok: false, message: "invalid params: arguments must be an object" }, JSON.stringify(params));
  }
  assert.deepEqual(callParams({ name: "ship_run_status", tool_name: "x" }), { ok: false, message: 'invalid params: unknown field "tool_name" in tools/call params' });
  // The protocol's reserved _meta, which Claude Code sends on every call, is accepted and ignored.
  assert.deepEqual(callParams({ name: "ship_run_status", arguments: { run_id: "run-a" }, _meta: { progressToken: 1, "claudecode/toolUseId": "x" } }), { ok: true, value: { name: "ship_run_status", args: { run_id: "run-a" } } });
});

test("an argument named after an Object.prototype member is unknown, and a padded or blank string is refused", () => {
  const status = MCP_TOOLS.find((tool) => tool.name === "ship_run_status")!;
  const list = MCP_TOOLS.find((tool) => tool.name === "ship_runs_list")!;
  for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
    const args = JSON.parse(`{"run_id":"run-a",${JSON.stringify(key)}:{"x":1}}`) as Record<string, unknown>;
    assert.equal(validateToolArguments(status, args), `unknown argument "${key}" for ship_run_status`, key);
  }
  assert.equal(validateToolArguments(list, { repo: "   " }), 'argument "repo" of ship_runs_list must not have leading or trailing spaces');
  assert.equal(validateToolArguments(status, { run_id: " run-a" }), 'argument "run_id" of ship_run_status must not have leading or trailing spaces');
  assert.equal(validateToolArguments(list, { repo: "acme/api" }), null);
});

// ── The tools ───────────────────────────────────────────────────────────

test("there are three tools, all reads, and only the result carries content", () => {
  assert.deepEqual(
    MCP_TOOLS.map((tool) => [tool.name, tool.capability]),
    [
      ["ship_runs_list", "runs:status"],
      ["ship_run_status", "runs:status"],
      ["ship_run_result", "runs:content"],
    ],
  );
  for (const tool of MCP_TOOLS) {
    assert.ok((TOKEN_CAPABILITIES as readonly string[]).includes(tool.capability), tool.name);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name}: no open-ended arguments`);
    assert.match(tool.name, /^ship_run/, `${tool.name}: every tool is a run read`);
    assert.ok(tool.description.length > 20, tool.name);
  }
  assert.match(toolNamed("ship_run_result")!.description, /best-effort/, "the content caveat is on the tool the model chooses by");
  assert.equal(toolNamed("ship_approve"), undefined);
});

test("tools/list reports each tool with a schema and read-only annotations", () => {
  const listing = toolListing(toolNamed("ship_run_status")!);
  assert.equal(listing.name, "ship_run_status");
  assert.equal(typeof listing.description, "string");
  assert.deepEqual(listing.inputSchema, toolNamed("ship_run_status")!.inputSchema);
  assert.deepEqual(listing.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  // The serialized listing names the argument the model must send.
  assert.match(JSON.stringify(listing), /"run_id"/);
});

test("instructions tell the model it is read-only and that result content may carry secrets", () => {
  assert.match(MCP_INSTRUCTIONS, /read-only/);
  assert.match(MCP_INSTRUCTIONS, /best-effort/);
  assert.match(MCP_INSTRUCTIONS, /secrets that a tool printed/);
  assert.match(MCP_INSTRUCTIONS, /not found/);
});

// ── Strict arguments ─────────────────────────────────────────────────────

const list = toolNamed("ship_runs_list")!;
const status = toolNamed("ship_run_status")!;
const result = toolNamed("ship_run_result")!;

test("a valid call is accepted: absent arguments, a slug or clone URL, the limit's bounds, run ids as the stores shape them", () => {
  assert.equal(validateToolArguments(list, undefined), null);
  assert.equal(validateToolArguments(list, {}), null);
  assert.equal(validateToolArguments(list, { repo: "acme/api" }), null);
  assert.equal(validateToolArguments(list, { repo: "https://github.com/Acme/API.git" }), null);
  assert.equal(validateToolArguments(list, { limit: 1 }), null);
  assert.equal(validateToolArguments(list, { limit: 100 }), null);
  assert.equal(validateToolArguments(list, { repo: "acme/api", limit: 20 }), null);
  for (const runId of ["run-a", "run-1a2b3c4d", "a.b_c-d", "x".repeat(128)]) {
    assert.equal(validateToolArguments(status, { run_id: runId }), null, runId);
    assert.equal(validateToolArguments(result, { run_id: runId }), null, runId);
  }
});

test("an unknown argument is refused, never ignored — for every tool", () => {
  for (const tool of [list, status, result]) {
    const refused = validateToolArguments(tool, { nope: 1 });
    assert.equal(refused, `unknown argument "nope" for ${tool.name}`);
  }
  assert.equal(validateToolArguments(list, { limit: 5, limt: 5 }), 'unknown argument "limt" for ship_runs_list', "a misspelling beside the real one is still refused");
  assert.equal(validateToolArguments(status, { runId: "run-a" }), 'unknown argument "runId" for ship_run_status', "the schema's snake_case is the only spelling");
  assert.equal(validateToolArguments(status, { run_id: "run-a", repo: "acme/api" }), 'unknown argument "repo" for ship_run_status');
});

test("a null argument is refused, never read as absent — for an optional one as much as a required one", () => {
  assert.equal(validateToolArguments(list, { limit: null }), 'argument "limit" of ship_runs_list must not be null');
  assert.equal(validateToolArguments(list, { repo: null }), 'argument "repo" of ship_runs_list must not be null');
  assert.equal(validateToolArguments(status, { run_id: null }), 'argument "run_id" of ship_run_status must not be null');
  assert.equal(validateToolArguments(result, { run_id: null }), 'argument "run_id" of ship_run_result must not be null');
});

test("a mistyped argument is refused with what it should have been", () => {
  const cases: Array<[Parameters<typeof validateToolArguments>[0], unknown, RegExp]> = [
    [list, { limit: "5" }, /argument "limit" of ship_runs_list must be an integer/],
    [list, { limit: 2.5 }, /limit" of ship_runs_list must be an integer/],
    [list, { limit: true }, /limit" of ship_runs_list must be an integer/],
    [list, { limit: {} }, /limit" of ship_runs_list must be an integer/],
    [list, { limit: 0 }, /limit" of ship_runs_list must be at least 1/],
    [list, { limit: 101 }, /limit" of ship_runs_list must be at most 100/],
    [list, { limit: -3 }, /limit" of ship_runs_list must be at least 1/],
    [list, { repo: 7 }, /argument "repo" of ship_runs_list must be a string/],
    [list, { repo: ["acme/api"] }, /argument "repo" of ship_runs_list must be a string/],
    [list, { repo: "" }, /argument "repo" of ship_runs_list must be at least 1 characters/],
    [list, { repo: "x".repeat(513) }, /argument "repo" of ship_runs_list must be at most 512 characters/],
    [list, { repo: "acme/api\n" }, /argument "repo" of ship_runs_list must be a single line/],
    [status, { run_id: 7 }, /argument "run_id" of ship_run_status must be a string/],
    [status, { run_id: "" }, /argument "run_id" of ship_run_status does not match the required shape/],
    [status, { run_id: "../etc/passwd" }, /run_id" of ship_run_status does not match the required shape/],
    [status, { run_id: ".hidden" }, /run_id" of ship_run_status does not match the required shape/],
    [status, { run_id: "run a" }, /run_id" of ship_run_status does not match the required shape/],
    [status, { run_id: "run-a\u0000" }, /run_id" of ship_run_status must be a single line/],
    [status, { run_id: "x".repeat(129) }, /run_id" of ship_run_status does not match the required shape/],
    [result, { run_id: "run a" }, /run_id" of ship_run_result does not match the required shape/],
  ];
  for (const [tool, args, want] of cases) {
    const refused = validateToolArguments(tool, args);
    assert.match(refused ?? "", want, `${tool.name} ${JSON.stringify(args)}`);
  }
});

test("a required argument that is absent is named", () => {
  assert.equal(validateToolArguments(status, {}), 'ship_run_status requires "run_id"');
  assert.equal(validateToolArguments(status, undefined), 'ship_run_status requires "run_id"');
  assert.equal(validateToolArguments(result, {}), 'ship_run_result requires "run_id"');
});

test("arguments that are not an object are refused", () => {
  for (const bad of [null, [], "run-a", 7, true]) assert.equal(validateToolArguments(status, bad), "arguments must be an object", JSON.stringify(bad));
});

// ── Results and errors ──────────────────────────────────────────────────

test("a tool result is text content; a refusal is the same with isError", () => {
  assert.deepEqual(toolText('{"runId":"run-a"}'), { content: [{ type: "text", text: '{"runId":"run-a"}' }] });
  assert.equal("isError" in toolText("x"), false, "a served read carries no isError");
  assert.deepEqual(toolError("no such run: run-a"), { content: [{ type: "text", text: "no such run: run-a" }], isError: true });
});

test("rpc envelopes are JSON-RPC 2.0 with the id echoed, and an error has code and message only", () => {
  assert.deepEqual(rpcResult("id-1", { a: 1 }), { jsonrpc: "2.0", id: "id-1", result: { a: 1 } });
  assert.deepEqual(rpcError(0, RPC_METHOD_NOT_FOUND, "method not found: x"), { jsonrpc: "2.0", id: 0, error: { code: -32601, message: "method not found: x" } });
  assert.deepEqual(rpcError(null, RPC_INVALID_PARAMS, "invalid params"), { jsonrpc: "2.0", id: null, error: { code: -32602, message: "invalid params" } });
  assert.equal(Object.keys(rpcError(1, RPC_INVALID_PARAMS, "x").error!).sort().join(), "code,message", "no data, no stack, no internal detail");
});

test("a refusal's message comes from the service's own error body, or is a fixed sentence", () => {
  assert.equal(errorMessageOf('{"error":"no such run: run-a"}', "refused"), "no such run: run-a");
  assert.equal(errorMessageOf('{"title":"Forbidden"}', "refused"), "refused");
  assert.equal(errorMessageOf("not json", "refused"), "refused");
  assert.equal(errorMessageOf("", "refused"), "refused");
});
