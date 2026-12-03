import { open, readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import type { NucleusPgwire } from "./nucleus-pgwire.js";
import { appendLineSync, withFileLock, writeTextFile } from "./file-store.js";
import { stateDir } from "./run-store.js";

/**
 * The read audit: one row per read made with a scoped API token (lane 1.3a).
 *
 * `audit.ts` exports what a run DID; nothing recorded who READ it. For a
 * person at the dashboard that is the session log's business, but a scoped
 * token is a credential handed to a script or an agent, and `runs:content`
 * reads task text, conversation, diffs and command output. "Which token read
 * which run, at which view, when" is the question an operator asks the day a
 * token leaks, and it can only be answered from a record written at the time.
 *
 * Two rules the callers rely on:
 *
 *   - `record` THROWS when the row cannot be written. A read made with an
 *     audited credential is served only once its row is on the way to the
 *     store, so a store that cannot record is a read that is refused — never
 *     a silent gap in the trail (run-read.server.ts).
 *   - Only reads that were ANSWERED are recorded. A refused read (a run the
 *     token's allowlist does not name) is a 404, and writing an attacker's
 *     guesses into the audit table would be noise, not evidence.
 *
 * Retention (owner decision 2026-12-02): the trail is kept for
 * `SHIP_READ_AUDIT_RETENTION_DAYS` days, 90 by default, and then pruned.
 * Every backend has a `prune(before)`; `sweepReadAuditRetention` decides WHEN
 * one runs and is called where rows are written (run-read.server.ts), so
 * growth always triggers it. A prune is maintenance, never a gate: it runs
 * off the request's path, and its failure is logged and cannot refuse a read.
 */

export type ReadView = "status" | "content";

export interface ReadAuditEntry {
  /** The scoped token's public id (ApiToken.id) — never a hash, never a secret. */
  tokenId: string;
  runId: string;
  view: ReadView;
  /** ISO instant. */
  at: string;
}

export interface ReadAuditStore {
  /** Append one answered read. Throws when it cannot be recorded. */
  record(entry: ReadAuditEntry): Promise<void>;
  /** The most recent reads, newest first, at most `limit` (default 100). */
  recent(limit?: number): Promise<ReadAuditEntry[]>;
  /**
   * Delete every row recorded strictly BEFORE `before`, and return how many
   * were removed. A row exactly at `before` is inside the window and stays.
   * Throws when the store cannot be read or written — a prune that might
   * have lost rows it should have kept reports that rather than a count.
   */
  prune(before: Date): Promise<number>;
}

/** How many rows `recent()` returns when the caller does not say. */
export const READ_AUDIT_DEFAULT_LIMIT = 100;

function validated(entry: ReadAuditEntry): ReadAuditEntry {
  if (typeof entry.tokenId !== "string" || entry.tokenId === "") throw new Error("read audit entry needs tokenId");
  if (typeof entry.runId !== "string" || entry.runId === "") throw new Error("read audit entry needs runId");
  if (entry.view !== "status" && entry.view !== "content") throw new Error(`read audit entry view must be status or content, not "${String(entry.view)}"`);
  if (typeof entry.at !== "string" || !Number.isFinite(Date.parse(entry.at))) throw new Error("read audit entry needs an ISO instant in at");
  return { tokenId: entry.tokenId, runId: entry.runId, view: entry.view, at: entry.at };
}

function bound(limit: number | undefined): number {
  if (limit === undefined) return READ_AUDIT_DEFAULT_LIMIT;
  return Math.max(0, Math.trunc(limit));
}

/** Newest first, ties kept in insertion order (a stable sort over append order). */
const newestFirst = <T extends { at: string }>(rows: T[]): T[] => rows.map((row, index) => ({ row, index })).sort((a, b) => {
  if (a.row.at !== b.row.at) return a.row.at < b.row.at ? 1 : -1;
  return a.index - b.index;
}).map(({ row }) => row);

/** A row is expired strictly before the cutoff; one exactly AT it is still inside the window. Every store's `prune` asks this one question. */
function isExpired(row: ReadAuditEntry, before: Date): boolean {
  return Date.parse(row.at) < before.getTime();
}

// ── In-memory ────────────────────────────────────────────────────────────

export class MemoryReadAuditStore implements ReadAuditStore {
  #rows: ReadAuditEntry[] = [];

  async record(entry: ReadAuditEntry): Promise<void> {
    this.#rows.push(validated(entry));
  }

  async recent(limit?: number): Promise<ReadAuditEntry[]> {
    return newestFirst(this.#rows).slice(0, bound(limit));
  }

  async prune(before: Date): Promise<number> {
    const kept = this.#rows.filter((row) => !isExpired(row, before));
    const dropped = this.#rows.length - kept.length;
    this.#rows = kept;
    return dropped;
  }
}

// ── File-backed (read-audit.jsonl, fsynced per append) ───────────────────

/**
 * A file that is one JSON object per line. The only line that can be torn is
 * the LAST one (a process killed mid-append), so a final line that does not
 * parse is dropped and every line before it is kept. A line that does not
 * parse in the MIDDLE is corruption, and is refused rather than skipped:
 * an audit trail with an unexplained hole is worse than one that will not
 * open. `repairTornTail` is what keeps the two cases apart — the next write
 * removes a torn tail, so nothing is ever appended after one.
 */
function parseLines(raw: string): ReadAuditEntry[] {
  const lines = raw.split("\n");
  const rows: ReadAuditEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    try {
      rows.push(validated(JSON.parse(line) as ReadAuditEntry));
    } catch (error) {
      const last = lines.slice(i + 1).every((l) => l.trim() === "");
      if (!last) throw new Error(`read audit is corrupt at line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return rows;
}

/**
 * If the file does not end with a newline, its last line was torn by a
 * process that died mid-append. Cut back to the end of the last whole line,
 * so the append that follows starts a line of its own and the torn fragment
 * is not glued to a valid record (which would cost the record, not the
 * fragment). A record is well under a kilobyte, so the last 64 KiB always
 * holds the newline that ends the previous one.
 */
async function repairTornTail(file: string): Promise<void> {
  let handle: FileHandle;
  try {
    handle = await open(file, "r+");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return;
    const length = Math.min(size, 65_536);
    const tail = Buffer.alloc(length);
    await handle.read(tail, 0, length, size - length);
    if (tail[length - 1] === 0x0a) return;
    const previous = tail.lastIndexOf(0x0a);
    await handle.truncate(previous + 1);
  } finally {
    await handle.close();
  }
}

export class FileReadAuditStore implements ReadAuditStore {
  #file: string;

  constructor(dir = stateDir()) {
    this.#file = join(dir, "read-audit.jsonl");
  }

  async record(entry: ReadAuditEntry): Promise<void> {
    const line = JSON.stringify(validated(entry));
    // Under the same lock as `prune`: a rewrite (read, filter, rename) and an
    // append must not interleave, or the rename lands a file without the
    // appended line — a served read whose row did not survive. File mode is
    // one process (docs/API_TOKENS.md), so this lock is the whole story.
    await withFileLock(this.#file, async () => {
      await repairTornTail(this.#file);
      // appendLineSync fsyncs: a read that was served has a row that survived.
      await appendLineSync(this.#file, line);
    });
  }

  async #read(): Promise<ReadAuditEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.#file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return parseLines(raw);
  }

  async recent(limit?: number): Promise<ReadAuditEntry[]> {
    const rows = await this.#read();
    const n = bound(limit);
    return n === 0 ? [] : newestFirst(rows).slice(0, n);
  }

  /**
   * Read, drop the expired rows, write the rest back atomically (a temp file
   * in the same directory, fsync, rename — file-store.ts). `#read` throws on
   * a line that does not parse in the MIDDLE of the file, so a corrupt file
   * is left exactly as it was: rewriting it would quietly close the hole and
   * call the result a trail. A torn LAST line is not corruption — `#read`
   * already drops it — so a prune that writes removes it, as the next append
   * would have.
   */
  async prune(before: Date): Promise<number> {
    return withFileLock(this.#file, async () => {
      const rows = await this.#read();
      const kept = rows.filter((row) => !isExpired(row, before));
      const dropped = rows.length - kept.length;
      // Nothing to drop is nothing to write: the file is not touched, and a
      // torn tail stays for the next append's repair, exactly as before.
      if (dropped === 0) return 0;
      await writeTextFile(this.#file, kept.map((row) => `${JSON.stringify(row)}\n`).join(""));
      return dropped;
    });
  }
}

// ── Nucleus-backed (ship_read_audit table) ───────────────────────────────

/**
 * The columns of ship_read_audit, in DDL order. Exported because migration
 * 012 probes exactly this list write-shaped (CONNECT_REQUEST_COLUMNS).
 */
export const READ_AUDIT_COLUMNS = ["token_id", "run_id", "view", "at"];

const LIST_COLUMNS = "token_id, run_id, view, at";

export class NucleusReadAuditStore implements ReadAuditStore {
  #db: NucleusPgwire;
  #ready: Promise<void> | null = null;

  constructor(db: NucleusPgwire) {
    this.#db = db;
  }

  #ensure(): Promise<void> {
    this.#ready ??= this.#db
      .query(
        `CREATE TABLE IF NOT EXISTS ship_read_audit (
          token_id TEXT,
          run_id TEXT,
          view TEXT,
          at TEXT
        )`,
      )
      .then(() => this.#index())
      .then(() => undefined)
      .catch((error: unknown) => {
        this.#ready = null;
        throw error;
      });
    return this.#ready;
  }

  /**
   * An index on `at`, so the retention DELETE and `recent()`'s ORDER BY find
   * their rows instead of walking the table — on PostgreSQL, where
   * `CREATE INDEX IF NOT EXISTS` is the statement that already indexes
   * ship_stream (nucleus-pgwire.ts). The Nucleus engine's index support is
   * not probed from here, so that dialect goes without; its DELETE is a scan
   * bounded by the retention window. Best-effort on purpose: an index is an
   * optimisation, and a store that cannot build one must still record. A
   * failure is swallowed (the DELETE still works) and the next boot retries.
   */
  async #index(): Promise<void> {
    if (this.#db.dialect !== "postgres") return;
    await this.#db.query("CREATE INDEX IF NOT EXISTS idx_ship_read_audit_at ON ship_read_audit (at)").catch(() => undefined);
  }

  async record(entry: ReadAuditEntry): Promise<void> {
    const row = validated(entry);
    await this.#ensure();
    await this.#db.query(`INSERT INTO ship_read_audit (${LIST_COLUMNS}) VALUES ($1, $2, $3, $4)`, [row.tokenId, row.runId, row.view, row.at]);
  }

  async recent(limit?: number): Promise<ReadAuditEntry[]> {
    const n = bound(limit);
    if (n === 0) return [];
    await this.#ensure();
    // ISO instants sort chronologically as text. The limit is a literal, not
    // a parameter, for the reason every number in nucleus-pgwire.ts is: the
    // engine's planner wants one there. It is internally derived and already
    // an integer, never user input.
    const rows = await this.#db.query(`SELECT ${LIST_COLUMNS} FROM ship_read_audit ORDER BY at DESC LIMIT ${n}`);
    return rows.map((row) => validated({
      tokenId: String(row.token_id ?? ""),
      runId: String(row.run_id ?? ""),
      view: row.view as ReadView,
      at: String(row.at ?? ""),
    }));
  }

  async prune(before: Date): Promise<number> {
    await this.#ensure();
    // The same text-orders-as-time rule `recent()` sorts by: the cutoff is
    // one ISO parameter, strictly older rows go, and one statement means a
    // concurrent INSERT is never in its way. The affected-row count is the
    // answer — there is nothing to count separately.
    return this.#db.exec("DELETE FROM ship_read_audit WHERE at < $1", [before.toISOString()]);
  }
}

// ── Retention ────────────────────────────────────────────────────────────

/** One day, in the unit the clock speaks. */
const DAY_MS = 86_400_000;

/**
 * How long "which token read which run" stays answerable, in days:
 * SHIP_READ_AUDIT_RETENTION_DAYS, clamped to [1, 3650]; unset, garbage or
 * below the minimum is the default (the same convention as the other day
 * knobs, SHIP_PR_WATCH_MAX_AGE_DAYS). The minimum is 1 because a retention
 * of 0 would be "delete everything", which is nobody's idea of a trail; the
 * ceiling is ten years because clamping an operator's LONGER retention down
 * would delete rows they expected to keep.
 */
export const READ_AUDIT_RETENTION_DAYS_DEFAULT = 90;
export const READ_AUDIT_RETENTION_DAYS_MIN = 1;
export const READ_AUDIT_RETENTION_DAYS_MAX = 3650;

export function readAuditRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.SHIP_READ_AUDIT_RETENTION_DAYS);
  return Number.isFinite(n) && n >= READ_AUDIT_RETENTION_DAYS_MIN ? Math.min(READ_AUDIT_RETENTION_DAYS_MAX, Math.floor(n)) : READ_AUDIT_RETENTION_DAYS_DEFAULT;
}

/** The instant a prune deletes before: `now` less the window, whole days. */
export function readAuditCutoff(now: number, days: number): Date {
  return new Date(now - days * DAY_MS);
}

/**
 * How often a process may prune one store. A days-long window loses nothing
 * to a day of slack, and one DELETE a day — or one rewrite of a file that
 * holds at most the window — is what keeps the prune itself bounded.
 */
export const READ_AUDIT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Per store, per process: the earliest instant the next prune may run. */
const nextPruneAt = new WeakMap<Pick<ReadAuditStore, "prune">, number>();

export interface ReadAuditRetentionOptions {
  env?: NodeJS.ProcessEnv;
  /** The clock the window and the throttle are read from. */
  now?: () => number;
  log?: (line: string) => void;
  /** Tests only: the window between prunes. */
  intervalMs?: number;
}

export type ReadAuditRetentionSweep =
  | { ran: false }
  | { ran: true; dropped: number }
  | { ran: true; failed: string };

/**
 * Prune `store` if a prune is due on it — at most once per
 * READ_AUDIT_PRUNE_INTERVAL_MS per process, so a polling client cannot turn
 * every read into a DELETE. The throttle is set BEFORE the attempt, as the
 * editor-content and screenshot prunes do: a store that cannot be pruned
 * costs one attempt a day, not one a read. Never throws — the caller runs
 * this off the request's path, where nothing is listening for a rejection —
 * and a failure is one log line.
 */
export async function sweepReadAuditRetention(store: Pick<ReadAuditStore, "prune">, options: ReadAuditRetentionOptions = {}): Promise<ReadAuditRetentionSweep> {
  const now = (options.now ?? Date.now)();
  // A clock that cannot be read is not a prune that is due: moving on would
  // poison the throttle into "always" and ask for an Invalid Date's cutoff.
  if (!Number.isFinite(now)) return { ran: false };
  if (now < (nextPruneAt.get(store) ?? 0)) return { ran: false };
  nextPruneAt.set(store, now + (options.intervalMs ?? READ_AUDIT_PRUNE_INTERVAL_MS));
  const days = readAuditRetentionDays(options.env);
  try {
    const dropped = await store.prune(readAuditCutoff(now, days));
    if (dropped > 0) options.log?.(`[read-audit] pruned ${dropped} row(s) older than ${days} day(s)`);
    return { ran: true, dropped };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    options.log?.(`[read-audit] prune failed (rows kept; retried in a day): ${reason}`);
    return { ran: true, failed: reason };
  }
}
