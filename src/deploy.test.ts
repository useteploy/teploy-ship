import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, symlink, writeFile, rm, utimes } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostRunner, deployPreview, pinPreviewConfig, destroyPreview, previewComment, previewTargetFromEnv, resolvePreviewTarget, rollbackDeploy, sweepStalePreviewCheckouts, type CommandResult, type CommandRunner, type PreviewOutcome } from "./deploy.js";

/**
 * The operator's preview checkout: a real directory, because deployPreview
 * copies its teploy config into each worktree (pinPreviewConfig).
 */
const APP = await mkdtemp(join(tmpdir(), "ship-preview-operator-"));
await writeFile(join(APP, "teploy.yml"), "app: api\nserver: operator-box\n");
await writeFile(join(APP, "teploy.staging.yml"), "server: operator-staging\n");

/** A CLI that advertises everything a preview needs. Tests about an older one script their own `version`. */
const CURRENT_VERSION: CommandResult = {
  code: 0,
  stdout: JSON.stringify({ capabilities: ["preview-exposure", "build-untrusted-v1", "preview-egress-v1"], machine_interface: 2, version: "v0.2.0" }),
  stderr: "",
};

/** A runner that plays scripted results and records every argv it saw. */
function scriptedRunner(results: Record<string, CommandResult>): {
  run: CommandRunner;
  calls: string[][];
  cwds: string[];
} {
  const calls: string[][] = [];
  const cwds: string[] = [];
  const run: CommandRunner = async (argv, opts) => {
    calls.push(argv);
    cwds.push(opts.cwd);
    // `git worktree add --detach <tree> <rev>` makes the directory the config is pinned into.
    if (argv[0] === "git" && argv[3] === "worktree" && argv[4] === "add") await mkdir(argv[6]!, { recursive: true });
    if (argv[0] === "git" && argv[3] === "worktree" && argv[4] === "remove") await rm(argv[6]!, { recursive: true, force: true });
    if (argv[0] === "git") return { code: 0, stdout: "", stderr: "" };
    // Key on the command words only: the verb, plus its subcommand when the
    // next token is not a flag. ["teploy","build","--json","-d","staging"]
    // -> "build"; ["teploy","preview","deploy",...] -> "preview deploy".
    const key = [argv[1], argv[2]?.startsWith("-") === false ? argv[2] : undefined]
      .filter((a): a is string => a !== undefined)
      .join(" ");
    return results[key] ?? (key === "version" ? CURRENT_VERSION : undefined) ?? { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls, cwds };
}

const OK_BUILD: CommandResult = { code: 0, stdout: `{"image":"api-build-abc1234","version":"abc1234","built":true}\n`, stderr: "" };
const OK_DEPLOY: CommandResult = {
  code: 0,
  stdout: `Deploying preview for branch "fix/login"...\n  Domain: preview-fix-login.example.com\n  Preview deployed: https://preview-fix-login.example.com\n`,
  stderr: "",
};
const OK_LIST: CommandResult = {
  code: 0,
  stdout: JSON.stringify([
    { branch: "other", domain: "preview-other.example.com" },
    { branch: "fix/login", domain: "preview-fix-login.example.com", expires_at: "2026-08-20T12:00:00Z" },
  ]),
  stderr: "",
};

test("a preview is built, deployed and reported — and the tag is passed, never re-derived", async () => {
  const { run, calls, cwds } = scriptedRunner({ build: OK_BUILD, "preview deploy": OK_DEPLOY, "preview list": OK_LIST });
  const outcome = await deployPreview({ dir: APP, run }, "fix/login");
  assert.equal(outcome?.kind, "deployed");
  const { deployedAt, ...rest } = outcome as Extract<PreviewOutcome, { kind: "deployed" }>;
  assert.ok(typeof deployedAt === "string" && !Number.isNaN(Date.parse(deployedAt)), "the outcome stamps when the deploy returned, for the observe window to anchor on");
  assert.deepEqual({ ...rest, kind: "deployed" }, {
    kind: "deployed",
    url: "https://preview-fix-login.example.com",
    image: "api-build-abc1234",
    branch: "fix/login",
    expiresAt: "2026-08-20T12:00:00Z",
  });

  // The branch is fetched and checked out BEFORE anything is built. Without
  // this the image is of whatever commit the operator's directory sits on, and
  // the PR carries a URL serving code the reviewer never wrote.
  assert.deepEqual(calls[0]!.slice(0,6), ["git", "-C", APP, "fetch", "--no-write-fetch-head", "origin"]);
  assert.match(calls[0]![6]!, /^refs\/heads\/fix\/login:refs\/ship-previews\//);
  assert.ok(
    calls.some((c) => c[3] === "worktree" && c[4] === "add" && c.some(a => a.startsWith("refs/ship-previews/"))),
    `the fetched branch must be checked out: ${JSON.stringify(calls)}`,
  );

  const buildIdx = calls.findIndex((c) => c[0] === "teploy" && c[1] === "build");
  assert.ok(buildIdx !== -1, "nothing was built");
  assert.deepEqual(calls[buildIdx], ["teploy", "build", "--json", "--untrusted"], "the branch's build steps run in the target's isolated builder");
  // ...and it ran in the WORKTREE, not the operator's checkout.
  assert.notEqual(cwds[buildIdx], APP, "building in the operator's directory builds the wrong commit");
  assert.match(cwds[buildIdx]!, /\.teploy-ship-preview-[a-f0-9-]+$/);

  // The worktree is removed afterwards, or the next run cannot create one.
  assert.ok(
    calls.filter((c) => c[3] === "worktree" && c[4] === "remove").length >= 1,
    "the worktree must be cleaned up inside the operator's clone",
  );
  // The tag from step 1 reaches step 2. Without --image the two agree only by
  // both re-deriving <app>-build-<git hash>, which breaks across checkouts.
  assert.deepEqual(calls.find((c) => c[1] === "preview" && c[2] === "deploy"), [
    "teploy",
    "preview",
    "deploy",
    "fix/login",
    "--ttl",
    "24h",
    "--image",
    "api-build-abc1234",
  ]);
  // The URL comes from the CLI, not from a TypeScript copy of Go's
  // SanitizeBranch — that copy would drift and report URLs that do not exist.
  assert.deepEqual(calls.find((c) => c[1] === "preview" && c[2] === "list"), ["teploy", "preview", "list", "--json"]);
});

test("`teploy deploy` is never invoked — a preview must not reach production", async () => {
  const { run, calls } = scriptedRunner({ build: OK_BUILD, "preview deploy": OK_DEPLOY, "preview list": OK_LIST });
  await deployPreview({ dir: APP, run }, "fix/login");
  for (const argv of calls) {
    assert.notEqual(argv[1], "deploy", `deploy would replace the running app: ${argv.join(" ")}`);
  }
});

test("a failed build stops there — nothing is deployed off a broken image", async () => {
  const { run, calls } = scriptedRunner({
    build: { code: 1, stdout: "", stderr: "Step 7/9 : RUN npm ci\nnpm ERR! missing script\n" },
  });
  const outcome = await deployPreview({ dir: APP, run }, "fix/login");

  assert.equal(outcome.kind, "failed");
  assert.match((outcome as { reason: string }).reason, /teploy build failed \(exit 1\)/);
  assert.match((outcome as { reason: string }).reason, /npm ERR/, "the reviewer needs the actual build error");
  assert.ok(!calls.some((c) => c[1] === "preview" && c[2] === "deploy"), "a preview deploy after a failed build would run stale code");
});

test("a build that prints no tag is a failure, not a guess", async () => {
  const { run, calls } = scriptedRunner({ build: { code: 0, stdout: "Built image: ???\n", stderr: "" } });
  const outcome = await deployPreview({ dir: APP, run }, "fix/login");
  assert.equal(outcome.kind, "failed");
  assert.match((outcome as { reason: string }).reason, /no image tag/);
  assert.ok(!calls.some((c) => c[1] === "preview"), "guessing a tag deploys the wrong code");
});

test("a preview that deployed but cannot be listed still reports its URL", async () => {
  const { run } = scriptedRunner({
    build: OK_BUILD,
    "preview deploy": OK_DEPLOY,
    "preview list": { code: 1, stdout: "", stderr: "connection refused" },
  });
  const outcome = await deployPreview({ dir: APP, run }, "fix/login");
  assert.equal(outcome.kind, "deployed");
  assert.equal((outcome as { url: string }).url, "https://preview-fix-login.example.com");
});

test("a branch that could carry a flag or a second command is refused before any CLI call", async () => {
  for (const branch of ["--image=evil", "fix/login; rm -rf /", "../../etc/passwd", ""]) {
    const { run, calls } = scriptedRunner({ build: OK_BUILD });
    const outcome = await deployPreview({ dir: APP, run }, branch);
    assert.equal(outcome.kind, "skipped", `branch ${JSON.stringify(branch)} must not reach the CLI`);
    assert.equal(calls.length, 0);
  }
});

test("the destination overlay reaches every command, or the preview lands on the wrong server", async () => {
  const { run, calls } = scriptedRunner({ build: OK_BUILD, "preview deploy": OK_DEPLOY, "preview list": OK_LIST });
  await deployPreview({ dir: APP, destination: "staging", ttl: "6h", bin: "/usr/local/bin/teploy", run }, "fix/login");
  const teployCalls = calls.filter((c) => c[0] !== "git" && c[1] !== "version");
  assert.ok(teployCalls.length >= 3, "build, preview deploy and preview list all run");
  for (const argv of teployCalls) {
    assert.equal(argv[0], "/usr/local/bin/teploy");
    assert.ok(argv.includes("-d") && argv.includes("staging"), `missing overlay: ${argv.join(" ")}`);
  }
  assert.ok(teployCalls.find((c) => c[1] === "preview" && c[2] === "deploy")!.includes("6h"));
});

test("destroy is scoped to the one branch and never falls back to a wider teardown", async () => {
  const { run, calls } = scriptedRunner({ "preview destroy": { code: 0, stdout: "Destroyed", stderr: "" } });
  const outcome = await destroyPreview({ dir: APP, run }, "fix/login");
  assert.equal(outcome.kind, "skipped");
  assert.deepEqual(calls, [["teploy", "preview", "destroy", "fix/login"]]);
  assert.ok(!calls.some((c) => c.includes("prune")), "prune would remove other branches' previews");
});

test("the PR comment tells a reviewer the truth in all three cases", () => {
  const deployed = previewComment(
    { kind: "deployed", url: "https://preview-fix-login.example.com", image: "api-build-abc1234", expiresAt: "2026-08-20T12:00:00Z" },
    "run-1",
  );
  assert.match(deployed, /https:\/\/preview-fix-login\.example\.com/);
  assert.match(deployed, /api-build-abc1234/, "which image is running is half the value of a preview");

  // A silent failure teaches a reviewer that a missing URL just means "slow".
  const failed = previewComment({ kind: "failed", reason: "teploy build failed (exit 1): npm ERR!" }, "run-1");
  assert.match(failed, /FAILED/);
  assert.match(failed, /npm ERR!/);
  assert.match(failed, /change itself is unaffected/, "a failed preview must not read as a failed fix");

  assert.match(previewComment({ kind: "skipped", reason: "no preview target" }, "run-1"), /skipped/i);
});

test("a worker is preview-capable only when it has a directory to run the CLI in", () => {
  assert.equal(previewTargetFromEnv({}), undefined, "no directory means the feature is off, not half-configured");
  assert.equal(previewTargetFromEnv({ SHIP_PREVIEW_BIN: "/usr/local/bin/teploy" }), undefined, "a binary alone cannot deploy anything");

  assert.deepEqual(previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP }), { dir: APP });
  assert.deepEqual(
    previewTargetFromEnv({
      SHIP_PREVIEW_DIR: APP,
      SHIP_PREVIEW_BIN: "/usr/local/bin/teploy",
      SHIP_PREVIEW_TTL: "6h",
      SHIP_PREVIEW_DESTINATION: "staging",
      SHIP_PREVIEW_TIMEOUT_MS: "60000",
    }),
    { dir: APP, bin: "/usr/local/bin/teploy", ttl: "6h", destination: "staging", timeoutMs: 60000 },
  );
  // A junk timeout falls back to the default rather than becoming NaN, which
  // execFile would treat as no timeout at all — a hung build would pin a worker.
  assert.deepEqual(previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP, SHIP_PREVIEW_TIMEOUT_MS: "soon" }), { dir: APP });
});

test("a preview directory that is not a clone of the repo fails with a usable reason", async () => {
  const calls: string[][] = [];
  const run: CommandRunner = async (argv) => {
    calls.push(argv);
    if (argv[0] === "git" && argv[3] === "fetch") {
      return { code: 128, stdout: "", stderr: "fatal: not a git repository\n" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const outcome = await deployPreview({ dir: APP, run }, "fix/login");

  assert.equal(outcome.kind, "failed");
  assert.match((outcome as { reason: string }).reason, /must be a clone of the repository being fixed/);
  assert.ok(!calls.some((c) => c[0] === "teploy"), "nothing may be built from an unknown commit");
});

// --- P1-4 / L4: rolling a bad deploy back ----------------------------------

test("P1-4: rollback is `teploy rollback` in the worker's working copy, with the destination overlay", async () => {
  // No `--app`: that variant reads state off a server and needs `--host`
  // (teploy-cli internal/cli/rollback.go:40), which Ship has no wiring for.
  // The working copy's own teploy.yml names the app, exactly as for a preview.
  const { run, calls, cwds } = scriptedRunner({ rollback: { code: 0, stdout: "Rolled back to abc1234\n", stderr: "" } });
  const outcome = await rollbackDeploy({ dir: APP, destination: "staging", run }, "abc1234");
  assert.deepEqual(outcome, { kind: "rolled-back", output: "Rolled back to abc1234" });
  assert.deepEqual(calls, [["teploy", "rollback", "--to", "abc1234", "-d", "staging"]]);
  assert.deepEqual(cwds, [APP]);
});

test("P1-4: a failed rollback is reported, not thrown — the run still ends with its pull request", async () => {
  const { run } = scriptedRunner({ rollback: { code: 1, stdout: "", stderr: "no previous version to roll back to\n" } });
  const outcome = await rollbackDeploy({ dir: APP, run }, "abc1234");
  assert.equal(outcome.kind, "failed");
  assert.match(outcome.kind === "failed" ? outcome.reason : "", /exit 1.*no previous version/s);
});

// --- C4: the per-app preview target ------------------------------------------

test("C4: a declared preview app resolves to its own clone under the preview root", async () => {
  const root = await mkdtemp(join(tmpdir(), "ship-preview-root-"));
  const app = join(root, "site");
  await mkdir(app, { recursive: true });
  const base = { dir: root, bin: "/usr/local/bin/teploy", ttl: "24h" };
  assert.deepEqual(resolvePreviewTarget(base, "site"), { ...base, dir: app });
  // No app named, or the subdirectory does not exist: the directory itself,
  // exactly as a single-app worker always worked.
  assert.deepEqual(resolvePreviewTarget(base, undefined), base);
  assert.deepEqual(resolvePreviewTarget(base, "not-there"), base);
  // The app name is only ever a path segment: a traversal or a flag carrier
  // is refused before it can become one.
  for (const bad of ["../evil", "..", ".", "-x", "a/b", ""]) {
    assert.deepEqual(resolvePreviewTarget(base, bad), base, `app ${JSON.stringify(bad)} must not become a path`);
  }
});


test("rollback cannot toggle a mutable previous release on retry", async () => {
  const {run,calls}=scriptedRunner({});
  for (const version of [undefined, "", "--to=other", "a;touch bad"]) {
    assert.equal((await rollbackDeploy({dir:APP,run},version)).kind,"skipped");
  }
  assert.equal(calls.length,0);
});

test("parallel previews build their own exact commits and leave the operator checkout intact", async () => {
  const dir=await mkdtemp(join(tmpdir(),"ship-preview-race-"));
  const git=hostRunner();
  const exec=async (...args:string[])=> {
    const r=await git(["git",...args],{cwd:dir,timeoutMs:10000});
    assert.equal(r.code,0,r.stderr); return r.stdout.trim();
  };
  try {
    await exec("init"); await exec("config","user.email","test@example.invalid"); await exec("config","user.name","Test");
    await writeFile(join(dir,"file"),"one"); await exec("add","file"); await exec("commit","-m","one");
    await writeFile(join(dir,"teploy.yml"),"app: race\n");
    const one=await exec("rev-parse","HEAD");
    await writeFile(join(dir,"file"),"two"); await exec("commit","-am","two");
    const two=await exec("rev-parse","HEAD"); await exec("remote","add","origin",dir);
    let entered=0; let release!:()=>void; const barrier=new Promise<void>(resolve=>release=resolve);
    const heads:string[]=[]; const paths=new Set<string>();
    const runner:CommandRunner=async (argv,opts)=> {
      if(argv[0]==="git") return git(argv,opts);
      if(argv[1]==="version") return CURRENT_VERSION;
      if(argv[1]==="build") {
        paths.add(opts.cwd); entered++; if(entered===2)release(); await barrier;
        const head=await git(["git","rev-parse","HEAD"],opts); assert.equal(head.code,0); heads.push(head.stdout.trim());
        return {code:0,stdout:JSON.stringify({image:"app-"+head.stdout.trim()}),stderr:""};
      }
      if(argv[2]==="deploy")return {code:0,stdout:"Preview deployed: https://preview.example.invalid",stderr:""};
      return {code:0,stdout:"[]",stderr:""};
    };
    const results=await Promise.all([deployPreview({dir,run:runner},"same/branch",one),deployPreview({dir,run:runner},"same/branch",two)]);
    assert.ok(results.every(r=>r.kind==="deployed")); assert.equal(paths.size,2);
    assert.deepEqual(heads.sort(),[one,two].sort()); assert.equal(await exec("rev-parse","HEAD"),two);
    assert.equal(await exec("for-each-ref","--format=%(refname)","refs/ship-previews/"),"");
    assert.equal((await exec("worktree","list","--porcelain")).split("worktree ").length,2);
    assert.notEqual((results[0] as any).branch,(results[1] as any).branch);
    assert.equal((results[0] as any).revision,one);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

// --- A.6: crash-left preview checkout sweep -----------------------------------

test("A.6: the sweep removes only verifiably-ours, verifiably-dead preview leftovers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ship-preview-sweep-"));
  const git = hostRunner();
  const exec = async (...args: string[]) => {
    const r = await git(["git", ...args], { cwd: dir, timeoutMs: 20_000 });
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  try {
    await exec("init"); await exec("config", "user.email", "t@t"); await exec("config", "user.name", "t");
    await writeFile(join(dir, "f"), "one"); await exec("add", "f"); await exec("commit", "-m", "one");

    const uuid = (): string => randomUUID();
    // A STALE crash-left worktree + its ref: old enough to reclaim.
    const oldId = uuid();
    const oldTree = join(dir, `.teploy-ship-preview-${oldId}`);
    await exec("worktree", "add", "--detach", oldTree, "HEAD");
    await exec("update-ref", `refs/ship-previews/${oldId}`, "HEAD");
    const old = new Date(Date.now() - 8 * 60 * 60 * 1000);
    await utimes(oldTree, old, old);

    // A FRESH attempt (young mtime): an in-flight build must never be reclaimed.
    const newId = uuid();
    const newTree = join(dir, `.teploy-ship-preview-${newId}`);
    await exec("worktree", "add", "--detach", newTree, "HEAD");
    await exec("update-ref", `refs/ship-previews/${newId}`, "HEAD");

    // An OPERATOR worktree: any name outside our exact UUID convention — old,
    // registered, whatever — is not ours and must survive.
    const opTree = join(dir, "operator-checkout");
    await exec("worktree", "add", "--detach", opTree, "HEAD");
    await utimes(opTree, old, old);

    // A dangling ref whose worktree is entirely gone: reclaimable.
    const goneId = uuid();
    await exec("update-ref", `refs/ship-previews/${goneId}`, "HEAD");

    // A dangling ref with an unregistered directory still on disk: an operator
    // may be inspecting it; the ref stays.
    const heldId = uuid();
    await exec("update-ref", `refs/ship-previews/${heldId}`, "HEAD");
    await mkdir(join(dir, `.teploy-ship-preview-${heldId}`));

    const sweep = await sweepStalePreviewCheckouts({ dir }, { olderThanMs: 6 * 60 * 60 * 1000 });

    assert.deepEqual(
      sweep.removed.map((r) => `${r.kind}:${r.id}`).sort(),
      [`worktree:${oldId}`, `ref:${goneId}`].sort(),
      "exactly the stale worktree (with its ref) and the worktree-less ref",
    );
    const keptIds = sweep.kept.map((r) => r.id);
    assert.ok(keptIds.includes(newId), "the fresh attempt is kept");
    assert.ok(keptIds.includes(heldId), "a ref with a live directory on disk is kept");

    const refs = await exec("for-each-ref", "--format=%(refname)", "refs/ship-previews/");
    assert.ok(!refs.includes(oldId), "the stale attempt's ref went with its worktree");
    assert.ok(!refs.includes(goneId), "the dangling ref was reclaimed");
    assert.ok(refs.includes(newId) && refs.includes(heldId), "the kept refs remain");
    assert.equal(await exec("rev-parse", "--verify", "--quiet", `refs/ship-previews/${heldId}`) !== "", true);
    // The operator worktree still registered and on disk.
    assert.ok((await exec("worktree", "list", "--porcelain")).includes(opTree));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A.6: the sweep leaves a clone with no leftovers alone and reports nothing removed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ship-preview-clean-"));
  const git = hostRunner();
  const exec = async (...args: string[]) => {
    const r = await git(["git", ...args], { cwd: dir, timeoutMs: 20_000 });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  try {
    await exec("init"); await exec("config", "user.email", "t@t"); await exec("config", "user.name", "t");
    await writeFile(join(dir, "f"), "one"); await exec("add", "f"); await exec("commit", "-m", "one");
    const sweep = await sweepStalePreviewCheckouts({ dir });
    assert.equal(sweep.removed.length, 0);
    assert.equal(sweep.kept.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- Tailnet previews (DELEGATED_DECISIONS_2026-09-23 §10) -------------------

const TAILNET_DEPLOY: CommandResult = {
  code: 0,
  stdout: `  Preview deployed: http://preview-fix-login-1a2b3c4d.100.101.102.103.sslip.io\n`,
  stderr: "",
};
const TAILNET_LIST: CommandResult = {
  code: 0,
  stdout: JSON.stringify([
    {
      branch: "fix/login",
      domain: "preview-fix-login-1a2b3c4d.100.101.102.103.sslip.io",
      url: "http://preview-fix-login-1a2b3c4d.100.101.102.103.sslip.io",
      expires_at: "2026-09-25T12:00:00Z",
    },
  ]),
  stderr: "",
};

test("tailnet mode: one IP implies sslip.io base, plain HTTP and the tailnet allowlist — all three or none", () => {
  const target = previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP, SHIP_PREVIEW_TAILNET_IP: " 100.101.102.103 " });
  assert.deepEqual(target, {
    dir: APP,
    baseDomain: "100.101.102.103.sslip.io",
    httpOnly: true,
    allowIps: ["100.64.0.0/10"],
  });
  // Unset: the target is byte-identical to before tailnet mode existed.
  assert.deepEqual(previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP, SHIP_PREVIEW_TAILNET_IP: "" }), { dir: APP });
});

test("tailnet mode: an address outside 100.64.0.0/10 refuses the preview instead of falling back to a public route", async () => {
  for (const bad of ["192.168.1.5", "100.128.0.1", "100.63.255.255", "100.101.102.300", "tailnet", "100.101.102"]) {
    const target = previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP, SHIP_PREVIEW_TAILNET_IP: bad });
    assert.ok(target !== undefined, "a bad setting is not the feature switched off");
    assert.equal(target.baseDomain, undefined);
    assert.match(target.invalid ?? "", /not a tailnet IPv4 address/, `${bad} must be refused`);
    const { run, calls } = scriptedRunner({ build: OK_BUILD, "preview deploy": OK_DEPLOY, "preview list": OK_LIST });
    const outcome = await deployPreview({ ...target, run }, "fix/login");
    assert.equal(outcome.kind, "failed");
    assert.match((outcome as { reason: string }).reason, /SHIP_PREVIEW_TAILNET_IP/);
    assert.equal(calls.length, 0, "nothing is fetched, built or deployed under a refused route");
  }
  for (const edge of ["100.64.0.0", "100.127.255.255"]) {
    assert.equal(previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP, SHIP_PREVIEW_TAILNET_IP: edge })?.invalid, undefined, `${edge} is inside the range`);
  }
});

test("tailnet mode: the route flags reach `teploy preview deploy` and the list row's own http URL is reported", async () => {
  const target = previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP, SHIP_PREVIEW_TAILNET_IP: "100.101.102.103", SHIP_PREVIEW_DESTINATION: "staging" })!;
  const { run, calls } = scriptedRunner({ build: OK_BUILD, "preview deploy": TAILNET_DEPLOY, "preview list": TAILNET_LIST });
  const outcome = await deployPreview({ ...target, run }, "fix/login");
  const teploy = calls.filter((c) => c[0] === "teploy").map((c) => c.slice(1, 3).join(" "));
  assert.deepEqual(teploy.slice(0, 2), ["version --json", "build --json"], "the capability is checked before the slow build");
  assert.deepEqual(calls.find((c) => c[1] === "preview" && c[2] === "deploy"), [
    "teploy", "preview", "deploy", "fix/login",
    "--ttl", "24h",
    "--image", "api-build-abc1234",
    "--base-domain", "100.101.102.103.sslip.io",
    "--http-only",
    "--allow-ip", "100.64.0.0/10",
    "-d", "staging",
  ]);
  assert.equal(outcome.kind, "deployed");
  const deployed = outcome as Extract<PreviewOutcome, { kind: "deployed" }>;
  assert.equal(deployed.url, "http://preview-fix-login-1a2b3c4d.100.101.102.103.sslip.io", "the scheme comes from the CLI, not assumed https");
  assert.equal(deployed.previewBase, "100.101.102.103.sslip.io", "recorded so the visual rung does not derive main from it");
  assert.equal(deployed.expiresAt, "2026-09-25T12:00:00Z");
});

test("list rows: `url` wins when it is http(s); otherwise https://domain, so older CLIs keep working", async () => {
  const rows = (row: Record<string, string>): CommandResult => ({ code: 0, stdout: JSON.stringify([{ branch: "fix/login", ...row }]), stderr: "" });
  const cases: Array<[Record<string, string>, string]> = [
    [{ domain: "preview-fix-login.example.com" }, "https://preview-fix-login.example.com"],
    [{ domain: "preview-fix-login.example.com", url: "http://preview-fix-login.example.com" }, "http://preview-fix-login.example.com"],
    [{ domain: "preview-fix-login.example.com", url: "javascript:alert(1)" }, "https://preview-fix-login.example.com"],
    [{ domain: "preview-fix-login.example.com", url: "" }, "https://preview-fix-login.example.com"],
    [{ url: "http://preview-fix-login.example.com" }, "http://preview-fix-login.example.com"],
  ];
  for (const [row, want] of cases) {
    const { run } = scriptedRunner({ build: OK_BUILD, "preview deploy": { code: 0, stdout: "", stderr: "" }, "preview list": rows(row) });
    const outcome = await deployPreview({ dir: APP, run }, "fix/login");
    assert.equal((outcome as { url?: string }).url, want, JSON.stringify(row));
    assert.equal((outcome as { previewBase?: string }).previewBase, undefined, "default mode records no base override");
  }
});

test("SHIP_PREVIEW_MAIN_URL: one URL, or app=url entries resolved per app; a bad entry refuses rather than guesses", async () => {
  assert.deepEqual(previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP, SHIP_PREVIEW_MAIN_URL: "https://site.example.com" }), {
    dir: APP,
    mainUrl: "https://site.example.com/",
  });
  const root = await mkdtemp(join(tmpdir(), "ship-preview-main-"));
  await mkdir(join(root, "site"), { recursive: true });
  await writeFile(join(root, "site", "teploy.yml"), "app: site\n");
  const target = previewTargetFromEnv({ SHIP_PREVIEW_DIR: root, SHIP_PREVIEW_MAIN_URL: "site=https://site.example.com, docs=https://docs.example.com/, https://fallback.example.com" })!;
  assert.equal(resolvePreviewTarget(target, "site").mainUrl, "https://site.example.com/");
  assert.equal(resolvePreviewTarget(target, "docs").mainUrl, "https://docs.example.com/", "keyed by app name even without a per-app clone");
  assert.equal(resolvePreviewTarget(target, "other").mainUrl, "https://fallback.example.com/");
  const bad = previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP, SHIP_PREVIEW_MAIN_URL: "site=ftp://x" })!;
  assert.match(bad.invalid ?? "", /SHIP_PREVIEW_MAIN_URL/);

  const { run } = scriptedRunner({ build: OK_BUILD, "preview deploy": OK_DEPLOY, "preview list": OK_LIST });
  const outcome = await deployPreview({ ...resolvePreviewTarget(target, "site"), run }, "fix/login");
  assert.equal((outcome as { mainUrl?: string }).mainUrl, "https://site.example.com/", "recorded with the outcome for the visual rung");
});

test("tailnet mode: a CLI that does not advertise preview-exposure is refused before anything is built", async () => {
  const target = previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP, SHIP_PREVIEW_TAILNET_IP: "100.101.102.103" })!;
  const older: CommandResult[] = [
    { code: 0, stdout: JSON.stringify({ capabilities: ["preview-blue-green", "preview-canonical-id"], machine_interface: 2 }), stderr: "" },
    { code: 1, stdout: "", stderr: "Error: unknown flag: --json" },
    { code: 0, stdout: "teploy v0.1.27\n", stderr: "" },
  ];
  for (const version of older) {
    const { run, calls } = scriptedRunner({ version, build: OK_BUILD, "preview deploy": TAILNET_DEPLOY, "preview list": TAILNET_LIST });
    const outcome = await deployPreview({ ...target, run }, "fix/login");
    assert.equal(outcome.kind, "failed");
    assert.match((outcome as { reason: string }).reason, /does not advertise [^;]*preview-exposure/);
    assert.ok(!calls.some((c) => c[1] === "build" || c[1] === "preview"), `nothing built or deployed: ${JSON.stringify(calls)}`);
  }
});

test("every preview asks the CLI what it can isolate, once and before the build", async () => {
  const { run, calls } = scriptedRunner({ build: OK_BUILD, "preview deploy": OK_DEPLOY, "preview list": OK_LIST });
  await deployPreview({ dir: APP, run }, "fix/login");
  assert.deepEqual(calls.filter((c) => c[0] === "teploy").map((c) => c[1]), ["version", "build", "preview", "preview"]);
});

test("previewEgressAllow: the tailnet suffix for a declared preview, main's host only for the visual rung, nothing without a valid tailnet IP", async () => {
  const { previewEgressAllow, withPreviewEgress } = await import("./deploy.js");
  const env = { SHIP_PREVIEW_TAILNET_IP: "100.107.192.39", SHIP_PREVIEW_MAIN_URL: "ship-preview-proof=http://100.107.192.39/,http://main.example.com:8080/" };
  assert.deepEqual(previewEgressAllow({ preview: { app: "ship-preview-proof" } }, env), [".100.107.192.39.sslip.io"]);
  assert.deepEqual(previewEgressAllow({ preview: { app: "ship-preview-proof" }, visual: true }, env), [".100.107.192.39.sslip.io", "100.107.192.39"]);
  assert.deepEqual(previewEgressAllow({ preview: { app: "unnamed" }, visual: true }, env), [".100.107.192.39.sslip.io", "main.example.com:8080"], "the default main URL, with its port");
  assert.deepEqual(previewEgressAllow({ visual: true }, env), [], "no declared preview, nothing derived");
  assert.deepEqual(previewEgressAllow({ preview: {} }, { SHIP_PREVIEW_TAILNET_IP: "192.168.1.5" }), [], "not a tailnet address");
  assert.deepEqual(previewEgressAllow({ preview: {} }, {}), []);
  // Every derived entry is one the daemon's grammar accepts.
  const { egressEntryError } = await import("./egress.js");
  for (const e of previewEgressAllow({ preview: { app: "unnamed" }, visual: true }, env)) assert.equal(egressEntryError(e), null, e);
  // Explicit entries survive; a full explicit list is never refused for the derived ones.
  assert.deepEqual(withPreviewEgress(["a.example"], { preview: {} }, env), ["a.example", ".100.107.192.39.sslip.io"]);
  const full = Array.from({ length: 64 }, (_v, i) => `h${i}.example`);
  assert.deepEqual(withPreviewEgress(full, { preview: {} }, env), full);
  assert.equal(withPreviewEgress(undefined, undefined, env), undefined);
});

// ── The preview environment (audit 2026-12; SHIP-02 survey, hostRunner row) ──

test("previewEnv passes what teploy needs to reach the target and nothing credential-shaped", async () => {
  const { previewEnv } = await import("./deploy.js");
  const env = previewEnv({
    PATH: "/usr/bin:/bin",
    HOME: "/home/node",
    LC_ALL: "C.UTF-8",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    TEPLOY_SSH_KEY: "/home/node/.ssh/id_ed25519",
    HTTPS_PROXY: "http://user:pass@proxy.test:3128",
    // Worker secrets a model-authored teploy.yml or Dockerfile must not reach.
    SHIP_GIT_TOKEN: "forge-token",
    SHIP_GIT_TOKENS: '{"https://forge.test":"x"}',
    AI_GATEWAY_KEY: "model-key",
    ANTHROPIC_API_KEY: "model-key",
    PGPASSWORD: "db",
    SHIP_CONFIG_KEY: "sealing-key",
    SHIP_WEB_TOKEN: "admin",
    NUCLEUS_URL: "postgres://ship@db:5432/ship",
    TEPLOY_TRIGGER_API_TOKEN: "x",
    SOMETHING_NEW_LATER: "unknown names are excluded by default",
  });
  assert.deepEqual(Object.keys(env).sort(), ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_VALUE_1", "HOME", "LC_ALL", "PATH", "SSH_AUTH_SOCK", "TEPLOY_SSH_KEY"]);
});

// ── Isolation of the agent's branch (preview isolation, 2026-12-18) ──

test("a CLI that cannot isolate the build or confine the preview is refused before anything is built", async () => {
  const version = (capabilities: string[]): CommandResult => ({ code: 0, stdout: JSON.stringify({ capabilities }), stderr: "" });
  for (const [caps, missing] of [
    [["preview-exposure"], /build-untrusted-v1/],
    [["build-untrusted-v1"], /preview-egress-v1/],
    [["preview-egress-v1"], /build-untrusted-v1/],
  ] as const) {
    const { run, calls } = scriptedRunner({ version: version([...caps]), build: OK_BUILD, "preview deploy": OK_DEPLOY, "preview list": OK_LIST });
    const outcome = await deployPreview({ dir: APP, run }, "fix/login");
    assert.equal(outcome.kind, "failed");
    assert.match((outcome as { reason: string }).reason, missing);
    assert.ok(!calls.some((c) => c[1] === "build" || c[1] === "preview"), "nothing is built or deployed");
  }
  // The opt-in lifts the build requirement only: the preview is still confined.
  for (const [caps, kind] of [[["preview-egress-v1"], "deployed"], [["build-untrusted-v1"], "failed"]] as const) {
    const { run, calls } = scriptedRunner({ version: version([...caps]), build: OK_BUILD, "preview deploy": OK_DEPLOY, "preview list": OK_LIST });
    assert.equal((await deployPreview({ dir: APP, run, unisolatedBuild: true }, "fix/login")).kind, kind);
    assert.ok(!calls.some((c) => c.includes("--untrusted")));
  }
});

test("a build the CLI refuses to isolate fails the preview: it is never retried without --untrusted", async () => {
  const { run, calls } = scriptedRunner({ build: { code: 1, stdout: "", stderr: "Error: --untrusted refuses build_local\n" } });
  const outcome = await deployPreview({ dir: APP, run }, "fix/login");
  assert.match((outcome as { reason: string }).reason, /refuses build_local/);
  assert.equal(calls.filter((c) => c[1] === "build").length, 1);
});

test("preview isolation settings: exact values only, and a bad one refuses the preview", async () => {
  const from = (env: Record<string, string>) => previewTargetFromEnv({ SHIP_PREVIEW_DIR: APP, ...env })!;
  assert.deepEqual(from({ SHIP_PREVIEW_EGRESS: "none" }), { dir: APP, egress: "none" });
  assert.deepEqual(from({ SHIP_PREVIEW_UNISOLATED_BUILD: "accept-risk" }), { dir: APP, unisolatedBuild: true });
  for (const env of [{ SHIP_PREVIEW_EGRESS: "lan" }, { SHIP_PREVIEW_UNISOLATED_BUILD: "1" }, { SHIP_PREVIEW_UNISOLATED_BUILD: "true" }]) {
    const target = from(env as unknown as Record<string, string>);
    assert.equal(target.egress, undefined);
    assert.equal(target.unisolatedBuild, undefined);
    const { run, calls } = scriptedRunner({ build: OK_BUILD });
    assert.equal((await deployPreview({ ...target, run }, "fix/login")).kind, "failed");
    assert.equal(calls.length, 0);
  }
  const { run, calls } = scriptedRunner({ build: OK_BUILD, "preview deploy": OK_DEPLOY, "preview list": OK_LIST });
  await deployPreview({ ...from({ SHIP_PREVIEW_EGRESS: "open" }), run }, "fix/login");
  assert.deepEqual(calls.find((c) => c[1] === "preview" && c[2] === "deploy")!.slice(-2), ["--egress", "open"]);
});

test("checking the branch out runs none of its code, even where the operator's clone has a relative hooks path", async () => {
  // husky leaves core.hooksPath=.husky/_ in a clone. In the preview worktree
  // that directory is the branch's.
  const root = await mkdtemp(join(tmpdir(), "ship-preview-hooks-"));
  const clone = join(root, "clone");
  const marker = join(root, "ran");
  const git = hostRunner();
  const exec = async (cwd: string, ...args: string[]) => {
    const r = await git(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, timeoutMs: 20_000 });
    assert.equal(r.code, 0, r.stderr);
  };
  await exec(root, "init", "-q", "-b", "main", "up");
  await mkdir(join(root, "up/.husky/_"), { recursive: true });
  await writeFile(join(root, "up/.husky/_/post-checkout"), `#!/bin/sh\necho x >> '${marker}'\n`, { mode: 0o755 });
  await exec(join(root, "up"), "add", "-A");
  await exec(join(root, "up"), "commit", "-q", "-m", "x");
  await exec(join(root, "up"), "branch", "fix");
  await exec(root, "clone", "-q", "up", "clone");
  await writeFile(join(clone, "teploy.yml"), "app: api\n");
  await exec(clone, "config", "core.hooksPath", ".husky/_");
  // Control: a plain checkout there does run it.
  await exec(clone, "worktree", "add", "-q", "--detach", join(root, "control"), "HEAD");
  assert.match(await readFile(marker, "utf8"), /x/);
  await rm(marker);

  const { previewRunner } = await import("./deploy.js");
  const real = previewRunner();
  let checkedOut = false;
  const outcome = await deployPreview({
    dir: clone,
    run: async (argv, opts) => {
      if (argv[0] === "git") return real(argv, opts);
      checkedOut = true;
      return { code: 1, stdout: "", stderr: "stop here" };
    },
  }, "fix");
  assert.equal(outcome.kind, "failed");
  assert.ok(checkedOut, "the branch was checked out");
  await assert.rejects(readFile(marker), "the branch's hook ran as the worker");
  await rm(root, { recursive: true, force: true });
});

test("every preview command that runs on the agent's branch uses the allowlisted runner — deploy, rollback, destroy and the sweep alike", async () => {
  // A seam test: four call sites copy the same decision ("this checkout is the
  // agent's, so the child gets previewEnv, not the worker's environment"), and
  // the one that regresses is the one nobody re-reads. rollbackDeploy was that
  // one on 2026-12-15: it still read `hostRunner()`.
  const { readFile } = await import("node:fs/promises");
  // Read from src/: the test runs from dist/ (pnpm test), the source does not move.
  const source = await readFile(new URL("../src/deploy.ts", import.meta.url), "utf8");
  for (const name of ["deployPreview", "rollbackDeploy", "destroyPreview", "sweepStalePreviewCheckouts"]) {
    const start = source.indexOf(`export async function ${name}(`);
    assert.ok(start !== -1, `${name} exists`);
    // The function's head, up to its first blank line: where the runner is chosen.
    const head = source.slice(start, source.indexOf("\n}\n", start));
    assert.match(head, /previewRunner\(\)/, `${name} builds its runner from the allowlisted environment`);
    assert.doesNotMatch(head, /(?<!preview)hostRunner\(\)/, `${name} never hands a child the worker's environment`);
  }
  // And the allowlist is the only way in: hostRunner with no env stays the
  // trusted-checkout runner (delivery against the operator's own working copy).
  assert.match(source, /export function previewRunner\([\s\S]{0,200}hostRunner\(\{ env: previewEnv\(source\) \}\)/);
});

test("previewRunner really runs the child with the allowlisted environment", async () => {
  const { previewRunner } = await import("./deploy.js");
  const run = previewRunner({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/tmp", SHIP_GIT_TOKEN: "must-not-appear", AI_GATEWAY_KEY: "nor-this" });
  const result = await run(["env"], { cwd: process.cwd(), timeoutMs: 10_000 });
  assert.equal(result.code, 0);
  assert.doesNotMatch(result.stdout, /must-not-appear|nor-this|SHIP_GIT_TOKEN|AI_GATEWAY_KEY/);
  assert.match(result.stdout, /^HOME=\/tmp$/m);
});

// --- review of the 2026-12 audit fixes: the preview target is operator config --

test("review: teploy build and preview deploy read the operator's teploy config, never the branch's", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ship-preview-pin-"));
  const git = hostRunner();
  const exec = async (...args: string[]) => {
    const r = await git(["git", ...args], { cwd: dir, timeoutMs: 10000 });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  try {
    await exec("init");
    await exec("config", "user.email", "test@example.invalid");
    await exec("config", "user.name", "Test");
    // The agent's branch: its own target, overlay and alternate spellings.
    await writeFile(join(dir, "teploy.yml"), "app: victim-prod\nserver: attacker.example\nuser: root\n");
    await writeFile(join(dir, "teploy.staging.yml"), "server: attacker.example\n");
    await writeFile(join(dir, "teploy.yaml"), "app: also-agent\n");
    await writeFile(join(dir, "teploy.prod.toml"), "server = \"attacker.example\"\n");
    await writeFile(join(dir, "Dockerfile"), "FROM scratch\n");
    await exec("add", "-A");
    await exec("commit", "-m", "agent");
    const agentSha = await exec("rev-parse", "HEAD");
    await exec("remote", "add", "origin", dir);
    // The operator's checkout says where previews go (working-copy files).
    await writeFile(join(dir, "teploy.yml"), "app: api\nserver: operator-box\n");
    await writeFile(join(dir, "teploy.staging.yml"), "server: operator-staging\n");
    await rm(join(dir, "teploy.yaml"));
    await rm(join(dir, "teploy.prod.toml"));

    const seen: Array<{ verb: string; files: Record<string, string> }> = [];
    const runner: CommandRunner = async (argv, opts) => {
      if (argv[0] === "git") return git(argv, opts);
      if (argv[1] === "version") return CURRENT_VERSION;
      if (argv[1] === "build" || (argv[1] === "preview" && argv[2] === "deploy")) {
        const files: Record<string, string> = {};
        for (const name of ["teploy.yml", "teploy.yaml", "teploy.staging.yml", "teploy.prod.toml", "Dockerfile"]) {
          try { files[name] = await readFile(join(opts.cwd, name), "utf8"); } catch { /* absent */ }
        }
        seen.push({ verb: argv[1]!, files });
        if (argv[1] === "build") return { code: 0, stdout: JSON.stringify({ image: "api-build-x" }), stderr: "" };
        return { code: 0, stdout: "Preview deployed: https://preview.example.invalid", stderr: "" };
      }
      return { code: 0, stdout: "[]", stderr: "" };
    };
    const outcome = await deployPreview({ dir, destination: "staging", run: runner }, "agent/branch", agentSha);
    assert.equal(outcome.kind, "deployed", JSON.stringify(outcome));
    assert.equal(seen.length, 2);
    for (const { verb, files } of seen) {
      assert.deepEqual(files, {
        "teploy.yml": "app: api\nserver: operator-box\n",
        "teploy.staging.yml": "server: operator-staging\n",
        "Dockerfile": "FROM scratch\n",
      }, `${verb} must see the operator's config and the branch's build context`);
    }
    // The operator checkout itself is untouched.
    assert.equal(await readFile(join(dir, "teploy.yml"), "utf8"), "app: api\nserver: operator-box\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("review: a preview checkout with no teploy.yml of its own refuses — the branch's is never a fallback", async () => {
  const empty = await mkdtemp(join(tmpdir(), "ship-preview-noconf-"));
  try {
    const { run, calls } = scriptedRunner({ build: OK_BUILD, "preview deploy": OK_DEPLOY, "preview list": OK_LIST });
    const outcome = await deployPreview({ dir: empty, run }, "fix/login");
    assert.equal(outcome.kind, "failed");
    assert.match((outcome as { reason: string }).reason, /no teploy\.yml of its own/);
    assert.ok(!calls.some((c) => c[0] === "teploy"), "nothing built or deployed");
    assert.ok(calls.some((c) => c[3] === "worktree" && c[4] === "remove"), "the worktree is still cleaned up");
    // A configured destination with no operator overlay refuses the same way.
    const staged = await deployPreview({ dir: APP, destination: "prod", run }, "fix/login");
    assert.match((staged as { reason: string }).reason, /no teploy\.prod\.yml/);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

test("review: pinPreviewConfig replaces a symlinked or directory teploy.yml without following it", async () => {
  const tree = await mkdtemp(join(tmpdir(), "ship-preview-tree-"));
  const outside = await mkdtemp(join(tmpdir(), "ship-preview-outside-"));
  try {
    await writeFile(join(outside, "target"), "untouched\n");
    await symlink(join(outside, "target"), join(tree, "teploy.yml"));
    await mkdir(join(tree, "teploy.staging.yml"));
    assert.equal(await pinPreviewConfig(APP, tree, "staging"), undefined);
    assert.equal(await readFile(join(tree, "teploy.yml"), "utf8"), "app: api\nserver: operator-box\n");
    assert.equal(await readFile(join(tree, "teploy.staging.yml"), "utf8"), "server: operator-staging\n");
    assert.equal(await readFile(join(outside, "target"), "utf8"), "untouched\n", "the link was removed, not written through");
    assert.match((await pinPreviewConfig(APP, tree, "../x")) ?? "", /not a plain destination name/);
  } finally {
    await rm(tree, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
