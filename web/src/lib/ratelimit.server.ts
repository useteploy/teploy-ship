/**
 * In-process rate limiting for the unauthenticated login surface.
 *
 * `/login` is exempt from the auth middleware (it has to be), performs a scrypt
 * derivation on EVERY attempt including misses (deliberately — it hides which
 * usernames exist), and had no limit of any kind: unlimited guesses, plus an
 * unauthenticated way to make the process do unbounded scrypt work on libuv's
 * threadpool, competing with the store I/O the rest of the app needs.
 *
 * The shape matters as much as the existence. OWASP's guidance on lockouts is
 * that an aggressive one is itself a denial-of-service vector — an attacker who
 * can lock accounts (or, worse, lock everyone) has found a cheaper attack than
 * the one being prevented. So this deliberately does NOT hard-lock on anything
 * an attacker can choose:
 *
 *   per client IP  — lockout, but only when a declared proxy makes the address
 *                    trustworthy. The attacker is the one locked out.
 *   per username   — increasing delay, never a lock. Otherwise anyone who knows
 *                    a username can lock its owner out at will.
 *   no trusted IP  — NO lockout at all. A shared bucket would mean ten failures
 *                    from anywhere logs the whole instance out, which is a
 *                    self-inflicted outage. Delay plus the concurrency ceiling
 *                    carry it instead.
 *   the process    — one bucket of FAILURES, delay only (audit 2026-12, S-7).
 *                    The master token signs in under ANY username, so a guess
 *                    at it never accumulates in one per-username bucket: a new
 *                    name per attempt kept every bucket under its limit. Only
 *                    failures are counted, so an instance nobody is attacking
 *                    is never slowed, whatever its sign-in volume.
 *
 * Two rules about resetting (same audit): a SUCCESS clears a bucket only when
 * the key identifies the caller — a trustworthy client address, or the
 * username just proven. The shared unidentified-client bucket is nobody's to
 * clear: anyone holding one valid account could otherwise reset the count an
 * attacker was running up.
 *
 * In-process rather than in Nucleus on purpose: this has to keep working when
 * the database is the thing under strain.
 */

import { createHash } from "node:crypto";

interface Bucket {
  /**
   * Attempt timestamps within the window, oldest first, and never more than
   * `limit + DELAY_STEPS` of them (review of the 2026-12 audit fixes): a
   * flood on a key that never locks — the shared unidentified-client bucket,
   * a username, the process-wide failures — used to keep one number per
   * attempt for the whole window, so the bucket grew with the flood and every
   * attempt paid a filter over all of it. The most recent ones are the last to
   * expire, so keeping only those still gives the exact count past the limit
   * up to the point where the delay stops growing — past it, more precision
   * would change nothing.
   */
  hits: number[];
  /** Set while a lockout is in force. */
  lockedUntil?: number;
}

const buckets = new Map<string, Bucket>();

/**
 * The map's ceiling (review of the 2026-12 audit fixes). Each attempt can
 * name a new key — one username per guess — so a sweep of only EMPTY buckets
 * (the old rule) freed nothing during a flood. Past SWEEP_AT, buckets whose
 * newest hit has left the window and that hold no lock are dropped; past
 * MAX_BUCKETS, the least recently touched unlocked buckets go too.
 */
export const SWEEP_AT = 10_000;
export const MAX_BUCKETS = 20_000;

/** Insert as most recently touched: Map keeps insertion order, so the oldest entries are the least recently used. */
function touch(key: string, bucket: Bucket): void {
  buckets.delete(key);
  buckets.set(key, bucket);
}

let lastSweep = 0;

function sweep(now: number, windowMs: number): void {
  if (buckets.size <= SWEEP_AT) return;
  // The full pass at most ten times a window; the ceiling below is cheap (it stops at the first eviction it needs).
  if (now - lastSweep >= windowMs / 10) {
    lastSweep = now;
    for (const [k, b] of buckets) {
      const locked = (b.lockedUntil ?? 0) > now;
      const newest = b.hits[b.hits.length - 1];
      if (!locked && (newest === undefined || now - newest >= windowMs)) buckets.delete(k);
    }
  }
  if (buckets.size <= MAX_BUCKETS) return;
  for (const [k, b] of buckets) {
    if (buckets.size <= MAX_BUCKETS) break;
    if ((b.lockedUntil ?? 0) > now) continue;
    buckets.delete(k);
  }
}

/** The username bucket's key: hashed, so its length is fixed whatever was typed. */
export function userKey(username: string): string {
  return `user:${createHash("sha256").update(username.toLowerCase()).digest("hex").slice(0, 32)}`;
}

export interface RateLimitConfig {
  /** Attempts allowed per window, per key. */
  limit: number;
  windowMs: number;
  /** How long a key is locked out once it exceeds the limit. */
  lockoutMs: number;
  /** Password verifications allowed to be in flight at once, process-wide. */
  maxConcurrent: number;
}

export const loginLimits: RateLimitConfig = {
  limit: 10,
  windowMs: 5 * 60_000,
  lockoutMs: 5 * 60_000,
  maxConcurrent: 4,
};

/**
 * Failures, process-wide. Twenty before the delay starts: a team mistyping
 * after a password change is not an attack, a thousand guesses at the master
 * token are.
 */
export const loginFailureLimits: RateLimitConfig = { ...loginLimits, limit: 20 };
export const LOGIN_FAILURES_KEY = "login:failures";

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the caller may try again (only when blocked). */
  retryAfterSeconds?: number;
  /** Artificial delay to apply before answering, for keys that must not lock. */
  delayMs?: number;
}

/**
 * Record an attempt for `key`.
 *
 * `lockable` decides the response to going over the limit: a hard lock (safe
 * only when the key identifies the ATTACKER, i.e. a trustworthy client
 * address) or an increasing delay (everything else). Delay still makes
 * guessing impractical without handing anyone an outage button.
 */
export function checkRateLimit(
  key: string,
  now = Date.now(),
  config: RateLimitConfig = loginLimits,
  lockable = false,
): RateLimitResult {
  const bucket = buckets.get(key) ?? { hits: [] };
  if (bucket.lockedUntil !== undefined && bucket.lockedUntil > now) {
    return { allowed: false, retryAfterSeconds: Math.ceil((bucket.lockedUntil - now) / 1000) };
  }
  bucket.hits = bucket.hits.filter((t) => now - t < config.windowMs);
  bucket.hits.push(now);
  const cap = config.limit + DELAY_STEPS;
  if (bucket.hits.length > cap) bucket.hits.splice(0, bucket.hits.length - cap);
  if (bucket.hits.length > config.limit) {
    if (lockable) {
      bucket.lockedUntil = now + config.lockoutMs;
      bucket.hits = [];
      touch(key, bucket);
      return { allowed: false, retryAfterSeconds: Math.ceil(config.lockoutMs / 1000) };
    }
    // Over the limit but not lockable: slow it down instead. Capped, so a
    // flood cannot pin requests open and exhaust connections either.
    touch(key, bucket);
    sweep(now, config.windowMs);
    return { allowed: true, delayMs: delayFor(bucket.hits.length - config.limit) };
  }
  delete bucket.lockedUntil;
  touch(key, bucket);
  sweep(now, config.windowMs);
  return { allowed: true };
}

/** Excess attempts past which the delay no longer grows (250 ms doubling, capped at 5 s). */
export const DELAY_STEPS = 5;

/** Over the limit but not lockable: the delay the `over`-th excess attempt pays. Capped, so a flood cannot pin requests open either. */
function delayFor(over: number): number {
  return Math.min(250 * 2 ** Math.min(over, DELAY_STEPS), 5000);
}

/**
 * The delay the NEXT attempt on `key` would pay, without recording an attempt.
 *
 * For a bucket only FAILURES are recorded in (loginFailureLimits): the attempt
 * about to run must feel the delay those failures earned, but must not count
 * as one of them before it has failed.
 */
export function pendingDelay(key: string, now = Date.now(), config: RateLimitConfig = loginLimits): number {
  const hits = (buckets.get(key)?.hits ?? []).filter((t) => now - t < config.windowMs).length;
  return hits > config.limit ? delayFor(hits - config.limit) : 0;
}

/** A successful login clears the key, so a legitimate user is never punished for typos. */
export function clearRateLimit(key: string): void {
  buckets.delete(key);
}

/** Test seam: how many attempt timestamps `key` holds. */
export function storedHits(key: string): number {
  return buckets.get(key)?.hits.length ?? 0;
}

/** Test seam: how many buckets are held. */
export function bucketCount(): number {
  return buckets.size;
}

/** Test seam. */
export function resetRateLimits(): void {
  buckets.clear();
  lastSweep = 0;
}

let inFlight = 0;

/**
 * Run `fn` under a process-wide concurrency ceiling.
 *
 * Rejecting past the ceiling is the point: scrypt is CPU-bound work on the
 * threadpool, so a burst of login attempts could otherwise starve every other
 * async file and database operation in the process. Shedding load here keeps
 * the rest of the dashboard responsive while a flood is in progress.
 */
export async function withVerifySlot<T>(
  fn: () => Promise<T>,
  config: RateLimitConfig = loginLimits,
): Promise<{ shed: true } | { shed: false; value: T }> {
  // A discriminated result, not null: "we refused to do the work" and "the
  // password was wrong" are different answers and must not collapse into one,
  // or a user hitting a busy server is told their credentials are bad.
  if (inFlight >= config.maxConcurrent) return { shed: true };
  inFlight += 1;
  try {
    return { shed: false, value: await fn() };
  } finally {
    inFlight -= 1;
  }
}

/**
 * Client identity for limiting, and whether it is trustworthy enough to lock.
 *
 * The forwarded address is only believed when the operator has declared a
 * proxy. Without one there is no per-client identity at all — and crucially the
 * answer to that is NOT "put everyone in one bucket", which would let any
 * failed-login flood lock the whole instance out. It is "do not lock anyone".
 */
export function clientKey(request: Request, trustProxy: boolean): { key: string; lockable: boolean } {
  if (trustProxy) {
    const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded !== undefined && forwarded !== "") return { key: `ip:${forwarded}`, lockable: true };
  }
  return { key: "ip:unidentified", lockable: false };
}

/** Sleep, for applying a rate-limit delay. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
