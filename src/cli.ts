#!/usr/bin/env node
import { canonicalRepositoryURL } from "./project-identity.js";
// teploy-ship — the Ship CLI: run coding-agent tasks live in your
// terminal (streamed, interactive approvals) or as durable runs that
// park on approval, survive exits/crashes, and resume later.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import { anthropic, createAnthropic } from "@neutron-build/ai/anthropic";
import { openai, createOpenAI } from "@neutron-build/ai/openai";
import type { ModelAdapter } from "@neutron-build/ai";
import { LocalExecutor, SandboxExecutor } from "@neutron-build/agents";
import { longRequestFetch } from "./http-dispatcher.js";
import type { AgentExecutor } from "@neutron-build/agents";
import { cancelRun, deliverEvent } from "@neutron-build/workflow";
import type { RunOutcome } from "@neutron-build/workflow";

import { ArgError, COMMAND_FLAGS, enumFlag, numberFlag, parseArgs } from "./args.js";
import { DEFAULT_NETWORK_TIER, NETWORK_TIER_HELP, parseNetworkTier, resolveNetworkTier, splitEgressAllow, wireNetwork } from "./egress.js";
import type { NetworkTier } from "./egress.js";
import { enqueueTestsLine, publishDeploymentAsks } from "./deployment-asks.js";
import { explainRun, withWorkers } from "./explain.js";
import {
  UPGRADE_HOLD_EVENT,
  WORKFLOW_STEPS,
  buildStepSequence,
  preflightReport,
  tableDrift,
  upgradeHoldRefusal,
} from "./step-fingerprint.js";
import { usesAnthropicWire } from "./model-id.js";
import { NucleusSegmentSink, routedModelId, routingFromEnv, withRoutedFallback } from "./model-routing-wire.js";
import type { Routing, SegmentSink } from "./model-routing-wire.js";
import { auditRow, toCsv, withinWindow } from "./audit.js";
import { auditTiming } from "./audit-timing.js";
import type { NumberRange } from "./args.js";
import { commitAndPush, fixPrompt, openPullRequest, recordBaseSha, setupRepo } from "./git.js";
import { runTests, testTargetFromEnv } from "./tests.js";
import { attachEvidence, envAsked, envAskedOff } from "./fix-evidence.js";
import type { Evidence } from "./verification.js";
import type { RepoRef } from "./git.js";
import { assertRepoAllowed, credentialFor, policyFromEnv } from "./repo-policy.js";
import { placementShadowFile, placementShadowFromEnv, readPlacementSummary, renderPlacementReport } from "./placement-shadow.js";
import { readShadowSummary, renderShadowReport, shadowFile } from "./policy-shadow.js";
import { checkRecordDirsAtStartup, recordDirs } from "./record-dirs.js";
import { dryRunManifest, parseGrant, renderDryRun } from "./tool-manifest-shadow.js";
import { normalizeMcp } from "./mcp.js";
import type { McpProjectConfig } from "./mcp.js";
import { detectRepository } from "./stack-import.js";
import { renderProposal, stackDetectEnabled } from "./stack-propose.js";
import type { RepoPolicyConfig } from "./repo-policy.js";
import { loadRepoContext, runNote } from "./repo-memory.js";
import { runAgent } from "./agent.js";
import { refusalMessage } from "./publish-policy.js";
import { defaultApprovalPolicy, resolveApprovalPolicy } from "./approval.js";
import { secretEnvNames } from "./guard.js";
import { shipVersion } from "./version.js";
import { withDirectCredentialCheck } from "./model-credential.js";
import { durableAgent, durableRecoveryInput, repoKeyOf, sandboxProvider } from "./durable.js";
import { rateLimitParkInput } from "./rate-limit-park.js";
import { isAskEvent } from "./ask.js";
import { SandboxPool, parseSandboxUrls } from "./sandbox-pool.js";
import {
  formatChecks,
  joinReady,
  parseEnvFile,
  planJoin,
  renderEnvFile,
  runJoinChecks,
  summarisePlan,
} from "./join.js";
import { externalAdapters } from "./harness-external.js";
import { harnessCredentialResolver } from "./harness-credentials.js";
import type { ExecutorProvider } from "./durable.js";
import { formatReport, runEval } from "./eval.js";
import type { EvalTask } from "./eval.js";
import { stateDir } from "./run-store.js";
import { resolveSessionSecret, webTokenStrength } from "./session-secret.js";
import { buildFeed } from "./inbox.js";
import { enqueueRun, fileRuntime, nucleusRuntime } from "./runtime.js";
import { cliActor, formatActor, actorFromMeta } from "./actor.js";
import { AUTHORITY_ACTIONS, GLOBAL_WINDOW, autoAllowedNow, formatWindow, parseDays, windowFor } from "./governance.js";
import type { AuthorityAction } from "./governance.js";
import { repoSlug } from "./observe.js";
import type { EnqueueReport, NucleusShipRuntime, ShipRuntime } from "./runtime.js";
import type { Project } from "./projects.js";
import { assertEvidenceTarget, parseSandboxUser, SANDBOX_USER_HELP } from "./projects.js";
import type { IntakePolicy } from "./intake.js";
import { NucleusCodeIndex } from "./code-index.js";
import type { CodeSearch } from "./code-index.js";
import { startWorker } from "./worker.js";
import { assembleSupportBundle, defaultDocker } from "./support.js";
import { defaultProbes, formatDoctor, nucleusProbes, readShadowCountersForDoctor, renderDoctor, resolveDoctorStore, runDoctor } from "./install-doctor.js";
import {
  DEFAULT_SHIP_ROOT,
  SnapshotRefusal,
  defaultSnapshotDocker,
  formatRestoreCheck,
  latestBackupReceipt,
  produceSnapshot,
  runRestoreCheck,
} from "./snapshot.js";
import { costUSD, isPricedModel } from "./pricing.js";
import { defaultRetryPolicy, withRetry, withCallTimeout, modelTimeoutFromEnv } from "./provider.js";
import { builtinSuite } from "./tasks.js";
import { hardSuite } from "./hard-tasks.js";
import { extremeSuite } from "./extreme-tasks.js";
import { bold, dim, green, promptApproval, red, renderEvent, renderUsage, yellow } from "./ui.js";

const USAGE = `teploy-ship — coding agent on your own stack

Usage:
  teploy-ship --version               print the version (the same one /health reports)
  teploy-ship run "<task>"            live run in the terminal (streamed, interactive approvals)
      [--model provider/model]        default SHIP_MODEL, else zai/glm-5.3
      [--sandbox <url> --sandbox-token <t> [--sandbox-image <img>] [--sandbox-network none|egress]]
      [--max-steps N] [--yes] [--json] [--critic] [--settle]
                     --critic adds an independent review pass before finishing
                     --settle lets a run that has stopped changing an already
                     edited tree stop deliberately (status "settled") instead
                     of spinning to an abort.
  teploy-ship run --durable "<task>"  durable run: parks on approvals, survives exits
                     add --plan to review/approve the agent's plan before it acts
                     add --critic for an independent review pass before it finishes
                     add --settle for stuck detection + the deliberate stop
                     (off by default on durable runs; SHIP_RECOVERY/SHIP_SETTLE
                     turn it on for worker- and dashboard-enqueued runs)
  teploy-ship enqueue "<task>"        hand a task to a worker (the issue -> PR flow)
      [--repo <url>]                  the repository to work in
      [--model …] [--plan] [--critic] [--settle] [--json]
      [--scan]                        read-only: report findings on the run, never
                                      push. Editing is refused in the loop and the
                                      publish gate does not run.
      [--tests]                       run the repo's suite and put the result on
                                      the PR (default: SHIP_TESTS here, else the
                                      ask the deployment's worker published)
  teploy-ship evidence set <repo>    per-repo evidence: the suite command and the
      [--test-command "<cmd>"]        Observe service that belong to ONE repo, so
      [--test-timeout-ms N]           one worker can serve many repos (resolved at
      [--observe-service <svc>]       enqueue; a flag omitted clears its field)
  teploy-ship evidence list [--json]
  teploy-ship evidence remove <repo>
  teploy-ship project set <repo>      one record per repo: clone URL (joins the
      --url <clone-url>                allowlist), sandbox image/network/limits,
      [--image <img>] [--network none|egress] [--memory-mb N] [--cpus N]
      [--sandbox-user default|root]    root only for suites that need it
      [--policy inherit|ignore|propose|auto] [--budget <usd>]
      [--test-command <cmd>] [--test-timeout-ms N] [--observe-service <svc>]
      [--label <text>]                 flags you pass are set; others keep their value
  teploy-ship project list [--json]
  teploy-ship project remove <repo>
  teploy-ship policy show [--json]    who may do what, auto windows, required reviewers
  teploy-ship policy authority <approve|auto|steer|policies> --roles admin,editor [--users a,b]
  teploy-ship policy window set [--source <s>] --days mon-fri --start 09:00 --end 18:00 --tz <zone>
  teploy-ship policy window remove [--source <s>]      (no --source = the global window)
  teploy-ship policy window check [--source <s>]       is auto allowed right now?
  teploy-ship policy reviewers set <repo> [--users a,b] [--teams t]   (both empty = remove)
  teploy-ship tool validate <manifest.json> [--grant <json|file>] [--json]
                                      dry run: is a tool manifest well formed, and what would
                                      the admin grant actually allow? Stores and enforces nothing
  teploy-ship placement shadow-report [--json]   where the placement shadow (SHIP_PLACEMENT=shadow) disagreed with the pool
  teploy-ship audit                   export the run history (what ran, cost, PRs)
      [--format csv|json] [--since <iso>] [--until <iso>]
  teploy-ship runs                    list durable runs
  teploy-ship preflight               is it safe to deploy this build right now?
      [--json] [--allow-unrecorded]   exit 1 when an in-flight run's recorded step
                                      sequence differs from this build's. Run it in
                                      the deploy script, before teploy deploy.
  teploy-ship explain <run-id>        why a run ended the way it did, and what to do
      [--json]                        the same, as an object
  teploy-ship resume <run-id>         continue a durable run (after a crash or park;
                                      a FAILED run's log is closed — re-enqueue instead)
  teploy-ship approve <run-id>        approve a parked action and continue
      [--handoff]                     deliver the decision, let a worker finish the run
  teploy-ship deny <run-id> [reason]  deny a parked action and continue
  teploy-ship answer <run-id> "<text>"  answer a question the agent asked (an ask park)
  teploy-ship cancel <run-id> [reason]  stop a durable run (parked or mid-flight)
  teploy-ship inbox                   what needs a decision, newest state first
      [--json]                        teploy.inbox/v1 feed (for the inbox TUI)
  teploy-ship fix --repo <url> "<task>"  clone, fix on a branch, push, open a PR
      [--git-token <t>]               also SHIP_GIT_TOKEN or gitToken in config
      [--base <branch>]               PR target (default: repo default branch)
      [--tests] [--telemetry] [--preview]  attach evidence to the PR body:
                                      the suite (SHIP_TEST_COMMAND), the
                                      service before/after (OBSERVE_*), and a
                                      preview of the branch (SHIP_PREVIEW_DIR).
                                      --preview deploys to a real server.
      (accepts run flags: --model, --sandbox…, --max-steps, --yes, --json, --critic, --settle)
      NOTE: fix always needs network to clone/push. --sandbox now defaults to
      the "allowlist" tier (registries + GitHub + this repo's own entries);
      --sandbox-network none|allowlist|open overrides it per invocation.
  teploy-ship join <controller-url>   stand a NEW box up as a worker in an existing fleet
      --secrets <file>                the bundle from \`install.sh --export-secrets\`.
                                      join never fetches credentials over the network;
                                      you carry them. See src/join.ts for the reasoning.
      [--token <t>]                   the controller's SHIP_WEB_TOKEN (default: from the bundle)
      [--nucleus-url <url>]           the store URL (PostgreSQL or Nucleus). REQUIRED on a
                                      second box — the bundled one is a docker alias only
                                      the controller's box can resolve
      [--store postgres|nucleus]      the store's dialect (default: the bundle's SHIP_STORE,
                                      else whatever the engine identifies itself as)
      [--sandbox <url[,url]>]         sandbox daemons to add to SHIP_SANDBOX_URL (B2: a list)
      [--sandbox-token <t>] [--sandbox-image <img>]
      [--git-token <t>] [--github-token <t>] [--model <id>] [--allow <origins>]
      [--start]                       run the worker in the foreground when every check passes
      [--json]                        the check results as an object
      Verifies the controller, its token, the store, every sandbox host, the forge
      (with the token a run will actually present), the model route, and the forge
      co-location gate — and writes NOTHING unless all of them answered.
  teploy-ship worker                  resident worker: picks up due nucleus-store runs
      SHIP_SANDBOX_URL may list SEVERAL daemons (comma-separated): each run is
      placed on the least-loaded healthy one, and a host that refuses work is
      skipped until it recovers. Adding a box is adding it to that list.
      [--interval seconds]            poll interval (default 5)
      [--max-concurrent N]            OVERRIDE the ceiling Ship derives from the box
                                      (also SHIP_MAX_CONCURRENT_RUNS). Unset, the worker
                                      measures cpu/memory/disk and picks its own, saying
                                      which limit binds — see the Fleet page.
      [--daily-budget USD]            per-source daily spend cap (default 10, SHIP_DAILY_BUDGET_USD; <=0 off)
      run in a sandbox (needed for repo tasks whose tests want tools the
      worker image lacks): SHIP_SANDBOX_URL + SHIP_SANDBOX_TOKEN
      [+ SHIP_SANDBOX_IMAGE, SHIP_SANDBOX_NETWORK=none|allowlist|open]
  teploy-ship web                     serve the runs dashboard (browser approve/deny)
      [--port N] [--token <t>]        token also via SHIP_WEB_TOKEN (required)
      [--dev]                         vite dev server instead of the built app
  teploy-ship doctor [--json] [--out f]  check this machine is ready (pass|fail|unknown; unknown is not pass)
      [--store file|nucleus|postgres]  store liveness and clock skew are probed read-only
      [--nucleus-url <url>]            when a store URL is set; without a store they
                                       stay unknown — nothing is guessed. With a stated
                                       shared store (flag, SHIP_STORE or config) the
                                       engine's identity must match it
  teploy-ship snapshot [--label NAME] [--ship-root DIR] [--backup-dir DIR]
                      [--dry-run] [--i-stopped-writers] [--json]
                                       consistent-snapshot producer (same archive shape
                                       as scripts/ship-backup.sh: tar of the nucleus
                                       data dir + sha256 sidecar + manifest). Refuses
                                       while ship-* containers run unless you attest
                                       the coordinated stop; never overwrites, never
                                       deletes. Retention is yours.
  teploy-ship restore-check <archive> [--json]
                                       verify an archive WITHOUT unpacking it: sha256
                                       sidecar, gzip integrity, content listing.
                                       Integrity only — the proof an archive restores
                                       is scripts/ship-backup.sh rehearse
  teploy-ship support                 assemble a REDACTED diagnostic bundle (see docs/SUPPORT.md)
      [--out DIR] [--log-lines N]     what a vendor needs: versions, safe config keys,
      [--days N]                      bounded logs, run-state summaries, the doctor
                                       report and the latest backup receipt. Credentials
                                       never enter it, but skim it before handing it over.
  teploy-ship eval [--suite builtin|hard|extreme|all] [--repeats N] [--json] [--critic] [--settle]

Config: flags > env > ~/.config/teploy-ship/config.json
  (model, sandboxUrl, sandboxToken, sandboxImage, store, nucleusUrl)
Gateway: set AI_GATEWAY_URL + AI_GATEWAY_KEY to route through teploy-gateway.
Durable store: local files by default (${stateDir()}, override: TEPLOY_SHIP_STATE).
  With --store nucleus|postgres (+ --nucleus-url or NUCLEUS_URL), runs live in a
  shared store: any machine can list/approve them, and a worker completes them —
  approve from your laptop, close it, the worker carries the run home.`;

interface Config {
  model?: string;
  sandboxUrl?: string;
  sandboxToken?: string;
  sandboxImage?: string;
  /** Sandbox network tier for spawned runs (egress.ts). Unset = `allowlist`. */
  sandboxNetwork?: NetworkTier;
  store?: string;
  nucleusUrl?: string;
  gitToken?: string;
  /** Token used instead for github.com repos (also SHIP_GITHUB_TOKEN). */
  githubToken?: string;
  /** Per-source intake policies for the worker: { forgejo: "auto", … } */
  intake?: Record<string, "ignore" | "propose" | "auto">;
  /** Worker: max simultaneously-executing auto-launched runs (default 3). */
  maxConcurrentRuns?: number;
  /** Worker: per-source daily spend cap in USD (default 10; <= 0 disables). */
  dailyBudgetUSD?: number;
  /** Worker: per-source budget overrides in USD/day. */
  intakeBudgets?: Record<string, number>;
}

/**
 * One-line usage summary with the cost tail. An unpriced model is marked as a
 * guess rather than shown as a fact — costUSD estimates it at the highest known
 * rate so the spend cap cannot fail open, and presenting that as a real price
 * would be misleading.
 */
function usageLine(modelId: string, usage: Parameters<typeof renderUsage>[0]): string {
  const cost = costUSD(modelId, usage);
  if (cost <= 0) return renderUsage(usage);
  const tail = isPricedModel(modelId) ? `~$${cost.toFixed(4)}` : `≤$${cost.toFixed(4)} (model not priced)`;
  return `${renderUsage(usage)} · ${tail}`;
}

/**
 * Load ~/.config/teploy-ship/config.json.
 *
 * A MISSING file means "no config", which is a real and expected state. Every
 * other failure is reported. It used to catch everything and return {}, so a
 * permission error, a truncated write, or a stray comma silently selected the
 * default model, dropped the sandbox settings (falling back to running agent
 * commands on the host), discarded the Nucleus URL, and threw away per-source
 * budgets — a configuration file that exists to constrain Ship, ignored
 * precisely when it is malformed.
 */
function loadConfig(): Config {
  const path = join(homedir(), ".config", "teploy-ship", "config.json");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    fail(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    fail(`${path} must contain a JSON object`);
  }
  return validateConfig(parsed as Record<string, unknown>, path);
}

/** Reject wrong-typed and out-of-range settings rather than letting them through as undefined behaviour. */
function validateConfig(raw: Record<string, unknown>, path: string): Config {
  const config: Config = {};
  const str = (key: keyof Config): void => {
    const v = raw[key];
    if (v === undefined) return;
    if (typeof v !== "string") fail(`${path}: "${key}" must be a string`);
    (config as Record<string, unknown>)[key] = v;
  };
  for (const key of ["model", "sandboxUrl", "sandboxToken", "sandboxImage", "store", "nucleusUrl", "gitToken", "githubToken"] as const) {
    str(key);
  }
  if (raw.sandboxNetwork !== undefined) {
    const tier = parseNetworkTier(raw.sandboxNetwork);
    if (tier === null || tier === undefined) fail(`${path}: "sandboxNetwork" must be ${NETWORK_TIER_HELP}`);
    config.sandboxNetwork = tier;
  }
  if (raw.store !== undefined && raw.store !== "file" && raw.store !== "nucleus" && raw.store !== "postgres") {
    fail(`${path}: "store" must be "file", "nucleus", or "postgres"`);
  }
  if (raw.intake !== undefined) {
    if (typeof raw.intake !== "object" || raw.intake === null || Array.isArray(raw.intake)) {
      fail(`${path}: "intake" must be an object of source -> ignore|propose|auto`);
    }
    const intake: Record<string, "ignore" | "propose" | "auto"> = {};
    for (const [source, policy] of Object.entries(raw.intake as Record<string, unknown>)) {
      if (policy !== "ignore" && policy !== "propose" && policy !== "auto") {
        fail(`${path}: intake.${source} must be ignore|propose|auto`);
      }
      intake[source] = policy;
    }
    config.intake = intake;
  }
  const num = (key: "maxConcurrentRuns" | "dailyBudgetUSD", min: number): void => {
    const v = raw[key];
    if (v === undefined) return;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min) fail(`${path}: "${key}" must be a number >= ${min}`);
    config[key] = v;
  };
  num("maxConcurrentRuns", 1);
  num("dailyBudgetUSD", 0);
  if (raw.intakeBudgets !== undefined) {
    if (typeof raw.intakeBudgets !== "object" || raw.intakeBudgets === null || Array.isArray(raw.intakeBudgets)) {
      fail(`${path}: "intakeBudgets" must be an object of source -> USD`);
    }
    const budgets: Record<string, number> = {};
    for (const [source, amount] of Object.entries(raw.intakeBudgets as Record<string, unknown>)) {
      if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
        fail(`${path}: intakeBudgets.${source} must be a number >= 0`);
      }
      budgets[source] = amount;
    }
    config.intakeBudgets = budgets;
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_CONFIG_KEYS.has(key)) fail(`${path}: unknown setting "${key}"`);
  }
  return config;
}

const KNOWN_CONFIG_KEYS = new Set([
  "model",
  "sandboxUrl",
  "sandboxToken",
  "sandboxImage",
  "sandboxNetwork",
  "store",
  "nucleusUrl",
  "gitToken",
  "githubToken",
  "intake",
  "maxConcurrentRuns",
  "dailyBudgetUSD",
  "intakeBudgets",
]);

/**
 * Gateway-aware model resolution: with AI_GATEWAY_URL (+_KEY) set, all
 * calls route through teploy-gateway using the project key — provider
 * keys never reach the app; caching stays on either way.
 */
function resolveModel(modelId: string): ModelAdapter {
  // OUTSIDE withRetry (inside resolveModelBase): a switch is only considered
  // once the same-model retries are spent.
  return withRoutedFallback(resolveModelBase(modelId), activeRouting(), modelId);
}

/**
 * Model routing (S23), OFF unless SHIP_MODEL_ROUTING=shadow|on. Resolved once
 * per process; the worker passes a Nucleus-backed sink before its first use,
 * everything else logs to stderr only.
 */
let routingState: { value: Routing | undefined } | undefined;
function activeRouting(sink?: SegmentSink): Routing | undefined {
  routingState ??= {
    value: routingFromEnv({
      log: (line) => process.stderr.write(`${dim(line)}\n`),
      ...(sink !== undefined ? { sink } : {}),
      build: (id) => resolveModelBase(id),
    }),
  };
  return routingState.value;
}

function resolveModelBase(modelId: string): ModelAdapter {
  // Ship's own policies sit above whatever the SDK does: a durable run that
  // has already paid for ten turns should not die to one 429 (retry), and a
  // hung model call must fail the run visibly rather than wedge it past even
  // cancel (per-call timeout — P3-7, found live 2026-08-24).
  return withCallTimeout(
    withRetry(baseModel(modelId), defaultRetryPolicy, {
      log: (line) => process.stderr.write(`${dim(line)}\n`),
    }),
    modelTimeoutFromEnv(),
  );
}

function baseModel(modelId: string): ModelAdapter {
  const gatewayURL = process.env.AI_GATEWAY_URL;
  const gatewayKey = process.env.AI_GATEWAY_KEY;
  if (gatewayURL !== undefined && gatewayURL !== "") {
    if (gatewayKey === undefined || gatewayKey === "") {
      fail("AI_GATEWAY_URL is set but AI_GATEWAY_KEY is missing.");
    }
    if (usesAnthropicWire(modelId)) {
      return createAnthropic({ baseURL: gatewayURL, apiKey: gatewayKey })(modelId, { cache: true });
    }
    return createOpenAI({ baseURL: gatewayURL, apiKey: gatewayKey, provider: "gateway" })(modelId);
  }
  // The OpenAI-shaped fallback's own missing-key error names OPENAI_API_KEY
  // for every model; the wrapper names the variable that fixes THIS one.
  return modelId.startsWith("anthropic/")
    ? anthropic(modelId.slice("anthropic/".length), { cache: true })
    : withDirectCredentialCheck(openai(modelId.replace(/^openai\//, "")), modelId);
}

/** Parse a numeric flag within a range, turning an ArgError into a clean CLI exit. */
function numFlag(value: string | boolean | undefined, name: string, fallback: number, range?: NumberRange): number {
  try {
    return numberFlag(value, name, fallback, range);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

function fail(message: string): never {
  process.stderr.write(`${red("error:")} ${message}\n`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// join — one command on a fresh box
//
// The reasoning about credentials, join tokens and what a stolen one gets you
// is the PRE-DECIDED block at the top of src/join.ts. This is the plumbing:
// read the bundle, plan, verify, write, start.
// ---------------------------------------------------------------------------

/** Where join writes the worker's environment. Mode 0600, never in the repo. */
function joinEnvPath(): string {
  return join(homedir(), ".config", "teploy-ship", "worker.env");
}

async function joinCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest, COMMAND_FLAGS.join);
  const controller = args.positional[0];
  if (controller === undefined) {
    fail("join needs the controller's dashboard URL: teploy-ship join http://<controller>:7460 --secrets ship.env");
  }
  const secretsPath = (args.flags.secrets as string) ?? process.env.SHIP_SECRETS_FILE;
  if (secretsPath === undefined) {
    fail(
      "join needs the secrets bundle: --secrets <file>\n" +
        "  Export one from the box you are joining to:\n" +
        "    ./install.sh --export-secrets ship.env --host <controller-ip> --user <u> <name>\n" +
        "  join never fetches credentials over the network — see the PRE-DECIDED block in src/join.ts.",
    );
  }
  let bundleText: string;
  try {
    bundleText = readFileSync(secretsPath, "utf8");
  } catch (error) {
    fail(`cannot read ${secretsPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const storeFlag = args.flags.store as string | undefined;
  if (storeFlag !== undefined && storeFlag !== "postgres" && storeFlag !== "nucleus") {
    fail(`unknown --store: ${storeFlag} (a worker needs postgres or nucleus)`);
  }
  const plan = planJoin({
    controller,
    bundle: parseEnvFile(bundleText),
    ...(storeFlag !== undefined ? { store: storeFlag } : {}),
    ...(args.flags.sandbox !== undefined ? { addSandbox: args.flags.sandbox as string } : {}),
    overrides: {
      ...(args.flags["nucleus-url"] !== undefined ? { NUCLEUS_URL: args.flags["nucleus-url"] as string } : {}),
      ...(args.flags["sandbox-token"] !== undefined ? { SHIP_SANDBOX_TOKEN: args.flags["sandbox-token"] as string } : {}),
      ...(args.flags["sandbox-image"] !== undefined ? { SHIP_SANDBOX_IMAGE: args.flags["sandbox-image"] as string } : {}),
      ...(args.flags["git-token"] !== undefined ? { SHIP_GIT_TOKEN: args.flags["git-token"] as string } : {}),
      ...(args.flags["github-token"] !== undefined ? { SHIP_GITHUB_TOKEN: args.flags["github-token"] as string } : {}),
      ...(args.flags.model !== undefined ? { SHIP_MODEL: args.flags.model as string } : {}),
      ...(args.flags.allow !== undefined ? { SHIP_REPO_ALLOWLIST: args.flags.allow as string } : {}),
    },
  });
  // --token wins over the bundle's SHIP_WEB_TOKEN: an operator handed a token
  // out of band should not have to edit the file.
  if (args.flags.token !== undefined) plan.webToken = args.flags.token as string;

  process.stderr.write(`\n${bold("joining")} ${plan.controller}\n`);
  for (const note of plan.notes) process.stderr.write(`  ${dim(note)}\n`);
  process.stderr.write(`\n${bold("verifying")}\n`);

  // The co-location probe wants a live sandbox on the host the sandboxes run
  // on. join has no executor yet, so it builds a throwaway provider from the
  // planned config — the check that matters most is the one most likely to be
  // skipped, and skipping it here means discovering the refusal when the worker
  // exits 3 during startup instead.
  let sandboxProbe: import("./colocation.js").SandboxProbe | undefined;
  const probeUrl = plan.sandboxUrls[0];
  if (probeUrl !== undefined && (plan.env.SHIP_SANDBOX_TOKEN ?? "") !== "") {
    const provider = sandboxProvider({
      baseURL: probeUrl,
      token: plan.env.SHIP_SANDBOX_TOKEN!,
      image: plan.env.SHIP_SANDBOX_IMAGE ?? "python:3.12-slim",
      network: parseNetworkTier(plan.env.SHIP_SANDBOX_NETWORK) ?? DEFAULT_NETWORK_TIER,
      ttlSec: 600,
    });
    sandboxProbe = async (command: string) => {
      const created = await provider.create();
      try {
        const result = await provider.attach(created.handle).exec(command, { timeoutMs: 20_000 });
        return { exitCode: result.exitCode, stdout: result.stdout };
      } finally {
        await provider.destroy?.(created.handle).catch(() => {});
      }
    };
  }

  const checks = await runJoinChecks({
    plan,
    fetch: globalThis.fetch,
    pingStore: async (url) => {
      // A real connection and a real round trip. Nothing schema-shaped: join
      // must never migrate a store it is only asking about. version() is what
      // tells PostgreSQL from Nucleus when --store was not stated.
      //
      // The store password rides PGPASSWORD (the DSN stays password-free, as
      // in teploy.example.yml), and the bundle is a file, not this process's
      // environment — so ask with exactly the password the worker will have,
      // neither the bundle-less shell's nor none at all.
      const saved = process.env.PGPASSWORD;
      if (plan.env.PGPASSWORD !== undefined) process.env.PGPASSWORD = plan.env.PGPASSWORD;
      else delete process.env.PGPASSWORD;
      const { NucleusPgwire } = await import("./nucleus-pgwire.js");
      const db = new NucleusPgwire(url, `join-${hostname()}-${process.pid}`);
      try {
        const rows = await db.query("SELECT version() AS version");
        const version = rows[0]?.version;
        return typeof version === "string" ? version : undefined;
      } finally {
        await db.close().catch(() => {});
        if (saved !== undefined) process.env.PGPASSWORD = saved;
        else delete process.env.PGPASSWORD;
      }
    },
    ...(sandboxProbe !== undefined ? { sandboxProbe } : {}),
  });

  process.stderr.write(`${formatChecks(checks)}\n\n`);
  if (args.flags.json === true) {
    process.stdout.write(`${JSON.stringify({ controller: plan.controller, ready: joinReady(checks), checks }, null, 2)}\n`);
  }
  if (!joinReady(checks)) {
    const failed = checks.filter((c) => c.status === "fail").map((c) => c.name);
    process.stderr.write(
      `${red("not joined")} — ${failed.length} check(s) failed: ${failed.join(", ")}\n` +
        `${dim("Nothing was written and no worker was started. Fix the above and run join again.")}\n`,
    );
    process.exit(1);
  }

  const path = joinEnvPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    renderEnvFile(plan.env, [
      `Teploy Ship worker environment, written by \`teploy-ship join ${plan.controller}\``,
      `on ${new Date().toISOString()}. REAL VALUES — mode 0600, never commit this.`,
      `Every setting below was verified reachable from this box before it was written.`,
    ]),
    { mode: 0o600 },
  );
  process.stderr.write(`${green("verified")} — wrote ${path}\n${dim(summarisePlan(plan))}\n\n`);

  // The store check settles plan.store or the join fails, so this is set.
  const store = plan.store ?? "postgres";
  if (args.flags.start !== true) {
    process.stderr.write(
      `${bold("start the worker")}\n` +
        `  set -a; . ${path}; set +a; teploy-ship worker --store ${store}\n\n` +
        `${bold("or make it resident")} (systemd, so it survives a reboot)\n` +
        `  sudo tee /etc/systemd/system/teploy-ship-worker.service <<'UNIT'\n` +
        `  [Unit]\n  Description=Teploy Ship worker\n  After=network-online.target\n\n` +
        `  [Service]\n  EnvironmentFile=${path}\n  ExecStart=${process.argv[1] ?? "teploy-ship"} worker --store ${store}\n` +
        `  Restart=always\n  RestartSec=5\n\n  [Install]\n  WantedBy=multi-user.target\n  UNIT\n` +
        `  sudo systemctl enable --now teploy-ship-worker\n\n` +
        `${dim("or re-run with --start to run it in the foreground now.")}\n`,
    );
    process.exit(0);
  }

  process.stderr.write(`${bold("starting the worker")}\n\n`);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "worker", "--store", store], {
    stdio: "inherit",
    env: { ...process.env, ...plan.env },
  });
  child.on("exit", (code) => process.exit(code ?? 1));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => child.kill(signal));
  }
}


// ---------------------------------------------------------------------------
// live run
// ---------------------------------------------------------------------------

async function runCommand(rest: string[]): Promise<void> {
  const config = loadConfig();
  const args = parseArgs(rest);
  const task = args.positional[0];
  if (task === undefined || task === "") fail('a task is required: teploy-ship run "fix the failing test"');

  if (args.flags.durable === true) {
    await startDurable(task, args, config);
    return;
  }

  const modelId = routedModelId(args.flags.model, process.env, config.model, activeRouting());
  const model = resolveModel(modelId);
  const { executor, workdir } = await makeExecutor(args, config);

  const abort = new AbortController();
  process.on("SIGINT", () => {
    process.stderr.write(`\n${yellow("interrupting after the current action…")}\n`);
    abort.abort();
  });

  const interactive = process.stdin.isTTY === true && args.flags.yes !== true && args.flags.headless !== true;
  // try/finally, not a trailing statement: an error anywhere in the run used
  // to skip destroy() entirely, leaking a sandbox container (until its TTL) or
  // a local workspace directory (forever).
  let result;
  try {
    result = await runAgent({
      model,
      executor,
      task,
      workdir,
      maxSteps: numFlag(args.flags["max-steps"], "max-steps", 20, { min: 1, max: 500, integer: true }),
      approveAction: defaultApprovalPolicy,
      onApprovalRequest: interactive ? (action) => promptApproval(action) : () => args.flags.yes === true,
      onEvent: args.flags.json === true ? undefined : renderEvent,
      abortSignal: abort.signal,
      critic: args.flags.critic === true,
      finishWhenSettled: args.flags.settle === true,
    });
  } finally {
    await executor.destroy().catch(() => {});
  }
  if (args.flags.json === true) {
    process.stdout.write(JSON.stringify({ status: result.status, summary: result.summary, steps: result.steps.length, usage: result.usage, costUSD: costUSD(modelId, result.usage) }, null, 2) + "\n");
  } else {
    // "settled" is neither a success nor a failure: work is in the tree and
    // the agent stopped changing it, but it never said it was done. The exit
    // code stays 1 (only "finished" is a clean finish) — the colour is what
    // tells a human it is worth looking at rather than worth rerunning.
    const mark =
      result.status === "finished" ? green(result.status) : result.status === "settled" ? yellow(result.status) : red(result.status);
    process.stderr.write(`\n${mark} — ${result.summary}\n${dim(usageLine(modelId, result.usage))}\n`);
  }
  process.exit(result.status === "finished" ? 0 : 1);
}

interface SandboxSettings {
  /**
   * One daemon URL, or several separated by commas or whitespace (B2). A list
   * of one behaves exactly as a single URL always did; adding a host to the
   * list is the whole of "add a box".
   */
  url: string;
  token: string;
  image: string;
  network: NetworkTier;
  /** Container TTL requested from the daemon, seconds. */
  ttlSec: number;
}

/**
 * How long a run's sandbox may live before the daemon's reaper takes it,
 * SHIP_SANDBOX_TTL_SEC, default 2 h. Ship never asked for a TTL before, so
 * every run got the daemon's 30-minute default — and on 2026-08-25 four runs
 * on large repositories were reaped before their first exec (their index step
 * was still embedding), surfacing as `turn-0-exec: run not found`. Two hours
 * covers a 40-turn run with the suite; the run's own caps still end it, the
 * TTL is only the backstop for a worker that died mid-run. Floor 600 s.
 */
export function resolveSandboxTtlSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SHIP_SANDBOX_TTL_SEC;
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(n)) return 7200;
  return Math.max(600, Math.trunc(n));
}

/**
 * Sandbox executor settings, resolved flags > env > config file. A
 * teploy-deployed worker has no config file, so the SHIP_SANDBOX_* env vars
 * are the only way to point it at a sandbox daemon. Returns undefined when
 * no sandbox is configured (the caller falls back to a LocalExecutor).
 */
function resolveSandbox(args: ReturnType<typeof parseArgs>, config: Config): SandboxSettings | undefined {
  const url = (args.flags.sandbox as string) ?? process.env.SHIP_SANDBOX_URL ?? config.sandboxUrl;
  if (url === undefined || url === "") return undefined;
  const token = (args.flags["sandbox-token"] as string) ?? process.env.SHIP_SANDBOX_TOKEN ?? config.sandboxToken;
  if (token === undefined || token === "") {
    fail(
      "a sandbox URL is set but no token — use --sandbox-token, SHIP_SANDBOX_TOKEN, or sandboxToken in config " +
        "(or unset SHIP_SANDBOX_URL to run without a sandbox). A deployed worker exits here and docker restarts it, " +
        "so runs stay queued until this is fixed — see docs/TROUBLESHOOTING.md",
    );
  }
  const image = (args.flags["sandbox-image"] as string) ?? process.env.SHIP_SANDBOX_IMAGE ?? config.sandboxImage ?? "python:3.12-slim";
  // Validated, not cast: an unrecognised value used to reach the sandbox
  // daemon as-is and be interpreted by it however it saw fit.
  //
  // Unset falls to DEFAULT_NETWORK_TIER (`allowlist`), NOT to the daemon's
  // `none`. Inheriting `none` is the first-run cliff this replaced: a sandbox
  // with no network cannot `git clone`, `setupRepo` clones inside the
  // container, so an install where nobody set SHIP_SANDBOX_NETWORK could run
  // no repo task at all and looked broken rather than closed. egress.ts states
  // the whole argument, including why the answer is not `open`.
  const raw = (args.flags["sandbox-network"] as string) ?? process.env.SHIP_SANDBOX_NETWORK ?? config.sandboxNetwork;
  const network = resolveNetworkTier(args.flags["sandbox-network"] as string, process.env.SHIP_SANDBOX_NETWORK, config.sandboxNetwork);
  if (network === null) fail(`--sandbox-network must be ${NETWORK_TIER_HELP}, got: ${String(raw)}`);
  return { url, token, image, network, ttlSec: resolveSandboxTtlSec() };
}

/**
 * Warn — loudly — that this worker cannot run externally-sourced tasks.
 *
 * Deliberately a warning and not a refusal to start. The approval policy is a
 * set of command regexes: useful as a prompt, not a boundary (the same effects
 * are one `node -e`, `nc`, or `find -delete` away, and the agent writes the
 * commands), so untrusted work genuinely does need isolation. But a worker that
 * refuses to BOOT teaches its operator to reach for the override, after which
 * everything runs unsandboxed forever — the enforcement has to sit on the
 * dangerous run, not on the process. It does: see durable.ts. This exists so
 * nobody discovers the situation from a failed run alone.
 */
function warnIfUnsandboxed(sandboxConfigured: boolean, env: NodeJS.ProcessEnv = process.env): void {
  if (sandboxConfigured) return;
  const override = (env.SHIP_ALLOW_UNSANDBOXED_INTAKE ?? "").toLowerCase();
  if (override === "1" || override === "true" || override === "yes") {
    process.stderr.write(
      `${yellow("warning:")} no sandbox configured and SHIP_ALLOW_UNSANDBOXED_INTAKE is set — agent commands from ` +
        `webhooks and chat will run directly on this host.\n`,
    );
    return;
  }
  process.stderr.write(
    `${yellow("warning:")} no sandbox configured. Runs you launch yourself work normally; tasks that arrive from a ` +
      `webhook, Slack, or an issue will be REFUSED, because their commands would run on this host.\n` +
      `  fix: set SHIP_SANDBOX_URL + SHIP_SANDBOX_TOKEN (see docs/DEPLOY.md)\n`,
  );
}

/**
 * Without a sandbox, run workspaces live under the state directory — so a
 * worker that cannot write it fails every run at its first step. teploy
 * bind-mounts `ship-data` from a host directory it creates root-owned while
 * the image runs as uid 1000; the 2026-09-24 fresh-machine rerun hit exactly
 * that. Said at boot, with the fix, rather than discovered per run.
 */
function warnIfStateUnwritable(): void {
  const dir = join(stateDir(), "workspaces");
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    process.stderr.write(
      `${yellow("warning:")} cannot write ${dir} (${error instanceof Error ? error.message : String(error)}) — every run will fail ` +
        `at its first step. This process runs as uid ${process.getuid?.() ?? "?"}; on a teploy deploy, ` +
        `\`chown 1000:1000 /deployments/ship/volumes/ship-data\` on the server (install.sh does it).\n`,
    );
  }
}

async function makeExecutor(
  args: ReturnType<typeof parseArgs>,
  config: Config,
): Promise<{ executor: AgentExecutor; workdir: string }> {
  const sandbox = resolveSandbox(args, config);
  if (sandbox !== undefined) {
    const executor = await SandboxExecutor.start({
      baseURL: sandbox.url,
      token: sandbox.token,
      // `network` is a tier here and the wire spelling there (egress.ts), and
      // the SDK's type predates `open` — the cast is exactly that gap.
      create: { image: sandbox.image, network: wireNetwork(sandbox.network) } as { image: string; network: "none" | "egress" },
    });
    return { executor, workdir: "/work" };
  }
  const workdir = join(stateDir(), "workspaces", `live-${Date.now()}`);
  mkdirSync(workdir, { recursive: true });
  process.stderr.write(dim(`workspace: ${workdir}\n`));
  return { executor: new LocalExecutor({ root: workdir, envDenylist: secretEnvNames() }), workdir };
}

// ---------------------------------------------------------------------------
// fix: issue in, PR out
// ---------------------------------------------------------------------------

async function fixCommand(rest: string[]): Promise<void> {
  const config = loadConfig();
  const args = parseArgs(rest);
  const task = args.positional[0];
  if (task === undefined || task === "") fail('a task is required: teploy-ship fix --repo <url> "make the failing test pass"');
  const repoUrl = args.flags.repo as string | undefined;
  if (repoUrl === undefined) fail("--repo <url> is required");

  // An operator typed this URL, so it is allowed when no allowlist is set —
  // but when one IS set it binds here too, and credentialFor refuses to hand a
  // token to an origin outside it either way.
  const repoPolicy: RepoPolicyConfig = {
    ...policyFromEnv(),
    ...(config.gitToken !== undefined ? { gitToken: config.gitToken } : {}),
    ...(config.githubToken !== undefined ? { githubToken: config.githubToken } : {}),
    ...(typeof args.flags["git-token"] === "string" ? { gitToken: args.flags["git-token"] } : {}),
  };
  let ref: RepoRef;
  let token: string;
  try {
    ref = assertRepoAllowed(repoUrl, { trust: "operator", config: repoPolicy });
    token = credentialFor(ref, repoPolicy);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  if (token === "") fail("a git token is required: --git-token, SHIP_GIT_TOKEN, SHIP_GIT_TOKENS, or gitToken in config");
  const runId = `run-${randomUUID().slice(0, 8)}`;
  const modelId = routedModelId(args.flags.model, process.env, config.model, activeRouting());
  const model = resolveModel(modelId);
  const { executor } = await makeExecutor(args, config);

  // Everything below runs under a cleanup guard; see the finally at the end.
  let cleanupDone = false;
  const cleanup = async (): Promise<void> => {
    if (cleanupDone) return;
    cleanupDone = true;
    await runtimeRef?.close().catch(() => {});
    await executor.destroy().catch(() => {});
  };
  let runtimeRef: ShipRuntime | undefined;
  try {
  process.stderr.write(dim(`cloning ${ref.owner}/${ref.repo}…\n`));
  const checkout = await recordBaseSha(executor, ref, token, await setupRepo(executor, { ref, token, runId }));
  process.stderr.write(dim(`on ${checkout.branch} (from ${checkout.base})\n`));

  const runtime = await makeRuntime(args, config);
  // Same origin-scoped key the durable path uses, so a repo's history is
  // one history whichever surface produced it.
  const repoKey = repoKeyOf(repoUrl, 2);
  const context = await loadRepoContext(executor, { repo: repoKey, memory: runtime.memory });
  if (context !== "") process.stderr.write(dim("injecting repo playbook/history\n"));

  const interactive = process.stdin.isTTY === true && args.flags.yes !== true && args.flags.headless !== true;
  const result = await runAgent({
    model,
    executor,
    task: fixPrompt({ task, branch: checkout.branch, base: (args.flags.base as string) ?? checkout.base, context }),
    workdir: ".",
    maxSteps: numFlag(args.flags["max-steps"], "max-steps", 30, { min: 1, max: 500, integer: true }),
    approveAction: defaultApprovalPolicy,
    onApprovalRequest: interactive ? (action) => promptApproval(action) : () => args.flags.yes === true,
    onEvent: args.flags.json === true ? undefined : renderEvent,
    critic: args.flags.critic === true,
    finishWhenSettled: args.flags.settle === true,
  });

  // Run the suite BEFORE the push, for the same reason the worker does: a
  // reviewer reading "tests passed" wants it to mean the code in the pull
  // request, not the code as it was two steps earlier.
  const evidence: Evidence = {};
  const testTarget = args.flags.tests === true || !envAskedOff("SHIP_TESTS") ? testTargetFromEnv() : undefined;
  if (testTarget !== undefined) {
    process.stderr.write(dim(`running ${testTarget.command}…\n`));
    evidence.tests = await runTests(executor, testTarget);
  }

  // The deliverable is the tree, whatever the agent believes happened —
  // push any non-empty diff even off a max-steps exit (SWE-bench lesson:
  // real fixes die in runs that never got to say "finish").
  const pushed = await commitAndPush(executor, {
    ref,
    token,
    checkout,
    message: `${task.slice(0, 68)}\n\nTeploy Ship ${runId}\n${result.summary.slice(0, 400)}`,
  });
  if (pushed.kind === "refused") {
    await cleanup();
    process.stderr.write(`${red("not published")} — ${refusalMessage(pushed.screen)}\n`);
    process.exit(1);
  }
  if (pushed.kind === "empty") {
    await runtime.memory.record({ repo: repoKey, note: runNote({ task, summary: result.summary }), runId }).catch(() => {});
    await cleanup();
    process.stderr.write(`${red("no changes")} — the run produced an empty diff (status: ${result.status}).\n`);
    process.exit(1);
  }

  // A live `fix` run that ran out of steps carries the same "partial work"
  // risk as the durable path, so it publishes the same way: as a draft.
  const incomplete = result.status !== "finished";
  const pr = await openPullRequest({
    ref,
    token,
    head: checkout.branch,
    base: (args.flags.base as string) ?? checkout.base,
    draft: incomplete,
    title: incomplete
      ? `[incomplete] ${task.length > 60 ? `${task.slice(0, 60)}…` : task}`
      : task.length > 72
        ? `${task.slice(0, 72)}…`
        : task,
    body: `${result.summary}\n\n---\nTask: ${task}\nRun: ${runId} · ${result.steps.length} steps · agent status: ${result.status}\nGenerated by Teploy Ship.`,
  });
  await attachEvidence({ ref, token, pr: pr.number, branch: checkout.branch, runId, evidence, args, repoUrl });
  await runtime.memory.record({ repo: repoKey, note: runNote({ task, summary: result.summary, pr: pr.url }), runId }).catch(() => {});
  await cleanup();
  if (args.flags.json === true) {
    process.stdout.write(JSON.stringify({ status: result.status, pr: pr.url, number: pr.number, sha: pushed.sha, runId, usage: result.usage, costUSD: costUSD(modelId, result.usage) }, null, 2) + "\n");
  } else {
    process.stderr.write(`\n${green("PR opened")} — ${bold(pr.url)}\n${dim(usageLine(modelId, result.usage))}\n`);
  }
  process.exit(0);
  } finally {
    // Reached on any error path; the success paths above already ran it.
    await cleanup();
  }
}

// ---------------------------------------------------------------------------
// durable runs
// ---------------------------------------------------------------------------

/** flags > env > config: pick where durable runs live. */
/** A positive finite number from the environment, else undefined. */
function envNum(name: string): number | undefined {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

async function makeRuntime(args: ReturnType<typeof parseArgs>, config: Config): Promise<ShipRuntime> {
  const storeKind = (args.flags.store as string) ?? config.store ?? "file";
  if (storeKind === "file") return fileRuntime();
  // "postgres" is the same shared-store runtime over a real Postgres —
  // NucleusPgwire speaks the wire protocol either way; only the KV and
  // stream surfaces differ (SQL tables instead of engine built-ins).
  if (storeKind !== "nucleus" && storeKind !== "postgres") {
    fail(`unknown --store: ${storeKind} (expected file, nucleus, or postgres)`);
  }
  const url = (args.flags["nucleus-url"] as string) ?? process.env.NUCLEUS_URL ?? config.nucleusUrl;
  if (url === undefined || url === "") {
    fail(`--store ${storeKind} needs --nucleus-url, NUCLEUS_URL, or nucleusUrl in config`);
  }
  return nucleusRuntime(url, `cli-${hostname()}-${process.pid}`, { dialect: storeKind === "postgres" ? "postgres" : "nucleus" });
}

function durableProvider(args: ReturnType<typeof parseArgs>, config: Config): ExecutorProvider {
  const sandbox = resolveSandbox(args, config);
  if (sandbox !== undefined) {
    // B2: SHIP_SANDBOX_URL may name SEVERAL daemons. Runs are bound by model
    // latency rather than by the box (docs/capacity.md: 57 s median execution
    // at both 2 and 4 in flight), so throughput comes from more places to put a
    // container, not more processes to drive them — and one worker driving N
    // daemons opens no new network surface and leaves the exactly-once claim
    // exactly where it is. A list of one behaves precisely as before.
    const urls = parseSandboxUrls(sandbox.url);
    const build = (baseURL: string): ExecutorProvider =>
      sandboxProvider({
        baseURL,
        token: sandbox.token,
        image: sandbox.image,
        network: sandbox.network,
        ttlSec: sandbox.ttlSec,
        // A streamed exec can be silent for longer than Node's fetch will
        // wait (http-dispatcher.ts); the daemon and client deadlines bind.
        fetch: longRequestFetch,
      });
    if (urls.length <= 1) return build(urls[0] ?? sandbox.url);
    // S26 shadow: undefined (and so absent below) unless SHIP_PLACEMENT=shadow.
    const placementShadow = placementShadowFromEnv(process.env, (line) => process.stderr.write(`${line}\n`));
    return new SandboxPool({
      hosts: urls.map((url) => ({ url, provider: build(url) })),
      log: (line) => process.stderr.write(`${line}\n`),
      ...(placementShadow !== undefined ? { placementShadow } : {}),
    });
  }
  // Local durable runs: a persistent per-run workspace under the state
  // dir. It survives parks trivially (no TTL), so snapshot support is
  // unnecessary here — that's the sandbox path's concern.
  //
  // isolated is FALSE and that is not a formality: it is what stops an
  // externally-sourced task from executing on this host.
  return {
    isolated: false,
    async create() {
      const dir = join(stateDir(), "workspaces", `run-${randomUUID().slice(0, 8)}`);
      mkdirSync(dir, { recursive: true });
      return { handle: dir };
    },
    attach(handle: string) {
      // Secret scoping: the worker's own tokens never reach agent commands.
      return new LocalExecutor({ root: handle, envDenylist: secretEnvNames() });
    },
  };
}

/**
 * The Nucleus code index, when this executor can do real work with it:
 * a nucleus runtime + an embedding model (SHIP_EMBED_MODEL, served from
 * SHIP_EMBED_URL — any OpenAI-compatible /v1/embeddings endpoint — with
 * SHIP_EMBED_KEY, falling back to the gateway key). Absent config just
 * means repo-index records "disabled" and ```search points at grep.
 */
function resolveCodeSearch(runtime: ShipRuntime): CodeSearch | undefined {
  const modelId = process.env.SHIP_EMBED_MODEL;
  if (modelId === undefined || modelId === "" || runtime.kind === "file") return undefined;
  const baseURL = process.env.SHIP_EMBED_URL ?? process.env.AI_GATEWAY_URL;
  const apiKey = process.env.SHIP_EMBED_KEY ?? process.env.AI_GATEWAY_KEY ?? process.env.OPENAI_API_KEY;
  const provider = createOpenAI({
    provider: "embeddings",
    ...(baseURL !== undefined && baseURL !== "" ? { baseURL } : {}),
    ...(apiKey !== undefined && apiKey !== "" ? { apiKey } : {}),
  });
  return new NucleusCodeIndex((runtime as NucleusShipRuntime).db, provider.embedding(modelId));
}

async function executePass(
  runtime: ShipRuntime,
  runId: string,
  task: string,
  args: ReturnType<typeof parseArgs>,
  config: Config,
  opts?: { plan?: boolean; critic?: boolean; settle?: boolean },
): Promise<RunOutcome | null> {
  const modelId = routedModelId(args.flags.model, process.env, config.model, activeRouting());
  const usingSandbox = resolveSandbox(args, config) !== undefined;
  const provider = durableProvider(args, config);
  const wf = durableAgent({
    model: resolveModel(modelId),
    // Rate-limit parks narrate to the operator's terminal (rate-limit-park.ts).
    log: (line) => process.stderr.write(`${dim(line)}\n`),
    // Image looks route through the same resolution path (the model id comes
    // from the run input; an input that never admitted one never asks).
    lookImageModel: resolveModel,
    // A run whose input names its own model (DT1: a delegate target) resolves
    // it the same way; the id comes from the recorded input.
    modelFor: resolveModel,
    executor: provider,
    projects: runtime.projects,
    artifacts: runtime.artifacts,
    loadEvents: (id) => runtime.store.load(id),
    // Same rule as the worker: the provider's isolation flag decides the gate.
    approveAction: resolveApprovalPolicy({ sandboxed: provider.isolated === true }),
    // Local workspaces root every path at the run's own dir, so "." is
    // the honest working directory to show the agent.
    workdir: usingSandbox ? "/work" : ".",
    steer: runtime.steer,
    live: runtime.live,
    ...(envNum("SHIP_MAX_OUTPUT_TOKENS") !== undefined ? { maxOutputTokens: envNum("SHIP_MAX_OUTPUT_TOKENS")! } : {}),
    // H2: same wiring as the worker — an input that references sealed
    // credentials unseals them at exec time; one that does not is untouched.
    harnesses: externalAdapters({ steer: runtime.steer, credentials: harnessCredentialResolver(runtime.harnessCredentials) }),
    ...((): { codeSearch?: CodeSearch } => {
      const codeSearch = resolveCodeSearch(runtime);
      return codeSearch !== undefined ? { codeSearch } : {};
    })(),
  });
  // Input only matters on a fresh log (resume replays the recorded input).
  const outcome = await runtime.execute(wf, runId, {
    task,
    steer: true,
    ask: true,
    index: true,
    guard: true,
    ...(opts?.plan === true ? { plan: true } : {}),
    ...(opts?.critic === true ? { critic: true } : {}),
    ...durableRecoveryInput(opts),
    // Same materialisation enqueueRun does (runtime.ts): the rate-limit park
    // ceiling is a fact of the run input, so a resumed CLI run replays the
    // parks its log records whatever this shell's env says later.
    ...rateLimitParkInput(),
  });
  if (outcome === null) return null; // another executor holds the lease
  const previous = await runtime.loadMeta(runId);
  await runtime.saveMeta({
    runId,
    task,
    model: modelId,
    status: outcome.status,
    ...(outcome.eventName !== undefined ? { eventName: outcome.eventName } : {}),
    createdAt: previous?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  return outcome;
}

function reportOutcome(runId: string, outcome: RunOutcome | null): void {
  if (outcome === null) {
    process.stderr.write(
      `${yellow("handed off")} — another executor (a worker?) holds this run; it continues there.\n  watch: ${bold("teploy-ship runs")}\n`,
    );
    return;
  }
  switch (outcome.status) {
    case "completed":
      process.stderr.write(`${green("completed")} — ${JSON.stringify(outcome.output)}\n`);
      break;
    case "waiting":
      process.stderr.write(
        `${yellow("parked")} — waiting for approval.\n  approve: ${bold(`teploy-ship approve ${runId}`)}\n  deny:    ${bold(`teploy-ship deny ${runId} [reason]`)}\n`,
      );
      break;
    case "cancelled":
      process.stderr.write(`${yellow("cancelled")}${outcome.error?.detail !== undefined ? ` — ${outcome.error.detail}` : ""}\n`);
      break;
    case "sleeping":
    case "retrying":
      // A provider rate-limit park (rate-limit-park.ts). The process exits
      // here; resume re-runs the pass when the wake comes due —
      // `teploy-ship runs` watches it, and a resident worker drives the wake
      // itself.
      process.stderr.write(
        `${yellow(outcome.status)} — waiting out a provider rate limit${outcome.wakeAt !== undefined ? ` until ${outcome.wakeAt}` : ""}.\n  watch: ${bold(`teploy-ship runs`)}\n`,
      );
      break;
    case "failed":
      process.stderr.write(`${red("failed")} — ${outcome.error?.detail ?? ""}\n`);
      break;
    default:
      process.stderr.write(`${outcome.status}\n`);
  }
}

async function startDurable(task: string, args: ReturnType<typeof parseArgs>, config: Config): Promise<void> {
  const runtime = await makeRuntime(args, config);
  const runId = `run-${randomUUID().slice(0, 8)}`;
  process.stderr.write(`${dim(`durable run ${runId}`)}\n`);
  const outcome = await executePass(runtime, runId, task, args, config, {
    ...(args.flags.plan === true ? { plan: true } : {}),
    ...(args.flags.critic === true ? { critic: true } : {}),
    ...(args.flags.settle === true ? { settle: true } : {}),
  });
  reportOutcome(runId, outcome);
  await runtime.close();
  process.exit(outcome?.status === "failed" ? 1 : 0);
}

async function resumeCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest);
  const config = loadConfig();
  const runId = args.positional[0];
  if (runId === undefined) fail("usage: teploy-ship resume <run-id>");
  const runtime = await makeRuntime(args, config);
  const meta = await runtime.loadMeta(runId);
  if (meta === null) fail(`unknown run: ${runId}`);
  // `resume` is advertised as "continue a durable run (after a crash or park)",
  // and after a PARK that is exactly what it does. After a FAILURE it is a
  // no-op, because `run-failed` is a terminal event in the log and the engine
  // replays straight back to it.
  //
  // PRE-DECIDED (2026-08-26): say so, rather than build retry-from-step-N.
  // Making a failed run resumable means teaching the workflow engine to
  // reopen a terminal log, which is a change to @neutron-build/workflow — and
  // the standing rule here is that Neutron changes are made upstream as a
  // standalone piece of work, never as a side effect of a Teploy session. The
  // substantive half of "stop losing work" is done in durable.ts instead: a
  // run that throws now publishes the tree it had already produced, and the
  // steps that talk to the forge retry rather than failing the run outright.
  // Reverses when the engine gains a reopen primitive.
  if (meta.status === "failed") {
    await runtime.close();
    process.stderr.write(
      `${yellow("cannot resume")} ${bold(runId)} — it FAILED, and a failed run's log is closed.
` +
        `${dim("Its work is not lost: a run that fails after making changes publishes them as an incomplete pull request.")}
` +
        `${dim("Read what happened, then re-enqueue the task:")}
` +
        `  teploy-ship explain ${runId}
`,
    );
    process.exit(1);
  }
  const outcome = await executePass(runtime, runId, meta.task, args, config);
  reportOutcome(runId, outcome);
  await runtime.close();
  process.exit(outcome?.status === "failed" ? 1 : 0);
}

/**
 * Answer an ```ask park. The same claim-then-deliver path as approve/deny
 * — a question is a park like any other — with the text delivered as the
 * answer rather than as a reason.
 */
async function answerCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest);
  const config = loadConfig();
  const runId = args.positional[0];
  const answer = args.positional.slice(1).join(" ").trim();
  if (runId === undefined || answer === "") fail('usage: teploy-ship answer <run-id> "<text>"');
  const runtime = await makeRuntime(args, config);
  const meta = await runtime.loadMeta(runId);
  if (meta === null) fail(`unknown run: ${runId}`);
  if (meta.eventName === undefined) fail(`run ${runId} is not waiting (status: ${meta.status})`);
  if (!isAskEvent(meta.eventName)) {
    await runtime.close();
    fail(`run ${runId} is parked on ${meta.eventName}, which is a decision, not a question — use approve or deny`);
  }
  const eventName = meta.eventName;
  if (!(await runtime.claimDecision(runId, eventName))) {
    await runtime.close();
    fail(`run ${runId} is no longer waiting on ${eventName} — someone answered first. Check: teploy-ship runs`);
  }
  try {
    await deliverEvent(runtime.store, runId, eventName, { approved: true, answer, by: cliActor().id });
  } catch (error) {
    await runtime.releaseDecision(runId, eventName).catch(() => {});
    throw error;
  }
  await runtime.markWake?.(runId);
  await runtime.close();
  process.stdout.write(`${green("answered")} ${runId} — the run continues on its next tick.\n`);
}

async function decideCommand(rest: string[], approved: boolean): Promise<void> {
  const args = parseArgs(rest);
  const config = loadConfig();
  const runId = args.positional[0];
  if (runId === undefined) fail(`usage: teploy-ship ${approved ? "approve" : "deny"} <run-id>`);
  const runtime = await makeRuntime(args, config);
  const meta = await runtime.loadMeta(runId);
  if (meta === null) fail(`unknown run: ${runId}`);
  if (meta.eventName === undefined) fail(`run ${runId} is not waiting for approval (status: ${meta.status})`);
  // An upgrade hold reuses the park state, so it reaches this command. Deciding
  // it would claim the marker rollback-release needs and deliver an event into
  // the log the hold exists to protect — the two honest exits are resume-after-
  // rollback and cancel. Refused BEFORE the claim, so nothing is touched.
  if (meta.eventName === UPGRADE_HOLD_EVENT) {
    await runtime.close();
    fail(upgradeHoldRefusal(runId));
  }

  const reason = args.positional[1];
  // Claim the park before delivering: another operator (or the dashboard) may
  // be answering the same one, and two decisions reaching one run is worse
  // than being told to look again.
  const eventName = meta.eventName;
  if (!(await runtime.claimDecision(runId, eventName))) {
    await runtime.close();
    fail(`run ${runId} is no longer waiting on ${eventName} — someone decided it first. Check: teploy-ship runs`);
  }
  try {
    await deliverEvent(runtime.store, runId, eventName, {
      approved,
      ...(reason !== undefined ? { reason } : {}),
      // Who unblocked it. Approving is remote code execution and spend.
      by: cliActor().id,
    });
  } catch (error) {
    await runtime.releaseDecision(runId, eventName).catch(() => {});
    throw error;
  }
  // Flag the run due so a resident worker can take it; racing is safe —
  // whoever wins the lease continues, the other reports the handoff.
  await runtime.markWake?.(runId);
  if (args.flags.handoff === true) {
    if (runtime.kind === "file") fail("--handoff needs a shared store (a worker must see the run)");
    process.stderr.write(
      `${approved ? green("approved") : red("denied")} — handed to workers.\n  watch: ${bold(`teploy-ship runs --store ${runtime.kind}`)}\n`,
    );
    await runtime.close();
    process.exit(0);
  }
  process.stderr.write(`${approved ? green("approved") : red("denied")} — continuing run…\n`);
  const outcome = await executePass(runtime, runId, meta.task, args, config);
  reportOutcome(runId, outcome);
  await runtime.close();
  process.exit(outcome?.status === "failed" ? 1 : 0);
}

async function cancelCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest);
  const config = loadConfig();
  const runId = args.positional[0];
  if (runId === undefined) fail("usage: teploy-ship cancel <run-id> [reason]");
  const runtime = await makeRuntime(args, config);
  const meta = await runtime.loadMeta(runId);
  if (meta === null) fail(`unknown run: ${runId}`);
  await cancelRun(runtime.store, runId, args.positional[1]);
  // Wake the run so whichever executor gets it settles the cancel; a
  // mid-flight worker stops at its next step either way. In file mode
  // there is no worker, so settle it here.
  await runtime.markWake?.(runId);
  if (runtime.kind === "file") {
    const outcome = await executePass(runtime, runId, meta.task, args, config);
    reportOutcome(runId, outcome);
  } else {
    await runtime.saveMeta({ ...meta, status: "cancelled", updatedAt: new Date().toISOString() });
    process.stderr.write(`${yellow("cancelled")} — a worker settles it at its next step.\n`);
  }
  await runtime.close();
  process.exit(0);
}

/**
 * Explain one run in operator terms.
 *
 * `runs` answers "what is there"; the run detail page answers "what happened,
 * in 300 events". Neither answers "what do I do about it", which is the only
 * question anyone actually has about a run that did not finish. Derived from
 * the log alone, so it works when nothing else does.
 */
async function explainCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest);
  const runId = args.positional[0];
  if (runId === undefined || runId === "") fail("a run id is required: teploy-ship explain <run-id>");
  const runtime = await makeRuntime(args, loadConfig());
  try {
    const events = await runtime.store.load(runId);
    // The fleet registry says whether any worker is alive to move the run
    // (F15). Best effort: an unreadable registry leaves the log's own answer.
    const workers = await runtime.fleet.list().catch(() => null);
    const explanation = workers === null ? explainRun(events) : withWorkers(explainRun(events), events, workers);
    if (args.flags.json === true) {
      process.stdout.write(`${JSON.stringify(explanation, null, 2)}\n`);
      return;
    }
    const colour = explanation.needsAttention ? yellow : green;
    process.stdout.write(`${colour(explanation.headline)}\n\n`);
    process.stdout.write(`${dim("Asked to:  ")} ${explanation.tried}\n`);
    process.stdout.write(`${dim("Stopped at:")} ${explanation.stoppedAt}\n`);
    process.stdout.write(`${dim("Next:      ")} ${explanation.nextStep}\n`);
    if (explanation.evidence.length > 0) process.stdout.write(`\n${dim(explanation.evidence.join("  ·  "))}\n`);
  } finally {
    await runtime.close();
  }
}

/**
 * Hand a task to a worker instead of running it here.
 *
 * The product's headline flow is issue -> worker -> pull request, and until now
 * the only ways to start one were the dashboard's form and an intake webhook:
 * `run --durable` executes in-process and takes no repo, and `fix` uses the
 * live loop with its own inline publish. So the flow the documentation leads
 * with could not be started from the CLI at all, which is a poor first ten
 * minutes for anyone self-hosting.
 *
 * The repo is checked against the same allowlist `fix` uses. An operator typed
 * this URL, so it is trusted as `operator` — but `assertRepoAllowed` still
 * binds when an allowlist is configured, and `credentialFor` will not hand a
 * token to an origin outside it either way.
 */
async function enqueueCommand(rest: string[]): Promise<void> {
  const config = loadConfig();
  const args = parseArgs(rest);
  const task = args.positional[0];
  if (task === undefined || task === "") fail('a task is required: teploy-ship enqueue "fix the failing test" --repo <url>');

  const repoUrl = args.flags.repo as string | undefined;
  if (repoUrl !== undefined) {
    const policy: RepoPolicyConfig = {
      ...policyFromEnv(),
      ...(config.gitToken !== undefined ? { gitToken: config.gitToken } : {}),
      ...(config.githubToken !== undefined ? { githubToken: config.githubToken } : {}),
    };
    try {
      assertRepoAllowed(repoUrl, { trust: "operator", config: policy });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  const runtime = await makeRuntime(args, config);
  const runId = `run-${randomUUID().slice(0, 8)}`;
  let report: EnqueueReport | undefined;
  try {
    report = await enqueueRun(runtime, {
      runId,
      task,
      model: routedModelId(args.flags.model, process.env, config.model, activeRouting()),
      source: "manual",
      // Whoever holds this shell. Attested by the OS, not by Ship — see actor.ts.
      actor: cliActor(),
      ...(repoUrl !== undefined ? { repo: repoUrl, trust: "operator" as const } : {}),
      ...(args.flags.plan === true ? { plan: true } : {}),
      ...(args.flags.critic === true ? { critic: true } : {}),
      ...(args.flags.settle === true ? { settle: true } : {}),
      ...(args.flags.tests === true ? { tests: true } : {}),
      // Scan mode (D3/L2): read the repo and report findings, never push.
      // The refusal lives in the executor, not in the prompt — see durable.ts.
      ...(args.flags.scan === true ? { mode: "scan" as const } : {}),
    });
  } finally {
    await runtime.close();
  }

  if (args.flags.json === true) {
    process.stdout.write(`${JSON.stringify({ runId, task, repo: repoUrl ?? null, ...(report !== undefined ? { evidence: report } : {}) })}\n`);
    return;
  }
  process.stderr.write(`${green("queued")} ${bold(runId)}\n`);
  if (repoUrl !== undefined && report !== undefined && args.flags.scan !== true) process.stderr.write(`${enqueueTestsLine(report)}\n`);
  process.stderr.write(`${dim("A worker picks it up on its next tick. Watch it with:")}\n`);
  process.stderr.write(`  teploy-ship runs\n  teploy-ship explain ${runId}\n`);
}

/**
 * Per-repo evidence configuration (D1): the test command and Observe service
 * that belong to ONE repository.
 *
 * SHIP_TEST_COMMAND and OBSERVE_SERVICE are one value per WORKER, which was
 * fine while a worker served one repository and failed the moment it served
 * two — a worker watching fylun-web attached its RED metrics to a one-line Go
 * change in an unrelated repo. This command writes the repo-keyed config that
 * `enqueueRun` resolves and materialises into each run's input, so one worker
 * serves many repos with the right evidence for each.
 *
 * `set` is a full upsert: the entry becomes exactly the flags you pass, and a
 * flag you omit clears its field. Omit everything and nothing is stored.
 */
/** Refuse a target that is not owner/name or a clone URL, before anything is opened or written. */
function evidenceTarget(target: string): void {
  try {
    assertEvidenceTarget(target);
  } catch (error) {
    const hint = target.startsWith("-") ? "\n  the repo comes right after the subcommand; flags such as --store go after it" : "";
    fail(`${error instanceof Error ? error.message : String(error)}${hint}`);
  }
}

async function evidenceCommand(rest: string[]): Promise<void> {
  const config = loadConfig();
  const [sub, target] = rest;
  const args = parseArgs(rest);
  if (sub === "list") {
    const runtime = await makeRuntime(args, config);
    try {
      const entries = await runtime.evidence.list();
      if (args.flags.json === true) {
        process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
        return;
      }
      if (entries.length === 0) {
        process.stderr.write(dim("no per-repo evidence configured; workers fall back to SHIP_TEST_COMMAND / OBSERVE_*\n"));
        return;
      }
      for (const e of entries) {
        process.stdout.write(`${bold(e.repo)}\n`);
        if (e.testCommand !== undefined) process.stdout.write(`  tests:    ${e.testCommand}\n`);
        if (e.testTimeoutMs !== undefined) process.stdout.write(`  timeout:  ${e.testTimeoutMs}ms\n`);
        if (e.observeService !== undefined) process.stdout.write(`  observe:  ${e.observeService}\n`);
      }
    } finally {
      await runtime.close();
    }
    return;
  }
  if (sub === "remove") {
    if (target === undefined) fail("a repo is required: teploy-ship evidence remove owner/name");
    evidenceTarget(target);
    const runtime = await makeRuntime(args, config);
    try {
      await runtime.evidence.remove(target);
    } finally {
      await runtime.close();
    }
    process.stderr.write(`${green("removed")} ${target}\n`);
    return;
  }
  if (sub === "set") {
    if (target === undefined || target === "") fail("a repo is required: teploy-ship evidence set owner/name --test-command \"pnpm test\"");
    evidenceTarget(target);
    const command = args.flags["test-command"] as string | undefined;
    const timeout = args.flags["test-timeout-ms"] !== undefined ? Number(args.flags["test-timeout-ms"]) : undefined;
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) fail(`--test-timeout-ms must be a positive number, got: ${args.flags["test-timeout-ms"]}`);
    const service = args.flags["observe-service"] as string | undefined;
    if (command === undefined && service === undefined && timeout === undefined) {
      fail('nothing to set: pass --test-command and/or --observe-service (a flag you omit clears its field)');
    }
    const runtime = await makeRuntime(args, config);
    try {
      await runtime.evidence.set({
        repo: target,
        ...(command !== undefined ? { testCommand: command } : {}),
        ...(timeout !== undefined ? { testTimeoutMs: timeout } : {}),
        ...(service !== undefined ? { observeService: service } : {}),
      });
    } finally {
      await runtime.close();
    }
    process.stderr.write(`${green("set")} ${target}\n`);
    return;
  }
  fail('usage: teploy-ship evidence set <repo> [--test-command <cmd>] [--test-timeout-ms N] [--observe-service <svc>]\n       teploy-ship evidence list [--json]\n       teploy-ship evidence remove <repo>');
}

const PROJECT_USAGE =
  "usage: teploy-ship project set <repo> [--url <clone-url>] [--image <img>] [--network none|allowlist|open] [--memory-mb N] [--cpus N]\n" +
  "           [--egress-allow <host,.suffix,host:port>]  extra allowlist entries for this repo's runs\n" +
  "           [--sandbox-user default|root]  default = non-root sandbox user (no sudo); root only for suites that need it\n" +
  "           [--policy inherit|ignore|propose|auto] [--budget <usd>] [--test-command <cmd>] [--test-timeout-ms N]\n" +
  "           [--observe-service <svc>] [--label <text>]\n" +
  "           [--teploy-apps <app,app>]  Teploy app names Dash incidents attribute on; \"\" clears\n" +
  "           [--incident-auto-diagnose <minutes>]  opt-in read-only diagnosis of an incident still open that long; 0 clears\n" +
  "           [--build <cmd>] [--preview-app <app>] [--preview-smoke <cmd>] [--visual on|off] [--observe-window <min>]\n" +
  "           [--authority propose|send|auto_trivial|auto_normal|none] [--never-auto on|off]\n" +
  "           [--mcp <json|file>]  MCP servers + manifests + grants for SHIP_MCP (docs/MCP_DESIGN.md); --mcp \"\" clears\n" +
  "           [--delegate-targets <id,id>|none]  narrow SHIP_DELEGATE_TARGETS for this repo; \"\" clears (inherit all)\n" +
  "       teploy-ship project list [--json]\n       teploy-ship project remove <repo>";

/**
 * One record per repository (C1, projects.ts). `set` MERGES: a flag you pass
 * is set, a flag you omit keeps its stored value — unlike `evidence set`, a
 * project has too many fields for a full upsert to be the safe shape.
 */
async function projectCommand(rest: string[]): Promise<void> {
  const config = loadConfig();
  const [sub, target] = rest;
  const args = parseArgs(rest);
  if (sub === "list") {
    const runtime = await makeRuntime(args, config);
    try {
      const entries = await runtime.projects.list();
      if (args.flags.json === true) {
        process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
        return;
      }
      if (entries.length === 0) {
        process.stderr.write(dim("no projects; repos are allowed by SHIP_REPO_ALLOWLIST alone and run in SHIP_SANDBOX_IMAGE\n"));
        return;
      }
      for (const p of entries) {
        process.stdout.write(`${bold(p.repo)}${p.label !== undefined ? `  ${dim(p.label)}` : ""}\n`);
        if (p.url !== undefined) process.stdout.write(`  url:      ${p.url}\n`);
        if (p.sandboxImage !== undefined) process.stdout.write(`  image:    ${p.sandboxImage}${p.sandboxNetwork !== undefined ? ` (${p.sandboxNetwork})` : ""}\n`);
        if (p.sandboxImage === undefined && p.sandboxNetwork !== undefined) process.stdout.write(`  network:  ${p.sandboxNetwork}\n`);
        if (p.sandboxEgressAllow !== undefined) process.stdout.write(`  egress:   ${p.sandboxEgressAllow.join(", ")}\n`);
        if (p.sandboxLimits !== undefined) process.stdout.write(`  limits:   ${JSON.stringify(p.sandboxLimits)}\n`);
        if (p.sandboxUser === "root") process.stdout.write(`  user:     root\n`);
        if (p.sourcePolicy !== undefined) process.stdout.write(`  policy:   ${p.sourcePolicy}\n`);
        if (p.dailyBudgetUSD !== undefined) process.stdout.write(`  budget:   $${p.dailyBudgetUSD}/day\n`);
        if (p.testCommand !== undefined) process.stdout.write(`  tests:    ${p.testCommand}\n`);
        if (p.testTimeoutMs !== undefined) process.stdout.write(`  timeout:  ${p.testTimeoutMs}ms\n`);
        if (p.observeService !== undefined) process.stdout.write(`  observe:  ${p.observeService}\n`);
        if (p.teployApps !== undefined) process.stdout.write(`  apps:     ${p.teployApps.join(", ")}\n`);
        if (p.incidentAutoDiagnoseMinutes !== undefined) process.stdout.write(`  auto-diagnose: after ${p.incidentAutoDiagnoseMinutes}m\n`);
        if (p.verification !== undefined) {
          const v = p.verification;
          const rungs = [
            v.build !== undefined ? "build" : null,
            v.tests !== undefined ? "tests" : null,
            v.preview !== undefined ? `preview(${v.preview.app})` : null,
            v.visual === true ? "visual" : null,
            v.observeWindowMin !== undefined ? `observe(${v.observeWindowMin}m)` : null,
          ].filter((x): x is string => x !== null);
          process.stdout.write(`  ladder:  ${rungs.join(" -> ") || "declared empty"}\n`);
        }
        if (p.authority !== undefined || p.neverAuto === true) {
          process.stdout.write(`  authority: ${p.authority ?? "(autoMerge flag)"}${p.neverAuto === true ? " (never-auto)" : ""}\n`);
        }
        if (p.mcp !== undefined) {
          const servers = p.mcp.servers.map((s) => `${s.name} (${s.transport}, ${s.manifest.tools.length} declared)`);
          process.stdout.write(`  mcp:      ${servers.join(", ")} [data class ${p.mcp.dataClass ?? "private"}]\n`);
        }
      }
    } finally {
      await runtime.close();
    }
    return;
  }
  if (sub === "remove") {
    if (target === undefined) fail("a repo is required: teploy-ship project remove owner/name");
    const runtime = await makeRuntime(args, config);
    try {
      await runtime.projects.remove(target);
    } finally {
      await runtime.close();
    }
    process.stderr.write(`${green("removed")} ${target}\n`);
    return;
  }
  if (sub === "detect") {
    // S05/S06 import dry-run. Read-only, proposal-only; gated so that with the
    // flag off this subcommand does not exist to the operator.
    if (!stackDetectEnabled()) fail("project detect is disabled; clear SHIP_STACK_DETECT (or set it on) to enable the import dry-run");
    if (target === undefined || target === "") fail("a repo is required: teploy-ship project detect <clone-url|path> [--json]");
    const policy: RepoPolicyConfig = {
      ...policyFromEnv(),
      ...(config.gitToken !== undefined ? { gitToken: config.gitToken } : {}),
      ...(config.githubToken !== undefined ? { githubToken: config.githubToken } : {}),
    };
    let proposal;
    try {
      proposal = await detectRepository(target, { policy });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    process.stdout.write(args.flags.json === true ? `${JSON.stringify(proposal, null, 2)}\n` : `${renderProposal(proposal)}\n`);
    return;
  }
  if (sub === "set") {
    if (target === undefined || target === "") fail("a repo is required: teploy-ship project set <clone-url|owner/name> …");
    const str = (name: string): string | undefined => (args.flags[name] !== undefined ? String(args.flags[name]) : undefined);
    const num = (name: string): number | undefined => {
      if (args.flags[name] === undefined) return undefined;
      const n = Number(args.flags[name]);
      if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be a positive number, got: ${String(args.flags[name])}`);
      return n;
    };
    const networkRaw = str("network");
    const network = parseNetworkTier(networkRaw);
    if (network === null) fail(`--network must be ${NETWORK_TIER_HELP}, got: ${String(networkRaw)}`);
    // `--sandbox-user default` (or "") clears the root opt-in; omitting the
    // flag keeps whatever is stored.
    const sandboxUserRaw = args.flags["sandbox-user"];
    const sandboxUser = sandboxUserRaw === undefined ? undefined : parseSandboxUser(sandboxUserRaw === true ? "" : String(sandboxUserRaw)) ?? "default";
    if (sandboxUser === null) fail(`--sandbox-user must be ${SANDBOX_USER_HELP}, got: ${String(sandboxUserRaw)}`);
    // `--egress-allow ""` clears the list; omitting the flag keeps it, like
    // every other field on this merging `set`. normalizeProject validates the
    // entries and refuses the save on a typo.
    const egressAllowRaw = str("egress-allow");
    const egressAllow = egressAllowRaw === undefined ? undefined : splitEgressAllow(egressAllowRaw);
    const policy = str("policy");
    if (policy !== undefined && !["inherit", "ignore", "propose", "auto"].includes(policy)) fail(`--policy must be inherit, ignore, propose or auto, got: ${policy}`);
    // The verification ladder (C4) and contract 1's authority. Merge semantics
    // like every other flag here: pass to set, omit to keep. An empty string
    // clears a command field; --preview-app/--preview-smoke must be cleared
    // together (normalizeProject refuses half a preview); --observe-window 0
    // clears the window; `none` clears the authority back to the legacy
    // reading of the autoMerge flag.
    const boolish = (name: string): boolean | undefined => {
      const v = args.flags[name];
      if (v === undefined) return undefined;
      if (v === true) return true;
      const t = String(v).trim().toLowerCase();
      if (t === "on" || t === "true") return true;
      if (t === "off" || t === "false") return false;
      fail(`--${name} takes on or off, got: ${String(v)}`);
    };
    const authority = str("authority");
    if (
      authority !== undefined &&
      !["propose", "send", "auto_trivial", "auto_normal", "none"].includes(authority)
    ) {
      fail(`--authority must be propose, send, auto_trivial, auto_normal or none, got: ${authority}`);
    }
    // MCP servers (D1): the whole block, validated by normalizeMcp before the
    // save. Pass to replace, omit to keep, empty to clear — like every field.
    let mcp: McpProjectConfig | null | undefined;
    if (args.flags.mcp !== undefined) {
      const raw = args.flags.mcp === true ? "" : String(args.flags.mcp);
      if (raw.trim() === "") mcp = null;
      else {
        try {
          mcp = normalizeMcp(JSON.parse(raw.trimStart().startsWith("{") ? raw : readFileSync(raw, "utf8"))) ?? null;
        } catch (error) {
          fail(`--mcp: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // Delegate targets (DT2): a comma list of SHIP_DELEGATE_TARGETS ids this
    // repo may use, `none` for no targets, "" to clear back to inheriting the
    // deployment's whole list. normalizeProject refuses a malformed id.
    let delegateTargets: string[] | null | undefined;
    if (args.flags["delegate-targets"] !== undefined) {
      const raw = args.flags["delegate-targets"] === true ? "" : String(args.flags["delegate-targets"]).trim();
      delegateTargets = raw === "" ? null : raw.toLowerCase() === "none" ? [] : raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
    }
    // Dash attribution keys: a comma list; "" clears. Omitting keeps them.
    const teployAppsRaw = args.flags["teploy-apps"];
    const teployApps = teployAppsRaw === undefined
      ? undefined
      : (teployAppsRaw === true ? "" : String(teployAppsRaw)).split(",").map((s) => s.trim()).filter((s) => s !== "");
    // Opt-in read-only auto-diagnosis delay in minutes; 0 clears.
    const autoDiagnoseRaw = args.flags["incident-auto-diagnose"];
    const autoDiagnose = autoDiagnoseRaw === undefined ? undefined : Number(autoDiagnoseRaw);
    if (autoDiagnose !== undefined && (!Number.isInteger(autoDiagnose) || autoDiagnose < 0)) {
      fail(`--incident-auto-diagnose must be a whole number of minutes (0 clears it), got: ${String(autoDiagnoseRaw)}`);
    }
    const windowRaw = args.flags["observe-window"];
    const observeWindow = windowRaw === undefined ? undefined : Number(windowRaw);
    if (observeWindow !== undefined && (!Number.isFinite(observeWindow) || observeWindow < 0 || !Number.isInteger(observeWindow))) {
      fail(`--observe-window must be a whole number of minutes (0 clears it), got: ${String(windowRaw)}`);
    }
    const runtime = await makeRuntime(args, config);
    try {
      // A clone URL as the target sets --url too; a bare slug needs --url to join the allowlist.
      const url = str("url") ?? (/^[a-z]+:\/\//i.test(target) || target.startsWith("git@") ? target : undefined);
      const existing = (await runtime.projects.forRepo(target)) ?? { repo: target, autoMerge: false, autoDeploy: false };
      const { sourcePolicy: _p, ...kept } = {...existing,repo:existing.url ?? existing.repo};
      const { mcp: storedMcp, delegateTargets: storedTargets, sandboxUser: storedUser, ...keep } = kept;
      const build = str("build");
      const previewApp = str("preview-app");
      const previewSmoke = str("preview-smoke");
      const visual = boolish("visual");
      const storedVerification = keep.verification;
      // The tests rung needs no flag of its own: --test-command IS the tests
      // rung (one home; projects.ts folds the two spellings). The preview rung
      // survives only while BOTH halves are non-empty after the merge —
      // clearing either drops it, because a smoke with no app (or the reverse)
      // is a rung that can never run.
      const app = previewApp ?? storedVerification?.preview?.app;
      const smoke = previewSmoke ?? storedVerification?.preview?.smoke;
      const verification =
        build === undefined && previewApp === undefined && previewSmoke === undefined && visual === undefined && observeWindow === undefined
          ? storedVerification
          : {
              ...(storedVerification ?? {}),
              ...(build !== undefined ? (build !== "" ? { build } : {}) : {}),
              ...(app !== undefined && app !== "" && smoke !== undefined && smoke !== "" ? { preview: { app, smoke } } : {}),
              ...(visual !== undefined ? (visual ? { visual: true } : {}) : {}),
              ...(observeWindow !== undefined ? (observeWindow > 0 ? { observeWindowMin: observeWindow } : {}) : {}),
            };
      const neverAuto = boolish("never-auto");
      const next: Project = {
        ...keep,
        ...(url !== undefined ? { url } : {}),
        ...(str("label") !== undefined ? { label: str("label") } : {}),
        ...(str("image") !== undefined ? { sandboxImage: str("image") } : {}),
        ...(network !== undefined ? { sandboxNetwork: network } : {}),
        ...(egressAllow !== undefined ? (egressAllow.length > 0 ? { sandboxEgressAllow: egressAllow } : {}) : {}),
        ...(sandboxUser === undefined ? (storedUser !== undefined ? { sandboxUser: storedUser } : {}) : sandboxUser === "root" ? { sandboxUser } : {}),
        ...(num("memory-mb") !== undefined || num("cpus") !== undefined
          ? { sandboxLimits: { ...existing.sandboxLimits, ...(num("memory-mb") !== undefined ? { memoryMb: num("memory-mb") } : {}), ...(num("cpus") !== undefined ? { cpus: num("cpus") } : {}) } }
          : {}),
        ...(policy === undefined ? (existing.sourcePolicy !== undefined ? { sourcePolicy: existing.sourcePolicy } : {}) : policy === "inherit" ? {} : { sourcePolicy: policy as IntakePolicy }),
        ...(num("budget") !== undefined ? { dailyBudgetUSD: num("budget") } : {}),
        ...(str("test-command") !== undefined ? { testCommand: str("test-command") } : {}),
        ...(num("test-timeout-ms") !== undefined ? { testTimeoutMs: num("test-timeout-ms") } : {}),
        ...(str("observe-service") !== undefined ? { observeService: str("observe-service") } : {}),
        ...(teployApps !== undefined ? { teployApps } : {}),
        ...(autoDiagnose !== undefined ? { incidentAutoDiagnoseMinutes: autoDiagnose > 0 ? autoDiagnose : undefined } : {}),
        ...(verification !== undefined ? { verification } : {}),
        ...(authority !== undefined ? (authority === "none" ? {} : { authority: authority as Project["authority"] }) : {}),
        ...(neverAuto !== undefined ? (neverAuto ? { neverAuto: true } : {}) : {}),
        ...(mcp === undefined ? (storedMcp !== undefined ? { mcp: storedMcp } : {}) : mcp === null ? {} : { mcp }),
        ...(delegateTargets === undefined ? (storedTargets !== undefined ? { delegateTargets: storedTargets } : {}) : delegateTargets === null ? {} : { delegateTargets }),
      };
      await runtime.projects.set(next);
    } finally {
      await runtime.close();
    }
    process.stderr.write(`${green("set")} ${target}\n`);
    return;
  }
  fail(PROJECT_USAGE);
}

/**
 * The buyer half of P2-3 (governance.ts): per-user authority, auto windows,
 * required reviewers. The dashboard's Policies page edits the same store.
 */
/**
 * S24: `tool validate` is the read-only install dry run. It reads a manifest
 * and an admin-entered grant, prints validation and the effective permissions
 * (intersection, with the excess reported), and writes nothing. Exit 1 when the
 * manifest is invalid so a script can gate on it.
 */
async function toolCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest, COMMAND_FLAGS.tool);
  const [sub, file] = args.positional;
  if (sub !== "validate" || file === undefined) fail("usage: teploy-ship tool validate <manifest.json> [--grant <json|file>] [--json]");
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    fail(`cannot read manifest ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let grant;
  try {
    grant = parseGrant(typeof args.flags.grant === "string" ? args.flags.grant : undefined);
  } catch (error) {
    fail(`bad --grant: ${error instanceof Error ? error.message : String(error)}`);
  }
  const report = dryRunManifest(manifest, grant);
  process.stdout.write(args.flags.json === true ? `${JSON.stringify(report, null, 2)}\n` : `${renderDryRun(report)}\n`);
  if (!report.validation.ok) process.exitCode = 1;
}

/** S26 placement shadow: `placement shadow-report [--json]`. Read-only. */
async function placementCommand(rest: string[]): Promise<void> {
  const [sub] = rest;
  const args = parseArgs(rest);
  if (sub !== "shadow-report") {
    fail("usage: teploy-ship placement shadow-report [--json]    where the S26 placement shadow (SHIP_PLACEMENT=shadow) disagreed with the pool");
  }
  const file = placementShadowFile();
  const summary = await readPlacementSummary(file);
  process.stdout.write(args.flags.json === true ? `${JSON.stringify({ file, ...summary }, null, 2)}\n` : `${renderPlacementReport(summary, file)}\n`);
}

async function policyCommand(rest: string[]): Promise<void> {
  const config = loadConfig();
  const [sub, second, third] = rest;
  const args = parseArgs(rest);
  const list = (flag: string): string[] | undefined => {
    const v = args.flags[flag];
    if (v === undefined) return undefined;
    return String(v).split(",").map((x) => x.trim()).filter((x) => x !== "");
  };
  const usage =
    "usage: teploy-ship policy show [--json]\n" +
    "       teploy-ship policy authority <approve|auto|steer|policies> --roles admin,editor [--users a,b]\n" +
    "       teploy-ship policy window set [--source <s>] --days mon-fri --start 09:00 --end 18:00 --tz <zone>\n" +
    "       teploy-ship policy window remove|check [--source <s>]\n" +
    "       teploy-ship policy reviewers set <repo> [--users a,b] [--teams t]\n" +
    "       teploy-ship policy shadow-report [--json]    where the S25 policy shadow (SHIP_POLICY_SHADOW=on) disagreed";

  if (sub === "shadow-report") {
    const file = shadowFile();
    const summary = await readShadowSummary(file);
    process.stdout.write(args.flags.json === true ? `${JSON.stringify({ file, ...summary }, null, 2)}\n` : `${renderShadowReport(summary, file)}\n`);
    return;
  }

  if (sub === "show") {
    const runtime = await makeRuntime(args, config);
    try {
      const g = await runtime.governance.get();
      if (args.flags.json === true) {
        process.stdout.write(`${JSON.stringify(g, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${bold("authority")}\n`);
      for (const action of AUTHORITY_ACTIONS) {
        const grant = g.authority[action];
        process.stdout.write(`  ${action.padEnd(9)} roles: ${grant.roles.join(",") || "-"}   users: ${grant.users.join(",") || "-"}\n`);
      }
      process.stdout.write(`${bold("auto windows")}\n`);
      const windows = Object.entries(g.windows);
      if (windows.length === 0) process.stdout.write(dim("  none — auto sources may launch at any time\n"));
      for (const [source, w] of windows) {
        const inside = autoAllowedNow(g.windows, source === GLOBAL_WINDOW ? "" : source, new Date());
        process.stdout.write(`  ${(source === GLOBAL_WINDOW ? "(global)" : source).padEnd(12)} ${formatWindow(w)}   ${inside ? green("open now") : yellow("closed now")}\n`);
      }
      process.stdout.write(`${bold("required reviewers")}\n`);
      if (g.reviewers.length === 0) process.stdout.write(dim("  none\n"));
      for (const r of g.reviewers) {
        process.stdout.write(`  ${r.repo.padEnd(28)} users: ${r.users.join(",") || "-"}   teams: ${r.teams.join(",") || "-"}\n`);
      }
    } finally {
      await runtime.close();
    }
    return;
  }

  if (sub === "authority") {
    if (second === undefined || !(AUTHORITY_ACTIONS as readonly string[]).includes(second)) {
      fail(`an action is required: one of ${AUTHORITY_ACTIONS.join(", ")}`);
    }
    const roles = list("roles");
    const users = list("users");
    if (roles === undefined && users === undefined) fail("pass --roles and/or --users (omitting one clears it)");
    for (const r of roles ?? []) if (!["admin", "editor", "viewer"].includes(r)) fail(`unknown role: ${r}`);
    const runtime = await makeRuntime(args, config);
    try {
      await runtime.governance.setAuthority(second as AuthorityAction, {
        roles: (roles ?? []) as Array<"admin" | "editor" | "viewer">,
        users: users ?? [],
      });
    } finally {
      await runtime.close();
    }
    process.stderr.write(`${green("set")} ${second}: roles ${(roles ?? []).join(",") || "-"}, users ${(users ?? []).join(",") || "-"}\n`);
    return;
  }

  if (sub === "window") {
    const source = ((args.flags.source as string | undefined) ?? "").trim();
    const label = source === "" ? "(global)" : source;
    if (second === "set") {
      const days = args.flags.days as string | undefined;
      const start = args.flags.start as string | undefined;
      const end = args.flags.end as string | undefined;
      const tz = args.flags.tz as string | undefined;
      if (days === undefined || start === undefined || end === undefined || tz === undefined) {
        fail("window set needs --days, --start, --end and --tz");
      }
      const runtime = await makeRuntime(args, config);
      try {
        await runtime.governance.setWindow(source, { days: parseDays(days), start, end, tz });
        const w = windowFor((await runtime.governance.get()).windows, source === "" ? GLOBAL_WINDOW : source)!;
        process.stderr.write(`${green("set")} ${label}: ${formatWindow(w)}\n`);
      } finally {
        await runtime.close();
      }
      return;
    }
    if (second === "remove") {
      const runtime = await makeRuntime(args, config);
      try {
        await runtime.governance.setWindow(source, null);
      } finally {
        await runtime.close();
      }
      process.stderr.write(`${green("removed")} window for ${label}\n`);
      return;
    }
    if (second === "check") {
      const runtime = await makeRuntime(args, config);
      try {
        const g = await runtime.governance.get();
        const key = source === "" ? GLOBAL_WINDOW : source;
        const w = windowFor(g.windows, key);
        const open = autoAllowedNow(g.windows, key, new Date());
        if (args.flags.json === true) {
          process.stdout.write(`${JSON.stringify({ source: key, window: w ?? null, autoAllowedNow: open })}\n`);
        } else if (w === undefined) {
          process.stdout.write(`${label}: no window — auto may launch at any time\n`);
        } else {
          process.stdout.write(`${label}: ${formatWindow(w)} — ${open ? green("open: auto launches now") : yellow("closed: auto sources park as propose")}\n`);
        }
      } finally {
        await runtime.close();
      }
      return;
    }
    fail(usage);
  }

  if (sub === "reviewers") {
    if (second !== "set" || third === undefined || third === "") fail("usage: teploy-ship policy reviewers set <repo> [--users a,b] [--teams t]");
    const runtime = await makeRuntime(args, config);
    try {
      await runtime.governance.setReviewers({ repo: third, users: list("users") ?? [], teams: list("teams") ?? [] });
      const key = canonicalRepositoryURL(third) ?? repoSlug(third) ?? third.trim().toLowerCase();
      const rule = (await runtime.governance.get()).reviewers.find((r) => r.repo === key);
      process.stderr.write(rule === undefined ? `${green("removed")} reviewer rule for ${third}\n` : `${green("set")} ${rule.repo}: users ${rule.users.join(",") || "-"}, teams ${rule.teams.join(",") || "-"}\n`);
    } finally {
      await runtime.close();
    }
    return;
  }

  fail(usage);
}

/**
 * Export the run history as something outside this machine can read.
 *
 * The durable event log has always recorded everything, which is why Ship gets
 * described as having an audit trail. It did not have one: a record you cannot
 * show anyone is not an audit trail, and the only way to answer "what has this
 * agent done to our repositories" was to read hundreds of events per run out of
 * the store.
 *
 * Read `src/audit.ts` before relying on the output. Ship records **no actor**
 * — not for enqueue, not for approval — so this answers what ran, when, at what
 * cost and what it published, and cannot answer who authorised it. Every row
 * carries `attributable: false` so that is impossible to miss.
 */
async function auditCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest);
  const format = enumFlag(args.flags.format, "format", ["csv", "json"] as const, "csv");
  const since = args.flags.since as string | undefined;
  const until = args.flags.until as string | undefined;
  // Spreadsheet-safe CSV: free-text cells that begin with a formula marker
  // (=, +, -, @, tab, CR) are prefixed with a single quote so they open as
  // literal text instead of live formulas. Raw output stays the default for
  // machine consumers; the escape is reversible (strip one leading ').
  const safeCsv = args.flags["safe-csv"] !== undefined;
  for (const [name, value] of [["since", since], ["until", until]] as const) {
    if (value !== undefined && Number.isNaN(Date.parse(value))) fail(`--${name} must be an ISO-8601 timestamp, got: ${value}`);
  }

  const runtime = await makeRuntime(args, loadConfig());
  try {
    const metas = await runtime.listMeta();
    const rows = [];
    // Timing rides the JSON export only (CSV columns are a contract). Kept in
    // a side map so AuditRow, and therefore the CSV, is untouched.
    const timings = new Map<string, ReturnType<typeof auditTiming>>();
    for (const meta of metas) {
      const events = await runtime.store.load(meta.runId);
      rows.push(auditRow(meta, events));
      // claimedAt is run meta (worker claim, D4-a) — the one input timing
      // cannot get from the log itself. CSV reads none of this.
      if (format === "json") timings.set(meta.runId, auditTiming(events, meta.claimedAt));
    }
    const windowed = withinWindow(rows, since, until);
    const jsonRows = windowed.map((r) => ({ ...r, timing: timings.get(r.runId) }));
    process.stdout.write(format === "json" ? `${JSON.stringify(jsonRows, null, 2)}\n` : toCsv(windowed, { spreadsheetSafe: safeCsv }));
    if (windowed.length === 0) process.stderr.write(dim("no runs in that window\n"));
    else {
      // Report the gap by counting it, not with a blanket caveat. The old line
      // said "no actor attribution" unconditionally; once runs started carrying
      // an actor that footer contradicted the rows directly above it, which is
      // the kind of stale claim that makes a reader distrust the whole export.
      const n = windowed.length;
      const unattributed = windowed.filter((r) => !r.attributable).length;
      const caveat =
        unattributed === 0
          ? "every run names who asked"
          : unattributed === n
            ? "no run names who asked (all predate attribution, or came from a machine)"
            : `${unattributed} of ${n} name nobody`;
      process.stderr.write(dim(`${n} run${n === 1 ? "" : "s"} — ${caveat}\n`));
    }
  } finally {
    await runtime.close();
  }
}

/**
 * Is it safe to deploy THIS build right now?
 *
 * The deploy-script half of the upgrade fence (src/step-fingerprint.ts). A
 * durable run is replayed, not resumed, so a build whose step sequence differs
 * from a run's log cannot carry that run forward — the worker holds it instead
 * of breaking it, but held work is still stopped work. This is how a deploy
 * asks the question before it is too late to answer differently:
 *
 *   teploy-ship preflight || exit 1      # in the deploy script
 *   teploy-ship preflight --json         # for something that parses it
 *
 * Exit 0 = deploying this build interrupts nothing. Exit 1 = at least one
 * in-flight run would be held; drain, cancel, or ship a different change.
 *
 * Deliberately does not exit 0 for runs it cannot compare (`unrecorded` —
 * enqueued before the fence existed). `--allow-unrecorded` is how an operator
 * says they know. That is one awkward deploy, once.
 */
async function preflightCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest, COMMAND_FLAGS.preflight);
  const json = args.flags.json === true;
  const allowUnrecorded = args.flags["allow-unrecorded"] === true;
  const limit = numFlag(args.flags.limit, "limit", 500, { min: 1, max: 10_000, integer: true });
  // Before anything else: the deploy recipe runs preflight but not the test
  // suite, and a WORKFLOW_STEPS table that has fallen behind the compiled
  // workflow would make every verdict below describe a fence this build is
  // not actually running. Extraction failure counts as stale — a build whose
  // sequence cannot be read cannot be vouched for.
  let stale: string | null;
  try {
    stale = tableDrift(await buildStepSequence());
  } catch (error) {
    stale = `the compiled workflow's step sequence could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (stale !== null) {
    process.stderr.write(
      `${red("unsafe to deploy")} — this build's upgrade fence is misdeclared: ${stale}.\n` +
        `${dim(`Update WORKFLOW_STEPS in src/step-fingerprint.ts (step-fingerprint.test.ts names the same divergence) and rebuild.`)}\n`,
    );
    process.exit(1);
  }
  const runtime = await makeRuntime(args, loadConfig());
  let report;
  try {
    // Read the log only for runs that might still be live. `RunMeta.status` is
    // overlaid from the run index, which is written FROM a terminal outcome, so
    // a meta that says completed/failed/cancelled cannot be hiding a log that
    // is still replayable. The lag runs the other way — a meta stuck at
    // "queued" over a log that has already finished — and `preflightReport`
    // filters that out from the log itself. Without this a deploy script pays
    // one store read per run in the whole recent history.
    const settled: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "canceled"]);
    const metas = (await runtime.listMeta({ limit })).filter((m) => !settled.has(m.status));
    const rows = [];
    for (const meta of metas) {
      rows.push({ runId: meta.runId, status: meta.status, task: meta.task, events: await runtime.store.load(meta.runId) });
    }
    report = preflightReport(rows, { allowUnrecorded });
  } finally {
    await runtime.close();
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.safe ? 0 : 1);
  }

  process.stdout.write(`${bold("build")} ${report.build}  ${dim(`(${WORKFLOW_STEPS.length} recorded operations)`)}\n`);
  if (report.runs.length === 0) {
    process.stdout.write(`${green("nothing in flight")} — this build can be deployed\n`);
    process.exit(0);
  }
  for (const run of report.runs) {
    const mark =
      run.verdict === "ok" ? green("ok         ") : run.verdict === "would-break" ? red("would break") : yellow("unrecorded ");
    const prints =
      run.verdict === "would-break" ? `  ${dim(`${run.recorded} -> ${run.current}`)}` : "";
    process.stdout.write(`  ${run.runId}  ${mark}  ${dim(run.status.padEnd(9))}${prints}  ${run.task.slice(0, 48)}\n`);
  }
  const n = report.runs.length;
  process.stdout.write(
    `\n${n} run${n === 1 ? "" : "s"} in flight — ${report.wouldBreak} would break, ${report.unrecorded} not comparable\n`,
  );
  if (report.safe) {
    process.stdout.write(`${green("safe to deploy")}\n`);
    process.exit(0);
  }
  if (report.wouldBreak > 0) {
    process.stderr.write(
      `${red("unsafe to deploy")} — ${report.wouldBreak} run(s) would be held until this build is rolled back.\n` +
        `${dim("Wait for them, or give them up: teploy-ship cancel <run-id>")}\n`,
    );
  } else {
    process.stderr.write(
      `${yellow("cannot tell")} — ${report.unrecorded} run(s) were enqueued before the upgrade fence existed, so nothing\n` +
        `${dim("can be said about them. Wait for them to drain, or pass --allow-unrecorded to accept the risk.")}\n`,
    );
  }
  process.exit(1);
}

async function runsCommand(rest: string[]): Promise<void> {
  const runtime = await makeRuntime(parseArgs(rest), loadConfig());
  const metas = await runtime.listMeta();
  if (metas.length === 0) {
    process.stderr.write(dim("no durable runs\n"));
  }
  for (const meta of metas) {
    const status =
      meta.status === "completed" ? green(meta.status) : meta.status === "waiting" ? yellow(meta.status) : meta.status === "failed" ? red(meta.status) : meta.status;
    // Who asked, when anyone did. Runs from before attribution existed print
    // nothing here rather than a placeholder — a blank is honest, "unknown" in
    // every row is noise that trains you to stop reading the column.
    const actor = actorFromMeta(meta);
    const who = actor.kind === "unknown" ? "" : `  ${dim(formatActor(actor))}`;
    process.stdout.write(`${meta.runId}  ${status}  ${dim(meta.updatedAt)}${who}  ${meta.task.slice(0, 60)}\n`);
  }
  await runtime.close();
}

/**
 * The teploy.inbox/v1 producer. `--json` is the contract envelope the inbox
 * TUI consumes; bare `inbox` renders the same feed for a human, which is what
 * `runs` should have been for the one question that actually matters — what is
 * waiting on me.
 */
async function inboxCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest);
  const runtime = await makeRuntime(args, loadConfig());
  const publicUrl = process.env.SHIP_PUBLIC_URL;
  let feed;
  try {
    feed = await buildFeed(await runtime.listMeta(), {
      loadEvents: (runId) => runtime.store.load(runId),
      ...(publicUrl !== undefined && publicUrl !== "" ? { webBase: publicUrl } : {}),
    });
  } finally {
    await runtime.close();
  }

  if (args.flags.json === true) {
    process.stdout.write(JSON.stringify(feed, null, 2) + "\n");
    return;
  }

  const decisions = feed.items.filter((item) => item.attention === "decision");
  if (feed.items.length === 0) {
    process.stderr.write(dim("inbox empty\n"));
    return;
  }
  for (const item of feed.items) {
    const tag =
      item.attention === "decision" ? yellow("decision") : item.attention === "failure" ? red("failure ") : dim("info    ");
    process.stdout.write(`${tag}  ${bold(item.id)}  ${item.title.slice(0, 60)}\n`);
    if (item.needs === undefined) continue;
    process.stdout.write(`          ${item.needs.prompt}\n`);
    for (const action of item.needs.actions) {
      process.stdout.write(`          ${dim(action.run.join(" "))}\n`);
    }
  }
  process.stderr.write(
    decisions.length === 0
      ? dim(`\nnothing waiting on you (${feed.items.length} shown)\n`)
      : `\n${yellow(`${decisions.length} waiting on you`)}${feed.truncated === true ? dim(" — older finished runs omitted") : ""}\n`,
  );
}

/**
 * Per-source intake policies from the config file, with SHIP_INTAKE_POLICIES
 * (a JSON object like {"forgejo":"auto"}) merged over them — the only way to
 * set them on a teploy-deployed worker, which has no config file. Returns
 * undefined when neither source defines any, so the worker's own default
 * (nothing auto) stands.
 */
function resolveIntakePolicies(config: Config): Config["intake"] | undefined {
  const merged: Record<string, "ignore" | "propose" | "auto"> = { ...(config.intake ?? {}) };
  const raw = process.env.SHIP_INTAKE_POLICIES;
  if (raw !== undefined && raw !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail("SHIP_INTAKE_POLICIES must be JSON, e.g. {\"forgejo\":\"auto\"}");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      fail("SHIP_INTAKE_POLICIES must be a JSON object of source -> ignore|propose|auto");
    }
    for (const [source, policy] of Object.entries(parsed as Record<string, unknown>)) {
      if (policy !== "ignore" && policy !== "propose" && policy !== "auto") {
        fail(`SHIP_INTAKE_POLICIES.${source} must be ignore|propose|auto, got ${String(policy)}`);
      }
      merged[source] = policy;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

async function workerCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest);
  const config = loadConfig();
  const workerStore = (args.flags.store as string) ?? config.store;
  if (workerStore !== "nucleus" && workerStore !== "postgres") {
    fail("worker needs the shared store: --store nucleus|postgres (+ --nucleus-url or NUCLEUS_URL)");
  }
  // Resolve and range-check everything BEFORE touching the network. A bad
  // --interval should not cost a database connection and a migration pass to
  // discover, and the sandbox rule should not be enforced after the fact.
  const intervalMs = numFlag(args.flags.interval, "interval", 5, { min: 1, max: 3600 }) * 1000;
  const maxConcurrentFlag =
    args.flags["max-concurrent"] !== undefined
      ? numFlag(args.flags["max-concurrent"], "max-concurrent", 3, { min: 1, max: 100, integer: true })
      : undefined;
  const dailyBudgetFlag =
    args.flags["daily-budget"] !== undefined
      ? numFlag(args.flags["daily-budget"], "daily-budget", 10, { min: 0 })
      : undefined;
  const usingSandbox = resolveSandbox(args, config) !== undefined;
  warnIfUnsandboxed(usingSandbox);
  if (!usingSandbox) warnIfStateUnwritable();
  // Every worker, sandboxed or not: shadows write to the data dir (2026-10-16 root-owned volume). Logs, never stops.
  await checkRecordDirsAtStartup();

  const runtime = await makeRuntime(args, config);
  if (runtime.kind === "file") fail("worker needs a shared store (--store nucleus or postgres)");
  // So a CLI enqueue from an operator's shell inherits this deployment's
  // evidence asks (deployment-asks.ts, F9). Best effort: a store blip here
  // must not keep the worker from starting.
  await publishDeploymentAsks(runtime.config).catch((error: unknown) => {
    process.stderr.write(`${yellow("warning:")} could not publish the deployment's evidence asks: ${error instanceof Error ? error.message : String(error)}\n`);
  });
  activeRouting(new NucleusSegmentSink((runtime as import("./runtime.js").NucleusShipRuntime).db));
  const modelId = routedModelId(args.flags.model, process.env, config.model, activeRouting());
  const gitToken = (args.flags["git-token"] as string) ?? process.env.SHIP_GIT_TOKEN ?? config.gitToken;
  const githubToken = process.env.SHIP_GITHUB_TOKEN ?? config.githubToken;
  // A teploy-deployed worker has no config file — everything is env. Intake
  // policies via SHIP_INTAKE_POLICIES (JSON, e.g. {"forgejo":"auto"}) merged
  // over the file's; auto is still earned per source, never a default.
  const intakePolicies = resolveIntakePolicies(config);
  const codeSearch = resolveCodeSearch(runtime);
  const worker = startWorker({
    runtime: runtime as import("./runtime.js").NucleusShipRuntime,
    model: resolveModel(modelId),
    modelId,
    // Vision routing for image looks (S12): the same resolution path as the
    // main model, so retries/timeouts/routing-fallback apply; the id always
    // comes from the run input (SHIP_LOOK_IMAGE_MODEL at enqueue).
    lookImageModel: resolveModel,
    // A run whose input names its own model (DT1: a delegate target) resolves
    // it the same way; the id comes from the recorded input.
    modelFor: resolveModel,
    executor: durableProvider(args, config),
    workdir: usingSandbox ? "/work" : ".",
    ...(codeSearch !== undefined ? { codeSearch } : {}),
    intervalMs,
    ...(gitToken !== undefined ? { gitToken } : {}),
    ...(githubToken !== undefined ? { githubToken } : {}),
    repoPolicy: {
      ...policyFromEnv(),
      ...(gitToken !== undefined ? { gitToken } : {}),
      ...(githubToken !== undefined ? { githubToken } : {}),
    },
    ...(intakePolicies !== undefined ? { intakePolicies } : {}),
    ...(maxConcurrentFlag !== undefined
      ? { maxConcurrentRuns: maxConcurrentFlag }
      : config.maxConcurrentRuns !== undefined
        ? { maxConcurrentRuns: config.maxConcurrentRuns }
        : {}),
    ...(dailyBudgetFlag !== undefined
      ? { dailyBudgetUSD: dailyBudgetFlag }
      : config.dailyBudgetUSD !== undefined
        ? { dailyBudgetUSD: config.dailyBudgetUSD }
        : {}),
    ...(config.intakeBudgets !== undefined ? { intakeBudgets: config.intakeBudgets } : {}),
  });
  // The scheduler's own timer is unref'd; this ref'd no-op holds the
  // process resident until a signal stops it.
  const keepAlive = setInterval(() => {}, 60_000);

  /**
   * Ordered shutdown, in two phases with two separate bounds.
   *
   * The old handler called worker.stop() and then immediately started
   * runtime.close(), so a scheduler callback, heartbeat, usage settlement or
   * notification still in flight found the pool closed underneath it — the
   * failure looks like a store error at exactly the moment nobody is watching.
   * Both signals also registered the same handler with no guard, so a second
   * Ctrl-C re-entered it.
   *
   * The fix after that was a single 30-second wait on `busy()`, and it was
   * wrong in both directions at once. `busy()` did not cover the detached
   * completion work it was written to protect (a finished run left `inflight`
   * BEFORE its settlement started), so it usually waited on nothing; and where
   * it did wait, it was waiting 30 seconds for durable runs that take minutes
   * to hours, which is not a drain — it is a pause.
   *
   * So the two things are separated, because they have genuinely different
   * time constants and different consequences:
   *
   * SETTLE (default 30s, SHIP_SHUTDOWN_SETTLE_S) — completion bookkeeping:
   * spend settlement, the outbox flush, the meta write. These are single store
   * round trips behind a 4-attempt/500ms retry, so ~30s covers one store
   * hiccup and there is nothing to gain past it. This is the wait that must
   * not be skipped: a run's cost reaching the ledger is the only part of this
   * the next worker cannot redo.
   *
   * DRAIN (default 0, SHIP_DRAIN_TIMEOUT_S) — waiting for executing runs to
   * finish. Zero, deliberately, and NOT a bigger magic number:
   *
   *   - A durable run is safe to interrupt. Its log is on disk, another worker
   *     replays it, and at most the step in flight is re-executed. Nothing is
   *     lost by leaving; something is only lost by leaving mid-settlement.
   *   - The bound is not ours to choose anyway. The container runtime SIGKILLs
   *     us at its stop grace (docker's default is 10 seconds), so any default
   *     larger than that is fiction — the old 30 was already past it. A number
   *     here is only real if the deployment's `stop_grace_period` matches it,
   *     which is a per-deployment fact, so it is a knob and not a default.
   *   - Waiting for a run to reach a natural boundary is not available to us:
   *     a durable run cannot be suspended cooperatively without recording an
   *     event, and recording one that the replay does not expect is the exact
   *     nondeterminism this whole area is about. See docs/UPGRADING.md 3b.
   *
   * The way to deploy without interrupting anything is `teploy-ship preflight`
   * before the deploy, not a longer wall-clock guess during it.
   */
  const shutdownSeconds = (name: string, fallback: number): number => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      process.stderr.write(`\n${dim("still stopping — send SIGKILL if you need it gone now")}\n`);
      return;
    }
    shuttingDown = true;
    process.stderr.write(`\n${dim(`worker stopping (${signal})…`)}\n`);
    clearInterval(keepAlive);
    void (async () => {
      const drainMs = shutdownSeconds("SHIP_DRAIN_TIMEOUT_S", 0) * 1000;
      const settleMs = shutdownSeconds("SHIP_SHUTDOWN_SETTLE_S", 30) * 1000;
      const wait = async (until: number, more: () => boolean): Promise<void> => {
        while (Date.now() < until && more()) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      };
      try {
        await worker.stop();
        if (drainMs > 0 && worker.executing().length > 0) {
          process.stderr.write(
            dim(`draining ${worker.executing().length} executing run(s), up to ${drainMs / 1000}s…\n`),
          );
          await wait(Date.now() + drainMs, () => worker.executing().length > 0);
        }
        // Name what is being interrupted and say what happens to it. "closing
        // with work still in flight" told an operator that something was wrong
        // and nothing about whether it mattered.
        const interrupted = worker.executing();
        if (interrupted.length > 0) {
          process.stderr.write(
            `${yellow("interrupting")} ${interrupted.length} executing run(s): ${interrupted.join(", ")}\n` +
              `${dim("Their logs are intact — the next worker replays each from its last recorded step.")}\n` +
              `${dim("To avoid this, drain before deploying: teploy-ship preflight")}\n`,
          );
        }
        // The wait that actually protects something.
        await wait(Date.now() + settleMs, () => worker.unsettled() > 0);
        if (worker.unsettled() > 0) {
          process.stderr.write(
            `${yellow("shutdown timed out")} — ${worker.unsettled()} completion task(s) did not land; ` +
              `a run's cost may be missing from the ledger\n`,
          );
        }
      } finally {
        await runtime.close().catch(() => {});
        process.exit(0);
      }
    })();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

/**
 * Credentials the WEB process never legitimately uses.
 *
 * teploy secrets are app-scoped, so a deploy injects every secret into both
 * containers — which handed the dashboard the git deploy token and the model
 * key, and made any web-route bug a repository and provider credential
 * exposure. The web surface renders pages and verifies webhook signatures; it
 * never clones, never pushes, and never calls a model (the worker does all
 * three). Removing them from the child's environment is least privilege Ship
 * can enforce on its own, without waiting for per-process secret scoping.
 */
const WORKER_ONLY_SECRETS = [
  "SHIP_GIT_TOKEN",
  "SHIP_GITHUB_TOKEN",
  "SHIP_GIT_TOKENS",
  "SHIP_SANDBOX_TOKEN",
  "AI_GATEWAY_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "SHIP_EMBED_KEY",
];

async function webCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest);
  const config = loadConfig();
  const token = (args.flags.token as string) ?? process.env.SHIP_WEB_TOKEN;
  if (token === undefined || token === "") {
    fail("web needs an access token: --token <t> or SHIP_WEB_TOKEN (the browser login uses it)");
  }
  // The master token is an admin password valid for any username, so a short
  // one is guessable through the login form (audit 2026-12, S-3).
  const strength = webTokenStrength(token);
  if (!strength.ok) fail(strength.reason);
  if (strength.warning !== undefined) process.stderr.write(`${yellow("warning")} ${strength.warning}\n`);
  // Resolve (and on first boot, generate) the session signing key before
  // serving, so a bad SHIP_SESSION_SECRET or an unwritable state directory
  // stops the process here, with its reason, rather than on the first login.
  try {
    const secret = resolveSessionSecret(process.env);
    if (secret.source === "generated") process.stderr.write(dim(`generated a dashboard session signing key at ${secret.path} (SHIP_SESSION_SECRET is unset)\n`));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const webDir = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
  const dropped = WORKER_ONLY_SECRETS.filter((name) => process.env[name] !== undefined && process.env[name] !== "");
  if (!existsSync(join(webDir, "package.json"))) fail(`web app not found at ${webDir}`);

  const storeKind = (args.flags.store as string) ?? config.store ?? "file";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SHIP_WEB_TOKEN: token,
    SHIP_STORE: storeKind,
    ...(args.flags.port !== undefined ? { SHIP_WEB_PORT: String(args.flags.port) } : {}),
    ...(args.flags.model !== undefined ? { SHIP_MODEL: String(args.flags.model) } : config.model !== undefined ? { SHIP_MODEL: config.model } : {}),
  };
  if (storeKind !== "file") {
    const url = (args.flags["nucleus-url"] as string) ?? process.env.NUCLEUS_URL ?? config.nucleusUrl;
    if (url === undefined || url === "") fail(`--store ${storeKind} needs --nucleus-url, NUCLEUS_URL, or nucleusUrl in config`);
    env.NUCLEUS_URL = url;
  }
  // Strip what the dashboard has no business holding.
  for (const name of WORKER_ONLY_SECRETS) delete env[name];
  if (dropped.length > 0) {
    // Pass the NAMES (never the values) so the settings page can still report
    // them accurately. Without this it reads a dropped variable as absent and
    // tells the operator a configured credential is missing — sending them off
    // to re-set something that was never wrong.
    env.SHIP_WORKER_ONLY_SECRETS = dropped.join(",");
    process.stderr.write(dim(`dropping worker-only secrets from the web process: ${dropped.join(", ")}\n`));
  }

  // The web app is a Neutron TS app living in web/; dev serves via Vite,
  // otherwise the production preview server runs the built output.
  const mode = args.flags.dev === true ? "dev" : "preview";
  if (mode === "preview" && !existsSync(join(webDir, "dist"))) {
    fail(`web app is not built (${join(webDir, "dist")} missing) — run: pnpm --dir "${webDir}" build`);
  }
  // Spawn the app's own installed bin: `pnpm exec` re-resolves (and in a
  // container without a pnpm lockfile, re-INSTALLS) instead of using
  // node_modules/.bin, which both npm and pnpm populate.
  const bin = join(webDir, "node_modules", ".bin", "neutron-ts");
  if (!existsSync(bin)) fail(`web app dependencies are not installed (${bin} missing) — run: pnpm install in ${webDir}`);
  const child = spawn(bin, [mode], { cwd: webDir, env, stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 1));
  // The CLI is PID 1 in the image. Docker signals it, not the server child;
  // forwarding lets the listener stop before Docker's forced-kill timeout.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => child.kill(signal));
  }
}

// ---------------------------------------------------------------------------
// eval (unchanged behavior)
// ---------------------------------------------------------------------------

async function evalCommand(rest: string[]): Promise<void> {
  const config = loadConfig();
  const args = parseArgs(rest);
  const modelId = routedModelId(args.flags.model, process.env, config.model, activeRouting());
  const model = resolveModel(modelId);
  const repeats = numFlag(args.flags.repeats, "repeats", 1, { min: 1, max: 100, integer: true });
  const suiteName = (args.flags.suite as string) ?? "builtin";
  const tasks: EvalTask[] =
    suiteName === "hard" ? hardSuite : suiteName === "extreme" ? extremeSuite : suiteName === "all" ? [...builtinSuite, ...hardSuite, ...extremeSuite] : builtinSuite;

  if (args.flags.settle === true) {
    // Same footgun as --settle on a durable run, and worth the same warning:
    // eval workspaces are bare mkdtemp directories (eval.ts) and no suite task
    // runs `git init`, so the working-tree fingerprint always comes back
    // undefined, `dirty` is never true, and the settle path cannot fire. Accept
    // the flag but say plainly that it does nothing here.
    process.stderr.write(`${yellow("--settle is ignored on eval runs")} — eval workspaces are not git repos, so there is no working tree to detect as settled.\n`);
  }
  process.stderr.write(`Running ${tasks.length} tasks (${suiteName}) against ${modelId} (${repeats}x)...\n\n`);
  const report = await runEval({
    tasks,
    model,
    repeats,
    ...(args.flags.critic === true || args.flags.settle === true
      ? {
          agentOptions: {
            ...(args.flags.critic === true ? { critic: true } : {}),
            ...(args.flags.settle === true ? { finishWhenSettled: true } : {}),
          },
        }
      : {}),
    onResult: (r) => process.stderr.write(`  [${r.passed ? "PASS" : "FAIL"}] ${r.task} (attempt ${r.attempt + 1}, ${r.steps} steps)\n`),
  });
  process.stdout.write(`\n${formatReport(report)}\n`);
  if (args.flags.json === true) process.stdout.write(`\n${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.passRate === 1 ? 0 : 1);
}

// ---------------------------------------------------------------------------
// support — S19 redacted diagnostic bundle (all logic in src/support.ts)
// ---------------------------------------------------------------------------

/**
 * Thin by design: cli.ts is shared surface, so the command parses its flags,
 * hands the runtime to the assembler, and prints what came back. The bundle's
 * invariants (whitelist, gate, bounds) live in src/support.ts where they are
 * tested.
 */
async function supportCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest, COMMAND_FLAGS.support);
  const config = loadConfig();
  const outDir = (args.flags.out as string | undefined) ?? `ship-support-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const logLines = numFlag(args.flags["log-lines"], "log-lines", 200, { min: 1, max: 2000, integer: true });
  const days = args.flags.days !== undefined ? numFlag(args.flags.days, "days", 7, { min: 1, max: 3650, integer: true }) : undefined;
  const runtime = await makeRuntime(args, config);
  const backupDir = process.env.SHIP_BACKUP_DIR ?? join(process.env.SHIP_ROOT ?? DEFAULT_SHIP_ROOT, "_backups");
  let result;
  try {
    result = await assembleSupportBundle({
      outDir,
      logLines,
      ...(days !== undefined ? { days } : {}),
      store: runtime,
      config: { model: config.model, intake: config.intake, maxConcurrentRuns: config.maxConcurrentRuns, nucleusUrl: config.nucleusUrl },
      docker: defaultDocker(),
      // The doctor report and the latest backup manifest (never the archive)
      // ride along; both degrade to note files inside the bundle.
      doctorJson: async () => renderDoctor(await runDoctor(doctorProbes(args.flags, config))).json,
      backupReceipt: () => latestBackupReceipt(backupDir),
    });
  } finally {
    await runtime.close();
  }
  const counts = Object.entries(result.redactions).sort((a, b) => b[1] - a[1]);
  process.stderr.write(`${green("support bundle")} — ${bold(result.dir)}\n`);
  process.stderr.write(
    counts.length === 0
      ? dim("0 redactions (nothing matched a credential pattern)\n")
      : dim(`${result.redactionTotal} redaction(s): ${counts.map(([kind, n]) => `${kind} ${n}`).join(", ")}\n`),
  );
  if (result.tgz !== undefined) process.stderr.write(`${dim(`hand the vendor: ${bold(result.tgz)}`)}\n`);
  else process.stderr.write(`${yellow("no tar created")} — the bundle directory above is complete; archive it yourself.\n`);
}

// ---------------------------------------------------------------------------
// doctor — S19 install-readiness checks (all logic in src/install-doctor.ts)
// ---------------------------------------------------------------------------

/**
 * The doctor probes every command shares: local checks always, live store
 * checks when a store URL resolves (flag > NUCLEUS_URL > config). The store
 * kind (flag > SHIP_STORE > config) picks the probe dialect and arms the
 * engine-identity check; resolution lives in install-doctor.ts.
 */
function doctorProbes(flags: Record<string, unknown>, config: Config): ReturnType<typeof defaultProbes> {
  const port = Number(process.env.SHIP_WEB_PORT ?? process.env.PORT ?? 7460);
  let store: ReturnType<typeof resolveDoctorStore>;
  try {
    store = resolveDoctorStore(flags, process.env, config);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const probes = defaultProbes({
    env: process.env,
    stateDir: stateDir(),
    recordDirs: recordDirs(),
    webPort: Number.isInteger(port) ? port : 7460,
    nodeVersion: process.version,
  });
  if (store.kind !== undefined) probes.storeKind = store.kind;
  if (store.url !== undefined && store.kind !== "file") {
    probes.storeUrl = store.url;
    // Read-only liveness, the store's clock as the skew reference, and the
    // engine's identity. With no configured store there is nothing to ask:
    // connectivity and skew stay unknown rather than guessed.
    Object.assign(probes, nucleusProbes(store.url, { dialect: store.kind === "postgres" ? "postgres" : "nucleus" }));
  }
  // E7 EV3: the built-in shadow's match/diff counters, from wherever this
  // install keeps its runtime config KV. Read-only; absence is "no history".
  probes.shadowCounters = () => readShadowCountersForDoctor(store.kind, store.url !== undefined && store.kind !== "file" ? store.url : undefined, stateDir());
  return probes;
}

/** Exit 0 only for "ready"; 1 for not-ready or incomplete (unknown is not pass). */
async function doctorCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest, COMMAND_FLAGS.doctor);
  const report = await runDoctor(doctorProbes(args.flags, loadConfig()));
  const rendered = renderDoctor(report);
  if (typeof args.flags.out === "string") writeFileSync(args.flags.out, rendered.json);
  process.stdout.write(args.flags.json === true ? rendered.json : formatDoctor(report));
  if (report.verdict !== "ready") process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// snapshot + restore-check — S19 tail, the CLI half of scripts/ship-backup.sh
// (all logic in src/snapshot.ts)
// ---------------------------------------------------------------------------

async function snapshotCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest, COMMAND_FLAGS.snapshot);
  if (args.positional.length > 0) fail("snapshot takes no positional arguments — everything is a flag");
  const label = (args.flags.label as string | undefined) ?? "manual";
  const shipRoot = (args.flags["ship-root"] as string | undefined) ?? process.env.SHIP_ROOT ?? DEFAULT_SHIP_ROOT;
  const backupDir = (args.flags["backup-dir"] as string | undefined) ?? process.env.SHIP_BACKUP_DIR ?? join(shipRoot, "_backups");
  let result;
  try {
    result = await produceSnapshot({
      shipRoot,
      backupDir,
      label,
      dryRun: args.flags["dry-run"] === true,
      attested: args.flags["i-stopped-writers"] === true,
      docker: defaultSnapshotDocker(),
      log: (line) => process.stderr.write(`${dim(line)}\n`),
    });
  } catch (error) {
    if (error instanceof SnapshotRefusal) fail(error.message);
    throw error;
  }
  for (const note of result.advisory) process.stderr.write(`${yellow(note)}\n`);
  if (result.status === "dry-run") {
    process.stdout.write(`dry-run: would create ${result.dir}/\n`);
    process.stdout.write(`  archive   ${result.archive}  (tar czf of ${join(shipRoot, "accessories", "nucleus", "nucleus-data")})\n`);
    process.stdout.write(`  sidecar   ${result.archive}.sha256\n`);
    process.stdout.write(`  manifest  ${join(result.dir, "manifest.txt")}\n`);
    process.stdout.write("  then checksum-verify + gzip-test the archive\n");
    process.stdout.write("no files written\n");
  } else {
    process.stdout.write(`snapshot complete: ${result.archive} (${result.bytes} bytes, sha256 ${result.sha256})\n`);
    process.stdout.write(`verify:   teploy-ship restore-check ${result.archive}\n`);
    process.stdout.write(`rehearse: scripts/ship-backup.sh rehearse ${result.archive}\n`);
    process.stdout.write("retention is yours: this command never deletes a backup\n");
  }
  if (args.flags.json === true) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

/** Verify without unpacking; exit 0 only for "verified". */
async function restoreCheckCommand(rest: string[]): Promise<void> {
  const args = parseArgs(rest, COMMAND_FLAGS["restore-check"]);
  if (args.positional.length < 1) fail("restore-check needs an archive path");
  if (args.positional.length > 1) fail("restore-check takes one argument");
  const report = await runRestoreCheck(args.positional[0]!);
  process.stdout.write(args.flags.json === true ? `${JSON.stringify(report, null, 2)}\n` : formatRestoreCheck(report));
  if (report.verdict !== "verified") process.exitCode = 1;
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  // Validate against the command's schema up front, so a typo is an error
  // rather than a run with a limit nobody chose.
  if (command !== undefined && COMMAND_FLAGS[command] !== undefined) {
    try {
      parseArgs(rest, COMMAND_FLAGS[command]);
    } catch (error) {
      if (error instanceof ArgError) fail(`${error.message}\n\nSee: teploy-ship (no arguments) for usage.`);
      throw error;
    }
  }
  switch (command) {
    case "--version":
    case "-v":
    case "version":
      // The same answer /health and the discovery document give (src/version.ts).
      process.stdout.write(`${shipVersion()}\n`);
      return;
    case "run":
      return runCommand(rest);
    case "runs":
      return runsCommand(rest);
    case "preflight":
      return preflightCommand(rest);
    case "explain":
      return explainCommand(rest);
    case "enqueue":
      return enqueueCommand(rest);
    case "evidence":
      return evidenceCommand(rest);
    case "project":
      return projectCommand(rest);
    case "policy":
      return policyCommand(rest);
    case "tool":
      return toolCommand(rest);
    case "placement":
      return placementCommand(rest);
    case "audit":
      return auditCommand(rest);
    case "resume":
      return resumeCommand(rest);
    case "approve":
      return decideCommand(rest, true);
    case "deny":
      return decideCommand(rest, false);
    case "answer":
      return answerCommand(rest);
    case "cancel":
      return cancelCommand(rest);
    case "inbox":
      return inboxCommand(rest);
    case "fix":
      return fixCommand(rest);
    case "join":
      return joinCommand(rest);
    case "worker":
      return workerCommand(rest);
    case "web":
      return webCommand(rest);
    case "support":
      return supportCommand(rest);
    case "doctor":
      return doctorCommand(rest);
    case "snapshot":
      return snapshotCommand(rest);
    case "restore-check":
      return restoreCheckCommand(rest);
    case "eval":
      return evalCommand(rest);
    default:
      process.stderr.write(USAGE + "\n");
      process.exit(2);
  }
}

main().catch((error) => {
  process.stderr.write(`${red("error:")} ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
