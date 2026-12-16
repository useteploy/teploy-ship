import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WorkflowEvent } from "@neutron-build/workflow";
import type { ReadAuditEntry, ShipRuntime } from "teploy-ship/runtime";

const MASTER = "run-access-tests-master-token";
process.env.SHIP_WEB_TOKEN = MASTER;
process.env.TEPLOY_SHIP_STATE = mkdtempSync(join(tmpdir(), "ship-run-access-"));
process.env.SHIP_STORE = "file";

// Route modules import assets through Vite (`?url`); under plain node that
// import has no loader. Nothing here reads the value.
registerHooks({
  load(url, context, next) {
    if (/\.svg(\?|$)/.test(url)) return { format: "module", source: 'export default "/favicon.svg";', shortCircuit: true };
    return next(url, context);
  },
});

const { shipRuntime } = await import("./store.server.js");
const { issueSession, SESSION_COOKIE } = await import("./session.server.js");
/** One live session per principal shape, minted once: a session is a server-side record now, and its cookie names it. */
const VIEWER_COOKIE = `${SESSION_COOKIE}=${await issueSession({ user: "vic", role: "viewer" }, "sso")}`;
const { mayViewRun, mayViewArtifact, repoOfRun, runRepoOf } = await import("./run-access.server.js");
const { liveViewResponse } = await import("./live-view.server.js");
const { runData } = await import("./run-data.server.js");
const { threadHistory } = await import("./workspace.server.js");

/** A per-run loader called the way the framework calls it (context unused). */
type RunLoader = (args: { request: Request; params: { id: string }; context: undefined }) => Promise<Response>;
async function loaderOf(path: string): Promise<RunLoader> {
  return (await import(path)).loader as unknown as RunLoader;
}
const findings = await loaderOf("../routes/api/runs/[id]/findings.js");
const thread = await loaderOf("../routes/api/runs/[id]/thread.js");
const workspace = await loaderOf("../routes/api/runs/[id]/workspace.js");
const liveRoute = await loaderOf("../routes/api/runs/[id]/live.js");
const artifactRoute = await loaderOf("../routes/api/artifacts/[id].js");
const runPage = await loaderOf("../routes/runs/[id].js");
const runsList = (await import("../routes/runs/index.js")).loader as unknown as (args: { request: Request; context: undefined }, deps?: { mayView?: (user: unknown, runId: string) => Promise<boolean> }) => Promise<{ runs: { runId: string }[]; total: number }>;

const runtime = (await shipRuntime()) as ShipRuntime;

const A = "https://github.com/acme/api.git";
const B = "https://github.com/other/api.git";
const AT = "2026-11-30T12:00:00.000Z";

/** A finished scan run whose every content field carries `marker`, so a leak is one string search. */
async function writeRun(spec: { runId: string; repo?: string; metaRepo?: string; parent?: string; marker: string; status?: string }): Promise<void> {
  const input = { task: `${spec.marker} task text`, userMessage: `${spec.marker} task text`, mode: "scan", ...(spec.repo ? { repo: spec.repo } : {}), ...(spec.parent ? { parentRunId: spec.parent } : {}) };
  const events: WorkflowEvent[] = [
    { v: 1, seq: 0, type: "run-started", at: AT, data: { workflow: "ship", input } },
    { v: 1, seq: 1, type: "step-completed", name: "turn-1-think", at: AT, data: { result: { text: `${spec.marker} thinking` } } },
    { v: 1, seq: 2, type: "step-completed", name: "turn-1-exec", at: AT, data: { result: { exitCode: 0, stdout: `${spec.marker} output`, stderr: "" } } },
    { v: 1, seq: 3, type: "step-completed", name: "scan-findings", at: AT, data: { result: { findings: [{ severity: "high", title: `${spec.marker} finding`, detail: `${spec.marker} detail`, file: "x.ts" }], errors: [], found: true } } },
    { v: 1, seq: 4, type: "run-completed", at: AT, data: { output: { summary: `${spec.marker} summary`, status: "finished" } } },
  ];
  for (const event of events) await runtime.store.append(spec.runId, event);
  await runtime.saveMeta({ runId: spec.runId, task: `${spec.marker} task`, status: spec.status ?? "completed", model: "m", createdAt: AT, updatedAt: AT, ...(spec.metaRepo ? { repo: spec.metaRepo } : {}) });
}

await writeRun({ runId: "run-a", repo: A, metaRepo: "acme/api", marker: "AAA" });
await writeRun({ runId: "run-a2", repo: A, metaRepo: "acme/api", parent: "run-a", marker: "A2A2" });
await writeRun({ runId: "run-b", repo: B, metaRepo: "other/api", marker: "BBB" });
await writeRun({ runId: "run-b2", repo: B, metaRepo: "other/api", parent: "run-b", marker: "B2B2" });
// A repo-A run whose PARENT is a repo-B run: the link crosses repositories.
await writeRun({ runId: "run-x", repo: A, metaRepo: "acme/api", parent: "run-b", marker: "XXX" });
// A run that predates RunMeta.repo: only its log says where it lives.
await writeRun({ runId: "run-old", repo: "https://github.com/Acme/API", marker: "OLD" });

const BYTES = Buffer.from([26, 69, 223, 163, 7, 7, 7]);
const artA = await runtime.artifacts!.putTemporary!("a.webm", BYTES, "recording", { runId: "run-a", revision: "a".repeat(40) });
const artB = await runtime.artifacts!.putTemporary!("b.webm", BYTES, "recording", { runId: "run-b", revision: "a".repeat(40) });

const tokA = await runtime.apiTokens.create({ name: "acme-reader", capabilities: ["runs:status", "runs:content"], repos: ["acme/api"], createdBy: "admin" });
const tokStatus = await runtime.apiTokens.create({ name: "status-only", capabilities: ["runs:status"], repos: ["acme/api"], createdBy: "admin" });

type Who = "master" | "viewer" | { plaintext: string };
function as(auth: Who, path: string): Request {
  const headers = new Headers({ "sec-fetch-site": "same-origin" });
  if (auth === "master") headers.set("authorization", `Bearer ${MASTER}`);
  else if (auth === "viewer") headers.set("cookie", VIEWER_COOKIE);
  else headers.set("authorization", `Bearer ${auth.plaintext}`);
  return new Request(`http://ship.internal${path}`, { headers });
}
const tokenA = (path: string): Request => as({ plaintext: tokA.plaintext }, path);

/** What a loader answered: its Response, whether returned or thrown. */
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

/** Every per-run read, as one list so no route can be forgotten in a sweep. */
const READS: Array<{ name: string; run: (who: Who, runId: string) => Promise<Response> }> = [
  { name: "findings", run: (who, runId) => answer(() => findings({ request: as(who, `/api/runs/${runId}/findings`), params: { id: runId }, context: undefined })) },
  { name: "thread", run: (who, runId) => answer(() => thread({ request: as(who, `/api/runs/${runId}/thread`), params: { id: runId }, context: undefined })) },
  { name: "live", run: (who, runId) => answer(() => liveRoute({ request: as(who, `/api/runs/${runId}/live`), params: { id: runId }, context: undefined })) },
  { name: "workspace", run: (who, runId) => answer(() => workspace({ request: as(who, `/api/runs/${runId}/workspace`), params: { id: runId }, context: undefined })) },
];

// ── The rule itself ──────────────────────────────────────────────────────

test("mayViewRun: a person views every run; a token only the repositories in its allowlist, exactly", async () => {
  const repos: Record<string, string> = { "run-a": "acme/api", "run-b": "other/api" };
  const repoOf = async (id: string): Promise<string | undefined> => repos[id];
  const viewer = { user: "vic", role: "viewer" as const };
  for (const id of ["run-a", "run-b", "run-old", "run-nope"]) assert.equal(await mayViewRun(viewer, id), true, `${id}: today's behaviour, and no lookup`);
  const grant = { user: "token:x", role: "viewer" as const, token: { id: "x", name: "n", capabilities: ["runs:status" as const, "runs:content" as const], repos: ["acme/api"] } };
  assert.equal(await mayViewRun(grant, "run-a", { repoOf }), true);
  assert.equal(await mayViewRun(grant, "run-b", { repoOf }), false, "another repository");
  assert.equal(await mayViewRun(grant, "run-old", { repoOf }), false, "no repository is in nobody's allowlist");
  assert.equal(await mayViewRun({ ...grant, token: { ...grant.token, repos: [] } }, "run-a", { repoOf }), false, "an empty allowlist allows nothing");
  assert.equal(await mayViewRun({ ...grant, token: { ...grant.token, repos: ["acme/api"] } }, "a", { repoOf: async () => "acme/API" }), true, "compared as the slug");
});

test("repoOfRun reads the repository from meta, and from the run-started input for a run that predates the field", async () => {
  assert.equal(repoOfRun({ repo: "acme/api" }, []), "acme/api");
  assert.equal(repoOfRun(null, [{ v: 1, seq: 0, type: "run-started", at: AT, data: { workflow: "ship", input: { repo: A } } }]), "acme/api", "a clone URL is reduced to the slug");
  assert.equal(repoOfRun({ repo: "" }, [{ v: 1, seq: 0, type: "run-started", at: AT, data: { workflow: "ship", input: {} } }]), undefined, "a workspace-only run");
  assert.equal(repoOfRun(null, []), undefined);
  assert.equal(await runRepoOf(runtime, "run-a"), "acme/api", "from meta: no log read");
  assert.equal(await runRepoOf(runtime, "run-old"), "acme/api", "from the log, for a run with no meta.repo");
  assert.equal(await runRepoOf(runtime, "run-nope"), undefined);
});

test("a RunMeta.repo that holds a reference instead of its slug is reduced, not trusted and not refused", async () => {
  // Found live: a store seeded out of contract made every scoped read of the
  // run a 404 — fail-closed, but wrong. Every other reader of a stored repo
  // key folds it; so does the one place that answers "which repository".
  await runtime.saveMeta({ runId: "run-ref", task: "ref", status: "completed", model: "m", createdAt: AT, updatedAt: AT, repo: "https://github.com/Acme/API.git" });
  assert.equal(repoOfRun({ repo: "https://github.com/Acme/API.git" }, []), "acme/api");
  assert.equal(repoOfRun({ repo: "Acme/API" }, []), "acme/api");
  assert.equal(repoOfRun({ repo: "acme/api" }, []), "acme/api", "a slug is left as it is");
  assert.equal(await runRepoOf(runtime, "run-ref"), "acme/api");
  const grant = { user: "token:x", role: "viewer" as const, token: { id: "x", name: "n", capabilities: ["runs:status" as const, "runs:content" as const], repos: ["acme/api"] } };
  assert.equal(await mayViewRun(grant, "run-ref"), true, "by the real rule against the store");
  assert.equal(await mayViewRun({ ...grant, token: { ...grant.token, repos: ["other/api"] } }, "run-ref"), false, "and still only the allowlisted repository");
});

// ── Acceptance: a repo-A token gets 404 on any repo-B run, its ancestors, artifacts and stream ──

test("every read route answers a repo-A token 404 for a repo-B run and its child — the answer an unknown run gets", async () => {
  for (const runId of ["run-b", "run-b2"]) {
    for (const read of READS) {
      const refused = await read.run({ plaintext: tokA.plaintext }, runId);
      const unknown = await read.run({ plaintext: tokA.plaintext }, "run-nope");
      assert.equal(refused.status, 404, `${read.name} ${runId} as the repo-A token`);
      assert.equal(unknown.status, 404, `${read.name} of an unknown run, as the same token`);
      // The two bodies differ at most by the run id the caller itself sent
      // (some routes echo it), which tells the caller nothing it did not know.
      const a = (await refused.text()).split(runId).join("<id>");
      const b = (await unknown.text()).split("run-nope").join("<id>");
      assert.equal(a, b, `${read.name}: indistinguishable from an unknown run once the supplied id is substituted`);
    }
  }
  const art = await answer(() => artifactRoute({ request: tokenA(`/api/artifacts/${artB}`), params: { id: artB }, context: undefined }));
  assert.equal(art.status, 404, "an artifact bound to a repo-B run");
  assert.equal(await art.text(), "Artifact not found", "the artifact route's own not-found text, unchanged");
});

test("no repo-B content reaches the repo-A token on any route", async () => {
  for (const runId of ["run-b", "run-b2"]) {
    for (const read of READS) {
      const text = await (await read.run({ plaintext: tokA.plaintext }, runId)).text();
      for (const marker of ["BBB", "B2B2"]) assert.ok(!text.includes(marker), `${read.name} ${runId}: repo-B content "${marker}" leaked`);
    }
  }
  assert.equal(await (await answer(() => artifactRoute({ request: tokenA(`/api/artifacts/${artB}`), params: { id: artB }, context: undefined }))).text(), "Artifact not found");
});

test("the same token reads repo-A runs on every route, and a person reads repo-B runs exactly as before", async () => {
  for (const read of READS) {
    for (const runId of ["run-a", "run-a2"]) {
      const response = await read.run({ plaintext: tokA.plaintext }, runId);
      assert.equal(response.status, 200, `${read.name} ${runId} as the repo-A token`);
    }
  }
  assert.match(await (await READS[0]!.run({ plaintext: tokA.plaintext }, "run-a")).text(), /AAA finding/, "findings content is served");
  const threadText = await (await READS[1]!.run({ plaintext: tokA.plaintext }, "run-a2")).text();
  assert.deepEqual((JSON.parse(threadText) as { runs: { runId: string }[] }).runs.map((r) => r.runId), ["run-a", "run-a2"], "an in-allowlist ancestor chain is whole");
  const page = JSON.parse(await (await READS[3]!.run({ plaintext: tokA.plaintext }, "run-a2")).text()) as { ancestors: { runId: string }[]; parentRunId?: string };
  assert.deepEqual(page.ancestors.map((a) => a.runId), ["run-a"], "a viewable ancestor is included");
  assert.equal(page.parentRunId, "run-a");
  assert.equal((await answer(() => artifactRoute({ request: tokenA(`/api/artifacts/${artA}`), params: { id: artA }, context: undefined }))).status, 200);

  for (const who of ["master", "viewer"] as const) {
    for (const read of READS) {
      for (const runId of ["run-a", "run-b", "run-b2"]) assert.equal((await read.run(who, runId)).status, 200, `${who} ${read.name} ${runId}`);
    }
    assert.equal((await answer(() => artifactRoute({ request: as(who, `/api/artifacts/${artB}`), params: { id: artB }, context: undefined }))).status, 200, `${who} artifact of a repo-B run`);
  }
  // A person's unknown run still renders, on the workspace route, as the
  // payload with `meta: null` that it always did.
  const unknown = await READS[3]!.run("viewer", "run-nope");
  assert.equal(unknown.status, 200);
  assert.equal((JSON.parse(await unknown.text()) as { meta: unknown }).meta, null);
});

test("a parent link that crosses repositories: the repo-A run is readable, its repo-B ancestor is not there under any spelling", async () => {
  const page = await READS[3]!.run({ plaintext: tokA.plaintext }, "run-x");
  assert.equal(page.status, 200, "the run itself is on acme/api");
  const text = await page.text();
  const data = JSON.parse(text) as { runId: string; ancestors: unknown[]; parentRunId?: string; taskRootRunId?: string; taskState: unknown; taskStateError?: string };
  assert.equal(data.runId, "run-x");
  assert.deepEqual(data.ancestors, [], "no ancestor from the other repository");
  assert.equal(data.parentRunId, undefined, "the link to it is not named");
  assert.equal(data.taskRootRunId, undefined, "nor is the anchor it resolves to");
  // The task-state panel is derived from the whole thread; with part of the
  // thread unreadable it is withheld, with a reason — rather than derived
  // and left naming the hidden runs in its anomalies.
  assert.equal(data.taskState, null);
  assert.match(data.taskStateError ?? "", /not readable by this caller/);
  assert.ok(!text.includes("BBB"), "the other repository's content leaked through a parent link");
  assert.ok(!text.includes("run-b"), "nor is its run id named, in any field");
  assert.match(text, /XXX/, "the run's own content is served");

  const chain = await READS[1]!.run({ plaintext: tokA.plaintext }, "run-x");
  assert.equal(chain.status, 200);
  const chainText = await chain.text();
  const view = JSON.parse(chainText) as { run: string; root: string; runs: { runId: string; parentRunId: string | null }[] };
  assert.equal(view.run, "run-x");
  assert.equal(view.root, "run-x", "the anchor is the oldest member the token may read");
  assert.deepEqual(view.runs.map((r) => [r.runId, r.parentRunId]), [["run-x", null]], "the parent link to the hidden member is dropped");
  assert.ok(!chainText.includes("run-b"), "the other repository's run id appears nowhere");

  // A person's thread view is unchanged: the whole chain, across repositories
  // (run-b2 is run-b's other child, so it belongs to the same thread; the
  // walked ancestors come first, then the other members).
  const whole = JSON.parse(await (await READS[1]!.run("viewer", "run-x")).text()) as { runs: { runId: string }[] };
  assert.deepEqual(whole.runs.map((r) => r.runId), ["run-b", "run-x", "run-b2"]);
  // And so is a person's page payload for the same run: it names the
  // cross-repository root, as it always has, and derives the task state.
  const personsPage = JSON.parse(await (await READS[3]!.run("viewer", "run-x")).text()) as { parentRunId?: string; taskRootRunId?: string; taskStateError?: string };
  assert.equal(personsPage.parentRunId, "run-b");
  assert.equal(personsPage.taskStateError, undefined);
});

test("a run that predates RunMeta.repo is placed by its log: repo-A token in, repo-B token out", async () => {
  const tokB = await runtime.apiTokens.create({ name: "other-reader", capabilities: ["runs:status", "runs:content"], repos: ["other/api"], createdBy: "admin" });
  assert.equal((await runtime.loadMeta("run-old"))?.repo, undefined, "control: meta does not say");
  assert.equal((await READS[0]!.run({ plaintext: tokA.plaintext }, "run-old")).status, 200);
  assert.equal((await READS[0]!.run({ plaintext: tokB.plaintext }, "run-old")).status, 404);
});

test("the payload builders apply the same rule: a run the caller may not view is a 404 for runData and absent from the list", async () => {
  const deny = async (): Promise<boolean> => false;
  await assert.rejects(runData({ params: { id: "run-b" }, request: as("viewer", "/runs/run-b") }, { mayView: deny }), (error: unknown) => error instanceof Response && error.status === 404);
  // The page itself is not a route a token may reach: its loader's own gate
  // says 403 before runData runs. The 404 is what runData answers once past
  // that gate, which is what the line above pins.
  await assert.rejects(runPage({ params: { id: "run-b" }, request: tokenA("/runs/run-b"), context: undefined }), (error: unknown) => error instanceof Response && error.status === 403);
  assert.equal((await runData({ params: { id: "run-b" }, request: as("viewer", "/runs/run-b") })).runId, "run-b", "a person, as before");

  const list = await runsList({ request: as("viewer", "/runs"), context: undefined }, { mayView: async (_user, runId) => runId !== "run-b" });
  assert.ok(!list.runs.some((r) => r.runId === "run-b"), "the denied run is not listed");
  assert.equal(list.total, list.runs.length, "counts follow what is shown");
  const everyone = await runsList({ request: as("viewer", "/runs"), context: undefined });
  assert.ok(everyone.runs.some((r) => r.runId === "run-b"), "a person's list is unchanged");
});

test("the ancestor walk stops at an ancestor the caller may not view, without naming it", async () => {
  const hidden = await threadHistory(runtime, "run-x", { mayView: async (runId) => runId !== "run-b" });
  assert.deepEqual(hidden.history.map((h) => h.runId), ["run-x"]);
  assert.equal(hidden.ancestorsHidden, true);
  assert.equal(hidden.crossProjectCutAt, undefined, "not reported as a cross-project cut, which would name the run");
  // A person's walk is unchanged: it already stops where a chain changes
  // repository, and names the run it stopped at, as it always has.
  const whole = await threadHistory(runtime, "run-x");
  assert.deepEqual(whole.history.map((h) => h.runId), ["run-x"]);
  assert.equal(whole.crossProjectCutAt, "run-b");
  assert.equal(whole.ancestorsHidden, undefined);
  // Within one repository a person's walk is the whole chain.
  assert.deepEqual((await threadHistory(runtime, "run-a2")).history.map((h) => h.runId), ["run-a", "run-a2"]);
});

// ── Read audit ───────────────────────────────────────────────────────────

test("every answered read by a scoped token leaves an audit row naming the token, the run and the view; nothing else does", async () => {
  const before = (await runtime.readAudit.recent()).length;
  // Answered reads: one per route, plus the artifact route.
  for (const read of READS) await read.run({ plaintext: tokA.plaintext }, "run-a");
  await answer(() => artifactRoute({ request: tokenA(`/api/artifacts/${artA}`), params: { id: artA }, context: undefined }));
  // Refused reads and a person's reads: none of these may write a row.
  for (const read of READS) {
    await read.run({ plaintext: tokA.plaintext }, "run-b");
    await read.run({ plaintext: tokA.plaintext }, "run-nope");
    await read.run("viewer", "run-b");
    await read.run("master", "run-b");
  }
  await answer(() => artifactRoute({ request: tokenA(`/api/artifacts/${artB}`), params: { id: artB }, context: undefined }));
  await answer(() => artifactRoute({ request: as("viewer", `/api/artifacts/${artB}`), params: { id: artB }, context: undefined }));

  const all = await runtime.readAudit.recent();
  const rows = all.slice(0, all.length - before).reverse() as ReadAuditEntry[];
  assert.deepEqual(
    rows.map((r) => [r.tokenId, r.runId, r.view]),
    [
      [tokA.token.id, "run-a", "content"], // findings
      [tokA.token.id, "run-a", "content"], // thread
      // The thread serves the child's summary and steering notes too
      // (fix round: every run whose content is served is a read of it).
      [tokA.token.id, "run-a2", "content"],
      [tokA.token.id, "run-a", "content"], // live
      [tokA.token.id, "run-a", "content"], // workspace
      [tokA.token.id, "run-a", "content"], // artifact
    ],
    "one row per run whose content each answered read served, and only those",
  );
  for (const row of rows) assert.ok(Number.isFinite(Date.parse(row.at)), `${row.at} is an instant`);
  assert.ok(!rows.some((r) => r.runId.startsWith("run-b")), "a refused read is not a read");
  // The rows are at rest: the next process reads what this one wrote.
  const { FileReadAuditStore } = await import("teploy-ship/runtime");
  assert.equal((await new FileReadAuditStore(process.env.TEPLOY_SHIP_STATE).recent()).length, all.length);
});

test("a revoked token is refused on the next request, on every route", async () => {
  const doomed = await runtime.apiTokens.create({ name: "doomed", capabilities: ["runs:status", "runs:content"], repos: ["acme/api"], createdBy: "admin" });
  const who = { plaintext: doomed.plaintext };
  assert.equal((await READS[0]!.run(who, "run-a")).status, 200, "live first");
  await runtime.apiTokens.revoke(doomed.token.id);
  for (const read of READS) {
    const response = await read.run(who, "run-a");
    assert.ok(response.status === 401 || response.status === 403, `${read.name}: answered ${response.status} — the token authenticates nobody, so the route gate's 401 or its 403`);
    assert.ok(!(await response.text()).includes("AAA"));
  }
});

test("a scoped read whose audit row cannot be written is refused, and the refusal carries nothing of the run", async () => {
  const scoped = await (await import("./session.server.js")).currentUser(tokenA("/api/runs/run-a/live"));
  assert.ok(scoped !== null && scoped.token !== undefined);
  const broken = {
    principal: async () => scoped,
    runtime: async () => ({ ...runtime, readAudit: { record: async (): Promise<void> => { throw new Error("disk full"); } } as unknown as ShipRuntime["readAudit"] }),
    enabled: () => true,
  };
  const response = await liveViewResponse(tokenA("/api/runs/run-a/live"), "run-a", broken);
  assert.equal(response.status, 503);
  const text = await response.text();
  assert.ok(!text.includes("AAA"), `content served without an audit row: ${text}`);
  // Control: the same request with a working audit store is served.
  assert.equal((await liveViewResponse(tokenA("/api/runs/run-a/live"), "run-a")).status, 200);
});

test("a status-only token is refused on every content route, before any run is read", async () => {
  const who = { plaintext: tokStatus.plaintext };
  for (const read of READS) {
    const response = await read.run(who, "run-a");
    assert.equal(response.status, 403, read.name);
    assert.ok(!(await response.text()).includes("AAA"), read.name);
  }
  assert.equal((await answer(() => artifactRoute({ request: as(who, `/api/artifacts/${artA}`), params: { id: artA }, context: undefined }))).status, 403);
  // And by the live view's own second lock, called with no route in front.
  assert.equal((await liveViewResponse(as(who, "/api/runs/run-a/live"), "run-a")).status, 403);
});

test("mayViewArtifact keeps its contract: unbound is admin-only, bound follows the run", async () => {
  const admin = { user: "token", role: "admin" as const };
  const viewer = { user: "vic", role: "viewer" as const };
  assert.equal(await mayViewArtifact(admin, {}), true);
  assert.equal(await mayViewArtifact(viewer, {}), false);
  assert.equal(await mayViewArtifact(viewer, { runId: "run-b" }), true, "a person, by the real rule against the store");
  const grant = { user: "token:x", role: "viewer" as const, token: { id: "x", name: "n", capabilities: ["runs:status" as const, "runs:content" as const], repos: ["acme/api"] } };
  assert.equal(await mayViewArtifact(grant, { runId: "run-a" }), true, "a token, by the real rule against the store");
  assert.equal(await mayViewArtifact(grant, { runId: "run-b" }), false);
  assert.equal(await mayViewArtifact(grant, { runId: "run-old" }), true, "placed by its log");
  assert.equal(await mayViewArtifact(grant, { runId: "run-nope" }), false);
  assert.equal(await mayViewArtifact(admin, { runId: "run-b" }, async () => false), false, "the test seam still decides");
});
