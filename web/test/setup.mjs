/**
 * Preloaded by `pnpm test` (node --import) in the runner and every test
 * process. The dashboard reads and writes Ship's state dir (the session key
 * among it); no test may touch the operator's real one, so TEPLOY_SHIP_STATE
 * points at a throwaway directory unless a caller set it. The runner makes
 * it and removes it on exit; test processes inherit it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if ((process.env.TEPLOY_SHIP_STATE ?? "").trim() === "") {
  const dir = mkdtempSync(join(tmpdir(), "ship-web-test-state-"));
  process.env.TEPLOY_SHIP_STATE = dir;
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}
