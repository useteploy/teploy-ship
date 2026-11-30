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
scanned.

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

**The redaction on content is best-effort.** Every string passes through
Ship's existing redaction (`src/redact.ts`): the secret shapes it recognises
(provider tokens, credential-bearing URLs, `Authorization` headers,
`KEY=value` assignments, private key blocks) and the web process's own secret
values. It **may still include secrets that a tool printed** in a shape none
of those rules know — a connection string a test harness echoed, a token in
an unusual format, anything an agent wrote to a file and then displayed. A
run's log is an authenticated surface for a reason. Grant `runs:content` only
where that is understood, and prefer the narrower `runs:status`.

## Repository matching

A token's allowlist is matched exactly against the `owner/name` slug a run
records. An owner is not a repository, a sibling is another repository, and a
run with no repository is in nobody's allowlist.

The slug carries no forge. `acme/api` on GitHub and `acme/api` on a private
Forgejo are the same slug, so a token for `acme/api` reads runs on both. This
is how Ship identifies repositories everywhere (the runs list, project
records, reviewer rules); a token scoped to one forge is not available.

## The read audit

Every run a token reads is recorded before it is served: the token's id, the
run's id, the view (`status` or `content`) and the time, in
`ship_read_audit` (`read-audit.jsonl` on the file store). Settings shows the
count beside each token. A read whose record cannot be written is refused
(`503`) rather than served unaudited. Refused reads record nothing, and a
person's reads record nothing — the session is the record.

Each listed run is a read, so a list of twenty writes twenty rows. The audit
has **no retention rule yet**: it grows with reads, and nothing prunes it.

## Storage and upgrades

Tokens live in `ship_api_tokens` (`api-tokens.json` on the file store) and
work on every supported store: file, Nucleus and PostgreSQL. Migrations `011`
(tokens) and `012` (audit) bring an existing store's tables up to shape the
first time a new process starts; on a fresh or current store they only enter
the ledger. Should one ever rebuild a table, the rebuilt table is empty and
the old rows are kept aside (`ship_api_tokens_011`): a token stops
authenticating rather than authenticating with fields read back as NULL, and
an admin re-mints what they need.

## Verifying a deployment

```sh
cd web && pnpm run build && cd ..
node scripts/smoke-scoped-tokens.mjs
```

This starts the built server on an isolated state directory, seeds runs in
two repositories, mints two tokens over the real HTTP surface and checks the
claims above as a caller meets them: the status/content split, the `404`
parity for a run outside the allowlist and its child, the `403`s, revocation
on the next request, exactly one audit row per answered read, and that no
plaintext reaches the store or the server log. The handler-level tests in
`web/src/lib/run-access.test.ts`, `run-read.test.ts`, `tokens.test.ts` and
`scoped-token.test.ts` cover what it cannot — artifacts, the Settings form
posts, the middleware and every handler called on their own.

What that script does not prove: the Nucleus and PostgreSQL token stores are
tested against a stand-in with the engine's verified column semantics, not
against a live engine, and the preview server is the built bundle rather than
the published image.

## Not in this release

- An inbound MCP server. The token store and the read views are shaped so its
  tools (`ship_runs_list`, `ship_run_status`, `ship_run_result`) call
  `web/src/lib/run-read.server.ts` directly as thin adapters; none is built
  here.
- A CLI command to mint or revoke a token. The Settings page and `/api/tokens`
  are the two entry points.
- Repository scoping for people. A signed-in viewer still reads every run.
- Token scoping to one forge (see above), and write capabilities of any kind.
