import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WorkflowEvent } from "@neutron-build/workflow";
import type { ReadAuditEntry, ShipRuntime } from "teploy-ship/runtime";

const MASTER = "run-read-tests-master-token";
process.env.SHIP_WEB_TOKEN = MASTER;
process.env.TEPLOY_SHIP_STATE = mkdtempSync(join(tmpdir(), "ship-run-read-"));
process.env.SHIP_STORE = "file";
// A secret this (web) process holds, planted in a run's output: the exact-value
// half of the redaction must rewrite it by value, whatever it looks like.
process.env.SHIP_LIVE_WEB_TOKEN = "web-side-secret-value-98765";

registerHooks({
  load(url, context, next) {
    if (/\.svg(\?|$)/.test(url)) return { format: "module", source: 'export default "/favicon.svg";', shortCircuit: true };
    return next(url, context);
  },
});

const { shipRuntime } = await import("./store.server.js");
const { issueSession, SESSION_COOKIE, currentUser } = await import("./session.server.js");
/** One live session per principal shape, minted once: a session is a server-side record now, and its cookie names it. */
const VIEWER_COOKIE = `${SESSION_COOKIE}=${await issueSession({ user: "vic", role: "viewer" }, "sso")}`;
const { CONTENT_TEXT_LIMIT, scrubDeep } = await import("./run-read.server.js");
const runtime = (await shipRuntime()) as ShipRuntime;

type RunLoader = (args: { request: Request; params: Record<string, string>; context: undefined }) => Promise<Response>;
async function loaderOf(path: string): Promise<RunLoader> {
  return (await import(path)).loader as unknown as RunLoader;
}
const listRoute = await loaderOf("../routes/api/runs/index.js");
const statusRoute = await loaderOf("../routes/api/runs/[id]/index.js");
const resultRoute = await loaderOf("../routes/api/runs/[id]/result.js");
const workspaceRoute = await loaderOf("../routes/api/runs/[id]/workspace.js");
const findingsRoute = await loaderOf("../routes/api/runs/[id]/findings.js");
const threadRoute = await loaderOf("../routes/api/runs/[id]/thread.js");
const liveRoute = await loaderOf("../routes/api/runs/[id]/live.js");
const artifactRoute = await loaderOf("../routes/api/artifacts/[id].js");
const { liveOutputKey, liveWatchKey } = await import("../../../dist/live-view.js");
const { requestKey } = await import("../../../dist/workspace-requests.js");

const A = "https://github.com/acme/api.git";
const B = "https://github.com/other/api.git";
const AT = "2026-11-30T12:00:00.000Z";
/** A provider-token shape the pattern rules know. */
const PATTERN_SECRET = "sk-abcdefghijklmnopqrstuvwx";
/** This process's own secret (set above): rewritten by exact value. */
const ENV_SECRET = process.env.SHIP_LIVE_WEB_TOKEN;

type Free = { branch?: string; base?: string; model?: string; mode?: string; outcome?: string; status?: string; eventName?: string; step?: string; prUrl?: string; finding?: string; usageGarbage?: boolean };
type Spec = {
  runId: string;
  repo: string;
  metaRepo: string;
  parent?: string;
  marker: string;
  ending?: "finished" | "failed" | "cancelled" | "max-steps" | "waiting" | "step-failed";
  /** Seconds after AT this run was last updated: the list is newest first, so this fixes its order. */
  tick: number;
  /** Still executing: no ending is recorded and the state is "running". */
  active?: boolean;
  /** Free text planted where a status field is read from, to prove the status view does not carry it. */
  free?: Free;
};

async function writeRun(spec: Spec): Promise<void> {
  const m = spec.marker;
  const free = spec.free ?? {};
  const updatedAt = new Date(Date.parse(AT) + spec.tick * 1000).toISOString();
  const input = { task: `${m} task text about ${PATTERN_SECRET}`, userMessage: `${m} task text about ${PATTERN_SECRET}`, mode: free.mode ?? "scan", repo: spec.repo, ...(spec.parent ? { parentRunId: spec.parent } : {}) };
  const events: WorkflowEvent[] = [
    { v: 1, seq: 0, type: "run-started", at: AT, data: { workflow: "ship", input } },
    { v: 1, seq: 1, type: "step-completed", name: "repo-setup", at: AT, data: { result: { branch: free.branch ?? `ship/${spec.runId}`, base: free.base ?? "main", headSha: "b".repeat(40), baseSha: "c".repeat(40) } } },
    { v: 1, seq: 2, type: "step-completed", name: "plan-think", at: AT, data: { result: { text: `${m} PLAN: do the thing` } } },
    { v: 1, seq: 3, type: "step-completed", name: "turn-0-think", at: AT, data: { result: { text: `${m} thinking about it\n\`\`\`bash\necho hi\n\`\`\`` } } },
    { v: 1, seq: 4, type: "step-completed", name: "turn-0-exec", at: AT, data: { result: { exitCode: 0, stdout: `${m} output\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature\nTOKEN=${ENV_SECRET}\nSHIP_WEB_TOKEN=${MASTER}\n`, stderr: "" } } },
    // A steering note a person sent mid-run: free text the thread view carries verbatim.
    { v: 1, seq: 5, type: "step-completed", name: "turn-0-steer", at: AT, data: { result: [`${m} steer: the key is GH_TOKEN=${PATTERN_SECRET}`] } },
    { v: 1, seq: 6, type: "step-completed", name: "repo-push", at: AT, data: { result: { kind: "pushed", sha: "d".repeat(40), diff: `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+${m} new line\n` } } },
    { v: 1, seq: 7, type: "step-completed", name: "repo-pr", at: AT, data: { result: { url: free.prUrl ?? `https://github.com/${spec.metaRepo}/pull/7`, number: 7 } } },
    { v: 1, seq: 8, type: "step-completed", name: "tests", at: AT, data: { result: { kind: "passed", command: "pnpm test", exitCode: 0, output: `${m} 12 tests passed` } } },
    { v: 1, seq: 9, type: "step-completed", name: "scan-findings", at: AT, data: { result: { findings: [{ severity: "high", title: `${m} finding`, detail: free.finding ?? `${m} finding detail`, file: "x.ts", line: 3 }], errors: [], found: true } } },
  ];
  let status = spec.active ? "running" : "completed";
  const ending = spec.active ? "running" : (spec.ending ?? "finished");
  if (ending === "finished") {
    const recorded = free.usageGarbage ? { inputTokens: "lots", outputTokens: -3, totalTokens: Number.NaN } : { inputTokens: 100, outputTokens: 50, totalTokens: 150, cacheReadTokens: 10 };
    events.push({ v: 1, seq: 10, type: "run-completed", at: AT, data: { output: { summary: `${m} summary`, agentSummary: `${m} agent summary`, status: free.outcome ?? "finished", pr: `https://github.com/${spec.metaRepo}/pull/7`, usage: recorded, turns: 1 } } });
  } else if (ending === "max-steps") {
    events.push({ v: 1, seq: 10, type: "run-completed", at: AT, data: { output: { summary: `${m} ran out of turns`, status: free.outcome ?? "max-steps", usage: { inputTokens: 900, outputTokens: 400, totalTokens: 1300 }, turns: 40 } } });
  } else if (ending === "step-failed") {
    // The run stopped at a failed step and recorded nothing after it.
    events.splice(1);
    events.push({ v: 1, seq: 1, type: "step-failed", name: free.step ?? "repo-setup", at: AT, data: { error: { message: `${m} git step failed (exit 128)` }, attempt: 1 } });
    status = "failed";
  } else if (ending === "failed") {
    events.splice(1); // nothing after the start
    events.push({ v: 1, seq: 1, type: "step-failed", name: free.step ?? "repo-setup", at: AT, data: { error: { message: `${m} git step failed (exit 128)` }, attempt: 1 } });
    events.push({ v: 1, seq: 2, type: "run-failed", at: AT, data: { error: { detail: `${m} the workflow threw` } } });
    status = "failed";
  } else if (ending === "cancelled") {
    events.push({ v: 1, seq: 10, type: "run-cancelled", at: AT, data: { reason: `${m} not needed any more` } });
    status = "cancelled";
  } else if (ending === "waiting") {
    events.push({ v: 1, seq: 10, type: "event-waiting", name: "turn-2-ask", at: AT, data: {} });
    status = "waiting";
  }
  for (const event of events) await runtime.store.append(spec.runId, event);
  await runtime.saveMeta({ runId: spec.runId, task: `${m} task`, status: free.status ?? status, model: free.model ?? "zai/glm-5.3", createdAt: AT, updatedAt, claimedAt: AT, ...((free.status ?? status) === "waiting" ? { eventName: free.eventName ?? "turn-2-ask" } : {}), repo: spec.metaRepo });
}

await writeRun({ runId: "run-a", repo: A, metaRepo: "acme/api", marker: "AAA", tick: 0 });
await writeRun({ runId: "run-a2", repo: A, metaRepo: "acme/api", parent: "run-a", marker: "A2A2", tick: 1 });
await writeRun({ runId: "run-b", repo: B, metaRepo: "other/api", marker: "BBB", tick: 2 });
await writeRun({ runId: "run-b-child", repo: B, metaRepo: "other/api", parent: "run-b", marker: "B2B2", tick: 3 });
// A repo-A run whose parent is a repo-B run.
await writeRun({ runId: "run-x", repo: A, metaRepo: "acme/api", parent: "run-b", marker: "XXX", tick: 4 });
await writeRun({ runId: "run-fail", repo: A, metaRepo: "acme/api", marker: "FAILMARK", ending: "failed", tick: 5 });
await writeRun({ runId: "run-cancel", repo: A, metaRepo: "acme/api", marker: "CANCMARK", ending: "cancelled", tick: 6 });
await writeRun({ runId: "run-max", repo: A, metaRepo: "acme/api", marker: "MAXMARK", ending: "max-steps", tick: 7 });
await writeRun({ runId: "run-wait", repo: A, metaRepo: "acme/api", marker: "WAITMARK", ending: "waiting", tick: 8 });
/** The acme runs, newest first — the order a status-only token's list has. */
const ACME_NEWEST_FIRST = ["run-wait", "run-max", "run-cancel", "run-fail", "run-x", "run-a2", "run-a"];

const tokStatus = await runtime.apiTokens.create({ name: "status-only", capabilities: ["runs:status"], repos: ["acme/api"], createdBy: "admin" });
const tokContent = await runtime.apiTokens.create({ name: "reader", capabilities: ["runs:status", "runs:content"], repos: ["acme/api"], createdBy: "admin" });

type Who = "master" | "viewer" | "status" | "content";
function as(who: Who, path: string): Request {
  const headers = new Headers({ "sec-fetch-site": "same-origin" });
  if (who === "master") headers.set("authorization", `Bearer ${MASTER}`);
  else if (who === "viewer") headers.set("cookie", VIEWER_COOKIE);
  else headers.set("authorization", `Bearer ${(who === "status" ? tokStatus : tokContent).plaintext}`);
  return new Request(`http://ship.internal${path}`, { headers });
}
const call = (loader: RunLoader, who: Who, path: string, id = "x"): Promise<Response> => answer(() => loader({ request: as(who, path), params: { id }, context: undefined }));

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

/** Every marker a fixture hides in a content field; none may appear in a status payload. */
const MARKERS = ["AAA", "A2A2", "BBB", "B2B2", "XXX", "FAILMARK", "CANCMARK", "MAXMARK", "WAITMARK", PATTERN_SECRET, ENV_SECRET!, "agent summary", "finding detail", "tests passed", "PLAN:", "diff --git", "new line"];
/** The content view's own field names: none may be a key of a status payload. */
const CONTENT_FIELDS = ["task", "plan", "question", "summary", "conversation", "diffs", "findings", "findingsNotes", "verification", "timeline", "steps", "message", "ancestors"];

/** Every key anywhere in a JSON value. */
function keysEverywhere(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) keysEverywhere(item, into);
  else if (value !== null && typeof value === "object") for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    into.add(key);
    keysEverywhere(item, into);
  }
  return into;
}

// ── Acceptance: a status-only token never receives any content field ─────

test("a status-only token receives the status view and not one content field — asserted on the serialized payload", async () => {
  const response = await call(statusRoute, "status", "/api/runs/run-a", "run-a");
  assert.equal(response.status, 200);
  const raw = await response.text();
  for (const marker of MARKERS) assert.ok(!raw.includes(marker), `status payload carries "${marker}"`);
  for (const field of CONTENT_FIELDS) assert.ok(!keysEverywhere(JSON.parse(raw)).has(field), `status payload has a "${field}" key`);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("the status view is what the brief lists: id, repo, state, timestamps, branch and pull request, cost and usage, error class", async () => {
  const view = JSON.parse(await (await call(statusRoute, "status", "/api/runs/run-a", "run-a")).text()) as Record<string, any>;
  assert.equal(view.runId, "run-a");
  assert.equal(view.repo, "acme/api");
  assert.equal(view.state, "completed");
  assert.equal(view.outcome, "finished");
  assert.equal(view.error, undefined);
  assert.equal(view.createdAt, AT);
  assert.equal(view.updatedAt, AT);
  assert.equal(view.claimedAt, AT);
  assert.equal(view.finishedAt, AT);
  assert.equal(view.model, "zai/glm-5.3");
  assert.equal(view.harness, "native");
  assert.equal(view.mode, "scan");
  assert.equal(view.parentRunId, undefined);
  assert.deepEqual(view.pr, { number: 7, url: "https://github.com/acme/api/pull/7" });
  // Ship's own work branch and its commits. `base` is not carried: a base
  // branch is usually a person's name for something (owner decision, fix round).
  assert.deepEqual(view.branch, { name: "ship/run-a", checkedOut: "b".repeat(40), pushed: "d".repeat(40) });
  assert.equal(view.turns, 1);
  assert.equal(typeof view.cost.usd, "number");
  assert.ok(view.cost.usd >= 0);
  assert.equal(typeof view.cost.priced, "boolean");
  assert.equal(view.cost.unpriced, false);
  assert.deepEqual(view.usage, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10 });
  // Person-level data is not status either.
  for (const absent of ["actor", "actorKind", "approvedBy", "source", "ranOn", "task"]) assert.equal(view[absent], undefined, absent);
});

test("the error class is a closed vocabulary: failed, cancelled, max-steps — with the step that failed — and waiting names its park", async () => {
  const failed = JSON.parse(await (await call(statusRoute, "status", "/api/runs/run-fail", "run-fail")).text()) as { state: string; error?: { class: string; step?: string } };
  assert.equal(failed.state, "failed");
  assert.deepEqual(failed.error, { class: "failed" }, "the workflow threw: the class, never the message");
  const cancelled = JSON.parse(await (await call(statusRoute, "status", "/api/runs/run-cancel", "run-cancel")).text()) as { error?: { class: string } };
  assert.deepEqual(cancelled.error, { class: "cancelled" });
  const max = JSON.parse(await (await call(statusRoute, "status", "/api/runs/run-max", "run-max")).text()) as { state: string; outcome?: string; error?: { class: string }; turns?: number };
  assert.equal(max.state, "completed");
  assert.equal(max.outcome, "max-steps");
  assert.deepEqual(max.error, { class: "max-steps" });
  assert.equal(max.turns, 40);
  const waiting = JSON.parse(await (await call(statusRoute, "status", "/api/runs/run-wait", "run-wait")).text()) as { state: string; waitingOn?: string; finishedAt?: string };
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.waitingOn, "turn-2-ask");
  assert.equal(waiting.finishedAt, undefined);
});

test("the result view carries the content: task, plan, conversation, diffs, summary, findings, verification, timeline, steps — redacted once at the boundary", async () => {
  const response = await call(resultRoute, "content", "/api/runs/run-a2/result", "run-a2");
  assert.equal(response.status, 200);
  const raw = await response.text();
  const { status, content } = JSON.parse(raw) as { status: Record<string, any>; content: Record<string, any> };
  assert.equal(status.runId, "run-a2", "the result view is the status view and, beside it, the content view");
  assert.equal(content.task, "A2A2 task text about sk-[redacted]", "the task text, with the provider token rewritten");
  assert.match(content.plan, /A2A2 PLAN/);
  assert.equal(content.summary, "A2A2 agent summary");
  assert.ok(content.conversation.some((m: { text: string }) => m.text.includes("A2A2")), "the conversation");
  assert.equal(content.diffs.length, 1);
  assert.match(content.diffs[0].diff, /A2A2 new line/);
  assert.equal(content.findings.length, 1);
  assert.equal(content.findings[0].title, "A2A2 finding");
  assert.ok(content.verification.checks.some((c: { name: string; state: string }) => c.name === "Tests" && c.state === "passed"));
  assert.ok(content.timeline.some((item: { kind: string; summary?: string }) => item.kind === "turn" && item.summary?.includes("echo hi")), "what the agent did, turn by turn");
  assert.ok(content.steps.some((step: { name: string }) => step.name === "repo-push"));
  assert.deepEqual(content.ancestors.map((a: { runId: string }) => a.runId), ["run-a"], "the earlier run of the thread, viewable");

  // The existing redaction, applied: the pattern shapes and this process's
  // own secret value. (The pattern pass then re-redacts the first word of the
  // label the exact-value pass wrote — `TOKEN=[redacted] SHIP_LIVE_WEB_TOKEN]`
  // — which is redact.ts's established shape; the value is gone either way.)
  for (const secret of [PATTERN_SECRET, ENV_SECRET!, "Bearer eyJhbGciOiJIUzI1NiJ9"]) assert.ok(!raw.includes(secret!), `"${secret}" survived redaction`);
  assert.match(raw, /sk-\[redacted\]/);
  assert.match(raw, /SHIP_LIVE_WEB_TOKEN\]/, "the env secret was rewritten by exact value");
  assert.match(raw, /Bearer \[redacted\]/);
});

test("a result for a run that ended without one carries the log's own words for it, next to the class", async () => {
  const failed = JSON.parse(await (await call(resultRoute, "content", "/api/runs/run-fail/result", "run-fail")).text()) as { status: { error: { class: string } }; content: { error?: { class: string; message: string } } };
  assert.deepEqual(failed.status.error, { class: "failed" });
  assert.equal(failed.content.error?.class, "failed");
  assert.equal(failed.content.error?.message, "FAILMARK the workflow threw");
  const cancelled = JSON.parse(await (await call(resultRoute, "content", "/api/runs/run-cancel/result", "run-cancel")).text()) as { content: { error?: { message: string } } };
  assert.equal(cancelled.content.error?.message, "CANCMARK not needed any more");
});

test("a status-only token is refused the result by the route gate, and a content token may read the status", async () => {
  assert.equal((await call(resultRoute, "status", "/api/runs/run-a/result", "run-a")).status, 403);
  assert.equal((await call(statusRoute, "content", "/api/runs/run-a", "run-a")).status, 200, "runs:content is the wider grant and includes status");
});

test("a token gets 404, the same as an unknown run, for a run outside its allowlist; a status-only token's result request is the gate's 403, run or no run", async () => {
  for (const who of ["status", "content"] as const) {
    for (const runId of ["run-b", "run-b-child"]) {
      const refused = await call(statusRoute, who, `/api/runs/${runId}`, runId);
      const unknown = await call(statusRoute, who, "/api/runs/run-nope", "run-nope");
      assert.equal(refused.status, 404, `${who} status ${runId}`);
      assert.equal((await refused.text()).split(runId).join("<id>"), (await unknown.text()).split("run-nope").join("<id>"), `${who} status ${runId}: indistinguishable from an unknown run`);
      if (who === "content") {
        const deniedResult = await call(resultRoute, who, `/api/runs/${runId}/result`, runId);
        assert.equal(deniedResult.status, 404, `${who} result ${runId}`);
        assert.equal((await deniedResult.text()).split(runId).join("<id>"), (await (await call(resultRoute, who, "/api/runs/run-nope/result", "run-nope")).text()).split("run-nope").join("<id>"), `${who} result ${runId}: indistinguishable from an unknown run`);
      }
    }
  }
  // The result route refuses a status-only token before it looks at any run,
  // so the answer is the same for a run it may not view and one it may.
  assert.equal((await call(resultRoute, "status", "/api/runs/run-b/result", "run-b")).status, 403);
  assert.equal((await call(resultRoute, "status", "/api/runs/run-a/result", "run-a")).status, 403);
});

test("the list is status only, scoped to the allowlist, newest first, filterable and bounded", async () => {
  const response = await call(listRoute, "status", "/api/runs");
  assert.equal(response.status, 200);
  const raw = await response.text();
  for (const marker of ["BBB", "B2B2"]) assert.ok(!raw.includes(marker), `the list carries "${marker}"`);
  const body = JSON.parse(raw) as { runs: Array<Record<string, any>>; total: number; offset: number; limit: number; scanned: number };
  assert.equal(body.offset, 0);
  assert.equal(body.limit, 20);
  assert.equal(body.total, body.runs.length, "every acme run fits one page");
  assert.ok(body.runs.length >= 7, "seven acme runs exist");
  assert.ok(!body.runs.some((r) => r.repo !== "acme/api"), "only the allowlisted repository");
  for (const run of body.runs) {
    assert.equal(run.runId.startsWith("run-b"), false);
    for (const field of CONTENT_FIELDS) assert.equal(field in run, false, `list item has a "${field}" field`);
    assert.equal(run.repo, "acme/api");
    assert.equal(run.state.length > 0, true);
    assert.equal(run.createdAt, AT);
    // List items carry what the metadata records; the log-derived fields
    // are on the single-run status endpoint.
    assert.equal(run.pr, undefined);
    assert.equal(run.cost, undefined);
    assert.equal(run.usage, undefined);
  }
  const ids = body.runs.map((r) => r.runId);
  assert.deepEqual(ids, ACME_NEWEST_FIRST, "every acme run, newest first");

  // Filters.
  const failedOnly = JSON.parse(await (await call(listRoute, "status", "/api/runs?state=failed")).text()) as { runs: { runId: string }[]; total: number };
  assert.deepEqual(failedOnly.runs.map((r) => r.runId), ["run-fail"]);
  assert.equal(failedOnly.total, 1);
  const other = JSON.parse(await (await call(listRoute, "status", "/api/runs?repo=other/api")).text()) as { runs: unknown[]; total: number };
  assert.deepEqual(other.runs, [], "another repository is outside the allowlist");
  assert.equal(other.total, 0);
  const byUrl = JSON.parse(await (await call(listRoute, "status", "/api/runs?repo=https://github.com/Acme/API.git&state=cancelled")).text()) as { runs: { runId: string }[] };
  assert.deepEqual(byUrl.runs.map((r) => r.runId), ["run-cancel"], "a clone URL spells the same repository");

  // Paging.
  const first = JSON.parse(await (await call(listRoute, "status", "/api/runs?limit=3")).text()) as { runs: { runId: string }[]; limit: number };
  const second = JSON.parse(await (await call(listRoute, "status", "/api/runs?limit=3&offset=3")).text()) as { runs: { runId: string }[] };
  assert.equal(first.limit, 3);
  assert.equal(first.runs.length, 3);
  assert.equal(second.runs.length, 3);
  assert.ok(!second.runs.some((r) => first.runs.some((f) => f.runId === r.runId)), "pages do not overlap");
  const capped = JSON.parse(await (await call(listRoute, "status", "/api/runs?limit=1000")).text()) as { limit: number };
  assert.equal(capped.limit, 100, "the limit is capped");

  // Bad queries.
  assert.equal((await call(listRoute, "status", "/api/runs?limit=-1")).status, 400);
  assert.equal((await call(listRoute, "status", "/api/runs?limit=abc")).status, 400);
  assert.equal((await call(listRoute, "status", "/api/runs?repo=not-a-repo")).status, 400);
});

test("a person lists every repository on the same endpoints, and the master token is unchanged", async () => {
  for (const who of ["master", "viewer"] as const) {
    const body = JSON.parse(await (await call(listRoute, who, "/api/runs")).text()) as { runs: { repo: string }[]; total: number };
    assert.ok(body.runs.some((r) => r.repo === "other/api"), `${who}: every repository`);
    assert.ok(body.runs.some((r) => r.repo === "acme/api"));
    assert.equal((await call(statusRoute, who, "/api/runs/run-b", "run-b")).status, 200);
    const result = await call(resultRoute, who, "/api/runs/run-b/result", "run-b");
    assert.equal(result.status, 200);
    assert.match(await result.text(), /BBB agent summary/, "a person's content is the page's projection, redacted at the boundary like the token's");
  }
});

test("a lineage reference to a run the token may not read is left out of the status view", async () => {
  const view = JSON.parse(await (await call(statusRoute, "status", "/api/runs/run-x", "run-x")).text()) as { runId: string; parentRunId?: string; repo: string };
  assert.equal(view.runId, "run-x");
  assert.equal(view.repo, "acme/api");
  assert.equal(view.parentRunId, undefined);
  const persons = JSON.parse(await (await call(statusRoute, "viewer", "/api/runs/run-x", "run-x")).text()) as { parentRunId?: string };
  assert.equal(persons.parentRunId, "run-b", "a person's status view names the parent, as the page does");
});

// ── Read audit ───────────────────────────────────────────────────────────

test("each endpoint records the view it served: status for the list and the status view, content for the result", async () => {
  // A bound past any row count: recent() returns the newest 100 by default,
  // and the list test above has already written more than that.
  const before = (await runtime.readAudit.recent(1_000_000)).length;
  await call(listRoute, "status", "/api/runs?limit=2");
  await call(statusRoute, "status", "/api/runs/run-a", "run-a");
  await call(resultRoute, "content", "/api/runs/run-a/result", "run-a");
  await call(statusRoute, "content", "/api/runs/run-a2", "run-a2");
  // Nothing below writes a row.
  await call(resultRoute, "status", "/api/runs/run-a/result", "run-a");
  await call(statusRoute, "status", "/api/runs/run-b", "run-b");
  await call(listRoute, "master", "/api/runs?limit=2");
  await call(statusRoute, "viewer", "/api/runs/run-a", "run-a");
  const all = await runtime.readAudit.recent(1_000_000);
  const rows = all.slice(0, all.length - before) as ReadAuditEntry[];
  // The rows a list call writes share one timestamp, so their order among
  // themselves is a tie; what matters is which reads were recorded.
  assert.deepEqual(
    rows.map((r) => `${r.tokenId}:${r.runId}:${r.view}`).sort(),
    [
      `${tokStatus.token.id}:run-wait:status`, // the list's first page: two runs, two reads
      `${tokStatus.token.id}:run-max:status`,
      `${tokStatus.token.id}:run-a:status`, // the status view
      `${tokContent.token.id}:run-a:content`, // the result view
      `${tokContent.token.id}:run-a2:status`, // the status view, for a content token
    ].sort(),
  );
});

test("a list whose audit rows cannot all be written is refused whole", async () => {
  const { runListResponse } = await import("./run-read.server.js");
  const { currentUser } = await import("./session.server.js");
  const principal = (await currentUser(as("status", "/api/runs")))!;
  assert.ok(principal.token !== undefined);
  const broken = { ...runtime, readAudit: { record: async (): Promise<void> => { throw new Error("disk full"); } } as unknown as ShipRuntime["readAudit"] };
  const response = await runListResponse({ runtime: broken }, principal, new URLSearchParams("limit=3"));
  assert.equal(response.status, 503);
  assert.ok(!(await response.text()).includes("acme"), "no run is listed");
});

// ── Read audit retention ─────────────────────────────────────────────────

test("a scoped read prunes the audit of rows past the window — its own row first, the sweep off the read's path; a person's read never reaches it", async () => {
  const { MemoryReadAuditStore } = await import("teploy-ship/runtime");
  const { auditReads, recordReads } = await import("./run-read.server.js");
  const { currentUser } = await import("./session.server.js");
  const token = (await currentUser(as("status", "/api/runs")))!;
  const person = (await currentUser(as("viewer", "/api/runs")))!;
  assert.ok(token.token !== undefined && person.token === undefined);

  const saved = process.env.SHIP_READ_AUDIT_RETENTION_DAYS;
  process.env.SHIP_READ_AUDIT_RETENTION_DAYS = "1";
  try {
    const audit = new MemoryReadAuditStore();
    const now = Date.now();
    const twoDaysAgo = new Date(now - 2 * 86_400_000).toISOString();
    await audit.record({ tokenId: token.token.id, runId: "run-old", view: "status", at: twoDaysAgo });

    // A person's read records nothing and prunes nothing: the old row is still there.
    await recordReads({ readAudit: audit }, person, [{ runId: "run-person", view: "status" }], new Date(now).toISOString());
    assert.deepEqual((await audit.recent()).map((r) => r.runId), ["run-old"]);

    // A scoped read under a one-day window: served, its row written, and the
    // two-day-old row gone. The sweep is fire-and-forget; one turn of the
    // event loop lets it land.
    assert.equal(await auditReads({ runtime: { loadMeta: async () => null, readAudit: audit }, now: () => now }, token, "status", ["run-new"]), null, "served");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual((await audit.recent()).map((r) => r.runId), ["run-new"], "the expired row went; the read's own row stays");
  } finally {
    if (saved === undefined) delete process.env.SHIP_READ_AUDIT_RETENTION_DAYS;
    else process.env.SHIP_READ_AUDIT_RETENTION_DAYS = saved;
  }
});

test("a prune that fails costs the read nothing: the row is recorded, the read is served, and nothing is left unhandled", async () => {
  const { auditReads } = await import("./run-read.server.js");
  const { currentUser } = await import("./session.server.js");
  const token = (await currentUser(as("status", "/api/runs")))!;
  assert.ok(token.token !== undefined);
  const recorded: string[] = [];
  const audit = {
    record: async (row: ReadAuditEntry): Promise<void> => { recorded.push(row.runId); },
    recent: async () => [],
    prune: async (): Promise<number> => { throw new Error("disk full"); },
  };
  assert.equal(await auditReads({ runtime: { loadMeta: async () => null, readAudit: audit } }, token, "status", ["run-served"]), null, "not the 503 an unrecordable read gets");
  assert.deepEqual(recorded, ["run-served"], "the row was written before the sweep was asked for");
  await new Promise((resolve) => setImmediate(resolve));
});

// ── scrubDeep ────────────────────────────────────────────────────────────

test("scrubDeep rewrites every string at any depth, bounds it, and leaves other values alone", () => {
  const out = scrubDeep({
    list: [`x ${PATTERN_SECRET} y`, { b: `TOKEN=${ENV_SECRET}` }, 7, true, null],
    // Longer than a diff's bound (ten times the text limit), so it is cut.
    diff: "z".repeat(CONTENT_TEXT_LIMIT * 12),
    deep: { c: "Authorization: Bearer abc" },
  }) as { list: [string, { b: string }, number, boolean, null]; diff: string; deep: { c: string } };
  assert.equal(out.list[0], "x sk-[redacted] y");
  assert.ok(!out.list[1].b.includes(ENV_SECRET!) && out.list[1].b.includes("[redacted"), "the env secret is rewritten by exact value");
  assert.equal(out.list[2], 7);
  assert.equal(out.list[3], true);
  assert.equal(out.list[4], null);
  assert.ok(out.deep.c.includes("[redacted]"));
  assert.ok(out.diff.length < CONTENT_TEXT_LIMIT * 10 + 100, "a diff is bounded at ten times the text limit (plus clamp's marker)");
  assert.ok(out.diff.includes("characters omitted"), "bounded by clamp, which says so");
  const long = scrubDeep({ text: "q".repeat(CONTENT_TEXT_LIMIT * 2) }) as { text: string };
  assert.ok(long.text.length < CONTENT_TEXT_LIMIT * 2 && long.text.includes("characters omitted"), "any other string is bounded at the text limit");
  assert.equal(scrubDeep("plain"), "plain");
  assert.equal(scrubDeep(undefined), undefined);
});

// ── Independent review (fix round): each test asserts the FIXED behaviour ──
//
// Fixtures are written inside the tests, not at load: the list tests above
// assert an exact set of runs.

/** Every string no content route may hand a scoped token verbatim. */
const LEAKS: readonly string[] = [PATTERN_SECRET, ENV_SECRET!, MASTER, "Bearer eyJhbGciOiJIUzI1NiJ9"];
const A2 = "acme/api";

/** Every route that answers run content, as one list so a new one cannot be forgotten here. */
const CONTENT_ROUTES: Array<{ name: string; run: (who: Who, runId: string) => Promise<Response> }> = [
  { name: "result", run: (who, runId) => call(resultRoute, who, `/api/runs/${runId}/result`, runId) },
  { name: "workspace", run: (who, runId) => call(workspaceRoute, who, `/api/runs/${runId}/workspace`, runId) },
  { name: "findings", run: (who, runId) => call(findingsRoute, who, `/api/runs/${runId}/findings`, runId) },
  { name: "thread", run: (who, runId) => call(threadRoute, who, `/api/runs/${runId}/thread`, runId) },
  { name: "live", run: (who, runId) => call(liveRoute, who, `/api/runs/${runId}/live`, runId) },
];

test("review fix 1: no content route hands a scoped token a printed secret or this process's own master token", async () => {
  // The defect: /result scrubbed its body and /workspace served the same run's
  // log verbatim — including a printed SHIP_WEB_TOKEN, the admin credential,
  // to a read-only token. Every content route now goes through one function.
  await writeRun({ runId: "run-leak", repo: A, metaRepo: A2, marker: "LEAK", tick: 40, active: true, free: { finding: `LEAK finding GH_TOKEN=${PATTERN_SECRET}` } });
  await runtime.config.set(liveOutputKey("run-leak"), JSON.stringify({ runId: "run-leak", command: `LEAK curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature"`, startedAt: AT, lastChunkAt: AT, at: AT, running: true, output: `LEAK building\nSHIP_WEB_TOKEN=${MASTER}\nTOKEN=${ENV_SECRET}\n`, truncated: false }));
  for (const route of CONTENT_ROUTES) {
    const response = await route.run("content", "run-leak");
    assert.equal(response.status, 200, `${route.name} as a content token`);
    const text = await response.text();
    assert.ok(text.includes("LEAK"), `${route.name}: served the run's content`);
    for (const leak of LEAKS) assert.ok(!text.includes(leak), `${route.name}: handed a scoped token "${leak.slice(0, 20)}…" verbatim`);
    assert.match(text, /\[redacted/, `${route.name}: redacted, not merely omitted`);
  }
  // Control: the redaction is the token's. A person's answer is not changed
  // by this lane — the same log a tool printed is what the run page shows.
  const persons = await (await call(workspaceRoute, "master", "/api/runs/run-leak/workspace", "run-leak")).text();
  assert.ok(persons.includes(PATTERN_SECRET), "a person's workspace answer is as it was");
});

test("review fix 1 (drift guard): every content route serializes through the one shared function, and nothing it can serve is text", async () => {
  const source = async (file: string): Promise<string> => readFileSync(new URL(file, import.meta.url), "utf8");
  for (const file of ["../routes/api/runs/[id]/workspace.tsx", "../routes/api/runs/[id]/findings.tsx", "../routes/api/runs/[id]/thread.tsx", "./live-view.server.ts"]) {
    const text = await source(file);
    assert.match(text, /contentJson\(/, `${file}: its body goes through contentJson`);
    assert.doesNotMatch(text, /JSON\.stringify\(/, `${file}: it builds no JSON body of its own — that is how /workspace drifted from /result`);
  }
  // The result route's body is built in the read module, through the same function.
  assert.match(await source("./run-read.server.ts"), /return contentJson\(user, \{ status, content \}\);/);
  // The artifact route answers bytes. The store's type allows only images and
  // recordings, so there is no text for redaction to miss; the day a text
  // type is added, this fails and the route owes a token the same scrubbing.
  assert.match(await source("../../../src/artifacts.ts"), /mime: "image\/png" \| "image\/jpeg" \| "video\/webm";/);
});

test("review fix 2: a scoped-token GET causes no writes — the runtime config is identical after every read route", async () => {
  // The defect: a token's GET /workspace queued a forge-refresh request the
  // worker acts on, and GET /live wrote a watch heartbeat that makes the
  // worker compute diffs inside the sandbox — attributed to the token.
  await writeRun({ runId: "run-active-pr", repo: A, metaRepo: A2, marker: "ACTPR", tick: 41, active: true });
  await runtime.config.set(liveOutputKey("run-active-pr"), JSON.stringify({ runId: "run-active-pr", command: "make", startedAt: AT, lastChunkAt: AT, at: AT, running: true, output: "ACTPR building", truncated: false }));
  await runtime.config.remove(liveWatchKey("run-active-pr"));
  await runtime.config.remove(requestKey("run-active-pr"));
  // Bound to the run before anything is measured, so creating it is not a write.
  const artifact = await runtime.artifacts!.putTemporary!("proof.webm", Buffer.from([26, 69, 223, 163, 1]), "recording", { runId: "run-active-pr", revision: "a".repeat(40) });
  const snapshot = async (): Promise<string> => {
    const rows = await Promise.all((await runtime.config.list()).map(async (entry) => [entry.key, await runtime.config.get(entry.key)] as const));
    return JSON.stringify(rows);
  };
  const reads: Array<[Who, string, () => Promise<Response>]> = [
    ...CONTENT_ROUTES.map((route): [Who, string, () => Promise<Response>] => ["content", route.name, () => route.run("content", "run-active-pr")]),
    ["status", "status", () => call(statusRoute, "status", "/api/runs/run-active-pr", "run-active-pr")],
    ["status", "list", () => call(listRoute, "status", "/api/runs?state=running")],
    ["content", "artifact", () => answer(() => artifactRoute({ request: as("content", `/api/artifacts/${artifact}`), params: { id: artifact }, context: undefined }))],
  ];
  const before = await snapshot();
  for (const [who, name, read] of reads) {
    const response = await read();
    assert.equal(response.status, 200, `${who} token on ${name}`);
    assert.equal(await snapshot(), before, `${who} token's GET ${name} wrote to the runtime config`);
  }
  assert.equal(await runtime.config.get(requestKey("run-active-pr")), undefined, "no forge request was queued for the worker");
  assert.equal(await runtime.config.get(liveWatchKey("run-active-pr")), undefined, "no watch heartbeat was written");

  // Controls: a person's reads DO have these side effects, as they always have.
  assert.equal((await call(liveRoute, "viewer", "/api/runs/run-active-pr/live", "run-active-pr")).status, 200);
  assert.ok(await runtime.config.get(liveWatchKey("run-active-pr")) !== undefined, "a person's live read refreshes the heartbeat");
  assert.equal((await call(workspaceRoute, "viewer", "/api/runs/run-active-pr/workspace", "run-active-pr")).status, 200);
  assert.ok(await runtime.config.get(requestKey("run-active-pr")) !== undefined, "a person's workspace read queues the forge refresh");
});

test("review fix 3: GET /api/runs answers no count of runs the caller may not read", async () => {
  // The defect: `scanned` counted every repository's runs, so `scanned - total`
  // was the number of runs outside the token's allowlist — and a launch on
  // another repository moved it.
  const first = JSON.parse(await (await call(listRoute, "status", "/api/runs?limit=3")).text()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(first).sort(), ["limit", "offset", "runs", "total"], "no key counts anything but the caller's own runs");
  const whole = await (await call(listRoute, "status", "/api/runs?limit=100")).text();
  const mine = JSON.parse(whole) as { runs: { repo: string }[]; total: number };
  assert.equal(mine.total, mine.runs.length, "total counts what the caller can read");
  assert.ok(mine.runs.every((run) => run.repo === A2));

  // A run is launched on a repository the token is not allowed to see.
  await writeRun({ runId: "run-b-later", repo: B, metaRepo: "other/api", marker: "B9B9", tick: 42 });
  assert.equal(await (await call(listRoute, "status", "/api/runs?limit=100")).text(), whole, "the token's answer is byte for byte what it was");
  // And one on its own repository is the only thing that moves it.
  await writeRun({ runId: "run-a-later", repo: A, metaRepo: A2, marker: "A9A9", tick: 43 });
  const grown = JSON.parse(await (await call(listRoute, "status", "/api/runs?limit=100")).text()) as { runs: { runId: string }[]; total: number };
  assert.equal(grown.total, mine.total + 1);
  assert.equal(grown.runs[0]?.runId, "run-a-later");
});

test("review fix 4: ancestor content that is served is audited as read, under the same view", async () => {
  // The defect: /result, /thread and /workspace of a child served the parent's
  // task and conversation, and the audit held a row for the child only.
  // Counted, not set-compared: the same read has happened in earlier tests.
  const countsFor = async (tokenId: string): Promise<Map<string, number>> => {
    const counts = new Map<string, number>();
    for (const row of await runtime.readAudit.recent(1_000_000)) {
      if (row.tokenId !== tokenId) continue;
      const key = `${row.runId}:${row.view}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const grownBy = (before: Map<string, number>, after: Map<string, number>): string[] => {
    const added: string[] = [];
    for (const [key, count] of after) for (let n = count - (before.get(key) ?? 0); n > 0; n--) added.push(key);
    return added.sort();
  };
  for (const [name, route] of [["result", resultRoute], ["thread", threadRoute], ["workspace", workspaceRoute]] as const) {
    const before = await countsFor(tokContent.token.id);
    const response = await call(route, "content", `/api/runs/run-a2/${name}`, "run-a2");
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes("AAA"), `${name}: the parent's content was served`);
    assert.deepEqual(grownBy(before, await countsFor(tokContent.token.id)), ["run-a2:content", "run-a:content"].sort(), `${name}: one row for the child and one for the ancestor whose content it served`);
  }
  // The parent's own thread carries the child too: the child is audited as well.
  let before = await countsFor(tokContent.token.id);
  await call(threadRoute, "content", "/api/runs/run-a/thread", "run-a");
  assert.deepEqual(grownBy(before, await countsFor(tokContent.token.id)), ["run-a2:content", "run-a:content"].sort());
  // A run's own reads record only itself: /live and /findings serve no ancestor.
  for (const [name, route] of [["live", liveRoute], ["findings", findingsRoute]] as const) {
    before = await countsFor(tokContent.token.id);
    assert.equal((await call(route, "content", `/api/runs/run-a2/${name}`, "run-a2")).status, 200, name);
    assert.deepEqual(grownBy(before, await countsFor(tokContent.token.id)), ["run-a2:content"], `${name}: itself only`);
  }
  // A person's read records nothing, for anyone.
  before = await countsFor(tokContent.token.id);
  await call(resultRoute, "viewer", "/api/runs/run-a2/result", "run-a2");
  assert.deepEqual(await countsFor(tokContent.token.id), before);
  // A thread that cannot record an ancestor's row is refused whole.
  const token = (await currentUser(as("content", "/api/runs/run-a2/result")))!;
  assert.ok(token.token !== undefined);
  const broken = { ...runtime, readAudit: { record: async (): Promise<void> => { throw new Error("disk full"); } } as unknown as ShipRuntime["readAudit"] };
  const { runResultResponse } = await import("./run-read.server.js");
  const refused = await runResultResponse({ runtime: broken }, token, "run-a2");
  assert.equal(refused.status, 503);
  assert.ok(!(await refused.text()).includes("AAA"), "the ancestor's content was not served unaudited");
});

test("review fix 5: the status view carries no free text — a human-named branch, a model, a mode or an outcome it cannot vouch for is left out", async () => {
  await writeRun({ runId: "run-human-branch", repo: A, metaRepo: A2, marker: "HBR", tick: 44, free: { branch: "fix/leak-of-customer-globex-contract-terms", base: "release/Q3 globex legal" } });
  await writeRun({ runId: "run-weird", repo: A, metaRepo: A2, marker: "WEIRD", tick: 45, free: { model: "my <b>model</b> for Globex", mode: "Fix Review", outcome: "Finished!", status: "Done!!", prUrl: "https://evil.example/acme/api/pull/7" } });
  await writeRun({ runId: "run-weird-wait", repo: A, metaRepo: A2, marker: "WWAIT", tick: 46, ending: "waiting", free: { eventName: "waiting for Globex legal <team>" } });
  await writeRun({ runId: "run-weird-fail", repo: A, metaRepo: A2, marker: "WFAIL", tick: 47, ending: "step-failed", free: { step: "repo setup (the globex one)" } });
  await writeRun({ runId: "run-weird-usage", repo: A, metaRepo: A2, marker: "WUSAGE", tick: 49, free: { usageGarbage: true } });
  const FREE = ["leak-of-customer-globex-contract-terms", "globex legal", "<team>", "Globex", "<b>", "Fix Review", "Finished!", "Done!!", "evil.example"];

  const view = async (runId: string): Promise<Record<string, any>> => {
    const response = await call(statusRoute, "status", `/api/runs/${runId}`, runId);
    assert.equal(response.status, 200, runId);
    const text = await response.text();
    for (const marker of FREE) assert.ok(!text.includes(marker), `${runId}: the status view carried "${marker}"`);
    return JSON.parse(text) as Record<string, any>;
  };
  // A branch is named only when it is Ship's own `ship/<runId>`; `base` never.
  assert.equal((await view("run-human-branch")).branch, undefined, "a human-named branch is free text: the whole field is left out");
  const own = await view("run-a");
  assert.deepEqual(own.branch, { name: "ship/run-a", checkedOut: "b".repeat(40), pushed: "d".repeat(40) }, "Ship's own work branch, its commits, and no base");
  // Values the view cannot vouch for are omitted, never passed through.
  const weird = await view("run-weird");
  assert.equal("model" in weird, false);
  assert.equal("mode" in weird, false);
  assert.equal("outcome" in weird, false);
  assert.equal(weird.state, "unknown", "an unrecognised state is unknown, not echoed");
  assert.deepEqual(weird.pr, { number: 7 }, "a pull request link off the run's own forge is dropped; its number stays");
  const waiting = await view("run-weird-wait");
  assert.equal(waiting.state, "waiting");
  assert.equal("waitingOn" in waiting, false, "a park name that is not an identifier is left out");
  // Control: the ordinary park name is still there.
  const parked = await view("run-wait");
  assert.equal(parked.waitingOn, "turn-2-ask");
  const failed = await view("run-weird-fail");
  assert.deepEqual(failed.error, { class: "step-failed" }, "the class is a closed vocabulary; a step name that is not an identifier is left out");
  // Counts the log does not actually hold are not reported as zero.
  const usage = await view("run-weird-usage");
  assert.equal("usage" in usage, false, "malformed token counts are omitted, not read as zero");
  assert.ok(usage.cost === undefined || (typeof usage.cost.usd === "number" && Number.isFinite(usage.cost.usd)), "a cost is a finite number or absent");
  // Control: a well-formed record is still reported in full.
  assert.deepEqual((await view("run-a")).usage, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10 });
  // The list uses the same builder, so its items carry no free text either.
  const list = await (await call(listRoute, "status", "/api/runs?limit=100")).text();
  for (const marker of FREE) assert.ok(!list.includes(marker), `list carried "${marker}"`);
});

test("review nit: a thread that cannot be walked names no other run to a scoped token", async () => {
  // A child whose parent link names a run the store never saw: walking the
  // chain throws, and the reason names that run.
  await writeRun({ runId: "run-orphan", repo: A, metaRepo: A2, parent: "run-ghost-never-recorded", marker: "ORPH", tick: 48 });
  const asToken = await call(threadRoute, "content", "/api/runs/run-orphan/thread", "run-orphan");
  assert.equal(asToken.status, 500);
  assert.deepEqual(JSON.parse(await asToken.text()), { error: "thread could not be read" });
  // A person still gets the reason, as before.
  const asPerson = await call(threadRoute, "viewer", "/api/runs/run-orphan/thread", "run-orphan");
  assert.equal(asPerson.status, 500);
  assert.match(await asPerson.text(), /run-ghost-never-recorded/);
});
