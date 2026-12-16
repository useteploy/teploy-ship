import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("web tests never point at the operator's real state dir (test/setup.mjs)", () => {
  const configured = process.env.TEPLOY_SHIP_STATE ?? "";
  assert.notEqual(configured.trim(), "", "TEPLOY_SHIP_STATE is set for every test process");
  assert.ok(!configured.startsWith(join(homedir(), ".local", "state", "teploy-ship")), configured);
});
