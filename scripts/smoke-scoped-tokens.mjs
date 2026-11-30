#!/usr/bin/env node
// Live check of the scoped API tokens (lane 1.3a) against the BUILT web app,
// on an isolated state dir: no credentials, no worker, no store but the file
// store, nothing reachable off this machine.
//
//   cd web && pnpm run build && cd ..
//   node scripts/smoke-scoped-tokens.mjs [port]
//
// It starts `pnpm run preview` in web/ — the prebuilt server bundle, the code
// the container runs — seeds runs in two repositories, then drives the real
// HTTP surface with minted tokens and asserts every acceptance line of the
// lane, and each finding of the independent review's fix round. The unit
// suites pin the same behaviour at the function and handler seams; this
// proves it through the server, the router and the middleware as wired.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "web");
const PORT = Number(process.argv[2] ?? 47615);
const BASE = `http://127.0.0.1:${PORT}`;
const MASTER = "smoke-master-token-0123456789abcdef";
const AT = "2026-11-30T12:00:00.000Z";
const A = "https://github.com/acme/api.git";
const B = "https://github.com/other/api.git";
/** A provider-token shape the pattern rules know. */
const PRINTED = "sk-abcdefghijklmnopqrstuvwx";
/** A GitHub-token shape a tool printed. */
const GH = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`;
/** Everything a content route must never hand a scoped token verbatim. */
const LEAKS = [PRINTED, GH, MASTER];
const HUMAN_BRANCH = "fix/leak-of-customer-globex-contract-terms";
const CONFIG_FILE = "runtime-config.json";

if (!existsSync(join(WEB, "dist", "server", "start", "entry.js"))) {
  console.error("web/dist is missing — run `pnpm run build` in web/ first");
  process.exit(2);
}

const state = mkdtempSync(join(tmpdir(), "ship-scoped-token-smoke-"));
mkdirSync(join(state, "runs"), { recursive: true });

/**
 * A run in the shapes the worker records: RunMeta.repo is the owner/name
 * slug, the run's input carries the reference. With `secrets`, the log holds
 * a printed provider token and the master credential in the places the
 * content routes read (task, output, a steering note, a finding, a diff), and
 * a pull request — so a workspace read would queue a forge refresh.
 */
function seedRun(runId, reference, marker, seconds, { parentRunId, active, secrets, branch, base } = {}) {
  const slug = reference.replace(/\.git$/, "").split("/").slice(-2).join("/").toLowerCase();
  const updatedAt = new Date(Date.parse(AT) + seconds * 1000).toISOString();
  const input = { task: `${marker} TASK about ${PRINTED}`, userMessage: `${marker} TASK`, mode: "scan", repo: reference, ...(parentRunId ? { parentRunId } : {}) };
  const events = [{ v: 1, seq: 0, type: "run-started", at: AT, data: { workflow: "ship", input } }];
  if (secrets) {
    events.push(
      { v: 1, seq: 1, type: "step-completed", name: "repo-setup", at: AT, data: { result: { branch: branch ?? `ship/${runId}`, base: base ?? "main", headSha: "a".repeat(40) } } },
      { v: 1, seq: 2, type: "step-completed", name: "turn-0-think", at: AT, data: { result: { text: `${marker} THINKING` } } },
      { v: 1, seq: 3, type: "step-completed", name: "turn-0-exec", at: AT, data: { result: { exitCode: 0, stdout: `${marker} OUTPUT\nGH_TOKEN=${GH}\nSHIP_WEB_TOKEN=${MASTER}\n`, stderr: "" } } },
      { v: 1, seq: 4, type: "step-completed", name: "turn-0-steer", at: AT, data: { result: [`${marker} steer: the key is GH_TOKEN=${GH}`] } },
      { v: 1, seq: 5, type: "step-completed", name: "repo-push", at: AT, data: { result: { kind: "pushed", sha: "d".repeat(40), diff: `diff --git a/x b/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+${marker} ${PRINTED}\n` } } },
      { v: 1, seq: 6, type: "step-completed", name: "repo-pr", at: AT, data: { result: { url: `https://github.com/${slug}/pull/7`, number: 7 } } },
      { v: 1, seq: 7, type: "step-completed", name: "scan-findings", at: AT, data: { result: { findings: [{ severity: "high", title: `${marker} finding`, detail: `${marker} finding detail GH_TOKEN=${GH}`, file: "x.ts" }], errors: [], found: true } } },
    );
  } else {
    events.push({ v: 1, seq: 1, type: "step-completed", name: "turn-0-think", at: AT, data: { result: { text: `${marker} THINKING` } } });
  }
  if (!active) {
    events.push({ v: 1, seq: events.length, type: "run-completed", at: AT, data: { output: { summary: `${marker} SUMMARY`, agentSummary: `${marker} SUMMARY`, status: "finished", pr: secrets ? `https://github.com/${slug}/pull/7` : undefined, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } } });
  }
  writeFileSync(join(state, "runs", `${runId}.events.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(join(state, "runs", `${runId}.meta.json`), JSON.stringify({ runId, task: `${marker} TASK`, status: active ? "running" : "completed", model: "zai/glm-5.3", createdAt: AT, updatedAt, repo: slug }));
}
seedRun("smoke-a", A, "AAA", 0, { secrets: true });
seedRun("smoke-b", B, "BBB", 1, { secrets: true });
seedRun("smoke-b-child", B, "B2B2", 2, { parentRunId: "smoke-b", secrets: true });
seedRun("smoke-parent", A, "PARENT", 3, { secrets: true });
seedRun("smoke-child", A, "CHILD", 4, { parentRunId: "smoke-parent", secrets: true });
seedRun("smoke-branch", A, "HBRANCH", 5, { secrets: true, branch: HUMAN_BRANCH, base: "release/Q3 globex legal" });
seedRun("smoke-active", A, "ACTIVE", 6, { secrets: true, active: true });
// A live terminal row for the active run, as the worker writes it, holding
// the same secrets: the live route must redact them for a token too.
writeFileSync(join(state, CONFIG_FILE), JSON.stringify({
  [`SHIP_LIVE_OUTPUT_smoke-active`]: { value: JSON.stringify({ runId: "smoke-active", command: `ACTIVE make`, startedAt: AT, lastChunkAt: AT, at: AT, running: true, output: `ACTIVE building\nSHIP_WEB_TOKEN=${MASTER}\nGH_TOKEN=${GH}\n`, truncated: false }), updatedAt: AT },
}, null, 2));
/** The repo-A runs, newest first — the order a status token's list has. */
const ACME_NEWEST_FIRST = ["smoke-active", "smoke-branch", "smoke-child", "smoke-parent", "smoke-a"];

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
const textOf = async (method, path, bearer) => {
  const response = await call(method, path, { bearer });
  return { status: response.status, text: response.text, headers: response.headers };
};
/** The runtime config, byte for byte: what "a read caused no write" is measured against. */
const configSnapshot = () => (existsSync(join(state, CONFIG_FILE)) ? readFileSync(join(state, CONFIG_FILE), "utf8") : "(absent)");
const auditRows = () =>
  existsSync(join(state, "read-audit.jsonl")) ? readFileSync(join(state, "read-audit.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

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
  check("the master token lists every run in both repositories", masterList.status === 200 && masterList.json?.runs?.length === 7, masterList.text.slice(0, 200));

  // ── mint ──────────────────────────────────────────────────────────────
  const mint = async (name, capabilities) => {
    const response = await call("POST", "/api/tokens", { bearer: MASTER, body: { name, capabilities, repos: ["acme/api"] } });
    return { id: response.json?.token?.id, plaintext: response.json?.plaintext, response };
  };
  const mintStatus = await mint("smoke-status", ["runs:status"]);
  check("minting is 201 with a tps_ plaintext, marked no-store, with no hash", mintStatus.response.status === 201 && /^tps_/.test(mintStatus.plaintext ?? "") && /no-store/.test(mintStatus.response.headers.get("cache-control") ?? "") && !/tokenHash/.test(mintStatus.response.text), mintStatus.response.text.slice(0, 200));
  const statusToken = mintStatus.plaintext ?? "";
  const mintContent = await mint("smoke-content", ["runs:content"]);
  const contentToken = mintContent.plaintext ?? "";
  check("runs:content is stored as the wider grant", mintContent.response.json?.token?.capabilities?.join() === "runs:status,runs:content");
  const bad = await call("POST", "/api/tokens", { bearer: MASTER, body: { name: "x", capabilities: ["runs:status"], repos: [] } });
  check("an empty allowlist is refused with the reason", bad.status === 400 && /at least one repository/.test(bad.json?.error ?? ""), bad.text.slice(0, 200));

  // ── the lane's acceptance lines ───────────────────────────────────────
  const list = await call("GET", "/api/runs", { bearer: statusToken });
  check("a status token lists only its allowlisted repository, newest first", list.status === 200 && list.json?.runs?.map((r) => r.runId).join() === ACME_NEWEST_FIRST.join(), list.text.slice(0, 300));
  check("and the list carries no content and no run of the other repository", !/TASK|THINKING|SUMMARY|OUTPUT|"runId":"smoke-b(-child)?"|sk-|ghp_/.test(list.text), list.text.slice(0, 300));
  const status = await call("GET", "/api/runs/smoke-a", { bearer: statusToken });
  check("the status view is served with cost and usage", status.status === 200 && status.json?.repo === "acme/api" && status.json?.state === "completed" && status.json?.outcome === "finished" && status.json?.usage?.inputTokens === 10 && typeof status.json?.cost?.usd === "number", status.text.slice(0, 300));
  check("and carries no content field", !/"(task|plan|summary|conversation|diffs|findings|verification|timeline|steps|ancestors)"/.test(status.text) && !/TASK|THINKING|SUMMARY|sk-|ghp_|smoke-master-token/.test(status.text), status.text.slice(0, 300));
  const forbiddenRun = await call("GET", "/api/runs/smoke-b", { bearer: statusToken });
  const unknownRun = await call("GET", "/api/runs/run-nope", { bearer: statusToken });
  check("a run outside the allowlist is the unknown run's 404", forbiddenRun.status === 404 && forbiddenRun.text.split("smoke-b").join("x") === unknownRun.text.split("run-nope").join("x"), `${forbiddenRun.status} ${forbiddenRun.text}`);
  check("a status token is refused the result, run or no run (403)", (await call("GET", "/api/runs/smoke-a/result", { bearer: statusToken })).status === 403 && (await call("GET", "/api/runs/smoke-b/result", { bearer: statusToken })).status === 403);
  const result = await call("GET", "/api/runs/smoke-a/result", { bearer: contentToken });
  check("a content token reads the result: task, conversation, summary", result.status === 200 && result.json?.content?.task === "AAA TASK" && /AAA THINKING/.test(result.text) && result.json?.content?.summary === "AAA SUMMARY", result.text.slice(0, 300));
  check("and its content is redacted", !LEAKS.some((leak) => result.text.includes(leak)) && /sk-\[redacted\]/.test(result.text), result.text.slice(0, 300));
  check("the result's status half is the status view", result.json?.status?.runId === "smoke-a" && result.json?.status?.repo === "acme/api");

  let parity = true;
  for (const runId of ["smoke-b", "smoke-b-child"]) {
    for (const suffix of ["", "/result", "/thread", "/findings", "/live", "/workspace"]) {
      const refused = await call("GET", `/api/runs/${runId}${suffix}`, { bearer: contentToken });
      const unknown = await call("GET", `/api/runs/run-nope${suffix}`, { bearer: contentToken });
      if (refused.status !== 404 || refused.text.split(runId).join("x") !== unknown.text.split("run-nope").join("x")) parity = false;
    }
  }
  check("a repo-A token gets the unknown run's 404 for the repo-B run and its child: status, result, thread, findings, live, workspace", parity);

  for (const [method, path, label] of [["GET", "/settings", "the Settings page"], ["POST", "/settings", "the Settings action"], ["GET", "/api/tokens", "listing tokens"], ["POST", "/api/tokens", "minting a token"], ["POST", "/api/runs/smoke-a/decide", "a run write route"], ["GET", "/runs", "the HTML run list"], ["GET", "/runs/smoke-a", "the HTML run page"], ["GET", "/events", "the SSE feed"], ["GET", "/projects", "another page"]]) {
    const response = await call(method, path, { bearer: contentToken, ...(method === "POST" ? { form: { intent: "x" } } : {}) });
    check(`a scoped token gets 403 on ${label}`, response.status === 403, `${response.status} ${response.text.slice(0, 120)}`);
  }

  // ── independent review, fix round ────────────────────────────────────
  // Fix 1: every content route redacts for a scoped token — a printed
  //        provider token and the master credential included.
  for (const [name, path] of [["workspace", "/api/runs/smoke-child/workspace"], ["thread", "/api/runs/smoke-parent/thread"], ["findings", "/api/runs/smoke-a/findings"], ["live", "/api/runs/smoke-active/live"]]) {
    const served = await textOf("GET", path, contentToken);
    const leaked = LEAKS.filter((leak) => served.text.includes(leak));
    check(`review fix 1: /${name} redacts for a scoped token`, served.status === 200 && leaked.length === 0, `${served.status} leaked ${leaked.length}: ${leaked.map((leak) => leak.slice(0, 12)).join(",")}`);
  }
  const persons = await textOf("GET", "/api/runs/smoke-child/workspace", MASTER);
  check("review fix 1 (control): a person's workspace answer is not changed by the lane", persons.status === 200 && persons.text.includes(PRINTED));

  // Fix 2: a scoped-token GET causes no writes. Measured on the runtime
  //        config, where both side effects a read can cause would land.
  const configBefore = configSnapshot();
  for (const [who, path] of [
    [statusToken, "/api/runs"], [statusToken, "/api/runs/smoke-a"],
    [contentToken, "/api/runs/smoke-a/result"], [contentToken, "/api/runs/smoke-a/workspace"], [contentToken, "/api/runs/smoke-a/findings"], [contentToken, "/api/runs/smoke-parent/thread"], [contentToken, "/api/runs/smoke-active/live"],
  ]) {
    const served = await textOf("GET", path, who);
    check(`review fix 2: a scoped GET ${path.replace("/api/runs/", "")} is served`, served.status === 200, String(served.status));
  }
  check("review fix 2: the runtime config is byte for byte unchanged after scoped GETs of every route — no forge request, no watch heartbeat", configSnapshot() === configBefore, "the runtime config changed");
  await textOf("GET", "/api/runs/smoke-active/live", MASTER);
  check("review fix 2 (control): a person's live read does write the heartbeat", configSnapshot() !== configBefore);

  // Fix 3: the list counts nothing but the caller's own runs.
  check("review fix 3: GET /api/runs answers runs, total, offset and limit — no count of other repositories' runs", JSON.stringify(Object.keys(list.json ?? {}).sort()) === JSON.stringify(["limit", "offset", "runs", "total"]) && list.json?.total === ACME_NEWEST_FIRST.length, list.text.slice(0, 200));

  // Fix 4: ancestor content that is served is audited as read. A dedicated
  //        token, so its rows are exactly its one read.
  const auditToken = await mint("smoke-audit", ["runs:content"]);
  const childResult = await textOf("GET", "/api/runs/smoke-child/result", auditToken.plaintext);
  const auditMine = auditRows().filter((row) => row.tokenId === auditToken.id).map((row) => `${row.runId}:${row.view}`).sort();
  check("review fix 4: reading a child's result serves the parent's content and records a row for each", childResult.status === 200 && childResult.text.includes("PARENT") && JSON.stringify(auditMine) === JSON.stringify(["smoke-child:content", "smoke-parent:content"]), `${childResult.status} ${JSON.stringify(auditMine)}`);

  // Fix 5: the status view carries no free text.
  const named = await textOf("GET", "/api/runs/smoke-branch", statusToken);
  const own = await call("GET", "/api/runs/smoke-a", { bearer: statusToken });
  check("review fix 5: a human-named branch is left out of the status view, and `base` is never carried", named.status === 200 && !named.text.includes("globex") && !/"branch"/.test(named.text), named.text.slice(0, 300));
  check("review fix 5: Ship's own work branch is carried with its commits", own.status === 200 && own.json?.branch?.name === "ship/smoke-a" && /^[0-9a-f]{40}$/.test(own.json?.branch?.pushed ?? "") && !/base/.test(JSON.stringify(own.json?.branch ?? {})), own.text.slice(0, 300));

  // ── the master credential is unchanged ───────────────────────────────
  const settingsPage = await textOf("GET", "/settings", MASTER);
  check("the master token still opens Settings, listing every token", settingsPage.status === 200 && /API tokens/.test(settingsPage.text) && /smoke-status/.test(settingsPage.text) && /smoke-content/.test(settingsPage.text));
  check("and the page shows no plaintext and no hash", ![statusToken, contentToken, auditToken.plaintext].some((token) => settingsPage.text.includes(token)) && !/tokenHash/.test(settingsPage.text));

  const contentId = mintContent.id;
  check("revoking answers 200", (await call("POST", `/api/tokens/${contentId}/revoke`, { bearer: MASTER })).status === 200);
  check("and the revoked token authenticates nobody on its next request", (await call("GET", "/api/runs/smoke-a/result", { bearer: contentToken })).status === 401);
  check("revoking an unknown id is 404", (await call("POST", "/api/tokens/no-such-id/revoke", { bearer: MASTER })).status === 404);
  check("the status token still works", (await call("GET", "/api/runs/smoke-a", { bearer: statusToken })).status === 200);

  // ── what is at rest, and what the server said ────────────────────────
  const tokensFile = readFileSync(join(state, "api-tokens.json"), "utf8");
  check("the token file holds a hash and no plaintext", /"tokenHash": ?"[0-9a-f]{64}"/.test(tokensFile) && ![statusToken, contentToken, auditToken.plaintext].some((token) => tokensFile.includes(token)));
  const rows = auditRows();
  const mintedIds = new Set([mintStatus.id, mintContent.id, auditToken.id]);
  const acme = new Set(ACME_NEWEST_FIRST);
  check("every audit row names a minted token, a run it may read, and a view", rows.length > 0 && rows.every((row) => mintedIds.has(row.tokenId) && acme.has(row.runId) && (row.view === "status" || row.view === "content") && Number.isFinite(Date.parse(row.at))), `${rows.length} rows`);
  check("a refused read wrote nothing about the other repository", !rows.some((row) => row.runId === "smoke-b" || row.runId === "smoke-b-child" || row.runId === "run-nope"));
  check("the server log holds no token plaintext and no run text", !serverLog.includes("tps_") && !LEAKS.some((leak) => serverLog.includes(leak)) && !/TASK about/.test(serverLog));
} finally {
  server.kill("SIGTERM");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 35_000))]);
  if (server.exitCode === null) server.kill("SIGKILL");
  rmSync(state, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nscoped-token smoke passed" : `\nscoped-token smoke FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
