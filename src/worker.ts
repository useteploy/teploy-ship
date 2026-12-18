import { recoverLaunches } from "./launch-journal.js";
import { intakeJourney } from "./journeys.js";
import { sweepSchedulesForWorker, sweepScheduleDigests } from "./workflow-schedules.js";
import { serveWorkspaceRequests } from "./workspace-requests.js";
import { clearLiveView, liveViewEnabled, serveLiveDiffs } from "./live-view.js";
import { loadTakeover } from "./takeover.js";
import { sweepIncidents, sweepIncidentRecovery, sweepIncidentAutoDiagnose, type IncidentDeliveryFact, type IncidentEvidenceReaders, type IncidentRecoveryReader } from "./incidents.js";
import { launchNext, listCoordinations } from "./coordination.js";
import { policyFromEnv as workspacePolicyFromEnv } from "./repo-policy.js";
import { NondeterminismError, completeSleep, executeRunExclusive } from "@neutron-build/workflow";
import type { RunOutcome, WorkflowEvent } from "@neutron-build/workflow";
import type { ModelAdapter } from "@neutron-build/ai";

import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { durableAgent } from "./durable.js";
import { repoLockKey } from "./repository-scope.js";
import { resolveApprovalPolicy } from "./approval.js";
import { externalAdapters } from "./harness-external.js";
import { harnessCredentialResolver } from "./harness-credentials.js";
import { acpAdapters } from "./harness-acp.js";
import { isAskEvent, pendingQuestion } from "./ask.js";
import { hostRunner, previewTargetFromEnv, sweepStalePreviewCheckouts } from "./deploy.js";
import { gitOutsideSandbox, sweepGitStaging } from "./git-outside.js";
import type { CommandRunner } from "./deploy.js";
import { parseSupersededMark, previewSupersededKey } from "./preview-supersede.js";
import { telemetryTargetFromEnv } from "./observe.js";
import { readServiceHealth } from "./observe.js";
import { observeBaseFromEnv } from "./observe-endpoint.js";
import { testTargetFromEnv } from "./tests.js";
import type { ExecutorProvider, RunUsage, SandboxOverrides } from "./durable.js";
import { enqueueRun, proposeExternal } from "./runtime.js";
import { changeClassRequired, sweepBulletin } from "./bulletin.js";
import { parseSandboxUrls } from "./sandbox-pool.js";
import { sweepThreadWarm, threadWarmStore, warmThreadEnabled } from "./thread-warm.js";
import { parkSnapshotSweeper } from "./snapshot-gc.js";
import { releaseTerminalWorkspaces, resolveSandboxReapMode, sandboxReaper } from "./sandbox-reap.js";
import { attributionsFrom } from "./attributed-spend.js";
import {
  deliveryFromEvents,
  executeDelivery,
  executeDeliveryRollback,
  isStaleExecuting,
  isStaleRollbackExecuting,
  readBackDelivery,
  reconcileStaleRollback,
  unknownEscalation,
} from "./delivery.js";
import { deployAdapterFlagOn, teployDeliveryAdapterFactory } from "./teploy-adapter.js";
import { intakeActor } from "./actor.js";
import type { NucleusShipRuntime, ShipRuntime } from "./runtime.js";
import type { RunMeta } from "./run-store.js";
import type { NucleusPgwire } from "./nucleus-pgwire.js";
import type { IntakeStore, IntakePolicy, IntakeTask } from "./intake.js";
import type { SourcePolicy } from "./policies.js";
import type { Project, ProjectStore } from "./projects.js";
import { resolveProject, projectReference } from "./projects.js";
import {
  DEFAULT_MAX_INODE_USED_PCT,
  DEFAULT_MAX_LOAD_PER_CPU,
  DEFAULT_MIN_FREE_DISK_MB,
  DEFAULT_MIN_FREE_MB,
  capacityPlan,
  describeCapacity,
  hostHold,
  hostLoad,
  loadGateLimits,
  sandboxHostFromEnv,
  sandboxLimitsFor,
} from "./host-load.js";
import type { Capacity, HostHold, HostLimits, HostLoad, SandboxLocalityKind } from "./host-load.js";
import { classAwareMemoryMB, classMemoryDeltaMB, resourceClassOf, type ResourceClass } from "./resource-class.js";
import { autoAllowedNow, formatWindow, windowFor } from "./governance.js";
import type { Windows } from "./governance.js";
import { makeObserveEmitter } from "./observe.js";
import { multiNotifier, projectNotifier, scanReport, slackNotifier, webhookNotifier } from "./notify.js";
import type { RunNotification, RunOrigin } from "./notify.js";
import { pushDiffFromEvents, surfacedTestIntegrity } from "./test-integrity-surface.js";
import { NucleusAkirooReceipts } from "./akiroo-receipts.js";
import { ladderRungsFromEvents, type Rung } from "./ladder.js";
import { runVerificationSummary, verificationFactsFromEvents } from "./verification-summary.js";
import type { ParsedFindings } from "./findings.js";
import { NucleusOutbox, flushOutbox, notificationId } from "./outbox.js";
import type { Outbox } from "./outbox.js";
import type { SpendStore } from "./spend.js";
import { utcDay } from "./spend.js";
import { resolveBudgetGate } from "./budget-gate.js";
import type { BudgetGate } from "./budget-gate.js";
import { NucleusAdmission } from "./admission.js";
import type { AdmissionControl } from "./admission.js";
import type { RepoPolicyConfig } from "./repo-policy.js";
import { credentialWarnings, forgeOrigins, policyFromEnv } from "./repo-policy.js";
import {
  colocationOverrideNotice,
  colocationOverridden,
  colocationRefusal,
  detectForgeColocation,
  sandboxLocality,
  type SandboxProbe,
} from "./colocation.js";
import {
  akirooConnectorRefusal,
  akirooRefFrom,
  akirooTokenPrint,
  makeAkirooDecider,
  makeAkirooState,
  resolveAkirooTarget,
  sweepAkiroo,
} from "./akiroo.js";
import type { AkirooSweepDeps } from "./akiroo.js";
import { registerProject } from "./akiroo-project.js";
import type { CodeSearch } from "./code-index.js";
import { costUSD, isPricedModel } from "./pricing.js";
import { UPGRADE_HOLD_EVENT, replayDrift, upgradeHoldReason } from "./step-fingerprint.js";
import { makeObserveLogEmitter, selfwatchOnce, WarningGate } from "./selfwatch.js";
import { prWatchEnabled, prWatchIntervalSec, sweepPrWatch } from "./pr-watch.js";

export type { IntakePolicy } from "./intake.js";

export interface WorkerOptions {
  runtime: NucleusShipRuntime;
  model: ModelAdapter;
  /** Model id recorded on runs the intake sweep launches (also prices their spend). */
  modelId?: string;
  /**
   * Builds the vision-model adapter an image look routes to, from the model
   * id the run input recorded (SHIP_LOOK_IMAGE_MODEL at enqueue). Wired by
   * the CLI like `model` itself; absent on a worker that cannot reach a
   * vision model, where image looks refuse honestly (see durable.ts).
   */
  lookImageModel?: (modelId: string) => ModelAdapter;
  /** Builds the adapter for a run whose input names its own model (DT1, durable.ts modelFor). */
  modelFor?: (modelId: string) => ModelAdapter;
  executor: ExecutorProvider;
  /** The agent's working directory inside its executor. */
  workdir: string;
  /** Poll interval for due runs (default 5s). */
  intervalMs?: number;
  /** Deploy token for repo runs (clone/push/PR). */
  gitToken?: string;
  /** Token used instead for github.com repos (SHIP_GITHUB_TOKEN). */
  githubToken?: string;
  /** Repository allowlist + per-origin credentials (defaults to the environment). */
  repoPolicy?: RepoPolicyConfig;
  /** Per-source intake policies; unlisted sources default to "propose". */
  intakePolicies?: Record<string, IntakePolicy>;
  /** Nucleus code index behind repo-index refresh + the ```search action. */
  codeSearch?: CodeSearch;
  /** Auto-launches allowed per source per day (default 10, process-local). */
  dailyAutoLimit?: number;
  /**
   * OVERRIDE for the ceiling on simultaneously-executing runs (or
   * SHIP_MAX_CONCURRENT_RUNS / --max-concurrent). Unset is the normal case:
   * the ceiling is then DERIVED from what the box has (capacityPlan in
   * host-load.ts) and re-derived on every heartbeat, so adding RAM, cores or
   * disk raises it and a squeeze lowers it without anyone touching a knob.
   * A run that would exceed the ceiling is deferred — its task stays proposed
   * and a later sweep picks it up. Parked runs still hold a slot (conservative).
   */
  maxConcurrentRuns?: number;
  /** Load-aware admission thresholds (host-load.ts); env SHIP_MIN_FREE_MB / SHIP_MAX_LOAD_PER_CPU. */
  minFreeMB?: number;
  maxLoadPerCpu?: number;
  /** Disk-aware admission on the docker root; env SHIP_MIN_FREE_DISK_MB / SHIP_MAX_INODE_USED_PCT. */
  minFreeDiskMB?: number;
  maxInodeUsedPct?: number;
  /**
   * Per-source daily spend cap in USD (default 10, or SHIP_DAILY_BUDGET_USD;
   * <= 0 disables). Enforced ALONGSIDE the count cap: a source whose
   * accumulated spend today already meets its budget is refused.
   */
  dailyBudgetUSD?: number;
  /** Per-source budget overrides (USD/day) taking precedence over dailyBudgetUSD. */
  intakeBudgets?: Record<string, number>;
  /** Fleet-wide admission control. Defaults to the Nucleus-backed implementation. */
  admission?: AdmissionControl;
  /** Hard per-run spend ceiling in USD (0 = off, or SHIP_MAX_RUN_COST_USD). */
  maxRunCostUSD?: number;
  /** Durable notification outbox. Defaults to the Nucleus-backed implementation. */
  outbox?: Outbox;
  /**
   * Budget held per in-flight run until its real cost is known (default 0.50,
   * or SHIP_ESTIMATED_RUN_COST_USD). Only affects how conservatively the daily
   * budget admits concurrent launches; settlement always records actual cost.
   */
  estimatedRunCostUSD?: number;
  /**
   * Turn budget for a durable run (default 40, or SHIP_MAX_STEPS). Every
   * webhook-, Inbox- and sweep-launched run shares this ceiling; the daily
   * spend caps are what actually bound cost, so this only needs to be high
   * enough that real work is not cut off mid-task.
   */
  maxSteps?: number;
  log?: (line: string) => void;
}

/**
 * The observed-recovery loop's health reader (S17 completion): reads ONE
 * service's RED numbers over the last poll window through the share-token
 * surface. Built from the family env contract's base URL (OBSERVE_ENDPOINT,
 * the OTLP spelling, or the deprecated OBSERVE_URL — observe-endpoint.ts)
 * plus OBSERVE_READ_TOKEN only — the service
 * comes from each incident's own attribution at call time, so unlike
 * telemetryTargetFromEnv there is no OBSERVE_SERVICE/OBSERVE_REPO floor (and
 * `repo` is carried as the incident's attributed repo, keeping the
 * wrong-service lesson recorded on TelemetryTarget.repo honored: the read is
 * only ever judged against the incident that named the service). Unset env ⇒
 * undefined ⇒ the sweep leg is inert.
 */
function incidentRecoveryReader(env: NodeJS.ProcessEnv = process.env): IncidentRecoveryReader | undefined {
  // The base URL follows the family env contract (observe-endpoint.ts:
  // OBSERVE_ENDPOINT, the OTLP spelling, or the deprecated OBSERVE_URL); the
  // credential stays the share token.
  const base = observeBaseFromEnv(env);
  const token = (env.OBSERVE_READ_TOKEN ?? "").trim();
  if (base === null || token === "") return undefined;
  const url = base.base;
  const windowMs = (Number(env.SHIP_INCIDENT_RECOVERY_POLL_SECONDS) > 0
    ? Number(env.SHIP_INCIDENT_RECOVERY_POLL_SECONDS)
    : 60) * 1_000;
  return (service, metric) => {
    // Only the error family is watchable (incidents.ts's
    // recoveryMetricWatchable); the read is generic and the metric decides.
    void metric;
    return readServiceHealth(
      { url, token, service, repo: `incident:${service}` },
      new Date(Date.now() - windowMs),
      new Date(),
    );
  };
}

/**
 * EV5 (E7.2 W2): SHIP_INCIDENT_EVIDENCE=on gates the diagnosis-evidence
 * wiring. Read HERE rather than in incidents.ts because incidents.ts is
 * loaded from the browser bundle (see its header) and must not touch env.
 */
export function incidentEvidenceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.SHIP_INCIDENT_EVIDENCE ?? "").trim().toLowerCase() === "on";
}

/**
 * The opt-in read-only auto-diagnosis leg's worker gate. Only the exact value
 * `on` enables it; each project must ALSO opt in (incidentAutoDiagnoseMinutes).
 */
export function incidentAutoDiagnoseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.SHIP_INCIDENT_AUTO_DIAGNOSE ?? "").trim().toLowerCase() === "on";
}

/** Deployment-wide cap on auto-started diagnoses per rolling hour (default 3). */
export function incidentAutoDiagnoseMaxPerHour(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.SHIP_INCIDENT_AUTO_DIAGNOSE_MAX_PER_HOUR);
  return Number.isInteger(n) && n > 0 ? n : 3;
}

/** The delivery-store view incidentEvidenceDeps reads: delivery.ts's DeliveryStore, structural. */
export type IncidentDeliveryRecords = {
  list(limit?: number): Promise<readonly { repo: string; updatedAt: string; mergedSha?: string; state: string }[]>;
};

/**
 * EV5: the evidence readers a diagnosis enqueue passes to diagnoseIncident —
 * the SAME share-token health reader the recovery sweep above uses, plus
 * Ship's own delivery records for the attributed repo (mapped to the
 * structural shape incidents.ts accepts; the repo filter and the
 * wrong-service guard live in gatherIncidentEvidence, with the tests).
 *
 * Undefined when the flag is off (the diagnosis task, its recorded input and
 * the stored record are byte-identical to pre-EV5), and when neither reader
 * can be built (no Observe read credential and no delivery store): an
 * evidence block of nothing-but-unknowns would state only that the wiring is
 * absent, which the operator already knows. One-sided wiring is fine — the
 * missing half becomes an honest unknown in the evidence.
 */
export function incidentEvidenceDeps(
  runtime: { deliveryRecords?: IncidentDeliveryRecords },
  env: NodeJS.ProcessEnv = process.env,
): IncidentEvidenceReaders | undefined {
  if (!incidentEvidenceEnabled(env)) return undefined;
  const readHealth = incidentRecoveryReader(env);
  const records = runtime.deliveryRecords;
  if (readHealth === undefined && records === undefined) return undefined;
  return {
    ...(readHealth !== undefined ? { readHealth } : {}),
    ...(records !== undefined
      ? {
          recentDeliveries: async (repo: string): Promise<readonly IncidentDeliveryFact[]> =>
            (await records.list(200)).map((d) => ({
              repo: d.repo,
              at: d.updatedAt,
              ...(d.mergedSha !== undefined && d.mergedSha !== "" ? { revision: d.mergedSha } : {}),
              state: d.state,
            })),
        }
      : {}),
  };
}

/**
 * Sum every model call recorded in a run's step log.
 *
 * A completed run reports its own total in the workflow output, but a FAILED or
 * CANCELLED one never gets to return anything — and those runs still made paid
 * model calls. Reading usage out of the recorded steps means cost is recovered
 * from whatever the run got through, which is what a spend cap has to count.
 * Steps that record usage: turn-N-think, turn-N-condense, turn-N-critic,
 * plan-think — all of them shaped { text, usage }.
 */
export function usageFromEvents(events: WorkflowEvent[]): RunUsage | undefined {
  const total: RunUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let found = false;
  for (const event of events) {
    if (event.type !== "step-completed") continue;
    const usage = (event.data as { result?: { usage?: RunUsage } } | undefined)?.result?.usage;
    if (usage === undefined || typeof usage !== "object") continue;
    found = true;
    total.inputTokens += usage.inputTokens ?? 0;
    total.outputTokens += usage.outputTokens ?? 0;
    total.totalTokens += usage.totalTokens ?? 0;
    if (usage.cacheReadTokens !== undefined) total.cacheReadTokens = (total.cacheReadTokens ?? 0) + usage.cacheReadTokens;
    if (usage.cacheWriteTokens !== undefined) total.cacheWriteTokens = (total.cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
    // One unpriced leg makes the run unpriced: a dollar total that silently
    // omitted part of the work would understate it (P5-3).
    if (usage.priced === false) total.priced = false;
    if (typeof usage.costUSD === "number" && total.priced !== false) total.costUSD = (total.costUSD ?? 0) + usage.costUSD;
  }
  if (found && total.priced === false) delete total.costUSD;
  return found ? total : undefined;
}

/** Extract terminal status + summed usage from a run's event log. */
export function readOutcome(events: WorkflowEvent[]): { terminal: boolean; usage?: RunUsage } {
  const terminal = events.find(
    (e) => e.type === "run-completed" || e.type === "run-failed" || e.type === "run-cancelled",
  );
  if (terminal === undefined) return { terminal: false };
  if (terminal.type === "run-completed") {
    const usage = (terminal.data as { output?: { usage?: RunUsage } } | undefined)?.output?.usage;
    if (usage !== undefined) return { terminal: true, usage };
  }
  // Failed/cancelled (or a completed run from before usage was reported):
  // reconstruct from the steps so the spend is not silently written off.
  const reconstructed = usageFromEvents(events);
  return reconstructed !== undefined ? { terminal: true, usage: reconstructed } : { terminal: true };
}

/**
 * L7: the origin an intake-launched run records. `source` and `dedupeKey` are
 * the task's own; `workItemRef` is recovered from the Akiroo footer the issue
 * body carries (AKIROO_REF_MARKER), which rides into the task's detail.
 */
export function intakeOrigin(task: Pick<IntakeTask, "source" | "dedupeKey" | "detail">): RunOrigin {
  const workItemRef = akirooRefFrom(task.detail);
  return { source: task.source, dedupeKey: task.dedupeKey, ...(workItemRef !== undefined ? { workItemRef } : {}) };
}

/**
 * What every notification about a run carries, read off its `run-started`
 * input: the repo, the task text, the origin and — for a scan — the mode.
 * All materialised at enqueue, so this is a read, never a derivation.
 */
export function notificationContext(events: WorkflowEvent[]): Pick<RunNotification, "repo" | "task" | "origin" | "mode" | "question"> {
  const started = events.find((e) => e.type === "run-started");
  const input = (started as { data?: { input?: { repo?: string; task?: string; origin?: RunOrigin; mode?: string } } } | undefined)
    ?.data?.input;
  const question = pendingQuestion(events);
  return {
    ...(input?.repo !== undefined ? { repo: input.repo } : {}),
    ...(input?.task !== undefined ? { task: input.task } : {}),
    ...(input?.origin !== undefined ? { origin: input.origin } : {}),
    ...(input?.mode === "scan" ? { mode: "scan" as const } : {}),
    ...(question !== undefined ? { question } : {}),
  };
}


/**
 * What a TERMINAL notification adds: the pull request when the run opened one,
 * and for a scan the findings block (L7) — the recorded `scan-findings` step
 * plus the run's final write-up, bounded to the webhook payload budget.
 */
export function terminalContext(events: WorkflowEvent[]): Pick<RunNotification, "pr" | "findings" | "outcome"> {
  const done = events.find((e) => e.type === "run-completed");
  const output = (done?.data as { output?: { pr?: string; summary?: string; status?: string } } | undefined)?.output;
  const step = events.find((e) => e.type === "step-completed" && e.name === "scan-findings");
  const parsed = (step?.data as { result?: ParsedFindings } | undefined)?.result;
  return {
    ...(output?.pr !== undefined ? { pr: output.pr } : {}),
    // The agent's own result status. A max-steps run completes the workflow
    // and, with a diff, publishes a DRAFT — to a consumer reading only
    // `status: "completed"` that looked identical to a finished run, and with
    // no diff it looked like nothing at all (Akiroo, 2026-09-05).
    ...(typeof output?.status === "string" && output.status !== "" ? { outcome: output.status } : {}),
    ...(parsed !== undefined
      ? {
          findings: scanReport(
            { found: parsed.found === true, findings: Array.isArray(parsed.findings) ? parsed.findings : [], errors: Array.isArray(parsed.errors) ? parsed.errors : [] },
            output?.summary ?? "",
          ),
        }
      : {}),
  };
}

/**
 * The contract-2 block (change_class, verification, merged), read off the
 * event log. Shared by the park branch and the terminal branch deliberately:
 * an `approve-merge` park is exactly the message whose evidence a decision
 * needs — the rungs and the paragraph ARE the case for merging — and building
 * them twice would be two places to disagree about the same run.
 *
 * The rungs prefer the recorded `ladder` step; a run without one gets the
 * list derived from its steps (ladder.ts ladderRungsFromEvents), so a
 * pre-ladder run still reports the verification it did record rather than
 * nothing. The summary is S-B's paragraph (verification-summary.ts), rendered
 * from the same log.
 */
export function verificationContext(events: WorkflowEvent[]): Pick<RunNotification, "changeClass" | "verification" | "merged"> {
  const facts = verificationFactsFromEvents(events);
  const changeClass = facts.changeClass?.class;
  const ladderStep = events.find((e) => e.type === "step-completed" && e.name === "ladder");
  const recorded = (ladderStep?.data as { result?: unknown } | undefined)?.result;
  const rungs = Array.isArray(recorded) ? (recorded as Rung[]) : ladderRungsFromEvents(events);
  return {
    ...(facts.changeClass !== undefined && (changeClass === "trivial" || changeClass === "normal" || changeClass === "serious")
      ? { changeClass }
      : {}),
    ...(facts.changeClass !== undefined || ladderStep !== undefined || facts.tests !== undefined || facts.preview !== undefined
      ? { verification: { rungs, summary: runVerificationSummary(events) } }
      : {}),
    ...(facts.merge?.kind === "merged" ? { merged: true } : {}),
  };
}

export interface IntakeSweepDeps {
  intake: Pick<IntakeStore, "list" | "setState" | "claim">;
  spend: SpendStore;
  /** SHIP_BUDGET_RESERVATION ledger (budget-gate.ts). Absent = flag off = the code below is unchanged. */
  budgetGate?: BudgetGate;
  /** Fleet-wide slots and counters (see admission.ts). */
  admission: AdmissionControl;
  policies: Record<string, IntakePolicy>;
  /**
   * Auto windows (governance.ts). Outside a source's window an "auto" task is
   * treated as "propose": it stays in the Inbox for a human. Absent = always.
   */
  windows?: Windows;
  dailyAutoLimit: number;
  maxConcurrentRuns: number;
  /** Per-source daily budget in USD; <= 0 disables the cap for that source. */
  budgetFor: (source: string) => number;
  /**
   * Project records (projects.ts): a task from a repo whose project sets a
   * sourcePolicy follows THAT instead of its source's, and a project budget
   * is checked in place of the source's for that task. Absent = sources only.
   */
  projects?: Pick<ProjectStore, "list">;
  /** What one run is assumed to cost while it is in flight (budget reservation). */
  estimatedRunCostUSD: number;
  /** Runs this worker launched that may still be executing: runId -> source. */
  inFlight: Map<string, string>;
  /** Terminal-check for a launched run (from its event log). */
  outcomeOf: (runId: string) => Promise<{ terminal: boolean }>;
  /** Enqueue a proposed task as a run under a runId the caller already reserved against. */
  launch: (task: IntakeTask, runId: string) => Promise<void>;
  /** Mint a run id. Injected so tests are deterministic. */
  newRunId: () => string;
  now: () => Date;
  log: (line: string) => void;
}

/**
 * One intake sweep. It (1) releases the fleet resources of any run this worker
 * launched that has since finished, then (2) auto-launches proposed tasks for
 * "auto" sources under three limits that are now FLEET-WIDE rather than
 * per-process: the daily launch count, the concurrency ceiling, and the
 * per-source daily spend budget. A task blocked by any of them stays proposed.
 *
 * Acquisition order is chosen so a late refusal can be undone. The task claim
 * and the concurrency slot are both releasable, and the budget hold is
 * releasable; the daily launch count is NOT (it is a one-way counter), so it is
 * taken last, immediately before the launch that consumes it.
 */
const identityLogged = new Set<string>();

export async function sweepIntake(deps: IntakeSweepDeps): Promise<void> {
  const today = utcDay(deps.now());

  // 1) A finished run gives back its concurrency slot and its budget hold.
  // Spend is NOT settled here — the worker's onComplete does that for every
  // run, whatever launched it. Settling in both places would double-count.
  for (const [runId] of [...deps.inFlight]) {
    const outcome = await deps.outcomeOf(runId);
    if (!outcome.terminal) continue;
    deps.inFlight.delete(runId);
    await deps.admission.releaseSlot(runId);
  }

  // 2) Launch, if any source or project is configured "auto".
  const projects = new Map<string, Project>();
  for (const p of (await deps.projects?.list()) ?? []) projects.set(projectReference(p), p);
  const projectOf = (task: IntakeTask): Project | undefined => task.repo ? resolveProject([...projects.values()],task.repo) ?? undefined : undefined;
  const anyAuto = Object.values(deps.policies).some((p) => p === "auto") || [...projects.values()].some((p) => p.sourcePolicy === "auto");
  if (!anyAuto) return;

  const parkedOutsideWindow = new Set<string>();
  for (const task of await deps.intake.list("proposed")) {
    // Team submissions explicitly request human approval, even on auto projects.
    if (task.source === "team-request") continue;
    let project: Project | undefined;
    try { project = projectOf(task); }
    catch (error) {
      // Logged once per task per process: the sweep repeats every few seconds
      // and the task stays proposed until an operator binds the project.
      if (!identityLogged.has(task.taskId)) {
        identityLogged.add(task.taskId);
        deps.log(`[worker] intake: project identity unresolved for ${task.repo ?? "(no repo)"}; task ${task.taskId} stays proposed: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }
    if ((project?.sourcePolicy ?? deps.policies[task.source]) !== "auto") continue;
    // Outside its window an auto source is a propose source: the task waits
    // for a human, nothing is claimed, and the next in-window sweep takes it.
    if (!autoAllowedNow(deps.windows ?? {}, task.source, deps.now())) {
      if (!parkedOutsideWindow.has(task.source)) {
        parkedOutsideWindow.add(task.source);
        const w = windowFor(deps.windows ?? {}, task.source)!;
        deps.log(`[worker] intake: ${task.source} is outside its auto window (${formatWindow(w)}); tasks stay proposed`);
      }
      continue;
    }

    // Claim first: two workers sweeping the same proposed list must collapse to
    // one run. Losing just means someone else got there — take no resources.
    const runId = task.runId ?? deps.newRunId();
    if (!(await deps.intake.claim(task.taskId, runId))) continue;
    let slotTaken = false;
    let holdTaken = false;
    let launchStarted = false;
    try {
      if (!(await deps.admission.acquireSlot(runId, deps.maxConcurrentRuns))) {
        deps.log(
          `[worker] intake: fleet at the concurrency ceiling (${deps.maxConcurrentRuns}); ${task.taskId} stays proposed`,
        );
        await deps.intake.setState(task.taskId, "proposed");
        break; // no slots for anyone this sweep
      }
      slotTaken = true;

      const budget = project?.dailyBudgetUSD ?? deps.budgetFor(task.source);
      if (budget > 0) {
        // Reserve BEFORE reading the total, so two workers admitting at once
        // see each other's commitment instead of both reading the same room.
        await deps.spend.reserve(runId, task.source, today, deps.estimatedRunCostUSD);
        holdTaken = true;
        const committed = await deps.spend.get(task.source, today);
        // Shadow/on only: the reservation ledger judges the same admission. It
        // can deny only in `on` mode; otherwise it records and the existing
        // verdict below stands.
        const gated = deps.budgetGate
          ? await deps.budgetGate.admit({
              runId, source: task.source, day: today, budgetUSD: budget, estimateUSD: deps.estimatedRunCostUSD,
              existingAllowed: !(committed > budget), existingCommittedUSD: committed,
            })
          : undefined;
        if (committed > budget || gated?.allow === false) {
          deps.log(
            `[worker] intake: ${task.source} would exceed its daily budget ($${budget.toFixed(2)}; committed $${Math.max(committed, gated?.ledgerCommittedUSD ?? 0).toFixed(2)}); ${task.taskId} stays proposed`,
          );
          await deps.intake.setState(task.taskId, "proposed");
          continue;
        }
      }

      if (!(await deps.admission.takeDailyLaunch(task.source, today, deps.dailyAutoLimit))) {
        deps.log(`[worker] intake: ${task.source} hit the daily auto cap (${deps.dailyAutoLimit}); ${task.taskId} stays proposed`);
        await deps.intake.setState(task.taskId, "proposed");
        continue;
      }

      launchStarted = true;
      await deps.launch(task, runId);
      await deps.intake.setState(task.taskId, "launched", runId);
      deps.inFlight.set(runId, task.source);
      slotTaken = false; // the run owns it now; released when it finishes
      holdTaken = false; // released at settlement
      deps.log(`[worker] intake: auto-launched ${task.taskId} (${task.source}) as ${runId}`);
    } catch (error) {
      // Once enqueue begins the outcome may be unknown. Keep the task and
      // reservations tied to this identity; recovery publishes accepted intents.
      // No-events-yet cannot distinguish a slow caller from a dead process.
      if (launchStarted) {
        slotTaken = false;
        holdTaken = false;
        deps.inFlight.set(runId, task.source);
      } else {
        await deps.intake.setState(task.taskId, "proposed").catch(() => {});
      }
      throw error;
    } finally {
      if (slotTaken) await deps.admission.releaseSlot(runId).catch(() => {});
      if (holdTaken) {
        await deps.spend.release(runId).catch(() => {});
        await deps.budgetGate?.release(runId);
      }
    }
  }
}

/**
 * Exactly-once claim on a run's TERMINAL outcome, fleet-wide.
 *
 * Overlapping ticks can both observe the same completed run: a tick's due()
 * snapshot can predate the index write, and replaying a completed log returns
 * its recorded outcome again — so onComplete fires twice and would settle the
 * run's spend twice (observed live on 2026-08-24: one run, two
 * "cost $0.0128 recorded" lines). The KV claim decides a single winner across
 * workers and ticks; false means another tick already processed this outcome.
 *
 * A KV failure answers FALSE rather than true, deliberately: skipping a settle
 * under-counts spend, processing it twice over-counts, and a budget cap
 * over-reacting to phantom spend is the failure an operator cannot debug from
 * outside. Parks never claim — a run may park and resume repeatedly, and their
 * side effects are already idempotent.
 */
export interface TerminalClaim {
  (runId: string): Promise<boolean>;
  /**
   * Give a claim back. For the winner whose side effects then FAILED: a
   * settle that dies after winning the claim would otherwise be lost for good
   * — the run is no longer due, so nothing fires handleComplete again, and
   * the claim key says "done" to anyone who looks. Releasing makes the state
   * honest (unsettled and unclaimed) so a later pass can settle it. Only the
   * holder's own value is deleted (compare-and-delete), never a rival's.
   */
  release: (runId: string) => Promise<void>;
}

export function makeTerminalClaim(
  runtime: { kind: "file" | "nucleus" | "postgres"; owner: string; db?: NucleusPgwire },
  host: string,
): TerminalClaim {
  const doneLocally = new Set<string>();
  const value = `${runtime.owner}:${host}`;
  const claim = (runId: string): Promise<boolean> => {
    if (runtime.kind !== "file" && runtime.db !== undefined) {
      return runtime.db.kv
        .setNX(`ship:done:${runId}`, value, { ttl: 7 * 24 * 60 * 60 })
        .catch(() => false);
    }
    if (doneLocally.has(runId)) return Promise.resolve(false);
    doneLocally.add(runId);
    return Promise.resolve(true);
  };
  claim.release = async (runId: string): Promise<void> => {
    if (runtime.kind !== "file" && runtime.db !== undefined) {
      await runtime.db.kv.cdel(`ship:done:${runId}`, value).catch(() => false);
      return;
    }
    doneLocally.delete(runId);
  };
  return claim;
}

/**
 * Run `fn` up to `attempts` times, waiting `delayMs` (doubling) between tries.
 *
 * For the store reads and writes inside a terminal settle. Under load the
 * pool surfaces a transient rejection (pg-pool rejecting with `undefined`,
 * seen as "Cannot read properties of undefined (reading 'name')"), and a
 * settle that gives up on the first one loses the run's cost from the ledger
 * for good: measured 2026-08-25, 1 of 45 runs, $0.0278 in the audit and
 * absent from the budget.
 */
export async function retrying<T>(
  fn: () => Promise<T>,
  opts: { attempts: number; delayMs: number; onRetry?: (attempt: number, error: unknown) => void },
): Promise<T> {
  let delay = opts.delayMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= opts.attempts) throw error;
      opts.onRetry?.(attempt, error);
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay *= 2;
    }
  }
}

/**
 * The repo a run serialises on (C7), read from its own log: the repo URL in
 * its recorded input, normalised the way repo memory keys it, so every run
 * against the same repository contends on the same string whatever surface
 * enqueued it.
 *
 * Undefined for a run with no repo — nothing to contend over — and
 * deliberately undefined for a SCAN: a scan publishes nothing (L2 / D3), so
 * it cannot touch the shared mutable surface (the repo's branches) the lock
 * exists to protect, and holding a read-only audit behind a fix run would
 * delay it for nothing. A repo URL the parser refuses still serialises on its
 * raw form; the lock key only has to be consistent, not canonical. Forge
 * spellings that differ only by case share one key (S01-3, repoLockKey).
 */
export function repoLockKeyOf(events: readonly WorkflowEvent[]): string | undefined {
  const started = events.find((e) => e.type === "run-started");
  const input = (started as { data?: { input?: { repo?: string; mode?: string } } } | undefined)?.data?.input;
  const repo = input?.repo;
  if (repo === undefined || repo === "") return undefined;
  if (input?.mode === "scan") return undefined;
  try {
    return repoLockKey(repo);
  } catch {
    return repo;
  }
}

/**
 * The run's resource class (resource-class.ts), read from its recorded input
 * the same way repoLockKeyOf reads the repo: a fact of the log, so admission
 * accounting and a replay always agree on what a run is.
 */
export function runResourceClassOf(events: readonly WorkflowEvent[]): ResourceClass {
  const started = events.find((e) => e.type === "run-started");
  const input = (started as { data?: { input?: { look?: boolean } } } | undefined)?.data?.input;
  return resourceClassOf(input);
}

/**
 * Launch due runs up to the concurrency ceiling, and no further.
 *
 * This is the P3-4 seam: behaviour AT the cap is QUEUE, never drop — the runs
 * not launched are simply still in the due list, and the next pass picks them
 * up when a slot frees. Returned is how many were launched this pass.
 *
 * A run is OFFERED at most once per pass: a run this pass launched but could
 * not run (another worker's lease, the upgrade fence, another run holding its
 * repo per C7) resolves without ever entering `inflight`, so without this
 * bound the find below would re-pick it immediately and one pass would spin
 * on store loads until something outside it changed. The next pass — the
 * tick, or the progress callback of a run that did run — is soon enough.
 */
export async function launchDueBounded(deps: {
  due: () => Promise<Array<{ runId: string; sleeping: boolean }>>;
  inflight: ReadonlySet<string>;
  launching: ReadonlySet<string>;
  maxConcurrent: number;
  /**
   * Load-aware admission (C2): does the HOST have room for one more run right
   * now? Checked before every launch, so a pass that starts with room stops
   * the moment the box does not. Absent = only the ceiling applies.
   */
  hostOk?: () => boolean;
  launch: (runId: string, sleeping: boolean) => void;
}): Promise<number> {
  let launched = 0;
  const offered = new Set<string>();
  // A run occupies ONE slot however many sets it is in. During execution it is
  // in both: `launching` from launch until driveOne returns, `inflight` from
  // lease-won until completion. Summing the two sizes counted every executing
  // run twice, and the worker held at ~half the configured ceiling under load
  // (measured 2026-08-25: ceiling 4, never more than 2-3 in flight).
  const occupied = (): number => new Set([...deps.inflight, ...deps.launching]).size;
  while (occupied() < deps.maxConcurrent && (deps.hostOk?.() ?? true)) {
    const due = await deps.due();
    const next = due.find((d) => !deps.inflight.has(d.runId) && !deps.launching.has(d.runId) && !offered.has(d.runId));
    if (next === undefined) break;
    offered.add(next.runId);
    deps.launch(next.runId, next.sleeping);
    launched += 1;
  }
  return launched;
}

/**
 * Stamp the moment this worker first took the run (D4-a / S28): the
 * queue-wait half of run-timing.ts's admission split. Written to run META,
 * never the event log, so replay is untouched and this write cannot change
 * what a replaying worker observes.
 *
 * Write-once, and never for a run that is already terminal: the FIRST pickup
 * is the boundary queue wait means, and a resume (after a park) or a replay
 * of a finished run must not overwrite or fabricate it — a claim stamped at
 * resume time would fold the human wait into "queue". Fire-and-forget like
 * the placement write beside it: telemetry that races a status flip loses at
 * worst its own value, and the derivation reports that as null with a reason
 * rather than as a wrong number.
 */
export async function recordClaim(
  runtime: Pick<ShipRuntime, "loadMeta" | "saveMeta">,
  runId: string,
  log: (line: string) => void,
): Promise<void> {
  try {
    const meta = await runtime.loadMeta(runId);
    if (meta === null) return;
    if (meta.claimedAt !== undefined) return;
    if (meta.status === "completed" || meta.status === "failed" || meta.status === "cancelled") return;
    await runtime.saveMeta({ ...meta, claimedAt: new Date().toISOString() });
  } catch (error) {
    log(`[worker] ${runId}: claim timestamp not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** What `releaseUpgradeHolds` needs, as data, so a test can drive it without a store. */
export interface UpgradeHoldDeps {
  listMeta: () => Promise<RunMeta[]>;
  loadEvents: (runId: string) => Promise<WorkflowEvent[]>;
  markWake: (runId: string) => Promise<void>;
  saveMeta: (meta: RunMeta) => Promise<void>;
  log: (line: string) => void;
}

/**
 * Release the runs the upgrade fence is holding that this build now agrees with.
 *
 * A hold is a fact about two BUILDS, not about the run, and the documented fix
 * is a rollback — so it must not also require someone to remember which runs to
 * resume afterwards. `replayDrift` is recomputed from the log rather than read
 * from anywhere, so this can only ever release a run the running code really
 * can replay; a hold that is still real stays held.
 *
 * Bounded by the number of held runs, which is zero on every ordinary tick.
 */
export async function releaseUpgradeHolds(deps: UpgradeHoldDeps): Promise<string[]> {
  const held = (await deps.listMeta()).filter((m) => m.eventName === UPGRADE_HOLD_EVENT && m.status === "waiting");
  const released: string[] = [];
  for (const meta of held) {
    let events: WorkflowEvent[];
    try {
      events = await deps.loadEvents(meta.runId);
    } catch {
      continue; // an unreadable log is not evidence that the hold is over
    }
    if (replayDrift(events) !== null) continue;
    // Both halves, because they are read by different paths: markWake is what
    // the Nucleus index answers with (and it is what makes the run due again),
    // while the raw meta doc is what a file-backed read returns. An empty
    // eventName rather than an absent one — the Nucleus column map only writes
    // the keys the object carries, so omitting it would leave the hold's name
    // sitting in the column.
    await deps.saveMeta({ ...meta, status: "queued", eventName: "", updatedAt: new Date().toISOString() });
    await deps.markWake(meta.runId);
    released.push(meta.runId);
    deps.log(`[worker] released ${meta.runId} from its upgrade hold: this build replays its recorded step sequence`);
  }
  return released;
}

/**
 * The limits a create carries, resolved per field: the run's own (project
 * record, materialised into the input at enqueue) win, the host-derived fill
 * what they did not say, and a browser-class run's memory carries the browser
 * delta on top of the base (resource-class.ts) — including a pinned base,
 * because the daemon's Limits.MemoryMB is a hard container cap and the
 * browser's footprint does not care who chose the base. Plain runs resolve
 * exactly the numbers they resolved before resource classes existed.
 *
 * Pure and extracted so the precedence and the class raise are pinnable
 * without a running worker; hostSizedOverrides inside startWorker is this
 * over the host's current derived numbers.
 */
export function resolveSandboxLimits(
  o: Pick<SandboxOverrides, "limits" | "resourceClass"> | undefined,
  derived: { memoryMb: number; cpus: number },
): { memoryMb: number; cpus: number; pids?: number } {
  const base = o?.limits?.memoryMb ?? derived.memoryMb;
  return {
    memoryMb: o?.resourceClass === "browser" ? classAwareMemoryMB(base, "browser") : base,
    cpus: o?.limits?.cpus ?? derived.cpus,
    ...(o?.limits?.pids !== undefined ? { pids: o.limits.pids } : {}),
  };
}

/**
 * The resident worker: executes due durable runs under leases, bounded by the
 * concurrency ceiling. Safe to run alongside CLI invocations and other workers
 * — a run someone else holds is simply skipped; crash recovery is the event
 * log's job. This is what makes `approve` from a laptop a true handoff: the
 * laptop delivers the decision and flags the run due; the worker carries it to
 * completion.
 *
 * The worker drives execution itself rather than starting the SDK Scheduler
 * (P3-4): the Scheduler has no concurrency bound, so overlapping ticks grow
 * executing runs without limit — SHIP_MAX_CONCURRENT_RUNS only ever gated
 * auto-launches. Here, at the ceiling a due run WAITS: it stays due in the
 * index and executes when a slot frees. Nothing is dropped or errored; the cap
 * bounds concurrency, never admission.
 */
export function startWorker(options: WorkerOptions): {
  /** Stop accepting work; resolves once timers are down and the outbox is flushed. */
  stop: () => Promise<void>;
  /** True while runs are still executing, a sweep is mid-pass, or completion work is unlanded. */
  busy: () => boolean;
  /** The run ids executing on this worker right now. */
  executing: () => string[];
  /** Count of detached completion tasks (settlement, notify, meta) still in flight. */
  unsettled: () => number;
} {
  const log = options.log ?? ((line: string) => process.stderr.write(line + "\n"));
  const envMaxSteps = Number(process.env.SHIP_MAX_STEPS);
  const maxSteps = options.maxSteps ?? (Number.isFinite(envMaxSteps) && envMaxSteps > 0 ? envMaxSteps : undefined);
  const envNum = (name: string): number | undefined => {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  /**
   * Per-sandbox limits sized from the host (B1). Ship's TypeScript set none at
   * all before this, so every run got the teploy-sandbox daemon's fixed
   * default (1 CPU / 1 GB) whatever the box was — starving a 16 GB builder and
   * over-committing a 2 GB VM.
   *
   * Precedence is unchanged and explicit per field (resolveSandboxLimits): the
   * project record wins (projects.ts sandboxLimits, materialised into the run
   * input at enqueue and arriving here via sandboxOverridesOf), the derived
   * value fills what it did not say, and a browser-class run's memory carries
   * the class delta on top. Filling in HERE rather than at enqueue is
   * deliberate: the sandbox step records the container handle, not the
   * overrides, so this changes nothing about a replay's step sequence.
   */
  function hostSizedOverrides(o?: SandboxOverrides): SandboxOverrides {
    const derived = sandboxLimitsFor(lastLoad, capacity.maxConcurrent, sandboxHost);
    return { ...(o ?? {}), limits: resolveSandboxLimits(o, derived) };
  }
  // Forwarded call-by-call rather than spread, so the source provider keeps its
  // own `this`, and the optional members stay ABSENT when the source has none
  // (durable.ts gates snapshot/restore on both being present).
  const src = options.executor;
  const executor: ExecutorProvider = {
    create: (o) => src.create(hostSizedOverrides(o)),
    attach: (handle) => src.attach(handle),
    ...(src.isolated !== undefined ? { isolated: src.isolated } : {}),
    ...(src.snapshot !== undefined ? { snapshot: (handle: string) => src.snapshot!(handle) } : {}),
    ...(src.createFrom !== undefined
      ? { createFrom: (image: string, o?: SandboxOverrides) => src.createFrom!(image, hostSizedOverrides(o)) }
      : {}),
    ...(src.deleteSnapshot !== undefined ? { deleteSnapshot: (image: string) => src.deleteSnapshot!(image) } : {}),
    ...(src.destroy !== undefined ? { destroy: (handle: string) => src.destroy!(handle) } : {}),
    ...(src.warmInfo !== undefined ? { warmInfo: (handle: string) => src.warmInfo!(handle) } : {}),
    ...(src.warmCommit !== undefined ? { warmCommit: (handle: string) => src.warmCommit!(handle) } : {}),
    // Leases (Package C): forwarded only when the source can lease, so a
    // local executor honestly answers "takeover unsupported".
    ...(src.lease !== undefined ? { lease: src.lease } : {}),
    // The streamed exec behind the live "now" line (live.ts). Forwarded like
    // the rest: dropping it here silently degrades every harness run to
    // "claude starting" for its whole duration — which is exactly what the
    // first live proof showed (run-da2d9b19, 2026-09-15).
    ...(src.execStream !== undefined ? { execStream: (handle, command, o, onChunk) => src.execStream!(handle, command, o, onChunk) } : {}),
  };
  // The thread-warm record store (D4-c, thread-warm.ts): shared by the
  // durable config (what the `thread-snapshot` step writes and caps) and the
  // sweeper timer below (what expires). Built once, before both, so the cap
  // and the sweep always see the same rows.
  const threadWarmSweepStore = warmThreadEnabled()
    ? threadWarmStore(options.runtime.config, {
        discard: (image) =>
          executor.deleteSnapshot !== undefined
            ? executor.deleteSnapshot(image)
            : Promise.reject(new Error("this worker's provider cannot delete snapshots")),
        log,
      })
    : undefined;
  const wf = durableAgent({
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    model: options.model,
    ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
    ...(options.lookImageModel !== undefined ? { lookImageModel: options.lookImageModel } : {}),
    ...(options.modelFor !== undefined ? { modelFor: options.modelFor } : {}),
    // Per-run cost ceiling (SHIP_MAX_RUN_COST_USD). Off unless configured —
    // the daily caps remain the primary bound; this stops ONE pathological run.
    maxRunCostUSD: options.maxRunCostUSD ?? envNum("SHIP_MAX_RUN_COST_USD") ?? 0,
    // The provider's own isolation flag decides the gate, not an env guess:
    // it is already load-bearing (an externally-sourced task refuses to run
    // on a non-isolating provider) and its contract says false is the safe
    // answer. Isolated -> gate only what outlives the container; not isolated
    // -> the strict LocalExecutor list, because commands reach the host.
    approveAction: resolveApprovalPolicy({ sandboxed: options.executor.isolated === true }),
    executor,
    workdir: options.workdir,
    ...(options.gitToken !== undefined ? { gitToken: options.gitToken } : {}),
    ...(options.githubToken !== undefined ? { githubToken: options.githubToken } : {}),
    ...(options.repoPolicy !== undefined ? { repoPolicy: options.repoPolicy } : {}),
    artifacts: options.runtime.artifacts,
    // One line per provider rate-limit park (rate-limit-park.ts): the worker
    // log is where an operator sees a run waiting out a shared key's quota.
    log,
    // The C5 liveness probe reads the run's own log to check the container
    // the run will use next (durable.ts livenessProbeTarget).
    loadEvents: (runId) => options.runtime.store.load(runId),
    repoMemory: options.runtime.memory,
    projects: options.runtime.projects,
    steer: options.runtime.steer,
    ...((options.runtime as Partial<Pick<NucleusShipRuntime, "live">>).live !== undefined ? { live: options.runtime.live } : {}),
    // Live view terminal (SHIP_LIVE_VIEW=on only): absent leaves every bash action's exec untouched.
    ...(liveViewEnabled() && options.runtime.config !== undefined ? { liveOutput: options.runtime.config } : {}),
    ...(envNum("SHIP_MAX_OUTPUT_TOKENS") !== undefined ? { maxOutputTokens: envNum("SHIP_MAX_OUTPUT_TOKENS")! } : {}),
    ...(options.codeSearch !== undefined ? { codeSearch: options.codeSearch } : {}),
    // External harnesses (claude-code, opencode, codex). Always carried; whether the
    // binary is in the sandbox image is a recorded preflight step per run.
    // The steer store rides along so steering-capable lines (D6/D7) can drain
    // operator notes between vendor processes; an absent store drains empty.
    // The credential resolver (H2) unseals what a run's input REFERENCES at
    // exec time — inert on inputs that carry no references. The ACP adapters
    // (E7 H3) ride beside them: enqueue gates their ids on SHIP_ACP_HARNESS;
    // the worker carries them regardless so on-flag runs stay replayable
    // wherever they were recorded.
    harnesses: [
      ...externalAdapters({ steer: options.runtime.steer, credentials: harnessCredentialResolver(options.runtime.harnessCredentials) }),
      ...acpAdapters(),
    ],
    // Where this worker may deploy previews (SHIP_PREVIEW_DIR and friends).
    // Absent on a worker that has no app checkout to run the CLI in; a run
    // that asked for a preview then records the step as disabled rather than
    // silently skipping it.
    ...(previewTargetFromEnv() !== undefined ? { preview: previewTargetFromEnv()! } : {}),
    // Run history for the preview-supersede step: a follow-up's preview removes
    // the older runs' previews on the same pull request and leaves the reverse
    // link their pages read (preview-supersede.ts).
    previewLineage: {
      loadEvents: (runId) => options.runtime.store.load(runId),
      recentRunIds: async () => (await options.runtime.listMeta({ limit: 100 })).map((m) => m.runId),
      marked: async (runId) => parseSupersededMark(await options.runtime.config.get(previewSupersededKey(runId))),
      mark: (runId, mark) => options.runtime.config.set(previewSupersededKey(runId), JSON.stringify(mark), "preview-supersede"),
    },
    // The thread-warm record store (D4-c, thread-warm.ts): what the
    // `thread-snapshot` step writes and the sweeper below expires. Wired only
    // under the flag pair — an off deployment gets no store, and the step
    // records itself skipped on workers that have nothing behind them.
    ...(threadWarmSweepStore !== undefined ? { threadWarm: threadWarmSweepStore } : {}),
    // Where this worker reads service health (the family env contract's
    // endpoint spelling + OBSERVE_READ_TOKEN + OBSERVE_SERVICE). Absent
    // unless all three are set.
    ...(telemetryTargetFromEnv() !== undefined ? { telemetry: telemetryTargetFromEnv()! } : {}),
    // The project's test command (SHIP_TEST_COMMAND), run by Ship after the
    // agent stops rather than trusted from the agent's own account.
    ...(testTargetFromEnv() !== undefined ? { tests: testTargetFromEnv()! } : {}),
  });
  const host = hostname();
  // Opt-in: emit each completed run to Observe (no-op unless configured).
  const observe = makeObserveEmitter(log);
  // Opt-in: tell someone when a run parks or settles. Slack gets prose for a
  // person (SHIP_SLACK_WEBHOOK_URL); the signed webhook gets a record for a
  // program (SHIP_NOTIFY_URL + SHIP_NOTIFY_SECRET) — that is the one a
  // workspace consumes to offer an approve button. Either, both, or neither.
  const notify = multiNotifier([slackNotifier({ log }), webhookNotifier({ log })]);
  // L8 contracts 1 and 4: the kind-tagged records (project acks, reverts) on
  // the same signed URL as the run webhook. One-shot by design — see
  // projectNotifier's doc in notify.ts.
  const projectNotify = projectNotifier({ log });
  const outbox = options.outbox ?? new NucleusOutbox(options.runtime.db);
  /** Record that a notification is owed. */
  const owe = (event: RunNotification): Promise<void> =>
    outbox.enqueue({ id: notificationId(event), event });
  /** Attempt every owed notification; failures stay owed with a backoff. */
  const flush = (): Promise<number> =>
    flushOutbox(outbox, (event, id) => notify.runEvent(event, id)).catch((error) => {
      log(`[worker] outbox flush failed: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    });
  // Runs actively executing on THIS worker — reported as fleet load. A Set keyed
  // by runId (not a counter) so it self-corrects: onRunStart fires only after we
  // win the lease, and onComplete OR onError removes it — a run that throws
  // (nondeterminism/store error) still gets cleaned up, and an error before the
  // lease is won (which never added) is a harmless no-op delete.
  const inflight = new Set<string>();
  /**
   * RESOURCE CLASSES (resource-class.ts): host memory this worker's executing
   * runs commit BEYOND the PER_RUN_MB the capacity plan already debits each
   * of them — today, a look run's browser delta. Scoped to the execution
   * await in driveOne (set only after every admission gate has passed,
   * deleted in the same finally that releases the repo lock), so an entry
   * cannot outlive the run or leak past a gate that refused.
   */
  const inflightExtraMB = new Map<string, number>();
  /** The class deltas the capacity plan must subtract for runs still executing here. */
  const committedExtraMB = (): number =>
    [...inflightExtraMB.entries()].filter(([id]) => inflight.has(id)).reduce((sum, [, mb]) => sum + mb, 0);
  /**
   * Detached completion work still running: spend settlement, the notification,
   * the Observe emit, the meta write.
   *
   * Counted because `handleComplete` removes the run from `inflight` BEFORE it
   * starts any of that, so a shutdown that waited only on `inflight` saw
   * `busy()` go false immediately and closed the connection pool underneath the
   * settlement — which is precisely the failure the ordered shutdown in cli.ts
   * was written to stop, still present because the thing it waited on did not
   * cover the thing it was waiting for. A run's cost reaching the ledger is the
   * one piece of shutdown work that cannot be redone by the next worker.
   */
  let settling = 0;
  const tracked = (work: Promise<unknown>): void => {
    settling++;
    // `.catch` before `.finally`, not after: a rejected completion task would
    // otherwise make the chain itself reject, and a voided rejected promise is
    // an unhandled rejection that can take the process down at exactly the
    // moment it is trying to shut down cleanly.
    void work
      .catch((error) => log(`[worker] completion task failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        settling--;
      });
  };
  const claimTerminalOutcome = makeTerminalClaim(options.runtime, host);
  /**
   * Consecutive errored attempts per run, in THIS worker. A run whose attempt
   * throws (store unreachable, sandbox create failing) stays due by design —
   * the retry IS the queue for transient faults — but an unbounded silent
   * hammer is invisible. The count rides the log line so a persistent fault is
   * readable as one, and clears the moment the run makes progress.
   */
  const failedAttempts = new Map<string, number>();
  /** Runs currently held by a workspace takeover — so the hold logs once, not every tick. */
  const takeoverHoldLogged = new Set<string>();
  /** Runs currently held for want of browser-class memory — same log-once rule. */
  const classHoldLogged = new Set<string>();
  const handleError = (runId: string, error: unknown): void => {
    inflight.delete(runId);
    const consecutive = (failedAttempts.get(runId) ?? 0) + 1;
    failedAttempts.set(runId, consecutive);
    log(
      `[worker] run ${runId}: ${error instanceof Error ? error.message : String(error)}` +
        (consecutive > 1 ? ` (consecutive attempt ${consecutive})` : ""),
    );
  };
  const handleStart = (runId: string): void => {
    inflight.add(runId);
    failedAttempts.delete(runId);
    log(`[worker] picked up ${runId}`);
    // Record where this run is executing so the dashboard can show placement.
    void options.runtime.placement.set(runId, host).catch(() => {});
    // D4-a: when this worker first took the run, for the queue-wait split.
    // Meta, not the log — see recordClaim for why it is write-once.
    void recordClaim(options.runtime, runId, log);
  };
  const handleComplete = (runId: string, outcome: { status: string; eventName?: string }): void => {
      inflight.delete(runId);
      failedAttempts.delete(runId);
      log(`[worker] ${runId} → ${outcome.status}`);
      // The live "now" line is only true while this worker executes the run;
      // a park or a finish would otherwise leave "running: pnpm test" on the
      // page for good. The ask park keeps its row: the question IS the state.
      // Optional on the runtime for the test doubles that predate the store.
      const liveStore = (options.runtime as Partial<Pick<NucleusShipRuntime, "live">>).live;
      if (liveStore !== undefined && !(outcome.status === "waiting" && isAskEvent(outcome.eventName))) {
        void liveStore.clear(runId).catch(() => {});
      }
      // TERMINAL outcomes are processed exactly once, fleet-wide.
      //
      // A racing tick can replay-finalise a completed run (its due() snapshot
      // predates the index write; executeRunExclusive then replays the log,
      // returns the recorded outcome, and onComplete fires a SECOND time —
      // observed live on 2026-08-24 settling one run's spend twice). The KV
      // claim decides a single winner across workers and ticks; the loser does
      // nothing. Non-terminal outcomes (parks) skip the claim: a run may park
      // and resume repeatedly, and their side effects are already idempotent
      // (outbox ids dedupe the notifications).
      const terminal = outcome.status === "completed" || outcome.status === "failed" || outcome.status === "cancelled";
      // Live view rows describe an active run only (live-view.ts).
      if (terminal && liveViewEnabled()) void clearLiveView(options.runtime.config, runId);
      // One claim shared by every terminal side effect below (settle, notify,
      // observe). Parks resolve true without claiming.
      const terminalPass = !terminal ? Promise.resolve(true) : claimTerminalOutcome(runId);
      // Settle spend for every run this worker finishes. This used to live in
      // the intake sweep, which only reconciled runs it had auto-launched and
      // was tracking in memory — so a run started from the Inbox never had its
      // cost recorded and never counted against a budget, on a product whose
      // pitch is cost transparency. Completion is the one point every durable
      // run passes through regardless of how it was launched.
      tracked((async () => {
        if (!(await terminalPass)) return; // a racing tick already processed this outcome
        const onRetry = (attempt: number, error: unknown): void =>
          log(`[worker] ${runId}: settle read/write attempt ${attempt} failed, retrying: ${error instanceof Error ? error.message : String(error)}`);
        const [meta, events] = await retrying(
          () => Promise.all([options.runtime.loadMeta(runId), options.runtime.store.load(runId)]),
          { attempts: 4, delayMs: 500, onRetry },
        );
        const settled = readOutcome(events);
        if (!settled.terminal) return; // a park is not a finish
        // A run that went terminal WITHOUT a final pass never reaches the
        // durable body's settle wrapper: cancelled while parked (a review
        // follow-up replacing a run parked at the merge boundary — two live
        // sandboxes left behind in the 2026-12-17 live proof, when the park
        // held its container because the snapshot was refused), or failed by
        // the run-level budget. Its workspaces are released here, once,
        // under the terminal claim. Handles the body already settled answer
        // 404, which is quiet. A workspace a person has taken over is theirs
        // until handback; the reconciler (sandbox-reap.ts) stays the
        // backstop.
        if (executor.destroy !== undefined && events.some((e) => e.type === "run-cancelled" || e.type === "run-failed")) {
          const takenOver = await loadTakeover(options.runtime, runId).catch(() => "unknown" as const);
          if (takenOver === null) await releaseTerminalWorkspaces(events, (handle) => executor.destroy!(handle), log, runId);
        }
        // The fleet resources this run held come back whatever the outcome was.
        await admission.releaseSlot(runId);
        await options.runtime.spend.release(runId).catch(() => {});
        // Ledger (flag-gated, shadow unless `on`): every path below states what
        // happened to the hold. Unpriced is settled as unknown, never as $0.
        const budgetGate = resolveBudgetGate(options.runtime);
        // A merged change earns a PROPOSED delivery record (Package B): what
        // merged, from the recorded steps — never the model's account — so an
        // operator can approve a promotion against a tuple later. Purely
        // additive; unmerged runs record nothing.
        if (options.runtime.deliveryRecords !== undefined) {
          try {
            const attribution = attributionsFrom(meta, events);
            if (attribution.repo !== undefined) {
              const facts = deliveryFromEvents(runId, attribution.repo, events);
              if (facts !== null) {
                await options.runtime.deliveryRecords.propose(facts);
                log(`[worker] ${runId}: merged change recorded as a proposed delivery (${attribution.repo})`);
              }
            }
          } catch (error) {
            log(`[worker] ${runId}: delivery record could not be written: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const source = meta?.source;
        if (source === undefined || source === "") {
          await budgetGate?.release(runId);
          return; // pre-source run; nothing to attribute
        }
        const model = meta?.model ?? modelId;
        const day = utcDay(new Date());
        if (settled.usage?.priced === false) {
          // The run consumed a quota Ship cannot price (a subscription-fed
          // harness). Counted, never priced, and never written as $0 — the
          // Spend page shows the count as its own line (P5-3). A run that
          // consumed NOTHING (the binary never answered, a credential was
          // refused) is not a quota draw and is not counted — the same gate
          // as `cost <= 0` below for priced runs.
          if (!(settled.usage.totalTokens > 0)) {
            await budgetGate?.settle(runId, { kind: "none" });
            return;
          }
          await budgetGate?.settle(runId, { kind: "unpriced" });
          await options.runtime.unpricedRuns.add(source, day, runId);
          log(`[worker] ${runId} (${source}) ran unpriced (${settled.usage.totalTokens} tokens on a quota Ship cannot price) — counted to ${day}, not priced`);
          return;
        }
        const cost = costUSD(model, settled.usage);
        // A run that burned tokens and priced at zero is COUNTED, not dropped.
        //
        // Found by the end-to-end smoke against the deployed build. Before the
        // precedence rule in pricing.ts (an explicit SHIP_MODEL_PRICING entry
        // beats a quota prefix), a deployment that set both fell between the
        // two settle branches and reached NEITHER ledger. That configuration
        // is priced now; this branch stays as the backstop for any other way
        // consumption can price at zero — a quota or local model with tokens
        // — so nothing is ever dropped, only counted.
        if (cost <= 0) {
          if (!((settled.usage?.totalTokens ?? 0) > 0)) {
            await budgetGate?.settle(runId, { kind: "none" });
            return;
          }
          await budgetGate?.settle(runId, { kind: "unpriced" });
          await options.runtime.unpricedRuns.add(source, day, runId);
          log(
            `[worker] ${runId} (${source}) priced at $0 on ${model} but consumed ${settled.usage?.totalTokens} tokens — ` +
              `counted to ${day} as unpriced rather than dropped`,
          );
          return;
        }
        if (!isPricedModel(model)) {
          // Loud, because the number below is a conservative guess and the
          // budget cap is now enforcing against it. Add the model to pricing.ts.
          log(`[worker] ${runId}: model ${model} is not in the pricing table — charging the highest known rate`);
        }
        await retrying(() => options.runtime.spend.add(source, day, cost), { attempts: 4, delayMs: 500, onRetry });
        await budgetGate?.settle(runId, { kind: "priced", costUSD: cost });
        log(`[worker] ${runId} (${source}) cost $${cost.toFixed(4)} recorded to ${day}`);
        // The same cost, cut by repository and by actor. Fire-and-forget with
        // its own guard, in the style of the surrounding side effects:
        // attribution is reporting, and a failure here must never break or
        // delay the settle above it — the budget ledger is the record that
        // matters. Same cost > 0 gate as the source settle, inherited by
        // placement (the block returned above when cost <= 0).
        const attribution = attributionsFrom(meta, events);
        if (attribution.repo !== undefined) {
          void options.runtime.attributedSpend.add("repo", attribution.repo, day, cost).catch((error) =>
            log(
              `[worker] ${runId}: attributed spend (repo) failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            ),
          );
        }
        if (attribution.actor !== undefined) {
          void options.runtime.attributedSpend.add("actor", attribution.actor, day, cost).catch((error) =>
            log(
              `[worker] ${runId}: attributed spend (actor) failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            ),
          );
        }
      })().catch(async (error) => {
        log(
          `[worker] ${runId}: spend settle failed: ${error instanceof Error ? error.message : String(error)}\n` +
            (error instanceof Error && error.stack !== undefined ? error.stack : ""),
        );
        // Give the claim back so the failure is visible as "unsettled" rather
        // than silently recorded as done — see TerminalClaim.release.
        await claimTerminalOutcome.release(runId);
        log(`[worker] ${runId}: terminal claim released — this run's cost is NOT in the ledger`);
      }));
      if (notify.enabled) {
        // Both branches read the event log for context. The park branch used to
        // skip that, but a parked run is exactly the one a consumer must be able
        // to route and describe — "run-7f3a is waiting" with no repo and no task
        // is an approval request nobody can act on. One store read per park is
        // cheap; parks are rare by construction.
        tracked((async () => {
          if (!(await terminalPass)) return;
          let events: Awaited<ReturnType<typeof options.runtime.store.load>>;
          try {
            events = await options.runtime.store.load(runId);
          } catch {
            // A store read failure must not lose the notification entirely — a
            // bare status still tells a consumer the run needs attention.
            await owe({
              runId,
              status: outcome.status,
              ...(outcome.status === "waiting" && outcome.eventName !== undefined ? { eventName: outcome.eventName } : {}),
            });
            await flush();
            return;
          }
          const last = events.at(-1);
          const context = { ...notificationContext(events), ...(last !== undefined ? { eventAt: last.at, eventSeq: last.seq } : {}) };
          // The contract-2 block rides BOTH branches: a park is the message a
          // decision is made from (the rungs and the paragraph are the case
          // for or against), and a terminal event is the record of what the
          // verification added up to.
          const verification = verificationContext(events);
          if (outcome.status === "waiting") {
            await owe({
              runId,
              status: outcome.status,
              ...(outcome.eventName !== undefined ? { eventName: outcome.eventName } : {}),
              ...context,
              ...verification,
            });
            await flush();
            return;
          }
          // Terminal: include the PR link when the run opened one, and the
          // findings when it was a scan.
          // S08 surfacing (flag-gated, advisory): the detector over the
          // published diff, as an additive field. Off is no field and no
          // computation worth speaking of; shadow logs what on would send.
          const integrity = surfacedTestIntegrity({
            diff: pushDiffFromEvents(events),
            log,
            where: "the run webhook payload",
            runId,
          });
          await owe({
            runId,
            status: outcome.status,
            ...context,
            ...terminalContext(events),
            ...verification,
            ...(integrity !== undefined ? { testIntegrity: integrity } : {}),
          });
          await flush();
        })());
      }
      // L8 D4: the per-repo numbers. One row per (repo, kind, runId) — the
      // store's key makes this idempotent, so the worker recording `merged`
      // and the forge's own pull_request webhook recording it again is one
      // row, not two. Sent is every repo run that reached an outcome (a
      // refused or empty run counts as sent: it was work Akiroo paid for);
      // parked is a waiting outcome; merged rides the contract-2 fact. The
      // web process adds reverted (revert-watch) and the forge-merged rows.
      // Fire-and-forget in the style of attribution: reporting must never
      // break a settle.
      tracked((async () => {
        if (!(await terminalPass)) return;
        let events: WorkflowEvent[];
        try {
          events = await options.runtime.store.load(runId);
        } catch {
          return;
        }
        const context = notificationContext(events);
        if (context.repo === undefined || context.mode === "scan") return;
        const verification = verificationContext(events);
        const pr = terminalContext(events).pr;
        try {
          await options.runtime.repoStats.record({ repo: context.repo, kind: "sent", runId, ...(pr !== undefined ? { pr } : {}), at: new Date().toISOString() });
          if (outcome.status === "waiting") {
            await options.runtime.repoStats.record({ repo: context.repo, kind: "parked", runId, at: new Date().toISOString() });
          }
          if (verification.merged === true) {
            await options.runtime.repoStats.record({ repo: context.repo, kind: "merged", runId, ...(pr !== undefined ? { pr } : {}), at: new Date().toISOString() });
          }
        } catch (error) {
          log(`[worker] ${runId}: repo stats failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      })());
      // Dogfood the run into Observe (no-op unless configured).
      if (observe.enabled) {
        tracked((async () => {
          if (!(await terminalPass)) return;
          try {
            const [meta, events] = await Promise.all([options.runtime.loadMeta(runId), options.runtime.store.load(runId)]);
            const usage = readOutcome(events).usage;
            const started = events.find((e) => e.type === "run-started");
            const input = (started as { data?: { input?: { repo?: string; pr?: number } } } | undefined)?.data?.input;
            observe.emitRun({
              runId,
              model: meta?.model ?? "",
              status: outcome.status,
              ...(usage !== undefined ? { usage } : {}),
              ...(input?.repo !== undefined ? { repo: input.repo } : {}),
              ...(input?.pr !== undefined ? { pr: input.pr } : {}),
            });
          } catch {
            // telemetry must never fail a run
          }
        })());
      }
      // The index is status-authoritative, but persist the terminal status
      // onto the raw meta doc too so it's self-consistent (accurate for
      // direct reads / file mode, not just the index-overlaid reads).
      // UNCONDITIONAL: loadMeta overlays the index status, which the
      // scheduler already recorded as this outcome — a "changed?" guard
      // compares outcome to itself and never writes (the raw doc kept its
      // stale pre-terminal status forever).
      tracked(options.runtime.placement.set(runId, host).catch(() => {}));
      tracked(
        options.runtime
          .loadMeta(runId)
          .then((meta) => {
            if (meta !== null) {
              return options.runtime.saveMeta({ ...meta, status: outcome.status, updatedAt: new Date().toISOString() });
            }
          })
          .catch((error) => log(`[worker] ${runId}: meta update failed: ${error instanceof Error ? error.message : String(error)}`)),
      );
    };

  const envInt = (name: string): number | undefined => {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const modelId = options.modelId ?? "worker-default";
  const admission = options.admission ?? new NucleusAdmission(options.runtime.db);
  // Unset is the normal case — the ceiling is measured, not configured (B1).
  // Set, and it wins outright and says so on the Fleet page, because an
  // operator who typed a number meant it.
  const maxConcurrentOverride = options.maxConcurrentRuns ?? envInt("SHIP_MAX_CONCURRENT_RUNS");
  // What a run is assumed to cost while it is in flight. Held against the
  // source's daily budget from admission until settlement replaces it with the
  // real number, so a burst of launches cannot all pass the same budget read.
  const estimatedRunCostUSD = options.estimatedRunCostUSD ?? envInt("SHIP_ESTIMATED_RUN_COST_USD") ?? 0.5;
  const defaultBudget = options.dailyBudgetUSD ?? envInt("SHIP_DAILY_BUDGET_USD") ?? 10;
  const budgets = options.intakeBudgets ?? {};
  const envPolicies = options.intakePolicies ?? {};

  // ---- Bounded execution (P3-4). Mirrors the SDK Scheduler's tick, with two
  // differences that are the point: launches stop at the concurrency ceiling
  // (due runs WAIT in the index rather than all executing at once), and a run
  // whose log is already terminal is finalised in the index instead of being
  // replayed again (the racing-tick double-processing that double-settled
  // spend, observed live on 2026-08-24).
  const launching = new Set<string>();
  // Load-aware admission (C2): below SHIP_MIN_FREE_MB of available memory or
  // above SHIP_MAX_LOAD_PER_CPU, a due run waits exactly as it does at the
  // ceiling — nothing dropped, nothing errored. The reason is logged once a
  // minute (not once a tick) and carried on the heartbeat for the Fleet page.
  const hostLimits: HostLimits = {
    minFreeMB: options.minFreeMB ?? envNum("SHIP_MIN_FREE_MB") ?? DEFAULT_MIN_FREE_MB,
    maxLoadPerCpu: options.maxLoadPerCpu ?? envNum("SHIP_MAX_LOAD_PER_CPU") ?? DEFAULT_MAX_LOAD_PER_CPU,
    minFreeDiskMB: options.minFreeDiskMB ?? envNum("SHIP_MIN_FREE_DISK_MB") ?? DEFAULT_MIN_FREE_DISK_MB,
    maxInodeUsedPct: options.maxInodeUsedPct ?? envNum("SHIP_MAX_INODE_USED_PCT") ?? DEFAULT_MAX_INODE_USED_PCT,
  };
  let lastLoad: HostLoad = hostLoad();
  // The sandbox daemon's box, when the operator says it differs from this one
  // (host-load.ts:sandboxHostFromEnv). Read once: it is a statement about a
  // machine, not a measurement of one.
  const sandboxHost = sandboxHostFromEnv();
  log(
    sandboxHost.totalMemMB !== undefined || sandboxHost.cpus !== undefined
      ? `[worker] sandbox limits sized from SHIP_SANDBOX_HOST_*: ${sandboxHost.totalMemMB ?? lastLoad.totalMemMB} MB, ${sandboxHost.cpus ?? lastLoad.cpus} cpu`
      : `[worker] sandbox limits sized from this host (${lastLoad.totalMemMB} MB, ${lastLoad.cpus} cpu); set SHIP_SANDBOX_HOST_MEMORY_MB if the daemon runs elsewhere`,
  );
  // SHIP_GATE_ON_LOCAL_LOAD: keep holding launches on THIS host's load even
  // when every sandbox is remote — the behaviour before remote sandboxes were
  // told apart from local ones.
  const gateLocalLoad = ["1", "true", "yes"].includes((process.env.SHIP_GATE_ON_LOCAL_LOAD ?? "").trim().toLowerCase());
  // Where the sandboxes run relative to this box (colocation.ts), for the
  // admission gate below. Resolved once, best-effort, at startup: until it
  // lands — or when it cannot — the gate behaves exactly as before.
  let sandboxKind: SandboxLocalityKind = "none";
  const sandboxUrls = parseSandboxUrls(process.env.SHIP_SANDBOX_URL);
  if (sandboxUrls.length > 0) {
    void sandboxLocality(sandboxUrls, {})
      .then((where) => {
        sandboxKind = where.kind;
        if (where.kind === "remote" && !gateLocalLoad) {
          log(`[worker] all ${where.hosts.length} sandbox host(s) are remote: this host's load no longer holds launches`);
        }
      })
      .catch(() => {});
  }
  // The limits the gate judges by (host-load.ts:loadGateLimits): a fully
  // remote pool drops the worker host's load term — the daemon exposes
  // nothing to judge the sandbox hosts by, and this box's load is not theirs.
  const gateLimits = (): HostLimits => loadGateLimits(hostLimits, sandboxKind, gateLocalLoad);
  let held: HostHold | null = null;
  let heldLoggedAt = 0;
  // The ceiling, derived from the box (host-load.ts capacityPlan) and re-derived
  // on every heartbeat below. Read at call time everywhere it is used — the
  // drive loop, the intake sweep and the heartbeat all see the current value.
  let capacity: Capacity = capacityPlan(lastLoad, {
    limits: hostLimits,
    activeRuns: 0,
    ...(maxConcurrentOverride !== undefined ? { override: maxConcurrentOverride } : {}),
  });
  log(`[worker] capacity: ${describeCapacity(lastLoad, capacity)}`);
  /**
   * Re-sense the box and re-derive the ceiling. Logs only on a CHANGE — the
   * derived value must be visible, not silent, and not a line every 15s.
   * `held` is recomputed from the same snapshot so the heartbeat never
   * publishes a hold that belongs to different numbers.
   */
  const resense = (): void => {
    lastLoad = hostLoad();
    held = hostHold(lastLoad, gateLimits());
    const next = capacityPlan(lastLoad, {
      limits: hostLimits,
      activeRuns: inflight.size,
      // Class-aware (resource-class.ts): each in-flight browser run's delta
      // is memory the box has already paid and the run count does not show,
      // so it comes off the free term — the ceiling drops for the runs that
      // are actually aboard, and comes back as they finish.
      activeExtraMB: committedExtraMB(),
      ...(maxConcurrentOverride !== undefined ? { override: maxConcurrentOverride } : {}),
    });
    if (next.maxConcurrent !== capacity.maxConcurrent || next.binding !== capacity.binding) {
      log(`[worker] capacity ${capacity.maxConcurrent} -> ${describeCapacity(lastLoad, next)}`);
    }
    capacity = next;
  };
  const hostOk = (): boolean => {
    lastLoad = hostLoad();
    held = hostHold(lastLoad, gateLimits());
    if (held !== null && Date.now() - heldLoggedAt > 60_000) {
      heldLoggedAt = Date.now();
      const disk =
        lastLoad.disk === undefined
          ? "disk unsensed"
          : `${lastLoad.disk.freeMB} MB disk free (${lastLoad.disk.usedPct}% used, ${lastLoad.disk.inodeUsedPct}% inodes)`;
      log(
        `[worker] holding launches: ${held} (${lastLoad.freeMemMB} MB available, load ${lastLoad.load1.toFixed(2)} on ${lastLoad.cpus} cpus, ${disk}; ` +
          `limits ${hostLimits.minFreeMB} MB / ${hostLimits.maxLoadPerCpu} per cpu / ${hostLimits.minFreeDiskMB} MB disk / ${hostLimits.maxInodeUsedPct}% inodes)`,
      );
    }
    return held === null;
  };
  const TERMINAL_EVENTS: ReadonlySet<string> = new Set(["run-completed", "run-failed", "run-cancelled"]);
  /**
   * Hold a run this build must not replay (the upgrade fence, step-fingerprint.ts).
   *
   * NOTHING IS WRITTEN TO THE EVENT LOG. An `event-waiting` event is a cursor
   * event, so recording the hold in the log would itself alter the sequence the
   * hold exists to protect. The state lives in the run index (status `waiting`,
   * which stops it coming due every tick) and on its meta, both outside the log.
   *
   * Nothing here is destructive and nothing is remembered: the fingerprint is
   * recomputed on every attempt, so rolling the deployment back and running
   * `teploy-ship resume` releases the run, and `releaseUpgradeHolds` below
   * releases it without anyone asking.
   */
  const holdForUpgrade = async (runId: string, reason: string): Promise<void> => {
    log(`[worker] HOLDING ${reason}`);
    await options.runtime.index.record(runId, wf.name, {
      status: "waiting",
      eventName: UPGRADE_HOLD_EVENT,
    } as RunOutcome);
    const meta = await options.runtime.loadMeta(runId).catch(() => null);
    if (meta !== null) {
      await options.runtime
        .saveMeta({ ...meta, status: "waiting", eventName: UPGRADE_HOLD_EVENT, updatedAt: new Date().toISOString() })
        .catch((error) => log(`[worker] ${runId}: hold meta write failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    handleComplete(runId, { status: "waiting", eventName: UPGRADE_HOLD_EVENT });
  };
  /** Execute one due run. Returns true when this pass made progress (a slot likely freed). */
  const driveOne = async (runId: string, sleeping: boolean): Promise<boolean> => {
    try {
      const events = await options.runtime.store.load(runId);
      const terminal = events.find((e) => TERMINAL_EVENTS.has(e.type));
      if (terminal !== undefined) {
        // Finished elsewhere (or its writer died between the terminal event and
        // the index write). Make the index agree so it stops coming due, run
        // the terminal bookkeeping once — the KV claim inside handleComplete
        // decides the winner — and never execute it again.
        const status = terminal.type === "run-completed" ? "completed" : terminal.type === "run-failed" ? "failed" : "cancelled";
        await options.runtime.index.record(runId, wf.name, { status } as never);
        handleComplete(runId, { status });
        return true;
      }
      // THE UPGRADE FENCE, before anything is executed or woken. A run whose
      // recorded step sequence differs from this build's would hit a
      // NondeterminismError partway through its replay; holding it here keeps
      // the run exactly as its log left it and turns "unrunnable until someone
      // notices" into a decision in the inbox. Checked per attempt rather than
      // once at startup so a rollback releases it on the next tick.
      const drift = replayDrift(events);
      if (drift !== null) {
        await holdForUpgrade(runId, upgradeHoldReason(runId, drift));
        return false;
      }
      // PACKAGE C — TAKEOVER HOLD. A run whose workspace a human holds (a
      // live takeover record) is not executable: the agent's execs would be
      // refused by the sandbox fence mid-turn, which fails the run instead of
      // pausing it. Skipping here keeps the run due; handback (or lease
      // expiry) clears the record and the next tick executes it normally.
      // The daemon fence remains the backstop for every race this check misses.
      if ((await loadTakeover(options.runtime, runId)) !== null) {
        if (!takeoverHoldLogged.has(runId)) {
          takeoverHoldLogged.add(runId);
          log(`[worker] ${runId} held for workspace takeover — execution waits for handback`);
        }
        return false;
      }
      takeoverHoldLogged.delete(runId);
      // PER-REPO SERIALIZATION (C7): one active run per repository. Two runs
      // racing on one repo push overlapping branches and force the second PR
      // to rebase onto bytes its verification never saw — the lock makes that
      // rare by construction instead of handling it after the fact. A run that
      // cannot take its repo's lock stays due; the next tick retries it, which
      // is the queue. Held for the execution pass only and released in the
      // finally below — a park releases it too, because a run parked on a human
      // for days is not active and must not wedge its repo behind it.
      const repoLock = repoLockKeyOf(events);
      if (repoLock !== undefined && !(await admission.acquireRepo(runId, repoLock))) {
        log(`[worker] ${runId} queued behind the run holding ${repoLock} (C7: one active run per repo)`);
        return false; // another run is executing against this repo right now
      }
      try {
        // RESOURCE CLASSES (resource-class.ts): a browser run's footprint is
        // bigger than the plain-run memory floor admits. hostOk's minFreeMB
        // floor is "one plain run plus headroom"; for a run whose class
        // commits more, the floor rises by exactly that much. Checked from
        // the run's own recorded input, and only when the delta is nonzero,
        // so a plain run's path here is byte-identical to before. Refusing
        // keeps the run due — the same queue the takeover hold uses — and it
        // launches when a finish frees the room; other plain runs are not
        // held behind it.
        const classExtraMB = classMemoryDeltaMB(runResourceClassOf(events));
        if (classExtraMB > 0) {
          const classHold = hostHold(lastLoad, gateLimits(), classExtraMB);
          if (classHold !== null) {
            if (!classHoldLogged.has(runId)) {
              classHoldLogged.add(runId);
              log(
                `[worker] ${runId} held: a browser-class run wants ${hostLimits.minFreeMB + classExtraMB} MB free ` +
                  `(${classHold} hold) and the box has ${lastLoad.freeMemMB} MB; staying due until a run frees room`,
              );
            }
            return false;
          }
          classHoldLogged.delete(runId);
        }
        if (sleeping) await completeSleep(options.runtime.store, runId);
        // Committed for exactly as long as this run executes below (see
        // inflightExtraMB): the capacity plan's free-memory term debits it.
        if (classExtraMB > 0) inflightExtraMB.set(runId, classExtraMB);
        const outcome = await executeRunExclusive({
          workflow: wf,
          runId,
          store: options.runtime.store,
          leases: options.runtime.leases,
          owner: options.runtime.owner,
          onStart: () => handleStart(runId),
        });
        if (outcome === null) return false; // another worker holds the lease; not ours to run
        await options.runtime.index.record(runId, wf.name, outcome);
        handleComplete(runId, outcome);
        return true;
      } finally {
        inflightExtraMB.delete(runId);
        if (repoLock !== undefined) await admission.releaseRepo(runId).catch(() => {});
      }
    } catch (error) {
      // The backstop the fingerprint cannot be. A fingerprint is computed from
      // the source ORDER of step calls, so a reordering achieved by swapping
      // two helper CALL SITES leaves it unchanged (see step-fingerprint.ts);
      // the engine catches that on replay and every other divergence besides.
      // Without this branch a diverged run was logged and left due, so the
      // worker re-attempted it every tick forever and nobody was told.
      if (error instanceof NondeterminismError) {
        inflight.delete(runId);
        await holdForUpgrade(
          runId,
          `run ${runId} diverged from its recorded log under this build (${error.message}). ` +
            `Its log is intact. Roll the deployment back to release it, or cancel the run.`,
        ).catch((held) => log(`[worker] ${runId}: could not record the upgrade hold: ${held instanceof Error ? held.message : String(held)}`));
        return false;
      }
      handleError(runId, error);
      return false;
    }
  };
  let driving = false;
  /**
   * Set by `stop()`. Clearing the interval is not enough on its own: a run that
   * makes progress re-enters `drive()` from its own completion handler (the
   * fill-a-freed-slot path below), so a worker that had been told to stop could
   * still pick up a brand-new run afterwards — and then be killed mid-step by
   * the shutdown that had just asked it to stop.
   */
  let stopping = false;
  const drive = async (): Promise<void> => {
    if (driving || stopping) return;
    driving = true;
    try {
      await launchDueBounded({
        due: () => options.runtime.index.due(new Date()),
        inflight,
        launching,
        maxConcurrent: capacity.maxConcurrent,
        // A pass already in flight when stop() lands must not launch one more
        // run on its next loop iteration; the guard at the top of drive() only
        // covers passes that have not started.
        hostOk: () => !stopping && hostOk(),
        launch: (runId, sleeping) => {
          launching.add(runId);
          void driveOne(runId, sleeping)
            .catch(() => false)
            .then((progressed) => {
              launching.delete(runId);
              // Fill a freed slot immediately; when nothing progressed (lease
              // contention, an error), the interval is soon enough — an
              // immediate retry loop would hammer the store for nothing.
              if (progressed) void drive().catch(() => {});
            });
        },
      });
    } finally {
      driving = false;
    }
  };
  const driveTimer = setInterval(
    () =>
      void drive().catch((error) =>
        log(
          `[worker] tick failed (store unreachable?): ${error instanceof Error ? error.message : String(error)}\n` +
            (error instanceof Error && error.stack !== undefined ? error.stack : ""),
        ),
      ),
    options.intervalMs ?? 5000,
  );
  driveTimer.unref?.();
  void drive().catch(() => {});

  // D4-c: the thread-warm sweeper. Expired snapshots and cap overflow are a
  // DISK budget on the sandbox hosts (Decision 16), so it is the worker's
  // own cadence, minute-grain like the reaper, and every failure is logged
  // and retried next pass — a sweeper that threw would take nothing down
  // with it but would also never clean anything.
  const threadWarmTimer = threadWarmSweepStore !== undefined ? setInterval(() => { void sweepThreadWarm(threadWarmSweepStore, { log }).catch(() => {}); }, 60_000) : undefined;
  threadWarmTimer?.unref?.();

  // Park-snapshot GC (snapshot-gc.ts): the merge-park and delegate-park
  // images no record owns. Same minute cadence as the thread-warm sweeper,
  // same never-throws posture, and the provider's deleteSnapshot routing
  // (host-tag aware). Absent on a provider that cannot delete snapshots —
  // every delete would fail, which is log noise, not cleaning. The warm
  // reference list is read through the same store the thread-warm sweeper
  // expires, whatever this worker's own flags, so a merge-park image that is
  // some thread's warmth is never this sweeper's to delete.
  const parkSnapshots = executor.deleteSnapshot !== undefined
    ? parkSnapshotSweeper(
        {
          listMeta: (listOptions) => options.runtime.listMeta(listOptions),
          loadEvents: (runId) => options.runtime.store.load(runId),
          warmImages: async () => (await threadWarmStore(options.runtime.config).list()).map((r) => r.image),
          deleteSnapshot: (image) => executor.deleteSnapshot!(image),
        },
        { log },
      )
    : undefined;
  const parkSnapshotTimer = parkSnapshots !== undefined
    ? setInterval(() => { void parkSnapshots.sweep().catch((error) => log(`[snapshot-gc] sweep failed: ${error instanceof Error ? error.message : String(error)}`)); }, 60_000)
    : undefined;
  parkSnapshotTimer?.unref?.();

  // Sandbox reconciler (sandbox-reap.ts): the daemon's live runs that no
  // non-terminal run owns — the runs that went terminal without a final
  // pass (cancelled while parked, the total-budget failure) and the workers
  // that died mid-run. Same minute cadence and never-throws posture as the
  // snapshot sweeper. Destructive only under SHIP_SANDBOX_REAP=on; the
  // default `log` mode names candidates so it can be watched before it
  // deletes anything. Absent on a provider that cannot list or destroy.
  const sandboxReap = executor.list !== undefined && executor.destroy !== undefined
    ? sandboxReaper(
        {
          list: () => executor.list!(),
          listMeta: (listOptions) => options.runtime.listMeta(listOptions),
          loadEvents: (runId) => options.runtime.store.load(runId),
          destroy: (handle) => executor.destroy!(handle),
        },
        { mode: resolveSandboxReapMode(process.env.SHIP_SANDBOX_REAP), log },
      )
    : undefined;
  const sandboxReapTimer = sandboxReap !== undefined
    ? setInterval(() => { void sandboxReap.sweep().catch((error) => log(`[sandbox-reap] sweep failed: ${error instanceof Error ? error.message : String(error)}`)); }, 60_000)
    : undefined;
  sandboxReapTimer?.unref?.();

  // The policy store is dashboard-authoritative; seed it from the env defaults
  // once (first run) so an operator who never opens the UI keeps the same
  // behavior, then let store edits win on every subsequent sweep.
  void options.runtime.policies
    .seed(envPolicies)
    .catch((err) => log(`[worker] policy seed failed: ${err instanceof Error ? err.message : String(err)}`));

  // Runs this worker launched and is still holding fleet resources for.
  const inFlight = new Map<string, string>();

  // Retry anything the outbox still owes. Rides the sweep timer rather than a
  // timer of its own: the retry cadence only has to be "eventually", and the
  // backoff inside the outbox is what actually paces it.
  const retryNotifications = async (): Promise<void> => {
    if (!notify.enabled) return;
    await flush();
  };

  let launchRecoveryAfter: string | undefined;
  const sweep = async (): Promise<void> => {
    if (options.runtime.launches) {
      try {
        const result = await recoverLaunches(options.runtime.launches, {
          after: launchRecoveryAfter,
          onError: (id) => log(`[worker] launch ${id} needs recovery; its accepted intent remains held`),
        });
        launchRecoveryAfter = result.after;
        if (result.recovered.length) log(`[worker] recovered ${result.recovered.length} accepted launch(es)`);
      } catch {
        log("[worker] launch recovery unavailable; skipping intake this sweep");
        return;
      }
    }
    // Re-read the live policies each tick so dashboard edits take effect
    // without a worker restart. Store wins over the env seed; a per-source
    // budget in the store overrides the global default.
    //
    // FAIL CLOSED on a read failure: auto-launching with only the env
    // defaults means auto-launching without the per-source budget caps the
    // operator set in the store — a degraded DB must never widen spend
    // authority. Proposals just wait; the sweep retries within seconds.
    let stored: SourcePolicy[];
    try {
      stored = await options.runtime.policies.list();
    } catch (err) {
      log(
        `[worker] policy read failed; skipping auto-launch this sweep (fail closed): ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    // Same fail-closed rule for the windows: an unreadable governance store
    // must not turn a 09:00-18:00 rule into "always".
    let windows: Windows;
    try {
      windows = (await options.runtime.governance.get()).windows;
    } catch (err) {
      log(
        `[worker] governance read failed; skipping auto-launch this sweep (fail closed): ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    const policies: Record<string, IntakePolicy> = { ...envPolicies };
    const storeBudgets: Record<string, number> = {};
    for (const p of stored) {
      policies[p.source] = p.policy;
      if (p.dailyBudgetUSD !== undefined) storeBudgets[p.source] = p.dailyBudgetUSD;
    }
    // Do not recycle claims based on missing events. Enqueue may still be
    // preparing the accepted request. Unaccepted interrupted claims are visible
    // in the Inbox and can be retried by an authorized user with the same ID.

    return sweepIntake({
      intake: options.runtime.intake,
      spend: options.runtime.spend,
      ...(resolveBudgetGate(options.runtime) !== undefined ? { budgetGate: resolveBudgetGate(options.runtime)! } : {}),
      admission,
      policies,
      windows,
      dailyAutoLimit: options.dailyAutoLimit ?? envInt("SHIP_DAILY_AUTO_LIMIT") ?? 10,
      maxConcurrentRuns: capacity.maxConcurrent,
      budgetFor: (source) => storeBudgets[source] ?? budgets[source] ?? defaultBudget,
      projects: options.runtime.projects,
      estimatedRunCostUSD,
      inFlight,
      outcomeOf: async (runId) => readOutcome(await options.runtime.store.load(runId)),
      newRunId: () => `run-${randomUUID().slice(0, 8)}`,
      launch: async (task, runId) => {
        await enqueueRun(options.runtime, {
          runId,
          task: task.detail !== undefined ? `${task.title}\n\n${task.detail}` : task.title,
          model: modelId,
          source: task.source,
          ...intakeJourney(task.kind),
          // The handle the webhook payload asserted for whoever opened the
          // issue. Unverified — the delivery signature proves the payload came
          // from the forge, not that the forge is honest about the author.
          actor: intakeActor(task.requestedBy, task.source),
          // A swept task was proposed by a webhook, a chat message, or an
          // issue body — never by a human typing into this process.
          trust: "external",
          // L6: a task whose text came from a PUBLIC board is classified before
          // it can push, whatever SHIP_CHANGE_CLASS says for this deployment.
          // The board's own gate already refuses to run automatically unless
          // the deployment-wide flag is on, so this is the narrower belt: it
          // survives someone turning that flag off without remembering that a
          // public board depends on it.
          ...(changeClassRequired(task.source) ? { changeClass: true } : {}),
          ...(task.repo !== undefined ? { repo: task.repo } : {}),
          ...(task.pr !== undefined ? { pr: task.pr } : {}),
          // DS1 (SHIP_STACKED_PRS): a stack-rebase task carries its recorded
          // facts into the run's input, where they admit the stack-rebase step.
          ...(task.stack !== undefined ? { stackRebase: task.stack } : {}),
          // L7: where the task came from, so the outcome can find its way home.
          // The Akiroo footer rides the issue body into the task's detail; the
          // structured ref is recovered from it here, once, at launch.
          origin: intakeOrigin(task),
        });
      },
      now: () => new Date(),
      log,
    });
  };

  // L1: the Akiroo hop. Ship PULLS — a worker behind a tailnet needs only
  // outbound HTTPS, and Akiroo never holds a forge token. No-op unless both
  // AKIROO_URL and AKIROO_PULL_TOKEN resolve. See src/akiroo.ts.
  //
  // Resolved EVERY tick rather than once at startup. The connect handshake
  // writes both values into the runtime config store from the web process while
  // this worker is already running, and the contract is that the worker picks
  // them up on its next poll — a target captured at boot would mean a restart
  // is still required, which is the whole thing the handshake removes.
  //
  // This is the worker loop, NOT a durable step: durable.ts never touches the
  // connector (`grep akiroo src/durable.ts` is empty, and must stay so). A
  // config read inside a durable step would change the step sequence on replay
  // and throw a NondeterminismError, leaving in-flight runs permanently
  // unrunnable. Keep the read here.
  const akirooCursor = options.runtime.akirooCursor;
  const akirooDecide = makeAkirooDecider(options.runtime);
  const akirooRepoPolicy = options.repoPolicy ?? policyFromEnv();
  const akirooState = makeAkirooState(undefined);
  // What the connector looked like on the previous tick, so the change is
  // logged once rather than every five seconds. The token is never part of it:
  // its identity is carried as a short digest so a rotation is still visible.
  let akirooPrint = "";
  const akirooSweep = async (): Promise<void> => {
    try {
      const resolution = await resolveAkirooTarget(options.runtime.config);
      const print =
        resolution.target === undefined
          ? `${resolution.status}:${resolution.reason ?? ""}`
          : `${resolution.status}:${resolution.target.url}:${akirooTokenPrint(resolution.target.token)}`;
      if (print !== akirooPrint) {
        akirooPrint = print;
        akirooState.retarget(resolution);
        if (resolution.target !== undefined) {
          log(
            `[worker] akiroo: pulling work from ${resolution.target.url}` +
              ` (${resolution.status === "runtime" ? "set by the connect handshake" : "from the environment"})`,
          );
        } else if (resolution.status === "misconfigured") {
          log(`[worker] akiroo: connector not usable — ${resolution.reason ?? "half-configured"}`);
        } else {
          log("[worker] akiroo: connector not configured");
        }
      }
      if (resolution.target === undefined) return;
      // DEPLOY.md documents the return leg as required; this enforces it at
      // connector start. See akirooConnectorRefusal for why the WHOLE
      // connector refuses rather than only the project rows.
      const refusal = akirooConnectorRefusal();
      if (refusal !== undefined) {
        akirooState.recordError(new Error(refusal));
        if (akirooPrint !== `no-notify:${refusal}`) {
          akirooPrint = `no-notify:${refusal}`;
          log(`[worker] akiroo: ${refusal}`);
        }
        return;
      }
      const deps: AkirooSweepDeps = {
        target: resolution.target,
        cursor: akirooCursor,
        deliveries: options.runtime.deliveries,
        receipts: new NucleusAkirooReceipts(options.runtime.db),
        intake: options.runtime.intake,
        registerProject: (payload) =>
          registerProject(
            {
              projects: options.runtime.projects,
              repoPolicy: akirooRepoPolicy,
              hookBase: (process.env.SHIP_PUBLIC_URL ?? "").replace(/\/+$/, ""),
              hookSecret: process.env.SHIP_WEBHOOK_SECRET ?? "",
              notify: projectNotify,
              log,
            },
            payload,
          ),
        enqueueScan: async (input) => {
          const runId = `run-${randomUUID().slice(0, 8)}`;
          await enqueueRun(options.runtime, {
            runId,
            task: input.task,
            model: input.model ?? modelId,
            repo: input.repo,
            mode: "scan",
            source: "akiroo",
            // The scan contract names a room, not a person, so the run is
            // recorded as unattributable rather than as the room's id.
            actor: intakeActor(undefined, "akiroo"),
            trust: "external",
            origin: input.origin,
          });
          return { runId };
        },
        decide: akirooDecide,
        repoPolicy: akirooRepoPolicy,
        log,
      };
      const result = await sweepAkiroo(deps);
      akirooState.recordPull(result);
      if (result.pulled > 0) {
        log(`[worker] akiroo: pulled ${result.pulled}, handled ${result.handled}, acked ${result.acked}`);
      }
    } catch (error) {
      // Logged, never thrown: Akiroo being unreachable — or the config store
      // being briefly unreadable — must not stop the intake sweep that shares
      // this tick.
      akirooState.recordError(error);
      log(`[worker] akiroo sweep: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // L6: promote notes that have crossed their board's threshold.
  //
  // Resident rather than an API route someone has to call: a board whose policy
  // is `auto` is a promise that Ship is watching it, and a promise kept only
  // when a cron remembers is not one. Same tick and same reentrancy guard as
  // the intake and Akiroo sweeps, and errors are logged rather than thrown for
  // the same reason — a board being unreadable must not stop the queue.
  const bulletinSweep = async (): Promise<void> => {
    try {
      const result = await sweepBulletin({
        store: options.runtime.bulletin,
        propose: (input) => proposeExternal(options.runtime, input),
        projectFor: (repo) => options.runtime.projects.forRepo(repo),
        log,
      });
      if (result.sent > 0) log(`[worker] bulletin: promoted ${result.sent} note(s)`);
    } catch (error) {
      log(`[worker] bulletin sweep: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // Let go of anything the upgrade fence is holding that this build can now
  // replay — the rollback half of the fence, so nobody has to remember it.
  // Errors logged, never thrown, like every other leg on this tick.
  const holdSweep = async (): Promise<void> => {
    try {
      await releaseUpgradeHolds({
        listMeta: () => options.runtime.listMeta(),
        loadEvents: (runId) => options.runtime.store.load(runId),
        markWake: (runId) => options.runtime.index.markWake(runId),
        saveMeta: (meta) => options.runtime.saveMeta(meta),
        log,
      });
    } catch (error) {
      log(`[worker] upgrade-hold sweep: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // Reentrancy guard: a sweep can outlast intervalMs when Nucleus is slow, and
  // two overlapping sweeps re-launch the same proposed task (duplicate PRs) and
  // double-count its spend. Skip a tick if the previous sweep is still running.
  // The Akiroo pull rides the same guard and the same tick for the same reason:
  // two overlapping pulls would both hand the same row to a handler.
  //
  // The chain is KEPT, not just flagged, so stop() can await it: an in-flight
  // sweep may hold claimed intake tasks whose enqueue never landed, or an
  // Akiroo pull between fetch and ack, and a shutdown that returned while one
  // was mid-pass abandoned it.
  let sweepChain: Promise<void> | null = null;
  // B1 PR watch: forge reads only, at most once per SHIP_PR_WATCH_INTERVAL_SEC
  // per process (per-PR spacing and error backoff live in each watch record).
  // Flag off = this returns before touching the store or the forge.
  let prWatchNextAt = 0;
  const prWatchTick = async (): Promise<void> => {
    if (!prWatchEnabled()) return;
    if (Date.now() < prWatchNextAt) return;
    prWatchNextAt = Date.now() + prWatchIntervalSec() * 1000;
    const r = await sweepPrWatch({
      config: options.runtime.config,
      listMeta: (o) => options.runtime.listMeta(o),
      store: options.runtime.store,
      intake: options.runtime.intake,
      projects: options.runtime.projects,
      policy: { ...(options.repoPolicy ?? policyFromEnv()), ...(options.gitToken !== undefined ? { gitToken: options.gitToken } : {}), ...(options.githubToken !== undefined ? { githubToken: options.githubToken } : {}) },
      log,
    });
    for (const p of r.proposed) if (p.created) log(`[worker] pr watch: ${p.reason} on ${p.repo}#${p.pr} proposed ${p.taskId}`);
    for (const u of r.unwatched) log(`[worker] pr watch: stopped watching ${u.repo}#${u.pr} (${u.why})`);
  };
  const intakeTimer = setInterval(() => {
    if (sweepChain !== null) return;
    sweepChain = sweep()
      .then(() => sweepSchedulesForWorker(options.runtime, log))
      .then(() => sweepScheduleDigests(options.runtime, { log }).catch(e => log(`[worker] schedule digests: ${e instanceof Error ? e.message : String(e)}`)))
      .then(() => akirooSweep())
      .then(() => bulletinSweep())
      .then(() => holdSweep())
      // S17: settle incident diagnoses whose scan runs finished (logged,
      // never thrown — an incident store that cannot be read must not stop
      // the queue).
      .then(() => sweepIncidents(options.runtime).catch(e => log(`[worker] incidents sweep: ${e instanceof Error ? e.message : String(e)}`)))
      // S17 completion: the observed-recovery loop. Watchable incidents (an
      // observe-sourced alert whose metric the share-token surface answers
      // for) get their service read every poll tick; healthy for the whole
      // window flips them to `recovered` with the reads as evidence. Inert
      // without OBSERVE_URL + OBSERVE_READ_TOKEN (the same wiring the
      // delivery health verdict uses) — and unlike that leg there is no
      // OBSERVE_SERVICE/OBSERVE_REPO floor here because the service to read
      // comes from each incident's own attribution, never from worker env.
      .then(() => (async () => {
        const readHealth = incidentRecoveryReader();
        if (readHealth === undefined) return;
        const r = await sweepIncidentRecovery(
          { config: options.runtime.config, readHealth },
          {
            ...(Number(process.env.SHIP_INCIDENT_RECOVERY_MINUTES) > 0 ? { windowMinutes: Number(process.env.SHIP_INCIDENT_RECOVERY_MINUTES) } : {}),
            ...(Number(process.env.SHIP_INCIDENT_RECOVERY_POLL_SECONDS) > 0 ? { pollSeconds: Number(process.env.SHIP_INCIDENT_RECOVERY_POLL_SECONDS) } : {}),
          },
        );
        if (r.recovered > 0) log(`[worker] incidents: ${r.recovered} recovered`);
        for (const e of r.errors) log(`[worker] incidents recovery: ${e.id}: ${e.error}`);
      })().catch(e => log(`[worker] incident recovery: ${e instanceof Error ? e.message : String(e)}`)))
      // Opt-in read-only auto-diagnosis: an automatically-sourced incident
      // (Dash or Observe) still attributed-and-undiagnosed past its
      // project's incidentAutoDiagnoseMinutes gets the SAME scan-only
      // diagnosis the page's button starts. Off unless
      // SHIP_INCIDENT_AUTO_DIAGNOSE=on AND the project opts in; capped per
      // rolling hour; remediation is never reached from here (Decision 13).
      .then(() => (async () => {
        if (!incidentAutoDiagnoseEnabled()) return;
        const evidence = incidentEvidenceDeps(options.runtime);
        const r = await sweepIncidentAutoDiagnose(
          {
            config: options.runtime.config,
            projects: options.runtime.projects,
            enqueue: async (enqueueOptions) => {
              await enqueueRun(options.runtime, {
                ...enqueueOptions,
                actor: enqueueOptions.actor ?? { id: "ship:auto-diagnose", display: "auto-diagnose", kind: "intake" },
              });
            },
            model: modelId,
            newRunId: () => `run-${randomUUID().slice(0, 8)}`,
            ...(evidence !== undefined ? { evidence } : {}),
          },
          { maxPerHour: incidentAutoDiagnoseMaxPerHour() },
        );
        for (const id of r.started) log(`[worker] incidents: auto-diagnosis started for ${id}`);
        if (r.limited > 0) log(`[worker] incidents: ${r.limited} auto-diagnosis(es) held by the hourly cap`);
        for (const e of r.errors) log(`[worker] incidents auto-diagnose: ${e.id}: ${e.error}`);
      })().catch(e => log(`[worker] incident auto-diagnose: ${e instanceof Error ? e.message : String(e)}`)))
      // S18: advance coordinations — launch the next child when its
      // dependency merged, hold on failure. One pass per coordination is
      // cheap; the record's own fencing makes a slow pass harmless.
      .then(() => (async () => {
        for (const c of await listCoordinations(options.runtime)) {
          try {
            await launchNext(options.runtime, c.id);
          } catch (e) {
            log(`[worker] coordination ${c.id}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      })().catch(e => log(`[worker] coordination sweep: ${e instanceof Error ? e.message : String(e)}`)))
      .then(() => serveWorkspaceRequests(options.runtime, executor, { ...workspacePolicyFromEnv(), ...options.repoPolicy, ...(options.gitToken !== undefined ? { gitToken: options.gitToken } : {}), ...(options.githubToken !== undefined ? { githubToken: options.githubToken } : {}) }).catch(e => log(`[worker] workspace request: ${e instanceof Error ? e.message : String(e)}`)))
      .then(() => prWatchTick().catch(e => log(`[worker] pr watch: ${e instanceof Error ? e.message : String(e)}`)))
      // D5 live view: refresh the running diff of watched active runs only.
      // Strictly inert when SHIP_LIVE_VIEW is not `on` (no store read at all).
      .then(() => liveViewEnabled()
        ? serveLiveDiffs(options.runtime, executor).then((r) => { for (const e of r.errors) log(`[worker] live diff: ${e}`); }).catch(e => log(`[worker] live diff: ${e instanceof Error ? e.message : String(e)}`))
        : undefined)
      .then(() => retryNotifications())
      .catch((error) => log(`[worker] intake sweep: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        sweepChain = null;
      });
  }, options.intervalMs ?? 5000);
  intakeTimer.unref?.();

  // Fleet heartbeat: announce this worker's host, sandbox, capacity, and live
  // load so the dashboard can show the fleet. Staleness (a dead process) is
  // inferred from lastSeen, so the interval doubles as the liveness signal.
  const startedAt = new Date().toISOString();
  const sandboxLabel = process.env.SHIP_SANDBOX_URL ?? "host";

  // B4: is this the forge's own box?
  //
  // Once, at startup, before any run is claimed. It costs one sandbox and it is
  // the one decision an operator must never be left to remember — see
  // colocation.ts for why the answer is a refusal rather than a warning.
  // Deliberately fire-and-forget with its own error handling: a probe that
  // cannot run must not stop a worker from starting, but it also must not be
  // silently read as "safe" (detectForgeColocation reports it as unknown).
  for (const warning of credentialWarnings(options.repoPolicy ?? policyFromEnv())) log(`[worker] WARNING: ${warning}`);
  void checkForgeColocation({ executor: options.executor, repoPolicy: options.repoPolicy, log }).catch((error) => {
    log(`[worker] forge co-location check: ${error instanceof Error ? error.message : String(error)}`);
  });
  const beat = (): Promise<void> => {
    // Sense on the beat rather than relying on the drive loop's hostOk() having
    // run: the numbers this publishes and the ceiling it reports then come from
    // ONE snapshot, and both are at most one beat old. This is where the
    // ceiling is re-derived, so adding a VM's worth of RAM or clearing a full
    // disk raises it within 15s, and a squeeze lowers it within 15s.
    resense();
    return (
      // Renewing first: a concurrency slot carries a TTL so a dead worker cannot
      // wedge the fleet, which means a LIVE worker has to keep saying it is alive.
      // The per-repo locks (C7) carry the same TTL for the same reason — a run
      // can outlive one 5-minute window, and a repo queue must not stall behind
      // an expired lock nobody renews.
      admission
        .renewSlots()
        .catch(() => {})
        .then(() => admission.renewRepos().catch(() => {}))
        .then(() =>
          options.runtime.fleet.heartbeat({
            owner: options.runtime.owner,
            host,
            sandbox: sandboxLabel,
            maxConcurrent: capacity.maxConcurrent,
            activeRuns: inflight.size,
            startedAt,
            lastSeen: new Date().toISOString(),
            freeMemMB: lastLoad.freeMemMB,
            load1: Math.round(lastLoad.load1 * 100) / 100,
            cpus: lastLoad.cpus,
            ...(held !== null ? { held } : {}),
            totalMemMB: lastLoad.totalMemMB,
            capacityBinding: capacity.binding,
            ...(lastLoad.disk !== undefined
              ? {
                  diskFreeMB: lastLoad.disk.freeMB,
                  diskUsedPct: lastLoad.disk.usedPct,
                  inodeUsedPct: lastLoad.disk.inodeUsedPct,
                }
              : {}),
          }),
        )
        .catch((error) => log(`[worker] fleet heartbeat: ${error instanceof Error ? error.message : String(error)}`))
    );
  };
  void beat();
  const heartbeatTimer = setInterval(() => void beat(), 15000);
  heartbeatTimer.unref?.();

  // Self-observability (P3-6): one health pass a minute — queue depth, worker
  // liveness, stuck-run detection — reported locally only when the picture
  // CHANGES (plus a periodic reminder), and always emitted to Observe's log
  // ingest when wired. Reports, never kills: a "stuck" run may be a long
  // thinking call, and terminating a live run is the operator's call with the
  // evidence in front of them. The gate exists because a replaced worker
  // container used to log one stale-worker line per minute for a day.
  const selfwatch = makeObserveLogEmitter(log);
  const selfwatchIntervalS = envInt("SHIP_SELFWATCH_INTERVAL_S") ?? 60;
  const warningGate = new WarningGate(30);
  let selfwatchTimer: ReturnType<typeof setInterval> | undefined;
  if (selfwatchIntervalS > 0) {
    const watch = (): Promise<void> =>
      selfwatchOnce({
        runtime: options.runtime,
        fleet: options.runtime.fleet,
        owner: options.runtime.owner,
        activeRuns: inflight.size,
        log,
        warnSink: (lines) => {
          for (const line of warningGate.admit(lines)) log(`[selfwatch] ${line}`);
        },
        ...(selfwatch.enabled ? { emitter: selfwatch } : {}),
      }).then(() => undefined);
    void watch().catch(() => {});
    selfwatchTimer = setInterval(() => void watch().catch(() => {}), selfwatchIntervalS * 1000);
    selfwatchTimer.unref?.();
  }

  // Retire workers that stopped heartbeating a long time ago. The registry
  // keeps every worker it has ever seen, so without this the Fleet page slowly
  // fills with dead hosts (ours had entries last seen 400+ hours back) and the
  // table never stops growing. A day is far past the 45s staleness mark, so a
  // box that is merely down still shows up as stale before it is forgotten.
  const retentionMs = 24 * 60 * 60 * 1000;
  const reap = (): Promise<void> =>
    options.runtime.fleet
      .prune(new Date(Date.now() - retentionMs))
      .then((dropped) => {
        if (dropped > 0) log(`[worker] fleet: retired ${dropped} worker(s) unseen for over 24h`);
      })
      .catch((error) => log(`[worker] fleet prune: ${error instanceof Error ? error.message : String(error)}`));
  void reap();
  const reapTimer = setInterval(() => void reap(), 60 * 60 * 1000);
  reapTimer.unref?.();

  // Crash-left preview checkouts (A.6): deployPreview cleans its worktree and
  // ref in a finally, but a SIGKILL skips finallys, and UUID leftovers then sit
  // in the operator's clone forever. The sweep removes only what is verifiably
  // ours (.teploy-ship-preview-<uuid> worktrees of this clone past a safe age,
  // and refs/ship-previews refs with no worktree left); everything else is
  // kept. Scoped to the configured preview directory — per-app clones under a
  // preview root are swept when they are the configured dir.
  if (previewTargetFromEnv() !== undefined) {
    const target = previewTargetFromEnv()!;
    void sweepStalePreviewCheckouts(target)
      .then((sweep) => {
        for (const r of sweep.removed) log(`[worker] preview sweep: removed ${r.kind} ${r.at}`);
        if (sweep.removed.length > 0) log(`[worker] preview sweep: ${sweep.removed.length} removed, ${sweep.kept.length} kept`);
      })
      .catch((error) => log(`[worker] preview sweep: ${error instanceof Error ? error.message : String(error)}`));
  }

  // Audit 2026-12 S-11: harness credentials sealed before HKDF + row-id AAD
  // are re-sealed in the new format once; reads open both meanwhile, and a
  // row that cannot be opened (a rotated SHIP_CONFIG_KEY) is left as it is.
  if (options.runtime.harnessCredentials !== undefined) {
    void options.runtime.harnessCredentials
      .resealLegacy()
      .then((r) => {
        if (r.resealed > 0) log(`[worker] harness credentials: re-sealed ${r.resealed} stored credential(s) in the current format`);
        if (r.failed > 0) log(`[worker] harness credentials: ${r.failed} stored credential(s) could not be opened to re-seal (SHIP_CONFIG_KEY rotated?) — store them again`);
      })
      .catch((error) => log(`[worker] harness credentials re-seal: ${error instanceof Error ? error.message : String(error)}`));
  }

  // SHIP-02 tier 2: the worker-side git staging repositories (git-outside.ts)
  // are a cache; one unused for a week is removed and re-created on next use.
  if (gitOutsideSandbox()) {
    void sweepGitStaging()
      .then((removed) => {
        if (removed.length > 0) log(`[worker] git staging sweep: removed ${removed.length} unused staging repositories`);
      })
      .catch((error) => log(`[worker] git staging sweep: ${error instanceof Error ? error.message : String(error)}`));
  } else {
    log("[worker] WARNING: SHIP_GIT_OUTSIDE_SANDBOX=off — credentialed git runs inside the agent's container, where the token is readable from /proc (SHIP-02)");
  }

  // Approved delivery execution (Package B, S14): one operator-approved
  // promotion at a time, fenced by the store's approved→executing claim so
  // two workers can never both deploy. The execution path is OFF until the
  // trusted working copy exists (SHIP_DELIVERY_DIR): an approval made
  // anyway is HELD with the reason rather than sitting unexecutable
  // forever — the record always tells the operator what it is waiting for.
  const deliveryDir = process.env.SHIP_DELIVERY_DIR;
  const deliveryStaleMs = Number(process.env.SHIP_DELIVERY_STALE_MS ?? "") > 0 ? Number(process.env.SHIP_DELIVERY_STALE_MS) : 35 * 60_000;
  const deliveryRunner: CommandRunner = hostRunner();
  // S27 opt-in (SHIP_DEPLOY_ADAPTER=teploy, default off): the deploy step and
  // rollbacks go through the TeployAdapter journey instead of the inline commands.
  const deliveryAdapter = deployAdapterFlagOn() && deliveryDir !== undefined && deliveryDir !== ""
    ? { adapter: teployDeliveryAdapterFactory({ dir: deliveryDir, run: deliveryRunner }) }
    : {};
  if ("adapter" in deliveryAdapter) log("[worker] delivery: SHIP_DEPLOY_ADAPTER=teploy — deploys and rollbacks run through the TeployAdapter");
  /**
   * The telemetry binding a delivery's health verdict reads through: the
   * worker's env target plus the PROJECT's declared Observe service when the
   * record's repo has one (the per-repo attribution D1 exists for — a wrong
   * service's metrics are worse than silence).
   */
  const observeBindingFor = async (record: { repo?: string }): Promise<{ observe: import("./delivery.js").ObserveHealthBinding }> => ({
    observe: {
      target: telemetryTargetFromEnv(),
      ...(record.repo !== undefined
        ? { project: await options.runtime.projects.forRepo(record.repo).catch(() => null) }
        : {}),
    },
  });
  const sweepDeliveries = (): Promise<void> => {
    const records = options.runtime.deliveryRecords;
    if (records === undefined) return Promise.resolve();
    return records
      .due("approved", 1)
      .then(async ([approved]) => {
        if (approved !== undefined) {
          const claimed = await records.transition(approved.id, "approved", "executing", {});
          if (claimed.state !== "executing") return; // another worker claimed it first
          const outcome = await executeDelivery(claimed, {
            dir: deliveryDir,
            run: deliveryRunner,
            // S15: the approving actor's authority is rechecked against the
            // LIVE stores at execution — an approval cannot outlive its grant.
            authority: { governance: options.runtime.governance, users: options.runtime.users },
            ...deliveryAdapter,
          });
          const to = outcome.state === "held" ? "held" : "unknown";
          await records
            .transition(claimed.id, "executing", to, {
              ...(outcome.artifactDigest !== undefined ? { artifactDigest: outcome.artifactDigest } : {}),
              ...(outcome.configIdentity !== undefined ? { configIdentity: outcome.configIdentity } : {}),
              ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
            })
            .then(() => log(`[worker] delivery ${approved.id} → ${to}`))
            .catch((error: unknown) =>
              log(`[worker] delivery ${approved.id}: outcome could not be recorded: ${error instanceof Error ? error.message : String(error)}`),
            );
          return;
        }
        // Operator-requested rollbacks execute ONE at a time from the
        // trusted copy, claim-fenced like the delivery itself, and are
        // verified by reading the target back — never by the command's
        // exit code alone.
        const [rollback] = await records.dueRollbacks("requested", 1);
        if (rollback !== undefined) {
          const claimed = await records.claimRollback(rollback.id);
          if (claimed.rollback?.state !== "executing") return;
          const outcome = await executeDeliveryRollback(claimed, {
            dir: deliveryDir,
            run: deliveryRunner,
            // The requester's authority is rechecked at action time, like an approval's.
            authority: { governance: options.runtime.governance, users: options.runtime.users },
            ...deliveryAdapter,
          });
          await records.finishRollback(claimed.id, outcome);
          log(`[worker] delivery rollback ${claimed.id} → ${outcome.state}: ${outcome.evidence ?? ""}`);
          return;
        }
        // Reconcile one unknown delivery by reading the target back: unknown
        // is a promise to verify, not a resting state. Confirmed needs the
        // version AND the artifact on the target; a readable target running
        // something else fails with that evidence; an unreadable one stays
        // unknown and retries on the next sweep.
        const [unknown] = await records.due("unknown", 1);
        if (unknown !== undefined) {
          const read = await readBackDelivery(unknown, { dir: deliveryDir, run: deliveryRunner, ...(await observeBindingFor(unknown)) });
          if (read.outcome === "confirmed") {
            await records.transition(unknown.id, "unknown", "confirmed", {
              reason: read.detail,
              // Health honesty (contract Q3): a real verdict when the
              // destination has telemetry, an honest unknown with its reason
              // when it does not — never silent, never blocking.
              health: read.health,
              healthReason: read.healthReason,
            });
            log(`[worker] delivery ${unknown.id} → confirmed (health: ${read.health})`);
          } else if (read.outcome === "mismatch") {
            await records.transition(unknown.id, "unknown", "failed", { reason: read.detail });
            log(`[worker] delivery ${unknown.id} → failed (read-back: ${read.detail})`);
          } else {
            // Unreadable: stays unknown and retries every sweep, so say so
            // loudly once it has waited past the bound — the run page shows
            // the same age signal.
            const escalation = unknownEscalation(unknown, Date.now());
            if (escalation !== null) log(`[worker] delivery ${unknown.id} ESCALATION: ${escalation} (${read.detail})`);
          }
          return;
        }
        // A record stuck in executing past the staleness window is a worker
        // that died between claim and outcome: read the target back — a
        // target already on the approved pair confirms, anything else holds
        // with the evidence so a human can re-approve the retry.
        const [stuck] = (await records.due("executing", 10)).filter((r) => isStaleExecuting(r, Date.now(), deliveryStaleMs)).slice(0, 1);
        if (stuck !== undefined) {
          const read = await readBackDelivery(stuck, { dir: deliveryDir, run: deliveryRunner, ...(await observeBindingFor(stuck)) });
          if (read.outcome === "confirmed") {
            await records.transition(stuck.id, "executing", "confirmed", {
              reason: `stale execution reconciled: ${read.detail}`,
              health: read.health,
              healthReason: read.healthReason,
            });
            log(`[worker] delivery ${stuck.id} → confirmed (stale execution reconciled by read-back)`);
          } else {
            await records.transition(stuck.id, "executing", "held", {
              reason: `execution did not complete (worker died or restarted) and ${read.outcome === "unreadable" ? "the target could not be read back" : "the target does not run the approved delivery"} — re-approve to retry (${read.outcome}: ${read.detail})`,
            });
            log(`[worker] delivery ${stuck.id} → held (stale execution reconciled)`);
          }
          return;
        }
        // The same window for a rollback stuck executing after a worker death:
        // nothing else moves it (the route refuses a second request), so read
        // the target back and record done/failed with the evidence.
        const [stuckRollback] = (await records.dueRollbacks("executing", 10)).filter((r) => isStaleRollbackExecuting(r, Date.now(), deliveryStaleMs)).slice(0, 1);
        if (stuckRollback !== undefined) {
          const outcome = await reconcileStaleRollback(stuckRollback, { dir: deliveryDir, run: deliveryRunner });
          await records.finishRollback(stuckRollback.id, outcome);
          log(`[worker] delivery rollback ${stuckRollback.id} → ${outcome.state} (stale execution reconciled): ${outcome.evidence ?? ""}`);
        }
      })
      .catch((error) => log(`[worker] delivery sweep: ${error instanceof Error ? error.message : String(error)}`));
  };
  const deliveryTimer = setInterval(() => void sweepDeliveries(), 60_000);
  deliveryTimer.unref?.();
  void sweepDeliveries();

  log(`[worker] watching for due runs as ${options.runtime.owner}`);
  return {
    /**
     * Stop taking new work. Returns once the timers are down AND any intake
     * sweep in flight has settled — the sweep chain can hold claimed tasks or
     * a mid-ack Akiroo pull, and abandoning one is what this exists to
     * prevent. Use {@link busy} to wait for what is still executing before
     * tearing the runtime down under it.
     */
    stop: async () => {
      stopping = true;
      clearInterval(intakeTimer);
      clearInterval(heartbeatTimer);
      clearInterval(reapTimer);
      clearInterval(deliveryTimer);
      if (selfwatchTimer !== undefined) clearInterval(selfwatchTimer);
      if (threadWarmTimer !== undefined) clearInterval(threadWarmTimer);
      if (parkSnapshotTimer !== undefined) clearInterval(parkSnapshotTimer);
      if (sandboxReapTimer !== undefined) clearInterval(sandboxReapTimer);
      clearInterval(driveTimer);
      // The wait the rewritten shutdown dropped: a sweep that was mid-pass
      // when the timers cleared. The chain never rejects (every leg catches),
      // so awaiting it is safe even against a store that errors late.
      if (sweepChain !== null) await sweepChain;
      // One last flush so a notification owed by a run that just finished is
      // attempted before the process goes, rather than waiting for the next
      // worker to pick it up.
      if (notify.enabled) await flush().catch(() => {});
    },
    /**
     * True while there is work a shutdown would interrupt: a run executing, a
     * launch in flight, a sweep mid-pass, or detached completion work (spend
     * settlement, the outbox, the meta write) that has not landed.
     *
     * `settling` is the one a caller cannot see any other way, and it is the
     * one that matters most: a run's cost reaching the ledger is the only piece
     * of this the next worker cannot redo.
     */
    busy: () => inflight.size > 0 || launching.size > 0 || sweepChain !== null || settling > 0,
    /** Runs executing on this worker right now — what a shutdown would interrupt. */
    executing: () => [...inflight],
    /** Completion work started but not landed. Zero means nothing is owed to the store. */
    unsettled: () => settling,
  };
}

/**
 * Run the B4 co-location gate once, at worker startup.
 *
 * Exported for the test, and because an operator standing up a new box wants to
 * be able to ask the question before committing to it.
 *
 * When it fires the process EXITS. A worker that keeps running while refusing
 * every launch looks healthy on the Fleet page and quietly does nothing, which
 * is the worst of both — and the operator's next action is the same either way:
 * move the worker, or set the override.
 */
export async function checkForgeColocation(deps: {
  executor: ExecutorProvider;
  repoPolicy?: RepoPolicyConfig;
  log: (line: string) => void;
  /** Injected by the test; production exits the process. */
  onRefuse?: (message: string) => void;
}): Promise<void> {
  const origins = forgeOrigins(deps.repoPolicy);
  if (origins.length === 0) return;

  // The probe runs in a real sandbox on the host the sandboxes run on, which is
  // the whole point — nothing else can see past this process's netns.
  const probe: SandboxProbe | undefined =
    deps.executor.isolated === true
      ? async (command: string) => {
          const created = await deps.executor.create();
          try {
            const result = await deps.executor.attach(created.handle).exec(command, { timeoutMs: 20_000 });
            return { exitCode: result.exitCode, stdout: result.stdout };
          } finally {
            await deps.executor.destroy?.(created.handle).catch(() => {});
          }
        }
      : undefined;

  const result = await detectForgeColocation({
    origins,
    // What the gate is actually about: where the agent's code runs. A remote
    // pool means the worker may sit beside the forge — see colocation.ts.
    sandboxUrls: parseSandboxUrls(process.env.SHIP_SANDBOX_URL),
    ...(probe !== undefined ? { probe } : {}),
  });
  for (const note of result.unknown) deps.log(`[worker] forge co-location: could not determine — ${note}`);
  if (result.colocated.length === 0) return;

  if (colocationOverridden()) {
    deps.log(colocationOverrideNotice(result.colocated));
    return;
  }
  const message = colocationRefusal(result.colocated);
  deps.log(`[worker] ${message}`);
  if (deps.onRefuse !== undefined) {
    deps.onRefuse(message);
    return;
  }
  process.exit(3);
}

// forgeOrigins moved to repo-policy.ts so `teploy-ship join` can check the
// same forges without importing the worker; re-exported for existing callers.
export { forgeOrigins } from "./repo-policy.js";
