import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FileReadAuditStore,
  MemoryReadAuditStore,
  NucleusReadAuditStore,
  READ_AUDIT_COLUMNS,
  READ_AUDIT_PRUNE_INTERVAL_MS,
  READ_AUDIT_RETENTION_DAYS_DEFAULT,
  READ_AUDIT_RETENTION_DAYS_MAX,
  READ_AUDIT_RETENTION_DAYS_MIN,
  readAuditCutoff,
  readAuditRetentionDays,
  sweepReadAuditRetention,
} from "./read-audit.js";
import type { ReadAuditEntry, ReadAuditStore } from "./read-audit.js";
import { NucleusPgwire } from "./nucleus-pgwire.js";
import type { PoolLike, QueryResultLike } from "./nucleus-pgwire.js";
import { fileRuntime, nucleusRuntime } from "./runtime.js";

const T0 = Date.parse("2026-11-30T12:00:00.000Z");
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();
/** One day; the retention window is counted in these. */
const DAY = 86_400_000;

function entry(overrides: Partial<ReadAuditEntry> = {}): ReadAuditEntry {
  return { tokenId: "a1b2c3d4e5f60718", runId: "run-1", view: "status", at: at(0), ...overrides };
}

async function stores(): Promise<Array<{ name: string; store: ReadAuditStore }>> {
  const dir = await mkdtemp(join(tmpdir(), "ship-read-audit-"));
  return [
    { name: "memory", store: new MemoryReadAuditStore() },
    { name: "file", store: new FileReadAuditStore(dir) },
    { name: "nucleus", store: nucleusPool().store },
  ];
}

test("a recorded read comes back with every field an auditor asks for: which token, which run, which view, when", async () => {
  for (const { name, store } of await stores()) {
    await store.record(entry({ view: "content" }));
    const rows = await store.recent();
    assert.deepEqual(rows, [entry({ view: "content" })], name);
  }
});

test("recent is newest first and bounded", async () => {
  for (const { name, store } of await stores()) {
    for (let i = 0; i < 5; i++) await store.record(entry({ runId: `run-${i}`, at: at(i * 1000) }));
    assert.deepEqual((await store.recent()).map((r) => r.runId), ["run-4", "run-3", "run-2", "run-1", "run-0"], `${name}: newest first`);
    assert.deepEqual((await store.recent(2)).map((r) => r.runId), ["run-4", "run-3"], `${name}: bounded`);
    assert.deepEqual((await store.recent(0)), [], `${name}: a bound of zero is zero, not everything`);
    assert.deepEqual((await store.recent(1_000_000)).length, 5, `${name}: a bound past the end is the whole log`);
  }
});

test("an audit store with nothing recorded is empty, not an error", async () => {
  for (const { name, store } of await stores()) {
    assert.deepEqual(await store.recent(), [], name);
  }
});

test("a malformed entry is refused and nothing is written: an audit row that cannot be read back is worse than none", async () => {
  for (const { name, store } of await stores()) {
    await store.record(entry());
    const before = (await store.recent()).length;
    await assert.rejects(store.record(entry({ tokenId: "" })), /tokenId/i, `${name}: no token`);
    await assert.rejects(store.record(entry({ runId: "" })), /runId/i, `${name}: no run`);
    await assert.rejects(store.record(entry({ view: "logs" as never })), /view/i, `${name}: an unknown view`);
    await assert.rejects(store.record(entry({ at: "yesterday" })), /at/i, `${name}: not an instant`);
    assert.equal((await store.recent()).length, before, `${name}: nothing was written`);
  }
});

test("the same token reading the same run twice leaves two rows — the log counts reads, not distinct pairs", async () => {
  for (const { name, store } of await stores()) {
    await store.record(entry());
    await store.record(entry({ at: at(1000) }));
    assert.equal((await store.recent()).length, 2, name);
  }
});

test("the file store appends one JSON line per read and survives the process that wrote it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ship-read-audit-"));
  await new FileReadAuditStore(dir).record(entry({ runId: "run-a" }));
  await new FileReadAuditStore(dir).record(entry({ runId: "run-b", at: at(1000) }));

  const raw = await readFile(join(dir, "read-audit.jsonl"), "utf8");
  const lines = raw.split("\n").filter((l) => l !== "");
  assert.equal(lines.length, 2, "one line per read");
  assert.deepEqual(JSON.parse(lines[1]!), entry({ runId: "run-b", at: at(1000) }), "each line is the whole entry");

  assert.deepEqual((await new FileReadAuditStore(dir).recent()).map((r) => r.runId), ["run-b", "run-a"], "the next process reads what the last one wrote");
});

test("a torn last line in the file store costs that line only — the rows before it are still an audit trail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ship-read-audit-"));
  const store = new FileReadAuditStore(dir);
  await store.record(entry({ runId: "run-a" }));
  await store.record(entry({ runId: "run-b", at: at(1000) }));
  // A process killed mid-append leaves a partial final line.
  await appendFile(join(dir, "read-audit.jsonl"), '{"tokenId":"TORN-FRAGMENT');
  assert.deepEqual((await new FileReadAuditStore(dir).recent()).map((r) => r.runId), ["run-b", "run-a"]);
  // The next write removes the torn tail rather than gluing itself onto it
  // (a merged line would have cost the NEW record, not the fragment).
  await new FileReadAuditStore(dir).record(entry({ runId: "run-c", at: at(2000) }));
  assert.deepEqual((await new FileReadAuditStore(dir).recent()).map((r) => r.runId), ["run-c", "run-b", "run-a"]);
  assert.ok(!(await readFile(join(dir, "read-audit.jsonl"), "utf8")).includes("TORN-FRAGMENT"), "the fragment is gone from the medium");
});

test("a malformed line in the MIDDLE of the file store is refused, not skipped — an unexplained hole is worse than a file that will not open", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ship-read-audit-"));
  const store = new FileReadAuditStore(dir);
  await store.record(entry({ runId: "run-a" }));
  await store.record(entry({ runId: "run-c", at: at(2000) }));
  const file = join(dir, "read-audit.jsonl");
  // Someone edited the file: a broken line with a whole record after it.
  const lines = (await readFile(file, "utf8")).split("\n");
  await writeFile(file, [lines[0], "{not json", ...lines.slice(1)].join("\n"));
  await assert.rejects(new FileReadAuditStore(dir).recent(), /corrupt at line 2/);
});

// ── The Nucleus store ────────────────────────────────────────────────────

/**
 * A pgwire pool answering the statements NucleusReadAuditStore issues, with
 * Nucleus's semantics (unknown table raises; unknown column in an UPDATE
 * assignment raises; a SELECT projection of an unknown column reads as NULL),
 * wrapped in the REAL NucleusPgwire. Same verified semantics as the fakes in
 * connect-requests.test.ts and migrations.test.ts. `calls` keeps each
 * statement with its parameters, so a test can pin what a DELETE was given.
 */
function nucleusPool(options: { existing?: { cols: string[]; rows: Record<string, unknown>[] }; dialect?: "nucleus" | "postgres"; indexFails?: boolean } = {}) {
  const tables = new Map<string, { cols: string[]; rows: Record<string, unknown>[] }>();
  if (options.existing !== undefined) tables.set("ship_read_audit", options.existing);
  const sql: string[] = [];
  const calls: Array<{ sql: string; params: unknown[] }> = [];

  const table = (name: string) => {
    const found = tables.get(name);
    if (found === undefined) throw new Error(`relation "${name}" does not exist`);
    return found;
  };

  const run = (text: string, params: unknown[]): QueryResultLike => {
    const statement = text.replace(/\s+/g, " ").trim();
    sql.push(statement);
    calls.push({ sql: statement, params });

    const create = /^CREATE TABLE IF NOT EXISTS (\w+) \((.+)\)$/i.exec(statement);
    if (create !== null) {
      if (!tables.has(create[1]!)) {
        tables.set(create[1]!, { cols: [...create[2]!.matchAll(/(\w+) TEXT/g)].map((m) => m[1]!), rows: [] });
      }
      return { rows: [], rowCount: null };
    }

    const index = /^CREATE INDEX IF NOT EXISTS (\w+) ON (\w+) \((\w+)\)$/i.exec(statement);
    if (index !== null) {
      if (options.indexFails === true) throw new Error("permission denied for schema public");
      return { rows: [], rowCount: null };
    }

    const insert = /^INSERT INTO (\w+) \(([\w, ]+)\) VALUES \(([$\d, ]+)\)$/i.exec(statement);
    if (insert !== null) {
      const t = table(insert[1]!);
      const cols = insert[2]!.split(",").map((c) => c.trim());
      for (const col of cols) {
        if (!t.cols.includes(col)) throw new Error(`column "${col}" of relation "${insert[1]}" does not exist`);
      }
      t.rows.push(Object.fromEntries(cols.map((c, i) => [c, params[i]])));
      return { rows: [], rowCount: 1 };
    }

    // ISO instants sort chronologically as text, so the cutoff compares as a
    // string exactly as the engine compares the TEXT column.
    const deleteBefore = /^DELETE FROM (\w+) WHERE (\w+) < \$1$/i.exec(statement);
    if (deleteBefore !== null) {
      const t = table(deleteBefore[1]!);
      const column = deleteBefore[2]!;
      const cutoff = String(params[0]);
      const kept = t.rows.filter((r) => !(String(r[column] ?? "") < cutoff));
      const dropped = t.rows.length - kept.length;
      t.rows = kept;
      return { rows: [], rowCount: dropped };
    }

    const select = /^SELECT ([\w, ]+|\*) FROM (\w+)(?: ORDER BY (\w+) (ASC|DESC))?(?: LIMIT (\d+))?$/i.exec(statement);
    if (select !== null) {
      const t = table(select[2]!);
      const cols = select[1] === "*" ? [...t.cols] : select[1]!.split(",").map((c) => c.trim());
      // Deliberately LENIENT on the projection, as Nucleus is: a column the
      // table lacks comes back NULL rather than raising.
      const ordered = [...t.rows];
      if (select[3] !== undefined) {
        const key = select[3]!;
        ordered.sort((a, b) => (String(a[key] ?? "") < String(b[key] ?? "") ? -1 : String(a[key] ?? "") > String(b[key] ?? "") ? 1 : 0));
        if (select[4] === "DESC") ordered.reverse();
      }
      const limited = select[5] === undefined ? ordered : ordered.slice(0, Number(select[5]));
      const rows = limited.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])));
      return { rows, rowCount: rows.length };
    }

    if (/^SELECT KV_SETNX\(/.test(statement)) return { rows: [], rowCount: 0 };
    throw new Error(`fake pool cannot parse: ${statement}`);
  };

  const pool: PoolLike = {
    async query(text, params = []) {
      return run(text, params);
    },
    async connect() {
      throw new Error("this pool does not fail transiently, so no retry should have been attempted");
    },
    on() {
      return undefined;
    },
    async end() {},
  };
  return {
    pool,
    store: new NucleusReadAuditStore(new NucleusPgwire("postgres://fake", "read-audit-test", { pool, dialect: options.dialect })),
    rows: () => tables.get("ship_read_audit")?.rows ?? [],
    cols: () => tables.get("ship_read_audit")?.cols ?? [],
    sql,
    calls,
  };
}

test("the Nucleus store owns its own table, and its columns are the ones migration 012 probes", async () => {
  const nucleus = nucleusPool();
  await nucleus.store.record(entry());
  assert.deepEqual(nucleus.cols(), READ_AUDIT_COLUMNS, "the DDL and the migration's probe list are one definition");
  const joined = nucleus.sql.join("\n");
  assert.match(joined, /CREATE TABLE IF NOT EXISTS ship_read_audit/);
  assert.doesNotMatch(joined, /ALTER TABLE/i, "a NEW table, per the house rule");
});

test("the Nucleus store records a read as one INSERT, carrying exactly the four audit fields", async () => {
  const nucleus = nucleusPool();
  await nucleus.store.record(entry({ view: "content" }));
  const inserts = nucleus.sql.filter((s) => /^INSERT INTO ship_read_audit/.test(s));
  assert.equal(inserts.length, 1, "one statement per read");
  assert.match(inserts[0]!, /^INSERT INTO ship_read_audit \(token_id, run_id, view, at\) VALUES \(\$1, \$2, \$3, \$4\)$/);
  assert.deepEqual(nucleus.rows(), [{ token_id: "a1b2c3d4e5f60718", run_id: "run-1", view: "content", at: at(0) }]);
});

test("the Nucleus store reads the newest rows first with the bound applied in SQL, not after dragging the whole table back", async () => {
  const nucleus = nucleusPool();
  const rows = await nucleus.store.recent(25);
  assert.deepEqual(rows, []);
  assert.deepEqual(
    nucleus.sql.filter((s) => /^SELECT token_id/.test(s)),
    ["SELECT token_id, run_id, view, at FROM ship_read_audit ORDER BY at DESC LIMIT 25"],
  );
  // And the bound really is the statement's LIMIT, per call.
  await nucleus.store.recent(3);
  assert.equal(nucleus.sql.at(-1), "SELECT token_id, run_id, view, at FROM ship_read_audit ORDER BY at DESC LIMIT 3");
  await nucleus.store.recent(0);
  assert.equal(nucleus.sql.length, 3, "a bound of zero issues no read at all");
});

test("a Nucleus table behind the DDL fails loud on the write, because the read of it cannot fail", async () => {
  const behind = nucleusPool({ existing: { cols: ["token_id", "run_id"], rows: [] } });
  await assert.rejects(behind.store.record(entry()), /column "view"/);
});

// ── Both built-in runtimes carry it ───────────────────────────────────────

test("every built-in runtime carries the read audit store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ship-read-audit-"));
  const priorState = process.env.TEPLOY_SHIP_STATE;
  process.env.TEPLOY_SHIP_STATE = dir;
  try {
    const file = fileRuntime();
    await file.readAudit.record(entry({ runId: "file-run" }));
    assert.deepEqual((await file.readAudit.recent()).map((r) => r.runId), ["file-run"]);
  } finally {
    if (priorState === undefined) delete process.env.TEPLOY_SHIP_STATE;
    else process.env.TEPLOY_SHIP_STATE = priorState;
  }

  const fake = nucleusPool();
  const nucleus = await nucleusRuntime("", "read-audit-test", { db: new NucleusPgwire("postgres://fake", "read-audit-test", { pool: fake.pool }), log: () => {} });
  try {
    assert.ok(nucleus.readAudit instanceof NucleusReadAuditStore);
    await nucleus.readAudit.record(entry({ runId: "nucleus-run" }));
    assert.deepEqual((await nucleus.readAudit.recent()).map((r) => r.runId), ["nucleus-run"]);
  } finally {
    await nucleus.close();
  }
});

// ── Retention ────────────────────────────────────────────────────────────

test("prune removes the rows recorded before the cutoff and nothing else: a 90-day window keeps the boundary row", async () => {
  for (const { name, store } of await stores()) {
    const rows = [
      entry({ runId: "run-91d", at: at(-91 * DAY) }),
      entry({ runId: "run-90d", at: at(-90 * DAY) }),
      entry({ runId: "run-89d", at: at(-89 * DAY) }),
      entry({ runId: "run-now", at: at(0) }),
    ];
    for (const row of rows) await store.record(row);
    const dropped = await store.prune(new Date(T0 - 90 * DAY));
    assert.equal(dropped, 1, `${name}: one row was past the window`);
    assert.deepEqual(await store.recent(), [rows[3], rows[2], rows[1]], `${name}: the boundary row and everything newer stay, newest first`);
    assert.equal(await store.prune(new Date(T0 - 90 * DAY)), 0, `${name}: a second prune over the same window finds nothing`);
  }
});

test("the file store leaves a file with nothing to drop exactly as it was, and a corrupt one is refused — never rewritten around the hole", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ship-read-audit-"));
  const store = new FileReadAuditStore(dir);
  const file = join(dir, "read-audit.jsonl");
  await store.record(entry({ runId: "run-a" }));
  await store.record(entry({ runId: "run-b", at: at(1000) }));
  const before = await readFile(file, "utf8");
  assert.equal(await store.prune(new Date(T0 - 90 * DAY)), 0, "nothing past the window");
  assert.equal(await readFile(file, "utf8"), before, "not a byte was rewritten");

  // Someone edited the file: a broken line with a whole record after it.
  const lines = before.split("\n");
  await writeFile(file, [lines[0], "{not json", ...lines.slice(1)].join("\n"));
  const corrupt = await readFile(file, "utf8");
  await assert.rejects(store.prune(new Date(T0 + 365 * DAY)), /corrupt at line 2/);
  assert.equal(await readFile(file, "utf8"), corrupt, "the corrupt file is left as it was found");
});

test("the file store: a prune that writes also clears a torn tail, and loses no row to an append racing it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ship-read-audit-"));
  const store = new FileReadAuditStore(dir);
  const file = join(dir, "read-audit.jsonl");
  await store.record(entry({ runId: "run-old", at: at(-91 * DAY) }));
  await store.record(entry({ runId: "run-b", at: at(1000) }));
  // A process killed mid-append leaves a partial final line.
  await appendFile(file, '{"tokenId":"TORN-FRAGMENT');
  assert.equal(await store.prune(new Date(T0 - 90 * DAY)), 1);
  assert.deepEqual((await store.recent()).map((r) => r.runId), ["run-b"]);
  const raw = await readFile(file, "utf8");
  assert.ok(!raw.includes("TORN-FRAGMENT"), "the fragment went with the rewrite, as the next append would have taken it");
  assert.equal(raw.split("\n").filter((l) => l !== "").length, 1, "one whole line, newline-terminated");

  // Appends and a rewriting prune started together: every row survives,
  // because both run under one lock. Without it the rewrite's rename could
  // land a file written before one of the appends (opened on the old inode,
  // written after the rename). Each round seeds an expired row so the prune
  // really rewrites, then races ten appends against it.
  const racing = new FileReadAuditStore(await mkdtemp(join(tmpdir(), "ship-read-audit-")));
  for (let round = 0; round < 20; round++) {
    await racing.record(entry({ runId: `run-expired-${round}`, at: at(-91 * DAY) }));
    const writes: Promise<unknown>[] = [racing.prune(new Date(T0 - 90 * DAY))];
    for (let i = 0; i < 10; i++) writes.push(racing.record(entry({ runId: `run-${round}-${i}`, at: at(i) })));
    await Promise.all(writes);
  }
  const kept = (await racing.recent(1_000)).map((r) => r.runId);
  assert.equal(kept.length, 200, "every append survived every rewrite");
  assert.equal(new Set(kept).size, 200, "and none was duplicated");
  assert.ok(!kept.some((id) => id.startsWith("run-expired-")), "while every expired row went");
});

test("the Nucleus store prunes with ONE DELETE, the cutoff as its only parameter, and answers with the affected-row count", async () => {
  const nucleus = nucleusPool();
  await nucleus.store.record(entry({ runId: "run-old", at: at(-91 * DAY) }));
  await nucleus.store.record(entry({ runId: "run-90d", at: at(-90 * DAY) }));
  await nucleus.store.record(entry({ runId: "run-now", at: at(0) }));
  const cutoff = new Date(T0 - 90 * DAY);
  assert.equal(await nucleus.store.prune(cutoff), 1, "the count is the statement's own");
  assert.deepEqual(nucleus.rows().map((r) => r.run_id), ["run-90d", "run-now"], "strictly older rows go; the boundary row stays");
  const deletes = nucleus.calls.filter((c) => /^DELETE FROM ship_read_audit/.test(c.sql));
  assert.deepEqual(deletes, [{ sql: "DELETE FROM ship_read_audit WHERE at < $1", params: [cutoff.toISOString()] }]);
  assert.equal(await nucleus.store.prune(cutoff), 0, "nothing left to drop is a plain zero, not an error");
});

test("on PostgreSQL the store indexes `at` once per process; the Nucleus dialect is left alone; and a store that cannot build the index still records", async () => {
  const postgres = nucleusPool({ dialect: "postgres" });
  await postgres.store.record(entry());
  await postgres.store.record(entry({ runId: "run-2" }));
  await postgres.store.recent(5);
  assert.equal(postgres.sql.filter((s) => s === "CREATE INDEX IF NOT EXISTS idx_ship_read_audit_at ON ship_read_audit (at)").length, 1, "once, however many reads follow");

  const nucleus = nucleusPool();
  await nucleus.store.record(entry());
  assert.ok(!nucleus.sql.some((s) => /^CREATE INDEX/i.test(s)), "no index statement on a dialect whose index support is unproven");

  const refused = nucleusPool({ dialect: "postgres", indexFails: true });
  await refused.store.record(entry({ runId: "still-recorded" }));
  assert.deepEqual(refused.rows().map((r) => r.run_id), ["still-recorded"], "a missing index is an optimisation lost, never a row");
});

test("SHIP_READ_AUDIT_RETENTION_DAYS: 90 unless set, whole days, 1 at the least and 3650 at the most; anything else is the default", () => {
  assert.equal(readAuditRetentionDays({}), READ_AUDIT_RETENTION_DAYS_DEFAULT);
  assert.equal(READ_AUDIT_RETENTION_DAYS_DEFAULT, 90);
  assert.equal(readAuditRetentionDays({ SHIP_READ_AUDIT_RETENTION_DAYS: "" }), 90, "empty is unset");
  assert.equal(readAuditRetentionDays({ SHIP_READ_AUDIT_RETENTION_DAYS: "30" }), 30);
  assert.equal(readAuditRetentionDays({ SHIP_READ_AUDIT_RETENTION_DAYS: "1" }), READ_AUDIT_RETENTION_DAYS_MIN);
  assert.equal(readAuditRetentionDays({ SHIP_READ_AUDIT_RETENTION_DAYS: "3650" }), READ_AUDIT_RETENTION_DAYS_MAX);
  assert.equal(readAuditRetentionDays({ SHIP_READ_AUDIT_RETENTION_DAYS: "99999" }), 3650, "above the ceiling clamps down to it");
  assert.equal(readAuditRetentionDays({ SHIP_READ_AUDIT_RETENTION_DAYS: "2.9" }), 2, "whole days");
  assert.equal(readAuditRetentionDays({ SHIP_READ_AUDIT_RETENTION_DAYS: "0" }), 90, "zero would mean 'keep nothing'; it is the default, not that");
  assert.equal(readAuditRetentionDays({ SHIP_READ_AUDIT_RETENTION_DAYS: "-5" }), 90);
  assert.equal(readAuditRetentionDays({ SHIP_READ_AUDIT_RETENTION_DAYS: "abc" }), 90);
  assert.equal(readAuditRetentionDays({ SHIP_READ_AUDIT_RETENTION_DAYS: "Infinity" }), 90);
  assert.equal(readAuditCutoff(T0, 90).toISOString(), at(-90 * DAY), "the cutoff is now less the window");
});

test("the sweep prunes when due, reports the count, and stays quiet for a day; a failing prune is one log line, never a thrown error, and the day still stands", async () => {
  const lines: string[] = [];
  const store = new MemoryReadAuditStore();
  await store.record(entry({ runId: "run-old", at: at(-91 * DAY) }));
  await store.record(entry({ runId: "run-new", at: at(0) }));
  const sweep = (now: number) => sweepReadAuditRetention(store, { now: () => now, log: (l) => lines.push(l) });

  assert.deepEqual(await sweep(T0), { ran: true, dropped: 1 }, "due on the first read of the process");
  assert.deepEqual(await store.recent(), [entry({ runId: "run-new" })]);
  assert.deepEqual(await sweep(T0 + 60_000), { ran: false }, "a minute later, inside the day, nothing runs");
  assert.equal(await sweep(T0 + READ_AUDIT_PRUNE_INTERVAL_MS - 1).then((r) => r.ran), false, "nor one millisecond early");
  assert.deepEqual(await sweep(T0 + READ_AUDIT_PRUNE_INTERVAL_MS), { ran: true, dropped: 0 }, "a day later it runs again and finds nothing");
  assert.deepEqual(lines, ["[read-audit] pruned 1 row(s) older than 90 day(s)"], "a line for a prune that dropped rows, none for one that dropped nothing");

  const failing = { prune: async (): Promise<number> => { throw new Error("disk full"); } };
  assert.deepEqual(await sweepReadAuditRetention(failing, { now: () => T0, log: (l) => lines.push(l) }), { ran: true, failed: "disk full" });
  assert.deepEqual(await sweepReadAuditRetention(failing, { now: () => T0 + 1 }), { ran: false }, "a store that cannot be pruned is not asked again on the next read");
  assert.equal(lines.at(-1), "[read-audit] prune failed (rows kept; retried in a day): disk full");
});

test("the window comes from the environment, and the sweep hands the store the cutoff that window implies", async () => {
  const cutoffs: Date[] = [];
  const seen = { prune: async (before: Date): Promise<number> => { cutoffs.push(before); return 0; } };
  for (const [env, days] of [[{}, 90], [{ SHIP_READ_AUDIT_RETENTION_DAYS: "30" }, 30], [{ SHIP_READ_AUDIT_RETENTION_DAYS: "junk" }, 90]] as const) {
    await sweepReadAuditRetention(seen, { env, now: () => T0, intervalMs: 0 });
    assert.equal(cutoffs.at(-1)!.toISOString(), at(-days * DAY), JSON.stringify(env));
  }
  // The throttle is per store: a second process's store is due on its own first read.
  const other = { prune: async (): Promise<number> => 0 };
  assert.equal((await sweepReadAuditRetention(other, { now: () => T0 })).ran, true);

  // A clock that cannot be read is not a prune that is due, and leaves the throttle alone.
  let asked = 0;
  const unreadable = { prune: async (): Promise<number> => { asked += 1; return 0; } };
  assert.deepEqual(await sweepReadAuditRetention(unreadable, { now: () => Number.NaN }), { ran: false });
  assert.equal(asked, 0, "the store was not asked");
  assert.equal((await sweepReadAuditRetention(unreadable, { now: () => T0 })).ran, true, "the store is still due on a clock that can be read");
  assert.equal(asked, 1);
});
