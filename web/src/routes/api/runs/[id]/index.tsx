import type { LoaderArgs } from "@neutron-build/core";

import { currentUser } from "../../../../lib/session.server.js";
import { shipRuntime } from "../../../../lib/store.server.js";
import { requireRouteRole } from "../../../../lib/route-access.server.js";
import { runStatusResponse } from "../../../../lib/run-read.server.js";

export const config = { mode: "app" };

/**
 * GET /api/runs/<id> — one run as JSON, the STATUS view (run-read.server.ts):
 * id, repository, state, timestamps, branch and pull request, cost and usage,
 * and the class of an error if the run ended without one. Nothing a run
 * SAID — no task text, conversation, diff, output or log — which is what a
 * `runs:status` token is granted, and all it ever receives.
 *
 *   curl -sS "$SHIP_URL/api/runs/<run-id>" \
 *     -H "authorization: Bearer $SHIP_WEB_TOKEN"
 *
 * The run must be one the caller may view (run-access.server.ts). A run
 * outside a scoped token's allowlist answers the same 404 an unknown run
 * does. Every read by a scoped token is recorded in the read audit.
 *
 * Loader only, on purpose: an observer has nothing to submit here.
 */
export async function loader({ request, params }: LoaderArgs): Promise<Response> {
  await requireRouteRole(request, "/api/runs/:id", "loader");
  const principal = await currentUser(request);
  if (principal === null) return json(401, { error: "unauthorized — send Authorization: Bearer <token>" });
  const runId = (params as { id?: string }).id ?? "";
  if (runId === "") return json(400, { error: "run id is required" });
  return runStatusResponse({ runtime: await shipRuntime() }, principal, runId);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

// A route with only server handlers still needs a default export or the router
// does not register it (see api/runs/[id]/decide.tsx).
export default function Never() {
  return null;
}
