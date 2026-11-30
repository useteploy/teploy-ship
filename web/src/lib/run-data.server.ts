import { randomUUID } from "node:crypto";
import { threadHistory, workspaceInspection, refreshForgeIfStale } from "./workspace.server.js";
import type { WorkspaceReply } from "../../../dist/workspace-requests.js";
import { resolveEditorReply } from "../../../dist/workspace-requests.js";
import {
  loadTakeover,
  mayAcquireTakeover,
  takeoverHistoryKey,
  takeoverReplyKey,
  type TakeoverRecord,
  type TakeoverSession,
} from "../../../dist/takeover.js";
import { testIntegrityPanel, parseOraclePaths, type TestIntegrityPanel } from "./test-integrity-view.js";
import { workspaceRecovery, conversation, diffSnapshots, evidence, previewPanel } from "./workspace.js";
import type { Message, DiffSnapshot, Evidence, PreviewPanel } from "./workspace.js";
import { publicOrigin } from "./oidc.server.js";
import { previewFrameBase } from "./preview-frame.server.js";
import { parseSupersededMark, previewSupersededKey } from "../../../dist/preview-supersede.js";
import { unknownEscalation } from "../../../dist/delivery.js";
import { costUSD, isPricedModel, pendingQuestion, verificationFactsFromEvents, forkEnabled, isForkableSourceStatus, stackedPrsEnabled } from "./ship.server.js";
import { typicalDuration } from "./expect.js";
import type { Typical } from "./expect.js";
import { isAskEvent } from "teploy-ship/ask";
import { steerLoopExited, steerRefusal, steerReplyRefusal } from "teploy-ship/harness-capabilities";
import type { RunMeta, ScanFinding } from "teploy-ship/runtime";
import { shipRuntime } from "./store.server.js";
import { currentUser } from "./session.server.js";
import { may } from "./authority.server.js";
import { runOutcome, toTimeline, recordedSteps } from "./timeline.js";
import type { RunOutcome, TimelineItem, RecordedStep } from "./timeline.js";
import { startSpan } from "./observe.server.js";
import { ProjectIdentityError } from "../../../dist/projects.js";
import { taskRootRunId as resolveTaskRoot } from "../../../dist/task-session.js";
import { taskRecord } from "teploy-ship/task-record";
import type { DeliveryOutcome } from "teploy-ship/task-record";
import { findingContinuityLines } from "./finding-continuity-view.js";
import { planGroundingView } from "./plan-grounding-view.js";
import type { PlanGroundingView } from "./plan-grounding-view.js";
import { harnessIdentityView } from "./harness-identity-view.js";
import type { HarnessIdentityView } from "./harness-identity-view.js";
import { taskStateView } from "./task-state.js";
import type { TaskStateView } from "./task-state.js";
import { threadViewEnabled } from "./thread-chain.server.js";
import { liveViewEnabled } from "./live-view.server.js";
import { mayViewRun, runRepoOf } from "./run-access.server.js";
import type { MayViewRun } from "./run-access.server.js";
import { mayReadRun, readAuditUnavailable, recordRead } from "./run-read.server.js";
import type { ThreadHistoryOptions } from "./workspace.server.js";

/** What a caller may vary about `runData`. Both fields are test seams; production passes none. */
export interface RunDataDeps {
  /** Tests only: stands in for run-access mayViewRun. */
  mayView?: MayViewRun;
  /** The 404 for a run this caller may not read (or, for a scoped token, an unknown one). */
  notFound?: () => Response;
}

export interface RunData {
  followUpRequestId: string;
  userMessage?: string;
  journey?: string;
  forge: WorkspaceReply | null;
  workspace: WorkspaceReply | null;
  recovery: ReturnType<typeof workspaceRecovery>;
  ancestors: { runId: string; task: string; messages: Message[] }[];
  view: string;
  messages: Message[];
  snapshots: DiffSnapshot[];
  evidence: Evidence;
  /** Advisory test-integrity read of the published diff; never an input to any decision. */
  testIntegrity: TestIntegrityPanel;
  /** Advisory comparison with the earlier review (S09); absent unless the run recorded one. */
  findingContinuity?: string[];
  /** Model, harness, revision and configuration that wrote the run (S13); absent unless recorded. */
  harnessIdentity?: HarnessIdentityView;
  /** The run page's preview panel state, decided server-side (expiry uses the server clock). */
  previewPanel: PreviewPanel;
  parentRunId?: string;
  taskRootRunId?: string;
  /**
   * DF1 (SHIP_FORK): the run this one was forked from, with the recorded
   * pushed commit it started at. Absent on every non-fork run — the key is
   * additive, so flag-off payloads render exactly as before.
   */
  forkedFrom?: { runId: string; sha?: string };
  /**
   * DS1 (SHIP_STACKED_PRS): the run this one is stacked on, with the base's
   * pull request, work branch and recorded head it was cut at — read off the
   * recorded input exactly like forkedFrom, never re-derived. Absent on every
   * non-stacked run; the key is additive, so flag-off payloads render exactly
   * as before.
   */
  stackedOn?: { runId: string; pr?: number; branch?: string; sha?: string };
  canSteer: boolean;
  canLaunch: boolean;
  /** DF1 (SHIP_FORK): the Fork action may be offered (flag on, forkable source, launch authority). */
  canFork: boolean;
  /**
   * DS1 (SHIP_STACKED_PRS): the Stack action may be offered — flag on, launch
   * authority, and this run OPENED a pull request (`repo-pr` step) that is not
   * itself stacked and is not known to have closed. The live forge read is
   * best-effort: an unknown state still offers and the enqueue behind the
   * action re-refuses every unstackable run by name.
   */
  canStack: boolean;
  planSupported: boolean;
  requirePlanReview: boolean;
  hasPr: boolean;
  messageError: string | null;
  meta: RunMeta | null;
  items: TimelineItem[];
  outcome: RunOutcome;
  costUSD: number;
  /** False when the model is absent from the pricing table and the cost is a ceiling, not a price. */
  costPriced: boolean;
  /** True when the run consumed a quota Ship cannot price (P5-3): counted on Spend, never a dollar figure. */
  costUnpriced: boolean;
  runId: string;
  eventCount: number;
  /** The agent's proposed plan, when this run is parked on plan approval. */
  plan?: string;
  /**
   * Advisory plan grounding (S07): whether the files, symbols and commands
   * the plan names exist in the committed tree, read off the `plan-think`
   * step's additive `grounding` field. Absent unless the run was made with
   * SHIP_PLAN_GROUNDING; never an input to the decision.
   */
  planGrounding?: PlanGroundingView;
  /**
   * What a scan run found (L2 / D3), read off its `scan-findings` step.
   *
   * A scan opens no pull request, so without this the run page shows a
   * completed run with no deliverable on it at all — which is exactly how the
   * prompt-only MVP managed to produce seven scans nobody could read.
   */
  findings: ScanFinding[];
  /** Why entries were dropped, or why no array was found. Shown when non-empty. */
  findingsNotes: string[];
  /** The merged change's delivery record (Package B), when one exists. */
  delivery?: {
    state: string;
    repo?: string;
    mergedSha?: string;
    reviewedHead?: string;
    destination?: string;
    recoveryVersion?: string;
    artifactDigest?: string;
    actor?: string;
    reason?: string;
    /** S15 wired health: healthy/degraded/unknown + why, never silent. */
    health?: string;
    healthReason?: string;
    /** Set when an `unknown` delivery has waited past the bound for its read-back. */
    escalation?: string;
    /** Additive rollback receipts (the operation rides, never a state change). */
    rollback?: { state: string; actor: string; reason: string; requestedAt: string; finishedAt?: string; evidence?: string };
  };
  deliveryError?: string;
  /**
   * The task's execution / acceptance / delivery as three separate states
   * (S03), projected read-only from the runs of this thread. Null when the
   * lineage could not be read; `taskStateError` then says why.
   */
  taskState: TaskStateView | null;
  taskStateError?: string;
  /** True when this run is a scan, even if it found nothing. */
  isScan: boolean;
  /** Steerable run (input.steer): show the steer box while active. */
  steerable: boolean;
  /** Steer notes sent but not yet consumed by a turn. */
  steerPending: string[];
  /**
   * D2 two-way steering (input.steerReply): the composer offers steer/queue
   * and an interrupt. Present only on runs whose input admits it, so a
   * flag-off page payload carries no new key.
   */
  steerReply?: true;
  /** Queued messages and interrupts not yet claimed by a checkpoint (steerReply runs only). */
  heldPending?: Array<{ mode: "queue" | "interrupt"; text: string }>;
  /** Every step-completed event, ordered — the log's index (see timeline.ts). */
  steps: RecordedStep[];
  /** ?decision=stale|taken — read server-side so the banner survives hydration. */
  decision: string | null;
  /** ?cancel=failed */
  cancelFailed: boolean;
  /** ?denied=approve|steer — the authority grant this account lacks. */
  denied: string | null;
  /** The agent's question, when this run is parked on an ```ask. */
  question?: string;
  /** What the run is doing right now (live.ts), while it executes. */
  live: { phase: string; turn?: number; detail?: string; updatedAt: string } | null;
  /** Median duration of earlier completed runs on the same repo, when there are enough. */
  typical: Typical | null;
  /** When this run was enqueued, for the elapsed line. */
  createdAt?: string;
  /** Package C: writable-workspace takeover state for this run's sandbox. */
  takeover: {
    /** True when the run is parked at a decision the resumed agent consumes, a workspace exists, and no lease is held. */
    available: boolean;
    /** Why not, when available is false and someone might expect otherwise. */
    reason?: string;
    record?: { holder: string; expiresAt: string; acquiredAt: string; pathsWritten: string[]; execsRun: string[]; browserOps?: string[] };
    /** The last mediated operation's result (any holder), for the panel. */
    reply?: { id: string; kind: string; at: string; output?: string; error?: string; truncated?: boolean; running?: boolean; path?: string; browser?: { artifact?: string; url?: string; width?: number; height?: number; format?: string } };
    history: TakeoverSession[];
    /** The project's declared tests command — the only exec takeover may run. */
    testsCommand?: string;
  };
  /** ?takeover=pending — a takeover operation was requested; the worker answers within a sweep. */
  takeoverPending: boolean;
  /**
   * SHIP_THREAD_VIEW only (on unless explicitly off): the run page may fetch
   * the thread strip. Absent (flag off) the page renders exactly as before —
   * the key is additive and nothing else reads it.
   */
  threadView?: true;
  /**
   * SHIP_LIVE_VIEW (on unless explicitly off): the page polls
   * /api/runs/<id>/live for the terminal tail and running diff while the run
   * is active. Absent (flag off) the page renders exactly as before.
   */
  liveView?: true;
  /** ?tab= — the workspace panel tab the holder had open (console/editor/browser/changes/handback). */
  takeoverTab: "console" | "editor" | "browser" | "changes" | "handback";
  /** The signed-in user's name, so the card can say "held by you". */
  viewer: string | null;
}

/**
 * The `scan-findings` step's recorded result (a ParsedFindings).
 *
 * Read from the STEP rather than from the run's output because a scan that is
 * still running, or that failed after its findings were recorded, has the step
 * and no output. Shape-checked field by field: this is JSON out of an event
 * log, and a log written by an older build is a normal thing to be reading.
 */
function findingsFrom(events: { type: string; name?: string; data?: unknown }[]): { findings: ScanFinding[]; notes: string[] } {
  const step = events.find((e) => e.type === "step-completed" && e.name === "scan-findings");
  const result = (step?.data as { result?: unknown } | undefined)?.result as
    | { findings?: unknown; errors?: unknown; found?: unknown }
    | undefined;
  if (result === undefined) return { findings: [], notes: [] };
  const findings = Array.isArray(result.findings)
    ? result.findings.filter((f): f is ScanFinding => typeof f === "object" && f !== null && typeof (f as ScanFinding).title === "string")
    : [];
  const notes = Array.isArray(result.errors) ? result.errors.filter((e): e is string => typeof e === "string") : [];
  return { findings, notes };
}

/** The plan-think step's recorded text ({text, usage} or a bare string). */
function planFrom(events: { type: string; name?: string; data?: unknown }[]): string | undefined {
  const step = events.find((e) => e.type === "step-completed" && e.name === "plan-think");
  if (step === undefined) return undefined;
  const result = (step.data as { result?: unknown } | undefined)?.result;
  if (typeof result === "string") return result;
  const text = (result as { text?: unknown } | undefined)?.text;
  return typeof text === "string" ? text : undefined;
}

// This is the one route with an open reliability question (b7d5db3: a run
// page occasionally 500'd with the trigger never pinned down), so it gets a
// trace span in addition to the ErrorBoundary every route already has —
// no-op unless an Observe endpoint + ingest key are set (any family spelling).
export async function runData({ params, request }: { params: { id: string }; request: Request }, deps: RunDataDeps = {}): Promise<RunData> {
  const runId = params.id;
  const query = new URL(request.url).searchParams;
  const span = startSpan("GET /runs/:id", { "run.id": runId });
  try {
    const runtime = await shipRuntime();
    const principal = await currentUser(request);
    if (principal === null) throw new Response("Unauthorized", { status: 401 });
    const [meta, events, ranOn, steerNotes] = await Promise.all([
      runtime.loadMeta(runId),
      runtime.store.load(runId),
      runtime.placement.get(runId),
      runtime.steer.pending(runId).catch(() => []),
    ]);
    // The run-access rule (run-access.server.ts) on the page's own read. A
    // person keeps today's behaviour exactly: an unknown run still renders
    // as the page always has, and every run is viewable. A scoped API token
    // gets the same 404 for a run outside its allowlist as for an unknown
    // one — so it cannot tell that the other repository has runs — and its
    // read is recorded before anything is built.
    const notFound = deps.notFound ?? (() => new Response("Run not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } }));
    const access = await mayReadRun(principal, runId, { meta, events }, { mayView: deps.mayView });
    if (!access.known ? principal.token !== undefined : !access.allowed) throw notFound();
    if (principal.token !== undefined) {
      try {
        await recordRead(runtime, principal, { runId, view: "content", at: new Date().toISOString() });
      } catch {
        throw readAuditUnavailable();
      }
    }
    // Ancestors are content too: for a token (or a test's stand-in) the walk
    // stops at one it may not view, without naming it.
    const decide = deps.mayView ?? mayViewRun;
    const mayViewAncestor: ThreadHistoryOptions["mayView"] =
      principal.token !== undefined || deps.mayView !== undefined ? (runId, repo) => decide(principal, runId, { repoOf: async () => repo }) : undefined;
    // A lineage link to a run this caller may not read names a run they
    // cannot open. For a token (or a test's stand-in) such a link is left
    // out of the payload, as the thread view leaves it out.
    const lineage = async (id: string | undefined): Promise<string | undefined> => {
      if (id === undefined || mayViewAncestor === undefined) return id;
      return (await mayViewAncestor(id, await runRepoOf(runtime, id))) ? id : undefined;
    };
    if (meta !== null && ranOn !== null) meta.ranOn = ranOn;
    const outcome = runOutcome(events);
    const cost = costUSD(meta?.model ?? "", outcome.usage);
    const started = events.find((e) => e.type === "run-started");
    // Offered when the run's harness can read a steering note: the native
    // loop drains notes each turn, and the contract-2 external adapters
    // deliver them into the recorded vendor session by resume (D6/D7).
    const startedInput = (started?.data as { input?: { steer?: boolean; steerReply?: boolean; harness?: { id?: unknown; version?: unknown }; harnessAttempts?: { id?: unknown; version?: unknown }[] } } | undefined)?.input;
    const steerable = startedInput?.steer === true && steerRefusal(startedInput, steerLoopExited(startedInput, events)) === undefined;
    const steerReply = steerable && steerReplyRefusal(startedInput) === undefined;
    const heldPending = steerReply ? await runtime.steer.pendingHeld(runId).catch(() => []) : [];
    const plan = planFrom(events);
    const planGrounding = planGroundingView(events);
    const scanned = findingsFrom(events);
    const executing = meta !== null && !["completed", "failed", "cancelled", "cancelling"].includes(meta.status);
    const question = meta?.eventName !== undefined && isAskEvent(meta.eventName) ? pendingQuestion(events) : undefined;
    // Advisory reads, never allowed to fail the page: a missing live row is
    // "nothing to show", and the expectation is a courtesy.
    const live = executing ? await runtime.live.get(runId).catch(() => null) : null;
    const repo = (started?.data as { input?: { repo?: string } } | undefined)?.input?.repo;
    let typical: Typical | null = null;
    if (repo !== undefined) {
      try {
        const [stats, runs] = await Promise.all([runtime.repoStats.list(repo), runtime.listMeta({ limit: 300 })]);
        typical = typicalDuration(runs, new Set(stats.map((s) => s.runId)), runId);
      } catch {
        typical = null;
      }
    }
    let projectError: string | null = null;
    const currentProject = repo ? await runtime.projects.forRepo(repo).catch(error => {
      if (!(error instanceof ProjectIdentityError)) throw error;
      projectError = error.message;
      return null;
    }) : null;
    // Historical events remain readable even when current project identity
    // needs repair. This advisory read grants no authority to start new work.
    const planSupported = projectError === null && (currentProject?.harness ?? process.env.SHIP_HARNESS ?? "native") === "native";
    const facts = verificationFactsFromEvents(events);
    const reviewedHead = (started?.data as any)?.input?.mode === "scan" ? (events.find(e => e.type === "step-completed" && e.name === "repo-setup")?.data as any)?.result?.headSha : undefined;
    if (facts.pr || typeof (started?.data as any)?.input?.pr === "number") {
      await refreshForgeIfStale(runtime, runId, principal.user).catch(() => {});
    }
    const thread = await threadHistory(runtime, runId, mayViewAncestor === undefined ? {} : { mayView: mayViewAncestor });
    const history = thread.history;
    const forgeRaw = await runtime.config.get("SHIP_FORGE_STATE_" + runId);
    const forge: WorkspaceReply | null = forgeRaw ? (JSON.parse(forgeRaw) as WorkspaceReply) : null;
    // The reverse link a newer revision left when it removed this run's
    // preview (preview-supersede.ts). Advisory: unreadable means "not marked".
    const superseded = parseSupersededMark(await runtime.config.get(previewSupersededKey(runId)).catch(() => undefined));
    // Package C: the takeover state — live lease record, last mediated
    // reply, bounded session history. Advisory reads only; the action route
    // holds the authority and the worker holds the credential.
    const takeoverRecord = await loadTakeover(runtime, runId).catch(() => null);
    const takeoverReplyRaw = await runtime.config.get(takeoverReplyKey(runId)).catch(() => undefined);
    let takeoverReply: RunData["takeover"]["reply"] | undefined;
    if (takeoverReplyRaw) {
      try {
        const parsed = await resolveEditorReply(runtime, runId, JSON.parse(takeoverReplyRaw) as WorkspaceReply);
        takeoverReply = {
          id: parsed.id,
          kind: parsed.kind ?? "",
          at: parsed.at,
          ...(parsed.path !== undefined ? { path: parsed.path } : {}),
          ...(parsed.output !== undefined ? { output: parsed.output } : {}),
          ...(parsed.error !== undefined ? { error: parsed.error } : {}),
          ...(parsed.truncated !== undefined ? { truncated: parsed.truncated } : {}),
          ...(parsed.running !== undefined ? { running: parsed.running } : {}),
          ...(parsed.browser !== undefined && typeof parsed.browser === "object" && parsed.browser !== null
            ? {
                browser: {
                  // A reference into the artifact store (served by the authenticated
                  // /api/artifacts route), never inline image bytes.
                  ...(typeof parsed.browser.artifact === "string" && /^[a-f0-9]{64}$/.test(parsed.browser.artifact) ? { artifact: parsed.browser.artifact } : {}),
                  ...(typeof parsed.browser.url === "string" ? { url: parsed.browser.url } : {}),
                  ...(typeof parsed.browser.width === "number" ? { width: parsed.browser.width } : {}),
                  ...(typeof parsed.browser.height === "number" ? { height: parsed.browser.height } : {}),
                  ...(typeof parsed.browser.format === "string" ? { format: parsed.browser.format } : {}),
                },
              }
            : {}),
        };
      } catch {
        // unreadable reply — omit
      }
    }
    let takeoverHistory: TakeoverSession[] = [];
    const takeoverHistoryRaw = await runtime.config.get(takeoverHistoryKey(runId)).catch(() => undefined);
    if (takeoverHistoryRaw) {
      try {
        const parsed = JSON.parse(takeoverHistoryRaw) as unknown;
        if (Array.isArray(parsed)) takeoverHistory = parsed.filter((s): s is TakeoverSession => typeof s?.holder === "string");
      } catch {
        // unreadable history — omit
      }
    }
    const takeoverGate = mayAcquireTakeover(meta);
    const testsCommand = currentProject?.testCommand ?? currentProject?.verification?.tests;
    // The merged change's delivery record (Package B): advisory read for the
    // card; the approve action is the authority boundary, not this loader.
    const deliveryRecord = (await runtime.deliveryRecords?.get(runId).catch(() => null)) ?? null;
    // Advisory, read-only: the thread is at most threadHistory's 20 runs (this
    // run and its ancestors), and a lineage that cannot be read costs the
    // panel, never the page. Delivery is this run's own record, if any.
    let taskState: TaskStateView | null = null;
    let taskStateError: string | undefined;
    if (thread.ancestorsHidden === true) {
      // The state is derived from the whole thread, and this caller may not
      // read all of it. Derived anyway, its anomalies would name the runs
      // that are hidden ("parent run … is not among the supplied attempts").
      taskStateError = "this run's earlier runs are not readable by this caller, so the task's state cannot be derived";
    } else {
      try {
        const root = await resolveTaskRoot(runtime.store, runId);
        const record = taskRecord(
          root,
          history.map((h) => ({ meta: { runId: h.runId, task: h.task, status: "", model: "", createdAt: "", updatedAt: "" }, events: h.events })),
          deliveryRecord !== null ? { state: deliveryRecord.state as Exclude<DeliveryOutcome, "not-recorded"> } : undefined,
        );
        taskState = taskStateView(record);
      } catch (error) {
        taskStateError = error instanceof Error ? error.message : "task history could not be read";
      }
    }
    // DF1 (SHIP_FORK): lineage off the recorded input, never re-derived —
    // shape-checked like every other field read out of a log.
    const forkRaw = (started?.data as { input?: { forkOf?: { runId?: unknown; sha?: unknown } } } | undefined)?.input?.forkOf;
    const forkedFrom =
      typeof forkRaw?.runId === "string" && forkRaw.runId !== "" && (await lineage(forkRaw.runId)) !== undefined
        ? { runId: forkRaw.runId, ...(typeof forkRaw.sha === "string" && forkRaw.sha !== "" ? { sha: forkRaw.sha } : {}) }
        : undefined;
    // DS1: the same lineage read for a stacked run — the base run id with the
    // pull request, branch and head sha enqueue materialised into input.stack
    // (StackOnRecord, stacked-pr.ts). Shape-checked like every field read out
    // of a log; a record without a runId names no lineage and renders none.
    const stackRaw = (started?.data as { input?: { stack?: { runId?: unknown; pr?: unknown; branch?: unknown; sha?: unknown } } } | undefined)?.input?.stack;
    const stackedOn =
      typeof stackRaw?.runId === "string" && stackRaw.runId !== "" && (await lineage(stackRaw.runId)) !== undefined
        ? {
            runId: stackRaw.runId,
            ...(Number.isSafeInteger(Number(stackRaw.pr)) && Number(stackRaw.pr) > 0 ? { pr: Number(stackRaw.pr) } : {}),
            ...(typeof stackRaw.branch === "string" && stackRaw.branch !== "" ? { branch: stackRaw.branch } : {}),
            ...(typeof stackRaw.sha === "string" && stackRaw.sha !== "" ? { sha: stackRaw.sha } : {}),
          }
        : undefined;
    // The fork action stands where the follow-up does and asks for the same
    // authority (approve: editor or above) — forking commissions a new run.
    // Flag off, an in-flight source or a missing grant each hide the button
    // AND are refused again by the route and the enqueue behind it.
    const launchAuthority = projectError === null && await may('approve', principal);
    // DS1: the stack action stands here too, on the runs a stack may ride —
    // one that OPENED a pull request of its own (the recorded `repo-pr` step;
    // a follow-up that only revised someone else's PR never did) and is not
    // itself a stack (one level deep). The forge state, when a read exists,
    // hides the button on a closed or merged PR; an unknown state still
    // offers and the enqueue re-refuses by name, the same belt-and-offer
    // posture the fork takes over settledness.
    const stackBaseInput = (started?.data as { input?: { stack?: unknown } } | undefined)?.input?.stack;
    const stackPrOpen = forge?.forge === undefined || forge.forge.state === "open";
    const canStack =
      meta !== null && stackedPrsEnabled() && facts.pr !== undefined && stackBaseInput === undefined &&
      stackPrOpen && launchAuthority;
    const data: RunData = {
      userMessage: (started?.data as any)?.input?.userMessage,
      journey: (started?.data as any)?.input?.journey,
      forge,
      workspace: await workspaceInspection(runtime, runId),
      recovery: workspaceRecovery(events),
      ancestors: history.slice(0,-1).map(h => ({ runId: h.runId, task: h.task, messages: conversation(h.events).slice(-20) })),
      view: ['conversation','review','changes','verification','files','activity'].includes(query.get('view') ?? '') ? query.get('view')! : 'conversation',
      messages: conversation(events),
      snapshots: diffSnapshots(events),
      evidence: evidence(facts, reviewedHead),
      testIntegrity: testIntegrityPanel(events, parseOraclePaths(process.env.SHIP_ORACLE_PATHS)),
      previewPanel: previewPanel(events, facts, { executing, now: Date.now(), dashboardOrigin: publicOrigin(request), frameBase: previewFrameBase(), ...(superseded !== undefined ? { superseded } : {}) }),
      hasPr: facts.pr !== undefined || typeof (started?.data as any)?.input?.pr === "number",
      parentRunId: typeof (started?.data as any)?.input?.parentRunId === 'string' ? await lineage((started?.data as any).input.parentRunId) : undefined,
      taskRootRunId: typeof (started?.data as any)?.taskRootRunId === 'string' ? await lineage((started?.data as any).taskRootRunId) : undefined,
      forkedFrom,
      stackedOn,
      canSteer: await may('steer', principal),
      planSupported,
      requirePlanReview: currentProject?.requirePlanReview === true,
      canLaunch: launchAuthority,
      canFork: meta !== null && forkEnabled() && isForkableSourceStatus(meta.status, meta.eventName) && launchAuthority,
      canStack,
      messageError: query.get('messageError') ?? projectError,
      ...(deliveryRecord !== null
        ? {
            delivery: {
              state: deliveryRecord.state,
              ...(deliveryRecord.repo !== undefined ? { repo: deliveryRecord.repo } : {}),
              ...(deliveryRecord.mergedSha !== undefined ? { mergedSha: deliveryRecord.mergedSha } : {}),
              ...(deliveryRecord.reviewedHead !== undefined ? { reviewedHead: deliveryRecord.reviewedHead } : {}),
              ...(deliveryRecord.destination !== undefined ? { destination: deliveryRecord.destination } : {}),
              ...(deliveryRecord.recoveryVersion !== undefined ? { recoveryVersion: deliveryRecord.recoveryVersion } : {}),
              ...(deliveryRecord.artifactDigest !== undefined ? { artifactDigest: deliveryRecord.artifactDigest } : {}),
              ...(deliveryRecord.actor !== undefined ? { actor: deliveryRecord.actor } : {}),
              ...(deliveryRecord.reason !== undefined ? { reason: deliveryRecord.reason } : {}),
              ...(deliveryRecord.health !== undefined ? { health: deliveryRecord.health } : {}),
              ...(deliveryRecord.healthReason !== undefined ? { healthReason: deliveryRecord.healthReason } : {}),
              ...(deliveryRecord.rollback !== undefined ? { rollback: deliveryRecord.rollback } : {}),
              ...(unknownEscalation(deliveryRecord, Date.now()) !== null ? { escalation: unknownEscalation(deliveryRecord, Date.now())! } : {}),
            },
          }
        : {}),
      taskState,
      ...(taskStateError !== undefined ? { taskStateError } : {}),
      ...(query.get("deliveryError") !== null ? { deliveryError: query.get("deliveryError") ?? undefined } : {}),
      meta,
      items: toTimeline(events),
      outcome,
      costUSD: cost,
      // A harness that priced its own usage is priced whatever the table says.
      costPriced: isPricedModel(meta?.model ?? "") || typeof outcome.usage?.costUSD === "number",
      costUnpriced: outcome.usage?.priced === false,
      runId,
      followUpRequestId: randomUUID(),
      eventCount: events.length,
      ...(plan !== undefined ? { plan } : {}),
      ...(planGrounding !== undefined ? { planGrounding } : {}),
      findings: scanned.findings,
      findingsNotes: scanned.notes,
      ...(findingContinuityLines(events) !== undefined ? { findingContinuity: findingContinuityLines(events)! } : {}),
      ...(harnessIdentityView(events) !== undefined ? { harnessIdentity: harnessIdentityView(events)! } : {}),
      isScan: (started?.data as { input?: { mode?: string } } | undefined)?.input?.mode === "scan",
      steerable,
      steerPending: steerNotes.map((n) => n.text),
      ...(steerReply ? { steerReply: true as const, heldPending: heldPending.map((n) => ({ mode: n.mode, text: n.text })) } : {}),
      steps: recordedSteps(events),
      decision: query.get("decision"),
      cancelFailed: query.get("cancel") === "failed",
      denied: query.get("denied"),
      ...(question !== undefined ? { question } : {}),
      live: live === null ? null : { phase: live.phase, ...(live.turn !== undefined ? { turn: live.turn } : {}), ...(live.detail !== undefined ? { detail: live.detail } : {}), updatedAt: live.updatedAt },
      typical,
      ...(meta?.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
      takeover: {
        available: takeoverRecord === null && takeoverGate.ok,
        ...(takeoverRecord === null && !takeoverGate.ok ? { reason: takeoverGate.reason } : {}),
        ...(takeoverRecord !== null
          ? {
              record: {
                holder: takeoverRecord.holder,
                expiresAt: takeoverRecord.expiresAt,
                acquiredAt: takeoverRecord.acquiredAt,
                pathsWritten: takeoverRecord.pathsWritten,
                execsRun: takeoverRecord.execsRun,
                ...(takeoverRecord.browserOps !== undefined ? { browserOps: takeoverRecord.browserOps } : {}),
              },
            }
          : {}),
        ...(takeoverReply !== undefined ? { reply: takeoverReply } : {}),
        history: takeoverHistory,
        ...(typeof testsCommand === "string" && testsCommand !== "" ? { testsCommand } : {}),
      },
      takeoverPending: query.get("takeover") === "pending",
      ...(threadViewEnabled() ? { threadView: true } : {}),
      ...(liveViewEnabled() ? { liveView: true } : {}),
      takeoverTab: (["console", "editor", "browser", "changes", "handback"] as const).includes(
        (query.get("tab") ?? "console") as "console",
      )
        ? ((query.get("tab") ?? "console") as "console" | "editor" | "browser" | "changes" | "handback")
        : "console",
      viewer: principal.user,
    };
    span.end("ok", { "run.status": meta?.status ?? "unknown", "run.event_count": events.length });
    return data;
  } catch (err) {
    span.end("error");
    throw err;
  }
}
