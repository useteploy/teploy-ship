#!/usr/bin/env node
// The scoped-token store and the read audit against a REAL PostgreSQL (or
// Nucleus) engine. The unit suites run these stores over a stand-in with the
// engine's verified column semantics; this runs them over the engine. Found
// the NULL `revoked_at` defect the stand-in could not (independent review,
// lane 1.3a). Needs `pnpm run build` first (it reads dist/).
//
// Run only against an isolated engine, never production's store. Nothing here
// is a worker, model or forge call, and the default run touches only rows
// whose ids carry this check's own prefix, which it removes on the way out:
//
//   SHIP_ISOLATED_CHECK=1 NUCLEUS_URL=postgres://ship@127.0.0.1:5432/postgres \
//     node scripts/check-scoped-tokens-pg.mjs            # PostgreSQL (default)
//   SHIP_ISOLATED_CHECK=1 NUCLEUS_URL=… node scripts/check-scoped-tokens-pg.mjs nucleus
//
// The migration proof is the one destructive part — it drops and rebuilds
// ship_api_tokens and ship_read_audit — so it takes a throwaway engine and an
// explicit word:
//
//   SHIP_ISOLATED_CHECK=1 NUCLEUS_URL=… node scripts/check-scoped-tokens-pg.mjs postgres rebuild
//
// A PostgreSQL engine needs the pgvector extension (the image Ship deploys
// with, pgvector/pgvector) because the runtime's own boot migration loads it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { NucleusPgwire } from '../dist/nucleus-pgwire.js';
import { NucleusApiTokenStore } from '../dist/api-tokens.js';
import { NucleusReadAuditStore } from '../dist/read-audit.js';
import { migrate } from '../dist/migrations.js';
import { nucleusRuntime } from '../dist/runtime.js';

if (process.env.SHIP_ISOLATED_CHECK !== '1' || !process.env.NUCLEUS_URL) {
  throw new Error('An explicit isolated store URL is required (SHIP_ISOLATED_CHECK=1 and NUCLEUS_URL)');
}
const url = process.env.NUCLEUS_URL;
const dialect = process.argv[2] === 'nucleus' ? 'nucleus' : 'postgres';
const rebuild = process.argv.includes('rebuild');
const prefix = `scoped-proof-${randomUUID().slice(0, 8)}`;
const NOW = new Date('2026-11-30T12:00:00.000Z');
const input = (name, extra = {}) => ({ name: `${prefix}-${name}`, capabilities: ['runs:status'], repos: ['acme/api'], createdBy: 'scoped-tokens-proof', ...extra });
const TOKEN_TABLES = ['ship_api_tokens', 'ship_api_tokens_011', 'ship_read_audit', 'ship_read_audit_012'];

const db = new NucleusPgwire(url, 'scoped-tokens-proof', { dialect });
let runtime;
let proved = [];
try {
  // 1. Boot: a fresh database is migrated and the ledger says so.
  runtime = await nucleusRuntime(url, 'scoped-tokens-proof-boot', { dialect, log: () => {} });
  const ledger = (await db.query('SELECT id FROM ship_migrations')).map((r) => String(r.id));
  assert.ok(ledger.includes('011-ship-api-tokens'), `ledger has 011: ${ledger.join(',')}`);
  assert.ok(ledger.includes('012-ship-read-audit'), `ledger has 012: ${ledger.join(',')}`);
  proved.push('boot migration records 011 + 012');

  // 2. The token store, end to end on the engine.
  const tokens = runtime.apiTokens;
  const minted = await tokens.create(input('live', { expiresAt: '2026-12-01T00:00:00.000Z' }), NOW);
  assert.match(minted.plaintext, /^tps_[A-Za-z0-9_-]{43}$/);
  const live = await tokens.verify(minted.plaintext, NOW);
  assert.equal(live?.id, minted.token.id);
  assert.deepEqual(live?.repos, ['acme/api']);
  assert.deepEqual(live?.capabilities, ['runs:status']);
  assert.equal(await tokens.verify(minted.plaintext, new Date('2026-12-01T00:00:00.000Z')), null, 'expired at the instant');
  await tokens.touch(minted.token.id, NOW);
  assert.equal((await tokens.get(minted.token.id))?.lastUsedAt, NOW.toISOString(), 'last used is written');
  const first = await tokens.revoke(minted.token.id, NOW);
  const second = await tokens.revoke(minted.token.id, new Date(NOW.getTime() + 5000));
  assert.equal(first?.revokedAt, NOW.toISOString());
  assert.equal(second?.revokedAt, NOW.toISOString(), 'the first revocation stands');
  assert.equal(await tokens.verify(minted.plaintext, NOW), null, 'revoked');
  assert.equal(await tokens.revoke(`${prefix}-nope`), null, 'an unknown id is not-found, not an error');
  assert.doesNotMatch(JSON.stringify(await tokens.list()), /hash/i, 'no listing carries the hash');
  proved.push('token mint, verify, expiry, last-used, revoke (idempotent)');

  // 3. A row whose revoked_at is NULL (written by anything but this store):
  //    live, revocable, and dead afterwards. The review found the UPDATE keyed
  //    on '' alone, which a NULL never equals.
  const nullRow = await tokens.create(input('null-row'), NOW);
  await db.query('UPDATE ship_api_tokens SET revoked_at = NULL WHERE token_id = $1', [nullRow.token.id]);
  assert.ok(await tokens.verify(nullRow.plaintext, NOW) !== null, 'NULL reads as not-revoked');
  assert.equal((await tokens.revoke(nullRow.token.id, NOW))?.revokedAt, NOW.toISOString(), 'and revoke() revokes it');
  assert.equal(await tokens.verify(nullRow.plaintext, NOW), null, 'so it authenticates nobody after');
  proved.push('revoke of a NULL revoked_at');

  // 4. Concurrent revoke and verify: the verdict afterwards is revoked, never live.
  const raced = await tokens.create(input('race'), NOW);
  await Promise.all([tokens.revoke(raced.token.id, NOW), tokens.verify(raced.plaintext, NOW), tokens.revoke(raced.token.id, new Date(NOW.getTime() + 1))]);
  assert.equal(await tokens.verify(raced.plaintext, NOW), null);
  proved.push('concurrent revoke + verify');

  // 5. The read audit: newest first, bounded, one row per read.
  const audit = runtime.readAudit;
  const proofIds = (await tokens.list()).filter((t) => t.name.startsWith(prefix)).map((t) => t.id);
  for (const [index, id] of proofIds.entries()) {
    await audit.record({ tokenId: id, runId: `${prefix}-run-${index}`, view: index % 2 === 0 ? 'status' : 'content', at: new Date(NOW.getTime() + index).toISOString() });
  }
  const mine = (await audit.recent(1000)).filter((row) => proofIds.includes(row.tokenId));
  assert.equal(mine.length, proofIds.length, 'one row per recorded read');
  assert.ok(mine.every((row) => row.runId.startsWith(`${prefix}-run-`)), 'each names its run');
  for (let i = 1; i < mine.length; i++) assert.ok(mine[i - 1].at >= mine[i].at, 'newest first');
  assert.equal((await audit.recent(1)).length, 1, 'bounded');
  proved.push('read audit (one row per read, newest first, bounded)');

  // 5b. Retention: one DELETE takes the rows older than the cutoff and
  //     nothing else, and the affected-row count is the answer. (On the
  //     postgres dialect the first write above also built the index on `at`;
  //     a store that could not build one still records, by design.)
  const EXPIRED = `${prefix}-run-expired`;
  await audit.record({ tokenId: proofIds[0], runId: EXPIRED, view: 'status', at: new Date(NOW.getTime() - 91 * 86_400_000).toISOString() });
  assert.equal(await audit.prune(new Date(NOW.getTime() - 90 * 86_400_000)), 1, 'exactly the expired row');
  const afterPrune = (await audit.recent(1000)).filter((row) => proofIds.includes(row.tokenId));
  assert.equal(afterPrune.length, proofIds.length, 'every row inside the window stays');
  assert.ok(!afterPrune.some((row) => row.runId === EXPIRED), 'the expired row is gone');
  assert.equal(await audit.prune(new Date(NOW.getTime() - 90 * 86_400_000)), 0, 'nothing left to drop is a plain zero');
  proved.push('read audit retention (one DELETE, the expired row only, the count)');
  await runtime.close();
  runtime = undefined;

  // 6. Only on a throwaway engine, by explicit request: migrations 011 and
  //    012 on a behind-shape table — rename-aside, empty rebuild, old rows kept.
  if (rebuild) {
    for (const table of TOKEN_TABLES) await db.query(`DROP TABLE IF EXISTS ${table}`);
    await db.query('DELETE FROM ship_migrations WHERE id IN ($1, $2)', ['011-ship-api-tokens', '012-ship-read-audit']);
    await db.query('CREATE TABLE ship_api_tokens (token_id TEXT, name TEXT, token_hash TEXT)');
    await db.query('INSERT INTO ship_api_tokens (token_id, name, token_hash) VALUES ($1, $2, $3)', [`${prefix}-old`, `${prefix}-old`, 'not-a-hash']);
    await db.query('CREATE TABLE ship_read_audit (token_id TEXT, run_id TEXT)');
    const done = await migrate(db, () => {});
    assert.deepEqual(done, ['011-ship-api-tokens', '012-ship-read-audit']);
    assert.equal((await db.query('SELECT token_id FROM ship_api_tokens')).length, 0, 'rebuilt empty');
    const aside = (await db.query('SELECT token_id FROM ship_api_tokens_011')).map((r) => String(r.token_id));
    assert.deepEqual(aside, [`${prefix}-old`], 'the old row survives aside');
    const rebuilt = new NucleusApiTokenStore(db);
    const again = await rebuilt.create(input('rebuilt'), NOW);
    assert.ok(await rebuilt.verify(again.plaintext, NOW) !== null, 'the store works on the rebuilt table');
    const rebuiltAudit = new NucleusReadAuditStore(db);
    await rebuiltAudit.record({ tokenId: again.token.id, runId: `${prefix}-run`, view: 'status', at: NOW.toISOString() });
    assert.equal((await rebuiltAudit.recent()).length, 1);
    proved.push('migrations 011 + 012 rebuild a behind-shape table and keep the old rows aside');
  }
  console.log(`Passed (${dialect}): ${proved.join('; ')}.`);
} finally {
  if (runtime !== undefined) await runtime.close().catch(() => {});
  // Remove only what this check wrote. The tables stay as they are: a store
  // that had tokens before still has them.
  await db.query('DELETE FROM ship_read_audit WHERE run_id LIKE $1', [`${prefix}%`]).catch(() => {});
  await db.query('DELETE FROM ship_api_tokens WHERE name LIKE $1', [`${prefix}%`]).catch(() => {});
  await db.close().catch(() => {});
}
