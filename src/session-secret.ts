import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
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
  const existing = readKeyFile(path);
  if (existing !== null) return { value: existing, source: "file", path };

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const value = randomBytes(GENERATED_BYTES).toString("hex");
  let fd: number;
  try {
    // O_EXCL: two processes booting on one volume must agree on ONE key. The
    // loser reads what the winner wrote.
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const raced = readKeyFile(path);
    if (raced === null) throw new Error(`${path} exists but holds no usable session key; delete it to regenerate`);
    return { value: raced, source: "file", path };
  }
  try {
    writeSync(fd, `${value}\n`);
    // The umask cannot widen this, but a filesystem that ignored the open mode
    // must not leave the key readable either.
    if ((fstatSync(fd).mode & 0o077) !== 0) chmodSync(path, 0o600);
  } finally {
    closeSync(fd);
  }
  return { value, source: "generated", path };
}

function readKeyFile(path: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // A key file anyone else on the box can read is narrowed, not trusted as is
  // and not silently replaced (that would log everyone out on every boot).
  if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  const value = raw.trim();
  if (value.length < SESSION_SECRET_MIN_LENGTH) {
    // A truncated write (a crash between open and write) is the only way to get here.
    if (value === "") return null;
    throw new Error(`${path} holds a session key shorter than ${SESSION_SECRET_MIN_LENGTH} characters; delete it to regenerate`);
  }
  return value;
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
