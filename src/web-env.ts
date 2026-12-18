/**
 * The web process's environment (audit 2026-12, S-8).
 *
 * teploy secrets are app-scoped, so a deploy injects every secret into both
 * containers — the dashboard used to hold the git deploy token and the model
 * keys, and any web-route bug was a repository and provider credential
 * exposure. `teploy-ship web` deleted a DENYLIST from its child's
 * environment, which missed names (ANTHROPIC_AUTH_TOKEN, CODEX_API_KEY, any
 * key a future harness reads), and PID 1 kept the original environment block
 * anyway (`/proc/1/environ`, readable by the server it spawned).
 *
 * Now the web process gets an ALLOWLIST:
 *
 *   - every key the web process can read (src/web-env.generated.ts, which
 *     scripts/flag-reference.mjs generates from the web process's import
 *     graph and CI keeps current), plus read-pattern prefixes;
 *   - the non-secret names the harness gates read at enqueue (base URLs,
 *     config blobs), so admission judges the same wire the worker delivers;
 *   - what the runtime itself needs (PATH, HOME, locale, TLS and proxy
 *     settings, the PostgreSQL client's PG* variables — the store password
 *     rides PGPASSWORD, and the web process opens the store);
 *
 * minus WORKER_ONLY_SECRETS: credentials the web process demonstrably never
 * uses even though code it imports can read them (it never clones, pushes,
 * calls a model or reaches a sandbox), and every harness credential. Their
 * NAMES — never values — ride SHIP_WORKER_ONLY_SECRETS so Settings and the
 * enqueue gate can say "set, scoped to the worker" rather than "missing".
 *
 * The image applies the same list to PID 1: its entrypoint (generated at
 * image build by webEntrypointScript) unsets every other name before it
 * `exec`s node, when the command is `web`. Every other command — the worker
 * above all — starts with its environment untouched.
 *
 * The real fix is per-process environment in the deploy tool (teploy), so a
 * worker-only secret is never injected into the web container at all; this
 * is what Ship can enforce on its own meanwhile.
 */
import { allProfileCredentialNames } from "./harness-credentials.js";
import { DEFAULT_FORWARDED_ENV, gatedForwardedUrlNames, permittedForwardAdditions } from "./harness-external.js";
import { WEB_PROCESS_KEYS, WEB_PROCESS_KEY_PREFIXES } from "./web-env.generated.js";

/** Credentials the web process never legitimately uses, though code it imports can read them. */
export const WORKER_ONLY_SECRETS: readonly string[] = [
  "SHIP_GIT_TOKEN",
  "SHIP_GITHUB_TOKEN",
  "SHIP_GIT_TOKENS",
  "SHIP_SANDBOX_TOKEN",
  "AI_GATEWAY_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "SHIP_EMBED_KEY",
];

/** What node, the PostgreSQL client and the OS need, whatever Ship reads. */
const SYSTEM_NAMES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "HOSTNAME",
  "TERM",
  "TZ",
  "LANG",
  "LANGUAGE",
  "TMPDIR",
  "NO_COLOR",
  "FORCE_COLOR",
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
];
const SYSTEM_PREFIXES = ["LC_", "PG"];

const SECRET_SHAPED = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/;

let harnessCache: { all: string[]; secret: string[] } | undefined;

/** Every env name a harness profile forwards, and the subset that are credentials. */
function harnessNames(): { all: string[]; secret: string[] } {
  if (harnessCache !== undefined) return harnessCache;
  const all = new Set<string>();
  for (const [id, names] of Object.entries(DEFAULT_FORWARDED_ENV)) {
    for (const n of [...names, ...gatedForwardedUrlNames(id), ...permittedForwardAdditions(id)]) all.add(n);
  }
  const secret = new Set([...all].filter((n) => SECRET_SHAPED.test(n)));
  for (const n of allProfileCredentialNames()) secret.add(n);
  harnessCache = { all: [...all].sort(), secret: [...secret].sort() };
  return harnessCache;
}

/** Names the web process is never handed, and whose presence it reports by name. */
export function workerOnlyNames(): string[] {
  return [...new Set([...WORKER_ONLY_SECRETS, ...harnessNames().secret])].sort();
}

export interface WebEnvAllowlist {
  names: string[];
  prefixes: string[];
}

/** The allowlist: exact names and prefixes, worker-only names removed. */
export function webEnvAllowlist(): WebEnvAllowlist {
  const denied = new Set(workerOnlyNames());
  const names = new Set<string>([...WEB_PROCESS_KEYS, ...SYSTEM_NAMES, ...harnessNames().all, "SHIP_WORKER_ONLY_SECRETS"]);
  return {
    names: [...names].filter((n) => !denied.has(n)).sort(),
    prefixes: [...new Set([...WEB_PROCESS_KEY_PREFIXES, ...SYSTEM_PREFIXES])].sort(),
  };
}

/** Whether the web process may hold `name`. */
export function webEnvAllowed(name: string, list: WebEnvAllowlist = webEnvAllowlist()): boolean {
  if (workerOnlyNames().includes(name)) return false;
  return list.names.includes(name) || list.prefixes.some((p) => name.startsWith(p));
}

/**
 * The environment for the web server child: `parent` cut to the allowlist,
 * then `overrides` (the web command's own settings). `reported` is what
 * SHIP_WORKER_ONLY_SECRETS now says: the worker-only names that were set
 * here, plus any the image entrypoint already removed from PID 1.
 */
export function webChildEnv(
  parent: NodeJS.ProcessEnv,
  overrides: Record<string, string> = {},
): { env: NodeJS.ProcessEnv; dropped: string[]; reported: string[] } {
  const list = webEnvAllowlist();
  const workerOnly = new Set(workerOnlyNames());
  const env: NodeJS.ProcessEnv = {};
  const dropped: string[] = [];
  const reported = new Set(
    (parent.SHIP_WORKER_ONLY_SECRETS ?? "")
      .split(",")
      .map((n) => n.trim())
      .filter((n) => workerOnly.has(n)),
  );
  for (const [name, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (webEnvAllowed(name, list)) {
      env[name] = value;
      continue;
    }
    dropped.push(name);
    if (workerOnly.has(name) && value !== "") reported.add(name);
  }
  Object.assign(env, overrides);
  delete env.SHIP_WORKER_ONLY_SECRETS;
  if (reported.size > 0) env.SHIP_WORKER_ONLY_SECRETS = [...reported].sort().join(",");
  return { env, dropped: dropped.sort(), reported: [...reported].sort() };
}

/**
 * The image's entrypoint, generated at build (Dockerfile) from the same
 * allowlist: for `web` (the default command) every variable not on it is
 * unset before `exec`, so PID 1's own environment block — which every
 * process in the container can read at /proc/1/environ — no longer holds the
 * worker's secrets. The names of removed worker-only credentials are kept in
 * SHIP_WORKER_ONLY_SECRETS. Any other command runs with its environment
 * untouched. `exec` is the command line, for the tests.
 *
 * Names come from `env`'s output; a value containing a newline can make a
 * spurious "NAME=" line, which at worst unsets a variable not on the
 * allowlist anyway. A name the shell cannot address (not an identifier) is
 * left to the web command's own allowlist, which drops it from the server's
 * environment.
 */
export function webEntrypointScript(exec = 'node /app/dist/cli.js "$@"'): string {
  const list = webEnvAllowlist();
  const keep = [...list.names, ...list.prefixes.map((p) => `${p}*`)].join("|");
  const report = workerOnlyNames().join("|");
  return `#!/bin/sh
# GENERATED at image build from src/web-env.ts (webEntrypointScript) — the
# web process's environment allowlist (audit 2026-12, S-8). Do not edit.
set -eu
if [ "\${1:-web}" = "web" ]; then
  ship_reported="\${SHIP_WORKER_ONLY_SECRETS:-}"
  for ship_name in $(env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p'); do
    case "$ship_name" in
      ship_name|ship_reported) continue ;;
      ${keep}) continue ;;
    esac
    case "$ship_name" in
      ${report}) eval "ship_set=\\\${$ship_name:-}"; [ -n "$ship_set" ] && ship_reported="\${ship_reported:+$ship_reported,}$ship_name" ;;
    esac
    unset "$ship_name"
  done
  unset ship_set 2>/dev/null || true
  if [ -n "$ship_reported" ]; then export SHIP_WORKER_ONLY_SECRETS="$ship_reported"; else unset SHIP_WORKER_ONLY_SECRETS; fi
  unset ship_name ship_reported
fi
exec ${exec}
`;
}

if (process.argv[1] !== undefined && /web-env\.js$/.test(process.argv[1]) && process.argv[2] === "--entrypoint") {
  process.stdout.write(webEntrypointScript());
}
