# Teploy Ship

Teploy's autonomous coding agent — a **CodeAct brain** built entirely on
the Neutron primitives. Self-hosted AI dev team: issues in, pull
requests out, on your own servers.

The agent acts by writing code, not by emitting structured tool-call
JSON: each turn it thinks, then runs one fenced code block (bash or
Python) in a sandbox, observes the real output, and iterates until the
task is done. This is the CodeAct strategy (per OpenHands' evidence),
implemented against Teploy's own stack rather than ported.

```sh
teploy-ship run "write fib.py that prints 8 Fibonacci numbers and run it"
# local workspace by default; --sandbox <url> --sandbox-token <t> for teploy-sandbox
```

## The CLI — teploy-ship

```sh
teploy-ship run "fix the failing test"      # live: streamed output, y/N prompts on dangerous actions
teploy-ship run --durable "big refactor"    # parks on approvals, survives exits and crashes
teploy-ship runs                            # list durable runs
teploy-ship approve run-1a2b3c4d            # approve a parked action — the run continues
teploy-ship deny run-1a2b3c4d "not in prod" # deny with a reason — the agent adapts
teploy-ship answer run-1a2b3c4d "archive them, do not delete"  # reply to a question the agent asked
teploy-ship eval --suite hard --repeats 2   # the benchmark harness
```

Live runs stream thoughts (dim), actions (bold), and observations to the
terminal; the default approval policy flags destructive/network/privilege
actions for an interactive y/N (`--yes` or `--headless` for CI; `--json`
for machine output). Every run ends with a cache-aware token summary.

Durable runs execute as workflows over a file-backed event log
(`~/.local/state/teploy-ship`, override `TEPLOY_SHIP_STATE`): a parked
run holds zero processes; `approve`/`deny`/`resume` continue it in a new
invocation — replay skips completed work, so nothing re-runs. With
`--sandbox`, parks snapshot the workspace so the run survives container
TTLs too. Config defaults live in `~/.config/teploy-ship/config.json`
(model, sandboxUrl, sandboxToken, sandboxImage); set `AI_GATEWAY_URL` +
`AI_GATEWAY_KEY` to route all model calls through teploy-gateway.

## Self-hosting

```sh
./install.sh --host 203.0.113.10 --user root mybox
```

Clean VM to a working Ship: provisions the server, generates the secrets that
should never be shared between installs, asks for the two only you can supply,
builds Ship on the server and deploys it with a PostgreSQL store (Nucleus, the
earlier store, remains a by-hand opt-in). Nothing is built locally — a git
clone or a release tarball is all it needs. It builds sandbox images only when
a sandbox daemon is installed. See the quickstart for measured timings.

> **Trust model of the default install: there is no sandbox.** Every command
> the agent runs executes inside the worker container, as the worker's own
> user, next to every secret the worker holds (git token, model key, database
> password) — removing them from the command's environment is a filter, not a
> boundary. Ship refuses tasks from webhooks, Slack and issues there, but a task
> you type can still meet a prompt injection in the code or pages it reads. Keep
> it to your own repositories and tasks until the sandbox daemon is installed
> ([docs/DEPLOY.md](docs/DEPLOY.md) §3).

A second box joins the Ship you already have rather than becoming another one:

```sh
./install.sh --export-secrets ship.env --host <controller> --user <u> oldbox
teploy-ship join http://<controller>:7460 --secrets ship.env \
  --nucleus-url postgres://ship@<controller>:5432/ship --start
```

(`NUCLEUS_URL`/`--nucleus-url` is the store URL's historical name; it names the
PostgreSQL store too, and the bundle's `PGPASSWORD` carries its password.)
`join` verifies the controller, its token, the store and its dialect, every sandbox daemon in
the pool, the forge (with the token a run will actually present), the model
route and the forge co-location gate — and writes nothing and starts nothing
unless all of them answered. It never fetches credentials over the network; you
carry them in the bundle, and the reasoning is in `src/join.ts`.

**Taking work from Slack or Linear?** [docs/INTEGRATIONS_SLACK_LINEAR.md](docs/INTEGRATIONS_SLACK_LINEAR.md)
walks a self-hoster through the Slack app, the Linear webhook and results
posted back to a channel.

**Integrating another application?** The [independent HTTP client](docs/HTTP_CLIENT.md)
shows task submission, progress, decisions, cancellation and follow-ups without
Akiroo or direct store access.

**Reading runs from a script or an agent?** [docs/API_TOKENS.md](docs/API_TOKENS.md)
— mint a named, revocable token that reads runs of named repositories and
nothing else (`GET /api/runs`, `/api/runs/<id>`, `/api/runs/<id>/result`),
instead of handing out the admin `SHIP_WEB_TOKEN`. Every read it makes is
recorded. An MCP client (Claude Code, an IDE) can use the same token at
`POST /api/mcp` — three read-only tools over the same endpoints — once
`SHIP_MCP_SERVER=on`; the master token is refused there.

**First time? [docs/QUICKSTART.md](docs/QUICKSTART.md)** — nothing to a pull
request that carries its test result, skipping everything
you do not need to see the loop work.

The full bring-up — dashboard + worker + PostgreSQL via one `teploy
deploy`, webhook wiring, the default-deny sandbox, embeddings, and the
security model — is in **[docs/DEPLOY.md](docs/DEPLOY.md)**.

Upgrading a running install — including the one hazard specific to Ship, a
durable run enqueued under old code and replayed under new — is in
**[docs/UPGRADING.md](docs/UPGRADING.md)**. Read it before deploying a new
version with runs in flight.

How many runs one box can carry — measured on a named 4 vCPU / 4 GB VM, with
the ledger checked for every run, the recommended `SHIP_MAX_CONCURRENT_RUNS`
for that class of box and a rule of thumb for larger ones — is in
**[docs/capacity.md](docs/capacity.md)**.

## Models

Ship is model-agnostic by architecture — two adapter shapes,
Anthropic-compatible and OpenAI-compatible, direct or through a gateway
you run, with your credentials and no markup. It is validated and
prompt-tuned on GLM. Other families run; how well varies, and we publish
what we measured rather than what we assume.

**[docs/MODELS.md](docs/MODELS.md)** is the canonical statement: what the
routing seam actually guarantees, every model we have measured with its
sample size and confidence interval, and the one known cross-family
limitation. Read it before quoting a number from anywhere else.

## Harnesses

Ship is the control plane, not the agent. The loop that edits the tree sits
behind one interface, and a run's harness is recorded in its input at enqueue:

```
SHIP_HARNESS=native        # default: Ship's own loop — no binary needed, air-gapped
SHIP_HARNESS=claude-code   # `claude -p`, headless, inside the sandbox
SHIP_HARNESS=opencode      # `opencode run`, headless, inside the sandbox
SHIP_HARNESS=codex         # `codex exec --json`, one-shot, inside the sandbox
SHIP_HARNESS_ATTEMPTS=native,claude-code   # every harness tries; the critic picks
```

Per repo, that is the *harness* field on the Projects page. Declaring a harness
and installing one are separate acts: the binary is **baked** into the sandbox
image (`images/build.sh --harness claude-code go`, pinned in
`images/versions.json`), never installed per run. A run-time install would need
the sandbox egress that default-deny exists to close, and would let the binary
drift under a running worker — and a run replays only under the harness version
its log recorded.

Whichever harness runs, intake, approvals, the publish gate, the evidence
legs, spend and audit are Ship's. A harness fed by a subscription is counted
as an unpriced run rather than shown as $0. The native loop stays the default
and the measured baseline. **[docs/adapters.md](docs/adapters.md)** has the
CLI contracts, the forwarded credentials, and the cost-honesty rules.

## Preview deploys

Ship owns a deployer, so a run does not have to stop at the pull request. With
`SHIP_PREVIEW_DIR` set on the worker and `SHIP_PREVIEW=1`, a run that opens a PR
also builds that branch's image and puts it on a temporary URL, then comments
the link on the PR:

    teploy build --json                        # an image of THIS branch
    teploy preview deploy <branch> --ttl 24h --image <tag>

`SHIP_PREVIEW_DIR` must be a clone of the repository being fixed: Ship fetches
the run's branch into a detached worktree beside it and builds there, so the
preview serves the code in the pull request rather than whatever commit your
checkout is sitting on. Your checkout is never moved.

Both commands run **on the worker host**, never in the agent's sandbox: the CLI
holds the credentials that reach your servers, and the sandbox executes
model-authored commands. `teploy deploy` is never invoked — a preview must not
be able to reach production. A preview that fails is reported on the pull
request and never fails the run.

## A pull request that carries its evidence

When a run deploys a preview or reads telemetry, the results go into the pull
request **body** — the thing a reviewer reads first and merge automation
parses — as one Verification section between HTML markers:

    ## Verification

    Preview: https://preview-fix-login.example.com
    Running `api-build-abc1234`, expires 2026-08-21T09:00:00Z.

    | api | before | after |
    |---|---|---|
    | requests | 1000 | 900 |
    | errors | 50 (5.00%) | 9 (1.00%) |
    | p95 | 200ms | 150ms |

Pushing to the branch again replaces that section rather than adding a second
one, and anything written around it — including a reviewer's own notes — is
left alone. If the body cannot be read or updated, the section is posted as a
comment instead.

The tests line is produced by **Ship**, not the agent: with `SHIP_TESTS=1` the
suite runs in the workspace after the agent stops and before the push, so
"tests passed" describes the code that became the PR. An agent's own account of
its testing is exactly the claim the verified-finish gate exists because models
get it wrong.

Which command, in order: the repo's own entry (Projects page), else what Ship
detected from the repo's tree at enqueue — package.json `scripts.test`, a
Makefile `test:` target, go.mod, Cargo.toml, pytest — else the worker-wide
`SHIP_TEST_COMMAND`. Nobody has to configure a repo before its first pull
request carries a suite result, and anyone who wants to still can.

A failing suite still publishes the pull request, marked, with its output — a
real fix alongside an unrelated red test is still worth a human's attention. A
suite that could not be *run* (missing command, dead container, timeout) is
reported as "not run", never as failed.

## Telemetry on the pull request

`SHIP_TELEMETRY=1`, plus an Observe endpoint (`OBSERVE_ENDPOINT` — the
Teploy family's standard name; the deprecated `OBSERVE_URL` and the
`OTEL_EXPORTER_OTLP_*` spelling also work), `OBSERVE_READ_TOKEN` and
`OBSERVE_SERVICE` on the worker, and a run that opens a PR also reads the
affected service's RED metrics from Observe over two adjacent windows and posts
the comparison — requests, errors, error rate, p95, p99, Apdex.

The credential is an Observe **share token**: GET-only, pinned server-side to
its own site, revocable. Ship reads one aggregate endpoint and no trace
payloads.

**It refuses to report a verdict off thin traffic.** Below `OBSERVE_MIN_REQUESTS`
in either window the comment says "not enough data to compare" and shows the
raw counts instead. A preview environment serves almost nothing, so that is the
common case, and a confident percentage computed from nine requests would look
like proof while being noise. Where a comparison *is* reported, it is labelled
correlation — other deploys and traffic mix are not controlled for.

## Siblings and Observe wiring

Ship is a Teploy family product: the image carries
`LABEL dev.teploy.product=ship`, and with `SHIP_DISCOVERY=on` the web process
serves `GET /.well-known/teploy.json` so a Teploy Dash can recognise the
instance — product, version, a persisted `instance_id`, and a
`dashboard_url` taken only from operator-set env, never guessed. It is off by
default because that one port also carries the internet-facing webhook
receivers; see `docs/DEPLOY.md` (Sibling discovery).

Talking to Observe follows the family env contract everywhere (`OBSERVE_ENDPOINT`
+ `OBSERVE_API_KEY`, or the `OTEL_EXPORTER_OTLP_*` spelling): run events,
self-observation logs, web error reporting and the telemetry reads all resolve
their wiring the same way. With an `obs_svc_` **service token**
(`OBSERVE_SERVICE_TOKEN`, scope `alerts:read`) plus `OBSERVE_SITE`, the
Settings connection check proves the whole wiring end-to-end and the Incidents
page shows what has actually fired upstream.

## The stack it stands on

| Layer | Provides |
|---|---|
| `@neutron-build/ai` | model calls (`generateText`), streaming, retries |
| `@neutron-build/agents` | the `AgentExecutor` contract — `LocalExecutor` (dev) or `SandboxExecutor` (teploy-sandbox daemon) |
| `teploy-sandbox` | isolated, disposable containers the agent works inside |

The whole path is validated end-to-end: brain → SandboxExecutor → live
sandbox daemon → real container → output fed back → agent finishes on
it.

## The loop (M1)

1. System prompt establishes the CodeAct protocol (one action/turn,
   observe before continuing, finish with a `finish` block).
2. `generateText` → the model's response (reasoning + one code block).
3. Parse the action; run bash directly or write Python to a file and run
   it (real tracebacks, persisted scripts).
4. Feed the observation (exit code, stdout, stderr, truncated) back.
5. Repeat until `finish`, the step budget, an abort, or an error.

Filesystem state persists between actions; process/Python-variable state
does not (a persistent kernel is a later milestone).

## Task workspace

The dashboard groups each run into Conversation, Changes, Verification and
Activity. Start from a reusable workflow, set up a repository with the guided
checklist, and continue finished work as a linked follow-up. Recorded diffs,
test outcomes, preview links, screenshots and supported browser recordings
make results reviewable. See [Working in Ship](docs/WORKSPACE.md) for the
workflow, permission model and evidence limits.

## Watching a run, and being asked

A run page follows the event log, and the log records a step when it ends —
so between steps it used to show nothing. A model turn under extended
thinking is minutes of that, and an external harness is one exec of up to
thirty minutes. The **Now** card closes the gap: `turn 12 · running bash:
pnpm test`, `external harness · turn 7 · Edit src/parser.ts`, with elapsed
time since the phase began and since the run started, and `typically 40 min
on this repo (6 runs)` beside the status so a person knows whether to wait.
The hint is written from inside the executing step and never replayed
(`src/live.ts`); it is not evidence and it is not in the log.

The agent can also stop and ask. When the run input admits it (every run
enqueued since this landed), the loop offers an `ask` action for the decision
only the operator can make — two designs with different consequences, a
destructive step the task did not clearly authorise. The run parks on
`turn-N-ask` exactly as it parks on an approval (snapshot, wait, restore), the
question is on the run page with an answer box, on the webhook as `question`,
and in Akiroo's approvals queue where approving with a reason IS the reply.
An empty answer or a denial tells the agent to decide for itself and say what
it assumed. The prompt sets the bar high on purpose: an agent that asks about
every fork is one a person has to babysit, which is the failure this product
exists to remove.

## Durable runs and approval gating

`durableAgent()` returns a `@neutron-build/workflow` workflow: every model
call and every command is a recorded step, so a crashed run replays
completed turns from the log and continues — no re-calling the model, no
re-running commands. Actions classified `"required"` (see
`defaultApprovalPolicy` — destructive/network/privilege commands) **park
the run** on an approval event; deliver `{ approved }` to
`approvalEvent(turn)` to resume. A human gate costs nothing while
pending.

```ts
import { durableAgent, defaultApprovalPolicy } from "teploy-ship";
const wf = durableAgent({ model, executor: sandboxProvider, approveAction: defaultApprovalPolicy });
// run it with @neutron-build/workflow's executeRun / Scheduler; a dangerous
// action → status "waiting"; deliverEvent(store, runId, approvalEvent(n), { approved: true }) resumes.
```

The live `runAgent()` loop takes the same `approveAction` policy with an
inline `onApprovalRequest` resolver.

**Honest limitation:** sandboxes have a TTL, so a run that parks longer
than its container lives finds it reaped on resume. True multi-day
durability of the sandbox *filesystem* needs snapshots (teploy-sandbox
M3); until then this gives crash-recovery within a run and approvals that
resolve within the container's lifetime.

## Team policies: authority, auto windows, required reviewers

Three rules make Ship usable by a team rather than one operator. All three
live in one store (`src/governance.ts`), edited on the dashboard's
**Policies** page, over `/api/policies` (bearer token, JSON), or with
`teploy-ship policy …`. Per-source ignore/propose/auto and budgets stay on
**Sources**.

**Authority** — which roles and which named users may `approve` (decide a
parked run, launch a proposed task, start a run), set a source to `auto`,
`steer` or cancel a run, or change `policies`. Deny by default: a role not
named in a grant is refused, and an unknown role string is a viewer. The
defaults reproduce the plain RBAC contract (editor approves and steers,
admin sets auto and edits policy); narrow or widen per action, or name a
single user regardless of role. Enforced server-side on every dashboard
mutation and API route, not in the UI. The CLI is not gated — a shell on
the worker holds the state directory and every credential already.

```
teploy-ship policy authority approve --roles admin --users release-bot
```

**Auto windows** — outside its window an `auto` source behaves as
`propose`: the task waits in the Inbox instead of launching unattended at
03:00. One window for all sources (`*`) or one per source; wall clock in
the zone given, so DST is the zone's problem; `end` before `start` runs
overnight. The worker checks the window at every sweep and claims nothing
outside it. Nothing about a window is read at execution time, so it is
recorded on the run's metadata rather than its input.

```
teploy-ship policy window set --days mon-fri --start 09:00 --end 18:00 --tz Europe/Berlin
teploy-ship policy window check --source forgejo
```

**Required reviewers** — per repository (owner/name, the same key the
evidence store uses), the reviewers and teams every pull request Ship opens
there must request. Resolved at **enqueue** and copied into the run input,
because it adds a recorded step (`repo-reviewers`) and a replay must request
the reviewers the log was written under. Forgejo and GitHub take the same
call; a request the forge refuses (not a collaborator, no such team) is the
step's recorded outcome and the pull request still opens.

```
teploy-ship policy reviewers set owner/name --users alice,bob --teams core
```

## Recovery and memory (agent quality infrastructure)

Two of the levers that make an agent actually finish tasks — built as
tunable, testable machinery (patterns informed by OpenHands):

- **Stuck detection** (`recovery.ts`): repeated-identical-action loops and
  consecutive-failure thrashing are detected; the agent is nudged to
  change course, and a run that keeps looping past `maxNudges` aborts
  rather than burning the whole step budget.
- **Context condensation** (`memory.ts`): when the conversation outgrows a
  char budget, the middle turns are summarized (via an injected
  summarizer — an LLM call in production) while the system prompt, the
  task, and recent turns stay verbatim. Keeps long runs inside the
  model's window.

Both are wired into `runAgent` (`recovery` / `condense` options, or
`false` to disable) and are the substrate future tuning adjusts.

## Evals — making quality measurable

The harness that turns tuning from guessing into measuring. A task
carries a prompt, optional workspace `setup`, and a **`verify`** that runs
*after* the agent stops and decides pass/fail on its own — the agent's
"finish" claim is never trusted, so an agent that says "done" without
doing the work scores FAIL.

```sh
teploy-ship eval --model anthropic/claude-sonnet-5 --repeats 3
```

```ts
import { runEval, checkCommand, builtinSuite } from "teploy-ship";
const report = await runEval({ tasks: builtinSuite, model, repeats: 3 });
// report.passRate, per-task PASS/FAIL, steps, duration
```

Each attempt runs in a fresh, isolated workspace; `repeats > 1` gives
pass@k. The `builtinSuite` is a tiny starter benchmark (fizzbuzz,
sum-file, fix-a-bug) whose checks are themselves tested (a correct
solution passes, a wrong one fails). This is where the remaining agent
quality gets closed: change a prompt or action, run the suite, keep what
moves the number.

**Honest status:** the machinery is tested with scripted models, and the
product-journey harness has now been exercised end to end: its graders pass
21/21 out-of-tree against pristine fixtures, and a live ship-adapter canary
(one read-only scan, real model) passed after an informative first failure —
the first attempt's record is kept, and the failure was in the grader, not
the product (records under `evals/product-journeys/results/eval-20260922-*`).
The builtin suite's pass rate against a real model is still unmeasured
(API cost + time); the harness makes that a measurement, not a guess.

## Optional: security scan gate (future, not core)

The same output-gating shape as eval `verify` can host an **opt-in security
scan** of the agent's diff/artifact before the result is accepted or merged —
so Ship is an agent whose output is security-checked when you want it. Pair an
AI heuristic pass (secrets, obvious injection/auth patterns, plain-English
findings) with deterministic scanners (Trivy/Grype/OSV-scanner) for CVE and
image coverage; treat it as a flag-or-block gate, not a silver bullet — LLMs
miss deep logic flaws. Concept salvaged from the archived `penscanai` idea.

## Status

M1–M4: the CodeAct loop, durability + action approval, recovery +
context condensation, and the eval harness + starter benchmark — all on
the Neutron/Teploy stack, all tested. The eval harness now has live
canary receipts (mock + one real-model scan, 2026-09-22); the full
12-scenario × 3-family baseline and the builtin suite's real-model pass
rate are the open measurement work, then grow the benchmark and tune
against it; a persistent execution kernel, a structured file-editor
action, and sandbox snapshots.

