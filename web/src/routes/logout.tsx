import { clearSessionCookie, requestIsSecure, revokeRequestSession } from "../lib/session.server.js";
import { requireRouteRole } from "../lib/route-access.server.js";

export const config = { mode: "app" };

/**
 * POST /logout — end the session server-side, clear the cookie, go to login.
 *
 * Revocation is the part that matters (audit 2026-12, S-2): clearing the
 * browser's copy alone left a copied cookie working for its whole lifetime.
 */
export async function action({ request }: { request: Request }): Promise<Response> {
  await requireRouteRole(request, "/logout", "action");
  await revokeRequestSession(request);
  return new Response(null, { status: 302, headers: { location: "/login", "set-cookie": clearSessionCookie(requestIsSecure(request)) } });
}

export async function loader({ request }: { request: Request }): Promise<Response> {
  await requireRouteRole(request, "/logout", "loader");
  return new Response(null, { status: 302, headers: { location: "/account" } });
}

export default function Logout() {
  return null;
}
