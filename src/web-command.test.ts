import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { SESSION_SECRET_FILE } from "./session-secret.js";

/**
 * Audit 2026-12, S-3, at the command seam. `webTokenStrength` and
 * `resolveSessionSecret` are pinned by session-secret.test.ts; this pins that
 * `teploy-ship web` actually consults both BEFORE it serves — the shape this
 * repo keeps rediscovering is a rule that exists, a call site that skips it.
 */

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "cli.js");

async function invoke(args: string[], env: Record<string, string | undefined>): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = await mkdtemp(join(tmpdir(), "web-cli-home-"));
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: home, ...env } as NodeJS.ProcessEnv,
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const LONG_TOKEN = "a-master-token-of-thirty-two-chars";

test("web refuses a master token under 16 characters, and says how to make one", async () => {
  const r = await invoke(["web", "--token", "short-token"], { TEPLOY_SHIP_STATE: await mkdtemp(join(tmpdir(), "web-cli-state-")) });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /SHIP_WEB_TOKEN is 11 characters; it must be at least 16/);
  assert.match(r.stderr, /openssl rand -hex 32/);
});

test("web refuses a SHIP_SESSION_SECRET under 32 characters rather than signing sessions with it", async () => {
  const r = await invoke(["web", "--token", LONG_TOKEN], { TEPLOY_SHIP_STATE: await mkdtemp(join(tmpdir(), "web-cli-state-")), SHIP_SESSION_SECRET: "too-short" });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /SHIP_SESSION_SECRET is 9 characters; it must be at least 32/);
});

test("web resolves the session key before it looks for the web app: a state directory that cannot hold it stops the process there", async () => {
  // Not a directory: the first boot cannot write `session-secret` into it.
  const state = join(await mkdtemp(join(tmpdir(), "web-cli-state-")), SESSION_SECRET_FILE);
  await writeFile(state, "in the way");
  const r = await invoke(["web", "--token", LONG_TOKEN], { TEPLOY_SHIP_STATE: state });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /session-secret/);
  // It stopped at the key: the web app was never consulted or started.
  assert.doesNotMatch(r.stderr, /web app is not built|dropping worker-only secrets/);
});
