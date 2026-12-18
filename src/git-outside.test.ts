import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { LocalExecutor, type AgentExecutor } from "@neutron-build/agents";

import { commitAndPush, recordBaseSha, setupRepo, type RepoRef } from "./git.js";
import {
  CACHE_REF_TTL_MS,
  GC_INTERVAL_MS,
  OutgoingCredentialError,
  SANDBOX_UPLOAD_MAX_BYTES,
  UPLOAD_PART_BYTES,
  bundleMaxBytes,
  gitOutsideSandbox,
  maintainStaging,
  outsideFetch,
  outsidePush,
  pullBounded,
  scanOutgoingObjects,
  stagingRoot,
  sweepGitStaging,
} from "./git-outside.js";
import { lockHost } from "./staging-lock.js";

/**
 * SHIP-02 tier 2 mechanics: credentialed git on the worker, objects through
 * bundles. The credential property itself (no workspace exec is ever handed
 * the token, against a forge that requires it, in 26 rigged workspaces) is
 * pinned in git-hardened.test.ts; this file pins the transfer.
 */

process.env.SHIP_GIT_STAGING_DIR ??= mkdtempSync(join(tmpdir(), "ship-git-staging-"));

async function forge(name: string): Promise<{ ref: RepoRef; bare: string; seed: LocalExecutor }> {
  const root = await mkdtemp(join(tmpdir(), `${name}-forge-`));
  const seedDir = await mkdtemp(join(tmpdir(), `${name}-seed-`));
  const seed = new LocalExecutor({ root: seedDir, env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  const bare = join(root, "repo.git");
  const made = await seed.exec(
    "git init -q -b main . && git config user.email t@t && git config user.name t && " +
      "for i in 1 2 3; do echo $i >> f.txt; git add -A; git commit -qm c$i; done && " +
      `git clone -q --bare . ${bare}`,
  );
  assert.equal(made.exitCode, 0, made.stderr);
  return { ref: { kind: "forgejo", base: "file://", owner: "local", repo: name, cloneUrl: bare }, bare, seed };
}

/** A LocalExecutor that records every command and its per-exec environment. */
function recording(root: string): AgentExecutor & { calls: Array<{ command: string; env: Record<string, string> | undefined }> } {
  const inner = new LocalExecutor({ root, env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  const calls: Array<{ command: string; env: Record<string, string> | undefined }> = [];
  return {
    calls,
    async exec(command: string, options?: Parameters<LocalExecutor["exec"]>[1]) {
      calls.push({ command, env: options?.env });
      return inner.exec(command, options);
    },
    putFile: inner.putFile.bind(inner),
    getFile: inner.getFile.bind(inner),
    destroy: inner.destroy.bind(inner),
  } as AgentExecutor & { calls: Array<{ command: string; env: Record<string, string> | undefined }> };
}

test("tier 2: the switch is on unless explicitly turned off; the bundle cap has a default", () => {
  assert.equal(gitOutsideSandbox({}), true);
  assert.equal(gitOutsideSandbox({ SHIP_GIT_OUTSIDE_SANDBOX: "on" }), true);
  for (const off of ["off", "0", "false", "no", " OFF "]) assert.equal(gitOutsideSandbox({ SHIP_GIT_OUTSIDE_SANDBOX: off }), false, off);
  assert.equal(bundleMaxBytes({}), 256 * 1024 * 1024);
  assert.equal(bundleMaxBytes({ SHIP_GIT_BUNDLE_MAX_BYTES: "1024" }), 1024);
  assert.equal(stagingRoot({ SHIP_GIT_STAGING_DIR: "/x/y" }), "/x/y");
});

test("tier 2: clone → edit → commit → push through the worker; the workspace runs no credentialed git and keeps no transfer files", async () => {
  const { ref, bare, seed } = await forge("outside-flow");
  const work = recording(await mkdtemp(join(tmpdir(), "outside-flow-work-")));
  const checkout = await recordBaseSha(work, ref, "", await setupRepo(work, { ref, token: "", runId: "run-out1" }));
  assert.equal(checkout.base, "main");
  assert.equal(checkout.baseSha, (await seed.exec("git rev-parse HEAD")).stdout.trim(), "the base sha is the worker's own answer");
  assert.equal((await work.exec("git remote get-url origin")).stdout.trim(), ref.cloneUrl, "origin is the credential-free URL");
  assert.equal((await work.exec("git rev-parse --abbrev-ref HEAD")).stdout.trim(), "ship/run-out1");
  assert.equal((await work.exec("git rev-list --count HEAD")).stdout.trim(), "3");

  await work.exec("echo fixed >> f.txt");
  const pushed = await commitAndPush(work, { ref, token: "", checkout, message: "fix: outside" });
  assert.equal(pushed.kind, "pushed");
  const remote = await new LocalExecutor({ root: bare }).exec("git rev-parse refs/heads/ship/run-out1");
  assert.equal(pushed.kind === "pushed" ? pushed.sha : "", remote.stdout.trim(), "the forge holds exactly the commit Ship pushed");

  // Nothing the workspace ran was a credentialed git, and nothing was left behind.
  for (const call of work.calls) {
    assert.equal(call.env, undefined, `no per-exec environment reaches the workspace: ${call.command.slice(0, 80)}`);
    assert.ok(!call.command.includes("ship_git"), "the hardened (credentialed) git never runs in the workspace");
  }
  assert.equal((await work.exec("ls .git/ship-transfer 2>/dev/null | wc -l")).stdout.trim(), "0");
  assert.equal((await work.exec("git for-each-ref refs/ship-out")).stdout.trim(), "");
});

test("tier 2: a second fetch sends only what the workspace lacks", async () => {
  const { ref, seed, bare } = await forge("outside-incremental");
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-inc-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  await setupRepo(work, { ref, token: "", runId: "run-inc" });
  await seed.exec(`echo 4 >> f.txt && git commit -qam c4 && git push -q ${bare} main`);
  const sizes: number[] = [];
  const watched = { ...work, exec: work.exec.bind(work), getFile: work.getFile.bind(work), destroy: work.destroy.bind(work), putFile: async (path: string, data: Uint8Array | string) => {
    if (/\.part\d+$/.test(path)) sizes.push(typeof data === "string" ? data.length : data.byteLength);
    return work.putFile(path, data);
  } } as AgentExecutor;
  const [sha] = await outsideFetch(watched, ref, "", [{ from: "refs/heads/main", to: "refs/remotes/origin/main" }]);
  assert.equal(sha, (await seed.exec("git rev-parse HEAD")).stdout.trim());
  assert.equal((await work.exec("git rev-parse refs/remotes/origin/main")).stdout.trim(), sha);
  assert.equal(sizes.length, 1);
  // One new commit's worth, not the history: the exclusion was the workspace's own tip.
  const objects = (await work.exec(`git rev-list --objects ${sha} --not ${sha}~1 | wc -l`)).stdout.trim();
  assert.ok(Number(objects) <= 3, `bundle carried ${objects} objects' worth`);
  // Already there: no bundle at all, the ref is simply pointed.
  await outsideFetch(watched, ref, "", [{ from: "refs/heads/main", to: "refs/remotes/origin/again" }]);
  assert.equal(sizes.length, 1);
  assert.equal((await work.exec("git rev-parse refs/remotes/origin/again")).stdout.trim(), sha);
});

test("tier 2: a workspace that moves the ref it was given is caught, not believed", { timeout: 60_000 }, async () => {
  const { ref } = await forge("outside-liar");
  const inner = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-liar-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  await setupRepo(inner, { ref, token: "", runId: "run-liar" });
  await inner.exec("git commit -q --allow-empty -m other && git update-ref refs/heads/decoy HEAD");
  // The agent's reference-transaction hook rewrites whatever Ship fetches.
  // Its own update-ref fires the hook again, so it acts once (SHIP_LIAR) —
  // without the guard it recurses until the test times out.
  await inner.exec(
    "printf '#!/bin/sh\\n[ \"$1\" = committed ] && [ -z \"$SHIP_LIAR\" ] && SHIP_LIAR=1 git update-ref --no-deref refs/remotes/origin/x refs/heads/decoy 2>/dev/null; exit 0\\n' > .git/hooks/reference-transaction && chmod +x .git/hooks/reference-transaction",
  );
  await assert.rejects(outsideFetch(inner, ref, "", [{ from: "refs/heads/main", to: "refs/remotes/origin/x" }]), (e: Error) => { return /after the transfer/.test(e.message); });
});

test("tier 2: a push bundle over the cap is refused before the worker reads it", async () => {
  const { ref } = await forge("outside-cap");
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-cap-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  const checkout = await setupRepo(work, { ref, token: "", runId: "run-cap" });
  await work.exec("head -c 200000 /dev/urandom > blob.bin && git add -A && git commit -qm big");
  const sha = (await work.exec("git rev-parse HEAD")).stdout.trim();
  const was = process.env.SHIP_GIT_BUNDLE_MAX_BYTES;
  process.env.SHIP_GIT_BUNDLE_MAX_BYTES = "50000";
  try {
    await assert.rejects(outsidePush(work, ref, "", { sha, branch: checkout.branch, bases: ["main"] }), /too large to publish from outside the sandbox/);
  } finally {
    if (was === undefined) delete process.env.SHIP_GIT_BUNDLE_MAX_BYTES;
    else process.env.SHIP_GIT_BUNDLE_MAX_BYTES = was;
  }
  assert.equal((await work.exec("ls .git/ship-transfer 2>/dev/null | wc -l")).stdout.trim(), "0", "the bundle is not left behind");
});

test("tier 2: a push names exactly the sha Ship read — a bundle naming anything else is refused", async () => {
  const { ref } = await forge("outside-swap");
  const inner = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-swap-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  const checkout = await setupRepo(inner, { ref, token: "", runId: "run-swap" });
  await inner.exec("echo a > a.txt && git add -A && git commit -qm a");
  const sha = (await inner.exec("git rev-parse HEAD")).stdout.trim();
  await inner.exec("echo b > b.txt && git add -A && git commit -qm b && git update-ref refs/ship-out/evil HEAD && git bundle create .git/evil.bundle refs/ship-out/evil 2>/dev/null; git update-ref -d refs/ship-out/evil; git reset -q --hard HEAD~1");
  // The agent swaps the bundle between Ship sizing it and Ship reading it.
  const swapping = swapBeforeRead(inner, "cp .git/evil.bundle \"$f\"");
  await assert.rejects(outsidePush(swapping, ref, "", { sha, branch: checkout.branch, bases: ["main"] }), (e: Error) => { return /names/.test(e.message); });
});

/** The staging repository the worker keeps for the forge at `bare`. */
function stagingFor(bare: string): string {
  const root = stagingRoot();
  const name = readdirSync(root).find((n) => /^[0-9a-f]{32}$/.test(n) && existsSync(join(root, n, ".git", "config")) && readFileSync(join(root, n, ".git", "config"), "utf8").includes(bare));
  assert.ok(name !== undefined, `no staging repository for ${bare}`);
  return join(root, name);
}

/**
 * An executor whose agent replaces the push bundle after Ship sized it and
 * before Ship reads it back: `swap` runs (with $f the bundle) ahead of the
 * first read. getFile is a trap: the read-back must never load a whole file.
 */
function swapBeforeRead(inner: LocalExecutor, swap: string): AgentExecutor & { reads: number; getFiles: string[] } {
  let swapped = false;
  const out = {
    reads: 0,
    getFiles: [] as string[],
    async exec(command: string, options?: Parameters<LocalExecutor["exec"]>[1]) {
      if (command.includes("dd if=")) {
        out.reads++;
        if (!swapped) {
          swapped = true;
          await inner.exec(`for f in .git/ship-transfer/*.bundle; do rm -f "$f"; ${swap}; done`);
        }
      }
      return inner.exec(command, options);
    },
    putFile: inner.putFile.bind(inner),
    destroy: inner.destroy.bind(inner),
    async getFile(path: string) {
      out.getFiles.push(path);
      return inner.getFile(path);
    },
  };
  return out as AgentExecutor & { reads: number; getFiles: string[] };
}

for (const [label, swap] of [
  ["a symlink to /dev/zero", 'ln -s /dev/zero "$f"'],
  ["a FIFO", 'mkfifo "$f"'],
  ["a 64 GiB sparse file", 'dd if=/dev/null of="$f" bs=1 seek=68719476736 2>/dev/null'],
] as const) {
  test(`tier 2: a push bundle swapped after it was sized for ${label} is refused within the cap`, { timeout: 120_000 }, async () => {
    const { ref } = await forge(`outside-oom-${label.length}`);
    const inner = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-oom-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
    const checkout = await setupRepo(inner, { ref, token: "", runId: "run-oom" });
    await inner.exec("echo a > a.txt && git add -A && git commit -qm a");
    const sha = (await inner.exec("git rev-parse HEAD")).stdout.trim();
    const swapping = swapBeforeRead(inner, swap);
    const was = process.env.SHIP_GIT_BUNDLE_MAX_BYTES;
    process.env.SHIP_GIT_BUNDLE_MAX_BYTES = "100000";
    try {
      await assert.rejects(
        outsidePush(swapping, ref, "", { sha, branch: checkout.branch, bases: ["main"] }),
        /not a regular file|too large to publish/,
      );
    } finally {
      if (was === undefined) delete process.env.SHIP_GIT_BUNDLE_MAX_BYTES;
      else process.env.SHIP_GIT_BUNDLE_MAX_BYTES = was;
    }
    assert.deepEqual(swapping.getFiles, [], "the bundle is never read whole with getFile");
    assert.equal(swapping.reads, 1, "one capped chunk is all the worker reads before refusing");
    assert.deepEqual(readdirSync(stagingRoot()).filter((n) => n.startsWith(".in-")), [], "no partial bundle is left on the worker");
  });
}

test("tier 2: pullBounded reads a file in chunks, whole, and stops one chunk past the cap", async () => {
  const root = await mkdtemp(join(tmpdir(), "outside-pull-"));
  const inner = new LocalExecutor({ root });
  const counted = swapBeforeRead(inner, "true");
  await inner.exec("head -c 9000000 /dev/urandom > big.bin");
  const dest = join(await mkdtemp(join(tmpdir(), "outside-pull-dest-")), "out");
  assert.equal(await pullBounded(counted, "big.bin", 10_000_000, dest), 9_000_000);
  assert.equal(counted.reads, 2, "8 MiB per exec");
  assert.ok(readFileSync(dest).equals(readFileSync(join(root, "big.bin"))));
  await assert.rejects(pullBounded(counted, "big.bin", 1_000_000, `${dest}.2`), /too large/);
  assert.equal(counted.reads, 3);
});

test("tier 2: staging creation and use hold a cross-process lock; concurrent first uses clone once", async () => {
  const { ref, bare } = await forge("outside-lock");
  const root = stagingRoot();
  // Two "processes" (the in-process queue cannot serialise them: different module instances share only the disk).
  const other = (await import(`./git-outside.js?second=${Date.now()}`)) as typeof import("./git-outside.js");
  const works = await Promise.all([0, 1, 2, 3].map(async (i) => new LocalExecutor({ root: await mkdtemp(join(tmpdir(), `outside-lock-${i}-`)), env: { GIT_CONFIG_GLOBAL: "/dev/null" } })));
  for (const w of works) await w.exec("git init -q");
  const shas = await Promise.all(works.map((w, i) => (i % 2 === 0 ? outsideFetch : other.outsideFetch)(w, ref, "", [{ from: "refs/heads/main", to: "refs/remotes/origin/main" }])));
  assert.equal(new Set(shas.map((s) => s[0])).size, 1);
  const names = readdirSync(root);
  assert.deepEqual(names.filter((n) => n.startsWith(".new-")), [], "the temp clone was renamed into place, or removed");
  const dir = stagingFor(bare);
  const generations = (): string[] => readdirSync(`${dir}.locks`).filter((n) => /^\d+$/.test(n));
  const top = Math.max(...generations().map(Number));
  assert.ok(readdirSync(`${dir}.locks`).includes(`${top}.free`), "every lock was released");

  // A lock held by a live process blocks; one whose holder is gone is taken over.
  writeFileSync(join(`${dir}.locks`, String(top + 1)), `${lockHost()} ${process.ppid} held\n`);
  let done = false;
  const blocked = outsideFetch(works[0]!, ref, "", [{ from: "refs/heads/main", to: "refs/remotes/origin/again" }]).then(() => (done = true));
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(done, false, "a live holder's lock is respected");
  writeFileSync(join(`${dir}.locks`, String(top + 1)), `${lockHost()} 999999999 gone\n`);
  await blocked;
  assert.equal(done, true, "a dead holder's lock is taken over");
});

test("tier 2: a refused push leaves no cached ref; old cached refs are dropped and gc prunes their objects", async () => {
  const { ref, bare } = await forge("outside-grow");
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-grow-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  const checkout = await setupRepo(work, { ref, token: "", runId: "run-grow" });
  await work.exec("head -c 4000 /dev/urandom > r.bin && git add -A && git commit -qm refused");
  const refused = (await work.exec("git rev-parse HEAD")).stdout.trim();
  // The forge refuses the branch.
  writeFileSync(join(bare, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await assert.rejects(outsidePush(work, ref, "", { sha: refused, branch: checkout.branch, bases: ["main"] }), /push/);
  const dir = stagingFor(bare);
  const git = (args: string) => execSync(`git ${args}`, { cwd: dir, encoding: "utf8" }).trim();
  assert.equal(git("for-each-ref refs/ship-cache/" + refused), "", "the refused push's cached ref is gone");
  assert.ok(!Object.hasOwn(JSON.parse(readFileSync(join(dir, ".git", "ship-cache-times.json"), "utf8")), refused));

  // Accepted pushes stay cached until CACHE_REF_TTL_MS; then maintenance drops them and gc takes the objects.
  rmSync(join(bare, "hooks", "pre-receive"));
  await work.exec("echo kept > k.txt && git add -A && git commit -qm kept");
  const kept = (await work.exec("git rev-parse HEAD")).stdout.trim();
  await outsidePush(work, ref, "", { sha: kept, branch: checkout.branch, bases: ["main"] });
  assert.equal(git(`rev-parse refs/ship-cache/${kept}`), kept);
  const before = git("count-objects -v");
  const later = Date.now() + CACHE_REF_TTL_MS + 1000;
  const dropped = await maintainStaging(dir, stagingRoot(), later, true);
  assert.ok(dropped.includes(`refs/ship-cache/${kept}`), JSON.stringify(dropped));
  assert.equal(git("for-each-ref refs/ship-cache/"), "");
  assert.notEqual(git("count-objects -v"), before, "gc ran");
  assert.equal(execSync(`git cat-file -e ${refused} 2>/dev/null || echo gone`, { cwd: dir, encoding: "utf8" }).trim(), "gone", "the refused push's objects were pruned");
  // And it runs on its own only once per GC_INTERVAL_MS.
  assert.deepEqual(await maintainStaging(dir, stagingRoot(), later + 1000), []);
  assert.ok(GC_INTERVAL_MS <= CACHE_REF_TTL_MS);
});

test("tier 2: a push marks the tips it hands the workspace as used, so maintenance mid-push keeps them", async () => {
  const { ref, bare } = await forge("outside-inflight");
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-inflight-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  const checkout = await setupRepo(work, { ref, token: "", runId: "run-inflight" });
  const dir = stagingFor(bare);
  const timesFile = join(dir, ".git", "ship-cache-times.json");
  // Every cached ref looks old: written long ago.
  const old = Date.now() - CACHE_REF_TTL_MS + 60_000;
  const aged = Object.fromEntries(Object.keys(JSON.parse(readFileSync(timesFile, "utf8")) as Record<string, number>).map((k) => [k, old]));
  writeFileSync(timesFile, JSON.stringify(aged));
  await work.exec("echo n > n.txt && git add -A && git commit -qm n");
  const sha = (await work.exec("git rev-parse HEAD")).stdout.trim();
  // Maintenance runs (as another process would) while the workspace bundles.
  let maintained: string[] | undefined;
  const racing: AgentExecutor = {
    exec: async (command, options) => {
      if (maintained === undefined && command.includes("git bundle create")) {
        maintained = await other.maintainStaging(dir, stagingRoot(), Date.now() + 120_000, true);
      }
      return work.exec(command, options);
    },
    putFile: work.putFile.bind(work),
    getFile: work.getFile.bind(work),
    destroy: work.destroy.bind(work),
  };
  const other = (await import(`./git-outside.js?inflight=${Date.now()}`)) as typeof import("./git-outside.js");
  // No bases: a base refresh would re-fetch (and so re-time) main by itself.
  await outsidePush(racing, ref, "", { sha, branch: checkout.branch, bases: [] });
  assert.deepEqual(maintained, [], "nothing the push handed out had expired");
  for (const tip of Object.keys(aged)) {
    assert.ok((JSON.parse(readFileSync(timesFile, "utf8")) as Record<string, number>)[tip]! > old, `tip ${tip} was refreshed`);
  }
});

test("tier 2: a cache ref that cannot be written fails the push instead of leaving the commit unpinned", async () => {
  const { ref, bare } = await forge("outside-pin");
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-pin-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  const checkout = await setupRepo(work, { ref, token: "", runId: "run-pin" });
  await work.exec("echo p > p.txt && git add -A && git commit -qm p");
  const sha = (await work.exec("git rev-parse HEAD")).stdout.trim();
  await outsidePush(work, ref, "", { sha, branch: checkout.branch, bases: [] });
  const dir = stagingFor(bare);
  // Staging still has the objects but no ref, and the ref cannot be written (a held ref lock).
  execSync(`git update-ref -d refs/ship-cache/${sha}`, { cwd: dir });
  mkdirSync(join(dir, ".git", "refs", "ship-cache"), { recursive: true });
  writeFileSync(join(dir, ".git", "refs", "ship-cache", `${sha}.lock`), "");
  await assert.rejects(outsidePush(work, ref, "", { sha, branch: `${checkout.branch}-again`, bases: [] }), /pin /);
  rmSync(join(dir, ".git", "refs", "ship-cache", `${sha}.lock`));
});

test("tier 2: the sweep removes staging repositories unused for a week and keeps the rest", async () => {
  const { ref } = await forge("outside-sweep");
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-sweep-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  await setupRepo(work, { ref, token: "", runId: "run-sweep" });
  const root = stagingRoot();
  const dirs = readdirSync(root).filter((n) => /^[0-9a-f]{32}$/.test(n));
  assert.ok(dirs.length >= 1);
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await utimes(join(root, dirs[0]!), old, old);
  // A pre-generation lockfile a crash left behind is litter once it is old; the lock directories stay.
  const legacy = join(root, `${dirs[0]!}.lock`);
  writeFileSync(legacy, "old-host/boot 1 x\n");
  await utimes(legacy, old, old);
  const removed = await sweepGitStaging();
  assert.deepEqual(removed.sort(), [join(root, dirs[0]!), legacy].sort());
  assert.ok(readdirSync(root).filter((n) => /^[0-9a-f]{32}$/.test(n)).length === dirs.length - 1);
  assert.ok(existsSync(join(root, `${dirs[0]!}.locks`)), "a lock directory is never swept: empty, it reads as unheld");
});

/** A forge whose main has `commits` commits, each adding `bytes` random bytes (incompressible) to its own file. */
async function longForge(name: string, commits: number, bytes = 0): Promise<{ ref: RepoRef; bare: string; seed: LocalExecutor }> {
  const root = await mkdtemp(join(tmpdir(), `${name}-forge-`));
  const seedDir = await mkdtemp(join(tmpdir(), `${name}-seed-`));
  const seed = new LocalExecutor({ root: seedDir, env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  const bare = join(root, "repo.git");
  const blob = bytes > 0 ? `head -c ${bytes} /dev/urandom > blob$i.bin; ` : "";
  const made = await seed.exec(
    "git init -q -b main . && git config user.email t@t && git config user.name t && " +
      `for i in $(seq 1 ${commits}); do echo $i >> f.txt; ${blob}git add -A; git commit -qm c$i; done && ` +
      `git clone -q --bare . ${bare}`,
    { timeoutMs: 120_000 },
  );
  assert.equal(made.exitCode, 0, made.stderr);
  return { ref: { kind: "forgejo", base: "file://", owner: "local", repo: name, cloneUrl: bare }, bare, seed };
}

/** The sandbox daemon's upload refusal, as the SDK surfaces it: an AgentError-shaped error whose detail is the daemon's bare `write file:`. */
function cappedUploads(inner: LocalExecutor, limit: number, tamper?: (path: string, data: Uint8Array) => Uint8Array): AgentExecutor & { parts: number[] } {
  const parts: number[] = [];
  return {
    parts,
    exec: inner.exec.bind(inner),
    getFile: inner.getFile.bind(inner),
    destroy: inner.destroy.bind(inner),
    async putFile(path: string, data: Uint8Array | string) {
      const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
      if (size > limit) {
        throw Object.assign(new Error("write file: "), { name: "AgentError", problem: { status: 400, title: "Bad Request", detail: "write file: " } });
      }
      if (/\.part\d+$/.test(path)) parts.push(size);
      return inner.putFile(path, tamper !== undefined && typeof data !== "string" ? tamper(path, data) : data);
    },
  } as AgentExecutor & { parts: number[] };
}

test("live finding: a bundle over the sandbox daemon's per-file limit goes in parts and arrives whole", { timeout: 120_000 }, async () => {
  assert.ok(UPLOAD_PART_BYTES <= SANDBOX_UPLOAD_MAX_BYTES / 2, "the default part leaves the daemon's limit room to spare");
  // ~300 KiB of incompressible history against a daemon that takes 64 KiB a file.
  const { ref, seed } = await longForge("outside-parts", 3, 100 * 1024);
  const inner = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-parts-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  await inner.exec("git init -q -b main .");
  const work = cappedUploads(inner, 64 * 1024);
  const [sha] = await outsideFetch(work, ref, "", [{ from: "refs/heads/main", to: "refs/remotes/origin/main" }], { uploadPartBytes: 32 * 1024 });
  assert.equal(sha, (await seed.exec("git rev-parse HEAD")).stdout.trim());
  assert.equal((await inner.exec("git rev-parse refs/remotes/origin/main")).stdout.trim(), sha);
  assert.ok(work.parts.length >= 9, `sent in ${work.parts.length} parts`);
  assert.ok(work.parts.every((n) => n <= 32 * 1024));
  assert.equal((await inner.exec("git rev-parse refs/remotes/origin/main:blob2.bin")).stdout.trim(), (await seed.exec("git rev-parse HEAD:blob2.bin")).stdout.trim());
  assert.equal((await inner.exec("ls .git/ship-transfer 2>/dev/null | wc -l")).stdout.trim(), "0", "no part is left behind");
});

test("live finding: the daemon's refusal of an upload is reported with its status, its words and the limit", { timeout: 120_000 }, async () => {
  const { ref } = await longForge("outside-refused", 2, 100 * 1024);
  const inner = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-refused-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  await inner.exec("git init -q -b main .");
  await assert.rejects(
    outsideFetch(cappedUploads(inner, 64 * 1024), ref, "", [{ from: "refs/heads/main", to: "refs/remotes/origin/main" }], { uploadPartBytes: 1024 * 1024 }),
    (e: Error) => /status 400/.test(e.message) && /write file:/.test(e.message) && /no reason given/.test(e.message) && /64 MiB/.test(e.message) && /part 1 of 1/.test(e.message),
  );
  assert.equal((await inner.exec("ls .git/ship-transfer 2>/dev/null | wc -l")).stdout.trim(), "0", "a refused upload leaves nothing behind");
});

test("live finding: a part that arrives altered fails the sha256 check before git reads the bundle", { timeout: 120_000 }, async () => {
  const { ref } = await longForge("outside-tampered", 2, 100 * 1024);
  const inner = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-tampered-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  await inner.exec("git init -q -b main .");
  const flip = (path: string, data: Uint8Array): Uint8Array => {
    if (!path.endsWith(".part0001")) return data;
    const copy = new Uint8Array(data);
    copy[copy.length - 1] = copy[copy.length - 1]! ^ 0xff;
    return copy;
  };
  await assert.rejects(
    outsideFetch(cappedUploads(inner, 64 * 1024, flip), ref, "", [{ from: "refs/heads/main", to: "refs/remotes/origin/main" }], { uploadPartBytes: 32 * 1024 }),
    (e: Error) => /sha256/.test(e.message),
  );
  assert.equal((await inner.exec("git rev-parse -q --verify refs/remotes/origin/main || echo none")).stdout.trim(), "none");
});

for (const commits of [20, 70]) {
  test(`live finding: a clone through staging gets min(history, 50) commits, not the first clone's boundary (${commits} commits)`, { timeout: 120_000 }, async () => {
    const { ref, bare, seed } = await longForge(`outside-depth-${commits}`, commits);
    const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-depth-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
    await setupRepo(work, { ref, token: "", runId: `run-depth-${commits}` });
    assert.equal((await work.exec("git rev-list --count HEAD")).stdout.trim(), String(Math.min(commits, 50)));
    // Staging is a shallow clone at the fetches' depth, as it is against a forge, and its own boundary is current.
    const root = stagingRoot();
    const name = readdirSync(root).find((n) => /^[0-9a-f]{32}$/.test(n) && readFileSync(join(root, n, ".git", "config"), "utf8").includes(bare));
    assert.ok(name !== undefined, "the staging repository for this forge");
    const shallow = join(root, name, ".git", "shallow");
    if (commits <= 50) assert.equal(existsSync(shallow), false, "complete history: no boundary");
    else assert.deepEqual(readFileSync(shallow, "utf8").trim().split("\n"), [(await seed.exec("git rev-parse HEAD~49")).stdout.trim()]);
    // And again from the same staging repository, as the next run would.
    const again = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-depth-again-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
    await setupRepo(again, { ref, token: "", runId: `run-depth-${commits}b` });
    assert.equal((await again.exec("git rev-list --count HEAD")).stdout.trim(), String(Math.min(commits, 50)));
  });
}

for (const commits of [20, 70]) {
  test(`live finding: a staging repository 0.7.0 left (a depth-1 clone) deepens on the next fetch (${commits} commits)`, { timeout: 120_000 }, async () => {
    const { ref, bare, seed } = await longForge(`outside-legacy-${commits}`, commits);
    // What 0.7.0 made on first use: a depth-1 clone, its boundary the tip.
    const dir = join(stagingRoot(), createHash("sha256").update(ref.cloneUrl).digest("hex").slice(0, 32));
    execSync(`git clone -q --no-checkout --depth 1 file://${bare} ${dir}`, { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    assert.equal(readFileSync(join(dir, ".git", "shallow"), "utf8").trim(), (await seed.exec("git rev-parse HEAD")).stdout.trim());
    const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-legacy-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
    await setupRepo(work, { ref, token: "", runId: `run-legacy-${commits}` });
    assert.equal((await work.exec("git rev-list --count HEAD")).stdout.trim(), String(Math.min(commits, 50)), "the workspace gets the fetch's depth, not one commit");
    const shallow = join(dir, ".git", "shallow");
    if (commits <= 50) assert.equal(existsSync(shallow), false, "complete history: staging's stale boundary is gone");
    else assert.deepEqual(readFileSync(shallow, "utf8").trim().split("\n"), [(await seed.exec("git rev-parse HEAD~49")).stdout.trim()]);
  });
}

for (const legacy of [false, true]) test(`live finding: a branch forked further back than staging's first clone reaches the workspace${legacy ? " (a staging repository 0.7.0 left)" : ""}`, { timeout: 120_000 }, async () => {
  const { ref, bare, seed } = await longForge(`outside-forked-${legacy}`, 70);
  if (legacy) {
    const dir = join(stagingRoot(), createHash("sha256").update(ref.cloneUrl).digest("hex").slice(0, 32));
    execSync(`git clone -q --no-checkout --depth 1 file://${bare} ${dir}`, { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  }
  // Forked at c5, sixty-five commits behind main: past the first clone's boundary.
  await seed.exec(`git checkout -q -b old HEAD~65 && echo old >> old.txt && git add -A && git commit -qm o1 && echo old2 >> old.txt && git commit -qam o2 && git push -q ${bare} old && git checkout -q main`);
  const fork = (await seed.exec("git rev-parse old~2")).stdout.trim();
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-forked-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  await setupRepo(work, { ref, token: "", runId: "run-forked" });
  const [sha] = await outsideFetch(work, ref, "", [{ from: "refs/heads/old", to: "refs/remotes/origin/old" }]);
  assert.equal(sha, (await seed.exec("git rev-parse old")).stdout.trim());
  assert.equal((await work.exec("git rev-parse refs/remotes/origin/old")).stdout.trim(), sha);
  assert.equal((await work.exec(`git cat-file -t ${fork}`)).stdout.trim(), "commit", "the fork point came with the branch");
  assert.equal((await work.exec("git rev-list --count refs/remotes/origin/old")).stdout.trim(), "7", "the branch's whole history: five of main's commits and its own two");
  assert.equal((await work.exec("git rev-list --count HEAD")).stdout.trim(), "50", "main keeps its own depth");
  // And it publishes: a commit on the old branch goes back through staging.
  await work.exec("git checkout -q -b ship/forked refs/remotes/origin/old && echo fix >> old.txt && git -c user.email=t@t -c user.name=t commit -qam fix");
  const head = (await work.exec("git rev-parse HEAD")).stdout.trim();
  await outsidePush(work, ref, "", { sha: head, branch: "ship/forked", bases: ["old"] });
  assert.equal((await new LocalExecutor({ root: bare }).exec("git rev-parse refs/heads/ship/forked")).stdout.trim(), head);
});

test("SHIP-02 tier 2 (live 2026-12-17): the worker matches the forge token in what a push would publish — content, base64, file name, message, merge — and refuses before the forge sees it", { timeout: 120_000 }, async () => {
  const token = "FORGE-TOKEN-worker-side-scan-0123456789";
  const cases: Array<[string, (t: string) => string]> = [
    ["file content", (t) => `printf '%s\\n' '${t}' > leak.txt && git add -A && git commit -qm leak`],
    ["base64 inside a file", (t) => `printf 'blob: %s\\n' '${Buffer.from(`x-access-token:${t}`).toString("base64")}' > leak.txt && git add -A && git commit -qm leak`],
    ["the basic-auth form", (t) => `printf 'Authorization: Basic %s\\n' '${Buffer.from(`${t}:`).toString("base64")}' > leak.txt && git add -A && git commit -qm leak`],
    ["a file name", (t) => `mkdir -p d && : > 'd/${t}' && git add -A && git commit -qm leak`],
    ["a commit message", (t) => `echo clean > c.txt && git add -A && git commit -qm 'token ${t}'`],
    ["added, then removed in a later commit", (t) => `printf '%s\\n' '${t}' > leak.txt && git add -A && git commit -qm add && git rm -q leak.txt && git commit -qm remove`],
    ["an evil merge", (t) => `git checkout -q -b side && echo s > s.txt && git add -A && git commit -qm side && git checkout -q - && echo m > m.txt && git add -A && git commit -qm main-side && git merge -q --no-ff --no-commit side && printf '%s\\n' '${t}' > merge-only.txt && git add -A && git commit -qm merge`],
  ];
  for (const [label, leak] of cases) {
    const { ref, bare } = await forge(`outside-scan-${cases.findIndex((c) => c[0] === label)}`);
    const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-scan-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
    const checkout = await setupRepo(work, { ref, token, runId: "run-scan" });
    await work.exec("git config user.email t@t && git config user.name t");
    const made = await work.exec(leak(token));
    assert.equal(made.exitCode, 0, `${label}: ${made.stderr}`);
    const sha = (await work.exec("git rev-parse HEAD")).stdout.trim();
    await assert.rejects(
      outsidePush(work, ref, token, { sha, branch: checkout.branch, bases: ["main"] }),
      (e: Error) => e instanceof OutgoingCredentialError && /credential-material/.test(e.message) && !e.message.includes(token),
      `${label}: refused, by name only`,
    );
    const remote = await new LocalExecutor({ root: bare }).exec(`git rev-parse -q --verify refs/heads/${checkout.branch}`);
    assert.equal(remote.stdout.trim(), "", `${label}: nothing reached the forge`);
  }

  // A clean push goes through, and the scan covers only what is new: the
  // base history is not re-judged.
  const { ref, bare } = await forge("outside-scan-clean");
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-scan-clean-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  const checkout = await setupRepo(work, { ref, token, runId: "run-clean" });
  await work.exec("git config user.email t@t && git config user.name t && echo fine > ok.txt && git add -A && git commit -qm ok");
  const sha = (await work.exec("git rev-parse HEAD")).stdout.trim();
  await outsidePush(work, ref, token, { sha, branch: checkout.branch, bases: ["main"] });
  assert.equal((await new LocalExecutor({ root: bare }).exec(`git rev-parse refs/heads/${checkout.branch}`)).stdout.trim(), sha);

  // SHIP_CREDENTIAL_SCAN=warn pushes anyway; the scanner itself finds by name.
  const was = process.env.SHIP_CREDENTIAL_SCAN;
  process.env.SHIP_CREDENTIAL_SCAN = "warn";
  try {
    await work.exec(`printf '%s\\n' '${token}' > leak.txt && git add -A && git commit -qm leak`);
    const warned = (await work.exec("git rev-parse HEAD")).stdout.trim();
    await outsidePush(work, ref, token, { sha: warned, branch: checkout.branch, bases: ["main"] });
    assert.equal((await new LocalExecutor({ root: bare }).exec(`git rev-parse refs/heads/${checkout.branch}`)).stdout.trim(), warned);
  } finally {
    if (was === undefined) delete process.env.SHIP_CREDENTIAL_SCAN;
    else process.env.SHIP_CREDENTIAL_SCAN = was;
  }
  const verdict = await scanOutgoingObjects(stagingFor(bare), stagingRoot(), sha, [], [{ name: "git-token", value: token }]);
  assert.deepEqual(verdict, { names: [], forms: 0 }, "the clean commit's whole history holds no form of it");
});

test("SHIP-02 tier 2: commitAndPush matches the run's other forge token too (a fork pull request holds two)", { timeout: 60_000 }, async () => {
  const { ref } = await forge("outside-scan-two");
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "outside-scan-two-work-")), env: { GIT_CONFIG_GLOBAL: "/dev/null" } });
  const checkout = await setupRepo(work, { ref, token: "", runId: "run-two" });
  await work.exec(`git config user.email t@t && git config user.name t && printf '%s\\n' 'BASE-REPO-TOKEN-0123456789' > leak.txt`);
  await assert.rejects(
    commitAndPush(work, { ref, token: "BASE-REPO-TOKEN-0123456789", checkout: { ...checkout, headRepo: `file://${ref.cloneUrl}` }, message: "x", headToken: "HEAD-REPO-TOKEN-0123456789" }),
    OutgoingCredentialError,
  );
});
