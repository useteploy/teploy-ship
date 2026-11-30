import { liveViewEnabled, readLiveView } from "../../../dist/live-view.js";
import type { LiveViewState } from "../../../dist/live-view.js";
import type { ShipRuntime } from "teploy-ship/runtime";

import { currentUser, requiredRole, roleAllows, type Principal } from "./session.server.js";
import { shipRuntime } from "./store.server.js";
import { scopedTokenMayReach } from "./route-access.server.js";
import type { MayViewRun } from "./run-access.server.js";
import { authorizeRunRead, contentJson, json, mayCauseReadSideEffects } from "./run-read.server.js";

export { liveViewEnabled };

type Deps = {
  principal: (request: Request) => Promise<Principal | null>;
  /** `store` and `readAudit` are read only for a scoped API token; a person's read needs neither. */
  runtime: () => Promise<Pick<ShipRuntime, "config" | "loadMeta"> & Partial<Pick<ShipRuntime, "store" | "readAudit">>>;
  enabled: () => boolean;
  /** Tests only: stands in for run-access mayViewRun. */
  mayView?: MayViewRun;
};

const DEFAULT_DEPS: Deps = {
  principal: currentUser,
  runtime: shipRuntime,
  enabled: () => liveViewEnabled(),
};

const TERMINAL = new Set(["completed", "failed", "cancelled", "cancelling"]);

export type LiveViewBody = LiveViewState & { active: boolean; servedAt: string };

/**
 * GET /api/runs/<id>/live — the live view's read (D5). Access is the run
 * page's, exactly: a signed-in principal whose role clears the same
 * `requiredRole` gate the layout applies to /runs/<id> (viewer), who may view
 * THIS run (run-access.server.ts). There is no write surface here; the module
 * exports a loader only.
 *
 * A scoped API token with `runs:content` may read this for a run on a
 * repository in its allowlist. Any other run — or an unknown one — is the
 * same 404, and an answered read is recorded in the read audit first.
 */
export async function liveViewResponse(request: Request, runId: string, deps: Deps = DEFAULT_DEPS): Promise<Response> {
  const principal = await deps.principal(request);
  if (principal === null) return json(401, { error: "unauthorized" });
  if (!roleAllows(principal.role, requiredRole("GET", `/runs/${runId}`))) return json(403, { error: "forbidden" });
  // Second lock for a scoped API token, as the role line above is for
  // everyone: this route returns content, so a status-only token is refused
  // here too, not only by the route's own gate.
  if (principal.token !== undefined && !scopedTokenMayReach("/api/runs/:id/live", "loader", principal.token)) return json(403, { error: "this route needs the runs:content capability, which this scoped token does not hold" });
  if (!deps.enabled()) return json(503, { error: "live view is not enabled — clear SHIP_LIVE_VIEW or set it on" });
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(runId)) return json(404, { error: "run not found" });
  const runtime = await deps.runtime();
  // The run-access gate (run-read.server.ts). The flag check above stays
  // first, as it was: a 503 names no run.
  const gate = await authorizeRunRead({ runtime, ...(deps.mayView ? { mayView: deps.mayView } : {}) }, principal, runId, "content", {
    notFound: () => json(404, { error: "run not found" }),
  });
  if (!gate.ok) return gate.response;
  const meta = gate.run.meta!;
  const active = !TERMINAL.has(meta.status);
  // The watch heartbeat makes the worker compute diffs inside the sandbox for
  // this run. A person's read refreshes it, as it always has; a scoped API
  // token's read causes no write, so it is answered with what the worker last
  // recorded for the people who are watching.
  const state = await readLiveView(runtime.config, runId, { active, by: principal.user, watch: mayCauseReadSideEffects(principal) });
  const body: LiveViewBody = { ...state, active, servedAt: new Date().toISOString() };
  return contentJson(principal, body);
}
