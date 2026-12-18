import assert from "node:assert/strict";
import test from "node:test";

import {
  RepoNotAllowedError,
  assertRepoAllowed,
  credentialFor,
  credentialForOrigin,
  forgeOrigins,
  credentialWarnings,
  effectiveAllowlist,
  isAllowed,
  parseAllowlist,
  parseCredentialOrigin,
  parseOriginTokens,
  policyFromEnv,
} from "./repo-policy.js";
import { parseRepoUrl } from "./git.js";

const ATTACKER = "https://attacker.example/org/repo";
const OURS = "https://github.com/useteploy/teploy-cli";
const FORGEJO = "http://100.108.123.49:49152/tyler/teploy-ship";

test("parseAllowlist reads origin, origin+owner and exact-repo entries", () => {
  const entries = parseAllowlist(
    "https://github.com/useteploy, http://100.108.123.49:49152/tyler/teploy-ship\nhttps://git.example.com/",
  );
  assert.deepEqual(entries, [
    { origin: "https://github.com", owner: "useteploy" },
    { origin: "http://100.108.123.49:49152", owner: "tyler", repo: "teploy-ship" },
    { origin: "https://git.example.com" },
  ]);
});

test("parseAllowlist drops malformed entries instead of widening the list", () => {
  assert.deepEqual(parseAllowlist("not-a-url, ftp://x/y, ,"), []);
  assert.deepEqual(parseAllowlist(undefined), []);
  assert.deepEqual(parseAllowlist("   "), []);
});

test("isAllowed matches at the configured precision, case-insensitively", () => {
  const owner = parseAllowlist("https://github.com/useteploy");
  assert.equal(isAllowed(parseRepoUrl("https://github.com/useteploy/anything"), owner), true);
  assert.equal(isAllowed(parseRepoUrl("https://GITHUB.com/UseTeploy/Anything"), owner), true);
  assert.equal(isAllowed(parseRepoUrl("https://github.com/someone-else/repo"), owner), false);

  const exact = parseAllowlist("https://github.com/useteploy/teploy-cli");
  assert.equal(isAllowed(parseRepoUrl(OURS), exact), true);
  assert.equal(isAllowed(parseRepoUrl("https://github.com/useteploy/other"), exact), false);

  // Host must match exactly — a lookalike origin is not the allowlisted one.
  assert.equal(isAllowed(parseRepoUrl("https://github.com.evil.test/useteploy/x"), owner), false);
});

test("TS-001: an external repo is refused outright when no origin has been declared", () => {
  assert.throws(
    () => assertRepoAllowed(ATTACKER, { trust: "external", config: {} }),
    (e: unknown) => e instanceof RepoNotAllowedError && /SHIP_GIT_TOKENS|SHIP_REPO_ALLOWLIST/.test((e as Error).message),
  );
});

test("an operator-typed repo still works with no allowlist (deployments keep running)", () => {
  const ref = assertRepoAllowed(FORGEJO, { trust: "operator", config: {} });
  assert.equal(ref.owner, "tyler");
  assert.equal(ref.repo, "teploy-ship");
});

test("with an allowlist, BOTH trust levels are bound by it", () => {
  const config = { allowlist: "https://github.com/useteploy" };
  assert.equal(assertRepoAllowed(OURS, { trust: "external", config }).repo, "teploy-cli");
  for (const trust of ["operator", "external"] as const) {
    assert.throws(
      () => assertRepoAllowed(ATTACKER, { trust, config }),
      RepoNotAllowedError,
      `${trust} must not reach a non-allowlisted origin`,
    );
  }
});

test("file:// remotes need no allowlist and take no credential", () => {
  const ref = assertRepoAllowed("file:///tmp/bare/owner/repo.git", { trust: "external", config: {} });
  assert.equal(ref.base, "file://");
  assert.equal(credentialFor(ref, { gitToken: "secret" }), "");
});

test("TS-001: credentialFor refuses to hand a token to a non-allowlisted origin", () => {
  const config = { allowlist: "https://github.com/useteploy", gitToken: "deploy-token" };
  assert.throws(() => credentialFor(parseRepoUrl(ATTACKER), config), RepoNotAllowedError);
  assert.equal(credentialFor(parseRepoUrl(OURS), config), "deploy-token");
});

test("credentialFor prefers an exact per-origin token, then github, then the generic one", () => {
  const config = {
    originTokens: JSON.stringify({
      "http://100.108.123.49:49152": "forgejo-token",
      "https://github.com": "gh-origin-token",
    }),
    gitToken: "generic",
    githubToken: "gh-fallback",
  };
  assert.equal(credentialFor(parseRepoUrl(FORGEJO), config), "forgejo-token");
  assert.equal(credentialFor(parseRepoUrl(OURS), config), "gh-origin-token");
  // An origin the config never mentions falls back to the generic token only
  // when it is allowlisted — see the test below for why.
  assert.equal(
    credentialFor(parseRepoUrl("https://other.example/a/b"), { ...config, allowlist: "https://other.example" }),
    "generic",
  );

  const noOrigins = { gitToken: "generic", githubToken: "gh-fallback" };
  assert.equal(credentialFor(parseRepoUrl(OURS), noOrigins), "gh-fallback");
  assert.equal(credentialFor(parseRepoUrl(FORGEJO), noOrigins), "generic");
});

test("once any origin is named, the generic token is not sent to unnamed ones", () => {
  // Naming per-origin credentials is a statement about where Ship belongs. An
  // origin outside that set has no credential of its own, and quietly reaching
  // for the origin-less token is the exact behaviour that made an arbitrary URL
  // dangerous in the first place — so it is refused, with the fix in the message.
  const config = {
    originTokens: JSON.stringify({ "https://github.com": "gh" }),
    gitToken: "generic",
  };
  assert.throws(() => credentialFor(parseRepoUrl("https://other.example/a/b"), config), RepoNotAllowedError);

  // Two ways to say yes, both explicit: give it a credential, or allowlist it.
  assert.equal(
    credentialFor(parseRepoUrl("https://other.example/a/b"), {
      ...config,
      originTokens: JSON.stringify({ "https://github.com": "gh", "https://other.example": "other" }),
    }),
    "other",
  );
  assert.equal(
    credentialFor(parseRepoUrl("https://other.example/a/b"), { ...config, allowlist: "https://other.example" }),
    "generic",
  );
});

test("parseOriginTokens tolerates junk without throwing at config time", () => {
  assert.deepEqual(parseOriginTokens("{not json"), {});
  assert.deepEqual(parseOriginTokens("[1,2]"), {});
  assert.deepEqual(parseOriginTokens(undefined), {});
  assert.deepEqual(parseOriginTokens('{"https://x.test/":"t","https://y.test":""}'), { "https://x.test": "t" });
});

test("an unparseable repo URL is refused, not passed through", () => {
  assert.throws(() => assertRepoAllowed("https://github.com/onlyowner", { trust: "operator" }), RepoNotAllowedError);
  assert.throws(() => assertRepoAllowed("ssh://git@github.com/a/b", { trust: "operator" }), RepoNotAllowedError);
});

test("a per-origin credential allows its own origin — no second variable to set", () => {
  // Secure-by-default: declaring "this token is for github.com" already says
  // Ship may talk to github.com. Making the operator repeat that in a separate
  // allowlist is the burden-on-the-customer pattern, and the step people skip.
  const config = { originTokens: JSON.stringify({ "https://github.com": "ghp_x" }) };
  assert.equal(assertRepoAllowed(OURS, { trust: "external", config }).repo, "teploy-cli");
  // Other origins are still refused — the implication is per-origin, not blanket.
  assert.throws(() => assertRepoAllowed(ATTACKER, { trust: "external", config }), RepoNotAllowedError);
});

test("an origin-less token still requires an explicit allowlist for external work", () => {
  // SHIP_GIT_TOKEN has no host attached, so it goes wherever the URL says —
  // exactly the exfiltration path. This is the one case that must be declared.
  const config = { gitToken: "a-token-with-no-origin" };
  assert.throws(
    () => assertRepoAllowed(OURS, { trust: "external", config }),
    (e: unknown) => e instanceof RepoNotAllowedError && /SHIP_GIT_TOKENS|SHIP_REPO_ALLOWLIST/.test((e as Error).message),
  );
  // Declaring it explicitly works, as does giving that token an origin.
  assert.ok(assertRepoAllowed(OURS, { trust: "external", config: { ...config, allowlist: "https://github.com" } }));
});

test("effectiveAllowlist merges declared and implied entries without duplicating", () => {
  const entries = effectiveAllowlist({
    allowlist: "https://github.com/useteploy",
    originTokens: JSON.stringify({ "https://github.com": "t", "https://git.example.com": "t2" }),
  });
  // The declared owner-scoped entry survives; the credential adds the origins.
  assert.ok(entries.some((e) => e.origin === "https://github.com" && e.owner === "useteploy"));
  assert.ok(entries.some((e) => e.origin === "https://git.example.com" && e.owner === undefined));
});

// ── S-5 (audit 2026-12): the generic token's origin ───────────────────────

const FORGE = "https://git.example.com";
const OTHER = "https://gitlab.example.com";

test("S-5 control: unbound, the generic token still goes to every allowlisted origin", () => {
  const config = { gitToken: "forge-token", allowlist: `${FORGE},${OTHER}` };
  assert.equal(credentialFor(parseRepoUrl(`${FORGE}/a/b`), config), "forge-token");
  assert.equal(credentialFor(parseRepoUrl(`${OTHER}/a/b`), config), "forge-token", "the other forge is handed the first forge's token");
});

test("S-5: a token bound to one origin is sent nowhere else — the other origin gets no credential, not an error", () => {
  const config = { gitToken: "forge-token", gitTokenOrigin: `${FORGE}/`, allowlist: `${FORGE},${OTHER}` };
  assert.equal(credentialFor(parseRepoUrl(`${FORGE}/a/b`), config), "forge-token", "its own origin, trailing slash and all");
  // Review fix: an allowlisted repo on another origin is a credential-free
  // clone (a public repository still works), never the token, never a throw.
  assert.equal(credentialFor(parseRepoUrl(`${OTHER}/a/b`), config), "");
  // An origin with a credential of its own is not affected by the binding.
  assert.equal(credentialFor(parseRepoUrl(`${OTHER}/a/b`), { ...config, originTokens: JSON.stringify({ [OTHER]: "other" }) }), "other");
  // Nor is GitHub's own token.
  assert.equal(credentialFor(parseRepoUrl(OURS), { gitToken: "generic", gitTokenOrigin: FORGE, githubToken: "gh", allowlist: "https://github.com" }), "gh");
});

test("review: SHIP_GIT_TOKEN_ORIGIN never widens a declared allowlist", () => {
  const config = { gitToken: "gh-token", gitTokenOrigin: "https://github.com", allowlist: "https://github.com/myorg" };
  // Before the fix the bound origin joined the list as a whole-origin entry,
  // so the attacker's repo on the same host was allowed and handed the token.
  assert.throws(() => assertRepoAllowed("https://github.com/attacker/evil", { trust: "external", config }), RepoNotAllowedError);
  assert.throws(() => assertRepoAllowed("https://github.com/attacker/evil", { trust: "operator", config }), RepoNotAllowedError);
  assert.throws(() => credentialFor(parseRepoUrl("https://github.com/attacker/evil"), config), RepoNotAllowedError);
  assert.equal(assertRepoAllowed("https://github.com/myorg/app", { trust: "external", config }).repo, "app");
  assert.equal(credentialFor(parseRepoUrl("https://github.com/myorg/app"), config), "gh-token");
  assert.equal(effectiveAllowlist(config).some((e) => e.owner === undefined), false);
});

test("review: a bound token does not stand in for an allowlist — external work still needs one", () => {
  const config = { gitToken: "forge-token", gitTokenOrigin: FORGE };
  assert.throws(() => assertRepoAllowed(`${FORGE}/a/b`, { trust: "external", config }), RepoNotAllowedError);
  assert.deepEqual(effectiveAllowlist(config), []);
  // An operator-typed URL is allowed as with any unset allowlist, and the binding still holds.
  assert.equal(credentialFor(parseRepoUrl(`${FORGE}/a/b`), config), "forge-token");
  assert.equal(credentialFor(parseRepoUrl(`${OTHER}/a/b`), config), "");
});

test("review: a SHIP_GIT_TOKENS origin does not widen a declared entry for the same origin", () => {
  const config = { allowlist: "https://github.com/myorg", originTokens: JSON.stringify({ "https://github.com": "t" }) };
  assert.throws(() => assertRepoAllowed("https://github.com/attacker/evil", { trust: "external", config }), RepoNotAllowedError);
  assert.equal(assertRepoAllowed("https://github.com/myorg/app", { trust: "external", config }).repo, "app");
});

test("review: credentialWarnings names an unbound token sent to more than one origin", () => {
  assert.deepEqual(credentialWarnings({ gitToken: "t", allowlist: FORGE }), []);
  const [warning] = credentialWarnings({ gitToken: "t", allowlist: `${FORGE}/team,${OTHER}` });
  assert.match(warning ?? "", /2 allowed origins/);
  assert.match(warning ?? "", /SHIP_GIT_TOKEN_ORIGIN/);
  assert.equal((warning ?? "").includes("\"t\""), false);
  // Bound, or every other origin carrying its own credential: nothing to say.
  assert.deepEqual(credentialWarnings({ gitToken: "t", gitTokenOrigin: FORGE, allowlist: `${FORGE},${OTHER}` }), []);
  assert.deepEqual(credentialWarnings({ gitToken: "t", allowlist: `${FORGE},${OTHER}`, originTokens: JSON.stringify({ [OTHER]: "o" }) }), []);
  assert.deepEqual(credentialWarnings({ allowlist: `${FORGE},${OTHER}` }), []);
});

test("S-5: a malformed binding fails closed — the token is bound to nothing, never to everything", () => {
  for (const bad of ["git.example.com", "https://git.example.com/team", "ftp://git.example.com", "https://git.example.com?x=1"]) {
    const config = { gitToken: "forge-token", gitTokenOrigin: bad, allowlist: `${FORGE},${OTHER}` };
    assert.equal(parseCredentialOrigin(bad), null, bad);
    assert.throws(() => credentialFor(parseRepoUrl(`${FORGE}/a/b`), config), /is not an origin/, `${bad}: its own origin included`);
    assert.throws(() => credentialFor(parseRepoUrl(`${OTHER}/a/b`), config), /is not an origin/, bad);
  }
  // Unset, empty and whitespace are all "unbound".
  assert.equal(parseCredentialOrigin(undefined), undefined);
  assert.equal(parseCredentialOrigin("  "), undefined);
  assert.equal(credentialFor(parseRepoUrl(`${FORGE}/a/b`), { gitToken: "forge-token", gitTokenOrigin: "  " }), "forge-token");
});

test("S-5: policyFromEnv carries SHIP_GIT_TOKEN_ORIGIN", () => {
  assert.deepEqual(policyFromEnv({ SHIP_GIT_TOKEN: "t", SHIP_GIT_TOKEN_ORIGIN: FORGE }), { gitToken: "t", gitTokenOrigin: FORGE });
  assert.equal("gitTokenOrigin" in policyFromEnv({ SHIP_GIT_TOKEN: "t" }), false);
});

test("forgeOrigins and credentialForOrigin: every forge a credential may reach, and what it would be sent", () => {
  const config = {
    allowlist: "https://github.com/acme",
    originTokens: '{"http://forge.example:3000":"per-origin"}',
    gitToken: "generic",
    gitTokenOrigin: "https://git.example",
    githubToken: "gh",
  };
  assert.deepEqual(forgeOrigins(config).sort(), ["http://forge.example:3000", "https://git.example", "https://github.com"]);
  assert.equal(credentialForOrigin("http://forge.example:3000", config), "per-origin");
  assert.equal(credentialForOrigin("https://github.com", config), "gh");
  assert.equal(credentialForOrigin("https://git.example", config), "generic");
  assert.equal(credentialForOrigin("https://other.example", config), "", "bound elsewhere: nothing");
  assert.equal(credentialForOrigin("https://other.example", { gitToken: "generic" }), "generic", "unbound: everywhere, as before");
  assert.equal(credentialForOrigin("https://git.example", { gitToken: "generic", gitTokenOrigin: "not an origin/path" }), "", "malformed binding: nowhere");
});
