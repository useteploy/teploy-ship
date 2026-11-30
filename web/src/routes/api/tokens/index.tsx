import type { ActionArgs, LoaderArgs } from "@neutron-build/core";

import { currentUser } from "../../../lib/session.server.js";
import { shipRuntime } from "../../../lib/store.server.js";
import { requireRouteRole } from "../../../lib/route-access.server.js";
import { createToken, listTokens } from "../../../lib/tokens.server.js";
import type { NewTokenRequest } from "../../../lib/tokens.server.js";

export const config = { mode: "app" };

function json(status: number, body: unknown): Response {
  // no-store on every answer: the create answer carries the plaintext once.
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/**
 * GET /api/tokens — every scoped API token, newest first, with its state
 * (active, expired, revoked) and how many reads it has made. A hash is never
 * listed and a plaintext never exists to list.
 *
 * POST /api/tokens — mint one. The body is JSON:
 *
 *   { "name": "ci-status", "capabilities": ["runs:status"],
 *     "repos": ["acme/api"], "expiresAt": "2027-01-31" }
 *
 * `capabilities` has no default — nobody is granted more than they said —
 * and `runs:content` is the wider grant (it includes status, and its reads
 * carry run content under a best-effort redaction). `repos` is the exact
 * allowlist, as owner/name slugs or clone URLs. `expiresAt` is optional: an
 * ISO instant, or `YYYY-MM-DD` for the end of that day.
 *
 * The answer is 201 with the token and its plaintext. That plaintext is
 * shown THIS ONCE and never again — not stored, not listed, not recoverable.
 * Keep it before closing the response.
 *
 * Admin only, at the route gate and again in each handler. A scoped API
 * token is never an admin, so no token can mint or list another.
 */
export async function loader({ request }: LoaderArgs): Promise<Response> {
  await requireRouteRole(request, "/api/tokens", "loader");
  if ((await currentUser(request)) === null) return json(401, { error: "unauthorized — send Authorization: Bearer <SHIP_WEB_TOKEN>" });
  const runtime = await shipRuntime();
  return json(200, { tokens: await listTokens({ tokens: runtime.apiTokens, audit: runtime.readAudit }) });
}

export async function action({ request }: ActionArgs): Promise<Response> {
  await requireRouteRole(request, "/api/tokens", "action");
  const principal = await currentUser(request);
  if (principal === null) return json(401, { error: "unauthorized — send Authorization: Bearer <SHIP_WEB_TOKEN>" });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "send a JSON body: { name, capabilities, repos, expiresAt? }" });
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return json(400, { error: "send a JSON object: { name, capabilities, repos, expiresAt? }" });
  }
  const runtime = await shipRuntime();
  try {
    const created = await createToken({ tokens: runtime.apiTokens }, body as NewTokenRequest, principal.user);
    return json(201, { token: created.token, plaintext: created.plaintext });
  } catch (error) {
    return json(400, { error: error instanceof Error ? error.message : "the token could not be created" });
  }
}

// A route with only server handlers still needs a default export or the router
// does not register it (see api/runs/[id]/decide.tsx).
export default function Never() {
  return null;
}
