import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  API_TOKEN_COLUMNS,
  FileApiTokenStore,
  MemoryApiTokenStore,
  NucleusApiTokenStore,
  TOKEN_CAPABILITIES,
  TOKEN_PREFIX,
  buildApiToken,
  hashApiToken,
  looksLikeApiToken,
  normalizeCapabilities,
  normalizeRepoAllowlist,
  normalizeTokenName,
  tokenAllowsRepo,
  tokenMay,
} from "./api-tokens.js";
import type { ApiTokenStore, NewApiToken, TokenCapability } from "./api-tokens.js";
import { NucleusPgwire } from "./nucleus-pgwire.js";
import type { PoolLike, QueryResultLike } from "./nucleus-pgwire.js";
import { fileRuntime, nucleusRuntime } from "./runtime.js";

const NOW = new Date("2026-11-30T12:00:00Z");

function input(overrides: Partial<NewApiToken> = {}): NewApiToken {
  return { name: "ci-status", capabilities: ["runs:status"], repos: ["acme/api"], createdBy: "tyler", ...overrides };
}

/** Every backend a deployment can run, behind one interface. */
async function stores(): Promise<Array<{ name: string; store: ApiTokenStore }>> {
  const dir = await mkdtemp(join(tmpdir(), "ship-api-tokens-"));
  return [
    { name: "memory", store: new MemoryApiTokenStore() },
    { name: "file", store: new FileApiTokenStore(dir) },
    { name: "nucleus", store: nucleusPool().store },
  ];
}

// ── Minting and shape ────────────────────────────────────────────────────

test("a minted token carries the family prefix, and the store keeps only its hash", () => {
  const minted = buildApiToken(input(), NOW);
  assert.ok(minted.plaintext.startsWith(TOKEN_PREFIX), "the prefix is how a bearer is told apart without a store read");
  assert.ok(looksLikeApiToken(minted.plaintext));
  assert.equal(minted.plaintext.length, TOKEN_PREFIX.length + 43, "32 bytes, base64url, unpadded");
  assert.match(minted.hash, /^[0-9a-f]{64}$/);
  assert.equal(minted.hash, hashApiToken(minted.plaintext), "the hash is sha256 of the plaintext, nothing salted or reversible");
  assert.notEqual(minted.hash, minted.plaintext);
  assert.equal(buildApiToken(input(), NOW).plaintext === minted.plaintext, false, "two mints are two tokens");
  assert.match(minted.token.id, /^[0-9a-f]{16}$/, "the id is public, short and not the hash");
});

test("looksLikeApiToken refuses everything that is not a scoped token, so no other bearer reaches the store", () => {
  assert.equal(looksLikeApiToken(`${TOKEN_PREFIX}${"a".repeat(43)}`), true);
  for (const bad of ["", "tpd_x", `${TOKEN_PREFIX}short`, `${TOKEN_PREFIX}${"a".repeat(44)}`, `${TOKEN_PREFIX}${"a".repeat(42)}=`, `x${TOKEN_PREFIX}${"a".repeat(43)}`, ` ${TOKEN_PREFIX}${"a".repeat(43)}`, TOKEN_PREFIX + "a".repeat(20) + ".sig"]) {
    assert.equal(looksLikeApiToken(bad), false, JSON.stringify(bad));
  }
});

// ── Validation: the one policy every entry point shares ──────────────────

test("a token needs a name, and it cannot carry control characters", () => {
  assert.equal(normalizeTokenName("  ci-status  "), "ci-status");
  assert.throws(() => normalizeTokenName("   "), /name is required/i);
  assert.throws(() => normalizeTokenName("x".repeat(81)), /80/);
  assert.throws(() => normalizeTokenName("ci\nstatus"), /name/i);
  assert.equal(normalizeTokenName("x".repeat(80)).length, 80);
});

test("capabilities are a non-empty subset, and runs:content always implies runs:status", () => {
  assert.deepEqual(normalizeCapabilities(["runs:status"]), ["runs:status"]);
  assert.deepEqual(normalizeCapabilities(["runs:content"]), ["runs:status", "runs:content"], "content without status is widened to both: it is the same grant");
  assert.deepEqual(normalizeCapabilities(["runs:content", "runs:status", "runs:status"]), ["runs:status", "runs:content"], "stable order, deduplicated");
  assert.throws(() => normalizeCapabilities([]), /at least one/i, "an empty set is not a narrower token, it is no token");
  assert.throws(() => normalizeCapabilities(["runs:write"]), /runs:write/, "unknown capabilities are refused by name, never dropped silently");
  assert.throws(() => normalizeCapabilities(["admin"]), /admin/);
  for (const capability of TOKEN_CAPABILITIES) assert.ok(["runs:status", "runs:content"].includes(capability));
});

test("the repo allowlist is required, non-empty, and every entry reduces to an exact owner/name", () => {
  assert.deepEqual(normalizeRepoAllowlist(["https://github.com/Acme/API.git", "acme/api", "Acme/Api/"]), ["acme/api"], "URL, slug and case spell one repository, once");
  assert.deepEqual(normalizeRepoAllowlist(["http://100.108.123.49:49152/Tyler/teploy-ship", "git@git.example.com:tyler/other"]), ["tyler/other", "tyler/teploy-ship"], "sorted, so two spellings of one allowlist are one record");
  assert.throws(() => normalizeRepoAllowlist([]), /at least one/i);
  assert.throws(() => normalizeRepoAllowlist([""]), /at least one/i);
  assert.throws(() => normalizeRepoAllowlist(["api"]), /"api"/, "an ownerless name is not an exact repository");
  assert.throws(() => normalizeRepoAllowlist(["acme/api", "not a repo at all"]), /not a repo at all/);
});

test("an expiry is optional, but one that is given has to be a future instant", () => {
  assert.equal(buildApiToken(input(), NOW).token.expiresAt, "", "absent means never");
  assert.equal(buildApiToken(input({ expiresAt: "" }), NOW).token.expiresAt, "");
  assert.equal(buildApiToken(input({ expiresAt: "2027-01-01T00:00:00.000Z" }), NOW).token.expiresAt, "2027-01-01T00:00:00.000Z");
  assert.throws(() => buildApiToken(input({ expiresAt: "2026-11-01T00:00:00.000Z" }), NOW), /already in the past|expired/i);
  assert.throws(() => buildApiToken(input({ expiresAt: "next tuesday" }), NOW), /expiry/i);
});

test("the grant answers exactly two questions, both closed by default", () => {
  const status = { capabilities: ["runs:status"] as const };
  const content = { capabilities: ["runs:status", "runs:content"] as const };
  assert.equal(tokenMay(status, "runs:status"), true);
  assert.equal(tokenMay(status, "runs:content"), false, "a status-only token never reads content");
  assert.equal(tokenMay(content, "runs:status"), true);
  assert.equal(tokenMay(content, "runs:content"), true);
  assert.equal(tokenMay({ capabilities: [] }, "runs:status"), false);
  // A record holding a capability this build does not know (read back from an older or newer store) grants nothing.
  assert.equal(tokenMay({ capabilities: ["runs:other"] } as unknown as { capabilities: TokenCapability[] }, "runs:status"), false);

  const grant = { repos: ["acme/api"] };
  assert.equal(tokenAllowsRepo(grant, "acme/api"), true);
  assert.equal(tokenAllowsRepo(grant, "acme/other"), false, "exact owner/repo — a sibling is another repository");
  assert.equal(tokenAllowsRepo(grant, "acme"), false, "an owner is not a repository");
  assert.equal(tokenAllowsRepo(grant, "acme/api/sub"), false);
  assert.equal(tokenAllowsRepo(grant, "ACME/API"), true, "compared as the slug every run records");
  assert.equal(tokenAllowsRepo(grant, undefined), false, "a run with no repository is in nobody's allowlist");
  assert.equal(tokenAllowsRepo(grant, ""), false);
  assert.equal(tokenAllowsRepo({ repos: [] }, "acme/api"), false, "an empty allowlist allows nothing, not everything");
});

// ── Every backend ────────────────────────────────────────────────────────

test("a token is shown once at creation and never again: list and get carry no hash, no plaintext", async () => {
  for (const { name, store } of await stores()) {
    const { plaintext, token } = await store.create(input({ capabilities: ["runs:status", "runs:content"], repos: ["acme/api"] }), NOW);
    const everywhere = JSON.stringify([await store.list(), await store.get(token.id)]);
    assert.ok(!everywhere.includes(plaintext), `${name}: the plaintext left the creation response`);
    assert.ok(!everywhere.includes(hashApiToken(plaintext)), `${name}: the hash is not a listing field either`);
    assert.deepEqual(await store.get("no-such-id"), null, name);
  }
});

test("the record reads back as it was written, on every backend", async () => {
  for (const { name, store } of await stores()) {
    const { token } = await store.create(input({ expiresAt: "2027-01-01T00:00:00.000Z" }), NOW);
    const read = (await store.get(token.id))!;
    assert.deepEqual(read, { ...token, lastUsedAt: "" }, name);
    assert.equal(read.name, "ci-status", name);
    assert.equal(read.createdBy, "tyler", name);
    assert.equal(read.revokedAt, "", name);
  }
});

test("verify authenticates the plaintext it minted, and nothing else", async () => {
  for (const { name, store } of await stores()) {
    const { plaintext, token } = await store.create(input(), NOW);
    const live = await store.verify(plaintext, new Date(NOW.getTime() + 1000));
    assert.ok(live !== null, `${name}: the token it minted verifies`);
    assert.equal(live.id, token.id, name);
    assert.equal(live.lastUsedAt, "", `${name}: verify is a read; it does not write the use`);
    assert.equal(await store.verify(`${TOKEN_PREFIX}${"z".repeat(43)}`, NOW), null, `${name}: an unknown token`);
    assert.equal(await store.verify("", NOW), null, `${name}: nothing presented`);
    assert.equal(await store.verify("not-a-token", NOW), null, `${name}: not even the shape`);
    assert.equal(await store.verify(`${plaintext}x`, NOW), null, `${name}: one character off`);
  }
});

test("a revoked token is rejected at once, and revoking twice is harmless", async () => {
  for (const { name, store } of await stores()) {
    const { plaintext, token } = await store.create(input(), NOW);
    assert.ok(await store.verify(plaintext, NOW) !== null, `${name}: live first`);
    const revoked = await store.revoke(token.id, new Date(NOW.getTime() + 60_000));
    assert.equal(revoked?.revokedAt, new Date(NOW.getTime() + 60_000).toISOString(), name);
    assert.equal(await store.verify(plaintext, NOW), null, `${name}: rejected from the moment it is revoked`);
    // Idempotent: a second revoke keeps the FIRST revocation time, which is
    // the one an auditor wants.
    const again = await store.revoke(token.id, new Date(NOW.getTime() + 120_000));
    assert.equal(again?.revokedAt, new Date(NOW.getTime() + 60_000).toISOString(), `${name}: the first revocation stands`);
    assert.equal(await store.revoke("no-such-id", NOW), null, `${name}: an unknown id is not an error, and revokes nothing`);
  }
});

test("an expired token is rejected, and one with no expiry is not", async () => {
  for (const { name, store } of await stores()) {
    const { plaintext, token } = await store.create(input({ expiresAt: "2026-11-30T13:00:00.000Z" }), NOW);
    assert.ok(await store.verify(plaintext, new Date("2026-11-30T12:59:59.000Z")) !== null, `${name}: live until the instant`);
    assert.equal(await store.verify(plaintext, new Date("2026-11-30T13:00:00.000Z")), null, `${name}: expired at the instant, inclusive`);
    assert.equal(token.expiresAt, "2026-11-30T13:00:00.000Z");
    const forever = await store.create(input({ name: "forever" }), NOW);
    assert.ok(await store.verify(forever.plaintext, new Date("2099-01-01T00:00:00Z")) !== null, `${name}: no expiry means no expiry`);
  }
});

test("touch records the last use, and only the last use", async () => {
  for (const { name, store } of await stores()) {
    const { token } = await store.create(input(), NOW);
    await store.touch(token.id, new Date(NOW.getTime() + 5_000));
    assert.equal((await store.get(token.id))?.lastUsedAt, new Date(NOW.getTime() + 5_000).toISOString(), name);
    await store.touch(token.id, new Date(NOW.getTime() + 9_000));
    assert.equal((await store.get(token.id))?.lastUsedAt, new Date(NOW.getTime() + 9_000).toISOString(), `${name}: the latest use wins`);
    // Touching an unknown id writes nothing and throws nothing: a use record
    // is telemetry, never a reason to fail a request.
    await store.touch("no-such-id", NOW);
  }
});

test("list is newest first and never mutates the store", async () => {
  for (const { name, store } of await stores()) {
    await store.create(input({ name: "first" }), new Date(NOW.getTime() - 60_000));
    await store.create(input({ name: "second" }), NOW);
    const names = (await store.list()).filter((t) => t.name === "first" || t.name === "second").map((t) => t.name);
    assert.deepEqual(names, ["second", "first"], name);
    assert.deepEqual((await store.list()).map((t) => t.id), (await store.list()).map((t) => t.id), `${name}: a read is a read`);
  }
});

test("every backend refuses an invalid token at creation, and stores nothing", async () => {
  for (const { name, store } of await stores()) {
    const before = (await store.list()).length;
    await assert.rejects(store.create(input({ repos: [] }), NOW), /at least one/i, `${name}: an empty allowlist`);
    await assert.rejects(store.create(input({ capabilities: [] }), NOW), /at least one/i, `${name}: no capabilities`);
    await assert.rejects(store.create(input({ name: " " }), NOW), /name is required/i, `${name}: no name`);
    assert.equal((await store.list()).length, before, `${name}: nothing was written`);
  }
});

// ── The file store's medium ──────────────────────────────────────────────

test("the file store keeps tokens across processes, and its file holds the hash but never the plaintext", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ship-api-tokens-"));
  const { plaintext, token } = await new FileApiTokenStore(dir).create(input(), NOW);

  // A different instance, standing in for the next request the web process serves.
  const again = new FileApiTokenStore(dir);
  assert.equal((await again.verify(plaintext, NOW))?.id, token.id);

  const raw = await readFile(join(dir, "api-tokens.json"), "utf8");
  assert.ok(raw.includes(hashApiToken(plaintext)), "the hash is what is at rest");
  assert.ok(!raw.includes(plaintext), "the plaintext is not");
  await again.revoke(token.id, NOW);
  assert.equal(await new FileApiTokenStore(dir).verify(plaintext, NOW), null, "a revocation survives the process too");
});

// ── The Nucleus store ────────────────────────────────────────────────────

/**
 * A pgwire pool that answers the statements NucleusApiTokenStore issues, with
 * NUCLEUS's semantics rather than Postgres's, wrapped in the REAL
 * NucleusPgwire so the adapter's `rowCount ?? 0` mapping is on the path under
 * test. Same verified semantics as connect-requests.test.ts's fake: an unknown
 * TABLE raises, an unknown COLUMN in a SELECT projection reads as NULL, and an
 * unknown COLUMN in an UPDATE assignment raises.
 */
function nucleusPool(options: { existing?: { cols: string[]; rows: Record<string, unknown>[] } } = {}) {
  const tables = new Map<string, { cols: string[]; rows: Record<string, unknown>[] }>();
  if (options.existing !== undefined) tables.set("ship_api_tokens", options.existing);
  const sql: string[] = [];

  const table = (name: string) => {
    const found = tables.get(name);
    if (found === undefined) throw new Error(`relation "${name}" does not exist`);
    return found;
  };

  /** `col = $n` terms joined by AND. A column the table lacks reads as NULL, so it matches nothing. */
  const where = (t: { cols: string[] }, clause: string, params: unknown[]) => (row: Record<string, unknown>): boolean =>
    clause.split(/\s+AND\s+/i).every((term) => {
      const m = /^(\w+) = \$(\d+)$/.exec(term.trim());
      if (m === null) throw new Error(`fake pool cannot parse predicate: ${term}`);
      if (!t.cols.includes(m[1]!)) return false;
      return row[m[1]!] === params[Number(m[2]) - 1];
    });

  const run = (text: string, params: unknown[]): QueryResultLike => {
    const statement = text.replace(/\s+/g, " ").trim();
    sql.push(statement);

    const create = /^CREATE TABLE IF NOT EXISTS (\w+) \((.+)\)$/i.exec(statement);
    if (create !== null) {
      if (!tables.has(create[1]!)) {
        tables.set(create[1]!, { cols: [...create[2]!.matchAll(/(\w+) TEXT/g)].map((m) => m[1]!), rows: [] });
      }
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

    const update = /^UPDATE (\w+) SET (.+?) WHERE (.+)$/i.exec(statement);
    if (update !== null) {
      const t = table(update[1]!);
      const sets = [...update[2]!.matchAll(/(\w+) = \$(\d+)/g)];
      for (const s of sets) {
        if (!t.cols.includes(s[1]!)) throw new Error(`column "${s[1]}" of relation "${update[1]}" does not exist`);
      }
      const hit = t.rows.filter(where(t, update[3]!, params));
      for (const row of hit) for (const s of sets) row[s[1]!] = params[Number(s[2]) - 1];
      return { rows: [], rowCount: hit.length };
    }

    const select = /^SELECT ([\w, ]+|\*) FROM (\w+)(?: WHERE (.+))?$/i.exec(statement);
    if (select !== null) {
      const t = table(select[2]!);
      const cols = select[1] === "*" ? [...t.cols] : select[1]!.split(",").map((c) => c.trim());
      const hit = select[3] === undefined ? t.rows : t.rows.filter(where(t, select[3]!, params));
      const rows = hit.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])));
      return { rows, rowCount: rows.length };
    }

    // The migration lock probe nucleusRuntime() issues at boot (migrations.ts):
    // an answer of "not acquired" makes it skip, which is what a fresh store does.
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
    store: new NucleusApiTokenStore(new NucleusPgwire("postgres://fake", "api-tokens-test", { pool })),
    rows: () => tables.get("ship_api_tokens")?.rows ?? [],
    cols: () => tables.get("ship_api_tokens")?.cols ?? [],
    sql,
  };
}

test("the Nucleus store owns its own table, and its columns are the ones migration 011 probes", async () => {
  const nucleus = nucleusPool();
  await nucleus.store.create(input(), NOW);
  assert.deepEqual(nucleus.cols(), API_TOKEN_COLUMNS, "the DDL and the migration's probe list are one definition");
  const joined = nucleus.sql.join("\n");
  assert.match(joined, /CREATE TABLE IF NOT EXISTS ship_api_tokens/);
  assert.doesNotMatch(joined, /ALTER TABLE/i, "a NEW table, per the house rule: Nucleus cannot ALTER-ADD a column to a populated one");
});

test("the Nucleus store verifies by a lookup on the hash, so the plaintext never reaches SQL", async () => {
  const nucleus = nucleusPool();
  const { plaintext, token } = await nucleus.store.create(input(), NOW);
  nucleus.sql.length = 0;
  assert.ok(await nucleus.store.verify(plaintext, NOW) !== null);
  const lookup = nucleus.sql.find((s) => /^SELECT .* FROM ship_api_tokens WHERE/.test(s));
  assert.ok(lookup !== undefined, "verify is one SELECT");
  assert.match(lookup, /WHERE token_hash = \$1$/, "the lookup is by hash");
  assert.ok(!nucleus.sql.join("\n").includes(plaintext), "the plaintext is never a statement or a parameter");
  assert.ok(nucleus.rows().every((r) => r.token_hash === hashApiToken(plaintext) && r.token_id === token.id));
});

test("the Nucleus listing never selects the hash column, so it cannot leak by projection", async () => {
  const nucleus = nucleusPool();
  await nucleus.store.create(input(), NOW);
  nucleus.sql.length = 0;
  await nucleus.store.list();
  await nucleus.store.get("no-such-id");
  for (const statement of nucleus.sql) {
    assert.match(statement, /^SELECT token_id, name, capabilities, repos, expires_at, created_at, created_by, last_used_at, revoked_at FROM ship_api_tokens/, statement);
  }
});

test("a Nucleus revocation is decided by the write: an already-revoked row updates zero rows and keeps its first time", async () => {
  const nucleus = nucleusPool();
  const { token } = await nucleus.store.create(input(), NOW);
  await nucleus.store.revoke(token.id, new Date(NOW.getTime() + 60_000));
  nucleus.sql.length = 0;
  const again = await nucleus.store.revoke(token.id, new Date(NOW.getTime() + 120_000));
  const revoke = nucleus.sql.find((s) => s.startsWith("UPDATE ship_api_tokens"));
  assert.ok(revoke !== undefined);
  assert.match(revoke, /WHERE token_id = \$\d+ AND revoked_at = \$\d+/, "not-yet-revoked is part of the filter, not of a prior read");
  assert.equal(again?.revokedAt, new Date(NOW.getTime() + 60_000).toISOString());
});

test("a Nucleus table behind the DDL fails loud on the write, because the read of it cannot fail", async () => {
  // Why migration 011 exists. Nucleus answers the SELECT of a missing column
  // with NULL — so a store would read an empty expires_at with no error at
  // all — and it is the INSERT naming it that raises.
  const behind = nucleusPool({ existing: { cols: ["token_id", "name", "token_hash"], rows: [] } });
  await assert.rejects(behind.store.create(input(), NOW), /column "capabilities"/);
});

test("a revoked Nucleus row is rejected even though its hash still matches", async () => {
  const nucleus = nucleusPool();
  const { plaintext } = await nucleus.store.create(input(), NOW);
  await nucleus.store.revoke((await nucleus.store.list())[0]!.id, NOW);
  assert.equal(await nucleus.store.verify(plaintext, NOW), null);
});

// ── Both built-in runtimes carry it ───────────────────────────────────────

test("every built-in runtime carries the token store, so each interface verifies against the same records", async () => {
  // File: the default single-machine store.
  const dir = await mkdtemp(join(tmpdir(), "ship-api-tokens-"));
  const priorState = process.env.TEPLOY_SHIP_STATE;
  process.env.TEPLOY_SHIP_STATE = dir;
  try {
    const file = fileRuntime();
    const minted = await file.apiTokens.create(input(), NOW);
    assert.ok(await file.apiTokens.verify(minted.plaintext, NOW) !== null, "file runtime mints and verifies");
  } finally {
    if (priorState === undefined) delete process.env.TEPLOY_SHIP_STATE;
    else process.env.TEPLOY_SHIP_STATE = priorState;
  }

  // Nucleus/Postgres: the shared store a deployed Ship runs on, built through
  // the real constructor over a fake pool.
  const fake = nucleusPool();
  const nucleus = await nucleusRuntime("", "api-tokens-test", { db: new NucleusPgwire("postgres://fake", "api-tokens-test", { pool: fake.pool }), log: () => {} });
  try {
    assert.ok(nucleus.apiTokens instanceof NucleusApiTokenStore);
    const minted = await nucleus.apiTokens.create(input(), NOW);
    assert.ok(await nucleus.apiTokens.verify(minted.plaintext, NOW) !== null, "nucleus runtime mints and verifies");
    assert.equal((await nucleus.apiTokens.list()).length, 1);
  } finally {
    await nucleus.close();
  }
});
