import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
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
const { signSession, SESSION_COOKIE } = await import("./session.server.js");
const { CONTENT_TEXT_LIMIT, scrubDeep } = await import("./run-read.server.js");
const runtime = (await shipRuntime()) as ShipRuntime;

type RunLoader = (args: { request: Request; params: Record<string, string>; context: undefined }) => Promise<Response>;
async function loaderOf(path: string): Promise<RunLoader> {
  return (await import(path)).loader as unknown as RunLoader;
}
const listRoute = await loaderOf("../routes/api/runs/index.js");
const statusRoute = await loaderOf("../routes/api/runs/[id]/index.js");
const resultRoute = await loaderOf("../routes/api/runs/[id]/result.js");

const A = "https://github.com/acme/api.git";
const B = "https://github.com/other/api.git";
const AT = "2026-11-30T12:00:00.000Z";
/** A provider-token shape the pattern rules know. */
const PATTERN_SECRET = "sk-abcdefghijklmnopqrstuvwx";
/** This process's own secret (set above): rewritten by exact value. */
const ENV_SECRET = process.env.SHIP_LIVE_WEB_TOKEN;

type Spec = { runId: string; repo: string; metaRepo: string; parent?: string; marker: string; ending?: "finished" | "failed" | "cancelled" | "max-steps" | "waiting"; /** Seconds after AT this run was last updated: the list is newest first, so this fixes its order. */ tick: number };

async function writeRun(spec: Spec): Promise<void> {
  const m = spec.marker;
  const updatedAt = new Date(Date.parse(AT) + spec.tick * 1000).toISOString();
  const input = { task: `${m} task text about ${PATTERN_SECRET}`, userMessage: `${m} task text about ${PATTERN_SECRET}`, mode: "scan", repo: spec.repo, ...(spec.parent ? { parentRunId: spec.parent } : {}) };
  const events: WorkflowEvent[] = [
    { v: 1, seq: 0, type: "run-started", at: AT, data: { workflow: "ship", input } },
    { v: 1, seq: 1, type: "step-completed", name: "repo-setup", at: AT, data: { result: { branch: `ship/${spec.runId}`, base: "main", headSha: "b".repeat(40), baseSha: "c".repeat(40) } } },
    { v: 1, seq: 2, type: "step-completed", name: "plan-think", at: AT, data: { result: { text: `${m} PLAN: do the thing` } } },
    { v: 1, seq: 3, type: "step-completed", name: "turn-0-think", at: AT, data: { result: { text: `${m} thinking about it\n\`\`\`bash\necho hi\n\`\`\`` } } },
    { v: 1, seq: 4, type: "step-completed", name: "turn-0-exec", at: AT, data: { result: { exitCode: 0, stdout: `${m} output\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature\nTOKEN=${ENV_SECRET}\n`, stderr: "" } } },
    { v: 1, seq: 5, type: "step-completed", name: "repo-push", at: AT, data: { result: { kind: "pushed", sha: "d".repeat(40), diff: `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+${m} new line\n` } } },
    { v: 1, seq: 6, type: "step-completed", name: "repo-pr", at: AT, data: { result: { url: `https://github.com/${spec.metaRepo}/pull/7`, number: 7 } } },
    { v: 1, seq: 7, type: "step-completed", name: "tests", at: AT, data: { result: { kind: "passed", command: "pnpm test", exitCode: 0, output: `${m} 12 tests passed` } } },
    { v: 1, seq: 8, type: "step-completed", name: "scan-findings", at: AT, data: { result: { findings: [{ severity: "high", title: `${m} finding`, detail: `${m} finding detail`, file: "x.ts", line: 3 }], errors: [], found: true } } },
  ];
  let status = "completed";
  const ending = spec.ending ?? "finished";
  if (ending === "finished") {
    events.push({ v: 1, seq: 9, type: "run-completed", at: AT, data: { output: { summary: `${m} summary`, agentSummary: `${m} agent summary`, status: "finished", pr: `https://github.com/${spec.metaRepo}/pull/7`, usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, cacheReadTokens: 10 }, turns: 1 } } });
  } else if (ending === "max-steps") {
    events.push({ v: 1, seq: 9, type: "run-completed", at: AT, data: { output: { summary: `${m} ran out of turns`, status: "max-steps", usage: { inputTokens: 900, outputTokens: 400, totalTokens: 1300 }, turns: 40 } } });
  } else if (ending === "failed") {
    events.splice(1); // nothing after the start
    events.push({ v: 1, seq: 1, type: "step-failed", name: "repo-setup", at: AT, data: { error: { message: `${m} git step failed (exit 128)` }, attempt: 1 } });
    events.push({ v: 1, seq: 2, type: "run-failed", at: AT, data: { error: { detail: `${m} the workflow threw` } } });
    status = "failed";
  } else if (ending === "cancelled") {
    events.push({ v: 1, seq: 9, type: "run-cancelled", at: AT, data: { reason: `${m} not needed any more` } });
    status = "cancelled";
  } else if (ending === "waiting") {
    events.push({ v: 1, seq: 9, type: "event-waiting", name: "turn-2-ask", at: AT, data: {} });
    status = "waiting";
  }
  for (const event of events) await runtime.store.append(spec.runId, event);
  await runtime.saveMeta({ runId: spec.runId, task: `${m} task`, status, model: "zai/glm-5.3", createdAt: AT, updatedAt, claimedAt: AT, ...(status === "waiting" ? { eventName: "turn-2-ask" } : {}), repo: spec.metaRepo });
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
  else if (who === "viewer") headers.set("cookie", `${SESSION_COOKIE}=${signSession({ user: "vic", role: "viewer" }, "sso")}`);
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
  assert.deepEqual(view.branch, { name: "ship/run-a", base: "main", checkedOut: "b".repeat(40), pushed: "d".repeat(40) });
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
