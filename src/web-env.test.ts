import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { withWorkerHeldCredentials } from "./harness-credentials.js";
import { WEB_PROCESS_KEYS } from "./web-env.generated.js";
import { WORKER_ONLY_SECRETS, webChildEnv, webEntrypointScript, webEnvAllowed, workerOnlyNames } from "./web-env.js";

/**
 * Audit 2026-12, S-8: the web process's environment is an allowlist, in the
 * server `teploy-ship web` spawns and in PID 1 (the image entrypoint).
 */

/** A deployment's environment, as teploy injects it into BOTH containers. */
const DEPLOYMENT: Record<string, string> = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/home/node",
  NODE_ENV: "production",
  HOSTNAME: "abc123",
  // What the dashboard needs: the store (password via PGPASSWORD), its own
  // secrets, the public URL, SSO, webhooks, the nav, the state directory.
  NUCLEUS_URL: "postgres://ship@ship-postgres:5432/ship?sslmode=disable",
  PGPASSWORD: "db-password",
  SHIP_WEB_TOKEN: "web-token-0123456789",
  SHIP_SESSION_SECRET: "s".repeat(40),
  SHIP_PUBLIC_URL: "https://ship.example",
  SHIP_OIDC_ISSUER: "https://idp.example",
  SHIP_OIDC_CLIENT_ID: "ship",
  SHIP_OIDC_CLIENT_SECRET: "oidc-secret",
  SHIP_WEBHOOK_SECRET: "hook-secret",
  SHIP_EVENT_SECRET_ALERTS: "event-secret",
  SHIP_CONFIG_KEY: "config-key",
  TEPLOY_SHIP_STATE: "/data",
  TEPLOY_NAV_DASH_URL: "https://dash.example",
  SHIP_WEB_HOST: "0.0.0.0",
  SHIP_REPO_ALLOWLIST: "https://github.com/acme",
  AI_GATEWAY_URL: "http://ship-gateway:8089",
  SHIP_SANDBOX_URL: "http://sandbox:7439",
  ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
  LC_ALL: "C.UTF-8",
  // Worker-only: the old denylist's names, and the ones it missed.
  SHIP_GIT_TOKEN: "forge-token",
  SHIP_GIT_TOKENS: '{"https://github.com":"gh"}',
  SHIP_SANDBOX_TOKEN: "sandbox-token",
  AI_GATEWAY_KEY: "gateway-key",
  ANTHROPIC_API_KEY: "sk-ant",
  ANTHROPIC_AUTH_TOKEN: "auth-token",
  CODEX_API_KEY: "codex-key",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth",
  // Read by nothing in Ship: never passed on.
  AWS_SECRET_ACCESS_KEY: "aws",
  SOME_OTHER_APP_SECRET: "other",
};

test("S-8: the web server keeps what the dashboard needs and nothing worker-only or unlisted", () => {
  const { env, reported } = webChildEnv(DEPLOYMENT, { SHIP_STORE: "postgres" });
  for (const name of [
    "PATH", "HOME", "NODE_ENV", "NUCLEUS_URL", "PGPASSWORD", "SHIP_WEB_TOKEN", "SHIP_SESSION_SECRET", "SHIP_PUBLIC_URL",
    "SHIP_OIDC_ISSUER", "SHIP_OIDC_CLIENT_ID", "SHIP_OIDC_CLIENT_SECRET", "SHIP_WEBHOOK_SECRET", "SHIP_EVENT_SECRET_ALERTS",
    "SHIP_CONFIG_KEY", "TEPLOY_SHIP_STATE", "TEPLOY_NAV_DASH_URL", "SHIP_WEB_HOST", "SHIP_REPO_ALLOWLIST", "AI_GATEWAY_URL",
    "SHIP_SANDBOX_URL", "ANTHROPIC_BASE_URL", "LC_ALL",
  ]) {
    assert.equal(env[name], DEPLOYMENT[name], `${name} reaches the web server`);
  }
  assert.equal(env.SHIP_STORE, "postgres", "the web command's own settings apply");
  for (const name of ["SHIP_GIT_TOKEN", "SHIP_GIT_TOKENS", "SHIP_SANDBOX_TOKEN", "AI_GATEWAY_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CODEX_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_SECRET_ACCESS_KEY", "SOME_OTHER_APP_SECRET"]) {
    assert.equal(env[name], undefined, `${name} does not`);
  }
  // The old denylist kept ANTHROPIC_AUTH_TOKEN and CODEX_API_KEY: pinned.
  assert.ok(!WORKER_ONLY_SECRETS.includes("ANTHROPIC_AUTH_TOKEN") && !WORKER_ONLY_SECRETS.includes("CODEX_API_KEY"));
  assert.deepEqual(reported, ["AI_GATEWAY_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY", "SHIP_GIT_TOKEN", "SHIP_GIT_TOKENS", "SHIP_SANDBOX_TOKEN"]);
  assert.equal(env.SHIP_WORKER_ONLY_SECRETS, reported.join(","), "names, never values, so Settings can report them");
  assert.ok(!Object.values(env).some((v) => ["forge-token", "sk-ant", "auth-token", "codex-key", "aws", "other"].includes(v ?? "")));
});

test("S-8: names the entrypoint already removed from PID 1 are still reported; an injected name is not", () => {
  const { env } = webChildEnv({ PATH: "/bin", SHIP_WORKER_ONLY_SECRETS: "SHIP_GIT_TOKEN,NOT_A_SECRET_WE_KNOW" });
  assert.equal(env.SHIP_WORKER_ONLY_SECRETS, "SHIP_GIT_TOKEN");
});

test("S-8: every key the web process reads is allowed except the worker-only credentials", () => {
  const denied = new Set(workerOnlyNames());
  for (const name of WEB_PROCESS_KEYS) assert.equal(webEnvAllowed(name), !denied.has(name), name);
  assert.ok(webEnvAllowed("SHIP_MCP_SECRET_GITHUB"), "read patterns allow their prefix");
  assert.ok(webEnvAllowed("PGHOST") && webEnvAllowed("PGSSLMODE"), "the PostgreSQL client's own variables");
});

test("S-8: the enqueue gate in the web process sees a worker-only credential as held", async () => {
  const env = withWorkerHeldCredentials({ SHIP_WORKER_ONLY_SECRETS: "ANTHROPIC_AUTH_TOKEN,SHIP_GIT_TOKEN", SHIP_GIT_TOKEN: "" });
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, "(held by the worker)");
  assert.equal(env.SHIP_GIT_TOKEN, "(held by the worker)");
  const real = withWorkerHeldCredentials({ SHIP_WORKER_ONLY_SECRETS: "ANTHROPIC_AUTH_TOKEN", ANTHROPIC_AUTH_TOKEN: "real" });
  assert.equal(real.ANTHROPIC_AUTH_TOKEN, "real", "a value actually present is never replaced");
  const plain = { PATH: "/bin" };
  assert.equal(withWorkerHeldCredentials(plain), plain);
});

/** Run the generated entrypoint with `env` in place of node, in a clean environment. */
function runEntrypoint(args: string[], env: Record<string, string>): Map<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "web-entrypoint-"));
  try {
    const script = join(dir, "entrypoint.sh");
    // `env -0` so values with newlines come back whole.
    writeFileSync(script, webEntrypointScript("env -0"), { mode: 0o755 });
    const out = spawnSync("/bin/sh", [script, ...args], { env, encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    const vars = new Map<string, string>();
    for (const entry of out.stdout.split("\0")) {
      if (entry === "") continue;
      const at = entry.indexOf("=");
      vars.set(entry.slice(0, at), entry.slice(at + 1));
    }
    return vars;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("S-8: the image entrypoint scrubs PID 1 for `web`, values intact, and reports what it removed", () => {
  const tricky = "a value with spaces\nAND_A_LINE=that looks like a variable\n'quotes' \"too\" $HOME";
  const vars = runEntrypoint(["web", "--store", "postgres"], { ...DEPLOYMENT, SHIP_SESSION_SECRET: tricky, SHIP_WORKER_ONLY_SECRETS: "SHIP_EMBED_KEY" });
  for (const name of ["SHIP_GIT_TOKEN", "SHIP_GIT_TOKENS", "SHIP_SANDBOX_TOKEN", "AI_GATEWAY_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CODEX_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_SECRET_ACCESS_KEY", "SOME_OTHER_APP_SECRET"]) {
    assert.equal(vars.has(name), false, `${name} is gone from PID 1`);
  }
  for (const name of ["PATH", "NUCLEUS_URL", "PGPASSWORD", "SHIP_WEB_TOKEN", "SHIP_OIDC_CLIENT_SECRET", "SHIP_EVENT_SECRET_ALERTS", "TEPLOY_NAV_DASH_URL", "LC_ALL"]) {
    assert.equal(vars.get(name), DEPLOYMENT[name], `${name} is kept`);
  }
  assert.equal(vars.get("SHIP_SESSION_SECRET"), tricky, "a value with newlines, quotes and '=' survives byte for byte");
  assert.equal(vars.has("AND_A_LINE"), false);
  assert.deepEqual(
    vars.get("SHIP_WORKER_ONLY_SECRETS")!.split(",").sort(),
    ["AI_GATEWAY_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY", "SHIP_EMBED_KEY", "SHIP_GIT_TOKEN", "SHIP_GIT_TOKENS", "SHIP_SANDBOX_TOKEN"],
  );
  assert.ok(![...vars.keys()].some((k) => k.startsWith("ship_")), "the script's own variables do not leak");
  // No arguments means the image's default command, `web`.
  assert.equal(runEntrypoint([], DEPLOYMENT).has("SHIP_GIT_TOKEN"), false);
});

test("S-8: the image entrypoint leaves every other command's environment untouched — the worker above all", () => {
  for (const command of ["worker", "--version", "join"]) {
    const vars = runEntrypoint([command], DEPLOYMENT);
    for (const [name, value] of Object.entries(DEPLOYMENT)) assert.equal(vars.get(name), value, `${command}: ${name}`);
    assert.equal(vars.has("SHIP_WORKER_ONLY_SECRETS"), false);
  }
});
