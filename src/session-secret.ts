import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

import { stateDir } from "./run-store.js";

/**
 * The key that signs dashboard session cookies (audit 2026-12, S-3).
 *
 * It used to be SHA-256 of SHIP_WEB_TOKEN whenever SHIP_SESSION_SECRET was
 * unset — the production shape. One captured cookie then allowed an offline
 * guess of the master token (whose strength was never checked), and a correct
 * guess forged admin sessions. The token and the signing key are now
 * unrelated: with no SHIP_SESSION_SECRET, a random 32-byte key is generated on
 * first boot and kept in the state directory, mode 0600, so it survives
 * restarts and is shared by every process on that directory (the web
 * containers of one deployment mount the same volume).
 *
 * SHIP_SESSION_SECRET still overrides, for deployments that run web processes
 * on more than one host or want the key in their secret store.
 */

export const SESSION_SECRET_FILE = "session-secret";

/** Bytes of entropy in a generated key. */
const GENERATED_BYTES = 32;

/** The shortest SHIP_SESSION_SECRET accepted, in characters. */
export const SESSION_SECRET_MIN_LENGTH = 32;

export interface SessionSecret {
  value: string;
  source: "env" | "file" | "generated";
  /** The file the key came from or was written to, when it was not the environment. */
  path?: string;
}

/**
 * Resolve the signing key. Throws (fails closed) rather than fall back to
 * anything derived from the master token: a dashboard that cannot sign
 * sessions should not serve, and an unreadable key file is an operator problem
 * to see, not to paper over.
 */
export function resolveSessionSecret(env: NodeJS.ProcessEnv = process.env, dir: string = stateDir()): SessionSecret {
  const configured = env.SHIP_SESSION_SECRET;
  if (configured !== undefined && configured !== "") {
    if (configured.length < SESSION_SECRET_MIN_LENGTH) {
      throw new Error(
        `SHIP_SESSION_SECRET is ${configured.length} characters; it must be at least ${SESSION_SECRET_MIN_LENGTH} ` +
          `(generate one with \`openssl rand -hex 32\`), or unset it and Ship keeps a random key in its state directory`,
      );
    }
    return { value: configured, source: "env" };
  }
  const path = join(dir, SESSION_SECRET_FILE);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Two passes at most: the second exists only for an EMPTY file left by a
  // crash in an older version (which opened the key file and then wrote it),
  // unlinked once and regenerated. Anything else unusable is an operator's.
  for (let pass = 0; pass < 2; pass++) {
    const existing = readKeyFile(path);
    if (existing.kind === "key") return { value: existing.value, source: "file", path };
    if (existing.kind === "empty") {
      if (pass > 0) break;
      unlinkIfStillEmpty(path, existing.ino);
    }
    const value = randomBytes(GENERATED_BYTES).toString("hex");
    if (publishKey(dir, path, `${value}\n`)) return { value, source: "generated", path };
    // Another process published first: read what it wrote (the next pass).
  }
  throw new Error(`${path} exists but holds no usable session key; delete it to regenerate`);
}

/**
 * Write the key where no reader can see it half-written: a temp file in the
 * same directory, created 0600 with O_EXCL, written and fsynced, then
 * hard-linked to its name. link(2) is atomic and refuses an existing name, so
 * two processes booting on one volume agree on ONE key and a reader sees the
 * whole key or no file. True when this process's key is the one in place.
 */
function publishKey(dir: string, path: string, content: string): boolean {
  const temp = join(dir, `.${SESSION_SECRET_FILE}.${process.pid}.${randomBytes(6).toString("hex")}`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeSync(fd, content);
      // The umask cannot widen this, but a filesystem that ignored the open
      // mode must not leave the key readable either.
      if ((fstatSync(fd).mode & 0o077) !== 0) chmodSync(temp, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Remove an empty (or whitespace-only) key file — only if it is still the same, still empty file. */
function unlinkIfStillEmpty(path: string, ino: number): void {
  try {
    const now = statSync(path);
    if (now.ino === ino && now.size < SESSION_SECRET_MIN_LENGTH && readFileSync(path, "utf8").trim() === "") unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

type KeyFile = { kind: "missing" } | { kind: "empty"; ino: number } | { kind: "key"; value: string };

function readKeyFile(path: string): KeyFile {
  let raw: string;
  let ino: number;
  try {
    ino = statSync(path).ino;
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw error;
  }
  // A key file anyone else on the box can read is narrowed, not trusted as is
  // and not silently replaced (that would log everyone out on every boot).
  if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  const value = raw.trim();
  if (value === "") return { kind: "empty", ino };
  if (value.length < SESSION_SECRET_MIN_LENGTH) {
    throw new Error(`${path} holds a session key shorter than ${SESSION_SECRET_MIN_LENGTH} characters; delete it to regenerate`);
  }
  return { kind: "key", value };
}

/** The shortest SHIP_WEB_TOKEN the web process will serve with. */
export const WEB_TOKEN_MIN_LENGTH = 16;
/** Below this the web process serves, but says the token is weak. */
export const WEB_TOKEN_RECOMMENDED_LENGTH = 32;

/**
 * Judge the master token's length. It is an admin password that works for any
 * username, so a short one is guessable over the login form. Refused below
 * WEB_TOKEN_MIN_LENGTH; a warning below the recommended length.
 */
export function webTokenStrength(token: string): { ok: true; warning?: string } | { ok: false; reason: string } {
  if (token.length < WEB_TOKEN_MIN_LENGTH) {
    return { ok: false, reason: `SHIP_WEB_TOKEN is ${token.length} characters; it must be at least ${WEB_TOKEN_MIN_LENGTH} (generate one with \`openssl rand -hex 32\`)` };
  }
  if (token.length < WEB_TOKEN_RECOMMENDED_LENGTH) {
    return { ok: true, warning: `SHIP_WEB_TOKEN is only ${token.length} characters; ${WEB_TOKEN_RECOMMENDED_LENGTH}+ random characters are recommended (\`openssl rand -hex 32\`)` };
  }
  return { ok: true };
}
