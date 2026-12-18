/**
 * Credentialed git OUTSIDE the agent's container (SHIP-02 tier 2).
 *
 * THE PROBLEM. Tier 1 (git-hardened.ts) made the credentialed git ignore the
 * workspace's configuration and hooks, but it still ran in the agent's
 * container, as the agent's uid: the sandbox daemon starts every exec as
 * `sh -c` with the per-exec environment in the initial environment of the
 * outer shell, `timeout`, the inner shell and git — so any process the agent
 * left running could read the forge token from `/proc/<pid>/environ` for the
 * life of the step. No in-container change closes that.
 *
 * THE MECHANISM. Every fetch, clone and push that needs the credential runs
 * on the WORKER, in a staging repository the harness owns
 * (`<state>/git-staging/<hash of the clone URL>`, mode 0700), through the
 * same hardened git script. Objects cross the boundary as git bundles over
 * the executor's file API, which already exists for every executor:
 *
 *   fetch  the worker fetches into staging, writes a bundle of exactly what
 *          the workspace lacks (its own ref tips are the bundle's exclusions),
 *          `putFile`s it in parts (the sandbox daemon takes 64 MiB a file)
 *          with the staging's shallow boundary, the workspace reassembles it
 *          and checks its sha256, and runs a credential-free
 *          `git fetch <bundle>`. The ref the
 *          workspace ends up with is checked against the sha the worker
 *          fetched; the worker's sha is what the caller gets back.
 *   push   the workspace (credential-free) bundles `<sha> --not <every tip
 *          the staging holds>`, the worker reads it back in bounded chunks
 *          through exec (never `getFile`, which reads a whole file into
 *          memory: the agent may swap the bundle for /dev/zero after it was
 *          sized), stops past SHIP_GIT_BUNDLE_MAX_BYTES, refuses anything but
 *          a regular file,
 *          verifies it, fetches it into staging with `transfer.fsckObjects`,
 *          checks it holds exactly the sha the harness read, and pushes that
 *          sha from staging.
 *
 * Nothing in the workspace ever holds the credential: no environment, no
 * argv, no file. The agent's container runs only credential-free git on data.
 *
 * WHAT THE WORKER NOW DOES that it did not: run git over agent-authored
 * objects (a pushed bundle) — the trust a forge extends to any pusher, and
 * less than the worker extends today running `teploy build` on the agent's
 * branch. `transfer.fsckObjects` is on for those fetches.
 *
 * STAGING HYGIENE. One operation at a time per staging repository, across
 * processes too (staging-lock.ts: generation files beside it); a new staging repository is
 * cloned into a temp dir and renamed into place. Cached refs a failed push
 * left are dropped at once, every cached ref is dropped after
 * CACHE_REF_TTL_MS, and `git gc --prune=now` runs at most once per
 * GC_INTERVAL_MS (staging runs with gc.auto=0 otherwise).
 *
 * Switch: SHIP_GIT_OUTSIDE_SANDBOX (default on). `off` restores the
 * in-container path (git-hardened.ts) — an escape hatch, not a mode to run.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { AgentExecutor } from "@neutron-build/agents";

import { BoundedReadError, pullWorkspaceFile } from "./bounded-read.js";
import { gitCredential, type RepoRef } from "./git.js";
import { LOCK_STALE_MS, acquireStagingLock } from "./staging-lock.js";
import { hardenedGitScript, shellQuote } from "./git-hardened.js";
import { stateDir } from "./run-store.js";
import type { KnownSecret } from "./redact.js";
import { CREDENTIAL_MATERIAL_CODE, CREDENTIAL_SCAN_CODE, credentialScanMode, scanNeedles } from "./thread-warm.js";

/** Is the outside-the-sandbox transport selected? Default yes; `off`/`0`/`false`/`no` selects the in-container path. */
export function gitOutsideSandbox(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.SHIP_GIT_OUTSIDE_SANDBOX ?? "").trim().toLowerCase();
  return !["off", "0", "false", "no"].includes(value);
}

/** The largest bundle either direction carries. SHIP_GIT_BUNDLE_MAX_BYTES overrides (default 256 MiB). */
export function bundleMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.SHIP_GIT_BUNDLE_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 256 * 1024 * 1024;
}

/**
 * The sandbox daemon (teploy-sandbox) refuses a single file upload over
 * 64 MiB: its `PUT /v1/runs/<id>/files/<path>` reads the body through a
 * 64 MiB `MaxBytesReader`, and answers with a bare `write file:` error.
 */
export const SANDBOX_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
/** A bundle goes to the workspace in parts of at most this many bytes, well under the daemon's limit. */
export const UPLOAD_PART_BYTES = 32 * 1024 * 1024;

/** Where the staging repositories live. SHIP_GIT_STAGING_DIR overrides `<state>/git-staging`. */
export function stagingRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.SHIP_GIT_STAGING_DIR ?? "").trim();
  return configured !== "" ? configured : join(stateDir(), "git-staging");
}

/** One ref to bring into the workspace: `from` on the remote (refs/heads/<b> or a sha), `to` in the workspace. */
export interface FetchSpec {
  from: string;
  to: string;
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REMOTE_REF = /^refs\/heads\/[A-Za-z0-9._/-]+$/;
const LOCAL_REF = /^refs\/[A-Za-z0-9._/-]+$/;

function checkRef(kind: string, value: string, pattern: RegExp): string {
  if (!pattern.test(value) || value.includes("..") || value.endsWith("/") || value.includes("//")) {
    throw new Error(`refusing git ${kind} ${JSON.stringify(value)}`);
  }
  return value;
}

function checkSpec(spec: FetchSpec): FetchSpec {
  if (!SHA.test(spec.from)) checkRef("source ref", spec.from, REMOTE_REF);
  checkRef("destination ref", spec.to, LOCAL_REF);
  return spec;
}

/** Strip userinfo from URLs in text a caller may log. */
function redact(text: string): string {
  return text.replace(/\/\/[^@/\s'"]+@/g, "//***@");
}

function tail(text: string): string {
  return redact(text.trim().split("\n").slice(-15).join("\n").slice(-2000));
}

// ── the worker side ─────────────────────────────────────────────────────────

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * The environment of every worker-side git: what git needs to reach a forge
 * (PATH, proxy settings, CA bundles) and nothing of the worker's own — a
 * worker carries model keys and database passwords git has no use for. HOME
 * is an empty directory, so no `~/.gitconfig`; hardenedGitScript scrubs
 * every GIT_* again on top.
 */
function workerEnv(root: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: join(root, ".home"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  for (const name of ["PATH", "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...extra };
}

function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string, timeoutMs = 300_000): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(file, args, { cwd, env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** Credential-free git in the staging repository. */
function stagingGit(dir: string, root: string, args: string[], input?: string): Promise<Run> {
  return run("git", ["-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", ...args], dir, workerEnv(root), input);
}

/** `body` under the hardened git, with the credential, in the staging repository. */
async function stagingCredentialed(dir: string, root: string, remote: RepoRef, token: string, body: string): Promise<Run> {
  // Env mode always: argv mode would put the token on a command line, and
  // there is no old sandbox image to be compatible with here.
  const cred = gitCredential(remote, token, "env");
  return run("sh", ["-c", hardenedGitScript(cred.url, body)], dir, workerEnv(root, cred.env ?? {}));
}

function failed(what: string, result: Run): Error {
  return new Error(`git step failed (exit ${result.code}): ${what}\n${tail(result.stderr || result.stdout)}`);
}

const locks = new Map<string, Promise<unknown>>();

/** History depth of the staging repository's first clone and of every fetch into it. */
export const STAGING_DEPTH = 50;

/** One operation at a time per staging repository — in this process and across processes: shallow and ref updates must not interleave. */
async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  const chained = previous.then(() => mine);
  locks.set(key, chained);
  await previous;
  try {
    await mkdir(dirname(key), { recursive: true, mode: 0o700 });
    const unlock = await acquireStagingLock(key);
    try {
      return await work();
    } finally {
      await unlock();
    }
  } finally {
    release();
    if (locks.get(key) === chained) locks.delete(key);
  }
}

/** Every cached ref (refs/ship-cache/<sha>) is dropped this long after it was last written. */
export const CACHE_REF_TTL_MS = 3 * 24 * 60 * 60 * 1000;
/** `git gc --prune=now` in a staging repository at most this often. */
export const GC_INTERVAL_MS = 24 * 60 * 60 * 1000;

const CACHE_TIMES = "ship-cache-times.json";

async function cacheTimes(dir: string): Promise<Record<string, number>> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, ".git", CACHE_TIMES), "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** Point refs/ship-cache/<sha> at sha and note when (the worker's clock, not a commit date the agent wrote). Call under the lock. */
async function cacheRef(dir: string, root: string, sha: string, now = Date.now()): Promise<void> {
  const updated = await stagingGit(dir, root, ["update-ref", `refs/ship-cache/${sha}`, sha]);
  // An unrecorded ref is an unpinned object: the next gc could take it mid-push.
  if (updated.code !== 0) throw failed(`pin ${sha.slice(0, 12)} in the staging repository`, updated);
  await touchCacheTimes(dir, [sha], now);
}

/** Note `shas` as used now, so maintenance keeps their cached refs (and objects) for another CACHE_REF_TTL_MS. Call under the lock. */
async function touchCacheTimes(dir: string, shas: string[], now = Date.now()): Promise<void> {
  if (shas.length === 0) return;
  const times = await cacheTimes(dir);
  for (const sha of shas) times[sha] = now;
  await writeFile(join(dir, ".git", CACHE_TIMES), JSON.stringify(times), { mode: 0o600 });
}

async function dropCacheRef(dir: string, root: string, sha: string): Promise<void> {
  await stagingGit(dir, root, ["update-ref", "-d", `refs/ship-cache/${sha}`]);
  const times = await cacheTimes(dir);
  delete times[sha];
  await writeFile(join(dir, ".git", CACHE_TIMES), JSON.stringify(times), { mode: 0o600 });
}

/**
 * Keep a staging repository from only growing: drop cached refs older than
 * CACHE_REF_TTL_MS (a ref with no recorded time is adopted as written now),
 * then `git gc --prune=now` if the last one was GC_INTERVAL_MS ago. Call
 * under the lock. Returns the refs dropped.
 */
export async function maintainStaging(dir: string, root: string, now = Date.now(), force = false): Promise<string[]> {
  const marker = join(dir, ".git", "ship-last-gc");
  const last = await stat(marker).then((s) => s.mtimeMs, () => 0);
  if (!force && now - last < GC_INTERVAL_MS) return [];
  const listed = await stagingGit(dir, root, ["for-each-ref", "--format=%(refname)", "refs/ship-cache/", "refs/ship-fetch/"]);
  const times = await cacheTimes(dir);
  const dropped: string[] = [];
  for (const ref of listed.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "")) {
    const sha = ref.startsWith("refs/ship-cache/") ? ref.slice("refs/ship-cache/".length) : undefined;
    // refs/ship-fetch/* are a crashed fetch's temporaries: never live outside the lock.
    if (sha !== undefined && times[sha] === undefined) times[sha] = now;
    if (sha !== undefined && now - times[sha]! < CACHE_REF_TTL_MS) continue;
    await stagingGit(dir, root, ["update-ref", "-d", ref]);
    if (sha !== undefined) delete times[sha];
    dropped.push(ref);
  }
  await writeFile(join(dir, ".git", CACHE_TIMES), JSON.stringify(times), { mode: 0o600 });
  await stagingGit(dir, root, ["reflog", "expire", "--expire=now", "--all"]);
  const gc = await stagingGit(dir, root, ["gc", "--prune=now", "--quiet"]);
  if (gc.code === 0) {
    await writeFile(marker, "");
    const at = new Date(now);
    await utimes(marker, at, at);
  }
  return dropped;
}

/**
 * The staging repository for a remote: created on first use by a credentialed
 * clone (which also sets its object format) at the same depth every later
 * fetch uses. `--no-local` makes a local-path remote (tests) take the same
 * transport, and so the same shallow boundary, as a forge does.
 */
async function staging(remote: RepoRef, token: string): Promise<{ dir: string; root: string }> {
  const root = stagingRoot();
  const dir = join(root, createHash("sha256").update(remote.cloneUrl).digest("hex").slice(0, 32));
  await mkdir(join(root, ".home"), { recursive: true, mode: 0o700 });
  await withLock(dir, async () => {
    if (!existsSync(join(dir, ".git"))) {
      // Clone beside it and rename into place: a crash mid-clone leaves a
      // temp dir (swept), never a half-made staging repository.
      const fresh = join(root, `.new-${basename(dir)}-${randomUUID()}`);
      await mkdir(fresh, { recursive: true, mode: 0o700 });
      try {
        const cloned = await stagingCredentialed(fresh, root, remote, token, `ship_git_clone clone --no-checkout --no-local --depth ${STAGING_DEPTH} "$SHIP_GIT_URL" . 2>&1`);
        if (cloned.code !== 0) throw failed("clone into the worker's staging repository", cloned);
        for (const [key, value] of [["gc.auto", "0"], ["core.hooksPath", "/dev/null"], ["transfer.fsckObjects", "true"]]) {
          await stagingGit(fresh, root, ["config", key!, value!]);
        }
        await writeFile(join(fresh, ".git", "ship-last-gc"), "");
        await rm(dir, { recursive: true, force: true });
        await rename(fresh, dir);
      } finally {
        await rm(fresh, { recursive: true, force: true });
      }
    } else {
      await maintainStaging(dir, root);
    }
    // Last use, for the sweep.
    const now = new Date();
    await utimes(dir, now, now).catch(() => undefined);
  });
  return { dir, root };
}

/**
 * Remove staging repositories unused for `olderThanMs` (default 7 days).
 * Called at worker start; a removed one is re-created on next use.
 */
export async function sweepGitStaging(olderThanMs = 7 * 24 * 60 * 60 * 1000, now = Date.now()): Promise<string[]> {
  const root = stagingRoot();
  const removed: string[] = [];
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    const dir = join(root, name);
    try {
      if (/^\.(?:new-[0-9a-f]{32}-|in-)[0-9a-f-]+(?:\.bundle)?$/.test(name)) {
        // A crashed clone's temp dir or a crashed push's bundle: an hour is past any live one.
        if (now - (await stat(dir)).mtimeMs >= 60 * 60 * 1000) {
          await rm(dir, { recursive: true, force: true });
          removed.push(dir);
        }
        continue;
      }
      if (/^[0-9a-f]{32}\.lock$/.test(name)) {
        // The pre-2026-12-17 lockfile (staging-lock.ts replaced it): nothing
        // reads it any more, so one a crash left behind is only litter.
        if (now - (await stat(dir)).mtimeMs >= LOCK_STALE_MS) {
          await rm(dir, { force: true });
          removed.push(dir);
        }
        continue;
      }
      if (!/^[0-9a-f]{32}$/.test(name)) continue;
      await withLock(dir, async () => {
        if (now - (await stat(dir)).mtimeMs < olderThanMs) return;
        await rm(dir, { recursive: true, force: true });
        removed.push(dir);
      });
    } catch {
      // gone already, or not ours to judge
    }
  }
  return removed;
}

/** Fetch `specs` from the remote into staging; each result is the sha, or undefined when best effort and absent. */
async function fetchIntoStaging(dir: string, root: string, remote: RepoRef, token: string, specs: FetchSpec[], depth: number, bestEffort: boolean): Promise<Array<string | undefined>> {
  const id = randomUUID();
  // A commit staging already holds (pushed from here earlier) needs no
  // network: forges often refuse a fetch by sha.
  const held = await stagingHas(dir, root, specs.map((s) => s.from).filter((f) => SHA.test(f)));
  const body = specs
    .map((spec, i) => {
      if (held.has(spec.from)) return `ship_git_plain update-ref refs/ship-fetch/${id}/${i} ${spec.from}`;
      const fetch = `ship_git fetch --no-tags --depth ${depth} "$SHIP_GIT_URL" +${spec.from}:refs/ship-fetch/${id}/${i} 2>&1`;
      return bestEffort ? `{ ${fetch} || true; }` : `${fetch} || exit $?`;
    })
    .concat(specs.map((_, i) => `printf 'SHA %s\\n' "$(ship_git_plain rev-parse --verify -q refs/ship-fetch/${id}/${i}^{commit} || echo -)"`))
    .join("\n");
  const result = await stagingCredentialed(dir, root, remote, token, body);
  if (result.code !== 0) throw failed(`fetch ${specs.map((s) => s.from).join(" ")}`, result);
  const shas = [...result.stdout.matchAll(/^SHA (\S+)$/gm)].map((m) => (SHA.test(m[1]!) ? m[1]! : undefined));
  // Every fetched tip stays referenced (refs/ship-cache/<sha>): it keeps the
  // objects, and it is what a later push bundle may exclude.
  for (const sha of shas) if (sha !== undefined) await cacheRef(dir, root, sha);
  for (let i = 0; i < specs.length; i++) await stagingGit(dir, root, ["update-ref", "-d", `refs/ship-fetch/${id}/${i}`]);
  if (!bestEffort) {
    const missing = specs.filter((_, i) => shas[i] === undefined).map((s) => s.from);
    if (missing.length > 0) throw new Error(`git step failed: the remote did not provide ${missing.join(", ")}`);
  }
  return specs.map((_, i) => shas[i]);
}

/** Every tip the staging repository holds for this remote. */
async function stagingTips(dir: string, root: string): Promise<string[]> {
  const listed = await stagingGit(dir, root, ["for-each-ref", "--format=%(objectname)", "refs/ship-cache/"]);
  return listed.code === 0 ? [...new Set(listed.stdout.split("\n").map((l) => l.trim()).filter((l) => SHA.test(l)))] : [];
}

/** Which of `shas` the staging repository has as objects. */
async function stagingHas(dir: string, root: string, shas: string[]): Promise<Set<string>> {
  if (shas.length === 0) return new Set();
  const checked = await stagingGit(dir, root, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], shas.join("\n") + "\n");
  const have = new Set<string>();
  for (const line of checked.stdout.split("\n")) {
    const [sha, type] = line.trim().split(" ");
    if (sha !== undefined && type === "commit" && SHA.test(sha)) have.add(sha);
  }
  return have;
}

/**
 * A push the worker-side credential scan refused: the objects it would
 * publish hold a worker-held credential value. Names only, never a value.
 */
export class OutgoingCredentialError extends Error {
  constructor(
    readonly names: string[],
    readonly forms: number,
  ) {
    super(
      `${CREDENTIAL_MATERIAL_CODE}: what this push would publish holds ${forms} worker-held credential value form(s) ` +
        `(${names.join(", ")}). Nothing was pushed; remove the material and rotate the credential`,
    );
    this.name = "OutgoingCredentialError";
  }
}

/** The worker-side scan's deadline. Bounded by SHIP_GIT_BUNDLE_MAX_BYTES of new objects. */
const OUTGOING_SCAN_TIMEOUT_MS = 300_000;

/**
 * The worker-side half of the exact-value scan (SHIP-02 tier 2). The forge
 * token never enters the workspace, so the workspace's own push scan cannot
 * carry it as a needle without handing it over (the 2026-12-17 live proof
 * read it from that exec's environment). The push publishes from THIS
 * staging repository, so the match runs here, over exactly the objects the
 * push would carry that staging's tips (everything already fetched from or
 * pushed to the forge) do not: every new commit, tree and blob, raw —
 * commit messages, file names, file bytes, merge commits included. Streamed
 * through a fixed-string matcher, never held whole; any producer failure is
 * a scan failure, and the caller holds the push.
 */
export async function scanOutgoingObjects(
  dir: string,
  root: string,
  sha: string,
  exclude: readonly string[],
  secrets: readonly KnownSecret[],
): Promise<{ names: string[]; forms: number }> {
  const needles = scanNeedles(secrets);
  if (needles.size === 0) return { names: [], forms: 0 };
  const list = [...needles.keys()].map((text) => ({ text, bytes: Buffer.from(text, "utf8") }));
  const keep = Math.max(...list.map((n) => n.bytes.length)) - 1;
  const found = new Set<string>();
  let carry = Buffer.alloc(0);
  const env = workerEnv(root);
  const git = ["-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0"];
  await new Promise<void>((resolve, reject) => {
    const revs = spawn("git", [...git, "rev-list", "--objects", "--no-object-names", "--ignore-missing", "--stdin"], { cwd: dir, env, stdio: ["pipe", "pipe", "ignore"] });
    const cat = spawn("git", [...git, "cat-file", "--batch"], { cwd: dir, env: { ...env, GIT_NO_REPLACE_OBJECTS: "1" }, stdio: ["pipe", "pipe", "ignore"] });
    let pending = 2;
    let failure: string | undefined;
    const timer = setTimeout(() => {
      failure ??= `timed out after ${OUTGOING_SCAN_TIMEOUT_MS / 1000}s`;
      revs.kill("SIGKILL");
      cat.kill("SIGKILL");
    }, OUTGOING_SCAN_TIMEOUT_MS);
    const done = (what: string) => (code: number | null) => {
      if (code !== 0) failure ??= `${what} exited ${code ?? "on a signal"}`;
      if (--pending === 0) {
        clearTimeout(timer);
        if (failure !== undefined) reject(new Error(failure));
        else resolve();
      }
    };
    revs.on("error", (e) => (failure ??= `rev-list: ${e.message}`));
    cat.on("error", (e) => (failure ??= `cat-file: ${e.message}`));
    revs.stdin.on("error", () => undefined);
    cat.stdin.on("error", () => undefined);
    revs.stdout.pipe(cat.stdin);
    cat.stdout.on("data", (chunk: Buffer) => {
      const hay = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
      for (const needle of list) if (!found.has(needle.text) && hay.includes(needle.bytes)) found.add(needle.text);
      carry = keep > 0 ? Buffer.from(hay.subarray(Math.max(0, hay.length - keep))) : Buffer.alloc(0);
    });
    revs.on("close", done("rev-list"));
    cat.on("close", done("cat-file"));
    revs.stdin.end(`${sha}\n${exclude.map((tip) => `^${tip}\n`).join("")}`);
  });
  const names = [...new Set([...found].map((text) => needles.get(text)!))];
  return { names, forms: found.size };
}

// ── the workspace side (credential-free, in the agent's container) ─────────

const TRANSFER_DIR = ".git/ship-transfer";

/**
 * Copy `path` from the workspace to the worker file `dest`, refusing past
 * `max` bytes: the bounded read of bounded-read.ts (dd + base64 through
 * exec, one capped chunk at a time, straight to disk), so the worker never
 * holds more than one chunk however the agent swaps the file (/dev/zero, a
 * sparse file, a FIFO); a symlink or anything not a regular file is refused.
 */
export async function pullBounded(executor: AgentExecutor, path: string, max: number, dest: string): Promise<number> {
  try {
    return await pullWorkspaceFile(executor, path, max, dest);
  } catch (e) {
    if (e instanceof BoundedReadError && e.reason === "too-large") {
      throw new Error(`repository too large to publish from outside the sandbox (over ${max} bytes; SHIP_GIT_BUNDLE_MAX_BYTES)`);
    }
    if (e instanceof BoundedReadError) throw new Error(`git step failed: the work branch bundle: ${e.message}`);
    throw e;
  }
}

/**
 * `putFile`, with the executor's refusal spelled out: the status and words
 * the sandbox daemon answered with (its own message for an oversized upload
 * is a bare `write file:`), and the per-file limit that is the usual cause.
 */
async function putWorkspaceFile(executor: AgentExecutor, path: string, data: Uint8Array | string, what: string): Promise<void> {
  try {
    await executor.putFile(path, data);
  } catch (e) {
    const status = (e as { problem?: { status?: unknown } }).problem?.status;
    const detail = (e instanceof Error ? e.message : String(e)).trim();
    const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
    throw new Error(
      `git step failed: the executor refused to write ${what} (${size} bytes) into the workspace` +
        (typeof status === "number" ? ` (status ${status})` : "") +
        `: ${detail === "" || /:$/.test(detail) ? `${detail} (no reason given)`.trim() : detail}. ` +
        `The sandbox daemon accepts at most ${SANDBOX_UPLOAD_MAX_BYTES} bytes (64 MiB) per file upload; Ship sends bundles in parts of at most ${UPLOAD_PART_BYTES} bytes.`,
      { cause: e },
    );
  }
}

async function wsExec(executor: AgentExecutor, command: string, timeoutMs = 300_000): Promise<Run> {
  const result = await executor.exec(command, { timeoutMs });
  return { code: result.timedOut === true ? 124 : result.exitCode, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Workspace ref tips (up to 2000) and which of `wanted` it already has as commits. One credential-free exec. */
async function workspaceState(executor: AgentExecutor, wanted: string[]): Promise<{ tips: string[]; has: Set<string> }> {
  const checks = wanted.map((sha) => `git cat-file -e ${sha}^{commit} 2>/dev/null && echo HAS ${sha}`).join("; ");
  const result = await wsExec(
    executor,
    `[ -d .git ] || exit 0; git for-each-ref --format='TIP %(objectname)' 2>/dev/null | head -n 2000; ${checks === "" ? "true" : checks}; true`,
    120_000,
  );
  const tips = [...result.stdout.matchAll(/^TIP (\S+)$/gm)].map((m) => m[1]!).filter((s) => SHA.test(s));
  const has = new Set([...result.stdout.matchAll(/^HAS (\S+)$/gm)].map((m) => m[1]!).filter((s) => SHA.test(s)));
  return { tips: [...new Set(tips)], has };
}

/**
 * Bring `specs` from the remote into the workspace through the worker's
 * staging repository. Returns the sha each spec resolved to on the remote —
 * the worker's answer, not the workspace's — or undefined when `bestEffort`
 * and the remote did not have it.
 */
export async function outsideFetch(
  executor: AgentExecutor,
  remote: RepoRef,
  token: string,
  specs: FetchSpec[],
  options: { depth?: number; bestEffort?: boolean; /** Tests only: the upload part size (default UPLOAD_PART_BYTES). */ uploadPartBytes?: number } = {},
): Promise<Array<string | undefined>> {
  for (const spec of specs) checkSpec(spec);
  const depth = options.depth ?? STAGING_DEPTH;
  const { dir, root } = await staging(remote, token);
  const id = randomUUID();
  const prepared = await withLock(dir, async () => {
    const shas = await fetchIntoStaging(dir, root, remote, token, specs, depth, options.bestEffort === true);
    const fetched = [...new Set(shas.filter((s): s is string => s !== undefined))];
    const ws = await workspaceState(executor, fetched);
    const need = fetched.filter((sha) => !ws.has.has(sha));
    if (need.length === 0) return { shas, bundle: null, shallow: "" };
    // Exclude what the workspace already has, as long as staging has it too
    // (a bundle's prerequisites must exist on both sides).
    const exclude = [...(await stagingHas(dir, root, ws.tips))];
    const refs = need.map((sha, i) => ({ sha, ref: `refs/ship-out/${id}/${i}` }));
    for (const { sha, ref } of refs) await stagingGit(dir, root, ["update-ref", ref, sha]);
    const file = join(root, `.out-${id}.bundle`);
    try {
      const made = await stagingGit(dir, root, ["bundle", "create", file, "--stdin"], [...refs.map((r) => r.ref), ...exclude.map((s) => `^${s}`)].join("\n") + "\n");
      if (made.code !== 0) throw failed("bundle the fetched objects for the workspace", made);
      const size = (await stat(file)).size;
      if (size > bundleMaxBytes()) {
        throw new Error(`repository too large to transfer from outside the sandbox (${size} bytes > SHIP_GIT_BUNDLE_MAX_BYTES ${bundleMaxBytes()})`);
      }
      // The staging repository's shallow boundary, limited to commits in this
      // bundle: the workspace must know they are shallow or it will look for
      // their parents and refuse the fetch.
      let shallow = "";
      const boundary = existsSync(join(dir, ".git", "shallow")) ? (await readFile(join(dir, ".git", "shallow"), "utf8")).split("\n").filter((l) => SHA.test(l.trim())) : [];
      if (boundary.length > 0) {
        const inBundle = await stagingGit(dir, root, ["rev-list", "--stdin"], [...refs.map((r) => r.ref), ...exclude.map((s) => `^${s}`)].join("\n") + "\n");
        const listed = new Set(inBundle.stdout.split("\n").map((l) => l.trim()));
        shallow = boundary.filter((sha) => listed.has(sha.trim())).join("\n");
      }
      return { shas, bundle: { bytes: await readFile(file), refs }, shallow };
    } finally {
      await rm(file, { force: true });
      for (const { ref } of refs) await stagingGit(dir, root, ["update-ref", "-d", ref]);
    }
  });

  const { shas } = prepared;
  const assign: string[] = [];
  const verify: string[] = [];
  specs.forEach((spec, i) => {
    const sha = shas[i];
    if (sha === undefined) return;
    verify.push(`[ "$(git rev-parse --verify -q ${spec.to}^{commit})" = ${sha} ] || { echo "ship: ${spec.to} is not ${sha} after the transfer" >&2; exit 1; }`);
  });
  if (prepared.bundle !== null) {
    const bundlePath = `${TRANSFER_DIR}/${id}.bundle`;
    const shallowPath = `${TRANSFER_DIR}/${id}.shallow`;
    // The bundle goes over in parts: one putFile is capped by the sandbox
    // daemon (SANDBOX_UPLOAD_MAX_BYTES), far below SHIP_GIT_BUNDLE_MAX_BYTES.
    // The workspace concatenates them and checks the sha256 the worker took.
    const bytes = prepared.bundle.bytes;
    const partBytes = Math.max(1, Math.floor(options.uploadPartBytes ?? UPLOAD_PART_BYTES));
    const count = Math.max(1, Math.ceil(bytes.byteLength / partBytes));
    const parts = Array.from({ length: count }, (_, i) => `${TRANSFER_DIR}/${id}.part${String(i).padStart(4, "0")}`);
    const digest = createHash("sha256").update(bytes).digest("hex");
    await wsExec(executor, `mkdir -p ${TRANSFER_DIR}`, 60_000);
    try {
      for (let i = 0; i < count; i++) {
        await putWorkspaceFile(executor, parts[i]!, bytes.subarray(i * partBytes, (i + 1) * partBytes), `bundle part ${i + 1} of ${count}`);
      }
      await putWorkspaceFile(executor, shallowPath, prepared.shallow === "" ? "" : `${prepared.shallow}\n`, "the shallow boundary");
    } catch (e) {
      await wsExec(executor, `rm -f ${TRANSFER_DIR}/${id}.*`, 60_000).catch(() => undefined);
      throw e;
    }
    const bySha = new Map(prepared.bundle.refs.map((r) => [r.sha, r.ref]));
    specs.forEach((spec, i) => {
      const sha = shas[i];
      if (sha === undefined) return;
      const viaBundle = bySha.get(sha);
      assign.push(viaBundle !== undefined ? `+${viaBundle}:${spec.to}` : "");
    });
    const refspecs = assign.filter((a) => a !== "");
    const direct = specs
      .map((spec, i) => ({ spec, sha: shas[i] }))
      .filter((x): x is { spec: FetchSpec; sha: string } => x.sha !== undefined && !bySha.has(x.sha))
      .map(({ spec, sha }) => `git update-ref ${spec.to} ${sha}`);
    const script = [
      `cat ${parts.join(" ")} > ${bundlePath} || { rm -f ${TRANSFER_DIR}/${id}.*; exit 1; }`,
      `rm -f ${parts.join(" ")}`,
      `_ship_sum=$( { sha256sum ${bundlePath} || shasum -a 256 ${bundlePath} || openssl dgst -sha256 -r ${bundlePath}; } 2>/dev/null | head -n 1 | cut -d' ' -f1)`,
      `[ "$_ship_sum" = ${digest} ] || { echo "ship: the reassembled bundle (${bytes.byteLength} bytes in ${count} parts) has sha256 \${_ship_sum:-unknown}, not ${digest}" >&2; rm -f ${TRANSFER_DIR}/${id}.*; exit 1; }`,
      // Shallow entries only for commits the workspace does not have yet.
      `while read -r s; do [ -n "$s" ] || continue; git cat-file -e "$s" 2>/dev/null || echo "$s" >> .git/shallow; done < ${shallowPath}`,
      `git fetch --no-tags --no-write-fetch-head -q ${bundlePath} ${refspecs.map((r) => shellQuote(r)).join(" ")} 2>&1 || { rc=$?; rm -f ${TRANSFER_DIR}/${id}.*; exit $rc; }`,
      `rm -f ${TRANSFER_DIR}/${id}.*`,
      ...direct,
      ...verify,
    ].join("\n");
    const applied = await wsExec(executor, script);
    if (applied.code !== 0) throw failed("fetch the transferred bundle in the workspace", applied);
  } else {
    // Everything is already in the workspace: point the refs at it.
    const script = [
      ...specs.map((spec, i) => (shas[i] !== undefined ? `git update-ref ${spec.to} ${shas[i]}` : "")).filter((l) => l !== ""),
      ...verify,
    ].join("\n");
    if (script !== "") {
      const applied = await wsExec(executor, script, 120_000);
      if (applied.code !== 0) throw failed("update the workspace refs", applied);
    }
  }
  return shas;
}

/** The remote's default branch, asked from the worker. */
export async function outsideDefaultBranch(remote: RepoRef, token: string): Promise<string> {
  const { dir, root } = await staging(remote, token);
  const result = await withLock(dir, () => stagingCredentialed(dir, root, remote, token, 'ship_git ls-remote --symref "$SHIP_GIT_URL" HEAD 2>&1'));
  if (result.code !== 0) throw failed("ask the remote for its default branch", result);
  const branch = /^ref: refs\/heads\/([A-Za-z0-9._/-]+)\s+HEAD$/m.exec(result.stdout)?.[1];
  if (branch === undefined) throw new Error("git step failed: the remote did not name a default branch");
  return branch;
}

/**
 * Stand the workspace up as a clone of `remote`'s default branch (depth 50),
 * origin set to the credential-free URL, on the default branch. The end state
 * matches `git clone --depth 50`'s for everything Ship reads.
 */
export async function outsideClone(executor: AgentExecutor, remote: RepoRef, token: string): Promise<string> {
  const branch = await outsideDefaultBranch(remote, token);
  const init = await wsExec(
    executor,
    // `git clone` refuses a non-empty directory, and callers rely on that:
    // a cold clone into a volume that already holds one must fail, not adopt it.
    `[ -z "$(ls -A . 2>/dev/null)" ] || { echo "fatal: destination path '.' already exists and is not an empty directory" >&2; exit 128; }; ` +
    `git init -q . && git symbolic-ref HEAD refs/heads/${branch} && git remote add origin ${shellQuote(remote.cloneUrl)} 2>/dev/null || git remote set-url origin ${shellQuote(remote.cloneUrl)}`,
    120_000,
  );
  if (init.code !== 0) throw failed("initialise the workspace repository", init);
  await outsideFetch(executor, remote, token, [{ from: `refs/heads/${branch}`, to: `refs/remotes/origin/${branch}` }], { depth: STAGING_DEPTH });
  const checkout = await wsExec(
    executor,
    `git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/${branch} && git checkout -q -B ${branch} refs/remotes/origin/${branch} && git branch -q --set-upstream-to=origin/${branch} ${branch} 2>/dev/null; git rev-parse --abbrev-ref HEAD`,
    300_000,
  );
  if (checkout.code !== 0) throw failed("check out the default branch", checkout);
  return branch;
}

/**
 * Push `sha` to `refs/heads/<branch>` on the remote from the worker's staging
 * repository. `lease` makes it a force-with-lease against that sha; `bases`
 * are branches refreshed into staging first, so their tips can be the
 * bundle's prerequisites.
 */
export async function outsidePush(
  executor: AgentExecutor,
  remote: RepoRef,
  token: string,
  options: {
    sha: string;
    branch: string;
    lease?: string;
    bases?: string[];
    /** Further worker-held credentials the outgoing objects must not carry (this push's own token is always matched). */
    secrets?: readonly KnownSecret[];
  },
): Promise<void> {
  if (!SHA.test(options.sha)) throw new Error(`refusing to push ${JSON.stringify(options.sha)}: not a full commit id`);
  if (options.lease !== undefined && !SHA.test(options.lease)) throw new Error("refusing a lease that is not a full commit id");
  const branch = checkRef("branch", `refs/heads/${options.branch}`, REMOTE_REF);
  const { dir, root } = await staging(remote, token);
  const id = randomUUID();

  // 1. What staging holds: refresh the bases (best effort), then its tips.
  const { present, tips } = await withLock(dir, async () => {
    const bases = [...new Set(options.bases ?? [])].map((b) => checkRef("base", `refs/heads/${b}`, REMOTE_REF));
    if (bases.length > 0) {
      await fetchIntoStaging(dir, root, remote, token, bases.map((from) => ({ from, to: "refs/ship-unused" })), STAGING_DEPTH, true).catch(() => undefined);
    }
    const present = (await stagingHas(dir, root, [options.sha])).has(options.sha);
    const tips = await stagingTips(dir, root);
    // Everything this push relies on between here and step 3 — the tips the
    // workspace bundle will exclude, and the sha itself if staging has it —
    // is marked used now, and the sha pinned by a ref: maintenance in another
    // process (or a later staging() call) must not expire or gc them while
    // the workspace is still bundling.
    await touchCacheTimes(dir, tips);
    if (present && !tips.includes(options.sha)) await cacheRef(dir, root, options.sha);
    return { present, tips };
  });

  // 2. Unless staging already has the commit, the workspace bundles it —
  //    credential-free — excluding every staging tip it also has.
  if (!present) {
    const bundlePath = `${TRANSFER_DIR}/${id}.bundle`;
    const notPath = `${TRANSFER_DIR}/${id}.not`;
    await wsExec(executor, `mkdir -p ${TRANSFER_DIR}`, 60_000);
    await putWorkspaceFile(executor, notPath, tips.length > 0 ? `${tips.join("\n")}\n` : "", "the staging tips");
    const made = await wsExec(
      executor,
      [
        `git cat-file -e ${options.sha}^{commit} || { echo "ship: the workspace does not have ${options.sha}" >&2; exit 1; }`,
        `git update-ref refs/ship-out/${id} ${options.sha}`,
        `{ echo refs/ship-out/${id}; while read -r s; do [ -n "$s" ] && git cat-file -e "$s^{commit}" 2>/dev/null && echo "^$s"; done < ${notPath}; } > ${TRANSFER_DIR}/${id}.revs`,
        `git bundle create ${bundlePath} --stdin < ${TRANSFER_DIR}/${id}.revs >&2; rc=$?`,
        `git update-ref -d refs/ship-out/${id}`,
        `[ $rc -eq 0 ] || { rm -f ${TRANSFER_DIR}/${id}.*; exit $rc; }`,
        `wc -c < ${bundlePath}`,
      ].join("\n"),
    );
    if (made.code !== 0) throw failed("bundle the work branch in the workspace", made);
    const announced = Number(made.stdout.trim().split("\n").pop());
    const max = bundleMaxBytes();
    if (!Number.isFinite(announced) || announced > max) {
      await wsExec(executor, `rm -f ${TRANSFER_DIR}/${id}.*`, 60_000);
      throw new Error(`repository too large to publish from outside the sandbox (${announced} bytes > SHIP_GIT_BUNDLE_MAX_BYTES ${max})`);
    }
    // The workspace is the agent's: the file read may not be the file sized.
    // Read it back capped, straight to disk; never getFile (whole file in memory).
    const file = join(root, `.in-${id}.bundle`);
    try {
      try {
        await pullBounded(executor, bundlePath, max, file);
      } finally {
        await wsExec(executor, `rm -f ${TRANSFER_DIR}/${id}.*`, 60_000);
      }
      await withLock(dir, async () => {
        const verified = await stagingGit(dir, root, ["bundle", "verify", "-q", file]);
        if (verified.code !== 0) throw failed("verify the work branch bundle (does the workspace hold history the worker never fetched?)", verified);
        const heads = await stagingGit(dir, root, ["bundle", "list-heads", file]);
        const named = heads.stdout.trim().split("\n").filter((l) => l !== "");
        if (named.length !== 1 || named[0] !== `${options.sha} refs/ship-out/${id}`) {
          throw new Error(`git step failed: the work branch bundle names ${JSON.stringify(named)}, not ${options.sha}`);
        }
        const fetched = await stagingGit(dir, root, ["-c", "transfer.fsckObjects=true", "fetch", "--no-tags", "--no-write-fetch-head", "-q", file, `+refs/ship-out/${id}:refs/ship-cache/${options.sha}`]);
        if (fetched.code !== 0) throw failed("fetch the work branch bundle into staging", fetched);
        const landed = await stagingGit(dir, root, ["rev-parse", "--verify", "-q", `refs/ship-cache/${options.sha}^{commit}`]);
        if (landed.stdout.trim() !== options.sha) {
          await dropCacheRef(dir, root, options.sha);
          throw new Error(`git step failed: staging holds ${landed.stdout.trim()} where ${options.sha} was expected`);
        }
      });
    } finally {
      await rm(file, { force: true });
    }
  }

  // 3. The push itself: from staging, with the credential, on the worker.
  //    A push the forge refused leaves nothing cached: the ref (if this push
  //    made it) goes, and the next gc takes the objects.
  const lease = options.lease !== undefined ? `--force-with-lease=${branch}:${options.lease} ` : "";
  const cachedBefore = tips.includes(options.sha);
  const scanSecrets: KnownSecret[] = [
    ...(token !== "" ? [{ name: "git-token", value: token }, { name: "git-token", value: `${token}:` }] : []),
    ...(options.secrets ?? []),
  ];
  const scanMode = credentialScanMode();
  const pushed = await withLock(dir, async () => {
    await cacheRef(dir, root, options.sha);
    // The worker-side credential scan, before anything leaves: the objects
    // this push would publish, matched for the worker-held credentials
    // (this push's token, and whatever the caller adds). Under
    // SHIP_CREDENTIAL_SCAN=warn a finding is logged and the push proceeds;
    // =off skips it; a scan that could not run holds the push.
    if (scanMode !== "off") {
      let verdict: { names: string[]; forms: number };
      try {
        verdict = await scanOutgoingObjects(dir, root, options.sha, tips, scanSecrets);
      } catch (error) {
        if (!cachedBefore) await dropCacheRef(dir, root, options.sha);
        throw new Error(`${CREDENTIAL_SCAN_CODE}: the worker-side credential scan over this push could not run (${error instanceof Error ? error.message : String(error)}); nothing was pushed`);
      }
      if (verdict.names.length > 0) {
        const refusal = new OutgoingCredentialError(verdict.names, verdict.forms);
        if (scanMode === "warn") {
          console.warn(`SHIP_CREDENTIAL_SCAN=warn: pushed ${options.sha.slice(0, 12)} despite: ${refusal.message}`);
        } else {
          if (!cachedBefore) await dropCacheRef(dir, root, options.sha);
          throw refusal;
        }
      }
    }
    const result = await stagingCredentialed(dir, root, remote, token, `ship_git push ${lease}"$SHIP_GIT_URL" ${options.sha}:${branch} 2>&1`);
    if (result.code !== 0 && !cachedBefore) await dropCacheRef(dir, root, options.sha);
    return result;
  });
  if (pushed.code !== 0) throw failed(`push ${options.sha.slice(0, 12)} to ${branch}`, pushed);
}
