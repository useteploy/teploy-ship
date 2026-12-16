import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SESSION_SECRET_FILE, resolveSessionSecret, webTokenStrength } from "./session-secret.js";

const fresh = (): string => mkdtempSync(join(tmpdir(), "ship-session-secret-"));

test("no SHIP_SESSION_SECRET: a random key is generated once, 0600, and reused after", () => {
  const dir = fresh();
  const first = resolveSessionSecret({ SHIP_WEB_TOKEN: "x".repeat(40) }, dir);
  assert.equal(first.source, "generated");
  assert.match(first.value, /^[0-9a-f]{64}$/);
  const path = join(dir, SESSION_SECRET_FILE);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, "utf8").trim(), first.value);

  const second = resolveSessionSecret({}, dir);
  assert.equal(second.source, "file");
  assert.equal(second.value, first.value, "a restart keeps every session valid");
});

test("the generated key is unrelated to SHIP_WEB_TOKEN", () => {
  const a = resolveSessionSecret({ SHIP_WEB_TOKEN: "same-token-for-both-installs-123" }, fresh());
  const b = resolveSessionSecret({ SHIP_WEB_TOKEN: "same-token-for-both-installs-123" }, fresh());
  assert.notEqual(a.value, b.value);
});

test("SHIP_SESSION_SECRET overrides the file, and is refused when short", () => {
  const dir = fresh();
  const configured = "c".repeat(48);
  assert.deepEqual(resolveSessionSecret({ SHIP_SESSION_SECRET: configured }, dir), { value: configured, source: "env" });
  assert.throws(() => resolveSessionSecret({ SHIP_SESSION_SECRET: "too-short" }, dir), /at least 32/);
});

test("a key file readable by others is narrowed to 0600, not replaced", () => {
  const dir = fresh();
  const path = join(dir, SESSION_SECRET_FILE);
  writeFileSync(path, `${"a".repeat(64)}\n`);
  chmodSync(path, 0o644);
  const got = resolveSessionSecret({}, dir);
  assert.equal(got.value, "a".repeat(64));
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a truncated key file is refused rather than trusted", () => {
  const dir = fresh();
  writeFileSync(join(dir, SESSION_SECRET_FILE), "abc\n", { mode: 0o600 });
  assert.throws(() => resolveSessionSecret({}, dir), /delete it to regenerate/);
});

test("the master token's strength: refused under 16, warned under 32", () => {
  assert.equal(webTokenStrength("short").ok, false);
  const weak = webTokenStrength("a".repeat(20));
  assert.ok(weak.ok && weak.warning !== undefined);
  assert.deepEqual(webTokenStrength("a".repeat(64)), { ok: true });
});
