import { createHash, randomBytes } from "node:crypto";
import { INLINE_SCRIPTS } from "./inline-scripts.js";

/** CSP hash-sources (`sha256-<base64>`) for every inline script the dashboard renders (S-9). */
export const INLINE_SCRIPT_HASHES: readonly string[] = INLINE_SCRIPTS.map(
  (body) => `sha256-${createHash("sha256").update(body, "utf8").digest("base64")}`,
);

/** A fresh per-response CSP nonce: 128 bits, base64 (the charset the framework's nonce attribute accepts). */
export function newCspNonce(): string {
  return randomBytes(16).toString("base64");
}
