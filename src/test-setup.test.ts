import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { stagingRoot } from "./git-outside.js";
import { stateDir } from "./run-store.js";

test("the test run never points at the operator's real state dir (src/test-setup.ts)", () => {
  const real = join(homedir(), ".local", "state", "teploy-ship");
  assert.ok(!stateDir().startsWith(real), `stateDir() is ${stateDir()}`);
  assert.ok(!stagingRoot().startsWith(real), `stagingRoot() is ${stagingRoot()}`);
});
