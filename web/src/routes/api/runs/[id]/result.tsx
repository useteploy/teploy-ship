import type { LoaderArgs } from "@neutron-build/core";

import { currentUser } from "../../../../lib/session.server.js";
import { shipRuntime } from "../../../../lib/store.server.js";
import { requireRouteRole } from "../../../../lib/route-access.server.js";
import { runResultResponse } from "../../../../lib/run-read.server.js";

export const config = { mode: "app" };

/**
 * GET /api/runs/<id>/result — the result of a run as JSON: the status view
 * and, beside it, the CONTENT view (run-read.server.ts) — task text, plan,
 * conversation, diffs, the agent's summary, scan findings, verification
 * checks with their output, the turn-by-turn timeline and the index of
 * recorded steps, plus the earlier runs of the same thread.
 *
 *   curl -sS "$SHIP_URL/api/runs/<run-id>/result" \
 *     -H "authorization: Bearer $SHIP_WEB_TOKEN"
 *
 * Content is `runs:content`: a scoped token with `runs:status` alone is
 * refused here with 403 and reads /api/runs/<id> instead. Every string is
 * passed through Ship's existing redaction (redact.ts) once, at the
 * boundary. That redaction is BEST-EFFORT: it rewrites the shapes it
 * recognises and this process's own secret values, and may still include
 * secrets that a tool printed in a shape it does not know. Grant
 * `runs:content` only where that is understood.
 *
 * A run outside a scoped token's allowlist answers the same 404 an unknown
 * run does. Every read by a scoped token is recorded in the read audit.
 *
 * Loader only, on purpose: an observer has nothing to submit here.
 */
export async function loader({ request, params }: LoaderArgs): Promise<Response> {
  await requireRouteRole(request, "/api/runs/:id/result", "loader");
  const principal = await currentUser(request);
  if (principal === null) return json(401, { error: "unauthorized — send Authorization: Bearer <token>" });
  const runId = (params as { id?: string }).id ?? "";
  if (runId === "") return json(400, { error: "run id is required" });
  return runResultResponse({ runtime: await shipRuntime() }, principal, runId);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

// A route with only server handlers still needs a default export or the router
// does not register it (see api/runs/[id]/decide.tsx).
export default function Never() {
  return null;
}
