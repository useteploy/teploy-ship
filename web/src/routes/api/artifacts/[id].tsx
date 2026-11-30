// Throw resource responses for compatibility with Neutron dev, which otherwise tries to render them.
import { shipRuntime } from "../../../lib/store.server.js";
import { currentUser, type Principal } from "../../../lib/session.server.js";
import { mayViewArtifact } from "../../../lib/run-access.server.js";
import { recordRead } from "../../../lib/run-read.server.js";
import { requireRouteRole } from "../../../lib/route-access.server.js";
export const config = { mode: "app" };
export async function loader({
  request,
  params,
  mayView,
}: {
  request: Request;
  params: { id: string };
  /** Tests only: stands in for run-access mayViewRun. */
  mayView?: (user: Principal, runId: string) => Promise<boolean>;
}): Promise<Response> {
  await requireRouteRole(request, "/api/artifacts/:id", "loader");
  const user = await currentUser(request);
  if (!user) throw new Response("Unauthorized", { status: 401 });
  const runtime = await shipRuntime();
  const artifact = await runtime.artifacts?.get(params.id);
  // The run-access rule (run-access.server.ts): a bound artifact follows its
  // run. For a scoped API token the run's repository is looked up here; any
  // run outside the allowlist is the same 404 an unknown artifact gets.
  if (!artifact || !(await mayViewArtifact(user, artifact, mayView)))
    throw new Response("Artifact not found", { status: 404 });
  // An answered read by a scoped token is recorded before the bytes are
  // served; a store that cannot record it refuses the read.
  if (artifact.runId !== undefined && user.token !== undefined) {
    try {
      await recordRead(runtime, user, { runId: artifact.runId, view: "content", at: new Date().toISOString() });
    } catch {
      throw new Response("The read could not be recorded, so it was not served — try again", { status: 503 });
    }
  }
  const bytes = Buffer.from(artifact.data, "base64");
  const headers: Record<string, string> = {
    "content-type": artifact.mime,
    "content-disposition": `inline; filename="${artifact.name}"`,
    // Never cached: a demoted or removed user must not keep watching.
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "accept-ranges": "bytes",
  };
  const range = request.headers.get("range");
  if (range) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = Number(m?.[1]),
      end = m?.[2]
        ? Math.min(Number(m[2]), bytes.length - 1)
        : bytes.length - 1;
    if (
      !m ||
      !Number.isSafeInteger(start) ||
      start > end ||
      start >= bytes.length
    )
      throw new Response(null, {
        status: 416,
        headers: { ...headers, "content-range": `bytes */${bytes.length}` },
      });
    throw new Response(bytes.subarray(start, end + 1), {
      status: 206,
      headers: {
        ...headers,
        "content-range": `bytes ${start}-${end}/${bytes.length}`,
        "content-length": String(end - start + 1),
      },
    });
  }
  throw new Response(bytes, {
    headers: { ...headers, "content-length": String(bytes.length) },
  });
}
