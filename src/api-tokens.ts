import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import type { NucleusPgwire } from "./nucleus-pgwire.js";
import { readJsonFile, updateJsonFile } from "./file-store.js";
import { repoSlug } from "./repository-reference.js";
import { stateDir } from "./run-store.js";

/**
 * Scoped API tokens: named, revocable, repository-scoped read credentials for
 * scripts and agents (lane 1.3a).
 *
 * Until this existed Ship had exactly one machine credential, the
 * `SHIP_WEB_TOKEN` master token, which authenticates as an admin. Every script
 * shared it, so none could be told apart in a log or switched off on its own,
 * and each one could do anything — including approve a run, which is remote
 * code execution plus spend. A token here can do one thing: READ runs of the
 * repositories it names, at the capability it was granted.
 *
 * The rules, each pinned by a test in api-tokens.test.ts:
 *
 *   - The plaintext exists exactly once, in the response to its creation. The
 *     store keeps `sha256(plaintext)` and nothing else; no read path returns
 *     or selects the hash.
 *   - A token has a non-empty capability set drawn from `runs:status` and
 *     `runs:content` (content implies status — it is the wider grant), and a
 *     non-empty allowlist of exact `owner/repo` slugs. An empty allowlist
 *     allows nothing; it is refused at creation rather than stored.
 *   - Revocation and expiry are checked on every verify, against the store, so
 *     they take effect on the next request with no process to restart.
 *
 * This is the product service every interface shares — the Settings page, the
 * JSON routes under /api/tokens, a CLI, and later an MCP adapter all call this
 * module; none of them re-implements the policy. The web layer's principal
 * (session.server.ts) carries the resulting grant, and run-access.server.ts
 * is the one place that answers what the grant may read.
 */

export type TokenCapability = "runs:status" | "runs:content";

/** Every capability a token can hold, narrowest first. */
export const TOKEN_CAPABILITIES: readonly TokenCapability[] = ["runs:status", "runs:content"];

/**
 * The family prefix (Dash `tpd_`, Observe `tpo_`): what lets the bearer path
 * tell a scoped token from the master credential without a store read, and
 * what keeps a Ship token from being pasted into a sibling product by mistake.
 */
export const TOKEN_PREFIX = "tps_";

/** `tps_` plus 32 bytes base64url (43 characters, unpadded). */
const TOKEN_SHAPE = /^tps_[A-Za-z0-9_-]{43}$/;

/** One token, as every listing surface sees it. There is no hash in it. */
export interface ApiToken {
  /** Public, 16 hex characters. Not the hash, not the secret. */
  id: string;
  name: string;
  /** Normalised: `runs:content` is never present without `runs:status`. */
  capabilities: TokenCapability[];
  /** Normalised `owner/repo` slugs, lower-cased. */
  repos: string[];
  /** ISO instant, or "" when the token never expires. */
  expiresAt: string;
  createdAt: string;
  /** The admin that minted it (their principal id). */
  createdBy: string;
  /** ISO instant of the most recent authenticated use, or "". */
  lastUsedAt: string;
  /** ISO instant of revocation, or "". A revoked row is kept, never deleted. */
  revokedAt: string;
}

export interface NewApiToken {
  name: string;
  capabilities: readonly TokenCapability[];
  repos: readonly string[];
  /** ISO instant. Absent or "" for a token with no expiry. */
  expiresAt?: string;
  createdBy: string;
}

/** The grant an authenticated token confers — what rides on the web principal. */
export interface TokenGrant {
  id: string;
  name: string;
  capabilities: readonly TokenCapability[];
  repos: readonly string[];
}

export interface ApiTokenStore {
  /** Validate, mint and persist. Returns the plaintext exactly once. */
  create(input: NewApiToken, now?: Date): Promise<{ plaintext: string; token: ApiToken }>;
  /** Every token, newest first. Revoked ones included — a revocation is a record. */
  list(): Promise<ApiToken[]>;
  get(id: string): Promise<ApiToken | null>;
  /** Mark a token revoked. Idempotent (the first time stands); null for an unknown id. */
  revoke(id: string, now?: Date): Promise<ApiToken | null>;
  /**
   * The live token a presented plaintext authenticates, or null when it is
   * unknown, revoked or expired. A pure read: it does not record the use
   * (`touch` does, and the caller decides how often).
   */
  verify(plaintext: string, now?: Date): Promise<ApiToken | null>;
  /** Record a use. Telemetry: never throws for an unknown id. */
  touch(id: string, at?: Date): Promise<void>;
}

/** What the store persists that a listing never shows. */
export interface StoredApiToken extends ApiToken {
  tokenHash: string;
}

// ── Minting ──────────────────────────────────────────────────────────────

/** sha256, hex. Unkeyed on purpose: nothing is ever verified against it in a way a collision would help. */
export function hashApiToken(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex");
}

/** Is this shaped like a scoped token? Only a yes reaches the store; every other bearer is somebody else's problem. */
export function looksLikeApiToken(presented: string): boolean {
  return TOKEN_SHAPE.test(presented);
}

// ── Validation: the one policy for every entry point ─────────────────────

export function normalizeTokenName(raw: string): string {
  const name = raw.trim();
  if (name === "") throw new Error("token name is required");
  if (name.length > 80) throw new Error("token name must be 80 characters or fewer");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error("token name must be a single line");
  return name;
}

/** A non-empty subset of TOKEN_CAPABILITIES, in stable order. `runs:content` grants `runs:status` too. */
export function normalizeCapabilities(raw: readonly string[]): TokenCapability[] {
  const known = new Set<string>(TOKEN_CAPABILITIES);
  for (const capability of raw) {
    if (!known.has(capability)) throw new Error(`unknown token capability "${capability}" (known: ${TOKEN_CAPABILITIES.join(", ")})`);
  }
  const granted = new Set<TokenCapability>(raw as TokenCapability[]);
  if (granted.size === 0) throw new Error("a token needs at least one capability (runs:status or runs:content)");
  // Content without status is not a narrower token — a caller reading a result
  // reads its status on the way — so it is stored as the grant it is.
  if (granted.has("runs:content")) granted.add("runs:status");
  return TOKEN_CAPABILITIES.filter((capability) => granted.has(capability));
}

/**
 * A non-empty list of exact `owner/repo` slugs. Accepts what an admin types —
 * a slug, a clone URL, a `git@` reference — and reduces each to the same
 * lower-cased slug `RunMeta.repo` records (repoSlug, repository-reference.ts),
 * which is the string a run is matched against.
 */
export function normalizeRepoAllowlist(raw: readonly string[]): string[] {
  const slugs = new Set<string>();
  for (const entry of raw) {
    // A blank line is not an entry (an admin's textarea has those); it is
    // dropped here, and a list of nothing but blanks is caught below.
    if (entry.trim() === "") continue;
    const slug = repoSlug(entry);
    if (slug === null) throw new Error(`"${entry.trim()}" is not a repository: name it as owner/repo (or paste its clone URL)`);
    slugs.add(slug);
  }
  if (slugs.size === 0) throw new Error("a token needs at least one repository in its allowlist (an empty allowlist would allow nothing)");
  return [...slugs].sort();
}

function normalizeExpiry(raw: string | undefined, now: Date): string {
  if (raw === undefined || raw.trim() === "") return "";
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) throw new Error("token expiry must be an ISO instant (for example 2027-01-31T00:00:00Z)");
  if (at <= now.getTime()) throw new Error("token expiry is already in the past");
  return new Date(at).toISOString();
}

/**
 * Validate the request and mint the token. Pure: the same input mints a
 * different secret every time, and nothing here touches a store. Every store
 * backend's `create` goes through this, so no backend can be looser than another.
 */
export function buildApiToken(input: NewApiToken, now: Date = new Date()): { plaintext: string; hash: string; token: StoredApiToken } {
  const name = normalizeTokenName(input.name);
  const createdBy = (input.createdBy ?? "").trim();
  if (createdBy === "") throw new Error("createdBy is required");
  const capabilities = normalizeCapabilities(input.capabilities);
  const repos = normalizeRepoAllowlist(input.repos);
  const expiresAt = normalizeExpiry(input.expiresAt, now);
  const plaintext = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  const token: StoredApiToken = {
    id: randomBytes(8).toString("hex"),
    name,
    capabilities,
    repos,
    expiresAt,
    createdAt: now.toISOString(),
    createdBy,
    lastUsedAt: "",
    revokedAt: "",
    tokenHash: hashApiToken(plaintext),
  };
  return { plaintext, hash: token.tokenHash, token };
}

/** May a token holding these capabilities read at this capability? */
export function tokenMay(token: { readonly capabilities: readonly TokenCapability[] }, capability: TokenCapability): boolean {
  const held = new Set(token.capabilities);
  if (capability === "runs:status") return held.has("runs:status") || held.has("runs:content");
  return held.has("runs:content");
}

/**
 * May a token with this allowlist read a run on this repository? An exact
 * match on the slug, and nothing else: an owner is not a repository, a sibling
 * is another repository, and a run with no repository is in nobody's allowlist.
 */
export function tokenAllowsRepo(token: { readonly repos: readonly string[] }, repo: string | undefined): boolean {
  if (repo === undefined || repo === "") return false;
  return token.repos.includes(repo.trim().toLowerCase());
}

/** Whether a token may be used at `now`, judged on the record alone. */
function isLive(token: ApiToken, now: Date): boolean {
  if (isRevoked(token.revokedAt)) return false;
  if (token.expiresAt !== "") {
    const at = Date.parse(token.expiresAt);
    if (!Number.isFinite(at) || at <= now.getTime()) return false;
  }
  return true;
}

/**
 * An optional instant as every surface sees it: "" when it is not set — also
 * when the store held NULL or nothing at all. This store writes "", but a row
 * anything else writes may not, and a literal NULL must not become a value.
 */
const instant = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * Has the token been revoked? Judged on "a time is present", never on "equals
 * the empty string". The independent review found the latter on a real
 * PostgreSQL: a row with `revoked_at IS NULL` was live and `revoke()` could
 * not touch it, because both the write and this check keyed on "".
 */
const isRevoked = (value: unknown): boolean => typeof value === "string" && value !== "";

/** A stored row in the shape this store keeps, whatever shape it was found in. */
function normalise(row: StoredApiToken): StoredApiToken {
  return { ...row, expiresAt: instant(row.expiresAt), lastUsedAt: instant(row.lastUsedAt), revokedAt: instant(row.revokedAt) };
}

/** Strip the hash for every surface that is not the store itself. */
export function viewOf(stored: StoredApiToken): ApiToken {
  const { tokenHash: _hash, ...token } = stored;
  return token;
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function newestFirst(a: ApiToken, b: ApiToken): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.id < b.id ? -1 : 1;
}

// ── In-memory, for tests and for callers that want no disk ───────────────

export class MemoryApiTokenStore implements ApiTokenStore {
  #rows = new Map<string, StoredApiToken>();

  async create(input: NewApiToken, now = new Date()): Promise<{ plaintext: string; token: ApiToken }> {
    const minted = buildApiToken(input, now);
    this.#rows.set(minted.token.id, minted.token);
    return { plaintext: minted.plaintext, token: viewOf(minted.token) };
  }

  async list(): Promise<ApiToken[]> {
    return [...this.#rows.values()].map(viewOf).sort(newestFirst);
  }

  async get(id: string): Promise<ApiToken | null> {
    const row = this.#rows.get(id);
    return row === undefined ? null : viewOf(row);
  }

  async revoke(id: string, now = new Date()): Promise<ApiToken | null> {
    const row = this.#rows.get(id);
    if (row === undefined) return null;
    if (!isRevoked(row.revokedAt)) row.revokedAt = now.toISOString();
    if (!isRevoked(row.revokedAt)) throw new Error(`token ${id} could not be revoked`);
    return viewOf(row);
  }

  async verify(plaintext: string, now = new Date()): Promise<ApiToken | null> {
    if (!looksLikeApiToken(plaintext)) return null;
    const hash = hashApiToken(plaintext);
    const row = [...this.#rows.values()].find((candidate) => sameHash(candidate.tokenHash, hash));
    return row !== undefined && isLive(row, now) ? viewOf(row) : null;
  }

  async touch(id: string, at = new Date()): Promise<void> {
    const row = this.#rows.get(id);
    if (row !== undefined) row.lastUsedAt = at.toISOString();
  }
}

// ── File-backed (single api-tokens.json under the state dir) ─────────────
//
// Single-process only, like every file-backed store here: the read-modify-write
// is serialised by an in-process lock (file-store.ts withFileLock), so two web
// processes on one state directory can lose each other's change. A deployment
// with more than one web process runs on the Nucleus or PostgreSQL store.

interface TokensFile {
  tokens: StoredApiToken[];
}

export class FileApiTokenStore implements ApiTokenStore {
  #file: string;

  constructor(dir = stateDir()) {
    this.#file = join(dir, "api-tokens.json");
  }

  /** A missing file is the empty store — the first token ever minted. Anything else throws. */
  async #read(): Promise<StoredApiToken[]> {
    return ((await readJsonFile<TokensFile>(this.#file, { tokens: [] })).tokens ?? []).map(normalise);
  }

  async create(input: NewApiToken, now = new Date()): Promise<{ plaintext: string; token: ApiToken }> {
    const minted = buildApiToken(input, now);
    await updateJsonFile<TokensFile>(this.#file, { tokens: [] }, (current) => ({ tokens: [...(current.tokens ?? []).map(normalise), minted.token] }));
    return { plaintext: minted.plaintext, token: viewOf(minted.token) };
  }

  async list(): Promise<ApiToken[]> {
    return (await this.#read()).map(viewOf).sort(newestFirst);
  }

  async get(id: string): Promise<ApiToken | null> {
    const row = (await this.#read()).find((t) => t.id === id);
    return row === undefined ? null : viewOf(row);
  }

  async revoke(id: string, now = new Date()): Promise<ApiToken | null> {
    let revoked: StoredApiToken | undefined;
    await updateJsonFile<TokensFile>(this.#file, { tokens: [] }, (current) => {
      const rows = (current.tokens ?? []).map(normalise);
      revoked = rows.find((t) => t.id === id);
      // An unknown id writes nothing at all — not even the normalised rows.
      if (revoked === undefined) return current;
      if (!isRevoked(revoked.revokedAt)) revoked.revokedAt = now.toISOString();
      return { tokens: rows };
    });
    if (revoked === undefined) return null;
    if (!isRevoked(revoked.revokedAt)) throw new Error(`token ${id} could not be revoked`);
    return viewOf(revoked);
  }

  async verify(plaintext: string, now = new Date()): Promise<ApiToken | null> {
    if (!looksLikeApiToken(plaintext)) return null;
    const hash = hashApiToken(plaintext);
    const row = (await this.#read()).find((candidate) => sameHash(candidate.tokenHash, hash));
    return row !== undefined && isLive(row, now) ? viewOf(row) : null;
  }

  async touch(id: string, at = new Date()): Promise<void> {
    await updateJsonFile<TokensFile>(this.#file, { tokens: [] }, (current) => {
      const rows = (current.tokens ?? []).map(normalise);
      const row = rows.find((t) => t.id === id);
      if (row !== undefined) row.lastUsedAt = at.toISOString();
      return { tokens: rows };
    });
  }
}

// ── Nucleus-backed (ship_api_tokens table) ───────────────────────────────

/**
 * The columns of ship_api_tokens, in DDL order. Exported because migration
 * 011 probes exactly this list write-shaped — one definition, so a column
 * added here and forgotten in the migration is not possible. Same arrangement
 * as CONNECT_REQUEST_COLUMNS.
 */
export const API_TOKEN_COLUMNS = [
  "token_id",
  "name",
  "token_hash",
  "capabilities",
  "repos",
  "expires_at",
  "created_at",
  "created_by",
  "last_used_at",
  "revoked_at",
];

/**
 * The projection every LISTING reads. `token_hash` is deliberately absent:
 * only `verify` names that column, so no listing can leak the hash by
 * selecting it and forgetting to strip it.
 */
const LIST_COLUMNS = "token_id, name, capabilities, repos, expires_at, created_at, created_by, last_used_at, revoked_at";

function stringList(value: unknown): string[] {
  if (typeof value !== "string" || value === "") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function rowToToken(row: Record<string, unknown>): ApiToken {
  return {
    id: String(row.token_id ?? ""),
    name: String(row.name ?? ""),
    capabilities: TOKEN_CAPABILITIES.filter((capability) => stringList(row.capabilities).includes(capability)),
    repos: stringList(row.repos),
    expiresAt: instant(row.expires_at),
    createdAt: instant(row.created_at),
    createdBy: String(row.created_by ?? ""),
    lastUsedAt: instant(row.last_used_at),
    revokedAt: instant(row.revoked_at),
  };
}

/**
 * Nucleus-backed, over a table of its own. `capabilities` and `repos` are JSON
 * arrays in TEXT columns: the store layer maps scalar columns by hand
 * (nucleus-pgwire.ts) and has no array type, and two tables joined on a token
 * would be a shape change to every other store for no gain.
 */
export class NucleusApiTokenStore implements ApiTokenStore {
  #db: NucleusPgwire;
  #ready: Promise<void> | null = null;

  constructor(db: NucleusPgwire) {
    this.#db = db;
  }

  #ensure(): Promise<void> {
    this.#ready ??= this.#db
      .query(
        `CREATE TABLE IF NOT EXISTS ship_api_tokens (
          token_id TEXT,
          name TEXT,
          token_hash TEXT,
          capabilities TEXT,
          repos TEXT,
          expires_at TEXT,
          created_at TEXT,
          created_by TEXT,
          last_used_at TEXT,
          revoked_at TEXT
        )`,
      )
      .then(() => undefined)
      // A failed ensure must not be cached: one transient store error would
      // otherwise poison every later call for the life of the process.
      .catch((error: unknown) => {
        this.#ready = null;
        throw error;
      });
    return this.#ready;
  }

  async create(input: NewApiToken, now = new Date()): Promise<{ plaintext: string; token: ApiToken }> {
    const minted = buildApiToken(input, now);
    await this.#ensure();
    // 64 random bits: a collision is not a practical concern, but a duplicate
    // id would make `get` ambiguous, so the cheap check is made anyway.
    if ((await this.#db.query("SELECT token_id FROM ship_api_tokens WHERE token_id = $1", [minted.token.id])).length > 0) {
      throw new Error("could not allocate a token id; try again");
    }
    const t = minted.token;
    // Column order is LIST_COLUMNS, then the hash last.
    await this.#db.query(
      `INSERT INTO ship_api_tokens (${LIST_COLUMNS}, token_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [t.id, t.name, JSON.stringify(t.capabilities), JSON.stringify(t.repos), t.expiresAt, t.createdAt, t.createdBy, t.lastUsedAt, t.revokedAt, t.tokenHash],
    );
    return { plaintext: minted.plaintext, token: viewOf(t) };
  }

  async list(): Promise<ApiToken[]> {
    await this.#ensure();
    const rows = await this.#db.query(`SELECT ${LIST_COLUMNS} FROM ship_api_tokens`);
    return rows.map(rowToToken).sort(newestFirst);
  }

  async get(id: string): Promise<ApiToken | null> {
    await this.#ensure();
    const rows = await this.#db.query(`SELECT ${LIST_COLUMNS} FROM ship_api_tokens WHERE token_id = $1`, [id]);
    return rows.length === 0 ? null : rowToToken(rows[0]!);
  }

  async revoke(id: string, now = new Date()): Promise<ApiToken | null> {
    await this.#ensure();
    // Conditional on not-yet-revoked, so two admins revoking at once keep the
    // FIRST time — the one an auditor wants — rather than the last write.
    // "Not yet" has two spellings: the "" this store writes, and a NULL any
    // other writer may leave. An equality test on "" alone never matches a
    // NULL (the independent review's finding on a real PostgreSQL).
    const affected = await this.#db.exec(
      "UPDATE ship_api_tokens SET revoked_at = $1 WHERE token_id = $2 AND (revoked_at = $3 OR revoked_at IS NULL)",
      [now.toISOString(), id, ""],
    );
    // The affected-row count is what makes this an answer rather than a guess.
    if (affected === 0) {
      const existing = await this.get(id);
      if (existing === null) return null; // no such token
      if (!isRevoked(existing.revokedAt)) throw new Error(`token ${id} could not be revoked`); // live, and the write did not land
      return existing; // revoked already; its first time stands
    }
    const token = await this.get(id);
    if (token === null || !isRevoked(token.revokedAt)) throw new Error(`token ${id} could not be revoked`);
    return token;
  }

  async verify(plaintext: string, now = new Date()): Promise<ApiToken | null> {
    if (!looksLikeApiToken(plaintext)) return null;
    await this.#ensure();
    // The hash is the only thing that reaches SQL. A 256-bit secret's hash is
    // not something an attacker can steer, so an equality lookup on it has no
    // timing oracle worth naming.
    const rows = await this.#db.query(`SELECT ${LIST_COLUMNS}, token_hash FROM ship_api_tokens WHERE token_hash = $1`, [hashApiToken(plaintext)]);
    const row = rows[0];
    if (row === undefined) return null;
    const token = rowToToken(row);
    return isLive(token, now) ? token : null;
  }

  async touch(id: string, at = new Date()): Promise<void> {
    await this.#ensure();
    await this.#db.exec("UPDATE ship_api_tokens SET last_used_at = $1 WHERE token_id = $2", [at.toISOString(), id]);
  }
}
