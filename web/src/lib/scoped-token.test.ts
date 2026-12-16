import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { MemoryApiTokenStore } from "teploy-ship/runtime";
import type { TokenCapability } from "teploy-ship/runtime";

process.env.SHIP_WEB_TOKEN ??= "test-token";
process.env.TEPLOY_SHIP_STATE ??= mkdtempSync(join(tmpdir(), "ship-web-scoped-token-"));
process.env.SHIP_STORE ??= "file";

// routes/_layout.tsx imports its favicon through Vite (`?url`); under plain
// node that import has no loader. Nothing here reads the value.
registerHooks({
  load(url, context, next) {
    if (/\.svg(\?|$)/.test(url)) return { format: "module", source: 'export default "/favicon.svg";', shortCircuit: true };
    return next(url, context);
  },
});

const {
  authenticate,
  currentUser,
  scopedTokenPrincipal,
  scopedTokenUser,
  SCOPED_TOKEN_USER_PREFIX,
  issueSession,
  SESSION_COOKIE,
} = await import("./session.server.js");
const { ROUTE_ACCESS, gatePath, routePatternFor, scopedTokenMayReach, scopedTokenPathAllowed, requireRouteRole } = await import("./route-access.server.js");
const { middleware } = await import("../routes/_layout.js");
// The framework's own path functions: the router is the oracle for which route a path reaches.
const { bindPathParams, normalizePathname, parseUrlPath } = await import("../../node_modules/@neutron-build/core/dist/core/route-path.js");
const { shipRuntime } = await import("./store.server.js");
const { may } = await import("./authority.server.js");

type RoutePattern = keyof typeof ROUTE_ACCESS;
type Handler = "loader" | "action";
type Capability = TokenCapability;

const PATTERNS = Object.keys(ROUTE_ACCESS) as RoutePattern[];

/**
 * The routes a token may read. Each is `loader: viewer` in the table; none is
 * public. A status-only token reaches the two status routes; a content token
 * reaches those and the content routes.
 */
const STATUS_ROUTES = new Set<RoutePattern>(["/api/runs", "/api/runs/:id"]);
const CONTENT_ROUTES = new Set<RoutePattern>(["/api/runs/:id/result", "/api/runs/:id/live", "/api/runs/:id/thread", "/api/runs/:id/workspace", "/api/runs/:id/findings", "/api/artifacts/:id"]);
const READ_ROUTES = new Set<RoutePattern>([...STATUS_ROUTES, ...CONTENT_ROUTES]);

/** A concrete URL path for a pattern. */
function concrete(pattern: string): string {
  return pattern.replace(/:[A-Za-z]+/g, "x1");
}

/** The pattern the ROUTER dispatches a raw request path to: null = 404, undefined = 400. */
function routed(rawPath: string): RoutePattern | null | undefined {
  const normalized = normalizePathname(rawPath);
  if (normalized === null) return undefined;
  const segments = parseUrlPath(normalized);
  const ordered = [...PATTERNS].sort((a, b) => (a.match(/:/g)?.length ?? 0) - (b.match(/:/g)?.length ?? 0));
  return ordered.find((pattern) => bindPathParams(pattern, segments) !== null) ?? null;
}

/** Spellings of one path. */
function variants(path: string): string[] {
  const letter = path.search(/[a-z]/);
  const out = [path, `${path}/`, `/${path}`];
  if (letter !== -1) {
    const hex = path.charCodeAt(letter).toString(16);
    const swap = (to: string): string => path.slice(0, letter) + to + path.slice(letter + 1);
    out.push(swap(`%${hex}`), swap(`%${hex.toUpperCase()}`), swap(`%25${hex}`), path.toUpperCase(), `/x/%2e%2e${path}`);
  }
  return out;
}

/** The paths the middleware exempts from authentication altogether (routes/_layout.tsx). */
function isExempt(gate: string): boolean {
  return (
    gate === "/login" || gate === "/health" || gate.startsWith("/hooks/") || gate.startsWith("/bulletin/") || gate.startsWith("/oidc/") ||
    gate.startsWith("/assets/") || gate === "/favicon.ico" || gate === "/api/incidents/intake" || gate === "/api/incidents/intake/dash" ||
    gate === "/api/mcp" || // authenticates itself with a scoped token only (lib/mcp.server.ts)
    gate === "/.well-known/teploy.json"
  );
}

// ── The token store the web process reads ────────────────────────────────

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const LIVE = Date.parse("2026-11-30T12:00:00.000Z") + 1;

async function mint(capabilities: Capability[], options: { store?: MemoryApiTokenStore; repos?: string[]; name?: string; expiresAt?: string } = {}) {
  const store = options.store ?? new MemoryApiTokenStore();
  const { plaintext, token } = await store.create(
    { name: options.name ?? "ci", capabilities, repos: options.repos ?? ["acme/api"], createdBy: "tyler", ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}) },
    new Date(NOW),
  );
  return { plaintext, token, store };
}

/** A minted on the web process's own store, so currentUser() finds it. */
async function mintOnRuntime(name: string, capabilities: Capability[], repos = ["acme/api"]): Promise<string> {
  const runtime = await shipRuntime();
  const { plaintext } = await mint(capabilities, { store: runtime.apiTokens as MemoryApiTokenStore, name, repos });
  return plaintext;
}

function deps(store: MemoryApiTokenStore, now = LIVE, memo = new Map<string, number>()) {
  return { store, now: () => now, memo };
}

function bearer(plaintext: string, path = "/api/runs/x1/live", method = "GET"): Request {
  return new Request(`http://ship.internal${path}`, { method, headers: { authorization: `Bearer ${plaintext}`, "sec-fetch-site": "same-origin" } });
}

// ── The principal ────────────────────────────────────────────────────────

test("a scoped bearer is its own principal: a viewer carrying its grant, never an admin", async () => {
  const { plaintext, token, store } = await mint(["runs:status"]);
  const principal = (await scopedTokenPrincipal(plaintext, deps(store)))!;
  assert.ok(principal !== null, "the token it minted resolves");
  assert.equal(principal.role, "viewer", "the least role there is; the grant decides the rest");
  assert.equal(principal.user, scopedTokenUser(token.id));
  assert.equal(principal.user, `${SCOPED_TOKEN_USER_PREFIX}${token.id}`, "an identity no account can hold (usernames cannot contain ':')");
  assert.notEqual(principal.user, "token", "and never the master credential's reserved identity");
  assert.equal(principal.display, "ci");
  assert.deepEqual(principal.token, { id: token.id, name: "ci", capabilities: ["runs:status"], repos: ["acme/api"] });
  assert.deepEqual(Object.keys(principal.token!).sort(), ["capabilities", "id", "name", "repos"], "the grant carries no hash, no expiry bookkeeping, nothing but what a permission check reads");
});

test("a scoped bearer resolves through currentUser, the same way the master token does", async () => {
  const plaintext = await mintOnRuntime("via-current-user", ["runs:status"]);
  const principal = (await currentUser(bearer(plaintext)))!;
  assert.equal(principal.user, `${SCOPED_TOKEN_USER_PREFIX}${(await (await shipRuntime()).apiTokens.list()).find((t) => t.name === "via-current-user")!.id}`);
  assert.deepEqual(principal.token?.repos, ["acme/api"]);
});

test("an unknown, malformed, expired or revoked bearer authenticates nobody", async () => {
  const { plaintext, store } = await mint(["runs:status"]);
  const past = await mint(["runs:status"], { store, name: "past", expiresAt: new Date(NOW + 60_000).toISOString() });
  const revoked = await mint(["runs:status"], { store, name: "revoked" });
  await store.revoke(revoked.token.id, new Date(NOW));

  assert.ok((await scopedTokenPrincipal(plaintext, deps(store))) !== null, "control: the live token resolves");
  assert.equal(await scopedTokenPrincipal("tps_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", deps(store)), null, "unknown");
  assert.equal(await scopedTokenPrincipal("", deps(store)), null, "empty");
  assert.equal(await scopedTokenPrincipal("not-a-token", deps(store)), null, "not the shape");
  assert.equal(await scopedTokenPrincipal(`${plaintext}x`, deps(store)), null, "one character off");
  assert.equal(await scopedTokenPrincipal(past.plaintext, deps(store, NOW + 60_000)), null, "expired at the instant, inclusive");
  assert.ok((await scopedTokenPrincipal(past.plaintext, deps(store, NOW + 59_999))) !== null, "live until the instant");
  assert.equal(await scopedTokenPrincipal(revoked.plaintext, deps(store)), null, "revoked");

  // Through the request path, with no cookie to fall back on.
  assert.equal(await currentUser(bearer(past.plaintext)), null);
  assert.equal(await currentUser(bearer(revoked.plaintext)), null);
  assert.equal(await currentUser(bearer("")), null, "an empty bearer header");
});

test("a store that cannot answer authenticates nobody: fail closed, never 'could not check, so allow'", async () => {
  const broken = {
    verify: async (): Promise<never> => {
      throw new Error("store down");
    },
    touch: async () => {},
  };
  assert.equal(await scopedTokenPrincipal("tps_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", { store: broken, now: () => NOW, memo: new Map() }), null);
});

test("a scoped token never becomes a session: it cannot sign in, and no cookie carries a grant", async () => {
  const plaintext = await mintOnRuntime("no-session", ["runs:status"]);
  // The login path takes it as a password and refuses.
  assert.equal(await authenticate("anything", plaintext), null);
  assert.equal(await authenticate("token", plaintext), null);
  // The cookie path builds a principal from the signed claims alone and has
  // no grant to add: a cookie, whatever it claims, is never a scoped token.
  const forged = new Request("http://ship.internal/api/runs/x1/live", {
    // Minted here: the test is that a cookie never carries a grant, and a session that names no server-side row is refused before that question is even reached.
    headers: { cookie: `${SESSION_COOKIE}=${await issueSession({ user: "token:abc", role: "viewer" }, "sso")}` },
  });
  assert.equal((await currentUser(forged))?.token, undefined);
});

test("the master credential is untouched: still the admin 'token' identity, with no grant", async () => {
  assert.deepEqual(await currentUser(bearer("test-token", "/settings")), { user: "token", role: "admin" });
  const scoped = await mintOnRuntime("not-master", ["runs:content"]);
  assert.notEqual((await currentUser(bearer(scoped)))?.user, "token");
  // A scoped token presented as the master (login password) is not the master.
  assert.equal(await authenticate("anything", scoped), null);
});

test("precedence: a valid bearer wins over a cookie; a refused bearer falls back to it, as a wrong master token does", async () => {
  const live = await mintOnRuntime("precedence-live", ["runs:status"]);
  const revokedText = await mintOnRuntime("precedence-revoked", ["runs:status"]);
  const runtime = await shipRuntime();
  await runtime.apiTokens.revoke((await runtime.apiTokens.list()).find((t) => t.name === "precedence-revoked")!.id, new Date());
  const cookie = `${SESSION_COOKIE}=${await issueSession({ user: "vic", role: "editor" }, "sso")}`;
  const carrying = (text: string): Request => new Request("http://ship.internal/api/runs/x1/live", { headers: { authorization: `Bearer ${text}`, cookie } });

  const both = (await currentUser(carrying(live)))!;
  assert.ok(both.token !== undefined, "the bearer, not the cookie, decides who this is");
  assert.equal(both.role, "viewer");
  assert.deepEqual(await currentUser(carrying(revokedText)), { user: "vic", role: "editor" }, "a refused bearer is ignored and the signed-in human's cookie stands");
  // A master bearer still wins over everything.
  assert.deepEqual(await currentUser(carrying("test-token")), { user: "token", role: "admin" });
});

test("last-used is written at most once a minute per token per process, so polling is not disk traffic", async () => {
  const { plaintext, token, store } = await mint(["runs:status"]);
  const memo = new Map<string, number>();
  assert.ok(await scopedTokenPrincipal(plaintext, { store, now: () => LIVE, memo }));
  assert.equal((await store.get(token.id))?.lastUsedAt, new Date(LIVE).toISOString(), "the first use is written");

  // More uses inside the minute: no writes at all (counted at the store).
  const touched: string[] = [];
  const counting = {
    verify: store.verify.bind(store),
    touch: async (id: string, at?: Date) => {
      touched.push(id);
      await store.touch(id, at);
    },
  };
  for (const offset of [1_000, 20_000, 40_000, 59_999]) await scopedTokenPrincipal(plaintext, { store: counting, now: () => LIVE + offset, memo });
  assert.deepEqual(touched, [], "nothing inside the window");
  await scopedTokenPrincipal(plaintext, { store: counting, now: () => LIVE + 60_000, memo });
  assert.deepEqual(touched, [token.id], "once the window has passed");

  // A stamp another process wrote recently is honoured too: the record's own
  // last-used is the second half of the throttle.
  const other = await mint(["runs:status"], { store, name: "other-process" });
  await store.touch(other.token.id, new Date(LIVE + 30_000));
  await scopedTokenPrincipal(other.plaintext, { store: counting, now: () => LIVE + 45_000, memo: new Map() });
  assert.equal(touched.length, 1, "a use within a minute of the stored stamp writes nothing");
});

// ── The gate ─────────────────────────────────────────────────────────────

test("routePatternFor names the route the router dispatches to, for every spelling the gate accepts", () => {
  const corpus = new Set<string>(["/", "/api", "/api/runs", "/api/runs/x1", "/api/runs/scan", "/settings/x/y", "/nowhere"]);
  for (const pattern of PATTERNS) for (const v of variants(concrete(pattern))) corpus.add(v);
  let compared = 0;
  for (const raw of corpus) {
    const gate = gatePath(raw);
    if (gate === null) continue;
    assert.deepEqual(routePatternFor(gate), routed(raw), `${raw}: the gate and the router name different routes`);
    compared += 1;
  }
  assert.ok(compared > 200, `only ${compared} paths compared`);
});

test("scopedTokenMayReach: loaders on the run-read routes, at the token's capability — and nothing else", () => {
  const status = { id: "s", name: "s", capabilities: ["runs:status"] as Capability[], repos: ["acme/api"] };
  const content = { id: "c", name: "c", capabilities: ["runs:status", "runs:content"] as Capability[], repos: ["acme/api"] };
  for (const pattern of PATTERNS) {
    for (const handler of ["loader", "action"] as const) {
      assert.equal(scopedTokenMayReach(pattern, handler, content), READ_ROUTES.has(pattern) && handler === "loader", `${handler} ${pattern} as a content token`);
      // A status-only token reaches the status routes and none of the content routes.
      assert.equal(scopedTokenMayReach(pattern, handler, status), STATUS_ROUTES.has(pattern) && handler === "loader", `${handler} ${pattern} as a status token`);
    }
  }
  assert.equal(scopedTokenMayReach("/api/runs/:id/decide", "action", content), false, "an action is never reachable, whatever the route");
  assert.equal(scopedTokenMayReach("/settings", "loader", content), false);
  assert.equal(scopedTokenMayReach("/", "loader", content), false);
});

test("scopedTokenPathAllowed is GET-only and path-shaped, for the middleware", () => {
  const content = { id: "c", name: "c", capabilities: ["runs:status", "runs:content"] as Capability[], repos: ["acme/api"] };
  const status = { id: "s", name: "s", capabilities: ["runs:status"] as Capability[], repos: ["acme/api"] };
  assert.equal(scopedTokenPathAllowed("GET", "/api/runs/x1/live", content), true);
  assert.equal(scopedTokenPathAllowed("HEAD", "/api/runs/x1/live", content), true, "HEAD is a GET without a body");
  assert.equal(scopedTokenPathAllowed("POST", "/api/runs/x1/live", content), false, "a POST to a loader-only route is not a read");
  assert.equal(scopedTokenPathAllowed("GET", "/api/runs", status), true, "the list is a status read");
  assert.equal(scopedTokenPathAllowed("GET", "/api/runs/x1", status), true, "so is the single-run status");
  assert.equal(scopedTokenPathAllowed("GET", "/api/runs/x1/result", status), false, "the result carries content");
  assert.equal(scopedTokenPathAllowed("GET", "/api/runs/x1/live", status), false);
  assert.equal(scopedTokenPathAllowed("GET", "/api/runs/x1/decide", content), false);
  assert.equal(scopedTokenPathAllowed("GET", "/api/runs/scan", content), false, "a static sibling is not the parameterised route");
  assert.equal(scopedTokenPathAllowed("GET", "/API/RUNS/X1/LIVE", content), false, "the router is case-sensitive; so is this");
  assert.equal(scopedTokenPathAllowed("GET", "/settings", content), false);
  assert.equal(scopedTokenPathAllowed("GET", "/runs", content), false, "HTML pages are for people; a token reads JSON");
  assert.equal(scopedTokenPathAllowed("GET", "/events", content), false, "the global change feed is not scoped to any repository");
  assert.equal(scopedTokenPathAllowed("GET", "/nowhere", content), false, "an unknown path reaches nothing");
});

// ── Layer 1: the middleware, walked over the whole table ───────────────────

test("no spelling of any route lets a scoped token reach a handler outside its grant (middleware)", async () => {
  const plaintext = await mintOnRuntime("walk", ["runs:content"]);
  let walked = 0;
  for (const pattern of PATTERNS) {
    for (const method of ["GET", "POST"]) {
      for (const raw of variants(concrete(pattern))) {
        const gate = gatePath(raw);
        // The middleware exempts public paths BEFORE any authentication; a
        // token is nobody there, exactly as an anonymous caller is nobody.
        if (gate === null || isExempt(gate)) continue;
        const target = routed(raw);
        let reached = false;
        const response = await middleware(
          bearer(plaintext, raw, method),
          {} as never,
          async () => {
            reached = true;
            return new Response("handler");
          },
        );
        walked += 1;
        const label = `${method} ${raw} (${pattern})`;
        if (reached) {
          assert.equal(method, "GET", `${label} reached`);
          assert.ok(target !== null && target !== undefined && READ_ROUTES.has(target), `${label} reached ${target}`);
        } else {
          assert.equal(response.status, 403, `${label}: a status, never a redirect to a login page`);
        }
      }
    }
  }
  assert.ok(walked > 400, `only ${walked} requests walked`);
});

test("a status-only token reaches the status routes and is refused, by the middleware, on every content route", async () => {
  const plaintext = await mintOnRuntime("status-walk", ["runs:status"]);
  // The status surface: the list and the single-run status.
  for (const path of ["/api/runs", "/api/runs/x1"]) {
    let reached = false;
    const response = await middleware(
      bearer(plaintext, path),
      {} as never,
      async () => {
        reached = true;
        return new Response("handler");
      },
    );
    assert.equal(reached, true, `${path}: a status read`);
    assert.notEqual(response.status, 403, path);
  }
  // Everything else that a content token may read says 403, naming the capability.
  for (const path of ["/api/runs/x1/result", "/api/runs/x1/live", "/api/runs/x1/thread", "/api/runs/x1/workspace", "/api/runs/x1/findings", "/api/artifacts/x1"]) {
    let reached = false;
    const response = await middleware(
      bearer(plaintext, path),
      {} as never,
      async () => {
        reached = true;
        return new Response("handler");
      },
    );
    assert.equal(reached, false, path);
    assert.equal(response.status, 403, path);
    assert.match(await response.text(), /runs:content/, `${path}: the refusal names the capability it needs`);
  }
  // And the whole table: no spelling of any route lets a status token
  // anywhere but the two status routes.
  let walked = 0;
  for (const pattern of PATTERNS) {
    for (const method of ["GET", "POST"]) {
      for (const raw of variants(concrete(pattern))) {
        const gate = gatePath(raw);
        if (gate === null || isExempt(gate)) continue;
        const target = routed(raw);
        let reached = false;
        const response = await middleware(
          bearer(plaintext, raw, method),
          {} as never,
          async () => {
            reached = true;
            return new Response("handler");
          },
        );
        walked += 1;
        if (reached) {
          assert.equal(method, "GET", `${method} ${raw} (${pattern}) reached`);
          assert.ok(target !== null && target !== undefined && STATUS_ROUTES.has(target), `${method} ${raw} (${pattern}) reached ${target}`);
        } else {
          assert.equal(response.status, 403, `${method} ${raw} (${pattern})`);
        }
      }
    }
  }
  assert.ok(walked > 400, `only ${walked} requests walked`);
});

test("a scoped token on a page gets a plain-text 403, on an API route a problem+json 403", async () => {
  const plaintext = await mintOnRuntime("shapes", ["runs:content"]);
  const page = await middleware(
    bearer(plaintext, "/runs"),
    {} as never,
    async () => new Response("handler"),
  );
  assert.equal(page.status, 403);
  assert.match(page.headers.get("content-type") ?? "", /text\/plain/);
  const api = await middleware(
    bearer(plaintext, "/api/runs/x1/decide", "POST"),
    {} as never,
    async () => new Response("handler"),
  );
  assert.equal(api.status, 403);
  assert.match(api.headers.get("content-type") ?? "", /problem\+json/);
  // A token that is refused is not signed in either: no session is minted for it.
  assert.equal((await middleware(
    bearer(plaintext, "/api/runs/x1/live"),
    {} as never,
    async () => new Response("handler"),
  )).headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`)), false);
});

// ── Layer 2: handlers called directly, with no middleware in front ────────

async function answer(run: () => Promise<unknown>): Promise<number | string> {
  let value: unknown;
  try {
    value = await run();
  } catch (thrown) {
    value = thrown;
  }
  if (value instanceof Response) return value.status;
  if (typeof value === "object" && value !== null && (value as { state?: unknown }).state === "forbidden") return "forbidden-page";
  return "ran";
}

test("every handler refuses a scoped token by itself outside its grant (no middleware)", async () => {
  const plaintext = await mintOnRuntime("direct", ["runs:content"]);
  const routesDir = join(import.meta.dirname, "../routes");
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".tsx") && !entry.name.startsWith("_")) files.push(full);
    }
  };
  walk(routesDir);
  const patternOf = (file: string): string =>
    `/${relative(routesDir, file)
      .replace(/\.tsx$/, "")
      .split("/")
      .flatMap((part) => part.replace(/\[\.\]/g, "\u0000").split(".").map((s) => s.replace(/\u0000/g, ".")))
      .filter((s) => s !== "index")
      .map((s) => s.replace(/^\[(.+)\]$/, ":$1"))
      .join("/")}`;

  let checked = 0;
  for (const file of files) {
    const pattern = patternOf(file) as RoutePattern;
    const entry = ROUTE_ACCESS[pattern] as { loader?: string; action?: string };
    const module = (await import(file)) as Partial<Record<Handler, (args: { request: Request; params: Record<string, string> }) => Promise<unknown>>>;
    for (const handler of ["loader", "action"] as const) {
      const fn = module[handler];
      if (typeof fn !== "function") continue;
      if (entry[handler] === "public") continue; // authenticates itself or serves nothing; the gate is not in its path
      const status = await answer(() => fn!({ request: bearer(plaintext, concrete(pattern), handler === "loader" ? "GET" : "POST"), params: { id: "x1", slug: "x1", source: "x1" } }));
      const label = `${handler} ${pattern} as a scoped token`;
      if (READ_ROUTES.has(pattern) && handler === "loader") {
        assert.notEqual(status, 403, `${label}: a content token reads it (answered ${status})`);
      } else {
        // The connect pages answer a non-admin themselves (connectAccess), as
        // the role suite accepts; every other handler is the gate's own 403.
        assert.ok(status === 403 || status === "forbidden-page", `${label}: the handler's own gate, before any work (answered ${status})`);
      }
      checked += 1;
    }
  }
  // 55 non-public handlers today; the floor is what catches a new handler
  // that is silently skipped by this walk.
  assert.ok(checked > 50, `only ${checked} handler calls checked`);
});

test("requireRouteRole hands a scoped token through on its grant and throws the gate's 403 elsewhere", async () => {
  const plaintext = await mintOnRuntime("require", ["runs:content"]);
  const principal = await requireRouteRole(bearer(plaintext), "/api/runs/:id/live", "loader");
  assert.equal(principal.token?.name, "require");
  for (const [route, handler] of [["/api/runs/:id/decide", "action"], ["/settings", "loader"], ["/runs/:id", "action"], ["/events", "loader"], ["/runs", "loader"]] as const) {
    await assert.rejects(requireRouteRole(bearer(plaintext, route, handler === "loader" ? "GET" : "POST"), route, handler), (error: unknown) => error instanceof Response && error.status === 403, `${handler} ${route}`);
  }
});

test("a scoped token holds no authority grant, however the policies are set", async () => {
  const plaintext = await mintOnRuntime("authority", ["runs:content"]);
  const principal = (await currentUser(bearer(plaintext)))!;
  const runtime = await shipRuntime();
  const before = await runtime.governance.get();
  try {
    // A grant that names the token's identity and the viewer role would let
    // `may` say yes to any viewer: the token is refused before that is read.
    await runtime.governance.setAuthority("approve", { roles: ["viewer", "editor", "admin"], users: [principal.user] });
    await runtime.governance.setAuthority("steer", { roles: ["viewer"], users: [principal.user] });
    assert.equal(await may("approve", principal), false);
    assert.equal(await may("steer", principal), false);
    assert.equal(await may("approve", { user: "vic", role: "viewer" }), true, "control: the same grant does reach a person — the refusal is the token's, not the policy's");
  } finally {
    for (const action of ["approve", "auto", "steer", "policies"] as const) await runtime.governance.setAuthority(action, before.authority[action]);
  }
});
