# Scoped API tokens

A scoped API token is a named, revocable, read-only credential for a script or
an agent that needs to read runs. It can read runs of the repositories it
names, at the capability it was granted, and nothing else.

Until these existed, `SHIP_WEB_TOKEN` was the only machine credential. It is
an admin: a script holding it could approve a run (remote code execution plus
spend), change settings, and read every repository's work. Every script shared
it, so none could be told apart in a record or switched off on its own.
`SHIP_WEB_TOKEN` is unchanged and still works exactly as before; where a
caller only needs to read, hand it one of these instead.

```
Authorization: Bearer tps_…
```

## What a token is

| | |
|---|---|
| Name | what an admin calls it; shown in Settings and in the audit |
| Capabilities | `runs:status`, or `runs:content` (the wider grant: it includes status) |
| Allowlist | exact `owner/repo` slugs; required, never empty |
| Expiry | optional |
| Revocation | immediate, on the token's next request |
| Identity | `token:<id>`; a `viewer` that reaches run-read routes only |

A token is stored as the SHA-256 of its plaintext. The plaintext is shown
once, in the answer to its creation, and cannot be shown again.

A token can never approve, launch, steer, cancel or fork a run, change a
policy, read Settings, list or mint other tokens, open the HTML pages, or
follow the `/events` change feed (it is scoped to no repository). Every one
of those answers `403`. A token that is unknown, expired or revoked
authenticates nobody: `401`.

## Minting

In the dashboard: Settings → Team & access → API tokens. Give the token a
name, tick what it may read, list the repositories, optionally pick the last
day it works, and copy the token the page shows once.

Over HTTP, as an admin (`SHIP_WEB_TOKEN` or an admin account):

```sh
curl -sS -X POST "$SHIP_URL/api/tokens" \
  -H "authorization: Bearer $SHIP_WEB_TOKEN" \
  -H "content-type: application/json" \
  -d '{"name":"ci-status","capabilities":["runs:status"],"repos":["acme/api"],"expiresAt":"2027-01-31"}'
```

```json
201 {
  "token": {"id":"a1b2c3d4e5f60718","name":"ci-status","capabilities":["runs:status"],
            "repos":["acme/api"],"expiresAt":"2027-01-31T23:59:59.999Z",
            "createdAt":"…","createdBy":"token","lastUsedAt":"","revokedAt":""},
  "plaintext": "tps_…"
}
```

- `capabilities` has no default: a token is granted exactly what the request
  says. `runs:content` is stored as both, because it is the wider grant.
- `repos` takes `owner/repo` slugs or clone URLs; either is reduced to the
  lower-cased slug every run records. `Acme/API`, `acme/api` and
  `https://github.com/Acme/API.git` are one entry.
- `expiresAt` is an ISO instant, or `YYYY-MM-DD` for the end of that day.
- An invalid request is `400` with the reason; nothing is stored.

`GET /api/tokens` lists every token with its state (`active`, `expired`,
`revoked`) and how many reads it has made recently.
`POST /api/tokens/<id>/revoke` revokes one; the row is kept, with the time.

## Reading runs

Three endpoints answer JSON. All of them apply the allowlist to every run: a
run outside it answers `404` — the same `404` an unknown run gets — so a token
cannot tell that another repository has runs.

| | Needs | Answers |
|---|---|---|
| `GET /api/runs` | `runs:status` | recent runs, newest first |
| `GET /api/runs/<id>` | `runs:status` | one run's status |
| `GET /api/runs/<id>/result` | `runs:content` | its status and its content |

The list takes `limit` (default 20, at most 100), `offset`, `repo` and
`state`. It reads run metadata only, so a list item carries the fields the
metadata records; cost, outcome, error, pull request and branch come from the
run's log and are on the single-run status. The 500 most recent runs are
looked at to find the caller's. The answer is `runs`, `total`, `offset` and
`limit`, and `total` counts only the runs the caller may read: a token
learns nothing about runs outside its allowlist, not how many there are.

An agent can read the same three views over MCP; see
[MCP](#mcp-the-same-reads-for-an-agent).

```sh
curl -sS "$SHIP_URL/api/runs?repo=acme/api&state=failed&limit=5" \
  -H "authorization: Bearer $TOKEN"
curl -sS "$SHIP_URL/api/runs/run-1a2b3c4d" -H "authorization: Bearer $TOKEN"
```

### The status view

What a run *is*: `runId`, `repo`, `state`, `waitingOn` (the decision it is
parked on), `outcome`, `error` (its **class** only — `failed`, `step-failed`,
`cancelled`, `max-steps`, `stuck`, `error`, `budget-exhausted`,
`plan-rejected`), `createdAt`, `updatedAt`, `claimedAt`, `finishedAt`,
`model`, `harness`, `mode`, `parentRunId`, `taskRootRunId`, `pr`, `branch`,
`turns`, `cost`, `usage`.

Every field is an identifier, a state, a time or a number. Nothing a run
*said* is in it, and neither is who asked for it or who approved it: a
`runs:status` token can be handed to a status board without also handing it
the repository's business or a person's activity. A `runs:status` token never
receives a content field — asserted on the serialized payload by the tests.

**No free text, on trust.** Each value is read from the run's metadata or
log, which a person, a project setting or a hand-edited store can fill with
anything, so it is carried only when it is something the view can vouch for
and is omitted otherwise — never passed through:

- `state` is one of the recorded states, or `unknown`; `outcome` one of the
  known endings; `mode` is `fix` or `scan`.
- `model` and `harness` must look like references (no spaces, no markup).
- `waitingOn` and a failed step's name must be recorded identifiers
  (`plan-approval`, `approve-merge`, `turn-2-ask`).
- `branch` appears only for Ship's own work branch, `ship/<runId>`, with its
  commits. Any other branch — a pull request's, a person's — is someone's
  choice of words, so the field is left out. A `base` branch is never carried.
- `pr` carries the pull request's number; its link only when it is on the
  run's own forge.
- Times must be instants, lineage references must be run ids.

### The content view

What a run *said*, beside the status view in `/result`: `task`, `plan`,
`question`, `summary`, `conversation`, `diffs`, `findings`, `verification`
(each check with its output), `timeline` (what the agent did turn by turn,
with each turn's command output), `steps`, `error` (with its message), and
`ancestors` (earlier runs of the same thread).

It is the run page's own projection, so a program reads exactly what a person
does. A token with `runs:content` may also read the older content routes:
`/api/runs/<id>/live`, `/thread`, `/workspace`, `/findings` and
`/api/artifacts/<id>`.

**Every content route redacts the same way.** `/result`, `/workspace`,
`/thread`, `/findings` and `/live` all serialise through one function, which
for a scoped token redacts every string in the answer. (An independent review
found `/result` scrubbing while `/workspace` served the same run's log to the
same token verbatim, a printed master credential included.) `/api/artifacts`
answers images and recordings only — pixels are not redacted, which is one
more reason `runs:content` is the grant to think about before issuing. A
person's answers are not changed by any of this.

**The redaction on content is best-effort.** Every string passes through
Ship's existing redaction (`src/redact.ts`): the secret shapes it recognises
(provider tokens, credential-bearing URLs, `Authorization` headers,
`KEY=value` assignments, private key blocks) and the web process's own secret
values, the master `SHIP_WEB_TOKEN` among them. It **may still include secrets
that a tool printed** in a shape none of those rules know — a connection
string a test harness echoed, a token in an unusual format, anything an agent
wrote to a file and then displayed. A run's log is an authenticated surface
for a reason. Grant `runs:content` only where that is understood, and prefer
the narrower `runs:status`.

## Repository matching

A token's allowlist is matched exactly against the `owner/name` slug a run
records. An owner is not a repository, a sibling is another repository, and a
run with no repository is in nobody's allowlist.

The slug carries no forge. `acme/api` on GitHub and `acme/api` on a private
Forgejo are the same slug, so a token for `acme/api` reads runs on both. This
is how Ship identifies repositories everywhere (the runs list, project
records, reviewer rules); a token scoped to one forge is not available.

**Deferred by owner decision (2026-12-02).** A forge-qualified repository
scope — `github.com/acme/api` and `forgejo.example/acme/api` as two different
grants — waits until Ship actually runs one repository name on two forges,
because it needs project identity in the grant and that is a shape change
across every store. Until then, an operator whose forges share an
`owner/repo` name should not mint a token for that name, or should accept
that it reads both.

## The read audit

Every run whose content a token is served is recorded before it is served:
the token's id, the run's id, the view (`status` or `content`) and the time,
in `ship_read_audit` (`read-audit.jsonl` on the file store). Settings shows
the count beside each token. A read whose record cannot be written is refused
(`503`) rather than served unaudited. Refused reads record nothing, and a
person's reads record nothing — the session is the record.

"One read" can be several runs. A list serves the status of each run it
returns, so a list of twenty writes twenty rows. A content read serves the
run's thread too — `/result` and `/workspace` carry the earlier runs' task and
conversation, and `/thread` carries every member's summary, steering notes and
questions — so each of those runs gets its own row, under the same view. (An
independent review found a child's result serving its parent's content with a
row for the child only.) A route that serves the requested run alone, `/live`
and `/findings`, records that run alone.

The audit is kept for **90 days**, then pruned. A row recorded more than
`SHIP_READ_AUDIT_RETENTION_DAYS` days ago is deleted (default 90, whole days
from 1 to 3650; unset, garbage or below 1 is the default — a longer retention
is never clamped down, since that would delete rows an operator meant to
keep). A row exactly at the window's edge stays.

The prune runs on the web process, where the rows are written: on the first
scoped read of a process, and then at most once a day, so a polling client
grows the audit for at most a day before a read trims it. It runs after the
read's own rows are written and off the request's path — no read waits on it
— and a prune that fails is one log line and never a refused read.

- **Nucleus and PostgreSQL:** one `DELETE … WHERE at < cutoff`, whose
  affected-row count is the answer. On PostgreSQL the store also builds an
  index on `at` on its first write, best-effort, so the delete and
  `recent()` find their rows instead of walking the table. The Nucleus
  engine's index support is not probed, so there the delete is a scan of a
  table the window has already bounded.
- **The file store:** a rewrite of `read-audit.jsonl` under the same lock as
  the appends (temp file, fsync, rename), so no append is lost to it. A file
  with a line that does not parse in the middle is refused, never rewritten
  around the hole; a torn last line goes with the rewrite, as the next append
  would have taken it.

A deployment whose tokens stop reading keeps its last rows until the next
read: that is bounded, not growing.

## A token's read causes no write

Opening a run page as a person has always caused two writes: a forge refresh
the worker then performs, and a live-view heartbeat that keeps the worker
computing diffs inside the sandbox while someone is watching. A read-only
credential cannot do either. For a scoped token neither happens: its reads
answer with what the worker last recorded for the people who are watching,
and the runtime configuration is exactly what it was before the read. The
only traces a token's read leaves are its audit rows and the token's own
last-used time.

## MCP: the same reads, for an agent

An agent that speaks MCP (Claude Code, an IDE's assistant) can be given a
scoped token too. `POST /api/mcp` is an MCP server (Streamable HTTP,
JSON-RPC 2.0, MCP 2025-11-25): stateless, no server push, `GET` is `405`.
It is **off** until `SHIP_MCP_SERVER=on` is set on the web process; until
then the path answers `404` and serves nothing.

| Tool | Needs | Answers |
|---|---|---|
| `ship_runs_list` | `runs:status` | the list: `GET /api/runs` (`repo`, `limit`) |
| `ship_run_status` | `runs:status` | the status view: `GET /api/runs/<id>` |
| `ship_run_result` | `runs:content` | the content view: `GET /api/runs/<id>/result` |

Each tool is a thin adapter over the exact service its JSON endpoint calls,
and returns that endpoint's body as text. Everything this document says
about the JSON endpoints holds for the tools, word for word: the allowlist
on every run (a run outside it is "not found", the same as an unknown run),
the status/content split, the best-effort redaction (which **may include
secrets that a tool printed**), a read-audit row for every run served, and
no write. There is no second implementation to drift.

- **Only a scoped token authenticates.** Send it as
  `Authorization: Bearer tps_…`. `SHIP_WEB_TOKEN` and a dashboard session
  are `401`: the master credential is an admin, and it is never handed to an
  agent.
- **The token is checked on every call.** Revoking or expiring one is `401`
  on the next request, whatever its method.
- **`tools/list` shows what the token may call.** A `runs:status` token does
  not see `ship_run_result`, and a call to it is refused with the capability
  named — the same refusal for a run the token may read and one it may not.
- **Arguments are strict.** An unknown, null or mistyped argument is
  `-32602`; nothing is ignored. The body is capped at 64 KiB, JSON-RPC
  batches are refused, and a store that fails answers `-32603` with no
  internal detail (the reason is in the server log).
- **A browser's `Origin` must be the configured public origin**
  (`SHIP_PUBLIC_URL`, or `SHIP_DASHBOARD_URL`), compared whole. A loopback
  origin (`localhost`, `127.0.0.1`) is accepted only where `NODE_ENV` is not
  `production` — the container image sets it — so a browser-based client
  works against a laptop dev server. The request's `Host` is never the
  reference: under DNS rebinding it is the attacker's own value.

### Claude Code

A project-scoped `.mcp.json` with a static header:

```json
{
  "mcpServers": {
    "teploy-ship": {
      "type": "http",
      "url": "https://ship.example.com/api/mcp",
      "headers": { "Authorization": "Bearer tps_…" }
    }
  }
}
```

or, keeping the token out of the repository, in the user scope:

```sh
claude mcp add --transport http --scope user teploy-ship \
  https://ship.example.com/api/mcp --header "Authorization: Bearer tps_…"
```

The header is static, so the token is in the file: never commit a
`.mcp.json` that carries one. Grant the narrowest token that does the job —
`runs:status`, unless the agent needs to read what a run said.

## Storage and upgrades

Tokens live in `ship_api_tokens` (`api-tokens.json` on the file store) and
work on every supported store: file, Nucleus and PostgreSQL. Migrations `011`
(tokens) and `012` (audit) bring an existing store's tables up to shape the
first time a new process starts; on a fresh or current store they only enter
the ledger. Should one ever rebuild a table, the rebuilt table is empty and
the old rows are kept aside (`ship_api_tokens_011`): a token stops
authenticating rather than authenticating with fields read back as NULL, and
an admin re-mints what they need. On PostgreSQL the read audit also carries
an index on `at` (`idx_ship_read_audit_at`), built by the store on its first
write and best-effort: a store that cannot build it still records, and
tries again on its next boot.

The file store is for one web process: its read-modify-write is serialised by
a lock inside the process, so two web processes on one state directory can
lose each other's change. A deployment with more than one web process runs on
the Nucleus or PostgreSQL store, where each write is one statement.

A token row is this store's own, but it is not trusted on read: an optional
instant that is NULL or absent — a row anything else wrote — reads as "not
set", and revoking works on it. A revocation counts as done only when the
write landed; an id no token has answers not-found.

## Verifying a deployment

```sh
cd web && pnpm run build && cd ..
node scripts/smoke-scoped-tokens.mjs
```

This starts the built server on an isolated state directory, seeds runs in
two repositories — a child and its parent, an active run, a run with secrets
in its log — mints three tokens over the real HTTP surface and checks the
claims above as a caller meets them: the status/content split, the `404`
parity for a run outside the allowlist and its child, the `403`s, redaction
on every content route, no write after scoped reads, an audit row for a
served ancestor, no free text in the status view, revocation on the next
request, and that no plaintext reaches the store or the server log. The
handler-level tests in `web/src/lib/run-access.test.ts`, `run-read.test.ts`,
`live-view.test.ts`, `tokens.test.ts` and `scoped-token.test.ts` cover what it
cannot — the Settings form posts, the middleware and every handler called on
their own.

The inbound MCP server has its own, on the same built server:

```sh
cd web && pnpm run build && cd ..
node scripts/smoke-inbound-mcp.mjs
```

It starts the server twice — `SHIP_MCP_SERVER` off, then on — and checks the
claims of the MCP section as a client meets them: the `404` while off, the
`401` for the master token and for a signed-in session, the `405` on `GET`,
the Origin rule including the DNS-rebinding shape, each tool byte for byte
the JSON endpoint's body, the audit rows, no write, and a revoked token
refused on its next call. `web/src/lib/mcp.server.test.ts` and
`src/mcp-server.test.ts` cover the rest at the handler and protocol seams.

For the stores against a real engine there is a second check, which needs an
isolated PostgreSQL or Nucleus and is run by hand:

```sh
SHIP_ISOLATED_CHECK=1 NUCLEUS_URL=postgres://ship@127.0.0.1:5432/postgres \
  node scripts/check-scoped-tokens-pg.mjs            # add "rebuild" on a throwaway engine to prove migrations 011 and 012
```

It runs the boot migration, the token store end to end (including a row whose
`revoked_at` is NULL, which the stand-in could not reproduce), concurrent
revoke and verify, and the read audit with its retention prune (one DELETE
takes the expired row and nothing else).

What those do not prove: the preview server is the built bundle rather than
the published image, and the engine check has not been run against the
production store.

## Not in this release

- A write tool over MCP. The server is read-only by construction: run
  submission or a decision through it is remote code execution plus spend,
  and needs project, budget, identity and replay rules first.
- OAuth for MCP clients. A static bearer header, for now.
- A CLI command to mint or revoke a token. The Settings page and `/api/tokens`
  are the two entry points.
- Repository scoping for people. A signed-in viewer still reads every run.
- Token scoping to one forge — deferred by owner decision (2026-12-02) until
  multi-forge is needed; see [Repository matching](#repository-matching) —
  and write capabilities of any kind.
