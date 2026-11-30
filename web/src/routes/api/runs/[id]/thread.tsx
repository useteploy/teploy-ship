import type { LoaderArgs } from "@neutron-build/core";
import type { ShipRuntime } from "teploy-ship/runtime";

import { runThread, threadViewEnabled } from "../../../../lib/thread-chain.server.js";
import type { ThreadView } from "../../../../lib/thread-chain.server.js";
import type { Principal } from "../../../../lib/session.server.js";
import { shipRuntime } from "../../../../lib/store.server.js";
import { requireRouteRole } from "../../../../lib/route-access.server.js";
import { mayViewRun, runRepoOf } from "../../../../lib/run-access.server.js";
import { auditReads, contentJson, authorizeRunRead, json } from "../../../../lib/run-read.server.js";

export const config = { mode: "app" };

/**
 * The steering thread, read-only (steering slice B): for a run id — the
 * root, or any member of its chain — the whole follow-up chain with each
 * run's steer notes and ask parks, ordered root first.
 *
 *   curl -sS "$SHIP_URL/api/runs/<run-id>/thread" \
 *     -H "authorization: Bearer $SHIP_WEB_TOKEN"
 *
 * This is the surface pass-through clients (a future MCP, akiroo) read
 * rather than re-deriving the chain from run logs themselves — one
 * projection, one place to keep honest. Auth is the existing bearer
 * credential, same as the sibling findings route: reading a thread needs no
 * authority grant beyond being signed in, because every authenticated role
 * can already read each run page the chain links to.
 *
 * Flag: SHIP_THREAD_VIEW (on unless explicitly off — 503 with the reason,
 * the incident-intake pattern, rather than a 404 that says nothing about
 * why).
 *
 * A scoped API token (`Bearer tps_…`, runs:content) may read this for a run
 * on a repository in its allowlist. The requested run outside it is the same
 * 404 an unknown run gets. A chain can cross repositories (a parent link, a
 * fork), so for a token every member is checked the same way and the ones it
 * may not view are left out — the chain is cut there, not shortened in a way
 * that names them. Every member the chain does serve is a read, and is
 * recorded as one.
 */
export async function loader({ request, params }: LoaderArgs): Promise<Response> {
  const principal = await requireRouteRole(request, "/api/runs/:id/thread", "loader");
  if (!threadViewEnabled()) {
    return json(503, { error: "thread view is not enabled — clear SHIP_THREAD_VIEW or set it on" });
  }
  const runId = (params as { id?: string }).id ?? "";
  if (runId === "") return json(400, { error: "run id is required" });

  const runtime = await shipRuntime();
  // A chain that cannot be walked (a missing run-started in an ancestor, say)
  // is an honest 500-shaped answer, not a wrong chain. The reason names runs
  // ("Conversation history is missing run …") — a person gets it, a scoped
  // API token gets the fact without the names: it may not read those runs.
  const walkFailed = (error: unknown): Response =>
    json(500, principal.token === undefined ? { error: `thread could not be read: ${error instanceof Error ? error.message : String(error)}` } : { error: "thread could not be read" });

  // The run-access gate (run-read.server.ts), before the chain is walked.
  const gate = await authorizeRunRead({ runtime }, principal, runId, "content", {
    notFound: () => json(404, { error: `no such run: ${runId}` }),
  });
  if (!gate.ok) return gate.response;

  let thread;
  try {
    // Reuse the log the gate loaded when it loaded one (it does so only for
    // an unknown run or a token's repository); otherwise the walk reads it.
    const cached = gate.run.events.length > 0 ? gate.run.events : undefined;
    thread = await runThread({ ...runtime, store: { load: (id: string) => (id === runId && cached !== undefined ? Promise.resolve(cached) : runtime.store.load(id)) } }, runId);
  } catch (error) {
    return walkFailed(error);
  }
  if (thread === null) return json(404, { error: `no such run: ${runId}` });
  if (principal.token !== undefined) {
    try {
      thread = await viewableThread(runtime, thread, principal);
    } catch (error) {
      return walkFailed(error);
    }
  }
  // The chain serves every member's summary, steering notes and questions:
  // each member other than the one asked for was read as much as it was.
  const refused = await auditReads({ runtime }, principal, "content", thread.runs.map((run: { runId: string }) => run.runId).filter((id: string) => id !== runId));
  if (refused !== null) return refused;
  return contentJson(principal, thread);
}

/**
 * The chain as a token may see it: only the members it may view, asked the
 * same way the requested run was (mayViewRun). Ancestors keep their walked
 * order; the anchor becomes the oldest member that remains, and a member's
 * lineage links (parent, fork, stack) point only at members that remain — so
 * the view never names a run the token cannot read.
 */
async function viewableThread(runtime: ShipRuntime, thread: ThreadView, principal: Principal): Promise<ThreadView> {
  const access = { repoOf: (id: string) => runRepoOf(runtime, id) };
  const visible = new Map<string, boolean>();
  for (const run of thread.runs) visible.set(run.runId, await mayViewRun(principal, run.runId, access));
  const shown = (runId: string): boolean => visible.get(runId) === true;
  const runs = thread.runs
    .filter((run) => shown(run.runId))
    .map((run) => {
      // Destructured out first: a link to a hidden member is dropped, not kept by a spread.
      const { forkOf, stackedOn, ...rest } = run;
      return {
        ...rest,
        parentRunId: run.parentRunId !== null && shown(run.parentRunId) ? run.parentRunId : null,
        ...(forkOf !== undefined && shown(forkOf.runId) ? { forkOf } : {}),
        ...(stackedOn !== undefined && shown(stackedOn.runId) ? { stackedOn } : {}),
      };
    });
  const root = shown(thread.root) ? thread.root : (runs[0]?.runId ?? thread.run);
  return { ...thread, runs, root };
}

// A route with only server handlers still needs a default export or the router
// does not register it (see api/runs/[id]/decide.tsx).
export default function Never() {
  return null;
}
