import { parseRepoUrl } from "./git.js";
import type { RepoRef } from "./git.js";
import { shadowObserve } from "./shadow-hook.js";

/**
 * Which repositories Ship will point a credential at, and which credential.
 *
 * The hole this closes: a repository URL could arrive inside free-form text
 * from an external system — `repo:https://attacker.example/org/repo` in a Slack
 * mention or a Linear description, or `repository.clone_url` inside a webhook
 * body — and Ship would classify any non-github.com host as Forgejo, select the
 * generic deploy token, and put it in the clone URL as basic-auth. That is a
 * write-capable credential handed to whoever supplied the string, plus an SSRF
 * reach into whatever the worker can route to.
 *
 * The control is an explicit allowlist rather than a private-IP block, because
 * a self-hosted Forgejo on a tailnet (100.x, the normal Teploy topology) is a
 * LEGITIMATE target — blocking private ranges would break the default
 * deployment while still allowing exfiltration to any public host. Only naming
 * the origins actually distinguishes them.
 *
 * Trust levels, because "unset allowlist" must not mean "unset security":
 *
 *   operator — an authenticated human typed this URL (`fix --repo`, the
 *              dashboard's new-run form). Allowed when no allowlist is set.
 *   external — the URL came from outside: webhook payload, chat message, issue
 *              body. ALWAYS requires an allowlist. With none configured these
 *              are refused outright, which is the fail-closed default.
 *
 * Set SHIP_REPO_ALLOWLIST to lift that restriction, e.g.
 *   SHIP_REPO_ALLOWLIST=https://github.com/useteploy,http://100.108.123.49:49152/tyler
 */

export type RepoTrust = "operator" | "external";

export class RepoNotAllowedError extends Error {
  readonly url: string;
  constructor(url: string, detail: string) {
    super(`refusing repository ${url}: ${detail}`);
    this.name = "RepoNotAllowedError";
    this.url = url;
  }
}

export interface RepoAllowEntry {
  /** Lowercased scheme://host[:port]. */
  origin: string;
  owner?: string;
  repo?: string;
}

/**
 * Parse SHIP_REPO_ALLOWLIST. Entries are comma- or whitespace-separated and
 * may name an origin, an origin+owner, or an exact repository:
 *
 *   https://github.com                     every repo on that host
 *   https://github.com/useteploy           every repo under that owner
 *   https://github.com/useteploy/teploy-cli  exactly that repo
 *
 * A malformed entry is dropped rather than silently widening the list.
 */
export function parseAllowlist(raw: string | undefined): RepoAllowEntry[] {
  if (raw === undefined || raw.trim() === "") return [];
  const entries: RepoAllowEntry[] = [];
  for (const piece of raw.split(/[,\s]+/)) {
    const value = piece.trim().replace(/\/+$/, "");
    if (value === "") continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    const segments = url.pathname.replace(/\.git$/, "").split("/").filter(Boolean);
    const entry: RepoAllowEntry = { origin: `${url.protocol}//${url.host}`.toLowerCase() };
    if (segments[0] !== undefined) entry.owner = segments[0].toLowerCase();
    if (segments[1] !== undefined) entry.repo = segments[1].toLowerCase();
    entries.push(entry);
  }
  return entries;
}

/** Does this repo match any allowlist entry? Comparison is case-insensitive. */
export function isAllowed(ref: RepoRef, entries: RepoAllowEntry[]): boolean {
  const origin = ref.base.toLowerCase();
  const owner = ref.owner.toLowerCase();
  const repo = ref.repo.toLowerCase();
  return entries.some(
    (e) =>
      e.origin === origin &&
      (e.owner === undefined || e.owner === owner) &&
      (e.repo === undefined || e.repo === repo),
  );
}

export interface RepoPolicyConfig {
  /** Raw SHIP_REPO_ALLOWLIST value. */
  allowlist?: string;
  /** Raw SHIP_GIT_TOKENS value: JSON of origin -> token. */
  originTokens?: string;
  gitToken?: string;
  /** Raw SHIP_GIT_TOKEN_ORIGIN: the ONE origin SHIP_GIT_TOKEN may be sent to (audit 2026-12, S-5). */
  gitTokenOrigin?: string;
  githubToken?: string;
  /**
   * Clone URLs of the deployment's project records (projects.ts). Each is an
   * exact-repo allowlist entry: adding a project is what allows that repo.
   */
  projects?: string[];
}

export function policyFromEnv(env: NodeJS.ProcessEnv = process.env): RepoPolicyConfig {
  return {
    ...(env.SHIP_REPO_ALLOWLIST !== undefined ? { allowlist: env.SHIP_REPO_ALLOWLIST } : {}),
    ...(env.SHIP_GIT_TOKENS !== undefined ? { originTokens: env.SHIP_GIT_TOKENS } : {}),
    ...(env.SHIP_GIT_TOKEN !== undefined ? { gitToken: env.SHIP_GIT_TOKEN } : {}),
    ...(env.SHIP_GIT_TOKEN_ORIGIN !== undefined ? { gitTokenOrigin: env.SHIP_GIT_TOKEN_ORIGIN } : {}),
    ...(env.SHIP_GITHUB_TOKEN !== undefined ? { githubToken: env.SHIP_GITHUB_TOKEN } : {}),
  };
}

/**
 * The origin a credential setting names: `scheme://host[:port]`, lowercased,
 * without a trailing slash. Undefined when unset. Null when set to anything
 * else — a path, a query, no scheme — because a typo must not quietly unbind
 * a token: the caller treats null as "bound to nothing".
 */
export function parseCredentialOrigin(raw: string | undefined): string | undefined | null {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const url = new URL(raw.trim());
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.pathname.replace(/\/+$/, "") !== "" || url.search !== "" || url.hash !== "") return null;
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Per-origin credentials: SHIP_GIT_TOKENS is a JSON object keyed by origin, so
 * a deployment that reaches two forges stops having to hand both of them one
 * token that works on either.
 *
 *   SHIP_GIT_TOKENS={"https://github.com":"ghp_…","http://100.108.123.49:49152":"…"}
 *
 * Invalid JSON is treated as no mapping rather than throwing at import time;
 * the caller still falls back to the single-token vars.
 */
export function parseOriginTokens(raw: string | undefined): Record<string, string> {
  if (raw === undefined || raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [origin, token] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof token !== "string" || token === "") continue;
    out[origin.trim().replace(/\/+$/, "").toLowerCase()] = token;
  }
  return out;
}

/**
 * The effective allowlist: what the operator declared, plus what they implied.
 *
 * Declaring a per-origin credential in SHIP_GIT_TOKENS ("this token is for
 * github.com") IS a statement that Ship may talk to that origin — Ship cannot
 * clone somewhere it has no credential for anyway, and making the operator
 * repeat themselves in a second variable is exactly the "burden of security
 * falls on the customer" pattern that secure-by-default guidance exists to
 * remove. So per-origin credentials seed the allowlist automatically.
 *
 * The ONE case that still needs an explicit answer is the origin-less
 * SHIP_GIT_TOKEN, because that credential has no host attached — it goes
 * wherever the URL says, which is precisely the token-exfiltration path. A
 * deployment using only that token must say where it may be sent through
 * SHIP_REPO_ALLOWLIST.
 *
 * Two rules keep an implied entry from WIDENING what the operator declared
 * (review of the 2026-12 audit fixes):
 *
 * - SHIP_GIT_TOKEN_ORIGIN never seeds the allowlist. It binds where the token
 *   may be sent, nothing more: `SHIP_REPO_ALLOWLIST=https://github.com/myorg`
 *   plus `SHIP_GIT_TOKEN_ORIGIN=https://github.com` used to allow — and hand
 *   the token to — `github.com/attacker/evil`.
 * - A SHIP_GIT_TOKENS origin seeds the allowlist only when SHIP_REPO_ALLOWLIST
 *   does not already mention that origin. Naming `https://github.com/myorg`
 *   is a narrower answer about github.com; a token for github.com does not
 *   turn it back into "all of github.com". An origin the declared list does
 *   not mention at all is still implied, as before.
 */
export function effectiveAllowlist(config: RepoPolicyConfig): RepoAllowEntry[] {
  const declared = parseAllowlist(config.allowlist);
  const declaredOrigins = new Set(declared.map((e) => e.origin));
  // Project records widen the list by exact repo (never by origin or owner):
  // the env stays as the floor a stranger install sets once, and each project
  // added through the page or CLI is one more repo the token may reach.
  for (const entry of parseAllowlist((config.projects ?? []).join(","))) {
    if (entry.repo !== undefined) declared.push(entry);
  }
  const implied: RepoAllowEntry[] = Object.keys(parseOriginTokens(config.originTokens))
    .filter((origin) => !declaredOrigins.has(origin))
    .map((origin) => ({ origin }));
  const seen = new Set(declared.map((e) => `${e.origin}|${e.owner ?? ""}|${e.repo ?? ""}`));
  for (const entry of implied) {
    const key = `${entry.origin}||`;
    if (!seen.has(key)) {
      seen.add(key);
      declared.push(entry);
    }
  }
  return declared;
}

/**
 * Configuration that sends one credential further than it should, as lines
 * for the worker's startup log. Today: an unbound SHIP_GIT_TOKEN that would be
 * sent to more than one allowed origin (audit 2026-12, S-5) — each forge is
 * handed every other forge's token.
 */
export function credentialWarnings(config: RepoPolicyConfig): string[] {
  const warnings: string[] = [];
  if (config.gitToken === undefined || config.gitToken === "") return warnings;
  if (parseCredentialOrigin(config.gitTokenOrigin) !== undefined) return warnings;
  const byOrigin = parseOriginTokens(config.originTokens);
  const origins = new Set<string>();
  for (const entry of effectiveAllowlist(config)) {
    if (byOrigin[entry.origin] !== undefined) continue;
    if (entry.origin === "https://github.com" && config.githubToken !== undefined && config.githubToken !== "") continue;
    origins.add(entry.origin);
  }
  if (origins.size > 1) {
    warnings.push(
      `SHIP_GIT_TOKEN is sent to ${origins.size} allowed origins (${[...origins].sort().join(", ")}): each is handed a token meant for another. ` +
        "Bind it to one with SHIP_GIT_TOKEN_ORIGIN and give the others their own credential in SHIP_GIT_TOKENS.",
    );
  }
  return warnings;
}

/**
 * Validate a repository URL against the policy and return its parsed ref.
 * Throws RepoNotAllowedError with an operator-actionable message otherwise.
 */
export function assertRepoAllowed(
  url: string,
  options: { trust: RepoTrust; config?: RepoPolicyConfig },
): RepoRef {
  // S25 shadow (SHIP_POLICY_SHADOW): report the decision either way, never alter it.
  let ref: RepoRef;
  try {
    ref = assertRepoAllowedDecision(url, options);
  } catch (error) {
    shadowObserve({ point: "repo", url, trust: options.trust, host: repoHost(url), allowed: false, reason: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  shadowObserve({ point: "repo", url, trust: options.trust, host: ref.base === "file://" ? null : repoHost(url), allowed: true });
  return ref;
}

function repoHost(url: string): string | null {
  try {
    return parseRepoUrl(url).base.replace(/^[a-z+]+:\/\//i, "").toLowerCase() || null;
  } catch {
    return null;
  }
}

function assertRepoAllowedDecision(
  url: string,
  options: { trust: RepoTrust; config?: RepoPolicyConfig },
): RepoRef {
  const config = options.config ?? policyFromEnv();
  let ref: RepoRef;
  try {
    ref = parseRepoUrl(url);
  } catch (error) {
    throw new RepoNotAllowedError(url, error instanceof Error ? error.message : String(error));
  }
  // Local bare repos (tests, air-gapped mirrors) take no credential at all, so
  // there is nothing to leak and nothing to allowlist.
  if (ref.base === "file://") return ref;

  const entries = effectiveAllowlist(config);
  if (entries.length === 0) {
    if (options.trust === "external") {
      throw new RepoNotAllowedError(
        url,
        "it came from an external source (webhook, chat, or issue text), and this deployment has not said which " +
          "origins Ship may clone. Either give each forge its own credential — " +
          'SHIP_GIT_TOKENS={"https://github.com":"…"} — which allows that origin automatically, or set ' +
          "SHIP_REPO_ALLOWLIST=https://github.com/your-org explicitly.",
      );
    }
    return ref;
  }
  if (!isAllowed(ref, entries)) {
    throw new RepoNotAllowedError(
      url,
      `${ref.base}/${ref.owner}/${ref.repo} is not an origin this deployment allows ` +
        `(allowed: ${entries.map((e) => e.origin + (e.owner !== undefined ? `/${e.owner}` : "")).join(", ")})`,
    );
  }
  return ref;
}

/**
 * The credential for a repo's origin, refusing to produce one for a host the
 * policy does not name. This is the last gate before a token reaches a git
 * command, so it re-checks the allowlist rather than trusting that intake did.
 *
 * Order: exact origin in SHIP_GIT_TOKENS, then SHIP_GITHUB_TOKEN for github.com,
 * then the generic SHIP_GIT_TOKEN.
 *
 * The generic token went to EVERY allowlisted origin (audit 2026-12, S-5): a
 * run on an allowed second forge was handed the first forge's token.
 * SHIP_GIT_TOKEN_ORIGIN binds it to one origin; bound, an allowlisted repo on
 * any other origin gets NO credential (an empty string — a public repository
 * still clones, a private one fails at the forge), never the token and never
 * an exception that would stop a credential-free run. Unbound, behaviour is
 * unchanged — an existing deployment keeps working, and the worker logs a
 * warning at startup (credentialWarnings) when that sends one token to more
 * than one origin.
 */
export function credentialFor(ref: RepoRef, config: RepoPolicyConfig): string {
  if (ref.base === "file://") return "";
  const entries = effectiveAllowlist(config);
  if (entries.length > 0 && !isAllowed(ref, entries)) {
    throw new RepoNotAllowedError(
      `${ref.base}/${ref.owner}/${ref.repo}`,
      "this deployment does not allow that origin — refusing to send a git credential to it",
    );
  }
  const byOrigin = parseOriginTokens(config.originTokens);
  const exact = byOrigin[ref.base.toLowerCase()];
  if (exact !== undefined && exact !== "") return exact;
  if (ref.kind === "github" && config.githubToken !== undefined && config.githubToken !== "") {
    return config.githubToken;
  }
  if (config.gitToken === undefined || config.gitToken === "") return "";
  const bound = parseCredentialOrigin(config.gitTokenOrigin);
  if (bound === undefined) return config.gitToken;
  const repo = `${ref.base}/${ref.owner}/${ref.repo}`;
  if (bound === null) {
    throw new RepoNotAllowedError(
      repo,
      "SHIP_GIT_TOKEN_ORIGIN is not an origin (scheme://host[:port]), so SHIP_GIT_TOKEN is bound to nothing and is sent nowhere. " +
        "Fix it, or unset it to send the token to every allowlisted origin.",
    );
  }
  if (bound === ref.base.toLowerCase()) return config.gitToken;
  return "";
}

/**
 * The origins Ship would send a git credential to: every allowlist entry, plus
 * every origin with a token configured. Those are exactly the forges a run can
 * clone from, so they are exactly the ones worth asking about.
 */
export function forgeOrigins(policy?: RepoPolicyConfig): string[] {
  const out = new Set<string>();
  const add = (value: string | undefined): void => {
    if (value === undefined || value === "") return;
    try {
      out.add(new URL(value).origin);
    } catch {
      // Allowlist entries may be origin+owner ("http://host:1234/tyler"); the
      // URL parse above already handles those. Anything else is not an origin.
    }
  };
  // effectiveAllowlist folds SHIP_REPO_ALLOWLIST together with every project
  // record's clone URL, which is exactly the set a run can be pointed at.
  for (const entry of effectiveAllowlist(policy ?? {})) add(entry.origin);
  for (const origin of Object.keys(parseOriginTokens(policy?.originTokens))) add(origin);
  // The bound origin of SHIP_GIT_TOKEN is not an allowlist entry (it only says
  // where that token may go), but a credential does go there.
  const bound = parseCredentialOrigin(policy?.gitTokenOrigin);
  if (bound !== undefined && bound !== null) add(bound);
  return [...out];
}

/**
 * The credential a run would present to `origin` — credentialFor's order
 * without its per-repository allowlist gate, for checks that ask about a
 * forge rather than a repository (`teploy-ship join`): the exact
 * SHIP_GIT_TOKENS entry, then SHIP_GITHUB_TOKEN for github.com, then
 * SHIP_GIT_TOKEN unless SHIP_GIT_TOKEN_ORIGIN binds it elsewhere (or, being
 * malformed, to nothing). Empty when no credential would be sent.
 */
export function credentialForOrigin(origin: string, config: RepoPolicyConfig): string {
  const base = origin.toLowerCase().replace(/\/+$/, "");
  const exact = parseOriginTokens(config.originTokens)[base];
  if (exact !== undefined && exact !== "") return exact;
  let github = false;
  try {
    github = /(^|\.)github\.com$/.test(new URL(base).hostname);
  } catch {
    // not an origin: no GitHub token for it
  }
  if (github && config.githubToken !== undefined && config.githubToken !== "") return config.githubToken;
  if (config.gitToken === undefined || config.gitToken === "") return "";
  const bound = parseCredentialOrigin(config.gitTokenOrigin);
  if (bound === undefined || bound === base) return config.gitToken;
  return "";
}
