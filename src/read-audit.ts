import { open, readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import type { NucleusPgwire } from "./nucleus-pgwire.js";
import { appendLineSync } from "./file-store.js";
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
 * Retention is not decided here: every backend appends and nothing prunes.
 * Recorded in AUDIT_OPEN.md, the same open item the takeover screenshots
 * have.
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

// ── In-memory ────────────────────────────────────────────────────────────

export class MemoryReadAuditStore implements ReadAuditStore {
  #rows: ReadAuditEntry[] = [];

  async record(entry: ReadAuditEntry): Promise<void> {
    this.#rows.push(validated(entry));
  }

  async recent(limit?: number): Promise<ReadAuditEntry[]> {
    return newestFirst(this.#rows).slice(0, bound(limit));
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
    await repairTornTail(this.#file);
    // appendLineSync fsyncs: a read that was served has a row that survived.
    await appendLineSync(this.#file, line);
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
      .then(() => undefined)
      .catch((error: unknown) => {
        this.#ready = null;
        throw error;
      });
    return this.#ready;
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
}
