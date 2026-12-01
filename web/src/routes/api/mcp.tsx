import { handleMcp } from "../../lib/mcp.server.js";

export const config = { mode: "app" };

/**
 * POST /api/mcp — Ship's inbound MCP server (lane 1.3b): JSON-RPC 2.0 over
 * the Streamable HTTP transport, stateless, for an agent holding a scoped
 * API token. Three read tools — ship_runs_list, ship_run_status,
 * ship_run_result — each a thin adapter over the same run-read service the
 * JSON endpoints call. Off until SHIP_MCP_SERVER is on, and then 404.
 *
 * The logic lives in lib/mcp.server.ts; see its header for the auth rule
 * (a scoped token only — 401 for the master token, a session or nobody),
 * the Origin rule and the body cap.
 *
 * This path authenticates inside the handler and is exempt from the layout's
 * session gate by exact path (_layout.tsx), exactly like the HMAC-authenticated
 * /api/incidents/intake routes: the middleware would refuse a token's POST as
 * a viewer's mutation, and its CSRF check is a Host-equals-Origin rule this
 * endpoint must not use. Every gate it would have applied is applied in the
 * handler, more strictly.
 *
 * GET and HEAD are 405 with `Allow: POST`: there is no server push, no
 * session to open and nothing to stream. (While the flag is off, every
 * method answers the same 404 an unknown path gets.)
 */
export async function action({ request }: { request: Request }): Promise<Response> {
  return handleMcp(request);
}

export async function loader({ request }: { request: Request }): Promise<Response> {
  return handleMcp(request);
}

// A route with only server handlers still needs a default export or the
// router does not register it (see api/runs/[id]/decide.tsx).
export default function Never() {
  return null;
}
