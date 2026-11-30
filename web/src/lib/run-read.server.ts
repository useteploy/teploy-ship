import type { WorkflowEvent } from "@neutron-build/workflow";
import { costUSD, isAskEvent, isPricedModel, pendingQuestion } from "teploy-ship/runtime";
import type { ReadAuditEntry, ReadView, RunMeta, ScanFinding, ShipRuntime } from "teploy-ship/runtime";

import { mayViewRun, repoOfRun, runRepoOf } from "./run-access.server.js";
import type { MayViewRun } from "./run-access.server.js";
import type { Principal } from "./session.server.js";
import { conversation, diffSnapshots, evidence, findingsFrom, planFrom } from "./workspace.js";
import type { DiffSnapshot, Evidence, Message } from "./workspace.js";
import { threadHistory } from "./workspace.server.js";
import type { ThreadHistoryOptions } from "./workspace.server.js";
import { recordedSteps, runOutcome, toTimeline } from "./timeline.js";
import type { RecordedStep, TimelineItem } from "./timeline.js";
import { harnessLabel } from "./thread-chain.server.js";
import { verificationFactsFromEvents } from "../../../dist/verification-summary.js";
import { clamp, scrub } from "../../../dist/redact.js";
import { repoSlug } from "../../../dist/repository-reference.js";

/**
 * The read side of run access (lane 1.3a): the one gate every run-read
 * route passes before it serves a run, and the two views a run is served in.
 *
 * REST handlers call these; the CLI and a later MCP adapter are meant to call
 * the same functions rather than grow a second implementation. Nothing here
 * knows about HTTP beyond building a `Response`.
 *
 * ## The gate
 *
 * `authorizeRunRead` loads the run, asks `mayViewRun` (run-access.server.ts,
 * the one place that answers) and, for a scoped token, records the read. A
 * refusal is the caller's own not-found answer, byte for byte what an unknown
 * run gets — so a token learns nothing about a run outside its allowlist,
 * not even that it exists.
 *
 * ## The audit
 *
 * A read made with a scoped token is recorded (token id, run id, view, time)
 * BEFORE the payload is built, and a store that cannot record it refuses the
 * read: an audited credential is never used unaudited. A person's read
 * records nothing — the session is the record — and a refused read records
 * nothing, so the audit table holds answered reads, not an attacker's guesses.
 */

export interface RunReadDeps {
  /** `store`, `listMeta` and `readAudit` are read only where they are needed: the log for an unknown run, a token's repository or the content view; the list for the list; the audit for a token. */
  runtime: Pick<ShipRuntime, "loadMeta"> & Partial<Pick<ShipRuntime, "store" | "readAudit" | "listMeta">>;
  /** Tests only: stands in for run-access mayViewRun. */
  mayView?: MayViewRun;
  /** Tests only: the clock the audit row and the views are stamped with. */
  now?: () => number;
}

export interface LoadedRun {
  meta: RunMeta | null;
  events: WorkflowEvent[];
}

/** A 404 that says exactly what an unknown run's 404 says. The two are never distinguishable. */
export function runNotFound(runId: string): Response {
  return json(404, { error: `no such run: ${runId}` });
}

/** The 503 a scoped read gets when its audit row cannot be written. Nothing of the run is in it. */
export function readAuditUnavailable(): Response {
  return json(503, { error: "the read could not be recorded, so it was not served — try again" });
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** Whether `user` may read this already-loaded run, and which repository decided it. */
export async function mayReadRun(
  user: Principal,
  runId: string,
  loaded: LoadedRun,
  deps: Pick<RunReadDeps, "mayView"> = {},
): Promise<{ known: boolean; allowed: boolean; repo: string | undefined }> {
  const known = loaded.meta !== null || loaded.events.length > 0;
  if (!known) return { known: false, allowed: false, repo: undefined };
  const repo = repoOfRun(loaded.meta, loaded.events);
  // The repository is already known here, so the rule is handed it rather
  // than sent back to the store for it.
  const allowed = await (deps.mayView ?? mayViewRun)(user, runId, { repoOf: async () => repo });
  return { known: true, allowed, repo };
}

/**
 * Record a scoped-token read. A no-op for a person. Throws when the row
 * cannot be written, or when there is no audit store to write it to — the
 * caller turns that into `readAuditUnavailable()`.
 */
export async function recordRead(
  runtime: Partial<Pick<ShipRuntime, "readAudit">>,
  user: Principal,
  read: Omit<ReadAuditEntry, "tokenId">,
): Promise<void> {
  if (user.token === undefined) return;
  if (runtime.readAudit === undefined) throw new Error("read audit store is not available");
  await runtime.readAudit.record({ ...read, tokenId: user.token.id });
}

export type RunReadGate = { ok: true; run: LoadedRun & { repo: string | undefined } } | { ok: false; response: Response };

export interface AuthorizeOptions {
  /** The caller's not-found answer. Defaults to `runNotFound(runId)`. */
  notFound?: () => Response;
  /** Load the event log even when the gate alone would not need it (the caller reads it). */
  events?: boolean;
}

/**
 * The gate every run-read route passes. Resolves to the run's meta and
 * events (the log only when wanted or needed), or to the response to return:
 * not found, not allowed (the same answer), or the audit refusal.
 */
export async function authorizeRunRead(
  deps: RunReadDeps,
  user: Principal,
  runId: string,
  view: ReadView,
  options: AuthorizeOptions = {},
): Promise<RunReadGate> {
  const meta = await deps.runtime.loadMeta(runId);
  let events: WorkflowEvent[] = [];
  // The log is the expensive read, so it is loaded only for a caller that
  // wants it, or to answer a question meta cannot: does this run exist at all
  // (no meta), and which repository is it on (a token, when meta predates
  // the field). A runtime with no log to read answers "no events", which the
  // decision below reads as not found — the safe direction.
  if (options.events || meta === null || (user.token !== undefined && (meta.repo === undefined || meta.repo === ""))) {
    events = deps.runtime.store === undefined ? [] : await deps.runtime.store.load(runId);
  }
  const decision = await mayReadRun(user, runId, { meta, events }, deps);
  if (!decision.allowed) return { ok: false, response: (options.notFound ?? (() => runNotFound(runId)))() };
  try {
    await recordRead(deps.runtime, user, { runId, view, at: new Date((deps.now ?? Date.now)()).toISOString() });
  } catch {
    return { ok: false, response: readAuditUnavailable() };
  }
  return { ok: true, run: { meta, events, repo: decision.repo } };
}

// ── The two views ────────────────────────────────────────────────────────

/**
 * Why a run ended without a result, as a closed vocabulary a caller branches
 * on. The classes are explain.ts's: `failed` is the workflow throwing, `error`
 * the harness failing, the rest the endings the run records as completed
 * with an output that says it did not finish.
 */
export type RunErrorClass = "failed" | "step-failed" | "cancelled" | "max-steps" | "stuck" | "error" | "budget-exhausted" | "plan-rejected";

/** Completed-run endings that are not a result. */
const UNFINISHED_OUTCOMES: ReadonlySet<string> = new Set(["max-steps", "stuck", "error", "budget-exhausted", "plan-rejected"]);

/**
 * The status view: what a run IS, never what it SAID. Every field is an
 * identifier, a state, a time or a number — no free text off the run's log —
 * which is what lets a `runs:status` token be handed to a status board
 * without also handing it the repository's business. Who asked for the run
 * and who approved it are people, not status, and are left out too.
 */
export interface RunStatusView {
  runId: string;
  /** The `owner/name` slug, or null for a workspace-only run. */
  repo: string | null;
  /** The recorded state (queued, running, waiting, sleeping, retrying, wake, cancelling, completed, failed, cancelled). */
  state: string;
  /** The decision a waiting run is parked on (its event name). */
  waitingOn?: string;
  /** How the agent's work ended, when it did: finished, max-steps, stuck, settled, error, budget-exhausted, plan-rejected. */
  outcome?: string;
  /** Present only when the run ended without a result. Its message is content, on the result view. */
  error?: { class: RunErrorClass; step?: string };
  createdAt: string;
  updatedAt: string;
  claimedAt?: string;
  finishedAt?: string;
  model: string;
  harness: string;
  mode?: string;
  parentRunId?: string;
  taskRootRunId?: string;
  pr?: { number?: number; url?: string };
  branch?: { name?: string; base?: string; checkedOut?: string; pushed?: string };
  turns?: number;
  /**
   * Read from the run's log, so absent where the log was not read (a list
   * item). `usd` is 0 and `unpriced` true for a run that consumed a quota
   * Ship cannot price.
   */
  cost?: { usd: number; priced: boolean; unpriced: boolean };
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
}

/**
 * The content view: what the run SAID. Task text, conversation, diffs,
 * output, logs — the run page's own projections, so a program reads exactly
 * what a person does. Served only to `runs:content`, through `scrubDeep`.
 */
export interface RunContentView {
  task: string;
  plan?: string;
  /** The question a run parked on an ```ask is waiting to have answered. */
  question?: string;
  /** The agent's final summary, when it left one. */
  summary?: string;
  conversation: Message[];
  diffs: DiffSnapshot[];
  findings: ScanFinding[];
  findingsNotes: string[];
  /** Each recorded verification check with its (bounded) output. */
  verification: Evidence;
  /** What the agent did turn by turn, with each turn's command output — the page's Activity view. */
  timeline: TimelineItem[];
  /** An index of every recorded step. */
  steps: RecordedStep[];
  /** Why the run ended without a result, in the log's own words. */
  error?: { class: RunErrorClass; step?: string; message: string };
  /** Earlier runs of the same thread this caller may view, oldest first. */
  ancestors: Array<{ runId: string; task: string; result: string; messages: Message[] }>;
}

const obj = (value: unknown): Record<string, any> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {});
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const commit = (value: unknown): string | undefined => (typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value) ? value : undefined);

/** The last event of a type, without ES2023's findLast. */
function lastOf(events: readonly WorkflowEvent[], type: string): WorkflowEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) if (events[i]!.type === type) return events[i]!;
  return undefined;
}

/** The error class, judged the way explain.ts judges an ending: most specific first. */
function errorOf(meta: RunMeta | null, events: readonly WorkflowEvent[]): RunStatusView["error"] {
  const completed = lastOf(events, "run-completed");
  const outcome = completed === undefined ? undefined : text(obj(obj(completed.data).output).status);
  if (lastOf(events, "run-failed") !== undefined) return { class: "failed" };
  if (lastOf(events, "run-cancelled") !== undefined) return { class: "cancelled" };
  if (outcome !== undefined && UNFINISHED_OUTCOMES.has(outcome)) return { class: outcome as RunErrorClass };
  // A failed step the run then got past (a resume) is history, not an ending.
  const failedStep = lastOf(events, "step-failed");
  if (failedStep !== undefined && outcome === undefined) return { class: "step-failed", step: failedStep.name ?? "(unnamed step)" };
  if (meta?.status === "failed") return { class: "failed" };
  return undefined;
}

/** The log's own words for an ending, for the class the status view reports. */
function errorText(events: readonly WorkflowEvent[], error: NonNullable<RunStatusView["error"]>): string | undefined {
  const failure = (value: unknown): string => {
    if (typeof value === "string" && value.trim() !== "") return value;
    const recorded = obj(value);
    for (const key of ["detail", "message", "title"]) {
      const said = text(recorded[key]);
      if (said !== undefined && said.trim() !== "") return said;
    }
    return "No error detail was recorded.";
  };
  if (error.class === "cancelled") {
    const reason = text(obj(lastOf(events, "run-cancelled")?.data).reason);
    return reason ?? "Cancelled.";
  }
  if (error.class === "step-failed") {
    const step = lastOf(events, "step-failed");
    return step === undefined ? undefined : `${step.name ?? "step"} failed: ${failure(obj(step.data).error)}`;
  }
  const threw = lastOf(events, "run-failed");
  return threw === undefined ? undefined : failure(obj(threw.data).error);
}

/**
 * The status view of a run. With the log loaded it carries everything; with
 * no events (the list, which reads metadata only) the fields that come from
 * the log are simply absent, and a caller reads them from the single-run
 * status endpoint.
 *
 * `lineage` (for a scoped API token) decides whether a parent, root or other
 * run reference may be named; a reference to a run the caller cannot read is
 * left out.
 */
export async function runStatusView(runId: string, loaded: LoadedRun, lineage?: (runId: string) => Promise<boolean>): Promise<RunStatusView> {
  const { meta, events } = loaded;
  const started = events.find((e) => e.type === "run-started");
  const input = obj(obj(started?.data).input);
  const outcome = runOutcome(events);
  const facts = verificationFactsFromEvents(events);
  const completed = lastOf(events, "run-completed");
  const terminal = lastOf(events, "run-completed") ?? lastOf(events, "run-failed") ?? lastOf(events, "run-cancelled");
  const error = errorOf(meta, events);
  const setup = obj(obj(events.find((e) => e.type === "step-completed" && e.name === "repo-setup")?.data).result);
  const named = async (id: string | undefined): Promise<string | undefined> => (id === undefined || lineage === undefined || (await lineage(id)) ? id : undefined);
  const parent = text(input.parentRunId);
  const root = text(obj(started?.data).taskRootRunId);
  const number = typeof facts.pr?.number === "number" && facts.pr.number > 0 ? facts.pr.number : /^\d+$/.test(outcome.pr ?? "") ? Number(outcome.pr) : undefined;
  const prUrl = text(facts.pr?.url) ?? (/^https?:\/\//.test(outcome.pr ?? "") ? outcome.pr : undefined);
  const pushed = facts.push?.kind === "pushed" ? commit(facts.push.sha) : undefined;
  let turns: number | undefined;
  for (const event of events) {
    if (event.type !== "step-completed") continue;
    const turn = /^turn-(\d+)-exec$/.exec(event.name ?? "");
    if (turn !== null) turns = Math.max(turns ?? 0, Number(turn[1]) + 1);
  }
  // A harness that counted its own turns records the number (audit.ts reads the same field).
  const recordedTurns = obj(obj(completed?.data).output).turns;
  if (typeof recordedTurns === "number" && Number.isFinite(recordedTurns)) turns = Math.max(turns ?? 0, recordedTurns);
  const cost = costUSD(meta?.model ?? "", outcome.usage);
  const view: RunStatusView = {
    runId,
    repo: repoOfRun(meta, events) ?? null,
    state: meta?.status ?? "unknown",
    ...(meta?.status === "waiting" && meta.eventName !== undefined ? { waitingOn: meta.eventName } : {}),
    ...(text(obj(obj(completed?.data).output).status) !== undefined ? { outcome: text(obj(obj(completed?.data).output).status) } : {}),
    ...(error !== undefined ? { error } : {}),
    createdAt: meta?.createdAt ?? events[0]?.at ?? "",
    updatedAt: meta?.updatedAt ?? events[events.length - 1]?.at ?? meta?.createdAt ?? "",
    ...(meta?.claimedAt !== undefined ? { claimedAt: meta.claimedAt } : {}),
    ...(terminal !== undefined ? { finishedAt: terminal.at } : {}),
    model: meta?.model ?? text(input.model) ?? "",
    harness: harnessLabel(events),
    ...(text(input.mode) !== undefined ? { mode: text(input.mode) } : {}),
    ...(parent !== undefined ? { parentRunId: await named(parent) } : {}),
    ...(root !== undefined ? { taskRootRunId: await named(root) } : {}),
    ...(number !== undefined || prUrl !== undefined ? { pr: { ...(number !== undefined ? { number } : {}), ...(prUrl !== undefined ? { url: prUrl } : {}) } } : {}),
    ...(text(setup.branch) !== undefined || text(setup.base) !== undefined || commit(setup.headSha) !== undefined || pushed !== undefined
      ? { branch: { ...(text(setup.branch) !== undefined ? { name: text(setup.branch) } : {}), ...(text(setup.base) !== undefined ? { base: text(setup.base) } : {}), ...(commit(setup.headSha) !== undefined ? { checkedOut: commit(setup.headSha) } : {}), ...(pushed !== undefined ? { pushed } : {}) } }
      : {}),
    ...(turns !== undefined && turns > 0 ? { turns } : {}),
    // Cost is the log's to tell: without the log it is unknown, not zero.
    ...(events.length > 0
      ? { cost: { usd: cost, priced: isPricedModel(meta?.model ?? "") || typeof outcome.usage?.costUSD === "number", unpriced: outcome.usage?.priced === false } }
      : {}),
    ...(outcome.usage !== undefined
      ? { usage: { inputTokens: outcome.usage.inputTokens, outputTokens: outcome.usage.outputTokens, ...(outcome.usage.cacheReadTokens !== undefined ? { cacheReadTokens: outcome.usage.cacheReadTokens } : {}), ...(outcome.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: outcome.usage.cacheWriteTokens } : {}) } }
      : {}),
  };
  return view;
}

/** The content view of a run: the run page's projections, unredacted here and scrubbed once at the boundary (`scrubDeep`). */
export async function runContentView(deps: RunReadDeps, user: Principal, runId: string, loaded: LoadedRun): Promise<RunContentView> {
  const { meta, events } = loaded;
  const input = obj(obj(events.find((e) => e.type === "run-started")?.data).input);
  const outcome = runOutcome(events);
  const plan = planFrom(events);
  const scanned = findingsFrom(events);
  const error = errorOf(meta, events);
  const question = meta?.eventName !== undefined && isAskEvent(meta.eventName) ? pendingQuestion(events) : undefined;
  // Ancestors are content too: for a token (or a test's stand-in) the walk
  // stops at one the caller may not view, without naming it.
  const decide = deps.mayView ?? mayViewRun;
  const mayViewAncestor: ThreadHistoryOptions["mayView"] =
    user.token !== undefined || deps.mayView !== undefined ? (ancestorId, repo) => decide(user, ancestorId, { repoOf: async () => repo }) : undefined;
  const { history } = await threadHistory({ store: deps.runtime.store! }, runId, mayViewAncestor === undefined ? {} : { mayView: mayViewAncestor });
  const summary = text(obj(obj(lastOf(events, "run-completed")?.data).output).agentSummary) ?? outcome.summary;
  return {
    task: text(input.userMessage) ?? text(input.task) ?? meta?.task ?? "",
    ...(plan !== undefined ? { plan } : {}),
    ...(question !== undefined ? { question } : {}),
    ...(summary !== undefined ? { summary } : {}),
    conversation: conversation(events),
    diffs: diffSnapshots(events),
    findings: scanned.findings,
    findingsNotes: scanned.notes,
    verification: evidence(verificationFactsFromEvents(events)),
    timeline: toTimeline(events),
    steps: recordedSteps(events),
    ...(error !== undefined ? { error: { ...error, message: errorText(events, error) ?? "No error detail was recorded." } } : {}),
    ancestors: history.slice(0, -1).map((h) => ({ runId: h.runId, task: h.task, result: h.result, messages: conversation(h.events).slice(-20) })),
  };
}

/** A string in the content view is bounded to this many characters (a diff to ten times that), after redaction. */
export const CONTENT_TEXT_LIMIT = 20_000;

/**
 * The existing redaction, applied once at the boundary to every string of
 * the content view: the pattern rules (redact.ts) and the reader process's
 * own secret values. Then each string is bounded. Redaction is a reduction,
 * not a guarantee — a secret no pattern recognises, printed by a tool, can
 * pass — which is why content is its own capability and documented as
 * best-effort. The order is scrub-then-cut: a secret straddling a cut is
 * whole when the patterns see it.
 */
export function scrubDeep<T>(value: T, key = ""): T {
  if (typeof value === "string") return clamp(scrub(value), key === "diff" ? CONTENT_TEXT_LIMIT * 10 : CONTENT_TEXT_LIMIT) as T;
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, key)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value as Record<string, unknown>)) out[name] = scrubDeep(item, name);
    return out as T;
  }
  return value;
}

// ── The endpoints ────────────────────────────────────────────────────────

/** GET /api/runs/:id — the status view. */
export async function runStatusResponse(deps: RunReadDeps, user: Principal, runId: string): Promise<Response> {
  const gate = await authorizeRunRead(deps, user, runId, "status", { events: true });
  if (!gate.ok) return gate.response;
  const view = await runStatusView(runId, gate.run, await lineageRule(deps, user));
  return json(200, view);
}

/** GET /api/runs/:id/result — the status view and the content view, redacted. */
export async function runResultResponse(deps: RunReadDeps, user: Principal, runId: string): Promise<Response> {
  const gate = await authorizeRunRead(deps, user, runId, "content", { events: true });
  if (!gate.ok) return gate.response;
  const status = await runStatusView(runId, gate.run, await lineageRule(deps, user));
  const content = scrubDeep(await runContentView(deps, user, runId, gate.run));
  return json(200, { status, content });
}

/** For a scoped API token, the rule that keeps a lineage reference only when it may be followed. Nothing for a person. */
async function lineageRule(deps: RunReadDeps, user: Principal): Promise<((runId: string) => Promise<boolean>) | undefined> {
  if (user.token === undefined) return undefined;
  const decide = deps.mayView ?? mayViewRun;
  return (id: string) => decide(user, id, { repoOf: (runId) => runRepoOf(deps.runtime as Pick<ShipRuntime, "loadMeta" | "store">, runId) });
}

export const RUN_LIST_DEFAULT_LIMIT = 20;
export const RUN_LIST_MAX_LIMIT = 100;
/** How much of the history one list call scans. The list reads metadata only, so this is one bounded read. */
export const RUN_LIST_SCAN_LIMIT = 500;

function queryInt(raw: string | null, fallback: number): number {
  if (raw === null || raw.trim() === "") return fallback;
  return /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
}

/**
 * GET /api/runs — the status view of recent runs, newest first.
 *
 * `limit` (default 20, at most 100), `offset`, `repo` (an owner/name slug, or
 * a clone URL) and `state` filter the RUN_LIST_SCAN_LIMIT most recent runs.
 * Every run is subject to the same access rule as the single-run reads, so a
 * scoped API token's list holds only the runs on its allowlisted
 * repositories — and, being a read of each, is audited for each.
 */
export async function runListResponse(deps: RunReadDeps, user: Principal, query: URLSearchParams): Promise<Response> {
  const rawLimit = queryInt(query.get("limit"), RUN_LIST_DEFAULT_LIMIT);
  const rawOffset = queryInt(query.get("offset"), 0);
  const rawRepo = (query.get("repo") ?? "").trim();
  // undefined = no filter; null = a filter that does not name a repository.
  const repoFilter = rawRepo === "" ? undefined : repoSlug(rawRepo);
  if (!Number.isFinite(rawLimit) || !Number.isFinite(rawOffset) || rawOffset < 0 || (rawRepo !== "" && repoFilter == null)) {
    return json(400, { error: "limit and offset must be non-negative integers and repo an owner/name slug" });
  }
  const limit = Math.min(Math.max(1, Math.trunc(rawLimit)), RUN_LIST_MAX_LIMIT);
  const offset = Math.trunc(rawOffset);
  const state = query.get("state");
  if (deps.runtime.listMeta === undefined || deps.runtime.store === undefined) return json(503, { error: "run listing is not available" });
  const runtime = deps.runtime as Pick<ShipRuntime, "loadMeta" | "store" | "listMeta"> & Partial<Pick<ShipRuntime, "readAudit">>;
  const metas = await runtime.listMeta({ limit: RUN_LIST_SCAN_LIMIT });
  const decide = deps.mayView ?? mayViewRun;
  const visible: RunMeta[] = [];
  for (const meta of metas) {
    if (state !== null && state !== "" && meta.status !== state) continue;
    // A run that predates RunMeta.repo is placed by its log — looked up only
    // for a token, which is the only caller the answer can differ for.
    const runRepo = repoOfRun(meta, []) ?? (user.token !== undefined ? await runRepoOf(runtime, meta.runId) : undefined);
    if (repoFilter !== undefined && runRepo !== repoFilter) continue;
    if (!(await decide(user, meta.runId, { repoOf: async () => runRepo }))) continue;
    visible.push(meta);
  }
  const page = visible.slice(offset, offset + limit);
  try {
    const at = new Date((deps.now ?? Date.now)()).toISOString();
    for (const meta of page) await recordRead(runtime, user, { runId: meta.runId, view: "status", at });
  } catch {
    return readAuditUnavailable();
  }
  const runs = await Promise.all(page.map((meta) => runStatusView(meta.runId, { meta, events: [] })));
  return json(200, { runs, total: visible.length, offset, limit, scanned: metas.length });
}
