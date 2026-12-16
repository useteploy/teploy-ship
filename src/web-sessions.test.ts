import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileWebSessionStore, MemoryWebSessionStore, NucleusWebSessionStore, WEB_SESSION_COLUMNS, hashSessionId, looksLikeSessionId } from "./web-sessions.js";
import type { WebSessionStore } from "./web-sessions.js";
import { NucleusPgwire } from "./nucleus-pgwire.js";
import type { PoolLike } from "./nucleus-pgwire.js";

const T0 = new Date("2026-12-15T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const at = (ms: number): Date => new Date(T0.getTime() + ms);

const stores: Array<[string, () => WebSessionStore]> = [
  ["memory", () => new MemoryWebSessionStore()],
  ["file", () => new FileWebSessionStore(mkdtempSync(join(tmpdir(), "ship-web-sessions-")))],
];

for (const [name, make] of stores) {
  test(`${name}: a created session verifies until its absolute expiry, and not after`, async () => {
    const store = make();
    const { sid, session } = await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 3600 }, T0);
    assert.ok(looksLikeSessionId(sid));
    assert.equal(session.hash, hashSessionId(sid));
    assert.equal((await store.verify(sid, at(HOUR - 1)))?.user, "ada");
    assert.equal(await store.verify(sid, at(HOUR)), null, "dead at the absolute expiry");
  });

  test(`${name}: revoke ends one session; others of the same user live on`, async () => {
    const store = make();
    const a = await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 3600 }, T0);
    const b = await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 3600 }, T0);
    await store.revoke(a.sid, at(1));
    assert.equal(await store.verify(a.sid, at(2)), null);
    assert.equal((await store.verify(b.sid, at(2)))?.user, "ada");
    await store.revoke(a.sid, at(3)); // idempotent
    await store.revoke("not-a-session-id", at(3)); // unknown shape: no-op
  });

  test(`${name}: revokeUser ends every session of that user except the one kept`, async () => {
    const store = make();
    const keep = await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 3600 }, T0);
    const other = await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 3600 }, T0);
    const bob = await store.create({ user: "bob", kind: "pw", lifetimeSeconds: 3600 }, T0);
    assert.equal(await store.revokeUser("ada", { exceptSid: keep.sid, now: at(1) }), 1);
    assert.ok(await store.verify(keep.sid, at(2)));
    assert.equal(await store.verify(other.sid, at(2)), null);
    assert.ok(await store.verify(bob.sid, at(2)), "another user is untouched");
    assert.equal(await store.revokeUser("ada", { now: at(3) }), 1, "then the kept one too");
    assert.equal(await store.verify(keep.sid, at(4)), null);
  });

  test(`${name}: an id the store never issued, or of the wrong shape, verifies as nobody`, async () => {
    const store = make();
    await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 3600 }, T0);
    assert.equal(await store.verify("AAAAAAAAAAAAAAAAAAAAAA", at(1)), null);
    assert.equal(await store.verify("", at(1)), null);
    assert.equal(await store.verify("x".repeat(200), at(1)), null);
  });

  test(`${name}: prune drops rows past their absolute expiry`, async () => {
    const store = make();
    const old = await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 60 }, T0);
    const live = await store.create({ user: "ada", kind: "sso", lifetimeSeconds: 3600 }, T0);
    assert.equal(await store.prune(at(2 * 60 * 1000)), 1);
    assert.equal(await store.verify(old.sid, at(0)), null, "gone, even at a time it would have been live");
    assert.equal((await store.verify(live.sid, at(1)))?.kind, "sso");
  });
}

test("file: only the hash of a session id is written, mode 0600", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ship-web-sessions-"));
  const store = new FileWebSessionStore(dir);
  const { sid } = await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 3600 }, T0);
  const path = join(dir, "web-sessions.json");
  const raw = readFileSync(path, "utf8");
  assert.ok(!raw.includes(sid), "the plaintext id is not on disk");
  assert.ok(raw.includes(hashSessionId(sid)));
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

// ── Nucleus / PostgreSQL: through the real adapter, over a pool that answers only what this store asks ──

/**
 * Same shape as api-tokens.test.ts's fake: a pool with one table, answering
 * exactly the statements NucleusWebSessionStore issues and refusing anything
 * else, so a statement added to the store without a test fails here. It keeps
 * PostgreSQL's rule for a NULL: `revoked_at = ''` matches nothing that is
 * NULL, `revoked_at IS NULL` matches it. The live engine was exercised
 * separately (2026-12-15, throwaway PostgreSQL 16): this pins the shapes.
 */
function nucleusRig(dialect: "nucleus" | "postgres" = "nucleus"): { store: NucleusWebSessionStore; rows: () => Array<Record<string, unknown>>; sql: () => string[]; plant: (row: Record<string, unknown>) => void; insert: (row: Record<string, unknown>) => Promise<void> } {
  const rows: Array<Record<string, unknown>> = [];
  const statements: string[] = [];
  let unique = false;
  const notYetRevoked = (row: Record<string, unknown>): boolean => row.revoked_at === "" || row.revoked_at === null || row.revoked_at === undefined;
  const update = (which: Array<Record<string, unknown>>, at: unknown): number => {
    let n = 0;
    for (const row of which) {
      if (!notYetRevoked(row)) continue;
      row.revoked_at = at;
      n += 1;
    }
    return n;
  };
  const pool: PoolLike = {
    async query(statement: string, params: unknown[] = []) {
      statements.push(statement);
      const result = (affected: number, found: Array<Record<string, unknown>> = []) => ({ rows: found.map((r) => ({ ...r })), rowCount: affected });
      if (/^CREATE TABLE IF NOT EXISTS ship_web_sessions \(/.test(statement)) return result(0);
      if (statement === "CREATE UNIQUE INDEX IF NOT EXISTS idx_ship_web_sessions_hash ON ship_web_sessions (session_hash)") {
        if (new Set(rows.map((r) => r.session_hash)).size !== rows.length) throw new Error("could not create unique index: duplicate key");
        unique = true;
        return result(0);
      }
      if (/^INSERT INTO ship_web_sessions \(session_hash, username, kind, created_at, expires_at, revoked_at\) VALUES \(\$1, \$2, \$3, \$4, \$5, \$6\)$/.test(statement)) {
        if (unique && rows.some((r) => r.session_hash === params[0])) throw new Error("duplicate key value violates unique constraint");
        rows.push(Object.fromEntries(WEB_SESSION_COLUMNS.map((column, i) => [column, params[i]])));
        return result(1);
      }
      if (/^SELECT session_hash, username, kind, created_at, expires_at, revoked_at FROM ship_web_sessions WHERE session_hash = \$1$/.test(statement)) {
        const found = rows.filter((r) => r.session_hash === params[0]);
        return result(found.length, found);
      }
      if (/^UPDATE ship_web_sessions SET revoked_at = \$1 WHERE session_hash = \$2 AND \(revoked_at = \$3 OR revoked_at IS NULL\)$/.test(statement)) {
        return result(update(rows.filter((r) => r.session_hash === params[1]), params[0]));
      }
      if (/^UPDATE ship_web_sessions SET revoked_at = \$1 WHERE username = \$2 AND \(revoked_at = \$3 OR revoked_at IS NULL\)$/.test(statement)) {
        return result(update(rows.filter((r) => r.username === params[1]), params[0]));
      }
      if (/^UPDATE ship_web_sessions SET revoked_at = \$1 WHERE username = \$2 AND session_hash <> \$3 AND \(revoked_at = \$4 OR revoked_at IS NULL\)$/.test(statement)) {
        return result(update(rows.filter((r) => r.username === params[1] && r.session_hash !== params[2]), params[0]));
      }
      if (/^DELETE FROM ship_web_sessions WHERE expires_at < \$1$/.test(statement)) {
        const gone = rows.filter((r) => String(r.expires_at) < String(params[0]));
        for (const row of gone) rows.splice(rows.indexOf(row), 1);
        return result(gone.length);
      }
      throw new Error(`fake pool cannot answer: ${statement}`);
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
    store: new NucleusWebSessionStore(new NucleusPgwire("postgres://fake", "web-sessions-test", { pool, dialect })),
    rows: () => rows,
    sql: () => statements,
    plant: (row) => rows.push(row),
    insert: (row) => pool.query(`INSERT INTO ship_web_sessions (${WEB_SESSION_COLUMNS.join(", ")}) VALUES ($1, $2, $3, $4, $5, $6)`, WEB_SESSION_COLUMNS.map((c) => row[c])).then(() => undefined),
  };
}

test("nucleus: create, verify, revoke, revokeUser and prune run on one table this store creates, with no ALTER and no plaintext id in SQL", async () => {
  const rig = nucleusRig();
  const { store } = rig;
  const a = await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 3600 }, T0);
  const b = await store.create({ user: "ada", kind: "sso", lifetimeSeconds: 3600 }, T0);
  assert.equal((await store.verify(a.sid, at(HOUR - 1)))?.kind, "pw");
  assert.equal(await store.revokeUser("ada", { exceptSid: a.sid, now: at(1) }), 1);
  assert.equal(await store.verify(b.sid, at(2)), null);
  assert.equal((await store.verify(a.sid, at(2)))?.kind, "pw");
  await store.revoke(a.sid, at(3));
  assert.equal(await store.verify(a.sid, at(4)), null);
  assert.equal(await store.prune(at(HOUR + 1)), 2);

  const sql = rig.sql();
  assert.equal(sql.filter((s) => /^CREATE TABLE IF NOT EXISTS ship_web_sessions/.test(s)).length, 1, "ensured once per process, then reused");
  assert.doesNotMatch(sql.join("\n"), /ALTER|DROP/i, "a NEW table, per the house rule: Nucleus cannot ALTER-ADD a column to a populated one");
  // Only the SHA-256 of an id ever reaches SQL: a dump of the statement log is no session list.
  for (const statement of sql) assert.equal(statement.includes(a.sid), false);
  assert.ok(rig.rows().every((row) => row.session_hash === hashSessionId(String(row.session_hash)) || /^[0-9a-f]{64}$/.test(String(row.session_hash))));
});

test("nucleus: a row whose revoked_at is NULL — left by anything but this store — is live, and is revoked by the write", async () => {
  const rig = nucleusRig();
  const { store } = rig;
  await store.create({ user: "warmup", kind: "pw", lifetimeSeconds: 3600 }, T0); // brings the table into being
  const sid = "AAAAAAAAAAAAAAAAAAAAAA";
  rig.plant({ session_hash: hashSessionId(sid), username: "legacy", kind: "pw", created_at: T0.toISOString(), expires_at: at(HOUR).toISOString(), revoked_at: null });
  assert.equal((await store.verify(sid, at(1)))?.user, "legacy", "NULL is not a revocation");
  await store.revoke(sid, at(2));
  assert.equal(await store.verify(sid, at(3)), null);
  assert.equal(await store.revoke(sid, at(4)), undefined, "idempotent");
  assert.equal(await store.revokeUser("legacy", { now: at(5) }), 0, "nothing left to revoke, and the count says so");
});

test("review: on PostgreSQL the store keeps one row per session hash — a unique index, created once", async () => {
  const rig = nucleusRig("postgres");
  const { store } = rig;
  const a = await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 3600 }, T0);
  await store.create({ user: "ada", kind: "pw", lifetimeSeconds: 3600 }, T0);
  assert.equal(rig.sql().filter((s) => /^CREATE UNIQUE INDEX IF NOT EXISTS idx_ship_web_sessions_hash ON ship_web_sessions \(session_hash\)$/.test(s)).length, 1);
  // A second row for a live session's hash is refused by the store itself.
  const [row] = rig.rows();
  await assert.rejects(
    () => rig.insert({ ...row!, username: "mallory" }),
    /unique/,
  );
  assert.equal((await store.verify(a.sid, at(1)))?.user, "ada");
});

test("review: a PostgreSQL table that already holds a duplicate hash fails closed rather than serving", async () => {
  const rig = nucleusRig("postgres");
  const sid = "AAAAAAAAAAAAAAAAAAAAAA";
  const row = { session_hash: hashSessionId(sid), username: "ada", kind: "pw", created_at: T0.toISOString(), expires_at: at(HOUR).toISOString(), revoked_at: "" };
  rig.plant(row);
  rig.plant({ ...row, username: "mallory" });
  await assert.rejects(() => rig.store.verify(sid, at(1)), /unique index/);
});
