// Throw resource responses for compatibility with Neutron dev, which otherwise tries to render them.
import { runData } from "../../../../lib/run-data.server.js";
import { currentUser } from "../../../../lib/session.server.js";
import { requireRouteRole } from "../../../../lib/route-access.server.js";
import { runNotFound } from "../../../../lib/run-read.server.js";
export const config = { mode: "app" };
export async function loader({
  request,
  params,
}: {
  request: Request;
  params: { id: string };
}): Promise<Response> {
  await requireRouteRole(request, "/api/runs/:id/workspace", "loader");
  if (!(await currentUser(request)))
    throw new Response("Unauthorized", { status: 401 });
  // A scoped API token's 404 for a run outside its allowlist is the same
  // JSON an unknown run gets (run-read.server.ts). A person reading an
  // unknown run still receives the payload with `meta: null`, as before.
  const body = await runData({ request, params }, { notFound: () => runNotFound(params.id) });
  // Hono replaces global Response; inherited Response.json returns the native
  // class and fails Neutron’s instanceof check in production.
  throw new Response(JSON.stringify(body), {
    headers: { "cache-control": "no-store", "content-type": "application/json" },
  });
}
