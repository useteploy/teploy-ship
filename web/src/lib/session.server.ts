import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { looksLikeApiToken, normalizeRole, resolveSessionSecret, roleAllows } from "teploy-ship/runtime";
import type { ApiToken, ApiTokenStore, Role, TokenGrant, WebSessionStore } from "teploy-ship/runtime";

import { publicOrigin } from "./oidc.server.js";
import { shipRuntime, webToken } from "./store.server.js";

/**
 * Web-side identity + authorization for Ship, conforming to the Teploy RBAC
 * contract (admin/editor/viewer). A browser session is a signed cookie naming a
 * server-side session row (WebSessionStore, in the shared store), so logout,
 * password changes and "sign out everywhere" revoke it on the next request
 * (audit 2026-12, S-2), and the principal maps 1:1 to an OIDC claim.
 *
 * Four ways to authenticate, in order:
 *   1. `Authorization: Bearer <SHIP_WEB_TOKEN>` — API + bootstrap, admin.
 *   2. `Authorization: Bearer tps_…` — a scoped API token (lane 1.3a): its own
 *      principal, a viewer that reaches run-read routes only, for the
 *      repositories in its allowlist. route-access.server.ts and
 *      run-access.server.ts decide what it may do; this file only
 *      establishes who it is.
 *   3. `ship_session` signed cookie naming a live server-side session.
 *   4. Legacy `ship_token` cookie == SHIP_WEB_TOKEN — back-compat, admin.
 * The env SHIP_WEB_TOKEN is always an admin master credential, so an operator
 * is never locked out and existing API callers keep working. A scoped token
 * is never that: no cookie is ever minted for one, and no cookie can carry
 * its grant — the grant exists only while the bearer is presented, and it is
 * re-read from the store on every request, so revoking a token takes effect
 * on the next request with nothing to restart.
 */

export interface Principal {
  /**
   * Stable identity. For SSO this is `issuer#sub`, not the username: usernames
   * change, get reused, and collide across providers, so anything keyed on one
   * (audit trails, ownership, per-user settings) silently follows the name
   * rather than the person.
   */
  user: string;
  /** Friendly name for display. Falls back to `user`. */
  display?: string;
  role: Role;
  /**
   * Present ONLY for a scoped API token, and only on a principal built from
   * the bearer path. It is what the route gate and `mayViewRun` read; every
   * other principal has none and keeps the human behaviour. Never serialised
   * into a session cookie.
   */
  token?: TokenGrant;
}

/** How a session was established. "pw" = local account (role is re-read from the
 * store on every request, so demotion/removal is immediate). "sso" = OIDC (the
 * IdP is authoritative per-login; the signed cookie carries the mapped role and
 * there is no local store row to look up). */
export type SessionKind = "pw" | "sso";

export interface Session extends Principal {
  kind: SessionKind;
}

export const SESSION_COOKIE = "ship_session";
/**
 * Idle lifetime: a cookie not presented for this long expires. Renewal (below)
 * slides it while the browser is in use, but never past the absolute expiry.
 */
export const SESSION_IDLE_S = 60 * 60 * 24 * 3;
/**
 * Absolute lifetime, fixed at sign-in and held server-side in the session row
 * (audit 2026-12, S-2). Sessions used to slide forward for ever in 30-day
 * steps; now an active session still ends a week after sign-in.
 */
export const SESSION_ABSOLUTE_S = 60 * 60 * 24 * 7;
/**
 * How long an SSO session may act on the role the IdP asserted at login.
 *
 * The role rides in the signed cookie, so a group removal, a disabled account,
 * or a demotion at the IdP had no effect until the cookie expired. Bounding
 * re-authentication separately from cookie lifetime keeps the IdP roughly
 * authoritative.
 */
const SSO_REAUTH_S = 60 * 60 * 12;
/**
 * A cookie in use is re-issued with a fresh idle expiry at most once per this
 * interval, so an active user is not logged out mid-day and an idle one still
 * expires SESSION_IDLE_S after their last visit.
 */
const SESSION_RENEW_AFTER_S = 60 * 60 * 24;

export { roleAllows };

let resolvedSecret: { key: string; value: string } | null = null;

/**
 * The session signing key: SHIP_SESSION_SECRET when set, otherwise a random
 * key generated on first boot and kept in the state directory (0600). It is
 * never derived from SHIP_WEB_TOKEN any more (audit 2026-12, S-3): a captured
 * cookie signed under SHA-256(token) was an offline oracle for the token.
 * Resolved once per process (per env value / state directory).
 */
export function sessionSecretValue(): string {
  const key = `${process.env.SHIP_SESSION_SECRET ?? ""}\0${process.env.TEPLOY_SHIP_STATE ?? ""}`;
  if (resolvedSecret === null || resolvedSecret.key !== key) {
    const secret = resolveSessionSecret();
    if (secret.source === "generated") console.error(`[ship] generated a dashboard session signing key at ${secret.path} (SHIP_SESSION_SECRET is unset)`);
    resolvedSecret = { key, value: secret.value };
  }
  return resolvedSecret.value;
}

function sessionSecret(): Buffer {
  return createHash("sha256").update(`ship-session:${sessionSecretValue()}`).digest();
}

/**
 * Fingerprint of the CURRENT master credential, stamped into every session
 * established with it. A session minted with a leaked token dies the moment
 * the token is rotated; ordinary account sessions are unaffected, so rotation
 * does not log everyone out.
 */
function credentialVersion(): string {
  return createHash("sha256").update(webToken()).digest("base64url").slice(0, 16);
}

/** Constant-time comparison against the server web token. */
export function tokenMatches(presented: string | null): boolean {
  if (presented === null || presented === "") return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(webToken()).digest();
  return timingSafeEqual(a, b);
}

// ── Scoped API tokens ────────────────────────────────────────────────────

/**
 * The identity a scoped token carries: `token:<id>`. No account can hold it
 * (a username cannot contain `:`), and it is not the master credential's
 * reserved `token` — so nothing that keys on `Principal.user` can confuse a
 * scoped token with either.
 */
export const SCOPED_TOKEN_USER_PREFIX = "token:";
export function scopedTokenUser(id: string): string {
  return `${SCOPED_TOKEN_USER_PREFIX}${id}`;
}

/**
 * How often a token's `last used` stamp is written. The page polls its
 * endpoints every few seconds and an MCP client may poll faster; a write per
 * request would turn reads into store traffic (Dash's A20). At most one write
 * per token per process per interval, and none while the STORED stamp is
 * already this recent (another process wrote it).
 */
const TOKEN_TOUCH_INTERVAL_MS = 60_000;
const touchMemo = new Map<string, number>();

export interface ScopedTokenDeps {
  store: Pick<ApiTokenStore, "verify" | "touch">;
  now?: () => number;
  /** Per-process record of the last write, so the throttle can be tested without sharing one. */
  memo?: Map<string, number>;
}

/**
 * The principal a presented scoped-token plaintext authenticates, or null.
 *
 * Null for everything that is not a live token: the wrong shape (no store
 * read at all), unknown, revoked, expired — and a store that cannot answer.
 * That last one is deliberate: a credential that "could not be checked" is
 * not a credential, so the request proceeds as unauthenticated rather than
 * trusted. The store is read on EVERY call: there is no cache to outlive a
 * revocation.
 */
export async function scopedTokenPrincipal(presented: string, deps?: ScopedTokenDeps): Promise<Principal | null> {
  if (!looksLikeApiToken(presented)) return null;
  const store = deps?.store ?? (await shipRuntime()).apiTokens;
  const now = deps?.now ?? Date.now;
  let token: ApiToken | null;
  try {
    token = await store.verify(presented, new Date(now()));
  } catch {
    return null;
  }
  if (token === null) return null;
  const at = now();
  const memo = deps?.memo ?? touchMemo;
  const lastWrite = memo.get(token.id);
  const stored = Date.parse(token.lastUsedAt);
  const recent = (stamp: number): boolean => Number.isFinite(stamp) && at - stamp < TOKEN_TOUCH_INTERVAL_MS;
  if (!recent(lastWrite ?? Number.NaN) && !recent(stored)) {
    memo.set(token.id, at);
    // Telemetry: a use record that cannot be written is no reason to refuse the read.
    await store.touch(token.id, new Date(at)).catch(() => {});
  }
  const grant: TokenGrant = { id: token.id, name: token.name, capabilities: [...token.capabilities], repos: [...token.repos] };
  // The least role there is. Everything above "may read" is refused for a
  // token by the route gate before any role is consulted.
  return { user: scopedTokenUser(token.id), display: token.name, role: "viewer", token: grant };
}

// ── Signed cookies naming server-side sessions ───────────────────────────

/**
 * The claims a session cookie carries. `sid` names the server-side row
 * (WebSessionStore) that decides whether the session is still live; the rest
 * is what a request needs without a second lookup. `exp` is the IDLE expiry.
 */
interface SessionClaims {
  sid: string;
  /** Seconds. Defaults to now. */
  now?: number;
  /** SSO re-auth deadline carried through a renewal; omitted = a fresh one. */
  rv?: number;
  /** Absolute expiry (seconds) — the idle expiry never passes it. */
  ax?: number;
}

/**
 * Sign a cookie value for `p`. Pure: it does not create the server-side row,
 * so a value signed here for a `sid` the store never issued is refused by
 * every request. `issueSession` is what sign-in uses.
 */
export function signSession(p: Principal, kind: SessionKind, opts: SessionClaims): string {
  const iat = opts.now ?? Math.floor(Date.now() / 1000);
  const idle = iat + SESSION_IDLE_S;
  const exp = opts.ax !== undefined ? Math.min(idle, opts.ax) : idle;
  const payload = Buffer.from(
    JSON.stringify({
      sid: opts.sid,
      u: p.user,
      ...(p.display !== undefined && p.display !== p.user ? { d: p.display } : {}),
      r: p.role,
      k: kind,
      iat,
      exp,
      // Only the master-credential identity is pinned to the token; pinning
      // account sessions would make rotation log every user out for nothing.
      ...(p.user === "token" ? { cv: credentialVersion() } : {}),
      // When the IdP's assertion must be refreshed (SSO only).
      ...(kind === "sso" ? { rv: opts.rv ?? iat + SSO_REAUTH_S } : {}),
    }),
  ).toString("base64url");
  const sig = createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

/** A cookie whose signature and claims check out — not yet checked against the store. */
interface VerifiedClaims extends Session {
  sid: string;
  iat?: number;
  rv?: number;
}

function verifySessionClaims(token: string | null, now: number): VerifiedClaims | null {
  if (token === null || token === "") return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac("sha256", sessionSecret()).update(payload).digest();
  let presented: Buffer;
  try {
    presented = Buffer.from(sig, "base64url");
  } catch {
    return null;
  }
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      sid?: string;
      u?: string;
      r?: string;
      k?: string;
      exp?: number;
      cv?: string;
      rv?: number;
      d?: string;
      iat?: number;
    };
    const seconds = Math.floor(now / 1000);
    if (typeof claims.exp !== "number" || claims.exp < seconds) return null;
    if (typeof claims.u !== "string") return null;
    // A cookie from before server-side sessions names no row, so nothing can
    // revoke it: it is refused, and its holder signs in once more.
    if (typeof claims.sid !== "string" || claims.sid === "") return null;
    // A master-credential session dies with the credential it was minted from.
    if (claims.u === "token" && claims.cv !== credentialVersion()) return null;
    const kind: SessionKind = claims.k === "sso" ? "sso" : "pw";
    // An SSO session past its re-auth window has to go back to the IdP, which
    // is where role and account status actually live.
    if (kind === "sso" && (typeof claims.rv !== "number" || claims.rv < seconds)) return null;
    return {
      sid: claims.sid,
      user: claims.u,
      ...(typeof claims.d === "string" ? { display: claims.d } : {}),
      role: normalizeRole(claims.r),
      kind,
      ...(typeof claims.iat === "number" ? { iat: claims.iat } : {}),
      ...(kind === "sso" ? { rv: claims.rv } : {}),
    };
  } catch {
    return null;
  }
}

async function sessionStore(deps?: { sessions?: WebSessionStore }): Promise<WebSessionStore> {
  return deps?.sessions ?? (await shipRuntime()).webSessions;
}

/** A cookie that is signed, unexpired AND names a live server-side session of the same user and kind. */
interface LiveSession extends VerifiedClaims {
  /** Absolute expiry, seconds. */
  ax: number;
}

async function liveSessionClaims(token: string | null, now: number, deps?: { sessions?: WebSessionStore }): Promise<LiveSession | null> {
  const claims = verifySessionClaims(token, now);
  if (claims === null) return null;
  let row;
  try {
    row = await (await sessionStore(deps)).verify(claims.sid, new Date(now));
  } catch {
    // A session that "could not be checked" is not a session.
    return null;
  }
  if (row === null) return null;
  // The row is the authority on whose session this is. A signed cookie that
  // names another user's row is not that user's session.
  if (row.user !== claims.user || row.kind !== claims.kind) return null;
  const ax = Math.floor(Date.parse(row.expiresAt) / 1000);
  if (!Number.isFinite(ax)) return null;
  return { ...claims, ax };
}

/**
 * The session a cookie value names, or null. Checks the signature, the idle
 * expiry, the master-credential pin, the SSO re-auth window, AND that the
 * server-side session is live (not revoked, not past its absolute expiry).
 */
export async function verifySession(token: string | null, now = Date.now(), deps?: { sessions?: WebSessionStore }): Promise<Session | null> {
  const v = await liveSessionClaims(token, now, deps);
  if (v === null) return null;
  return { user: v.user, ...(v.display !== undefined ? { display: v.display } : {}), role: v.role, kind: v.kind };
}

/**
 * Start a session for `p`: create its server-side row and return the signed
 * cookie VALUE. Sign-in (password, master token, SSO) goes through here.
 */
export async function issueSession(p: Principal, kind: SessionKind = "pw", now = Date.now(), deps?: { sessions?: WebSessionStore }): Promise<string> {
  const store = await sessionStore(deps);
  const created = await store.create({ user: p.user, kind, lifetimeSeconds: SESSION_ABSOLUTE_S }, new Date(now));
  // Opportunistic cleanup of rows past their absolute expiry. Never blocks
  // or fails a sign-in.
  void store.prune(new Date(now)).catch(() => {});
  return signSession(p, kind, { sid: created.sid, now: Math.floor(now / 1000), ax: Math.floor(Date.parse(created.session.expiresAt) / 1000) });
}

function readCookie(request: Request, name: string): string | null {
  const cookie = request.headers.get("cookie") ?? "";
  const raw = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(cookie)?.[1] ?? null;
  if (raw === null) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** Resolve the authenticated principal for a request, or null.
 *
 * For cookie sessions the server-side session row is checked on every
 * request (logout, password change and "sign out everywhere" take effect on
 * the next request), and for password sessions the role is re-derived from
 * the user store, so a demotion or removal is immediate. The signed cookie
 * only proves *which session* you hold, not that it is still valid or *what*
 * you may do. */
export async function currentUser(request: Request): Promise<Principal | null> {
  const auth = request.headers.get("authorization");
  const bearer = auth?.startsWith("Bearer ") === true ? auth.slice(7) : null;
  if (bearer !== null && tokenMatches(bearer)) return { user: "token", role: "admin" };
  // A scoped token: its own principal, or nobody. Only the shape reaches the
  // store, so every other bearer (a forged one, another product's) costs nothing.
  if (bearer !== null && looksLikeApiToken(bearer)) {
    const scoped = await scopedTokenPrincipal(bearer);
    if (scoped !== null) return scoped;
  }

  const session = await verifySession(readCookie(request, SESSION_COOKIE));
  if (session !== null) {
    // The bootstrap/master-credential session (token login) has no stored
    // account — it is always admin, like the bearer path.
    if (session.user === "token") return { user: "token", role: "admin" };
    // SSO sessions have no local account: the IdP is authoritative per-login and
    // the role rides in the tamper-proof signed cookie, bounded by the re-auth
    // window; re-authentication re-reads the role from the IdP.
    if (session.kind === "sso") {
      return { user: session.user, ...(session.display !== undefined ? { display: session.display } : {}), role: session.role };
    }
    const runtime = await shipRuntime();
    const stored = await runtime.users.get(session.user);
    if (stored !== null) return { user: stored.username, role: stored.role };
    // The account was removed — the session is dead even if the cookie is valid.
    return null;
  }

  // Back-compat: a legacy single-token cookie is an admin.
  if (tokenMatches(readCookie(request, "ship_token"))) return { user: "token", role: "admin" };

  return null;
}

/** The session id the request's cookie names, when it is a live session. */
export async function currentSessionId(request: Request, now = Date.now(), deps?: { sessions?: WebSessionStore }): Promise<string | null> {
  return (await liveSessionClaims(readCookie(request, SESSION_COOKIE), now, deps))?.sid ?? null;
}

/**
 * Revoke the session this request's cookie names (logout). Only a cookie with
 * a valid signature is acted on: an unsigned value cannot revoke someone
 * else's session by naming its id. Never throws — logout must always clear
 * the browser's copy.
 */
export async function revokeRequestSession(request: Request, now = Date.now(), deps?: { sessions?: WebSessionStore }): Promise<void> {
  const claims = verifySessionClaims(readCookie(request, SESSION_COOKIE), now);
  if (claims === null) return;
  try {
    await (await sessionStore(deps)).revoke(claims.sid, new Date(now));
  } catch {
    // Best effort; the cookie is cleared regardless.
  }
}

/**
 * End every session `user` holds, optionally keeping the one this browser is
 * using. Called on password change and admin reset, on account removal, and
 * by "sign out everywhere". Returns how many were revoked.
 */
export async function revokeUserSessions(user: string, options: { exceptSid?: string; now?: number } = {}, deps?: { sessions?: WebSessionStore }): Promise<number> {
  const store = await sessionStore(deps);
  return store.revokeUser(user, {
    ...(options.exceptSid !== undefined ? { exceptSid: options.exceptSid } : {}),
    now: new Date(options.now ?? Date.now()),
  });
}

/** The Set-Cookie that removes the session cookie from the browser. */
export function clearSessionCookie(secure: boolean): string {
  return [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0", ...(secure ? ["Secure"] : [])].join("; ");
}

// ── Route authorization ──────────────────────────────────────────────────

// Admin-only areas: they read/write secrets and accounts. /connect and
// /connect/return run the Akiroo handshake, which ends with a workspace pull
// token in this Ship's config — the same authority as setting a secret. These
// used to be exempt from the layout's gate, because the operator arrived on
// them from another site carrying a code a login bounce would have dropped;
// Ship starts the handshake now, so the exemption is gone and this entry is the
// live gate rather than a backstop. Both routes also check admin themselves.
// /api/tokens mints and lists scoped API tokens (lane 1.3a): whoever can mint
// one chooses what it may read, so it is the admin's alone — and a scoped
// token is never an admin, so no token can mint or list another.
const ADMIN_PREFIXES = ["/settings", "/users", "/connect", "/api/tokens"];
// Governed by the authority grants (governance.ts) INSIDE the route, not by
// role here: a named user may hold `approve` or `policies` without being an
// editor or admin, and a viewer may read what the rules are. Every mutation on
// these paths calls `may()` itself — see authority.server.ts. The Inbox ("/")
// is exact-match: its approve / launch / new-run posts are all `approve`-gated.
const AUTHORITY_PATHS = ["/runs", "/api/runs", "/sources", "/projects", "/workflows", "/setup", "/policies", "/api/policies"];

/** Minimum role for a request. Reads → viewer, mutations → editor, admin areas
 * → admin. Fails closed: an unclassified mutation requires editor, never
 * viewer. Self-service password change (/account) is allowed for any user.
 *
 * `path` must be the path the router dispatches on — `gatePath()` in
 * route-access.server.ts — never a raw request path: this compares strings, and
 * `/%73ettings` is not `/settings` to it (SHIP-01). */
export function requiredRole(method: string, path: string): Role {
  // The admin areas are matched without regard to case. The router is
  // case-sensitive, so `/Settings` is a 404 today; this keeps it a 403 for a
  // non-admin even if a case-insensitive front end or a future route changed
  // that. Only this branch is folded: the branches below LOWER the requirement,
  // and a path that merely resembles one of theirs must not get that.
  const folded = path.toLowerCase();
  if (ADMIN_PREFIXES.some((p) => folded === p || folded.startsWith(`${p}/`))) return "admin";
  if (path === "/" || AUTHORITY_PATHS.some((p) => path === p || path.startsWith(`${p}/`))) return "viewer";
  if (path === "/account" || path.startsWith("/account/") || path === "/logout") return "viewer";
  return method === "GET" || method === "HEAD" ? "viewer" : "editor";
}

// ── Login ──────────────────────────────────────────────────────────────

/** Verify credentials against the user store, falling back to the web token
 * as an admin master credential (so the operator is never locked out). Always
 * spends hashing time on a miss to hide which usernames exist. */
export async function authenticate(username: string, password: string): Promise<Principal | null> {
  const runtime = await shipRuntime();
  const user = await runtime.users.verify(username, password);
  if (user !== null) return { user: user.username, role: user.role };
  // Master credential: the server web token authenticates as the reserved
  // "token" admin principal (same identity as the API bearer path).
  if (tokenMatches(password)) return { user: "token", role: "admin" };
  return null;
}

/**
 * SameSite is Lax, not Strict, because the SSO callback cannot work under
 * Strict: `handleCallback` sets this cookie and redirects to "/", and that last
 * hop is the tail of a cross-site redirect chain that began at the IdP.
 * Browsers withhold Strict cookies on a cross-site-initiated top-level
 * navigation, so the user would land on "/" with no cookie, bounce back to
 * /login, and only appear signed in after a manual reload. Password login never
 * leaves the site, which is why Strict looked fine.
 *
 * Lax is not a CSRF regression: it is still withheld on cross-site POST, which
 * is every mutation Ship has. `sameOrigin` below covers what SameSite alone
 * does not, matching what dash already does.
 */
/**
 * Whether the browser reached us over HTTPS.
 *
 * Shared with the OIDC flow deliberately. Password login used to read
 * `X-Forwarded-Proto` unconditionally to decide the cookie's Secure attribute,
 * which is the exact header-downgrade the OIDC code documents defending
 * against: a proxy that forwards rather than overwrites the client's header,
 * or a directly reachable backend, could mint a privileged session cookie
 * WITHOUT Secure on an HTTPS deployment.
 */
export function requestIsSecure(request: Request): boolean {
  return publicOrigin(request).startsWith("https://");
}

/** The Set-Cookie for a signed cookie value, expiring with its `exp` claim. */
function cookieHeader(value: string, secure: boolean, now: number): string {
  let maxAge = SESSION_IDLE_S;
  try {
    const exp = (JSON.parse(Buffer.from(value.slice(0, value.indexOf(".")), "base64url").toString("utf8")) as { exp?: number }).exp;
    if (typeof exp === "number") maxAge = Math.max(0, exp - Math.floor(now / 1000));
  } catch {
    // Our own value; unreachable. The idle lifetime is the safe ceiling.
  }
  const parts = [`${SESSION_COOKIE}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * Sign `p` in: create a server-side session and return its Set-Cookie. The
 * cookie's Max-Age is the idle lifetime; the session row carries the
 * absolute one.
 */
export async function sessionSetCookie(p: Principal, secure: boolean, kind: SessionKind = "pw", now = Date.now(), deps?: { sessions?: WebSessionStore }): Promise<string> {
  return cookieHeader(await issueSession(p, kind, now, deps), secure, now);
}

/**
 * The Set-Cookie that slides a browser session forward, or null when none is due.
 *
 * Due when the cookie was issued more than SESSION_RENEW_AFTER_S ago. Every
 * revocation rule still applies, because the cookie must first be a live
 * session (signature, idle expiry, the master-credential `cv` pin, the SSO
 * `rv` window, and the server-side row: not revoked, not past its absolute
 * expiry), and a password session must still have its account — whose CURRENT
 * role is what gets signed. The renewed cookie names the SAME session id and
 * never outlives the absolute expiry; an SSO session keeps its original `rv`.
 * Bearer callers are not browsers and get nothing.
 */
export async function renewedSessionCookie(request: Request, now = Date.now(), deps?: { sessions?: WebSessionStore }): Promise<string | null> {
  const auth = request.headers.get("authorization");
  if (auth?.startsWith("Bearer ") === true && tokenMatches(auth.slice(7))) return null;
  const s = await liveSessionClaims(readCookie(request, SESSION_COOKIE), now, deps);
  if (s === null) return null;
  if (s.iat !== undefined && Math.floor(now / 1000) - s.iat < SESSION_RENEW_AFTER_S) return null;
  let principal: Principal;
  if (s.user === "token" || s.kind === "sso") {
    principal = { user: s.user, ...(s.display !== undefined ? { display: s.display } : {}), role: s.role };
  } else {
    const runtime = await shipRuntime();
    const stored = await runtime.users.get(s.user);
    if (stored === null) return null;
    principal = { user: stored.username, role: stored.role };
  }
  const value = signSession(principal, s.kind, { sid: s.sid, now: Math.floor(now / 1000), ax: s.ax, ...(s.rv !== undefined ? { rv: s.rv } : {}) });
  return cookieHeader(value, requestIsSecure(request), now);
}

/**
 * Whether a state-changing request came from our own origin.
 *
 * Belt-and-braces alongside SameSite=Lax, for a browser or intermediary that
 * does not enforce it. Fetch Metadata is preferred when present; "none" is a
 * user-initiated navigation (address bar, bookmark), which is not CSRF. A
 * request carrying neither header is not a browser form post, so it is not the
 * CSRF case — API callers authenticate with a bearer token, which is never
 * attached ambiently.
 *
 * Opaque origins get the standard fallback. Some privacy extensions and
 * sandboxed page contexts send `Origin: null` on an ordinary same-origin form
 * post (observed live 2026-08-28: two different browsers, every connect POST
 * refused). Refusing null outright is the conservative reading — a sandboxed
 * iframe is a real CSRF vector — but Referer answers the question the nulled
 * Origin cannot: a mangled-legitimate post still carries a Referer on this
 * host, and a cross-site attacker cannot forge that (sandboxed frames can
 * suppress Referer, not choose it).
 */
export function sameOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "") return site === "same-origin" || site === "none";

  const origin = request.headers.get("origin");
  if (origin !== null && origin !== "") {
    if (origin === "null") return refererIsSameOrigin(request);
    try {
      return new URL(origin).host === (request.headers.get("host") ?? new URL(request.url).host);
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Whether Referer names this host, for the opaque-origin case. Absent or
 * unparseable means no evidence, which reads as not same-origin.
 */
function refererIsSameOrigin(request: Request): boolean {
  const referer = request.headers.get("referer");
  if (referer === null || referer === "") return false;
  try {
    return new URL(referer).host === (request.headers.get("host") ?? new URL(request.url).host);
  } catch {
    return false;
  }
}

/** Methods that can change state, and so need the cross-origin check. */
export function isMutating(method: string): boolean {
  const m = method.toUpperCase();
  return m !== "GET" && m !== "HEAD" && m !== "OPTIONS";
}
