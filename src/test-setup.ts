/**
 * Preloaded by `pnpm test` (node --import) before any test file. Tests drive
 * real git through the worker-side staging repositories (SHIP-02 tier 2);
 * this keeps those clones in a throwaway directory, never the operator's
 * state dir, and removes it when the run ends.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if ((process.env.SHIP_GIT_STAGING_DIR ?? "").trim() === "") {
  const dir = mkdtempSync(join(tmpdir(), "ship-test-staging-"));
  process.env.SHIP_GIT_STAGING_DIR = dir;
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}
