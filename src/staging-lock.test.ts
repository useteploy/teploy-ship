import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { acquireStagingLock, lockHolderGone, lockHost } from "./staging-lock.js";

/**
 * The cross-process staging lock (SHIP-02 tier 2) under real processes.
 *
 * The 2026-12 lock was an O_EXCL file whose stale-holder takeover renamed the
 * file aside and, when what it moved turned out to be someone else's fresh
 * lock, linked it back. With three processes that loses: a third creates a
 * lock in the window between the rename and the link-back, the link fails
 * EEXIST, and two processes hold the lock at once. These tests hammer the lock
 * with child processes, several of which die while holding it, and assert
 * that no two critical sections ever overlap.
 */

const MODULE = new URL("./staging-lock.js", import.meta.url).href;

/** One contender: `rounds` critical sections; dies holding the lock with probability `crash`. */
const CHILD = `
import { openSync, closeSync, readFileSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const [mod, dir, shared, rounds, crash] = process.argv.slice(2);
const { acquireStagingLock } = await import(mod);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < Number(rounds); i++) {
  const unlock = await acquireStagingLock(dir, { pollMaxMs: 20 });
  const marker = join(shared, "inside");
  let mine = true;
  try {
    closeSync(openSync(marker, "wx"));
  } catch {
    mine = false;
    appendFileSync(join(shared, "violations"), process.pid + "\\n");
  }
  const n = Number(readFileSync(join(shared, "counter"), "utf8"));
  await sleep(Math.random() * 3);
  writeFileSync(join(shared, "counter"), String(n + 1));
  appendFileSync(join(shared, "sections"), process.pid + "\\n");
  if (mine) rmSync(marker);
  // Die holding the lock: the next contenders must take it over, all at once.
  if (Math.random() < Number(crash)) process.exit(3);
  await unlock();
}
`;

async function hammer(opts: { contenders: number; rounds: number; crash: number; target: number }): Promise<{ sections: number; counter: number; violations: string[]; spawned: number }> {
  const work = mkdtempSync(join(tmpdir(), "staging-lock-hammer-"));
  const shared = join(work, "shared");
  mkdirSync(shared);
  writeFileSync(join(shared, "counter"), "0");
  writeFileSync(join(shared, "sections"), "");
  writeFileSync(join(shared, "violations"), "");
  const script = join(work, "child.mjs");
  writeFileSync(script, CHILD);
  const dir = join(work, "staging", "0123456789abcdef0123456789abcdef");
  mkdirSync(join(work, "staging"));
  const sections = (): number => readFileSync(join(shared, "sections"), "utf8").split("\n").filter(Boolean).length;
  let spawned = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      let live = 0;
      const launch = (): void => {
        spawned++;
        live++;
        const child = spawn(process.execPath, [script, MODULE, dir, shared, String(opts.rounds), String(opts.crash)], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        child.stderr.on("data", (d) => (err += String(d)));
        child.on("exit", (code) => {
          live--;
          if (code !== 0 && code !== 3) return reject(new Error(`contender exited ${code}: ${err}`));
          // A contender that died holding the lock is replaced until the target is met.
          if (code === 3 && sections() < opts.target && spawned < opts.target * 4) launch();
          else if (live === 0) resolve();
        });
      };
      for (let i = 0; i < opts.contenders; i++) launch();
    });
    return {
      sections: sections(),
      counter: Number(readFileSync(join(shared, "counter"), "utf8")),
      violations: readFileSync(join(shared, "violations"), "utf8").split("\n").filter(Boolean),
      spawned,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("staging lock: real processes, many of them dying while holding it, never share it", { timeout: 120_000 }, async () => {
  // Crash-heavy: almost every handover is a stale-holder takeover raced by
  // every other contender, the interleaving that broke the rename-aside lock.
  const result = await hammer({ contenders: 12, rounds: 6, crash: 0.6, target: 800 });
  assert.deepEqual(result.violations, [], `${result.violations.length} overlapping critical sections`);
  assert.equal(result.counter, result.sections, "no lost update: every section saw the previous one's write");
  assert.ok(result.sections >= 800, `ran ${result.sections} sections`);
  assert.ok(result.spawned > 8, "contenders died holding the lock and were replaced");
});

test("staging lock: real processes releasing normally keep mutual exclusion", { timeout: 120_000 }, async () => {
  const result = await hammer({ contenders: 6, rounds: 25, crash: 0, target: 150 });
  assert.deepEqual(result.violations, []);
  assert.equal(result.counter, result.sections);
  assert.equal(result.sections, 150);
});

test("staging lock: a live holder blocks, a dead one is taken over, and only the top generation counts", async () => {
  const root = mkdtempSync(join(tmpdir(), "staging-lock-unit-"));
  const dir = join(root, "repo");
  const locks = `${dir}.locks`;
  mkdirSync(locks);
  // Generation 7 is held by a live process (the test runner's parent); an old
  // generation 3 belongs to a dead one and is irrelevant: only the top counts.
  writeFileSync(join(locks, "3"), `${lockHost()} 999999999 old\n`);
  writeFileSync(join(locks, "7"), `${lockHost()} ${process.ppid} live\n`);
  let got = false;
  const waiting = acquireStagingLock(dir, { pollMaxMs: 20 }).then((unlock) => {
    got = true;
    return unlock;
  });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(got, false, "a live holder's generation is respected");
  // The holder dies.
  writeFileSync(join(locks, "7"), `${lockHost()} 999999999 dead\n`);
  const unlock = await waiting;
  assert.equal(got, true, "a dead holder's generation is taken over");
  const names = readdirSync(locks).filter((n) => !n.startsWith("."));
  assert.ok(names.includes("8"), `the taker holds generation 8: ${names.join(",")}`);
  assert.ok(!names.includes("3"), "generations below the holder's are collected");
  await unlock();
  assert.ok(readdirSync(locks).includes("8.free"), "release marks the generation free");
  // A free top generation is acquired at once, and nothing ever deletes a live lock.
  const again = await acquireStagingLock(dir);
  assert.ok(readdirSync(locks).includes("9"));
  await again();
  rmSync(root, { recursive: true, force: true });
});

test("staging lock: a holder older than the age rule is taken over whatever its pid says", async () => {
  const root = mkdtempSync(join(tmpdir(), "staging-lock-age-"));
  const dir = join(root, "repo");
  mkdirSync(`${dir}.locks`);
  writeFileSync(join(`${dir}.locks`, "0"), `other-host/boot 1 held\n`);
  const unlock = await Promise.race([
    acquireStagingLock(dir, { staleMs: 60_000, pollMaxMs: 20 }).then((u) => u),
    new Promise<undefined>((r) => setTimeout(() => r(undefined), 300)),
  ]);
  assert.equal(unlock, undefined, "a fresh lock from another host waits");
  const old = await acquireStagingLock(dir, { staleMs: 0, pollMaxMs: 20 });
  await old();
  rmSync(root, { recursive: true, force: true });
});

test("staging lock: concurrent acquirers in one process are serialised too", async () => {
  const root = mkdtempSync(join(tmpdir(), "staging-lock-inproc-"));
  const dir = join(root, "repo");
  let inside = 0;
  let max = 0;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      const unlock = await acquireStagingLock(dir, { pollMaxMs: 5 });
      inside++;
      max = Math.max(max, inside);
      await new Promise((r) => setTimeout(r, 2));
      inside--;
      await unlock();
    }),
  );
  assert.equal(max, 1);
  rmSync(root, { recursive: true, force: true });
});

test("staging lock: a holder's pid is judged only on its own host; another host's lock waits for the age rule", () => {
  const here = lockHost();
  assert.equal(lockHolderGone(`${here} 999999999 x`), true, "a dead pid here is gone");
  assert.equal(lockHolderGone(`${here} ${process.ppid} x`), false, "a live pid here holds");
  assert.equal(lockHolderGone(`other-box/boot 999999999 x`), false, "a pid from another host is never checked here");
  assert.equal(lockHolderGone(`${here.split("/")[0]}/earlier-boot 999999999 x`, `${here.split("/")[0]}/this-boot`), false, "nor one from an earlier boot");
  assert.equal(lockHolderGone("999999999 old-format"), false, "an unparseable holder is left to the age rule");
});
