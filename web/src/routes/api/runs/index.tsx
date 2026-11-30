import type { LoaderArgs } from "@neutron-build/core";

import { currentUser } from "../../../lib/session.server.js";
import { shipRuntime } from "../../../lib/store.server.js";
import { requireRouteRole } from "../../../lib/route-access.server.js";
import { runListResponse } from "../../../lib/run-read.server.js";

export const config = { mode: "app" };

/**
 * GET /api/runs — recent runs as JSON, newest first: the STATUS view of each
 * (run-read.server.ts), so a program can find a run without parsing HTML.
 *
 *   curl -sS "$SHIP_URL/api/runs?repo=acme/api&state=failed&limit=20" \
 *     -H "authorization: Bearer $SHIP_WEB_TOKEN"
 *
 * Query: `limit` (default 20, at most 100), `offset`, `repo` (an owner/name
 * slug or a clone URL), `state`. The RUN_LIST_SCAN_LIMIT most recent runs
 * are scanned; `total` counts the matches among them. List items carry the
 * fields recorded on a run's metadata; cost, outcome, error, pull request
 * and branch are read from the run's log and are on GET /api/runs/<id>.
 *
 * Every run is subject to the same access rule as the single-run reads
 * (run-access.server.ts). A scoped API token with `runs:status` sees only the
 * runs on its allowlisted repositories, and each run listed is a read: it is
 * recorded in the read audit.
 *
 * Loader only, on purpose: a reader has nothing to submit here.
 */
export async function loader({ request }: LoaderArgs): Promise<Response> {
  await requireRouteRole(request, "/api/runs", "loader");
  const principal = await currentUser(request);
  if (principal === null) return json(401, { error: "unauthorized — send Authorization: Bearer <token>" });
  return runListResponse({ runtime: await shipRuntime() }, principal, new URL(request.url).searchParams);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

// A route with only server handlers still needs a default export or the router
// does not register it (see api/runs/[id]/decide.tsx).
export default function Never() {
  return null;
}
