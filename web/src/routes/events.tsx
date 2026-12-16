import { subscribe } from "../lib/sse-hub.server.js";
import { requireRouteRole } from "../lib/route-access.server.js";

export const config = { mode: "app" };

/**
 * How often an open stream re-checks the credential it was opened with.
 * Mutable for the tests; production never changes it.
 */
export const eventsStream = { recheckMs: 15_000 };

/**
 * Server-sent events stream. A resource route (no default export) that keeps
 * the connection open and pushes a `change` event whenever the shared hub
 * detects new dashboard state. Auth is the same bearer/cookie the layout
 * middleware enforces — EventSource sends the ship_token cookie automatically.
 *
 * The auth check used to run once, when the stream opened, so a stream
 * outlived its session: sign out, a password change, "sign out everywhere" or
 * a removed account left an open tab receiving change events for as long as
 * the connection held (review of the 2026-12 audit fixes). The stream now
 * re-runs the same check every `eventsStream.recheckMs` and closes when it
 * fails — or cannot be made.
 *
 * No default export → the framework serves the loader's raw Response.
 */
export async function loader({ request }: { request: Request }): Promise<Response> {
  await requireRouteRole(request, "/events", "loader");
  const encoder = new TextEncoder();
  let unsubscribe: () => void = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let recheck: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const stop = (): void => {
    closed = true;
    if (heartbeat !== undefined) clearInterval(heartbeat);
    if (recheck !== undefined) clearInterval(recheck);
    unsubscribe();
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (line: string): void => {
        try {
          controller.enqueue(encoder.encode(line));
        } catch {
          /* stream already closed */
        }
      };
      const close = (): void => {
        if (closed) return;
        stop();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      send(": connected\n\n");
      unsubscribe = subscribe((version) => send(`event: change\ndata: ${version}\n\n`));
      // Comment heartbeats keep intermediaries from closing an idle stream.
      heartbeat = setInterval(() => send(": ping\n\n"), 25_000);
      heartbeat.unref?.();
      recheck = setInterval(() => {
        void requireRouteRole(request, "/events", "loader").then(
          () => undefined,
          () => close(),
        );
      }, eventsStream.recheckMs);
      recheck.unref?.();

      request.signal.addEventListener("abort", close);
    },
    cancel() {
      stop();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
