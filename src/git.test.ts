import { mkdtempSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createServer } from "node:http";
import { LocalExecutor, type AgentExecutor } from "@neutron-build/agents";

import {
  assertGitSafe,
  authenticatedUrl,
  gitCredential,
  gitCredentialMode,
  closePullRequest,
  commitAndPush,
  publishedDiff,
  markPullRequestReady,
  mergePullRequest,
  mergePullRequestReconciled,
  readPullRequestState,
  findOpenPullRequest,
  formatReviewComments,
  listPrReviewComments,
  openPullRequest,
  parseRepoUrl,
  pullRequestUrl,
  rebaseOntoBase,
  rebaseStackedOnto,
  retargetPullRequest,
  resolvePr,
  checkoutRepo,
  checkoutRepoAtSha,
  hasClone,
  reuseRepo,
  reuseRepoForPr,
  setupRepo,
  setupStackedRepo,
  SHIP_COMMENT_MARKER,
  truncateMiddle,
  withTrailers,
  WORKING_DIFF_MAX_CHARS,
  uploadPrAsset,
} from "./git.js";
import { LOOK_IMAGE_DATA_CLASS, RECORDING_DATA_CLASS } from "./artifacts.js";
import { credentialFor } from "./repo-policy.js";

// SHIP-02 tier 2: the worker-side staging repositories go somewhere disposable.
process.env.SHIP_GIT_STAGING_DIR ??= mkdtempSync(join(tmpdir(), "ship-git-staging-"));

test("assertGitSafe rejects shell-active refs (command-injection defense)", () => {
  // These are all valid git branch names but would execute under sh -c.
  for (const bad of ["a$(id)", "a`id`b", "a;id", "a|id", "a&&id", "a b", "a>b", "a\nid", "-x", "..", "a/../b", "/lead", "trail/"]) {
    assert.throws(() => assertGitSafe("branch", bad), new RegExp("unsafe git"), `should reject ${JSON.stringify(bad)}`);
  }
  // Legitimate names pass through unchanged.
  for (const ok of ["main", "feat/x-1", "release-2.0", "ship/auth-race", "a_b.c"]) {
    assert.equal(assertGitSafe("branch", ok), ok);
  }
});

test("parseRepoUrl refuses an owner/repo with injection characters", () => {
  assert.throws(() => parseRepoUrl("http://h/o/r$(id)"), /unsafe git/);
  assert.throws(() => parseRepoUrl("http://h/ow;ner/repo"), /unsafe git/);
});

test("parseRepoUrl: forgejo and github, .git suffix, credentials URL", () => {
  const forgejo = parseRepoUrl("http://forgejo.example.com:3000/Tyler/teploy-ship.git");
  assert.equal(forgejo.kind, "forgejo");
  assert.equal(forgejo.base, "http://forgejo.example.com:3000");
  assert.equal(forgejo.owner, "Tyler");
  assert.equal(forgejo.repo, "teploy-ship");
  assert.equal(forgejo.cloneUrl, "http://forgejo.example.com:3000/Tyler/teploy-ship.git");

  const github = parseRepoUrl("https://github.com/useteploy/teploy");
  assert.equal(github.kind, "github");
  assert.equal(github.cloneUrl, "https://github.com/useteploy/teploy.git");

  assert.equal(authenticatedUrl(forgejo, "s3cr3t"), "http://s3cr3t@forgejo.example.com:3000/Tyler/teploy-ship.git");
  assert.throws(() => parseRepoUrl("git@github.com:a/b.git"));
  assert.throws(() => parseRepoUrl("http://host/onlyowner"));
});

test("setupRepo + commitAndPush against a local bare remote", async () => {
  // a bare "origin" seeded with one commit on main
  const bare = await mkdtemp(join(tmpdir(), "ship-git-bare-"));
  const seed = await mkdtemp(join(tmpdir(), "ship-git-seed-"));
  const seeder = new LocalExecutor({ root: seed });
  await seeder.exec(`git init -q -b main . && git config user.email t@t && git config user.name t && echo hello > readme.md && git add -A && git commit -qm seed && git clone -q --bare . ${bare}/repo.git`);

  // parseRepoUrl requires http(s); build the ref by hand for the file:// remote
  const ref = {
    kind: "forgejo" as const,
    base: "file://",
    owner: "local",
    repo: "repo",
    cloneUrl: `${bare}/repo.git`,
  };

  const work = await mkdtemp(join(tmpdir(), "ship-git-work-"));
  const executor = new LocalExecutor({ root: work });
  // file:// remotes take no credentials — token still exercised in the URL builder path above
  const checkout = await setupRepo(executor, { ref: { ...ref, cloneUrl: ref.cloneUrl }, token: "", runId: "run-test1234" });
  assert.equal(checkout.base, "main");
  assert.equal(checkout.branch, "ship/run-test1234");

  // no changes -> "empty" (no PR)
  assert.deepEqual(await commitAndPush(executor, { ref, token: "", checkout, message: "noop" }), { kind: "empty" });

  // agent-style tree edit -> committed and pushed
  await executor.exec("echo fixed >> readme.md && echo new > lib.py");
  const pushed = await commitAndPush(executor, { ref, token: "", checkout, message: "fix: the thing\n\nrun-test1234" });
  assert.equal(pushed.kind, "pushed", "an ordinary two-file change passes the publication screen");

  const snapshot = await publishedDiff(executor, checkout.base);
  assert.match(snapshot ?? "", /diff --git a\/lib.py b\/lib.py/);
  assert.match(snapshot ?? "", /\+fixed/);

  const check = new LocalExecutor({ root: bare });
  const branchList = await check.exec("cd repo.git && git branch --list 'ship/*'");
  assert.match(branchList.stdout, /ship\/run-test1234/);
  const show = await check.exec("cd repo.git && git show ship/run-test1234:lib.py");
  assert.equal(show.stdout.trim(), "new");
  const author = await check.exec("cd repo.git && git log -1 --format='%an <%ae>' ship/run-test1234");
  assert.match(author.stdout, /Teploy Ship <ship@teploy\.dev>/);
});

test("the ACP vendor-state excludes never touch the global list: a run committing .gemini/settings.json ships it", async () => {
  // Repos legitimately commit .gemini/settings.json (and .qwen/, .grok/ peer
  // state); hiding those directories from `git add -A` for EVERY run would
  // silently drop such deliverables — including a native run's. The vendor
  // excludes are the ACP adapter's belt (harness-acp.ts), not the checkout's.
  const bare = await mkdtemp(join(tmpdir(), "ship-git-bare-"));
  const seed = await mkdtemp(join(tmpdir(), "ship-git-seed-"));
  const seeder = new LocalExecutor({ root: seed });
  await seeder.exec(`git init -q -b main . && git config user.email t@t && git config user.name t && echo hello > readme.md && git add -A && git commit -qm seed && git clone -q --bare . ${bare}/repo.git`);
  const ref = { kind: "forgejo" as const, base: "file://", owner: "local", repo: "repo", cloneUrl: `${bare}/repo.git` };
  const work = await mkdtemp(join(tmpdir(), "ship-git-work-"));
  const executor = new LocalExecutor({ root: work });
  const checkout = await setupRepo(executor, { ref, token: "", runId: "run-vendor" });
  // The workspace exclude file carries none of the vendor dirs.
  const excludeFile = await executor.exec("cat .git/info/exclude");
  for (const dir of [".gemini/", ".qwen/", ".grok/"]) {
    assert.ok(!excludeFile.stdout.includes(dir), `${dir} is not excluded for an ordinary checkout`);
  }
  // The run's deliverable IS a settings file the repo wants to commit.
  await executor.exec("mkdir -p .gemini && echo '{\"model\":\"gemini-2.5-pro\"}' > .gemini/settings.json");
  const pushed = await commitAndPush(executor, { ref, token: "", checkout, message: "chore: pin the repo gemini settings\n\nrun-vendor" });
  assert.equal(pushed.kind, "pushed", "an untracked .gemini/settings.json is a deliverable, not scratch");
  const snapshot = await publishedDiff(executor, checkout.base);
  assert.match(snapshot ?? "", /diff --git a\/\.gemini\/settings\.json b\/\.gemini\/settings\.json/, "the settings file reached the commit");
  const check = new LocalExecutor({ root: bare });
  const show = await check.exec(`cd repo.git && git show ${checkout.branch}:.gemini/settings.json`);
  assert.match(show.stdout, /gemini-2\.5-pro/);
});

test("openPullRequest hits the right endpoint per host kind", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ number: 7, html_url: "http://pr/7" }), { status: 201 });
  }) as typeof fetch;

  const forgejo = parseRepoUrl("http://forge.example:3000/Tyler/app");
  const pr = await openPullRequest({ ref: forgejo, token: "tok", head: "ship/x", base: "main", title: "t", body: "b", fetchImpl });
  assert.equal(pr.number, 7);
  assert.equal(calls[0]?.url, "http://forge.example:3000/api/v1/repos/Tyler/app/pulls");
  assert.equal((calls[0]?.init.headers as Record<string, string>).authorization, "token tok");

  const github = parseRepoUrl("https://github.com/o/r");
  await openPullRequest({ ref: github, token: "tok", head: "ship/x", base: "main", title: "t", body: "b", fetchImpl });
  assert.equal(calls[1]?.url, "https://api.github.com/repos/o/r/pulls");
  assert.equal((calls[1]?.init.headers as Record<string, string>).authorization, "Bearer tok");

  // failure surfaces status + body
  const failImpl = (async () => new Response("nope", { status: 422 })) as typeof fetch;
  await assert.rejects(
    () => openPullRequest({ ref: forgejo, token: "tok", head: "h", base: "b", title: "t", body: "b", fetchImpl: failImpl }),
    /422.*nope/s,
  );
});

test("credentialFor picks the GitHub token for github.com, default elsewhere", () => {
  const github = parseRepoUrl("https://github.com/o/r");
  const forgejo = parseRepoUrl("http://forgejo.example.com:3000/o/r.git");
  assert.equal(credentialFor(github, { gitToken: "fj", githubToken: "gh" }), "gh");
  assert.equal(credentialFor(github, { gitToken: "fj" }), "fj", "single-token deploys keep working");
  assert.equal(credentialFor(forgejo, { gitToken: "fj", githubToken: "gh" }), "fj");
  assert.equal(credentialFor(forgejo, {}), "");
});

test("TS-044: the human PR path is /pull on GitHub and /pulls elsewhere", () => {
  const gh = parseRepoUrl("https://github.com/useteploy/teploy-cli");
  const fj = parseRepoUrl("http://forgejo.example.com:3000/tyler/teploy-ship");
  assert.equal(pullRequestUrl(gh, 12), "https://github.com/useteploy/teploy-cli/pull/12");
  assert.equal(pullRequestUrl(fj, 12), "http://forgejo.example.com:3000/tyler/teploy-ship/pulls/12");
});

test("TS-023: a fork PR keeps the head repository, a same-repo PR does not", async () => {
  const ref = parseRepoUrl("https://github.com/useteploy/teploy-cli");
  const reply = (body: unknown) =>
    (async () => ({ ok: true, json: async () => body })) as unknown as typeof fetch;

  const fork = await resolvePr(ref, "t", 7, reply({
    head: { ref: "patch-1", sha: "abc123", repo: { full_name: "outsider/teploy-cli", clone_url: "https://github.com/outsider/teploy-cli.git" } },
    base: { ref: "main", repo: { full_name: "useteploy/teploy-cli" } },
  }));
  assert.equal(fork.branch, "patch-1");
  assert.equal(fork.headRepo, "https://github.com/outsider/teploy-cli.git", "the branch lives in the fork, not the base");
  assert.equal(fork.headSha, "abc123");

  const same = await resolvePr(ref, "t", 8, reply({
    head: { ref: "ship/run-1", sha: "def456", repo: { full_name: "useteploy/teploy-cli", clone_url: "https://github.com/useteploy/teploy-cli.git" } },
    base: { ref: "main", repo: { full_name: "useteploy/teploy-cli" } },
  }));
  assert.equal(same.headRepo, undefined, "same-repo PRs fetch from origin as before");
});

test("a fork's branch name is still validated before it reaches a shell", async () => {
  const ref = parseRepoUrl("https://github.com/useteploy/teploy-cli");
  const evil = (async () => ({
    ok: true,
    json: async () => ({
      head: { ref: "x;$(curl evil.test)", repo: { full_name: "o/r", clone_url: "https://github.com/o/r.git" } },
      base: { ref: "main", repo: { full_name: "useteploy/teploy-cli" } },
    }),
  })) as unknown as typeof fetch;
  await assert.rejects(() => resolvePr(ref, "t", 9, evil), /refusing unsafe git branch/);
});

test("TS-003: incomplete work publishes as a draft (GitHub) or WIP (Forgejo)", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return { ok: true, json: async () => ({ number: 3, html_url: "http://x/pull/3" }) };
  }) as unknown as typeof fetch;

  await openPullRequest({
    ref: parseRepoUrl("https://github.com/o/r"),
    token: "t", head: "h", base: "main", title: "fix the thing", body: "b", draft: true, fetchImpl,
  });
  assert.equal(bodies[0]!.draft, true, "GitHub takes a draft flag");
  assert.equal(bodies[0]!.title, "fix the thing", "and needs no title marker");

  await openPullRequest({
    ref: parseRepoUrl("http://forge.test/o/r"),
    token: "t", head: "h", base: "main", title: "fix the thing", body: "b", draft: true, fetchImpl,
  });
  assert.equal(bodies[1]!.draft, undefined, "Forgejo has no draft flag on create");
  assert.equal(bodies[1]!.title, "WIP: fix the thing", "so it uses the WIP prefix its UI honours");

  await openPullRequest({
    ref: parseRepoUrl("http://forge.test/o/r"),
    token: "t", head: "h", base: "main", title: "fix the thing", body: "b", fetchImpl,
  });
  assert.equal(bodies[2]!.title, "fix the thing", "a completed run is not marked WIP");
});

test("TS-015: an existing open PR is found rather than duplicated on replay", async () => {
  const ref = parseRepoUrl("http://forge.test/o/r");
  const found = (async () => ({
    ok: true,
    json: async () => [{ number: 5, html_url: "http://forge.test/o/r/pulls/5", head: { ref: "ship/run-1" } }],
  })) as unknown as typeof fetch;
  const existing = await findOpenPullRequest({ ref, token: "t", head: "ship/run-1", owner: "o", fetchImpl: found });
  assert.equal(existing?.number, 5);

  const none = (async () => ({ ok: true, json: async () => [] })) as unknown as typeof fetch;
  assert.equal(await findOpenPullRequest({ ref, token: "t", head: "ship/run-1", owner: "o", fetchImpl: none }), null);

  // A failed lookup must not block publishing — it returns null and the caller creates.
  const broken = (async () => ({ ok: false, json: async () => ({}) })) as unknown as typeof fetch;
  assert.equal(await findOpenPullRequest({ ref, token: "t", head: "ship/run-1", owner: "o", fetchImpl: broken }), null);
});

// --- A3: the critic's diff window ---
//
// The default was 6000 chars taken from the HEAD of the diff, which is two or
// three files of a real change: a 15-file diff was reviewed on its opening
// files. `git diff` orders hunks by path, so head-truncation is not a neutral
// sample either — it is alphabetical.

test("truncateMiddle returns short text untouched", () => {
  assert.equal(truncateMiddle("short", 100), "short");
  assert.equal(truncateMiddle("", 100), "");
});

test("truncateMiddle keeps BOTH ends of an oversized diff and says what it dropped", () => {
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i}`);
  const out = truncateMiddle(lines.join("\n"), 600);
  assert.match(out, /^line 0\n/, "the head survives");
  assert.match(out, /line 399$/, "and so does the tail — this is the whole point");
  assert.match(out, /chars omitted from the middle/);
  assert.ok(out.length <= 700, `stayed near the window, got ${out.length}`);
});

test("truncateMiddle cuts on line boundaries so neither half ends mid-hunk", () => {
  const lines = Array.from({ length: 200 }, (_, i) => `+ some source line number ${i}`);
  const out = truncateMiddle(lines.join("\n"), 800);
  const [head, tail] = out.split(/\n\n\.\.\. \[\d+ chars omitted from the middle of this diff\] \.\.\.\n\n/);
  assert.ok(head !== undefined && tail !== undefined, "the marker splits it in two");
  for (const line of `${head}\n${tail}`.split("\n")) {
    assert.match(line, /^\+ some source line number \d+$/, `a whole line, not a fragment: ${JSON.stringify(line)}`);
  }
});

test("truncateMiddle survives a single line longer than the whole window", () => {
  const out = truncateMiddle("x".repeat(5000), 200);
  assert.ok(out.length <= 300);
  assert.match(out, /chars omitted from the middle/);
});

test("WORKING_DIFF_MAX_CHARS is large enough for a real multi-file change", () => {
  // The regression this guards: a default small enough that the reviewer only
  // ever sees the first few files of the diff it is judging.
  assert.ok(WORKING_DIFF_MAX_CHARS >= 20_000, `got ${WORKING_DIFF_MAX_CHARS}`);
});

// --- C3: reading a review back off the forge ---
//
// Intake coalesces a batched review onto ONE task, which means the later
// deliveries' bodies are dropped (intake.ts:136 returns the existing task
// unchanged). Reading the comments back is the only way the run that addresses
// the task can see the whole review.

/** A fetch that answers a fixed url→body map and records what was asked for. */
function stubFetch(routes: Record<string, unknown>, seen: string[] = []): typeof fetch {
  return (async (url: string) => {
    seen.push(String(url));
    const key = Object.keys(routes).find((route) => String(url).startsWith(route));
    if (key === undefined) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => routes[key] };
  }) as unknown as typeof fetch;
}

test("listPrReviewComments reads GitHub's flat comments route and drops Ship's own notes", async () => {
  const ref = parseRepoUrl("https://github.com/o/r");
  const seen: string[] = [];
  const fetchImpl = stubFetch(
    {
      "https://api.github.com/repos/o/r/pulls/12/comments": [
        {
          id: 1,
          pull_request_review_id: 55,
          body: "this leaks the handle",
          path: "src/pool.ts",
          line: 42,
          side: "RIGHT",
          diff_hunk: "@@ -40,6 +40,7 @@",
          user: { login: "reviewer" },
        },
        { id: 2, pull_request_review_id: 55, body: "rename this", path: "src/a.ts", original_line: 9 },
        { id: 3, pull_request_review_id: 55, body: `${SHIP_COMMENT_MARKER} addressed in 1a2b3c`, path: "src/a.ts" },
      ],
    },
    seen,
  );
  const comments = await listPrReviewComments(ref, "t", 12, { fetchImpl });
  assert.equal(comments.length, 2, "Ship's own note is not feedback for Ship");
  assert.deepEqual(comments[0], {
    id: 1,
    reviewId: 55,
    path: "src/pool.ts",
    line: 42,
    side: "RIGHT",
    diffHunk: "@@ -40,6 +40,7 @@",
    body: "this leaks the handle",
    user: "reviewer",
  });
  assert.equal(comments[1]?.line, 9, "an outdated anchor falls back to original_line");
  assert.equal(seen.length, 1, "GitHub answers in one call");
});

test("listPrReviewComments walks Forgejo's per-review comments route (it has no flat one)", async () => {
  const ref = parseRepoUrl("http://forge.test/o/r");
  const seen: string[] = [];
  const fetchImpl = stubFetch(
    {
      "http://forge.test/api/v1/repos/o/r/pulls/12/reviews/9/comments": [
        { id: 2, body: "second round", path: "src/b.ts", line: 3 },
      ],
      "http://forge.test/api/v1/repos/o/r/pulls/12/reviews/8/comments": [
        { id: 1, body: "first round", path: "src/a.ts", line: 1 },
      ],
      "http://forge.test/api/v1/repos/o/r/pulls/12/reviews": [{ id: 8 }, { id: 9 }],
    },
    seen,
  );
  const all = await listPrReviewComments(ref, "t", 12, { fetchImpl });
  assert.deepEqual(all.map((c) => c.id).sort(), [1, 2]);
  // The review id the forge did not put on the comment is filled in from the
  // review it was fetched under — without it nothing could be filtered later.
  assert.deepEqual(all.map((c) => c.reviewId).sort(), [8, 9]);
  assert.ok(seen.some((u) => u.endsWith("/pulls/12/reviews")), "reviews are listed first");

  const one = await listPrReviewComments(ref, "t", 12, { reviewId: 9, fetchImpl });
  assert.deepEqual(one.map((c) => c.id), [2], "a single round can be asked for");
});

test("listPrReviewComments never throws — a failed read is an empty set, not a failed run", async () => {
  const ref = parseRepoUrl("https://github.com/o/r");
  const refused = (async () => ({ ok: false, status: 403, json: async () => ({}) })) as unknown as typeof fetch;
  assert.deepEqual(await listPrReviewComments(ref, "t", 12, { fetchImpl: refused }), []);
  const thrown = (async () => {
    throw new Error("ECONNRESET");
  }) as unknown as typeof fetch;
  assert.deepEqual(await listPrReviewComments(ref, "t", 12, { fetchImpl: thrown }), []);
  const garbage = (async () => ({ ok: true, status: 200, json: async () => ({ message: "nope" }) })) as unknown as typeof fetch;
  assert.deepEqual(await listPrReviewComments(ref, "t", 12, { fetchImpl: garbage }), []);
});

test("formatReviewComments names every comment's file and line, and says nothing when there is nothing", () => {
  assert.equal(formatReviewComments([]), "");
  const text = formatReviewComments([
    { id: 1, path: "src/pool.ts", line: 42, side: "RIGHT", diffHunk: "@@ -40 +40 @@", body: "leaks", user: "reviewer" },
    { id: 2, body: "no anchor" },
  ]);
  assert.match(text, /All 2 inline review comment\(s\)/);
  assert.match(text, /src\/pool\.ts, line 42 \(RIGHT side of the diff\)/);
  assert.match(text, /@@ -40 \+40 @@/);
  assert.match(text, /no file anchor/);
});

// --- D5 / L5: merging a pull request ---------------------------------------

const FORGEJO_REF = parseRepoUrl("https://forge.example/tyler/ship.git");
const GITHUB_REF = parseRepoUrl("https://github.com/tyler/ship.git");

/** Records the one call and answers with `reply`. */
function captureFetch(reply: { ok: boolean; status?: number; body?: unknown; text?: string }): {
  impl: typeof fetch;
  seen: { url: string; init: RequestInit }[];
} {
  const seen: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), init });
    return {
      ok: reply.ok,
      status: reply.status ?? (reply.ok ? 200 : 405),
      json: async () => {
        if (reply.body === undefined) throw new Error("no body");
        return reply.body;
      },
      text: async () => reply.text ?? "",
    };
  }) as unknown as typeof fetch;
  return { impl, seen };
}

test("D5: the merge call is PUT + merge_method on GitHub and POST + Do on Forgejo", async () => {
  const gh = captureFetch({ ok: true, body: { sha: "deadbeef", merged: true } });
  assert.deepEqual(await mergePullRequest(GITHUB_REF, "tok", 7, {}, gh.impl), { kind: "merged", sha: "deadbeef" });
  assert.equal(gh.seen[0]!.url, "https://api.github.com/repos/tyler/ship/pulls/7/merge");
  assert.equal(gh.seen[0]!.init.method, "PUT");
  assert.equal((gh.seen[0]!.init.headers as Record<string, string>).authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(String(gh.seen[0]!.init.body)), { merge_method: "squash" });

  const fj = captureFetch({ ok: true, body: {} });
  assert.deepEqual(await mergePullRequest(FORGEJO_REF, "tok", 7, { message: "why" }, fj.impl), { kind: "merged" });
  assert.equal(fj.seen[0]!.url, "https://forge.example/api/v1/repos/tyler/ship/pulls/7/merge");
  assert.equal(fj.seen[0]!.init.method, "POST");
  assert.equal((fj.seen[0]!.init.headers as Record<string, string>).authorization, "token tok");
  assert.deepEqual(JSON.parse(String(fj.seen[0]!.init.body)), { Do: "squash", MERGE_MESSAGE_FIELD: "why" });
});

test("D5: a Forgejo 200 with an empty body is a merge, not a crash", async () => {
  // Gitea/Forgejo answer this endpoint with no JSON at all. A `.json()` that
  // throws must not turn a successful merge into a failed one.
  const empty = (async () => ({ ok: true, status: 200, json: async () => { throw new Error("Unexpected end of JSON input"); }, text: async () => "" })) as unknown as typeof fetch;
  assert.deepEqual(await mergePullRequest(FORGEJO_REF, "tok", 3, {}, empty), { kind: "merged" });
});

test("D5: a refused merge is DATA — never a throw, so the PR stays open and the run succeeds", async () => {
  const refused = captureFetch({ ok: false, status: 405, text: "Pull Request is not mergeable" });
  assert.deepEqual(await mergePullRequest(FORGEJO_REF, "tok", 9, {}, refused.impl), {
    kind: "failed",
    status: 405,
    reason: "Pull Request is not mergeable",
  });

  const thrown = (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
  // status 0 distinguishes "never reached the forge" from "the forge said no".
  assert.deepEqual(await mergePullRequest(GITHUB_REF, "tok", 9, {}, thrown), { kind: "failed", status: 0, reason: "ECONNRESET" });
});

/** A forge whose /merge answer and pull-request state are scripted per call. */
function scriptableFetch(mergeReply: () => Promise<Response>, readReply: () => Promise<Response>): { impl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const impl = (async (url: string | URL | Request) => {
    const href = String(url);
    urls.push(href);
    return href.endsWith("/merge") ? mergeReply() : readReply();
  }) as unknown as typeof fetch;
  return { impl, urls };
}

test("A: readPullRequestState reads merged state and sha off the pull request", async () => {
  const ok = scriptableFetch(
    async () => new Response("no"),
    async () => new Response(JSON.stringify({ state: "closed", merged: true, merge_commit_sha: "cafe1234" }), { status: 200 }),
  );
  assert.deepEqual(await readPullRequestState(FORGEJO_REF, "tok", 7, ok.impl), { kind: "read", state: "closed", merged: true, sha: "cafe1234" });

  const open = scriptableFetch(
    async () => new Response("no"),
    async () => new Response(JSON.stringify({ state: "open", merged: false }), { status: 200 }),
  );
  assert.deepEqual(await readPullRequestState(GITHUB_REF, "tok", 7, open.impl), { kind: "read", state: "open", merged: false });

  const down = scriptableFetch(
    async () => new Response("no"),
    async () => { throw new Error("ECONNRESET"); },
  );
  assert.deepEqual(await readPullRequestState(FORGEJO_REF, "tok", 7, down.impl), { kind: "unreadable", reason: "ECONNRESET" });

  const refused = scriptableFetch(
    async () => new Response("no"),
    async () => new Response("gone", { status: 500 }),
  );
  assert.deepEqual(await readPullRequestState(FORGEJO_REF, "tok", 7, refused.impl), { kind: "unreadable", reason: "read failed (500)" });
});

test("A: an uncertain merge answer is reconciled by reading the pull request back, never guessed", async () => {
  // status 0: the merge call never answered, but the forge shows the pull
  // request merged — that IS the outcome, with the forge's own sha.
  const landed = scriptableFetch(
    async () => { throw new Error("ETIMEDOUT"); },
    async () => new Response(JSON.stringify({ state: "closed", merged: true, merge_commit_sha: "cafe1234" }), { status: 200 }),
  );
  assert.deepEqual(await mergePullRequestReconciled(GITHUB_REF, "tok", 9, {}, landed.impl), { kind: "merged", sha: "cafe1234", reconciled: true });
  assert.ok(landed.urls[1]!.endsWith("/pulls/9"), "the read-back targeted the same pull request");

  // A replayed merge the forge already performed answers 405; the read-back
  // turns the ambiguity into the truth instead of recording a failure.
  const replayed = scriptableFetch(
    async () => new Response("Pull Request is not mergeable", { status: 405 }),
    async () => new Response(JSON.stringify({ state: "closed", merged: true, merge_commit_sha: "cafe1234" }), { status: 200 }),
  );
  assert.deepEqual(await mergePullRequestReconciled(FORGEJO_REF, "tok", 9, {}, replayed.impl), { kind: "merged", sha: "cafe1234", reconciled: true });

  // A definitive refusal the provider stands behind (read-back open) stays a
  // failure — that is a real "no", not an unknown.
  const refused = scriptableFetch(
    async () => new Response("Pull Request is not mergeable", { status: 405 }),
    async () => new Response(JSON.stringify({ state: "open", merged: false }), { status: 200 }),
  );
  assert.equal((await mergePullRequestReconciled(FORGEJO_REF, "tok", 9, {}, refused.impl)).kind, "failed");

  // status 0 with an open read-back cannot distinguish "never arrived" from
  // "landed late": unknown, not failed.
  const inconclusive = scriptableFetch(
    async () => { throw new Error("ETIMEDOUT"); },
    async () => new Response(JSON.stringify({ state: "open", merged: false }), { status: 200 }),
  );
  const inconclusiveOutcome = await mergePullRequestReconciled(GITHUB_REF, "tok", 9, {}, inconclusive.impl);
  assert.equal(inconclusiveOutcome.kind, "unknown");
  assert.equal(inconclusiveOutcome.status, 0);

  // The provider unreachable for BOTH calls: unknown — the caller must not
  // record a failure it cannot prove.
  const dark = scriptableFetch(
    async () => { throw new Error("ETIMEDOUT"); },
    async () => { throw new Error("ECONNRESET"); },
  );
  const darkOutcome = await mergePullRequestReconciled(FORGEJO_REF, "tok", 9, {}, dark.impl);
  assert.equal(darkOutcome.kind, "unknown");
  assert.match(darkOutcome.reason, /read-back failed/);

  // A successful merge answer passes through untouched.
  const plain = scriptableFetch(
    async () => new Response(JSON.stringify({ sha: "deadbeef", merged: true }), { status: 200 }),
    async () => new Response("no"),
  );
  assert.deepEqual(await mergePullRequestReconciled(GITHUB_REF, "tok", 7, {}, plain.impl), { kind: "merged", sha: "deadbeef" });
  assert.equal(plain.urls.length, 1, "no read-back when the merge answered");
});

// --- C1 / C7: the merge boundary's forge calls and the rebase ----------------

test("C1: markPullRequestReady strips the WIP prefix on Forgejo and only then", async () => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  let title = "WIP: fix the thing";
  const fetchImpl = (async (url: string, init?: { method?: string; body?: string }) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body !== undefined ? JSON.parse(init.body) : undefined });
    if (init?.method === "PATCH" && init.body !== undefined) title = String((JSON.parse(init.body) as { title: string }).title);
    return { ok: true, json: async () => ({ title }) };
  }) as unknown as typeof fetch;

  const ready = await markPullRequestReady(FORGEJO_REF, "tok", 7, fetchImpl);
  assert.deepEqual(ready, { ok: true });
  assert.equal(calls[1]?.method, "PATCH", "the WIP prefix leaves by a title update");
  assert.equal((calls[1]?.body as { title?: string }).title, "fix the thing");
  assert.equal(calls[1]?.url, "https://forge.example/api/v1/repos/tyler/ship/pulls/7");

  // A title with no prefix is already ready: one GET, no PATCH.
  calls.length = 0;
  title = "fix the thing";
  assert.deepEqual(await markPullRequestReady(FORGEJO_REF, "tok", 7, fetchImpl), { ok: true });
  assert.equal(calls.length, 1, "nothing to change, nothing sent");
});

test("C1: markPullRequestReady uses the GraphQL mutation on GitHub, and says why when it cannot", async () => {
  const calls: { url: string; body: unknown }[] = [];
  let draft = true;
  const fetchImpl = (async (url: string, init?: { method?: string; body?: string }) => {
    calls.push({ url: String(url), body: init?.body !== undefined ? JSON.parse(init.body) : undefined });
    if (String(url).endsWith("/graphql")) draft = false;
    return { ok: true, json: async () => (draft ? { draft: true, node_id: "PR_node1" } : { errors: [] }) };
  }) as unknown as typeof fetch;

  assert.deepEqual(await markPullRequestReady(GITHUB_REF, "tok", 7, fetchImpl), { ok: true });
  assert.equal(calls[1]?.url, "https://api.github.com/graphql");
  assert.match(String((calls[1]?.body as { query?: string }).query), /markPullRequestReadyForReview/);
  assert.equal((calls[1]?.body as { variables?: { id?: string } }).variables?.id, "PR_node1");

  // Already ready: the GET answers draft:false and no mutation is sent.
  calls.length = 0;
  draft = false;
  const json = async () => ({ draft: false });
  const noop = (async (_u: string, init?: { body?: string }) => {
    calls.push({ url: "get", body: init?.body });
    return { ok: true, json };
  }) as unknown as typeof fetch;
  assert.deepEqual(await markPullRequestReady(GITHUB_REF, "tok", 7, noop), { ok: true });
  assert.equal(calls.length, 1);

  // A GraphQL error list is a refusal with the messages, never a throw.
  const failing = (async () => ({
    ok: true,
    json: async () => ({ draft: true, node_id: "PR_node1", errors: [{ message: "not yours" }] }),
  })) as unknown as typeof fetch;
  // two calls on one impl: the GET also returns errors, which is fine — the
  // mutation is still attempted and its answer is what is asserted.
  const refused = await markPullRequestReady(GITHUB_REF, "tok", 7, failing);
  assert.equal(refused.ok, false);
  assert.match(String(refused.reason), /not yours/);
});

test("C1: closePullRequest PATCHes state=closed on both forges and never throws", async () => {
  const fj = captureFetch({ ok: true, body: {} });
  assert.deepEqual(await closePullRequest(FORGEJO_REF, "tok", 7, fj.impl), { ok: true });
  assert.equal(fj.seen[0]!.url, "https://forge.example/api/v1/repos/tyler/ship/pulls/7");
  assert.equal(fj.seen[0]!.init.method, "PATCH");
  assert.deepEqual(JSON.parse(String(fj.seen[0]!.init.body)), { state: "closed" });

  const refused = captureFetch({ ok: false, status: 403, text: "forbidden" });
  const failed = await closePullRequest(GITHUB_REF, "tok", 7, refused.impl);
  assert.equal(failed.ok, false);
  assert.match(String(failed.reason), /403/);

  const thrown = (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
  const dead = await closePullRequest(GITHUB_REF, "tok", 7, thrown);
  assert.equal(dead.ok, false);
  assert.equal(dead.reason, "ECONNRESET");
});

/** A local bare remote with one commit on main, plus a Ship-style branch workspace. */
async function rebaseFixture(name: string): Promise<{
  bare: string;
  ref: ReturnType<typeof parseRepoUrl>;
  checkout: Awaited<ReturnType<typeof setupRepo>>;
  work: LocalExecutor;
  seed: LocalExecutor;
}> {
  const bare = await mkdtemp(join(tmpdir(), `${name}-bare-`));
  const seedDir = await mkdtemp(join(tmpdir(), `${name}-seed-`));
  const seed = new LocalExecutor({ root: seedDir });
  await seed.exec(
    `git init -q -b main . && git config user.email t@t && git config user.name t && echo hello > f.txt && git add -A && git commit -qm seed && git clone -q --bare . ${bare}/repo.git`,
  );
  const ref = { kind: "forgejo" as const, base: "file://", owner: "local", repo: "repo", cloneUrl: `${bare}/repo.git` };
  const workDir = await mkdtemp(join(tmpdir(), `${name}-work-`));
  const work = new LocalExecutor({ root: workDir });
  const checkout = await setupRepo(work, { ref, token: "", runId: "run-rebase1" });
  return { bare, ref, checkout, work, seed };
}

test("C7: rebaseOntoBase says up-to-date when the default branch has not moved", async () => {
  const { ref, checkout, work } = await rebaseFixture("git-rebase-uptodate");
  await work.exec("echo mine >> f.txt && git add -A && git commit -qm change");
  const outcome = await rebaseOntoBase(work, { ref, token: "", checkout });
  assert.equal(outcome.kind, "up-to-date");
  assert.match(String((outcome as { sha: string }).sha), /^[0-9a-f]{40}$/);
});

test("C7: a moved base rebases cleanly, force-pushes with lease, and reports the new sha", async () => {
  const { bare, ref, checkout, work, seed } = await rebaseFixture("git-rebase-clean");
  await work.exec("echo mine >> f.txt && git add -A && git commit -qm change && git push -q origin ship/run-rebase1");
  // main moves elsewhere while the branch is parked.
  await seed.exec(`echo moved > other.txt && git add -A && git commit -qm 'move main' && git push -q ${bare}/repo.git main`);

  const outcome = await rebaseOntoBase(work, { ref, token: "", checkout });
  assert.equal(outcome.kind, "rebased");
  const rebased = outcome as { base: string };
  assert.match(rebased.base, /^[0-9a-f]{40}$/);

  // The remote branch is the rebased bytes: main's other.txt is on it.
  const check = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "git-rebase-check-")) });
  await check.exec(`git clone -q --branch ship/run-rebase1 ${bare}/repo.git .`);
  const other = await check.exec("cat other.txt");
  assert.equal(other.stdout.trim(), "moved");
});

test("C7: a conflicting rebase is aborted, reported as files, and leaves the tree where it was", async () => {
  const { bare, ref, checkout, work, seed } = await rebaseFixture("git-rebase-conflict");
  await work.exec("echo mine > f.txt && git add -A && git commit -qm change && git push -q origin ship/run-rebase1");
  // The sha a parked run would return to: its own change, pushed.
  const before = (await work.exec("git rev-parse HEAD")).stdout.trim();
  // main rewrites the SAME file, differently.
  await seed.exec(`echo theirs > f.txt && git add -A && git commit -qm 'move main differently' && git push -q ${bare}/repo.git main`);

  const outcome = await rebaseOntoBase(work, { ref, token: "", checkout });
  assert.equal(outcome.kind, "conflict");
  assert.deepEqual((outcome as { files: string[] }).files, ["f.txt"]);
  const after = (await work.exec("git rev-parse HEAD")).stdout.trim();
  assert.equal(after, before, "the abort put the branch back");
  const status = await work.exec("git status --porcelain");
  assert.equal(status.stdout.trim(), "", "and left no rebase in progress");
});

test("withTrailers appends a trailer block as the final paragraph, dropping non-trailer lines", () => {
  assert.equal(withTrailers("Fix the thing", ["Akiroo: work-item:42", "Akiroo-Plan: plan:7"]), "Fix the thing\n\nAkiroo: work-item:42\nAkiroo-Plan: plan:7");
  // Not trailer-shaped: dropped rather than breaking git's trailer block.
  assert.equal(withTrailers("Fix", ["a sentence about Akiroo: yes", "not-a-trailer", "Akiroo-X: real"]), "Fix\n\nAkiroo-X: real");
  // Trailing whitespace on the message is trimmed so the blank line is exactly one.
  assert.equal(withTrailers("Fix\n\n", ["Akiroo: work-item:1"]), "Fix\n\nAkiroo: work-item:1");
  assert.equal(withTrailers("Fix", []), "Fix");
  assert.equal(withTrailers("Fix", undefined), "Fix");
});

// ---------------------------------------------------------------------------
// SB-A: the warm volume's reuse path
// ---------------------------------------------------------------------------

/** A bare remote plus a workspace that has already been through one run. */
async function warmFixture(name: string): Promise<{
  bare: string;
  ref: ReturnType<typeof parseRepoUrl>;
  work: LocalExecutor;
  seed: LocalExecutor;
}> {
  const bare = await mkdtemp(join(tmpdir(), `${name}-bare-`));
  const seedDir = await mkdtemp(join(tmpdir(), `${name}-seed-`));
  const seed = new LocalExecutor({ root: seedDir });
  await seed.exec(
    "git init -q -b main . && git config user.email t@t && git config user.name t && " +
      "printf 'node_modules/\n' > .gitignore && echo hello > f.txt && " +
      `git add -A && git commit -qm seed && git clone -q --bare . ${bare}/repo.git`,
  );
  const ref = { kind: "forgejo" as const, base: "file://", owner: "local", repo: "repo", cloneUrl: `${bare}/repo.git` };
  const workDir = await mkdtemp(join(tmpdir(), `${name}-work-`));
  const work = new LocalExecutor({ root: workDir });
  // Run one: the cold clone that seeds the template.
  await setupRepo(work, { ref, token: "", runId: "run-first" });
  // What makes the volume worth keeping, and what a `git clean -fdx` would eat.
  await work.exec("mkdir -p node_modules/left-pad && echo dep > node_modules/left-pad/index.js");
  return { bare, ref, work, seed };
}

test("SB-A: reuseRepo stands on a fresh branch off the remote's default, keeping the dependency tree", async () => {
  const { bare, ref, work, seed } = await warmFixture("git-warm-reuse");
  // The previous run left edits and untracked scratch behind, and the remote
  // has moved on since the template was made.
  await work.exec("echo stale >> f.txt && echo junk > scratch.txt && mkdir -p .teploy-agent && echo x > .teploy-agent/state.json");
  await seed.exec(`echo second >> f.txt && git commit -qam second && git push -q ${bare}/repo.git main`);

  assert.equal(await hasClone(work), true);
  const checkout = await reuseRepo(work, { ref, token: "", runId: "run-second" });
  assert.equal(checkout.base, "main", "the default branch comes from the remote, not from the stale template");
  assert.equal(checkout.branch, "ship/run-second");

  assert.equal((await work.exec("git status --porcelain")).stdout.trim(), "", "the previous run's tree is gone");
  assert.match((await work.exec("cat f.txt")).stdout, /second/, "the branch is cut at the remote's current tip");
  assert.equal((await work.exec("test -f scratch.txt")).exitCode, 1, "untracked leftovers do not become this run's work");
  assert.equal((await work.exec("test -d .teploy-agent")).exitCode, 1, "and neither does the previous run's harness scratch");
  assert.equal(
    (await work.exec("cat node_modules/left-pad/index.js")).stdout.trim(),
    "dep",
    "the ignored dependency tree survives — it is the entire point of the cache",
  );
  assert.equal(
    (await work.exec("git remote get-url origin")).stdout.trim(),
    ref.cloneUrl,
    "the remote is credential-free when the agent gets the workspace",
  );
  assert.equal(
    (await work.exec("grep -c '.teploy-agent/' .git/info/exclude")).stdout.trim(),
    "1",
    "the exclude entry is added once, not once per run",
  );
});

test("SB-A: checkoutRepo clones cold on an empty volume and reuses a warm one", async () => {
  const cold = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "git-warm-cold-")) });
  const { ref, work } = await warmFixture("git-warm-pick");

  assert.equal(await hasClone(cold), false);
  const fresh = await checkoutRepo(cold, { ref, token: "", runId: "run-cold", warm: true });
  assert.equal(fresh.branch, "ship/run-cold", "warm asked for, nothing cached: the cold clone still happens");

  const reused = await checkoutRepo(work, { ref, token: "", runId: "run-warm", warm: true });
  assert.equal(reused.branch, "ship/run-warm");
  assert.equal((await work.exec("test -d node_modules/left-pad")).exitCode, 0);
});

test("SB-A: a run that did not ask for the warm path never takes it", async () => {
  const { ref, work } = await warmFixture("git-warm-optout");
  // A cold clone into a volume that already holds one fails outright, which is
  // exactly the signal that the opt-out is honoured rather than quietly ignored.
  await assert.rejects(checkoutRepo(work, { ref, token: "", runId: "run-nowarm" }), /git step failed/);
});

test("uploadPrAsset posts multipart to Forgejo's issue assets and returns the download URL; GitHub has no such route", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ id: 3, name: "shot.png", browser_download_url: "http://forge.example:3000/attachments/uuid-1" }), { status: 201 });
  }) as typeof fetch;
  const forgejo = parseRepoUrl("http://forge.example:3000/Tyler/app");
  const url = await uploadPrAsset({ ref: forgejo, token: "tok", pr: 7, name: "shot.png", bytes: new Uint8Array([137, 80, 78, 71]), fetchImpl });
  assert.equal(url, "http://forge.example:3000/attachments/uuid-1");
  assert.equal(calls[0]?.url, "http://forge.example:3000/api/v1/repos/Tyler/app/issues/7/assets?name=shot.png");
  assert.equal((calls[0]?.init.headers as Record<string, string>).authorization, "token tok");
  const form = calls[0]?.init.body;
  assert.ok(form instanceof FormData, "the body is multipart form data");
  const file = form.get("attachment");
  assert.ok(file instanceof Blob && file.size === 4, "the PNG bytes travel as the attachment field");

  await assert.rejects(
    () => uploadPrAsset({ ref: parseRepoUrl("https://github.com/o/r"), token: "t", pr: 1, name: "x.png", bytes: new Uint8Array([1]), fetchImpl }),
    /GitHub has no API/,
  );
  const failImpl = (async () => new Response("quota", { status: 413 })) as typeof fetch;
  await assert.rejects(() => uploadPrAsset({ ref: forgejo, token: "t", pr: 1, name: "x.png", bytes: new Uint8Array([1]), fetchImpl: failImpl }), /413/);
});

test("the D4 hard rule: a look-image artifact is never attached to a pull request, tagged or not", async () => {
  // The boundary refuses the CLASS before any network: a PR on a repo that
  // mirrors publicly would republish page content the run does not own.
  const calls: unknown[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ id: 9, name: "preview.png", browser_download_url: "http://forge.example:3000/attachments/uuid-look" }), { status: 201 });
  }) as typeof fetch;
  const forgejo = parseRepoUrl("http://forge.example:3000/Tyler/app");
  await assert.rejects(
    () => uploadPrAsset({ ref: forgejo, token: "t", pr: 7, name: "look-t0.png", bytes: new Uint8Array([137, 80, 78, 71]), dataClass: LOOK_IMAGE_DATA_CLASS, fetchImpl }),
    /look screenshots are never attached to pull requests/,
  );
  assert.equal(calls.length, 0, "the refusal happens before any request — the forge never sees the bytes");
  // The untagged path is unchanged: ordinary evidence still attaches.
  const url = await uploadPrAsset({ ref: forgejo, token: "t", pr: 7, name: "preview.png", bytes: new Uint8Array([137, 80, 78, 71]), fetchImpl });
  assert.match(url, /attachments/);
  assert.equal(calls.length, 1, "only the untagged upload reached the forge");
});

test("Q3a: a browser recording is never attached to a pull request, by tag, by bytes or by name", async () => {
  const calls: unknown[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ browser_download_url: "http://forge.example:3000/attachments/uuid-rec" }), { status: 201 });
  }) as typeof fetch;
  const forgejo = parseRepoUrl("http://forge.example:3000/Tyler/app");
  const webm = new Uint8Array([26, 69, 223, 163, 1, 2]);
  await assert.rejects(
    () => uploadPrAsset({ ref: forgejo, token: "t", pr: 7, name: "clip.bin", bytes: new Uint8Array([1, 2]), dataClass: RECORDING_DATA_CLASS, fetchImpl }),
    /recordings are never attached/,
  );
  await assert.rejects(() => uploadPrAsset({ ref: forgejo, token: "t", pr: 7, name: "clip.png", bytes: webm, fetchImpl }), /recordings are never attached/);
  await assert.rejects(() => uploadPrAsset({ ref: forgejo, token: "t", pr: 7, name: "walkthrough.webm", bytes: new Uint8Array([1, 2]), fetchImpl }), /recordings are never attached/);
  assert.equal(calls.length, 0, "refused before any request");
});

test("S01: a failed authenticated fetch leaves no token in .git/config and none in the error", async () => {
  const { work } = await warmFixture("git-cred-fail");
  // A dead local port: the fetch fails fast, after the credential was written.
  const dead = { kind: "forgejo" as const, base: "http://127.0.0.1:9", owner: "o", repo: "r", cloneUrl: "http://127.0.0.1:9/o/r.git" };
  const token = "tok_SECRET_0123456789";
  await work.exec(`git remote set-url origin ${dead.cloneUrl}`);

  await assert.rejects(
    () => reuseRepo(work, { ref: dead, token, runId: "run-cred" }),
    (error: Error) => {
      assert.ok(!error.message.includes(token), "the token must not appear in the surfaced error");
      return true;
    },
  );
  const config = (await work.exec("cat .git/config")).stdout;
  assert.ok(!config.includes(token), "the token must not rest in .git/config after a failed fetch");
  assert.equal((await work.exec("git remote get-url origin")).stdout.trim(), dead.cloneUrl, "the remote is credential-free");
});

test("S01: authenticated clone and fetch scrub the remote in the same shell invocation as the credential", async () => {
  const seen: string[] = [];
  const executor = {
    async exec(command: string) {
      seen.push(command);
      return { exitCode: 0, stdout: "main\n", stderr: "", timedOut: false, truncated: false };
    },
  } as unknown as AgentExecutor;
  const ref = { kind: "forgejo" as const, base: "http://h", owner: "o", repo: "r", cloneUrl: "http://h/o/r.git" };
  // The argv mode is the one that puts a credential in .git/config to scrub,
  // and only the in-container path (SHIP_GIT_OUTSIDE_SANDBOX=off) has one.
  const was = process.env.SHIP_GIT_CREDENTIAL;
  const outside = process.env.SHIP_GIT_OUTSIDE_SANDBOX;
  process.env.SHIP_GIT_CREDENTIAL = "argv";
  process.env.SHIP_GIT_OUTSIDE_SANDBOX = "off";
  try {
    await setupRepo(executor, { ref, token: "TOK", runId: "run-x" });
    await reuseRepo(executor, { ref, token: "TOK", runId: "run-y" });
  } finally {
    if (was === undefined) delete process.env.SHIP_GIT_CREDENTIAL;
    else process.env.SHIP_GIT_CREDENTIAL = was;
    if (outside === undefined) delete process.env.SHIP_GIT_OUTSIDE_SANDBOX;
    else process.env.SHIP_GIT_OUTSIDE_SANDBOX = outside;
  }

  const withToken = seen.filter(c => c.includes("TOK@"));
  assert.equal(withToken.length, 2, "only the clone and the fetch carry the credential");
  const [clone, fetch] = withToken as [string, string];
  // The clone is the one step that writes the URL it was given into
  // .git/config, so its scrub still rides the same exec — now through the
  // hardened git (SHIP-02), like the clone itself.
  assert.ok(clone.includes(`ship_git_here remote set-url origin '${ref.cloneUrl}'`), `scrub rides the same exec: ${clone}`);
  assert.ok(clone.includes("exit $rc"), "the credentialed step's own status is the one reported");
  // The warm fetch used to write the token URL into the remote and scrub it
  // afterwards. It no longer writes it at all: the hardened git is handed the
  // URL and never touches the workspace's config, so there is nothing to scrub.
  assert.ok(!/set-url|remote add|config /.test(bodyOf(fetch)), `the fetch writes no URL anywhere: ${bodyOf(fetch)}`);
  // And neither shares a shell with an ordinary git command.
  for (const command of withToken) assert.ok(!/(^|[^_a-z-])git\s/.test(bodyOf(command)), `only the hardened git runs beside a credential: ${bodyOf(command)}`);
});

/** A credentialed command without the hardened-git wrapper in front of it (git-hardened.ts). */
function bodyOf(command: string): string {
  const marker = "ship_git_here() {";
  const at = command.indexOf(marker);
  assert.ok(at !== -1, "a credentialed command runs under the hardened wrapper");
  return command.slice(command.indexOf("\n", at) + 1);
}

test("S01: env credential mode keeps the token out of argv and the URL, argv mode does not", () => {
  const ref = { kind: "forgejo" as const, base: "https://forge.example", owner: "o", repo: "r", cloneUrl: "https://forge.example/o/r.git" };
  const argv = gitCredential(ref, "tok_abc", "argv");
  assert.ok(argv.url.includes("tok_abc"), "the historical mode puts the token in the URL");
  assert.equal(argv.env, undefined);

  const viaEnv = gitCredential(ref, "tok_abc", "env");
  assert.equal(viaEnv.url, ref.cloneUrl);
  assert.ok(!viaEnv.url.includes("tok_abc"));
  assert.equal(viaEnv.env?.GIT_CONFIG_KEY_0, "http.https://forge.example/.extraheader", "scoped to the forge origin only");
  assert.equal(viaEnv.env?.GIT_CONFIG_VALUE_0, `Authorization: Basic ${Buffer.from("tok_abc:").toString("base64")}`);
  assert.equal(viaEnv.env?.GIT_TERMINAL_PROMPT, "0");

  assert.deepEqual(gitCredential(ref, "", "env"), { url: ref.cloneUrl }, "no token, no credential plumbing");
  assert.equal(gitCredentialMode({}), "env", "env is the default since the A8 live proof");
  assert.equal(gitCredentialMode({ SHIP_GIT_CREDENTIAL: "env" }), "env");
  assert.equal(gitCredentialMode({ SHIP_GIT_CREDENTIAL: "argv" }), "argv", "argv is an explicit opt-out");
  assert.equal(gitCredentialMode({ SHIP_GIT_CREDENTIAL: "anything-else" }), "env", "an unknown value never selects the weaker mode");
});

test("S01: a real git clone in env mode sends the credential as a header and never puts it in argv or config", async () => {
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const token = "tok_PROBE_0123456789";
  const base = `http://127.0.0.1:${port}`;
  const ref = { kind: "forgejo" as const, base, owner: "o", repo: "r", cloneUrl: `${base}/o/r.git` };

  const dir = await mkdtemp(join(tmpdir(), "git-cred-env-"));
  const inner = new LocalExecutor({ root: dir });
  const commands: string[] = [];
  const recording = {
    async exec(command: string, options?: Parameters<LocalExecutor["exec"]>[1]) {
      commands.push(command);
      return inner.exec(command, options);
    },
    putFile: inner.putFile.bind(inner),
    getFile: inner.getFile.bind(inner),
    destroy: inner.destroy.bind(inner),
  } as unknown as AgentExecutor;

  const saved = process.env.SHIP_GIT_CREDENTIAL;
  process.env.SHIP_GIT_CREDENTIAL = "env";
  try {
    await assert.rejects(() => setupRepo(recording, { ref, token, runId: "run-env" }), /git step failed/);
  } finally {
    if (saved === undefined) delete process.env.SHIP_GIT_CREDENTIAL;
    else process.env.SHIP_GIT_CREDENTIAL = saved;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.ok(seen.length > 0, "git reached the server");
  assert.ok(
    seen.every((h) => h === `Basic ${Buffer.from(`${token}:`).toString("base64")}`),
    `every request carried the credential header: ${JSON.stringify(seen)}`,
  );
  assert.ok(commands.every((c) => !c.includes(token)), "the token is in no command line");
  const config = await inner.exec("cat .git/config 2>/dev/null || true");
  assert.ok(!config.stdout.includes(token), "the token is in no config file");
});

test("D4-c: reuseRepoForPr brings a snapshot-restored PR workspace to the CURRENT head, keeping ignored files", async () => {
  const { bare, ref, work, seed } = await warmFixture("git-pr-reuse");
  // The PR head branch, pushed after the cold clone above was made.
  await seed.exec(`git checkout -q -b feature/pr-7 && echo pr >> f.txt && git commit -qam pr && git push -q ${bare}/repo.git feature/pr-7`);
  // The snapshot's workspace: standing on the PR head as the parent turn
  // left it, with the dependency tree the snapshot was worth taking.
  await work.exec("git fetch -q origin feature/pr-7 && git checkout -q feature/pr-7");
  // The branch has moved on the remote SINCE the snapshot was taken...
  await seed.exec(`echo more >> f.txt && git commit -qam more && git push -q ${bare}/repo.git feature/pr-7`);
  // ...and the previous turn left its own edits and scratch behind.
  await work.exec("echo stale >> f.txt && mkdir -p .teploy-agent && echo x > .teploy-agent/state.json");

  const checkout = await reuseRepoForPr(work, { ref, token: "", checkout: { branch: "feature/pr-7", base: "main" } });
  assert.equal(checkout.branch, "feature/pr-7", "still the PR's head branch, not a fresh ship/ branch");
  assert.match((await work.exec("cat f.txt")).stdout, /more/, "reset to the remote's CURRENT tip, not the snapshot's");
  assert.equal((await work.exec("git status --porcelain")).stdout.trim(), "", "the previous turn's tree is gone");
  assert.equal((await work.exec("test -d .teploy-agent")).exitCode, 1, "harness scratch does not cross turns");
  assert.equal((await work.exec("cat node_modules/left-pad/index.js")).stdout.trim(), "dep", "the ignored dependency tree survives");
  assert.match(checkout.headSha ?? "", /^[a-f0-9]{40}$/, "the resolved head is recorded on the step's output");
  assert.equal((await work.exec("git remote get-url origin")).stdout.trim(), ref.cloneUrl, "the remote is credential-free afterwards");
});

// ---------------------------------------------------------------------------
// DF1 (SHIP_FORK): the fork's checkout

/** A bare remote whose ship/run-src branch holds one pushed source commit. */
async function forkFixture(name: string): Promise<{
  bare: string;
  ref: ReturnType<typeof parseRepoUrl>;
  sourceSha: string;
  work: LocalExecutor;
  seed: LocalExecutor;
}> {
  const { bare, ref, work, seed } = await warmFixture(name);
  // The source run's work: one commit on its own branch, pushed — the sha a
  // fork's log would record off the source's repo-push step.
  await work.exec("echo source-work >> f.txt && git add -A && git commit -qm 'source run change' && git push -q origin ship/run-first");
  const sourceSha = (await work.exec("git rev-parse HEAD")).stdout.trim();
  return { bare, ref, sourceSha, work, seed };
}

test("DF1: a cold fork stands on the recorded pushed commit, on its own branch, and the source branch is untouched", async () => {
  const { bare, ref, sourceSha } = await forkFixture("git-fork-cold");
  const srcBefore = (await new LocalExecutor({ root: bare }).exec("cd repo.git && git rev-parse ship/run-first")).stdout.trim();

  const fork = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "git-fork-run-")) });
  const checkout = await checkoutRepoAtSha(fork, { ref, token: "", runId: "run-fork9", sha: sourceSha, branch: "ship/run-first" });
  assert.equal(checkout.branch, "ship/run-fork9", "a NEW branch of the fork run's own");
  assert.equal(checkout.base, "main");
  assert.equal((await fork.exec("git rev-parse HEAD")).stdout.trim(), sourceSha, "standing exactly on the recorded commit");
  assert.match((await fork.exec("cat f.txt")).stdout, /source-work/, "the source's work is the starting tree");

  // The fork's publication pushes its own branch only, and the remote's
  // source branch did not move: the source PR is untouched by a fork.
  await fork.exec("echo fork-work > fork.txt && git add -A && git commit -qm 'fork run change'");
  const pushed = await commitAndPush(fork, { ref, token: "", checkout, message: "fork: the thing" });
  assert.equal(pushed.kind, "pushed");
  const check = new LocalExecutor({ root: bare });
  assert.match((await check.exec("cd repo.git && git branch --list 'ship/*'")).stdout, /ship\/run-fork9/, "the fork's branch exists");
  assert.equal(
    (await check.exec("cd repo.git && git rev-parse ship/run-first")).stdout.trim(),
    srcBefore,
    "the source branch still points where the source run left it",
  );
});

test("DF1: a warm volume forks at the recorded commit and keeps the dependency tree", async () => {
  const { ref, work, sourceSha } = await forkFixture("git-fork-warm");
  // The volume holds the previous run's leftovers, like reuseRepo's fixture.
  await work.exec("echo stale >> f.txt && echo junk > scratch.txt && mkdir -p .teploy-agent && echo x > .teploy-agent/state.json");

  const checkout = await checkoutRepoAtSha(work, { ref, token: "", runId: "run-fork10", sha: sourceSha, warm: true });
  assert.equal(checkout.branch, "ship/run-fork10");
  assert.equal(checkout.base, "main");
  assert.equal((await work.exec("git rev-parse HEAD")).stdout.trim(), sourceSha, "the recorded commit, not the default branch's tip");
  assert.equal((await work.exec("test -f scratch.txt")).exitCode, 1, "the previous run's tree is dropped");
  assert.equal((await work.exec("test -d .teploy-agent")).exitCode, 1);
  assert.equal((await work.exec("test -d node_modules/left-pad")).exitCode, 0, "the ignored dependency tree survives");
  assert.equal((await work.exec("git status --porcelain")).stdout.trim(), "", "clean tree for the agent");
});

test("DF1: a recorded commit that cannot be fetched fails naming the sha", async () => {
  const { ref } = await forkFixture("git-fork-missing");
  const ghost = "0123456789abcdef0123456789abcdef01234567";
  const fork = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "git-fork-ghost-")) });
  await assert.rejects(
    checkoutRepoAtSha(fork, { ref, token: "", runId: "run-fork11", sha: ghost }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("git step failed") && message.includes(ghost);
    },
    "the checkout is the arbiter: its error names the sha nothing fetched",
  );
});

// ---------------------------------------------------------------- DS1 ----

/**
 * A stack scenario against a local bare remote: main seeded, ship/run-base
 * one commit ahead (the future squash-merge payload), nothing else. The
 * stacked run's own commit is made through the real setupStackedRepo +
 * commitAndPush path by the test that needs it.
 */
async function stackFixture(tag: string): Promise<{ ref: NonNullable<Parameters<typeof setupRepo>[1]>["ref"]; bare: string; baseSha: string }> {
  const bare = await mkdtemp(join(tmpdir(), `ship-ds1-bare-${tag}-`));
  const seed = await mkdtemp(join(tmpdir(), `ship-ds1-seed-${tag}-`));
  const seeder = new LocalExecutor({ root: seed });
  await seeder.exec(
    `git init -q -b main . && git config user.email t@t && git config user.name t && echo one > f.txt && git add -A && git commit -qm seed && ` +
      `git checkout -q -b ship/run-base && echo base >> f.txt && git add -A && git commit -qm "base: extend f"`,
  );
  const baseSha = (await seeder.exec("git rev-parse HEAD")).stdout.trim();
  await seeder.exec(`git clone -q --bare . ${bare}/repo.git`);
  const ref = {
    kind: "forgejo" as const,
    base: "file://",
    owner: "local",
    repo: "repo",
    cloneUrl: `${bare}/repo.git`,
  };
  return { ref, bare, baseSha };
}

/** The stacked run: stand at the recorded base head, make one own commit, push. */
async function stackedRun(
  ref: NonNullable<Parameters<typeof setupRepo>[1]>["ref"],
  tag: string,
  baseSha: string,
): Promise<{ work: LocalExecutor; ownSha: string; checkout: Awaited<ReturnType<typeof setupStackedRepo>> }> {
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), `ship-ds1-work-${tag}-`)) });
  const checkout = await setupStackedRepo(work, { ref, token: "", runId: "run-stack", branch: "ship/run-base", sha: baseSha });
  await work.exec("echo own work > own.txt");
  const pushed = await commitAndPush(work, { ref, token: "", checkout, message: "stack: own work\n\nrun-stack" });
  assert.equal(pushed.kind, "pushed");
  return { work, ownSha: (pushed as { sha: string }).sha, checkout };
}

/**
 * Squash-merge ship/run-base into main the way the forge does it: one new
 * commit on main carrying the base's diff (NOT a descendant of the base's
 * commits). `alsoTouch` writes an extra conflicting file into that squash.
 */
async function squashMergeBase(bare: string, tag: string, alsoTouch?: string): Promise<void> {
  const forge = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), `ship-ds1-forge-${tag}-`)) });
  await forge.exec(
    `git clone -q ${bare}/repo.git . && git config user.email t@t && git config user.name forge && ` +
      `git checkout -q main && git merge --squash origin/ship/run-base` +
      (alsoTouch !== undefined ? ` && echo ${alsoTouch} > own.txt && git add -A` : ``) +
      ` && git commit -qm "squash: the base pull request" && git push -q origin main`,
  );
}

/** Captures PATCHes (the retarget) and answers every forge call with ok. */
function patchCapture(): { fetchImpl: typeof fetch; patches: Array<{ url: string; body: Record<string, unknown> }> } {
  const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
      patches.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    }
    return { ok: true, json: async () => ({}) } as unknown as Response;
  }) as typeof fetch;
  return { fetchImpl, patches };
}

test("DS1: setupStackedRepo cuts the branch at the recorded base head; base IS the stack branch", async () => {
  const { ref, bare, baseSha } = await stackFixture("setup");
  const { work, checkout, ownSha } = await stackedRun(ref, "setup", baseSha);

  assert.equal(checkout.branch, "ship/run-stack");
  assert.equal(checkout.base, "ship/run-base", "the PR base and the diff base are the stack branch");
  assert.equal((await work.exec("git rev-parse HEAD~1")).stdout.trim(), baseSha, "the own commit sits exactly on the recorded base head");

  const check = new LocalExecutor({ root: bare });
  // The remote branch holds the base's work plus this run's own commit: 1
  // above the base branch, 2 above main — the forge diff against ship/run-base
  // (what the PR shows) is this run's own commit only.
  assert.equal((await check.exec("cd repo.git && git rev-list --count ship/run-base..ship/run-stack")).stdout.trim(), "1");
  assert.equal((await check.exec("cd repo.git && git rev-list --count main..ship/run-stack")).stdout.trim(), "2");
  assert.equal((await check.exec("cd repo.git && git rev-parse ship/run-stack")).stdout.trim(), ownSha);
});

test("DS1: after the base squash-merges, --onto the recorded old base head keeps only the stack's own commits", async () => {
  const { ref, bare, baseSha } = await stackFixture("onto");
  const { work, ownSha, checkout } = await stackedRun(ref, "onto", baseSha);
  await squashMergeBase(bare, "onto");

  const { fetchImpl, patches } = patchCapture();
  const outcome = await rebaseStackedOnto(work, {
    ref,
    token: "",
    checkout: { ...checkout, headSha: ownSha },
    pr: 7,
    oldBase: baseSha,
    onto: "main",
    fetchImpl,
  });
  assert.deepEqual(Object.keys(outcome).sort(), ["base", "baseSha", "kind", "sha"]);
  assert.equal(outcome.kind, "rebased");
  assert.equal((outcome as { base: string }).base, "main");

  const check = new LocalExecutor({ root: bare });
  // The new base's sha, read from the fetch before any agent turn: the push
  // counts the stack's own commits from it.
  assert.equal((outcome as { baseSha?: string }).baseSha, (await check.exec("cd repo.git && git rev-parse main")).stdout.trim());
  const remoteHead = (await check.exec("cd repo.git && git rev-parse ship/run-stack")).stdout.trim();
  assert.notEqual(remoteHead, ownSha, "the rebased branch is new bytes");
  assert.equal(
    (await check.exec("cd repo.git && git rev-list --count main..ship/run-stack")).stdout.trim(),
    "1",
    "the PR diff after the retarget holds ONLY the stack's own commit",
  );
  assert.equal(
    (await check.exec("cd repo.git && git merge-base main ship/run-stack")).stdout.trim(),
    (await check.exec("cd repo.git && git rev-parse main")).stdout.trim(),
    "the stack now sits directly on the default branch",
  );
  assert.equal((await check.exec("cd repo.git && git show ship/run-stack:own.txt")).stdout.trim(), "own work", "the own commit's content survived");
  assert.deepEqual(
    patches.map((p) => ({ url: p.url, base: p.body.base })),
    [{ url: `${ref.base}/api/v1/repos/${ref.owner}/${ref.repo}/pulls/7`, base: "main" }],
    "the PR was retargeted to main exactly once",
  );
});

test("DS1 negative: a conflicting --onto rebase aborts, reports the files and changes nothing anywhere", async () => {
  const { ref, bare, baseSha } = await stackFixture("conflict");
  const { work, ownSha, checkout } = await stackedRun(ref, "conflict", baseSha);
  // The squash-merge also carries the stack's file with different content.
  await squashMergeBase(bare, "conflict", "the-squash-took-this-file");

  const { fetchImpl, patches } = patchCapture();
  const outcome = await rebaseStackedOnto(work, {
    ref,
    token: "",
    checkout: { ...checkout, headSha: ownSha },
    pr: 7,
    oldBase: baseSha,
    onto: "main",
    fetchImpl,
  });
  assert.deepEqual(outcome, { kind: "conflict", files: ["own.txt"] }, "the conflicted file, and nothing else");

  const check = new LocalExecutor({ root: bare });
  assert.equal((await check.exec("cd repo.git && git rev-parse ship/run-stack")).stdout.trim(), ownSha, "the remote branch is untouched");
  assert.equal((await work.exec("git rev-parse HEAD")).stdout.trim(), ownSha, "the local branch was put back — never force-resolved");
  assert.equal((await work.exec("git status --porcelain --untracked-files=no")).stdout.trim(), "", "no rebase left running");
  assert.deepEqual(patches, [], "the PR was not retargeted: its base still describes its head");
});

test("DS1 negative: the expected-heads check refuses a branch that moved, before anything runs", async () => {
  const { ref, bare, baseSha } = await stackFixture("moved");
  const { work, ownSha, checkout } = await stackedRun(ref, "moved", baseSha);
  // A person pushes to the stack's branch between the watch and the revision.
  const human = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "ship-ds1-human-")) });
  await human.exec(
    `git clone -q ${bare}/repo.git . && git config user.email h@h && git config user.name human && ` +
      `git checkout -q ship/run-stack && echo human >> f.txt && git add -A && git commit -qm human && git push -q origin ship/run-stack`,
  );
  const humanHead = (await human.exec("git rev-parse HEAD")).stdout.trim();

  const { fetchImpl, patches } = patchCapture();
  const outcome = await rebaseStackedOnto(work, {
    ref,
    token: "",
    checkout: { ...checkout, headSha: ownSha },
    pr: 7,
    oldBase: baseSha,
    onto: "main",
    fetchImpl,
  });
  assert.equal(outcome.kind, "failed");
  assert.match((outcome as { reason: string }).reason, /moved on the remote/);

  const check = new LocalExecutor({ root: bare });
  assert.equal((await check.exec("cd repo.git && git rev-parse ship/run-stack")).stdout.trim(), humanHead, "the human's head stands");
  assert.deepEqual(patches, []);
});

test("DS1: retargetPullRequest PATCHes the pull endpoint with the new base on both forges", async () => {
  const seen: Array<{ url: string; auth: string; method: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    seen.push({
      url: String(url),
      auth: String((init?.headers as Record<string, string>)?.authorization ?? ""),
      method: (init?.method ?? "GET").toUpperCase(),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return { ok: true, json: async () => ({}) } as unknown as Response;
  }) as typeof fetch;

  assert.deepEqual(await retargetPullRequest(parseRepoUrl("https://github.com/useteploy/teploy-ship"), "tok", 12, "main", fetchImpl), { ok: true });
  assert.deepEqual(await retargetPullRequest(parseRepoUrl("http://forgejo.example.com:3000/Tyler/teploy-ship.git"), "tok", 13, "main", fetchImpl), { ok: true });
  assert.deepEqual(seen, [
    { url: "https://api.github.com/repos/useteploy/teploy-ship/pulls/12", auth: "Bearer tok", method: "PATCH", body: { base: "main" } },
    { url: "http://forgejo.example.com:3000/api/v1/repos/Tyler/teploy-ship/pulls/13", auth: "token tok", method: "PATCH", body: { base: "main" } },
  ]);

  // A forge refusal is a value, not a throw — the caller records it.
  const refused = (async (): Promise<Response> => ({ ok: false, status: 422, text: async () => "base refused" }) as unknown as Response) as typeof fetch;
  const outcome = await retargetPullRequest(parseRepoUrl("https://github.com/useteploy/teploy-ship"), "tok", 14, "main", refused);
  assert.equal(outcome.ok, false);
  assert.match((outcome as { reason: string }).reason, /422/);
});

test("DS1: a warm stacked checkout on a volume with no harness scratch succeeds (live finding 2026-10-18)", async () => {
  const { ref, baseSha } = await stackFixture("warm-noscratch");
  // A warm volume: a previous clone exists, but no .teploy-agent directory.
  const work = new LocalExecutor({ root: await mkdtemp(join(tmpdir(), "ship-ds1-warm-")) });
  await setupStackedRepo(work, { ref, token: "", runId: "run-prev", branch: "ship/run-base", sha: baseSha });
  await work.exec("rm -rf .teploy-agent");
  // Production failed here with `git rm -rf .teploy-agent`: pathspec did not match.
  const checkout = await setupStackedRepo(work, { ref, token: "", runId: "run-stack2", branch: "ship/run-base", sha: baseSha, warm: true });
  assert.equal(checkout.branch, "ship/run-stack2");
  assert.equal((await work.exec("git rev-parse HEAD")).stdout.trim(), baseSha);
});
