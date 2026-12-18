/**
 * The cross-process lock on a worker-side git staging repository (SHIP-02
 * tier 2, git-outside.ts).
 *
 * WHY NOT A LOCKFILE. The first version was `<dir>.lock`, created O_EXCL,
 * whose stale holder (a crashed worker) was taken over by renaming the file
 * aside, checking that what moved was the file judged stale, and otherwise
 * linking it back. Every step of that is atomic, and the whole is not: with
 * three processes, the one that moved a LIVE lock aside by mistake reopens
 * the name, a third creates its own lock there before the link-back, the
 * link-back fails EEXIST, and two processes hold the lock. Any scheme that
 * removes or replaces the lock file to take it over has a window like that,
 * because "the file I judged" and "the file at this name now" cannot be
 * compared and swapped in one step on a filesystem.
 *
 * GENERATIONS. Here nothing ever removes, renames or rewrites a lock someone
 * else may hold. The lock is a directory `<dir>.locks/` of generation files
 * `0`, `1`, `2`, …, each written by exactly one process. The holder is the
 * writer of the HIGHEST generation, unless that generation is released
 * (`<n>.free` exists) or stale (its holder's pid is gone on this host and
 * boot, or it is older than LOCK_STALE_MS). To acquire, a process reads the
 * directory, and when the top generation `t` is free or stale, creates `t+1`
 * with link(2) from a temp file it has already written — link fails EEXIST,
 * so of every process that judged `t` takeable exactly one creates `t+1`, and
 * the file appears with its content complete.
 *
 * Old generations are collected by each new holder, so a process acting on a
 * view from long ago could re-create a number below the top. That is why the
 * creator re-reads the directory after creating `t+1` and holds only if
 * nothing higher exists; otherwise it removes its file and retries. The top
 * generation itself is never removed by anyone — not by collection (which
 * only removes numbers below the collector's own), and not by a backing-off
 * creator (whose number is below the top it saw) — so that re-read cannot
 * miss a live holder.
 *
 * Mutual exclusion then rests on link(2)'s EEXIST and on readdir seeing a
 * file whose link completed: local POSIX filesystems (ext4, xfs, APFS)
 * guarantee both. Liveness: a released, dead or aged-out top generation is
 * taken over by the next poll. A holder judged stale by the age rule while
 * still alive is the one way to two holders — inherent to any timeout, the
 * reason the age is 30 minutes against a 300-second step timeout, and why
 * pids are judged first.
 *
 * Never remove `<dir>.locks/` itself while anything may use the staging
 * repository: an empty directory reads as "no holder".
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { link, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

/** A lock older than this is a crashed holder's, whatever its pid says (every staging step has a 300 s timeout). */
export const LOCK_STALE_MS = 30 * 60 * 1000;

/** A crashed acquirer's temp file (written, never linked) is removed after this. */
const TEMP_STALE_MS = 60 * 60 * 1000;

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * This machine, as a lock holder names it: hostname plus, where Linux has
 * one, the boot id — a pid is only meaningful on the host (and boot) that
 * issued it, so liveness is judged only for a holder from here.
 */
export function lockHost(): string {
  let boot = "";
  try {
    boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    // not Linux: the hostname alone
  }
  return `${hostname()}/${boot}`.replace(/\s+/g, "_");
}

/**
 * Whether the lock content `held` (written `<host> <pid> <uuid>`) belongs to
 * a holder that is gone. A holder from another host (or an earlier boot) is
 * never judged by pid: only the age rule applies to it.
 */
export function lockHolderGone(held: string, here = lockHost()): boolean {
  const [host, pidText] = held.trim().split(" ");
  if (host === undefined || pidText === undefined || host !== here) return false;
  const pid = Number(pidText);
  return pid !== process.pid && !alive(pid);
}

/** The highest generation number among `names`, or -1 when there is none. */
function topGeneration(names: string[]): number {
  let top = -1;
  for (const name of names) {
    if (!/^\d{1,15}$/.test(name)) continue;
    const n = Number(name);
    if (n > top) top = n;
  }
  return top;
}

/** Whether generation `n` (the top one, as read in `names`) may be taken over. */
async function takeable(locks: string, names: string[], n: number, staleMs: number): Promise<boolean> {
  if (n < 0 || names.includes(`${n}.free`)) return true;
  const path = join(locks, String(n));
  // The content is complete: a generation appears by link(2) of a written file.
  const [held, info] = await Promise.all([readFile(path, "utf8").catch(() => undefined), stat(path).catch(() => undefined)]);
  // Gone between the readdir and now: collected by a newer holder, so not the top any more. Re-read.
  if (held === undefined || info === undefined) return false;
  return lockHolderGone(held) || Date.now() - info.mtimeMs > staleMs;
}

/**
 * Create generation `n` holding `token`, atomically and exclusively: written
 * to a temp file first, then hard-linked to its name (EEXIST when anyone else
 * created `n`, ever — unless it was since collected, which the caller's
 * re-read handles). Exported for the tests.
 */
export async function claimGeneration(locks: string, n: number, token: string): Promise<boolean> {
  const temp = join(locks, `.tmp-${randomUUID()}`);
  await writeFile(temp, token, { mode: 0o600 });
  try {
    await link(temp, join(locks, String(n)));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    await rm(temp, { force: true });
  }
}

/** Remove generations below `mine` (never the top: `mine` is it) and crashed acquirers' temp files. */
async function collect(locks: string, mine: number): Promise<void> {
  for (const name of await readdir(locks).catch(() => [] as string[])) {
    const gen = /^(\d{1,15})(?:\.free)?$/.exec(name);
    if (gen !== null) {
      if (Number(gen[1]) < mine) await rm(join(locks, name), { force: true });
      continue;
    }
    if (name.startsWith(".tmp-")) {
      const info = await stat(join(locks, name)).catch(() => undefined);
      if (info !== undefined && Date.now() - info.mtimeMs > TEMP_STALE_MS) await rm(join(locks, name), { force: true });
    }
  }
}

export interface StagingLockOptions {
  /** Age past which a holder is presumed crashed (default LOCK_STALE_MS). */
  staleMs?: number;
  /** Longest wait between polls while the lock is held (default 1000 ms). */
  pollMaxMs?: number;
}

/**
 * Take the cross-process lock for `dir` (a staging repository path), waiting
 * as long as a live holder holds it. Returns the release function.
 */
export async function acquireStagingLock(dir: string, options: StagingLockOptions = {}): Promise<() => Promise<void>> {
  const locks = `${dir}.locks`;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const pollMaxMs = options.pollMaxMs ?? 1000;
  await mkdir(locks, { recursive: true, mode: 0o700 });
  const token = `${lockHost()} ${process.pid} ${randomUUID()}\n`;
  for (let attempt = 0; ; attempt++) {
    const names = await readdir(locks);
    const top = topGeneration(names);
    if (await takeable(locks, names, top, staleMs)) {
      const mine = top + 1;
      if (await claimGeneration(locks, mine, token)) {
        if (topGeneration(await readdir(locks)) === mine) {
          await collect(locks, mine);
          return async () => {
            await writeFile(join(locks, `${mine}.free`), "", { flag: "wx", mode: 0o600 }).catch(() => undefined);
          };
        }
        // A re-created, long-collected number below the real top: not ours to hold.
        await rm(join(locks, String(mine)), { force: true });
      }
      continue;
    }
    const wait = Math.min(25 * 2 ** Math.min(attempt, 6), pollMaxMs);
    await new Promise((r) => setTimeout(r, wait / 2 + Math.random() * (wait / 2)));
  }
}
