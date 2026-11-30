import type { WorkflowEvent } from "@neutron-build/workflow";
import type { ReadAuditEntry, ReadView, RunMeta, ShipRuntime } from "teploy-ship/runtime";

import { mayViewRun, repoOfRun } from "./run-access.server.js";
import type { MayViewRun } from "./run-access.server.js";
import type { Principal } from "./session.server.js";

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
  /** `store` and `readAudit` are read only where the gate needs them: the log for an unknown run or a token's repository, the audit for a token. */
  runtime: Pick<ShipRuntime, "loadMeta"> & Partial<Pick<ShipRuntime, "store" | "readAudit">>;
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
