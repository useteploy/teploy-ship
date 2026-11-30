#!/usr/bin/env node
// Live check of the scoped API tokens (lane 1.3a) against the BUILT web app,
// on an isolated state dir: no credentials, no worker, no store but the file
// store, nothing reachable off this machine.
//
//   cd web && pnpm run build && cd ..
//   node scripts/smoke-scoped-tokens.mjs [port]
//
// It starts `pnpm run preview` in web/ — the prebuilt server bundle, the code
// the container runs — seeds two runs in two repositories, then drives the
// real HTTP surface with two minted tokens and asserts every acceptance line
// of the lane. The unit suites pin the same behaviour at the function and
// handler seams; this proves it through the server, the router and the
// middleware as they are actually wired.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "web");
const PORT = Number(process.argv[2] ?? 47615);
const BASE = `http://127.0.0.1:${PORT}`;
const MASTER = "smoke-master-token";

if (!existsSync(join(WEB, "dist", "server", "start", "entry.js"))) {
  console.error("web/dist is missing — run `pnpm run build` in web/ first");
  process.exit(2);
}

const state = mkdtempSync(join(tmpdir(), "ship-scoped-token-smoke-"));
const AT = "2026-11-30T12:00:00.000Z";

/** Runs in two repositories, in the shapes the worker records: RunMeta.repo is the owner/name slug; the run's input carries the reference. */
function seedRun(runId, reference, marker, updatedAt, parentRunId) {
  mkdirSync(join(state, "runs"), { recursive: true });
  const slug = reference.replace(/\.git$/, "").split("/").slice(-2).join("/").toLowerCase();
  const input = { task: `${marker} TASK sk-abcdefghijklmnopqrstuvwx`, userMessage: `${marker} TASK`, mode: "scan", repo: reference };
  if (parentRunId !== undefined) input.parentRunId = parentRunId;
  const events = [
    { v: 1, seq: 0, type: "run-started", at: AT, data: { workflow: "ship", input } },
    { v: 1, seq: 1, type: "step-completed", name: "turn-0-think", at: AT, data: { result: { text: `${marker} THINKING` } } },
    { v: 1, seq: 2, type: "run-completed", at: AT, data: { output: { summary: `${marker} SUMMARY`, status: "finished", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } } },
  ];
  writeFileSync(join(state, "runs", `${runId}.events.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(join(state, "runs", `${runId}.meta.json`), JSON.stringify({ runId, task: `${marker} TASK`, status: "completed", model: "zai/glm-5.3", createdAt: AT, updatedAt, repo: slug }));
}
seedRun("smoke-a", "https://github.com/acme/api.git", "AAA", AT);
seedRun("smoke-b", "https://github.com/other/api.git", "BBB", "2026-11-30T12:00:01.000Z");
seedRun("smoke-b-child", "https://github.com/other/api.git", "B2B2", "2026-11-30T12:00:02.000Z", "smoke-b");

let failures = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "ok   " : "FAIL "} ${label}${ok || !detail ? "" : ` — ${detail}`}`);
  if (!ok) failures += 1;
}

async function call(method, path, { bearer, body, form } = {}) {
  const headers = {};
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  let payload;
  if (body !== undefined) { headers["content-type"] = "application/json"; payload = JSON.stringify(body); }
  if (form !== undefined) { payload = new URLSearchParams(form).toString(); headers["content-type"] = "application/x-www-form-urlencoded"; }
  const response = await fetch(`${BASE}${path}`, { method, headers, body: payload, redirect: "manual" });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, text, headers: response.headers, json };
}

const server = spawn("pnpm", ["run", "preview"], {
  cwd: WEB,
  env: { ...process.env, SHIP_WEB_PORT: String(PORT), SHIP_WEB_TOKEN: MASTER, SHIP_STORE: "file", TEPLOY_SHIP_STATE: state, SHIP_WEB_HOST: "127.0.0.1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (chunk) => { serverLog += String(chunk); });
server.stderr.on("data", (chunk) => { serverLog += String(chunk); });
const exited = new Promise((resolve) => server.once("exit", resolve));

try {
  let up = false;
  for (let attempt = 0; attempt < 300 && !up; attempt++) {
    try { up = (await fetch(`${BASE}/health`)).ok; } catch { /* not listening yet */ }
    if (!up) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check("the built server comes up", up, serverLog.slice(-300));

  check("an anonymous /api/runs is 401", (await call("GET", "/api/runs")).status === 401);
  const masterList = await call("GET", "/api/runs", { bearer: MASTER });
  check("the master token lists every run in both repositories", masterList.status === 200 && masterList.json?.runs?.length === 3, masterList.text.slice(0, 200));

  const mintStatus = await call("POST", "/api/tokens", { bearer: MASTER, body: { name: "smoke-status", capabilities: ["runs:status"], repos: ["acme/api"] } });
  check("minting is 201 with a tps_ plaintext, marked no-store, with no hash", mintStatus.status === 201 && /^tps_/.test(mintStatus.json?.plaintext ?? "") && /no-store/.test(mintStatus.headers.get("cache-control") ?? "") && !/tokenHash/.test(mintStatus.text), mintStatus.text.slice(0, 200));
  const statusToken = mintStatus.json?.plaintext ?? "";
  const mintContent = await call("POST", "/api/tokens", { bearer: MASTER, body: { name: "smoke-content", capabilities: ["runs:content"], repos: ["acme/api"] } });
  const contentToken = mintContent.json?.plaintext ?? "";
  check("runs:content is stored as the wider grant", mintContent.json?.token?.capabilities?.join() === "runs:status,runs:content");
  const bad = await call("POST", "/api/tokens", { bearer: MASTER, body: { name: "x", capabilities: ["runs:status"], repos: [] } });
  check("an empty allowlist is refused with the reason", bad.status === 400 && /at least one repository/.test(bad.json?.error ?? ""), bad.text.slice(0, 200));

  const list = await call("GET", "/api/runs", { bearer: statusToken });
  check("a status token lists only its allowlisted repository", list.status === 200 && list.json?.runs?.map((r) => r.runId).join() === "smoke-a", list.text.slice(0, 300));
  check("and the list carries no content", !/TASK|THINKING|SUMMARY|BBB|smoke-b|sk-/.test(list.text), list.text.slice(0, 300));
  const status = await call("GET", "/api/runs/smoke-a", { bearer: statusToken });
  check("the status view is served with cost and usage", status.status === 200 && status.json?.repo === "acme/api" && status.json?.usage?.inputTokens === 10 && typeof status.json?.cost?.usd === "number", status.text.slice(0, 300));
  check("and carries no content field", !/"(task|plan|summary|conversation|diffs|findings|verification|timeline|steps|ancestors)"/.test(status.text) && !/TASK|THINKING|SUMMARY|sk-/.test(status.text), status.text.slice(0, 300));
  const forbiddenRun = await call("GET", "/api/runs/smoke-b", { bearer: statusToken });
  const unknownRun = await call("GET", "/api/runs/smoke-nope", { bearer: statusToken });
  check("a run outside the allowlist is the unknown run's 404", forbiddenRun.status === 404 && forbiddenRun.text.split("smoke-b").join("x") === unknownRun.text.split("smoke-nope").join("x"), `${forbiddenRun.status} ${forbiddenRun.text}`);
  check("a status token is refused the result, run or no run (403)", (await call("GET", "/api/runs/smoke-a/result", { bearer: statusToken })).status === 403 && (await call("GET", "/api/runs/smoke-b/result", { bearer: statusToken })).status === 403);
  const result = await call("GET", "/api/runs/smoke-a/result", { bearer: contentToken });
  check("a content token reads the result: task, conversation, summary", result.status === 200 && result.json?.content?.task === "AAA TASK" && /AAA THINKING/.test(result.text) && result.json?.content?.summary === "AAA SUMMARY", result.text.slice(0, 300));
  check("and its content is redacted", !result.text.includes("sk-abcdefghijklmnopqrstuvwx") && /sk-\[redacted\]/.test(result.text), result.text.slice(0, 300));
  // The acceptance line: a repo-A token gets the unknown run's 404 for any
  // repo-B run, its child (its ancestor chain is all repo B), its thread,
  // its findings and its live stream. Artifacts need a worker to create and
  // are pinned by the handler-level tests (web/src/lib/run-access.test.ts).
  let parity = true;
  for (const runId of ["smoke-b", "smoke-b-child"]) {
    for (const suffix of ["", "/result", "/thread", "/findings", "/live"]) {
      const refused = await call("GET", `/api/runs/${runId}${suffix}`, { bearer: contentToken });
      const unknown = await call("GET", `/api/runs/run-nope${suffix}`, { bearer: contentToken });
      if (refused.status !== 404 || refused.text.split(runId).join("x") !== unknown.text.split("run-nope").join("x")) parity = false;
    }
  }
  check("a repo-A token gets the unknown run's 404 for the repo-B run and its child: status, result, thread, findings and live stream", parity);
  check("a content token reaches the older content routes", (await call("GET", "/api/runs/smoke-a/findings", { bearer: contentToken })).status === 200 && (await call("GET", "/api/runs/smoke-a/thread", { bearer: contentToken })).status === 200);

  for (const [method, path, label] of [["GET", "/settings", "the Settings page"], ["POST", "/settings", "the Settings action"], ["GET", "/api/tokens", "listing tokens"], ["POST", "/api/tokens", "minting a token"], ["POST", "/api/runs/smoke-a/decide", "a run write route"], ["GET", "/runs", "the HTML run list"], ["GET", "/runs/smoke-a", "the HTML run page"], ["GET", "/events", "the SSE feed"], ["GET", "/projects", "another page"]]) {
    const response = await call(method, path, { bearer: contentToken, ...(method === "POST" ? { form: { intent: "x" } } : {}) });
    check(`a scoped token gets 403 on ${label}`, response.status === 403, `${response.status} ${response.text.slice(0, 120)}`);
  }

  const settingsPage = await call("GET", "/settings", { bearer: MASTER });
  check("the master token still opens Settings, listing both tokens", settingsPage.status === 200 && /API tokens/.test(settingsPage.text) && /smoke-status/.test(settingsPage.text) && /smoke-content/.test(settingsPage.text));
  check("and the page shows no plaintext and no hash", !settingsPage.text.includes(statusToken) && !settingsPage.text.includes(contentToken) && !/tokenHash/.test(settingsPage.text));

  const contentId = mintContent.json?.token?.id;
  check("revoking answers 200", (await call("POST", `/api/tokens/${contentId}/revoke`, { bearer: MASTER })).status === 200);
  check("and the revoked token authenticates nobody on its next request", (await call("GET", "/api/runs/smoke-a/result", { bearer: contentToken })).status === 401);
  check("revoking an unknown id is 404", (await call("POST", "/api/tokens/no-such-id/revoke", { bearer: MASTER })).status === 404);
  check("the other token still works", (await call("GET", "/api/runs/smoke-a", { bearer: statusToken })).status === 200);

  // ── what is at rest, and what the server said ────────────────────────
  const tokensFile = readFileSync(join(state, "api-tokens.json"), "utf8");
  check("the token file holds a hash and neither plaintext", /"tokenHash": ?"[0-9a-f]{64}"/.test(tokensFile) && !tokensFile.includes(statusToken) && !tokensFile.includes(contentToken));
  const auditFile = join(state, "read-audit.jsonl");
  const rows = existsSync(auditFile) ? readFileSync(auditFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const views = rows.map((r) => r.view).sort().join();
  // The six answered scoped reads above: the list (one run), the status view,
  // the result, findings, thread, and the status view again at the end.
  check("every answered scoped read left exactly one audit row (token id, run id, view, time)", rows.length === 6 && rows.every((r) => /^[0-9a-f]{16}$/.test(r.tokenId) && r.runId === "smoke-a" && Number.isFinite(Date.parse(r.at))) && views === "content,content,content,status,status,status", `${rows.length} rows: ${views}`);
  check("a refused read wrote nothing about the other repository", !rows.some((r) => r.runId === "smoke-b"));
  check("the server log holds no token plaintext and no run text", !serverLog.includes("tps_") && !/AAA TASK|BBB TASK|sk-abc/.test(serverLog));
} finally {
  server.kill("SIGTERM");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 35_000))]);
  if (server.exitCode === null) server.kill("SIGKILL");
  rmSync(state, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nscoped-token smoke passed" : `\nscoped-token smoke FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
