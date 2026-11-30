import type { ActionArgs } from "@neutron-build/core";

import { currentUser } from "../../../../lib/session.server.js";
import { shipRuntime } from "../../../../lib/store.server.js";
import { requireRouteRole } from "../../../../lib/route-access.server.js";
import { revokeToken } from "../../../../lib/tokens.server.js";

export const config = { mode: "app" };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/**
 * POST /api/tokens/<id>/revoke — revoke a scoped API token. Takes effect on
 * the token's next request: its grant is re-read from the store every time,
 * so nothing has to be restarted. The row is kept — a revocation is a record,
 * with its time — and revoking twice keeps the first time. 404 for an id no
 * token has.
 *
 *   curl -sS -X POST "$SHIP_URL/api/tokens/<token-id>/revoke" \
 *     -H "authorization: Bearer $SHIP_WEB_TOKEN"
 *
 * Admin only, at the route gate and again in the handler.
 */
export async function action({ request, params }: ActionArgs): Promise<Response> {
  await requireRouteRole(request, "/api/tokens/:id/revoke", "action");
  if ((await currentUser(request)) === null) return json(401, { error: "unauthorized — send Authorization: Bearer <SHIP_WEB_TOKEN>" });
  const runtime = await shipRuntime();
  try {
    const token = await revokeToken({ tokens: runtime.apiTokens }, (params as { id?: string }).id);
    if (token === null) return json(404, { error: "no such token" });
    return json(200, { token });
  } catch (error) {
    return json(400, { error: error instanceof Error ? error.message : "the token could not be revoked" });
  }
}

// A route with only server handlers still needs a default export or the router
// does not register it (see api/runs/[id]/decide.tsx).
export default function Never() {
  return null;
}
