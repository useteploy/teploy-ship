import { mkdir, readFile, appendFile } from "node:fs/promises";
import { join } from "node:path";

import type { NucleusPgwire } from "./nucleus-pgwire.js";
import { stateDir } from "./run-store.js";

/**
 * Seen-delivery ledger — replay protection for the public webhook receivers.
 *
 * HMAC proves a body came from someone holding the secret. It does NOT prove
 * the body is fresh: a captured delivery stays valid forever and can be resent
 * as many times as the attacker likes. Slack bounds this with a five-minute
 * timestamp window, but the git forges do not, and even Slack's window allows
 * repeats inside it.
 *
 * Every forge stamps a unique delivery id, so claiming that id before acting
 * turns "authentic" into "authentic and processed once". Task dedupe already
 * collapses most repeats, but it only helps where the replay maps onto the same
 * dedupeKey — a re-delivered comment on a dismissed task would otherwise create
 * a fresh run.
 *
 * Entries expire: a ledger that grows forever is its own outage.
 */
export interface DeliveryLog {
  /** Record this delivery. True iff THIS caller claimed it (i.e. it is new). */
  claim(source: string, deliveryId: string): Promise<boolean>;
  /**
   * Give a claim back: the receiver claimed the delivery, then failed to
   * process it, and the sender's retry must be processed rather than answered
   * "duplicate". Best-effort; optional so structural test doubles keep working.
   */
  release?(source: string, deliveryId: string): Promise<void>;
}

/** How long a delivery id is remembered. Far longer than any forge retries. */
export const DELIVERY_TTL_S = 7 * 24 * 60 * 60;

/** Day files the file ledger consults: enough to cover DELIVERY_TTL_S whatever the time of day. */
const FILE_DAYS = Math.ceil(DELIVERY_TTL_S / 86_400) + 1;

/**
 * File-backed: an append-only log per UTC day, with every day inside the TTL
 * consulted on read. Day bucketing is the expiry — old files simply stop
 * being read (and can be deleted by anything that cleans the state dir).
 *
 * Best-effort across processes, like the other file stores: file mode is the
 * single-process dev path, and a multi-process deployment runs on Nucleus where
 * the claim is a genuine atomic setNX.
 */
export class FileDeliveryLog implements DeliveryLog {
  #dir: string;
  // Serializes read-and-claim within this process: without it, two concurrent
  // claims for the same key can both pass #seen before either appends, and
  // both return true (duplicate delivery past the replay ledger). The
  // cross-process restriction below still applies — this lock is per process.
  #claimLock: Promise<unknown> = Promise.resolve();

  constructor(dir = join(stateDir(), "deliveries")) {
    this.#dir = dir;
  }

  #path(day: string): string {
    return join(this.#dir, `${day}.log`);
  }

  async #seen(key: string, days: string[]): Promise<boolean> {
    let state = false;
    // Oldest first, so a later day's release (or re-claim) wins.
    for (const day of [...days].reverse()) {
      let raw: string;
      try {
        raw = await readFile(this.#path(day), "utf8");
      } catch (err) {
        // An absent day file is an empty ledger. Any other read failure
        // (permissions, I/O) must not fail replay protection open: treating
        // it as unseen would let the claim record and accept a delivery
        // whose history could not be inspected.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        raw = "";
      }
      // The LAST mention of the key decides: a release appends "-key", so a
      // claim followed by a release reads as unseen.
      for (const line of raw.split("\n")) {
        if (line === key) state = true;
        else if (line === `-${key}`) state = false;
      }
    }
    return state;
  }

  async claim(source: string, deliveryId: string): Promise<boolean> {
    const key = `${source}:${deliveryId}`;
    // Chain onto the previous claim so reads and appends never interleave
    // within this process, whatever caller concurrency looks like.
    const release = this.#claimLock;
    let settle: () => void = () => {};
    this.#claimLock = new Promise<void>((resolve) => (settle = resolve));
    await release;
    try {
      const now = new Date();
      const today = now.toISOString().slice(0, 10);
      // Every day file inside the TTL, not just today and yesterday: the
      // receivers refuse a payload older than DELIVERY_TTL_S by its own
      // timestamps, so the ledger must remember a claim at least that long or
      // a replay on day three would be "new" here.
      const days = Array.from({ length: FILE_DAYS }, (_, i) => new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10));
      if (await this.#seen(key, days)) return false;
      await mkdir(this.#dir, { recursive: true });
      await appendFile(this.#path(today), key + "\n");
      return true;
    } finally {
      settle();
    }
  }

  async release(source: string, deliveryId: string): Promise<void> {
    const key = `${source}:${deliveryId}`;
    const previous = this.#claimLock;
    let settle: () => void = () => {};
    this.#claimLock = new Promise<void>((resolve) => (settle = resolve));
    await previous;
    try {
      await mkdir(this.#dir, { recursive: true });
      await appendFile(this.#path(new Date().toISOString().slice(0, 10)), `-${key}\n`);
    } finally {
      settle();
    }
  }
}

/**
 * Nucleus-backed: one conditional KV write. KV_SETNX is atomic and takes a
 * TTL, which is exactly the shape this needs — no table, no sweep, and two
 * concurrent replays of one delivery cannot both win.
 */
export class NucleusDeliveryLog implements DeliveryLog {
  #db: NucleusPgwire;

  constructor(db: NucleusPgwire) {
    this.#db = db;
  }

  async claim(source: string, deliveryId: string): Promise<boolean> {
    return this.#db.kv.setNX(`ship:delivery:${source}:${deliveryId}`, "1", { ttl: DELIVERY_TTL_S });
  }

  async release(source: string, deliveryId: string): Promise<void> {
    await this.#db.kv.cdel(`ship:delivery:${source}:${deliveryId}`, "1");
  }
}
