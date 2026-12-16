import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import type { NucleusPgwire } from "./nucleus-pgwire.js";
import { readJsonFile, updateJsonFile } from "./file-store.js";
import { stateDir } from "./run-store.js";

/**
 * Server-side record of every dashboard browser session (audit 2026-12, S-2).
 *
 * The session cookie used to be the whole session: a signed, self-contained
 * claim valid for 30 days and renewed while in use. Nothing on the server could
 * end one early, so logout only cleared the browser's copy and a password
 * change revoked nothing — a cookie lifted from a HAR file or a shared machine
 * kept working, and kept renewing, after both.
 *
 * The cookie is still signed (it proves which session id it carries, and that
 * id was minted here), but it is no longer sufficient: every request also asks
 * this store whether the id is live. A row is the authority on three things:
 *
 *   - whether the session still exists (logout and "sign out everywhere"
 *     revoke it; a password change or an admin reset revokes every session the
 *     account holds; removing an account does too);
 *   - who it belongs to (a cookie naming a different user than its row is
 *     refused, so a signed cookie cannot be re-pointed);
 *   - its ABSOLUTE expiry, fixed at sign-in. Renewal slides the cookie's idle
 *     expiry but never this one, so an active session still ends and must sign
 *     in again.
 *
 * The id is 128 random bits and only its SHA-256 is stored, so a dump of this
 * table (or file) yields no usable session.
 *
 * Every read fails closed: a store that cannot answer is not a live session.
 */

export type WebSessionKind = "pw" | "sso";

export interface WebSession {
  /** sha256(sid), hex. The plaintext id lives only in the cookie. */
  hash: string;
  /** The principal id the session was issued to (`token` for the master credential). */
  user: string;
  kind: WebSessionKind;
  /** ISO instant of sign-in. */
  createdAt: string;
  /** ISO instant after which the session is dead whatever the cookie says. */
  expiresAt: string;
  /** ISO instant of revocation, or "" while live. */
  revokedAt: string;
}

export interface NewWebSession {
  user: string;
  kind: WebSessionKind;
  /** Absolute lifetime from `now`, in seconds. */
  lifetimeSeconds: number;
}

export interface WebSessionStore {
  /** Mint and persist a session. Returns the plaintext id exactly once. */
  create(input: NewWebSession, now?: Date): Promise<{ sid: string; session: WebSession }>;
  /** The live session this id names, or null (unknown, revoked, expired, wrong shape). */
  verify(sid: string, now?: Date): Promise<WebSession | null>;
  /** Revoke one session. Idempotent; unknown ids are a no-op. */
  revoke(sid: string, now?: Date): Promise<void>;
  /**
   * Revoke every live session of `user`, except the one whose plaintext id is
   * `exceptSid` (the browser that asked, on "sign out other sessions").
   * Returns how many were revoked.
   */
  revokeUser(user: string, options?: { exceptSid?: string; now?: Date }): Promise<number>;
  /** Delete rows whose absolute expiry passed before `before`. Returns how many. */
  prune(before: Date): Promise<number>;
}

/** 16 random bytes, base64url: 22 characters. */
const SID_SHAPE = /^[A-Za-z0-9_-]{22}$/;

export function looksLikeSessionId(sid: string): boolean {
  return SID_SHAPE.test(sid);
}

export function hashSessionId(sid: string): string {
  return createHash("sha256").update(sid, "utf8").digest("hex");
}

export function buildWebSession(input: NewWebSession, now: Date = new Date()): { sid: string; session: WebSession } {
  const user = input.user.trim();
  if (user === "") throw new Error("a session needs a user");
  if (!(input.lifetimeSeconds > 0)) throw new Error("a session needs a positive lifetime");
  const sid = randomBytes(16).toString("base64url");
  return {
    sid,
    session: {
      hash: hashSessionId(sid),
      user,
      kind: input.kind === "sso" ? "sso" : "pw",
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + input.lifetimeSeconds * 1000).toISOString(),
      revokedAt: "",
    },
  };
}

const instant = (value: unknown): string => (typeof value === "string" ? value : "");
const isRevoked = (value: unknown): boolean => typeof value === "string" && value !== "";

/** Live at `now`, judged on the record alone. An unparseable expiry is dead. */
export function webSessionLive(session: WebSession, now: Date): boolean {
  if (isRevoked(session.revokedAt)) return false;
  const exp = Date.parse(session.expiresAt);
  return Number.isFinite(exp) && exp > now.getTime();
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function normalise(row: WebSession): WebSession {
  return { ...row, kind: row.kind === "sso" ? "sso" : "pw", expiresAt: instant(row.expiresAt), revokedAt: instant(row.revokedAt) };
}

// ── In-memory (tests) ─────────────────────────────────────────────────────

export class MemoryWebSessionStore implements WebSessionStore {
  #rows = new Map<string, WebSession>();

  async create(input: NewWebSession, now = new Date()): Promise<{ sid: string; session: WebSession }> {
    const minted = buildWebSession(input, now);
    this.#rows.set(minted.session.hash, minted.session);
    return { sid: minted.sid, session: { ...minted.session } };
  }

  async verify(sid: string, now = new Date()): Promise<WebSession | null> {
    if (!looksLikeSessionId(sid)) return null;
    const hash = hashSessionId(sid);
    const row = [...this.#rows.values()].find((r) => sameHash(r.hash, hash));
    return row !== undefined && webSessionLive(row, now) ? { ...row } : null;
  }

  async revoke(sid: string, now = new Date()): Promise<void> {
    if (!looksLikeSessionId(sid)) return;
    const row = this.#rows.get(hashSessionId(sid));
    if (row !== undefined && !isRevoked(row.revokedAt)) row.revokedAt = now.toISOString();
  }

  async revokeUser(user: string, options: { exceptSid?: string; now?: Date } = {}): Promise<number> {
    const keep = options.exceptSid !== undefined ? hashSessionId(options.exceptSid) : undefined;
    const at = (options.now ?? new Date()).toISOString();
    let n = 0;
    for (const row of this.#rows.values()) {
      if (row.user !== user || row.hash === keep || isRevoked(row.revokedAt)) continue;
      row.revokedAt = at;
      n += 1;
    }
    return n;
  }

  async prune(before: Date): Promise<number> {
    let n = 0;
    for (const [hash, row] of this.#rows) {
      const exp = Date.parse(row.expiresAt);
      if (!Number.isFinite(exp) || exp < before.getTime()) {
        this.#rows.delete(hash);
        n += 1;
      }
    }
    return n;
  }
}

// ── File-backed (web-sessions.json under the state dir) ───────────────────
//
// Single web process only, like every file-backed store here.

interface SessionsFile {
  sessions: WebSession[];
}

export class FileWebSessionStore implements WebSessionStore {
  #file: string;

  constructor(dir = stateDir()) {
    this.#file = join(dir, "web-sessions.json");
  }

  async #read(): Promise<WebSession[]> {
    return ((await readJsonFile<SessionsFile>(this.#file, { sessions: [] })).sessions ?? []).map(normalise);
  }

  async create(input: NewWebSession, now = new Date()): Promise<{ sid: string; session: WebSession }> {
    const minted = buildWebSession(input, now);
    await updateJsonFile<SessionsFile>(this.#file, { sessions: [] }, (current) => {
      // Expired rows are dropped on every write, so the file cannot grow without bound.
      const live = (current.sessions ?? []).map(normalise).filter((r) => {
        const exp = Date.parse(r.expiresAt);
        return Number.isFinite(exp) && exp >= now.getTime();
      });
      return { sessions: [...live, minted.session] };
    });
    return { sid: minted.sid, session: { ...minted.session } };
  }

  async verify(sid: string, now = new Date()): Promise<WebSession | null> {
    if (!looksLikeSessionId(sid)) return null;
    const hash = hashSessionId(sid);
    const row = (await this.#read()).find((r) => sameHash(r.hash, hash));
    return row !== undefined && webSessionLive(row, now) ? row : null;
  }

  async revoke(sid: string, now = new Date()): Promise<void> {
    if (!looksLikeSessionId(sid)) return;
    const hash = hashSessionId(sid);
    await updateJsonFile<SessionsFile>(this.#file, { sessions: [] }, (current) => {
      const rows = (current.sessions ?? []).map(normalise);
      const row = rows.find((r) => r.hash === hash);
      if (row === undefined) return current;
      if (!isRevoked(row.revokedAt)) row.revokedAt = now.toISOString();
      return { sessions: rows };
    });
  }

  async revokeUser(user: string, options: { exceptSid?: string; now?: Date } = {}): Promise<number> {
    const keep = options.exceptSid !== undefined ? hashSessionId(options.exceptSid) : undefined;
    const at = (options.now ?? new Date()).toISOString();
    let n = 0;
    await updateJsonFile<SessionsFile>(this.#file, { sessions: [] }, (current) => {
      const rows = (current.sessions ?? []).map(normalise);
      for (const row of rows) {
        if (row.user !== user || row.hash === keep || isRevoked(row.revokedAt)) continue;
        row.revokedAt = at;
        n += 1;
      }
      return { sessions: rows };
    });
    return n;
  }

  async prune(before: Date): Promise<number> {
    let n = 0;
    await updateJsonFile<SessionsFile>(this.#file, { sessions: [] }, (current) => {
      const rows = (current.sessions ?? []).map(normalise);
      const kept = rows.filter((r) => {
        const exp = Date.parse(r.expiresAt);
        return Number.isFinite(exp) && exp >= before.getTime();
      });
      n = rows.length - kept.length;
      return { sessions: kept };
    });
    return n;
  }
}

// ── Nucleus / PostgreSQL (ship_web_sessions table) ────────────────────────

/** Columns of ship_web_sessions, in DDL order. A new table: no migration exists or is needed yet. */
export const WEB_SESSION_COLUMNS = ["session_hash", "username", "kind", "created_at", "expires_at", "revoked_at"];

function rowToSession(row: Record<string, unknown>): WebSession {
  return normalise({
    hash: String(row.session_hash ?? ""),
    user: String(row.username ?? ""),
    kind: row.kind === "sso" ? "sso" : "pw",
    createdAt: instant(row.created_at),
    expiresAt: instant(row.expires_at),
    revokedAt: instant(row.revoked_at),
  });
}

export class NucleusWebSessionStore implements WebSessionStore {
  #db: NucleusPgwire;
  #ready: Promise<void> | null = null;

  constructor(db: NucleusPgwire) {
    this.#db = db;
  }

  #ensure(): Promise<void> {
    this.#ready ??= this.#db
      .query(
        `CREATE TABLE IF NOT EXISTS ship_web_sessions (
          session_hash TEXT,
          username TEXT,
          kind TEXT,
          created_at TEXT,
          expires_at TEXT,
          revoked_at TEXT
        )`,
      )
      .then(() => this.#unique())
      // A failed ensure must not be cached (same reasoning as every store here).
      .catch((error: unknown) => {
        this.#ready = null;
        throw error;
      });
    return this.#ready;
  }

  /**
   * One row per session hash, enforced by the store (review of the 2026-12
   * audit fixes): verify() already refuses a hash with two rows, but a
   * planted duplicate should not get in at all. On PostgreSQL — the
   * production store — a unique index, and NOT best-effort: a table that
   * already holds a duplicate cannot be indexed, and that is tampering to
   * surface, so the store fails closed until it is cleaned. The Nucleus
   * engine's index support is unproven (read-audit.ts), so that dialect keeps
   * verify()'s refusal as its only guard.
   */
  async #unique(): Promise<void> {
    if (this.#db.dialect !== "postgres") return;
    await this.#db.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_ship_web_sessions_hash ON ship_web_sessions (session_hash)");
  }

  async create(input: NewWebSession, now = new Date()): Promise<{ sid: string; session: WebSession }> {
    const minted = buildWebSession(input, now);
    await this.#ensure();
    const s = minted.session;
    await this.#db.query(
      `INSERT INTO ship_web_sessions (${WEB_SESSION_COLUMNS.join(", ")}) VALUES ($1, $2, $3, $4, $5, $6)`,
      [s.hash, s.user, s.kind, s.createdAt, s.expiresAt, s.revokedAt],
    );
    return { sid: minted.sid, session: { ...s } };
  }

  async verify(sid: string, now = new Date()): Promise<WebSession | null> {
    if (!looksLikeSessionId(sid)) return null;
    await this.#ensure();
    const rows = await this.#db.query(`SELECT ${WEB_SESSION_COLUMNS.join(", ")} FROM ship_web_sessions WHERE session_hash = $1`, [hashSessionId(sid)]);
    // More than one row for a 128-bit id is not a collision, it is tampering:
    // refuse rather than pick one.
    if (rows.length !== 1) return null;
    const session = rowToSession(rows[0]!);
    return webSessionLive(session, now) ? session : null;
  }

  async revoke(sid: string, now = new Date()): Promise<void> {
    if (!looksLikeSessionId(sid)) return;
    await this.#ensure();
    // "Not yet revoked" has two spellings: the "" this store writes and a NULL
    // any other writer may leave (the api-tokens finding on real PostgreSQL).
    await this.#db.exec(
      "UPDATE ship_web_sessions SET revoked_at = $1 WHERE session_hash = $2 AND (revoked_at = $3 OR revoked_at IS NULL)",
      [now.toISOString(), hashSessionId(sid), ""],
    );
  }

  async revokeUser(user: string, options: { exceptSid?: string; now?: Date } = {}): Promise<number> {
    await this.#ensure();
    const at = (options.now ?? new Date()).toISOString();
    if (options.exceptSid !== undefined) {
      return this.#db.exec(
        "UPDATE ship_web_sessions SET revoked_at = $1 WHERE username = $2 AND session_hash <> $3 AND (revoked_at = $4 OR revoked_at IS NULL)",
        [at, user, hashSessionId(options.exceptSid), ""],
      );
    }
    return this.#db.exec(
      "UPDATE ship_web_sessions SET revoked_at = $1 WHERE username = $2 AND (revoked_at = $3 OR revoked_at IS NULL)",
      [at, user, ""],
    );
  }

  async prune(before: Date): Promise<number> {
    await this.#ensure();
    // ISO-8601 UTC instants of one fixed width compare correctly as text.
    return this.#db.exec("DELETE FROM ship_web_sessions WHERE expires_at < $1", [before.toISOString()]);
  }
}
