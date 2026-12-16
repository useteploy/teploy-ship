/**
 * Preloaded by `pnpm test` (node --import) before any test file. No test may
 * touch the operator's real state dir (~/.local/state/teploy-ship): Ship's
 * state (TEPLOY_SHIP_STATE: run logs, the session key, ...) and the
 * worker-side git staging repositories (SHIP-02 tier 2, SHIP_GIT_STAGING_DIR)
 * both go to throwaway directories, removed when the run ends. A test that
 * needs its own still sets the variable itself.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if ((process.env.TEPLOY_SHIP_STATE ?? "").trim() === "") {
  const dir = mkdtempSync(join(tmpdir(), "ship-test-state-"));
  process.env.TEPLOY_SHIP_STATE = dir;
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}

if ((process.env.SHIP_GIT_STAGING_DIR ?? "").trim() === "") {
  const dir = mkdtempSync(join(tmpdir(), "ship-test-staging-"));
  process.env.SHIP_GIT_STAGING_DIR = dir;
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}
