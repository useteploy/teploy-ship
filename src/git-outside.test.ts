import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { mkdtemp, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { LocalExecutor, type AgentExecutor } from "@neutron-build/agents";

import { commitAndPush, recordBaseSha, setupRepo, type RepoRef } from "./git.js";
import { bundleMaxBytes, gitOutsideSandbox, outsideFetch, outsidePush, stagingRoot, sweepGitStaging } from "./git-outside.js";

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
    if (path.endsWith(".bundle")) sizes.push(typeof data === "string" ? data.length : data.byteLength);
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
  // The agent swaps the bundle between Ship writing it and Ship reading it.
  const swapping = {
    exec: inner.exec.bind(inner),
    putFile: inner.putFile.bind(inner),
    destroy: inner.destroy.bind(inner),
    getFile: async (path: string) => {
      if (path.endsWith(".bundle")) return inner.getFile(".git/evil.bundle");
      return inner.getFile(path);
    },
  } as AgentExecutor;
  await assert.rejects(outsidePush(swapping, ref, "", { sha, branch: checkout.branch, bases: ["main"] }), (e: Error) => { return /names/.test(e.message); });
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
  const removed = await sweepGitStaging();
  assert.deepEqual(removed, [join(root, dirs[0]!)]);
  assert.ok(readdirSync(root).filter((n) => /^[0-9a-f]{32}$/.test(n)).length === dirs.length - 1);
});
