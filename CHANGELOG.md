# Changelog

All notable changes to Teploy Ship are recorded here.

## [Unreleased]

## [0.7.4] - 2026-12-20

### Fixed
- The image bundles the teploy CLI **v0.1.65** (sha256-pinned). A preview of an
  app whose name is longer than about 12 characters no longer answers every
  request with 502.
- Tailnet previews answered 403 to every tailnet client when Tailscale on the
  preview target rewrote forwarded traffic, which it does by default. On a
  target that shares no subnet routes, run
  `tailscale set --snat-subnet-routes=false` (see TROUBLESHOOTING.md).

## [0.7.3] - 2026-12-20

### Upgrade notes
- The image bundles the teploy CLI **v0.1.64** release (sha256-pinned), up
  from v0.1.55. Elsewhere, previews need a teploy CLI that advertises `build-untrusted-v1` and
  `preview-egress-v1`. With an older one every preview fails with that reason;
  nothing is built or deployed. On the preview target they also need iptables,
  iproute2, the br_netfilter kernel module, `mkfs.ext4`, 13 GB of free disk,
  and root or passwordless sudo for the SSH user. A preview build and its cache
  get at most 20 GB of disk per app.
- Upgrade every other teploy client of the preview target too: an older one
  still starts unconfined previews, and its `teploy setup` can leave previews
  unreachable until the next one is deployed.
- A preview build has no registry logins, so its base images must be public.
  One preview build runs at a time per target.
- A preview of an app without a Dockerfile, or with `build_local`, is now
  refused, and a preview can no longer reach private services. See
  `SHIP_PREVIEW_UNISOLATED_BUILD` and `SHIP_PREVIEW_EGRESS` in DEPLOY.md.

### Security
- **The agent's branch no longer runs next to the worker or inside the
  target's network.** A preview's build steps run in an isolated builder on
  the target, and the preview container reaches the public internet only.
- `git worktree add` for a preview no longer runs a hook from the agent's
  branch when the operator's clone has a relative `core.hooksPath` (husky).

## [0.7.2] - 2026-12-17

Fixes for the three findings of the 2026-12-17 live proof of SHIP-02 tier 2
(credentialed git outside the sandbox).

### Upgrade notes
- Rebuild the sandbox images (`images/build.sh`): they now ship `/tmp` and
  `/var/tmp` empty, which is what lets park and thread snapshots be taken
  again. An image built before this release still snapshots under 0.7.2 (the
  scan passes over root-only build leftovers), but rebuilding removes the
  leftovers themselves.

### Security
- **The forge token no longer enters the agent's workspace through the
  credential scan (High, SHIP-02 tier 2).** The forwarded-credential scan
  ran inside the workspace and received its needles, the forge token
  included, in its own exec environment, where any process the agent left
  running could read it from `/proc/<pid>/environ` (found by the live
  proof's in-guest probe on both forges). With git running on the worker
  (the default), the forge token is now worker-scoped: no in-workspace exec,
  upload or file carries it in any form, and the in-workspace scans carry
  only the harness credentials the workspace already holds. The push is
  scanned for the forge tokens on the worker instead, over exactly the
  objects it would publish (commits, trees and blobs not already on the
  forge, merge commits included), before anything is sent; a finding refuses
  the push by name. Pinned by a test that drives a whole run (clone, push,
  merge park, rebase push, thread snapshot, warm follow-up) against a forge
  that requires the token and asserts no workspace request carries it.

### Fixed
- **Park and thread snapshots are taken again.** The snapshot scan walks
  `/tmp`, where the sandbox images carried root-only files from their own
  build; the run user could not read them, so every park and thread snapshot
  was refused (`scan-walk-failed`), parked runs held their live container and
  no thread warmth was saved. The images now empty `/tmp` and `/var/tmp` at
  the end of the build and check it, and the scan passes over (and counts) a
  path the run user neither owns, nor can read, nor can write, since no
  process of the run user can have written it. Anything the run user owns or
  can write but cannot read still fails the scan.
- **A parked run replaced by a review follow-up releases its sandbox.** A run
  cancelled while parked never runs again, so its workspace was never
  disposed and its container stayed up until the daemon's TTL. The worker now
  releases the workspaces a cancelled or failed run's log names when it
  settles the run (a workspace under a human takeover is left alone).

## [0.7.1] - 2026-12-17

Follow-ups to the December 2026 security audit, and two defects the first
live proof of the git-outside-the-sandbox path found.

### Upgrade notes
- The web container passes on only the environment variables Ship's web
  process reads (plus system, proxy, TLS and `PG*` variables): a variable
  set on the deployment for some other reason no longer reaches the
  dashboard. The image's entrypoint is now `/app/entrypoint.sh` (it runs
  `node /app/dist/cli.js` with the same arguments).
- Stored harness credentials are re-sealed in a new format at worker start;
  an older worker cannot open one a newer dashboard stored, so upgrade joined
  workers together with the dashboard.
- Git staging repositories left by 0.7.0 repair themselves on their next
  fetch; nothing to do.

### Security
- **The web container holds no worker credentials, in any process (S-8).**
  `teploy-ship web` used to delete a denylist of names from its server's
  environment, which missed several (`ANTHROPIC_AUTH_TOKEN`,
  `CODEX_API_KEY`, …), while PID 1 kept the full environment. The server now
  gets an allowlist generated from the flag reference over the web app's
  import graph, minus the forge, sandbox, gateway and harness credentials,
  and the image entrypoint applies it to PID 1 for `web` before node starts.
  The worker's environment is untouched. Settings still shows the removed
  credentials as set on the worker, and the enqueue gate counts them as held.
- **The staging lock can no longer have two holders.** The cross-process lock
  on a worker-side git staging repository took over a crashed holder's
  lockfile by renaming it aside and linking it back when it was the wrong
  file; with three processes a lock created in between made the link-back
  fail and two processes held the lock. The lock is now a directory of
  generation files (`<staging>.locks/`), each created once with link(2) and
  never removed or replaced while it can be the holder's; a takeover creates
  the next generation. Pinned by a test that hammers it with real processes,
  half of which die holding it.
- **Sealed harness credentials are bound to their row (S-11).** A stored
  harness credential is now sealed with a key derived by HKDF-SHA256 from
  `SHIP_CONFIG_KEY` with a random salt per value, and the row's id (binding
  and version) as AES-GCM additional data, so a ciphertext copied onto another
  project's binding or rolled back to an older version no longer opens.
  Rows sealed the old way still open, and the worker re-seals them once at
  start; a row it cannot open (a rotated key) is reported and left alone.
- Dashboard CSP: `script-src` drops `'unsafe-inline'` (audit S-9). Ship's
  inline scripts are admitted by hash and the framework's by a per-response
  nonce; any other inline script is now blocked by the browser.

### Fixed
- **Git bundles over 64 MiB reach the sandbox.** The sandbox daemon accepts at
  most 64 MiB per file upload, well under `SHIP_GIT_BUNDLE_MAX_BYTES` (256 MiB),
  so a large clone failed at `repo-setup` with a bare `write file:`. The
  worker now uploads a bundle in parts of at most 32 MiB, and the workspace
  reassembles it and checks its sha256 before git reads it. A refused upload
  is reported with the daemon's status and message and the per-file limit.
- **A clone through the worker's staging repository gets its full depth.**
  When a fetch completed a shallow staging repository's history, git removed
  the shallow file through the hardened git's shadow directory, removing only
  a symlink; staging kept its first clone's boundary, and a workspace cloned
  through it got a single commit. The hardened git now writes the shallow
  state back after every command, and staging is created at depth 50, the
  depth of every fetch into it.
- `teploy-ship join` checks every forge the worker would send a credential
  to — the allowlist's origins plus those named in `SHIP_GIT_TOKENS` and
  `SHIP_GIT_TOKEN_ORIGIN` — with the token a run would present there
  (binding included). A deployment that named its forges only through the
  token settings used to be told there was no forge to check.

## [0.7.0] - 2026-12-16

December 2026 security audit release.

### Upgrade notes
- `SHIP_WEB_TOKEN` must be at least 16 characters, and the state directory
  (`/data` in the image) must be writable by the node user, or
  `SHIP_SESSION_SECRET` (32+ characters) must be set. The state directory now
  also holds the git staging repositories (`SHIP_GIT_STAGING_DIR` to move them).
- A host that binds the dashboard to its Tailscale address needs dockerd to
  start after tailscaled: install `deploy/host/docker-wait-for-tailscale.conf`
  as a dockerd drop-in before deploying a `teploy.yml` with `bind:`.
- `SHIP_GIT_TOKEN_ORIGIN` / `SHIP_GIT_TOKENS` only scope where a token may be
  sent; they no longer add a whole origin to the repo allowlist. List the
  repositories in `SHIP_REPO_ALLOWLIST`.
- Preview checkouts (`SHIP_PREVIEW_DIR`) need the operator's own `teploy.yml`
  (plus the destination overlay when `SHIP_PREVIEW_DESTINATION` is set): a
  branch's `teploy.*` files are removed before a preview deploys.
- Git over HTTP follows no redirects; point remotes at their final URL.
- New settings: `SHIP_GIT_OUTSIDE_SANDBOX` (default on),
  `SHIP_GIT_BUNDLE_MAX_BYTES` (default 256 MiB), `SHIP_GIT_STAGING_DIR`.

### Security (since the entries below)
- **The forge token never enters the agent's container (SHIP-02 tier 2).**
  Credentialed clone, fetch and push run on the worker against a staging
  repository; objects cross into the workspace as a size-capped git bundle,
  and the agent's commits leave as a bundle that must name exactly the run's
  branch before the worker pushes it. `SHIP_GIT_OUTSIDE_SANDBOX=off` restores
  the old path and logs a warning.
- **Every worker read of a workspace file is bounded** (edit tool, code index,
  stack proposal, screenshots, recordings, the critic's file reads, the push
  bundle): a per-caller byte cap on the bytes actually read, and symlinks,
  FIFOs and devices refused, so an agent cannot exhaust the worker's memory.
- **Previews deploy with the operator's teploy config,** never the branch's.
- **Webhooks** refuse payloads whose own timestamps are older than the replay
  ledger, and a failed delivery gives its claim back.
- **Sessions:** an open `/events` stream closes when its session is revoked;
  the session key is written atomically; `ship_web_sessions.session_hash` is
  unique (PostgreSQL); login buckets are bounded in size and number, with
  usernames hashed in the key.
- **Staging repositories** are created under a cross-process lock, and cached
  refs expire and are garbage-collected daily.
- Ship's own `teploy.yml` publishes the dashboard on the tailnet address.

### Earlier in this release

### Added
- **Read-audit retention: 90 days, then pruned.** The read audit
  (`ship_read_audit`; `read-audit.jsonl` on the file store) deletes a row
  recorded more than `SHIP_READ_AUDIT_RETENTION_DAYS` days ago (default 90;
  whole days 1-3650; unset, garbage or below 1 is the default, and a longer
  retention is never clamped down). The prune runs on the web process, where
  the rows are written — on the first scoped read of a process and then at
  most once a day, off the request's path, and a failure is one log line that
  never refuses a read — so a polling client no longer grows it without
  bound. One `DELETE … WHERE at < cutoff` on Nucleus and PostgreSQL, with an
  index on `at` built on PostgreSQL; a locked rewrite on the file store,
  whose `record` now takes the same lock so no append is lost to a prune.
  Closes the retention item in `AUDIT_OPEN.md`; see `docs/API_TOKENS.md`.
  Recorded with it, by owner decision (2026-12-02): token scoping to one
  forge is deferred until Ship runs one repository name on two forges.

### Security
From the December 2026 security audit; `AUDIT_OPEN.md` (2026-12-15) has each
item, its test, and what is still open.
- **Dashboard sessions are revocable.** The `ship_session` cookie now names a
  server-side session (`ship_web_sessions`; `web-sessions.json` on the file
  store, holding only a SHA-256 of the id) that every request checks. Sign
  out ends the session on the server; changing a password ends every other
  session of the account; an admin reset or a removed account ends all of
  them; Account → "Sign out everywhere else" ends the identity's other
  sessions. A session idles out after 3 days and ends 7 days after sign-in
  however active, instead of sliding for ever in 30-day steps. Sessions
  minted before this are refused once: everyone signs in again after the
  upgrade.
- **The session signing key is never derived from `SHIP_WEB_TOKEN`.** With
  `SHIP_SESSION_SECRET` unset, `teploy-ship web` generates a random key on
  first boot and keeps it as `session-secret` (0600) in the state directory.
  A set `SHIP_SESSION_SECRET` must be at least 32 characters, and the web
  process refuses a `SHIP_WEB_TOKEN` under 16.
- **`POST /login` is origin-checked** like every other mutation, a
  process-wide bucket of failed sign-ins (delay only, never a lockout) bounds
  guesses at the master token, and a successful sign-in no longer resets the
  bucket every unidentified client shares.
- **GitHub, Forgejo and Observe webhooks are deduplicated on their signed
  bytes** as well as the unsigned delivery id, so a captured delivery under
  a fresh id is not processed twice.
- **`SHIP_GIT_TOKEN_ORIGIN`** binds the single `SHIP_GIT_TOKEN` to one forge.
  Unset, behaviour is unchanged.
- **No sudo in the sandbox images**, and the root-owned system directories
  come first on `PATH`; an image build fails if the run user could write
  anything ahead of `/usr/bin`, if sudo is present, or if `git` is not
  `/usr/bin/git`. A suite that needs root opts in with `--sandbox-user root`.
- **Preview commands run with an allowlisted environment.** `teploy preview
  deploy/destroy/rollback` and the stale-checkout sweep no longer inherit the
  worker's forge tokens, model keys or database URL. The executor secret
  filter also catches `SHIP_GIT_TOKENS`, `PGPASSWORD`, webhook URLs and any
  URL that carries userinfo.

### Changed
- **The dashboard is not published on every interface by default.**
  `install.sh` binds 7460 to the Tailscale address when `--host` is one and to
  loopback otherwise (`--bind` overrides); `teploy.example.yml` ships
  `bind: 127.0.0.1`. DEPLOY.md, "Dashboard exposure", documents
  `tailscale serve` for HTTPS and the reboot caveat of a Tailscale bind.
- hono 4.13.13 → 4.13.27 (`>=4.13.16 <5`: hono 5 is published), and the
  `css-what` and `semver` advisories in the web build; both the pnpm lock and
  the npm lock the image installs move.

## [0.6.0] - 2026-11-30

### Added
- **Scoped API tokens: named, revocable, read-only credentials for scripts and
  agents** (`Authorization: Bearer tps_…`). A token is minted by an admin
  (Settings → Team & access → API tokens, or `POST /api/tokens`), stored as
  the SHA-256 of its plaintext — shown once, at minting — and carries a
  capability set (`runs:status`, or the wider `runs:content`), a required
  allowlist of exact `owner/repo` repositories, an optional expiry and a
  revocation. It is its own principal: a viewer that reaches run-read routes
  only, and `403` on Settings, every page, every write route and on minting
  or listing other tokens. Revoking or expiring one takes effect on its next
  request. `SHIP_WEB_TOKEN` is unchanged. Works on the file, Nucleus and
  PostgreSQL stores (migrations 011 and 012).
- **JSON run endpoints, in two views.** `GET /api/runs` (recent runs; `limit`,
  `offset`, `repo`, `state`), `GET /api/runs/<id>` and `GET /api/runs/<id>/result`.
  The status view is what a run is — id, repository, state, timestamps, its
  own work branch and pull request, cost and usage, error class — and
  nothing a run said; no free text either, as each value is carried only if
  it is a known state, an identifier, a commit or an instant and omitted
  otherwise. The content view is what it said (task, plan, conversation,
  diffs, summary, findings, verification with output, timeline, steps,
  ancestors). A `runs:status` token never receives a content field;
  `runs:content` reads the content — here and on the older content routes,
  `/workspace`, `/thread`, `/findings` and `/live` — with Ship's existing
  redaction applied to every string, the web process's own secrets
  included. That redaction is best-effort: content **may include secrets
  that a tool printed**. The list answers `runs`, `total`, `offset` and
  `limit`, and counts nothing but the caller's own runs.
- **`mayViewRun` now decides per run, on every run read.** It used to return
  true for any viewer and only the artifact route called it. A signed-in
  person keeps today's behaviour (every run); a scoped token views a run only
  when its repository is in the allowlist. Applied to the run page and its
  payload, the runs list, findings, live view, thread, workspace and
  artifacts; a run outside the allowlist is the same `404` an unknown run
  gets, and a parent link to one is left out rather than named. A scoped
  token's read causes no write: neither the forge refresh a person's page
  load queues nor the live-view heartbeat that keeps the worker computing
  diffs.
- **A read audit.** Every run a scoped token is served — the run asked for,
  each run a list returns, each ancestor or thread member whose content comes
  with it — is recorded with the token id, run id, view and time before it is
  served, and a read that cannot be recorded is refused rather than served
  unaudited. It has no retention rule yet (see `AUDIT_OPEN.md`).
- `scripts/smoke-scoped-tokens.mjs`: drives the built server on an isolated
  state directory over the whole of the above through real HTTP.
  `scripts/check-scoped-tokens-pg.mjs`: the same stores against a real
  PostgreSQL or Nucleus engine, run by hand.
- **An inbound MCP server for agents, off by default.** With
  `SHIP_MCP_SERVER=on` on the web process, `POST /api/mcp` speaks MCP
  (Streamable HTTP, JSON-RPC 2.0, 2025-11-25; stateless, `GET` is `405`)
  and offers three read-only tools: `ship_runs_list`, `ship_run_status` and
  `ship_run_result`. Each is a thin adapter over the exact service its JSON
  endpoint calls and returns that endpoint's body, so the allowlist, the
  status/content split, the best-effort redaction, the read audit and the
  no-write rule are the JSON endpoints' own, with no second implementation.
  Only a scoped API token authenticates: `SHIP_WEB_TOKEN` and a dashboard
  session are `401`, the master credential being one that must never reach
  an agent. The token is verified on every call, `tools/list` shows only
  what its capabilities allow, and a call to a tool it may not use is
  refused with the capability named. Arguments are strict (unknown, null or
  mistyped is `-32602`), the body is capped at 64 KiB, batches are refused,
  and an internal failure answers `-32603` with no detail. A browser's
  `Origin` must be the configured public origin — never the request's own
  `Host`, which under DNS rebinding is the attacker's; a loopback origin
  passes only off production. `/.well-known/teploy.json` advertises `mcp`
  only while the flag is on. `scripts/smoke-inbound-mcp.mjs`: the built
  server, twice (off, then on), over real HTTP.

### Docs
- `docs/API_TOKENS.md` covers scoped API tokens: minting, the three JSON run
  endpoints and their two views, the best-effort redaction on every content
  route ("may include secrets that tools printed"), what the status view
  will and will not carry, that a token's read causes no write, repository
  matching, the read audit, the single-process file store and what is
  deliberately not in this release. README, DEPLOY §1b, HTTP_CLIENT and
  scan.md point to it.
- `docs/API_TOKENS.md` gains an MCP section: the three tools, the
  scoped-token-only rule, the Origin rule, strict arguments, and a Claude
  Code `.mcp.json` with a static `Authorization` header (plus the
  user-scope form that keeps the token out of a repository).
  `SHIP_MCP_SERVER` is in DEPLOY's flag table and `docs/FLAGS.md`
  (regenerated).

## [0.5.1] - 2026-11-30

### Security
- **A signed-in editor could make themselves an admin, and a viewer could read
  Settings, by percent-encoding one letter of the path** (`POST /%73ettings`).
  The role gate compared the raw request path while the router dispatched on
  the decoded one, and the Settings handlers had no check of their own. The
  gate now decides on the path the router dispatches on (and answers 400 to a
  path two readers could read two ways: an encoded slash, backslash, dot, NUL
  or percent sign, a `.`/`..` segment, a control character), and every loader
  and action checks its own role from one table
  (`web/src/lib/route-access.server.ts`). Not reachable without a session.
  Upgrade if anyone but an admin can sign in.
- **The forge token could be captured by git configuration or hooks in the
  workspace the agent controls** (two `git config` lines, written by a
  prompt-injected agent or by the repository's own test command). Ship's
  credentialed clone, fetch and push no longer open the workspace's git
  directory: they run against a per-command shadow directory with a config the
  harness wrote, a scrubbed environment and no hooks
  (`src/git-hardened.ts`). What this does NOT close — a process the agent left
  running in the same container — is recorded in `AUDIT_OPEN.md` ("SHIP-02",
  tier 2); use a single-repository token and protect the default branch.
- The GitHub and Forgejo webhook receivers answer 401, not 500, to a signature
  header with non-ASCII bytes.

### Changed
- **Ship's own clone, fetch and push ignore the repository's and the operator's
  git configuration** (see Security). Consequences an operator can meet:
  repository hooks do not run for Ship's push — a `pre-push` hook, which is how
  git-lfs uploads objects, is not run, so changes to LFS-tracked files are
  pushed as pointers without their objects; `~/.gitconfig`, `~/.netrc` and
  every inherited `GIT_*` variable (`GIT_SSL_CAINFO`, `GIT_SSL_NO_VERIFY`, …)
  are not read on the worker or in the sandbox — a private CA or a proxy
  belongs in the system `/etc/gitconfig` of the image that runs the git
  (`http.sslCAInfo`, `http.proxy`), which is still read; a warm workspace
  refreshes only the remote's default branch.
- **The install path sets up PostgreSQL, not Nucleus.** `teploy.example.yml`
  (what `install.sh` deploys) runs a pinned `pgvector/pgvector:0.8.0-pg17`
  accessory with password authentication and both processes on
  `--store postgres` — the store production moved to on 2026-10-14.
  `install.sh` generates the database password (as `SHIP_DB_PASSWORD` and
  `PGPASSWORD`) and `SHIP_CONFIG_KEY`, writes `OBSERVE_ENDPOINT` rather than
  the deprecated `OBSERVE_URL`, works from a release tarball, and refuses to
  deploy over an existing Ship on Nucleus (see `docs/MIGRATE_STORE.md`).
  Nucleus remains supported as an explicit opt-in.
- The image bundles the teploy CLI **v0.1.55** release (sha256-pinned) instead
  of a source build of a pre-0.1.37 commit.

### Fixed
- **`teploy-ship join` no longer hard-codes Nucleus.** It runs the worker on
  `--store`, else the bundle's `SHIP_STORE`, else the dialect the engine
  reports, and refuses a stated store the engine contradicts — against a
  PostgreSQL controller every KV and stream call used to fail.
- **`/health` checks the store whatever it is.** It probed only when the store
  was Nucleus, so on PostgreSQL it answered 200 with the database down. It now
  answers 503 when the configured store is unreachable, and adds `store` /
  `store_kind` next to the legacy `nucleus` field (kept, with the same value).
  A database that was down at the first request no longer pins a 503 for the
  life of the web process.
- **The published image reports its real version.** 0.5.0 reported `dev`:
  the release workflow passed no build arg. The builder stage now bakes
  `dist/VERSION` (the release's version, or `package.json`'s for a
  `teploy deploy` source build), read by `/health`, discovery, the support
  bundle and the new `teploy-ship --version`.
- A missing model key names the variable for the configured provider
  (the gateway pair for the default `zai/` model) instead of `OPENAI_API_KEY`.

### Docs
- QUICKSTART, README and DEPLOY state the no-sandbox trust model where the
  install decision is made, and DEPLOY's §5 no longer claims agent commands
  "never see" the worker's secrets on the local executor.

## [0.5.0] - 2026-11-05

Programme B — Siblings (plan `DASH_AUTOCONFIG` section 10, owner-approved
2026-11-03): Ship joins the family's discovery and Observe env contract.
Nothing here breaks an existing deployment: the legacy `OBSERVE_URL` keeps
working everywhere, and discovery is off until you turn it on.

### Added
- **Sibling identity and discovery.** The image carries
  `LABEL dev.teploy.product=ship`, and `SHIP_DISCOVERY=on` (web) serves
  `GET /.well-known/teploy.json`: `{product, version, instance_id,
  dashboard_url, capabilities}`, mirroring Observe's document. Default off —
  Ship's one web port also carries the internet-facing webhook receivers, so
  the flag is the operator's declaration that the port is private (Observe
  expresses the same default-deny by keeping the route off its ingest
  listener). `instance_id` is generated once and persisted in the store
  (`SHIP_INSTANCE_ID` config key); `dashboard_url` comes only from
  `SHIP_DASHBOARD_URL` / `SHIP_PUBLIC_URL`, never a Host header;
  `capabilities` advertises `dash_intake` only while `SHIP_DASH_INTAKE_SECRET`
  is set. The image also carries its version now (`SHIP_VERSION`, from
  `deploy/build-image.sh`), which `/health` reports instead of a perpetual
  `dev`.
- **Standard Observe env names** (plan 10.3). `OBSERVE_ENDPOINT` +
  `OBSERVE_API_KEY`, or the OTLP spelling (`OTEL_EXPORTER_OTLP_ENDPOINT` with
  `x-api-key` in `OTEL_EXPORTER_OTLP_HEADERS`; honoured only with an Observe
  credential and only for HTTP transports), configure every Observe egress
  and read: run events, selfwatch logs, web error reporting and spans, the
  telemetry evidence leg and incident recovery. `OTEL_SERVICE_NAME` and
  `OTEL_RESOURCE_ATTRIBUTES=service.version=…` carry the self-observation
  identity. `OBSERVE_URL` is deprecated, still works, and warns once per
  process naming the replacement.
- **Service-token `alerts:read`.** `OBSERVE_SERVICE_TOKEN` (an `obs_svc_`
  token) + `OBSERVE_SITE` read `/api/v1/service/sites/{site}/alerts/*` with
  Bearer auth: the Settings connection check upgrades from a bare `/health`
  ping to an end-to-end proof of endpoint, credential, scope and site
  ownership, and the Incidents page shows the site's recent triggered alerts.
  Observe's refusals (401/403/404/429/503) are reported as themselves; a
  refused read never renders as "nothing fired".

### Changed
- `deploy/build-image.sh` passes the version into the image
  (`--build-arg SHIP_VERSION`); a dev build carries the short git revision.

## [0.4.0] - 2026-11-03

Upgrade notes: read `docs/UPGRADING.md` before deploying. The image now
compiles `dist/` and `web/dist/` itself, so there is nothing to build on the
host first. Many feature flags changed default (see Changed); set the flag to
`0`, `false`, `no` or `off` to keep the old behaviour. The regenerated flag
reference is `docs/FLAGS.md`, with the rationale in
`docs/FLAG_AUDIT_2026-10-18.md`.

### Added
- **Generic ACP harness.** One adapter drives any agent that speaks the Agent
  Client Protocol, through an in-sandbox driver (`ship-acp`) with a
  fail-closed permission policy: reads and writes only inside the workspace,
  `allow_always` is never granted. Profiles cover gemini, grok,
  cursor-agent and qwen. It stays opt-in behind `SHIP_ACP_HARNESS`; the
  agent images are an opt-in bake.
- **More external harnesses and per-harness models.** A codex adapter
  (`codex exec --json`) and an OpenCode v2 adapter were added, with
  session-resume steering for opencode and claude-code. `SHIP_HARNESS_MODEL_<ID>`
  overrides the model per harness, and `SHIP_HARNESS_BROWSER` gives every
  external harness a browser.
- **Sealed harness credentials.** Behind `SHIP_HARNESS_CRED=on`, credentials
  for external harnesses are stored sealed per project and profile (needs
  `SHIP_CONFIG_KEY`; storing is refused while sealing is off), and are
  delivered through the exec environment, never argv or workspace files. Run
  enqueue now refuses an external harness whose provider host the model
  routing policy does not allow for the data class.
- **Delegation and delegate targets.** The coordinator gains a `delegate`
  action that runs bounded child runs and feeds their results back as context.
  Children are read-only, open a single parent PR, cap cost at the lesser of
  the per-run cap and the parent's remaining budget, can use a per-child
  model with a data-class gate, and relay needs-input to the parent.
- **Stacked pull requests and run forks.** `SHIP_STACKED_PRS` supports stacked
  PRs with `--onto` rebase after the base merge, with the stack lineage shown
  on the run page and over HTTP. `SHIP_FORK` forks a run to a new branch from
  the recorded push with its own PR.
- **Browser perception: the `look` action.** A text-first browser action
  (`SHIP_LOOK`) with an optional image mode, a baked `ship-browser` helper,
  per-run resource classes so a look run is admitted at its real footprint, and
  screencast recordings (`SHIP_LOOK_RECORD`) that withhold secrets seen on
  screen. Recordings are linked to the run and revision, not attached.
- **Skills registry.** Version-pinned enablement with native progressive
  loading behind `SHIP_SKILLS`, and an import form in the dashboard.
- **MCP client, steering and live view.** The native loop can call MCP servers
  (`SHIP_MCP`), accept two-way steering replies (`SHIP_STEER_REPLY`), and show
  a read-only terminal stream and running diff on the run page
  (`SHIP_LIVE_VIEW`). Run pages also show the follow-up thread with steer and
  ask history (`SHIP_THREAD_VIEW`).
- **Event rules and signed intake.** A rule engine with generic signed intake
  sits in front of `intake.propose`, with vendor webhook adapters. The
  built-in intake sources also run as default rules in shadow mode
  (`SHIP_EVENT_RULES=shadow`); the built-in path always wins and `doctor` gains
  an `event-rules-shadow` check that fails on any divergence.
- **PR watch.** Ship watches its own PRs for conflicts and failing checks with
  bounded polling (`SHIP_PR_WATCH`). Discovery is bounded by PR age and the
  first enable does not adopt history.
- **Reproducing-test gate and incident evidence.** Authorised incident
  remediation can require a reproducing test, and incident evidence now feeds
  diagnosis, with deploy correlation offered as a hypothesis only.
- **Warm follow-ups.** Follow-up runs on a PR thread boot from a snapshot of
  the previous run's workspace (`SHIP_WARM_THREAD`, which needs
  `SHIP_WARM_PARKS`), and merge-parked runs reuse the park's own image.
  Expired or mismatched snapshots fall back to a cold run. Snapshot images are
  swept once their run is terminal.
- **Initial admin bootstrap.** Set `SHIP_BOOTSTRAP_ADMIN_USER` and
  `SHIP_BOOTSTRAP_ADMIN_PASSWORD` (as teploy secrets) and the web process
  creates the first admin at boot, once, never overwriting an existing local
  account. Previously a fresh deployment could only log in with the
  break-glass `SHIP_WEB_TOKEN`.
- **Sandbox user setting.** `teploy-ship project set <repo> --sandbox-user
  root|default` (or `sandbox_user` on Akiroo's project row) opts a project
  into running its sandbox as root.
- **Mobile dashboard and run cards.** The nav collapses behind a Menu button
  below desktop, controls are touch-sized, form tables stack, and run cards
  show each run's repository.
- **Generated flag reference.** `docs/FLAGS.md` is generated from the source
  with a CI drift check, and the claim ledger check now runs in CI.

### Changed
- **Dashboard navigation regrouped from eight tabs to five.** The tabs are now
  Inbox, Runs, Projects, Fleet and Settings.
- **The Attention queue is now the Inbox's "Needs you" section.** `/attention`
  redirects to it.
- **Incidents and Coordinated changes moved under Runs.** They sit beside All
  runs and PR reviews, and their URLs are unchanged.
- **Setup and Workflows are tabs under Projects.** Launch recovery is a tab
  under Fleet.
- **Settings opens on Team & access.** The Overview tab is gone, and
  `?view=overview` still works and lands there. Approval rules and Skills now
  share the Settings header.
- **First-run Inbox.** With no projects, the Inbox shows a single "Connect your
  first repository" step instead of a disabled task form.
- **Run page decision controls.** On a run waiting for a decision, Approve and
  Deny sit directly under the status banner. Cancel run is set apart and no
  longer styled like Deny. "Not recorded" task-state detail and the Fork and
  Stack forms are collapsed by default.
- **Copy and consistency fixes.** Runs table headers and the search
  placeholder were cleaned up, the debug "store:" text was removed from PR
  reviews, and "Policies" links are renamed "Approval rules".
- **Browser sessions slide.** A dashboard login now stays valid for 30 days of
  inactivity and renews on use. Renewal re-checks every revocation rule
  (signature, expiry, the master-credential pin, the SSO window, and that a
  password account still exists with its current role).
- **Flag defaults flipped on.** Twenty-one proven flags are now on when unset,
  including `SHIP_THREAD_VIEW`, `SHIP_LIVE_VIEW`, `SHIP_PR_WATCH`,
  `SHIP_STEER_REPLY`, `SHIP_LOOK`, `SHIP_SKILLS`, `SHIP_DELEGATE`,
  `SHIP_WARM_THREAD`, `SHIP_FORK` and `SHIP_STACKED_PRS`. `0`, `false`, `no`
  and `off` all disable. `SHIP_ACP_HARNESS` stays opt-in.
- **Git credentials default to env delivery.** Tokens no longer appear in argv,
  git config, remote URLs or sandbox files. `SHIP_GIT_CREDENTIAL=argv` opts
  back out.
- **Sandboxes run as a non-root user by default.** The go, node and rust
  images define a `ship` user (uid 1000); use the per-project root opt-in
  where a toolchain needs root. Images also gain poppler-utils and ffmpeg
  (node) and Go 1.27.
- **Provider rate limits park and retry instead of failing the run.** Runs
  sleep with bounded exponential backoff (60s up to 10m steps, 60m total,
  `SHIP_RATE_LIMIT_MAX_WAIT_MIN`) and fail only past the ceiling. A provider
  `Retry-After` is honoured. This was the cause of 34 of 100 SWE-bench Verified
  instances erroring in the 2026-10-19 run.
- **Image builds compile in the image.** `dist/` and `web/dist/` are built from
  the checkout inside the Docker build, so the host build is never shipped and
  `scripts/check-image-sources.mjs` guards against regression. Four earlier
  deploys had shipped stale build output.
- **Akiroo integration.** Project rows carry the environment, evidence targets
  must be repos, project slugs match repo URLs case-insensitively, and the
  address is now `app.akiroo.com`.
- **Deployment store.** The `ship-nucleus` accessory was retired after the
  PostgreSQL move; a pre-migration tarball is the rollback path (see
  `docs/MIGRATE_STORE.md`).

### Fixed
- **Credential-scan hardening (H2).** The scan now judges what actually ships:
  trusted push base, home-directory leak sites, needle sweep including offset
  base64, needle cleanup on every exit, and scan failures held rather than
  refused.
- **ACP and harness secret handling.** The ACP agent runs under a per-exec home
  that is deleted afterwards, path-like fields are gated by the workspace check,
  streamed text is redacted before truncation, and the agent process tree is
  always killed on `maxSteps` or exit.
- **undici and vite advisories.** undici moves to 8.12.3 (four high-severity
  advisories) and the web build's vite to 6.4.5. A zod advisory reachable only
  through Neutron core's unused content collections is recorded as an audit
  exception until Ship moves to Neutron core 0.5 (`AUDIT_OPEN.md`).
- **Dependency advisories.** `source-map-js` (GHSA-68fv-2mgg-jv7q, high) and
  `hono` (GHSA-hxh3-vqpv-xpqv) are overridden to patched versions, which turns
  the CI audit gate green again.
- **Sandbox leaks and placement.** Workspaces are released on every run exit,
  unowned containers are reaped, a sandbox pool placement race is fixed, and
  launches are no longer held on the worker host's load when every sandbox is
  remote.
- **Backups and store probes.** `ship-backup.sh` supports the PostgreSQL store,
  and `doctor` store probes work against it. Shadow write failures are now loud
  and counted, with data-dir probes.
- **Intake and follow-up correctness.** Linear replay is closed, intake dedupes
  by body hash, an unresolved project identity is logged once per task, and
  follow-ups carry a structured digest of the prior run.

## [0.3.0] - 2026-10-15

### Added
- **PostgreSQL as a first-class store: `--store postgres`.** The shared-store
  runtime runs unchanged against real PostgreSQL (the pgvector build of
  postgres 17 in the catalog template): the KV and stream surfaces are backed
  by plain SQL tables (`ship_kv`, `ship_stream`) instead of Nucleus engine
  built-ins, and the code-index uses pgvector (hnsw, cosine operators). The
  nucleus path is untouched. Ships with `scripts/migrate-store.mjs` +
  `docs/MIGRATE_STORE.md`: a rehearsed, count-verified one-shot store
  migration (tables + event streams; KV is TTL-transient by design), used to
  move the reference deployment off Nucleus v1.1.1 on 2026-10-14.
- **S19 tail: `teploy-ship snapshot` and `teploy-ship restore-check`, live
  doctor probes, and doctor + backup receipt in the support bundle.** The
  practiced procedure in `scripts/ship-backup.sh` is now productized where
  that is safe: `snapshot` produces the identical archive shape (tar of the
  nucleus data dir + sha256 sidecar + manifest under
  `$SHIP_BACKUP_DIR/<label>-<date>/`), refuses while any `ship-*` container
  it can see is running — printing the exact coordinated `docker stop` it
  expects — unless the operator attests with `--i-stopped-writers`, never
  overwrites, and never deletes anything except its own partial output after
  a failed production (so a failed tar cannot wedge the label+date slot;
  retention stays the operator's). `restore-check` verifies an archive
  WITHOUT unpacking it: sha256 sidecar in `sha256sum -c` form (the sidecar
  must travel with its archive), full-stream gzip integrity, and the content
  listing, failing on absolute or `..` paths; its verdict is integrity-only
  and names the rehearsal as the restore proof — the unpack and rehearse
  steps stay in the script, deliberately. `doctor` stops reporting blind
  unknowns for the store and clock when `NUCLEUS_URL` is set: read-only
  liveness (`SELECT 1`) and skew against the store's own clock
  (`SELECT now()`), each degrading to unknown rather than guessing, and
  store consistency deliberately not probed at all (read-only, writers may
  run — that proof is a rehearsal). The support bundle (`scriptVersion` 2)
  now carries `doctor.json` and the latest backup manifest — the receipt,
  never the archive — both degrading to note files.

- **The S03 requirements store has its migration, rehearsed on the real
  store's backup (008).** `ship_task_requirements` — the record of which
  statements were ACCEPTED as a task's requirements and which were later
  waived, by whom and why (`src/task-requirements.ts`, drafted in an earlier
  slice) — now has migration `008-ship-task-requirements` in `src/migrations.ts`,
  the same additive new-table convention as 006/007: ledger-recorded on every
  store, guarded by the write-shaped shape probe and the DDL-parity test, and a
  rename-aside rebuild for a shape that has in fact never been released (so the
  limb is unreachable today and nothing is ever copied or dropped). The store
  itself stays deliberately UNWIRED — no route, worker path or UI writes it;
  the `taskRecord()` projection is still read-only and a write path remains
  future work gated on the programme's S03 rollout list. The migration was
  rehearsed on a restored copy of the production store (verified
  `pre-80c9187-shadow-deploy-2026-10-04` backup, isolated throwaway engine,
  live containers untouched): additive-only across 45 tables / 4223 rows (only
  `ship_migrations` moved, 7→8), replay a no-op, and the store's primary-key
  and conditional-update semantics (idempotent add, conflict refusal,
  exactly-once waiver) verified on the real engine rather than the unit-test
  fake. Driver: `scripts/check-task-requirements-migration.mjs`
  (`SHIP_ISOLATED_CHECK=1` + `NUCLEUS_URL`, the check-intake-concurrency
  isolation contract); receipt:
  `evals/receipts/2026-10-04-s03-requirements-migration.json`.
- **The takeover panel has a BROWSER tab (S12's last surface).** While a
  lease is held, the operator drives a real headless Chromium running inside
  the sandbox — the same one the visual and flow rungs use (the node and go
  images ship it; the rust image does not and the tab says so) — rendered in
  the dashboard as a screenshot per action. Honest about what it is:
  screenshot-driven, not video — every navigate/click/type/key/scroll/
  viewport action re-loads the page at the recorded URL and returns one
  bounded image (~300 KB cap; JPEG when a PNG would exceed it). The driver
  (`src/takeover-browser.ts`) is written through the lease as a heredoc and
  runs one process per action under `execAs`, because the lease exec surface
  has no persistent stdio session and a background daemon would escape the
  fence's accounting; continuity comes from an ephemeral profile
  (`.ship/browser-profile`, excluded from the repository like `.ship/flow-out`)
  that carries cookies and storage across actions and is wiped on close and
  handback — no credential persistence, by design. The URL bar accepts
  http(s) only (`file:`, `about:`, `data:` refused with a reason); a `/path`
  resolves against the current page client-side. Egress is whatever the
  sandbox's network tier allows — on `none`, in-sandbox services only, which
  is the app-under-test case. Every action renews the lease, is recorded in
  the session record like console commands, and a lapsed lease records the
  honest disposition (profile left to the container's teardown). Unit tests
  assert against a fake driver over the same stdio protocol;
  `scripts/takeover-browser-live-proof.mjs` is the orchestrator's
  live-chromium proof.
- **A run shows what it is doing while it does it.** The event log records a
  step when it ends, so between steps the run page showed nothing — minutes
  under a thinking model, and up to thirty minutes for an external harness,
  whose whole attempt is one exec. `src/live.ts` is the side channel: one row
  per run, overwritten in place, written from INSIDE the executing step
  (`turn-N-think`, `turn-N-exec`, `harness-run`) so a replay, which returns the
  recorded result without running the body, never writes a stale line. The
  sandbox provider gains `execStream` over the daemon's SSE exec, and the
  external adapters read claude's `stream-json` / opencode's JSON line by line
  as it arrives — turn count and last tool call, live. The run page's **Now**
  card shows the phase, the elapsed time in it, the run's total elapsed, and
  `typically N min on this repo` from the median of earlier completed runs
  (`web/src/lib/expect.ts`). The change poller watches the live rows. Nothing
  here is evidence and nothing is in the log. Reported upstream: the SDK's
  `ExecOptions` wants an `onChunk`.
- **The agent can ask.** A ```ask action (offered when the run input carries
  `ask`, which every newly-enqueued run now does) parks the run on
  `turn-N-ask` the way an approval-required action parks on its decision —
  snapshot, `waitForEvent`, restore — and the answer lands as the next
  observation. Answer from the run page (an answer box; the steer grant, since
  a reply authorises nothing), `teploy-ship answer <run> "<text>"`, the decide
  API (`answer`, or `reason` on an approval), or Akiroo's approvals queue,
  where the webhook's new `question` field puts the question in the card and
  approving with a reason IS the reply. A denial or an empty answer tells the
  agent to decide for itself. The prompt sets the bar deliberately high. The
  live loop (`teploy-ship run`) has no park and feeds the block back as
  unavailable. Fence: three new entries admitted by `ask`.
- **The transcript is cut at the first action block** (`transcriptTurn`,
  actions.ts), in both loops. GLM 5.3 keeps writing after its block — the
  observation it EXPECTS, in the exact `[exit 0] stdout:` shape the real one
  arrives in — and with that fiction left in the transcript beside the real
  observation the next turn reasons about which to believe. Live on
  2026-09-15 (run-a3d15f43): thirty-plus turns re-verifying a finished change
  against "resets" that were its own invented output, until a steer note
  ended it. Pure, so replay trims identically; the prompt now also says the
  turn ends at the closing fence.
- **Stuck detection is on by default for enqueued runs** (`recovery`
  materialised with its thresholds at enqueue; `SHIP_RECOVERY=0` turns it off
  for a deployment, `recovery: false` for one run). It had been opt-in on the
  product path while the live loop had it unconditionally — the same run
  above had nothing to stop it at turn 10, 20 or 30. The benchmark's product
  arm follows.
- **`SHIP_MAX_OUTPUT_TOKENS`, default 16384.** The adapter's 4096 was hit on
  every long deployed run measured on 2026-09-15 — GLM 5.3's always-on thinking
  counts against it on z.ai's Anthropic route — and a cap hit cuts the action
  block. Both loops read it; no recorded step changes.

### Fixed
- **A warm-volume run no longer loses its workspace at a park.** Every park
  (plan, ask, approval, merge) snapshotted the container and restored from
  the snapshot after the decision; the daemon's snapshot is a `docker
  commit`, which skips volumes, so on a warm run the restored container's
  /work was empty — the agent then worked in a tree with no repository and
  the publish gate failed with `not a git repository` (run-2aab445b,
  2026-09-15; teploy-sandbox #1, filed 2026-09-07 off the same fault at a
  merge park). Until the daemon snapshots the volume, a warm run parks by
  keeping its container and re-attaching after the decision — survivable now
  that the deployment asks for a 24-hour TTL. Decided off the recorded input
  (`warm`), so replay agrees.

### Changed
- `docs/DEPLOY.md`: `SHIP_SANDBOX_TTL_SEC` must be sized for the longest run
  allowed, not the typical one. Three of the six most recent runs on the
  reference deployment died at 80–160 turns under a 3-hour TTL with `the
  sandbox this run recorded … is no longer available`; the deployment now
  asks for the daemon maximum (24 h).
- `docs/MODELS.md` §2a: what "thinking" means on GLM 5.3 (always on, effort
  max by default) and that the product path's binding constraint was the
  output ceiling, not the thinking budget.
- **Three sandbox network tiers, a per-repo egress allowlist, and a default that
  is not "broken".** `sandboxNetwork` carried `none | egress`; it now carries
  `none | allowlist | open` (`egress` is still accepted everywhere and is still
  what goes on the wire for the middle tier, so a daemon that has not been
  upgraded keeps working), and a project record carries `sandboxEgressAllow` —
  extra `host` / `.suffix` / `host:port` entries unioned with the daemon's
  built-in registries. Both are materialised into the run input at enqueue, like
  every other per-repo setting, so a replay boots the container the log was
  written under.
  - **Unset now means `allowlist`, not the daemon's `none`.** A sandbox with no
    network cannot `git clone`, and the clone happens *inside* the container, so
    a fresh install where nobody set `SHIP_SANDBOX_NETWORK` could run no repo
    task at all — it looked broken rather than closed, and the remedy an
    operator reaches for in that state is the largest one in range. `open` was
    the other candidate and is the wrong one: it would widen a security boundary
    by omission on a box whose operator never decided anything.
  - **A project in Ruby, Java, PHP, .NET or Elixir no longer needs a systemd
    edit.** `teploy-ship project set <repo> --egress-allow rubygems.org,.hex.pm`
    (or the Projects page) opens those hosts for that repo's runs only;
    `SBX_EGRESS_ALLOW` on the daemon still exists and still widens the boundary
    for every project sharing the host.
  - **An externally-sourced task is never run on `open`.** A task that arrived
    through a webhook, an issue body or a chat message is downgraded to
    `allowlist` whatever the project record says — enforced in
    `sandboxOverridesOf`, the single funnel every workspace creation goes
    through, so it also covers a run enqueued by an older binary and a run that
    parks and restores. The declared tier stays in the log, and the run page and
    `teploy-ship explain` both report that the downgrade happened. This is the
    isolated-executor rule applied to the network: the agent writes the
    commands, a stranger wrote the prompt.
  - **An egress refusal is legible.** The turn's row on the run timeline reads
    `network blocked: <host>` with the remedy beside it, `explain` leads with it
    instead of with "ran out of turns", and the agent's own observation is
    annotated so it stops retrying a wall — a blocked host and a broken build
    were previously indistinguishable in raw output, so the loop treated a
    policy decision as flakiness and paid for it in turns. Detection is
    deliberately narrow: `Could not resolve host`, `Network is unreachable` and
    a bare 403 do NOT match, because a false positive tells the agent to abandon
    a command that would have worked.
  - `docs/DEPLOY.md` now states what the allowlist tier genuinely **cannot** do
    rather than what is merely unconfigured: the boundary is injected as
    `HTTP_PROXY`/`HTTPS_PROXY` over a bridge with no default route, so SSH git
    remotes and `git://` have nothing to dial and no allowlist entry can fix
    them, and only ports 80/443 are admitted unless an entry names a port.
  - `trust` is now recorded on the run input whenever the caller states it, not
    only on repo runs. An issue or chat task with no repository recorded none,
    which left both this rule and the existing isolated-executor refusal blind
    to exactly the tasks they exist for.

### Added
- **`teploy-ship join <controller-url>` — one command that ends with a box
  taking work, or with a sentence saying why it cannot (B3).** Adding a second
  worker meant reproducing a configuration by hand and finding out whether it
  was right when the first run failed. `join` reads a secrets bundle
  (`install.sh --export-secrets`), plans the worker's environment, and then
  **verifies every dependency before writing anything**: the controller's
  `/health`, that the controller *accepts* the token, a real connection and
  round trip to Nucleus, `/health` + token on **every** daemon in
  `SHIP_SANDBOX_URL`, the forge authenticating the deploy token it will actually
  present, the model route, and the forge co-location gate. On success it writes
  `~/.config/teploy-ship/worker.env` (mode 0600) and either starts the worker
  (`--start`) or prints the systemd unit.
  - **It never transports credentials.** MASTER_PLAN B3's `--token` shape reads
    as "present a token, receive the configuration" — but that configuration is
    the Nucleus URL, the forge token, the GitHub PAT and the gateway key, and an
    endpoint that emits them to a bearer token is the most valuable endpoint in
    the system. What such an endpoint would need (admin-minted, single-use
    redeemed atomically, minutes-long TTL, bound and audited) and what a stolen
    token would get you (everything Ship can do to your code) are written out as
    the `PRE-DECIDED` block at the top of `src/join.ts`, along with the reversal
    condition. The controller URL and token are used to **prove**, not to fetch:
    a wrong controller or a typo'd token fails in this command instead of on the
    Fleet page, and a stolen join token gets exactly what a stolen
    `SHIP_WEB_TOKEN` already got you.
  - **Every check runs, even after one fails.** One round trip listing all four
    problems is one fix cycle. Nothing is written and no worker is started
    unless every check passed — the value of the command is that it never leaves
    a box half-joined and looking fine. Warnings (no sandbox, empty allowlist)
    never block.
  - Per-install secrets (`SHIP_SESSION_SECRET`, `SHIP_WEBHOOK_SECRET`,
    `SHIP_WEB_TOKEN`, the Slack and Linear signing secrets) are dropped on the
    way in rather than shared between hosts, matching what `install.sh` already
    refuses to copy. Everything credential-shaped is redacted where join prints
    its plan back, by suffix match rather than by a list, so a secret added next
    month is redacted without anyone remembering.
  - `--sandbox` **appends** to `SHIP_SANDBOX_URL` (deduped) rather than
    replacing it, which is the whole of "add a sandbox host" under B2's pool.
  - Proved live 2026-08-26 on deploy-test: a second worker joined and the
    controller's `/health` reported `worker: "ok (2)"`. Run from a laptop
    against the same controller, it named the three real blockers to a second
    box in one pass — `NUCLEUS_URL` and `AI_GATEWAY_URL` are docker network
    aliases, and `SHIP_SANDBOX_URL` is a bridge-local address.
- **`install.sh --export-secrets` writes a complete worker environment**, not
  just the secret store. `teploy secret list` holds credentials only, so
  `NUCLEUS_URL`, `AI_GATEWAY_URL`, `SHIP_MODEL` and `SHIP_REPO_ALLOWLIST` — all
  of which live in `teploy.yml`'s env block — were absent, and a bundle of
  secrets alone was never a startable configuration. The non-secret half is now
  read back off the running worker container, which is also the only copy that
  reflects what the box is actually running.

### Fixed
- **The forge co-location gate was inert on the real deployment (B4).** It has a
  fourth check that asks, from inside a sandbox, whether the forge answers on
  the sandbox host's own address — and that check could never answer. Measured,
  not reasoned about: an egress sandbox network is docker-`internal`
  (`docker network inspect teploy-sbx-egress` → `"Internal": true`), so a run
  container has **no default route at all** and the probe returned `NOGW` every
  time; from that network even the sandbox daemon's own listening port is
  dropped. There is no sandbox-side fix — the isolation that makes the sandbox
  safe is what blinds the probe.
  - New check 3 asks the same question from the **worker's own container**,
    whose default gateway is the docker bridge on its host — on deploy-test
    `SHIP_SANDBOX_URL=http://172.18.0.1:7439` *is* the worker's default gateway,
    so it is the same host. `/proc/net/route` is parsed in-process (the worker
    image is `node:22` and has neither `ip` nor `route`) and one `net.connect`
    asks whether the forge's port answers there. No sandbox, no container, no
    startup cost.
  - Proved both ways 2026-08-26 through the production `worker.ts` call site,
    with **no change to `worker.ts`**: on infra-home (which runs Forgejo) the
    worker now refuses, naming gateway `172.18.0.1` and port `49152`; on
    deploy-test it starts, and the "could not determine" line it used to print
    on every start is gone. Before this, on infra-home the gate reported "no
    sandbox is configured" and the worker started.
  - A connect **timeout counts as "not co-located"**, deliberately: a
    co-located forge's port answers from the host's own bridge in every shape
    Ship supports, and a gate whose normal output is a warning is a gate people
    stop reading. The reversal condition is written at the call site.
  - Check 3 is **not** asked for a public forge on port 80/443 — found by
    running `join` for real, not by reasoning. With `https://github.com` in the
    allowlist the question becomes "does anything answer on 443 on my default
    gateway", which on a bare-metal worker is a home router's admin UI. A
    self-hosted forge is still asked about on any port, and a public-address
    forge on a non-standard port still is too.
- **`/hooks/observe` — an Observe alert becomes an incident proposal (P1-5 /
  L4).** Ship had no way in from its own telemetry: Observe could see a service
  breaking and Ship could fix it, and nothing connected the two. A firing alert
  now arrives signed (`SHIP_OBSERVE_SIGNING_SECRET`, verified against
  `X-Observe-Signature` — hex HMAC-SHA256 over `"<unix-seconds>.<body>"` — with
  a freshness window on the signed `X-Observe-Timestamp`, default 300s) and
  becomes a `source: "observe"`, `kind: "incident"` task keyed
  `observe:<alert_id>`.
  - **The repository is a reverse lookup, not a payload field.** An alert names
    a service; it never names a repo. `repoForObserveService`
    (`src/evidence.ts`) reads the `observeService` correspondence backwards off
    the evidence store — a free function over `list()`, not a method, because
    `ProjectEvidenceStore` implements the same interface as a view over project
    records — and the receiver resolves the slug's clone URL from the project.
    An ambiguous service (two repos claiming it) binds NOTHING: a proposal a
    human binds in the inbox beats an incident opened against a repository that
    is not the one that broke.
  - **The mapping is a pure builder** (`incidentTaskFromObserveAlert`,
    `src/intake-sources.ts`), like every other intake source, so the part that
    decides what the agent reads is the part under test. Alert fields are
    flattened to one line before they reach the detail — the detail becomes the
    run's task text and a newline in an attacker-chosen rule name would
    otherwise forge a section inside the `frameUntrusted` wrapper.
  - **Policy stays `propose`.** An incident is not something to run unattended;
    the worker only auto-launches a source explicitly set to `auto`.
  - **Honest about a thin payload.** Observe's alert webhook carries no error
    fingerprint, no first/last-seen window, no sample stack and no service name
    — its alerts are threshold breaches on four site-wide metrics, and the
    fingerprint/first-seen/stack fields live on the error-issue subsystem that
    alert evaluation never reads. The builder accepts those fields optionally
    and renders them when present; when they are absent the detail SAYS so
    rather than letting the agent hunt for a stack it was never given.
  - Observe side (`teploy-observe`): the alert payload gained `rule_id` (the
    stable identity behind a per-cooldown `alert_id`), every delivery now
    carries an `X-Observe-Delivery` id so a receiver can dedupe a resend
    without hashing the body, and `internal/platform/webhooks_test.go` covers
    the signing scheme, the headers and the wire shape — that file had no test
    at all, for a contract another service verifies byte for byte.
- **The Bulletin: a public board whose pinned notes Ship picks up (L6 / D6).**
  `/bulletin/<slug>` is a page anyone can reach and anyone can write to — no
  account, no JavaScript required, every action a plain form POST. A note is
  pinned, voted for, and (on a board set to `auto`) promoted into an intake
  proposal by `POST /api/bulletin/sweep`; the note's public label moves Pinned →
  Picked up → Fix open as the task and its run move. `docs/bulletin.md` is the
  trust model and the operator's guide; `/bulletin-admin` (Projects → Bulletin)
  is where boards are configured and flagged notes are read.
  - **It is an untrusted input surface, and every automatic behaviour is off by
    default.** A note becomes a PROPOSAL, never a run — the `bulletin` intake
    source starts at `propose` like every other source, so a public board and an
    unattended run are two switches, not one. The repository is named by the
    BOARD and re-checked against the allowlist at `trust: "external"`
    (`proposeExternal`), so a poster cannot choose one. The text is carried
    verbatim and framed as `<untrusted-content>` at the agent boundary, exactly
    like an issue body, and `screenUntrusted` flags are recorded ON THE NOTE at
    pin time — so an injection attempt is visible to the operator whether or not
    it is ever promoted.
  - **A board cannot be set to `auto` while the change-class gate (L3) is off**,
    and cannot point at a repository with auto-merge (L5) on. Both are refused at
    save time AND re-asserted at send time, because the two settings live in
    different stores and either can move without the other knowing. That gate is
    the whole dependency of this item: with it on, a public note can only ever
    produce a `trivial`/`normal` change unattended, and anything `serious` parks
    for a human.
  - Volume bounds: a vote threshold (default 3), `bug` only by default, a
    per-board daily cap on auto sends (default 5) so a vote brigade cannot drain
    the budget, an in-process rate limit on pinning, similar-title dedupe that
    counts a re-post as a vote for the note it duplicates, and a staff `Decline`
    that blocks lookalike titles for 30 days.
  - Nothing internal reaches the public page: no run ids, no logs, no repository
    name, no failure states, and no email addresses (an address given for
    updates is stored, never rendered, and stripped by `redactPost`). The public
    status vocabulary is four words wide on purpose — `Picked up` deliberately
    covers a parked or failed run, because a page that distinguished them would
    be telling strangers how Ship is doing.
  - The sweep is an API route rather than a worker tick only because
    `src/worker.ts` belonged to another lane while this landed;
    `docs/bulletin.md` carries the exact patch that makes it resident, along
    with the one-line `changeClassRequired(task.source)` patch that makes the
    class gate per-source instead of deployment-wide.
- **Auto-merge for `trivial` changes, per repo, off by default (L5 / D5).** A
  run whose change classified `trivial` can now squash-merge its own pull
  request. FOUR conditions have to hold at the merge point, and the run records
  which of them did: the change classified `trivial`; the suite **passed** (not
  "ran" — a `disabled` outcome means nobody configured a suite, and merging on a
  test run that never happened is exactly the failure the gate exists for); the
  pull request opened **non-draft** (a draft is the run saying a person should
  look); and telemetry did not get worse. Three more are already settled before
  the run starts, because they are baked into the run input at enqueue: the
  repo's project record says `autoMerge`, the change-class gate is on (`trivial`
  is the whole authority for merging without a human, so without a verdict there
  is nothing to merge on), and the run is not a scan.
  - `mergePullRequest` (`src/git.ts`) is the one new forge call: `PUT
    …/pulls/{n}/merge` with `merge_method` on GitHub, `POST` with `Do` on
    Forgejo, squash on both. **It never throws.** The pull request is the
    deliverable and the merge is a convenience on top of it, so a forge that
    refuses leaves the PR open and the run `completed`, with the status and
    reason on the timeline. It is also never retried: a timeout after the forge
    merged, retried, comes back 405 "already merged" and would record a failure
    for a merge that happened.
  - The `auto-merge` step is recorded whenever the flag is on, refusals
    included, so the timeline answers the question a reader of an unattended
    merge actually has — not "did it merge" but "why was it allowed to".
  - `SHIP_AUTO_MERGE=0` is a deployment-wide kill switch; the per-repo switch is
    the Projects page (it needs the same `auto` grant as setting a source to
    auto). Turn it on per repo only after that repo's `change-class` steps have
    been read for a while: the 2026-08-26 sweep's one bad run was confident,
    sourced-looking and false, which is the failure a merge gate has to catch.
- **Auto-rollback, observable first (P1-4 / L4).** After `preview-deploy` and
  `telemetry-check`, a `rollback` step judges the measured before/after and
  records what should happen. Two conditions, not one: the service must have got
  worse **and** this run must actually have deployed something — a repo whose
  p95 moved while Ship only opened a pull request is watching somebody else's
  deploy, which is the same false attribution that cost the telemetry leg a live
  run on 2026-08-21.
  - `telemetryRegression` (`src/observe.ts`) is the judgement, and only a
    `compared` verdict can be one: `insufficient`, `unavailable` and `disabled`
    all answer no, because a rollback is destructive and "we could not measure
    it" is not evidence for taking one. Error rate is judged on an absolute
    delta (a point of extra errors is a point of extra errors at any scale) and
    p95 on a ratio **with** an absolute floor, so a fast service's 4ms → 6ms
    jitter is not a 50% latency regression. Defaults: 1 percentage point, or
    1.25x and at least 100ms.
  - **The default outcome is a sentence, not an action.** A repo gets
    `would-roll-back` with the numbers unless its project record carries
    `autoDeploy`, in which case the run calls `rollbackDeploy`
    (`teploy rollback` in the worker's own working copy — never in the agent's
    sandbox, which must not hold deploy credentials). Nothing in this system has
    ever been rolled back by a machine, so there is no distribution behind those
    thresholds yet; these recorded steps are how one gets collected before
    anything destructive runs on them.
  - The watch is on wherever preview and telemetry both are (`SHIP_ROLLBACK=0`
    turns it off) — it is a pure judgement over two verdicts that were going to
    be recorded anyway, so watching costs nothing.
- **`mode: "scan"` — read-only audit runs that produce findings instead of pull
  requests (L2 / D3).** The prompt-only scan MVP was structurally broken and its
  cron was switched off: it asked the agent to write
  `.teploy-agent/findings.json`, which is the one path in the workspace that
  cannot hold a deliverable — `validateActionPath` refuses it
  (`src/actions.ts:65`), `setupRepo` git-excludes it (`src/git.ts:141`) and the
  publish screen lists it as never-publishable (`src/publish-policy.ts:62`). All
  seven nightly scans on 2026-08-26 produced zero findings and five of them
  pushed code they had been asked in prose not to push. Three things changed.
  - **Publishing is disabled in the executor, not requested in the prompt.**
    `publishIfRepoRun` returns on the first line for a scan, so no push, no pull
    request, no forge call, and no test or change-class step runs. ```edit and
    ```create are refused by the loop before they reach the sandbox, with an
    observation telling the agent to record the change as a finding's `fix`
    instead. A prompt is a request a model drops at turn 30; a mode is not.
  - **Findings are run data, not a repo path.** The agent emits them in its
    ```finish block; a `scan-findings` step parses and validates them and they
    ride on the run's output, so they are readable from the run page, from
    `GET /api/runs/:id/findings`, and from the event log — with no file anywhere
    that could be refused, excluded, parked on, or accidentally pushed. A finish
    carrying no array is sent back to work twice before the run is allowed to
    end; an explicit `[]` is accepted as the real answer it is. `POST
    /api/runs/scan` starts one (the nightly cron's front door).
- **The daily spend cap is enforced on `enqueue`, not only at intake.** It used
  to be checked in `sweepIntake` against an intake TASK (`src/worker.ts:282`);
  `enqueueRun` creates a run directly and never makes one, so the CLI, the
  dashboard and any cron calling them were outside the cap entirely. That is how
  one night of scans spent $24.15 against a $10/day budget. `enqueueRun` now
  reserves and checks before the run's first event is written — a refusal means
  the run does not exist rather than existing and never being runnable — and the
  intake sweep is not double-counted, because its reservation is already held
  under the same run id. `reserve()` is idempotent by id in both spend stores.

### Fixed
- **An operator-declared `SHIP_MODEL_PRICING` override never applied to a
  prefixed model id — the documented form.** Overrides were stored under the
  key exactly as written but looked up under the prefix-stripped key, so
  `{"zai/glm-5.3":{...}}` (the shape of the docstring's own example) matched
  nothing and fell through to `UNKNOWN_MODEL_PRICING`: the most expensive
  entry in the table on every axis. A deployment declaring $1/$3.20 per 1M
  was charged $10/$50 — 10x on input, 15.6x on output — across every run.
  Not a cosmetic figure: the daily spend cap enforces against it, so runs
  were refused for exceeding a budget nothing had consumed. `pricingFor` now
  matches the full id first, then the bare id, so both forms work and a
  provider-specific rate still beats a bare one.

### Added
- **Ship is installable by someone who is not its author (B5).** Four things
  that only existed on one box now exist in this repo.
  - **The sandbox images are here**, in `images/`, with a build script and
    every version pinned in `images/versions.json` (bases by digest, harness
    binaries by exact npm version). They were hand-built from Dockerfiles that
    lived only in `~` on the dev box; if that box had died, Ship could not
    have run. `images/build.sh` produces `ship-sandbox-go:<tag>`,
    `ship-sandbox-node:<tag>`, and the `ship-sandbox-harness:<tag>` alias that
    deployed workers already name. **Go is pinned to 1.25, not 1.24** — three
    repos need 1.25 and on a 1.24 sandbox every Go pull request arrived marked
    `tests: failed`; a test now fails if anyone pins it back.
  - **Harnesses are declared, then baked.** A project record carries a
    `harness` field (Projects page, `src/projects.ts`), and
    `images/build.sh --harness <id>` bakes that binary in at a pinned version.
    Nothing installs a harness at run time, deliberately: that needs the
    sandbox egress default-deny exists to close, and a binary that drifts under
    a running worker breaks replay, because `selectAdapter` refuses to replay a
    run under a version its log did not record. A run whose harness is missing
    from its image now says which command builds one.
  - **`./install.sh`: a clean VM to a working Ship in one command.** Provisions
    the server, generates the secrets that should never be shared between
    installs, asks for the two only a human can supply, builds the sandbox
    images on the server, deploys. It also makes secrets portable off a single
    box for the first time — `--export-secrets` reads them back out of teploy's
    server-side age store, which is the concrete reason a second host had never
    existed.
  - **The test command is detected from the repo**, so no repo owes Ship an
    `evidence set` before its first pull request carries a suite result.
    package.json `scripts.test` (with the install a fresh clone needs), a
    Makefile `test:` target, `go.mod`, `Cargo.toml`, pytest config — read from
    the forge **at enqueue**, because evidence is materialised into the run
    input and a replay must run the command its log was written under. An
    explicit per-repo entry still wins; `SHIP_TEST_COMMAND` drops to last
    resort. `SHIP_TEST_DETECT=0` turns it off.
- **Akiroo hop (L1): Ship pulls work from an Akiroo workspace.** Set
  `AKIROO_URL` + `AKIROO_PULL_TOKEN` on the worker and a "Send to Ship" on
  an Akiroo work item becomes a `ship`-labelled Forgejo/GitHub issue and an
  intake proposal, and an approval on a parked run travels back the same
  way. The direction is the feature: Ship needs only outbound HTTPS — no
  port, no tunnel, no public URL — and Akiroo never holds a forge token.
  Rows are claimed in the delivery log before being handled and acked
  regardless, so a re-delivered batch cannot open a second issue and one bad
  row cannot wedge the queue. See `docs/DEPLOY.md`, "Connecting Ship to
  Akiroo".
- `origin {source, dedupe_key, work_item_ref}` on the outbound run-event
  payload (`RunWebhookPayload`), so a consumer can tie a run back to the work
  item it came from. Ship also stamps `Akiroo: <ref>` into the issue body,
  which reaches the same consumer through the run's task text.
- **Pull request reviews close the loop.** Only `issue_comment` was handled, so
  "Request changes" with five inline comments produced *nothing at all* —
  `pull_request_review` and `pull_request_review_comment` fell out of both
  receivers' catch-all. Both events are now mapped, on GitHub and on
  Forgejo/Gitea. Three things came with that:
  - **Ship's own PRs are followable without a human labelling them.** The gate
    was a `ship` label on the PR and nothing in Ship ever applied one, so the
    follow-up loop was dead on exactly the pull requests Ship opens. A head
    branch named `ship/…` **in the base repository** now satisfies it too. The
    same-repository half is load-bearing: anyone can open a fork PR from a
    branch called `ship/x`, and the gate exists so that a commenter cannot
    drive an agent run holding the git token from their own comment text.
  - **The task carries the location, not just the complaint.** File, line, diff
    side and the anchoring diff hunk travel with an inline comment; previously
    only the comment body did, so the agent was told "this is wrong" with no
    idea where.
  - **A batched review is one run, not N+1.** A review with three inline
    comments is four webhook deliveries; they now share one dedupe key (the
    review id, or the PR head SHA on Forgejo, which sends no review id), so
    they collapse into a single task, a single agent run and a single push.
    `listPrReviewComments` reads the whole review back off either forge, since
    coalescing means the later deliveries' bodies are dropped at intake.
- **`SHIP_QUOTA_MODEL_PREFIXES`: models billed as a flat plan, not per
  token.** The external-harness path already recorded a claude-code run on an
  OAuth token as `priced: false` — counted, not priced — but the native loop
  had no equivalent, so a run against a coding-plan endpoint was assigned a
  per-token dollar figure nobody was billed. Declared prefixes now cost 0,
  the way local inference already does. Opt-in with no default on purpose:
  guessing "free" removes the spend cap silently, while guessing "priced"
  only refuses work early.

## [0.2.1] - 2026-08-26

### Changed
- **A sandboxed run no longer parks on every ordinary verification step.**
  `defaultApprovalPolicy` is written for the LocalExecutor, where `rm -rf`
  and `curl` really do reach the operator's machine; it was being applied
  unchanged inside disposable sandboxes. Measured over the L0 round-2 batch,
  that cost twelve runs thirty-two approval parks — and all thirty-two were
  approved, because all thirty-two were the same thing: copy the tree to
  `/tmp`, run the suite, fetch a module from an already-allowlisted proxy.
  Unattended the batch simply stopped, taking its completion rate from 89%
  to 33%. New `sandboxApprovalPolicy` gates only what outlives the container
  (`git push`, `npm`/`pnpm`/`yarn`/`bun`/`cargo`/`poetry` publish, `twine
  upload`, `gh release|pr create`, `docker push`) and lets the sandbox
  boundary contain the rest. `resolveApprovalPolicy` picks it for durable
  runs that have a sandbox; a run without one is unchanged, since there is
  no boundary to lean on. `SHIP_SANDBOX_APPROVAL=strict|auto|boundary`
  overrides, and an unrecognised value falls back to the default rather than
  silently disabling the gate.

### Fixed — what the first real-backlog batch found (L0, 2026-08-26)
- **The worker never read `SHIP_MODEL`.** `worker`, `run`, `enqueue`, `fix`
  and `eval` resolved `--model` > config file > `anthropic/claude-sonnet-5`;
  only the web process looked at the environment, so a teploy-deployed
  worker (no config file) ran every intake task on the default whatever
  `teploy.yml` said — eleven runs recorded Sonnet under
  `SHIP_MODEL=zai/glm-5.3`. All six surfaces now go through
  `resolveModelId` (`src/model-id.ts`): flag > `SHIP_MODEL` > config >
  default, with a test.
- **…and once it did, `zai/glm-5.3` 404'd.** Ship spoke every non-`anthropic/`
  id over the OpenAI wire, but the gateway's z.ai coding-plan builtin is
  Anthropic-wire only. `usesAnthropicWire` (`src/model-id.ts`) now routes
  `anthropic/`, `zai/` and `zai-coding-plan/` over `/v1/messages`;
  `SHIP_ANTHROPIC_WIRE_PREFIXES` overrides the list for other gateways.
- **Runs on large repositories died at the sandbox reaper before their first
  command.** Ship never asked the daemon for a TTL, so every container got
  its 30-minute default, while the `repo-index` step waited on a 1 GB
  ollama answering one embedding at a time — four runs were reaped mid-index
  and failed as `turn-0-exec: run not found`. Two changes: the worker now
  requests `SHIP_SANDBOX_TTL_SEC` (default 7200, floor 600) on every
  sandbox, and the index refresh is bounded by `SHIP_INDEX_TIMEOUT_MS`
  (default 120000): it stops between files and batches once the deadline
  passes, keeps what it committed, no single embedding call may outlive
  the budget, and the recorded step says `stopped at the 120s index cap`.
  PRE-DECIDED: a time cap over a "skip when slow" probe — a probe measures
  one call, and the failure mode was a slow *endpoint*, not a dead one.
- **Store writes failing under load wedged meta, settle and `approve`.**
  With four sandboxes plus CLI traffic on the 4-connection pool, pg-pool
  rejected with `TypeError: Cannot read properties of undefined (reading
  'name')` — its `promisify` catch calls `Error.captureStackTrace` on a
  rejection value that was not an Error, masking the real reason
  (pg-pool@3.14.0 `index.js:45`; seen alongside Nucleus catalog write
  failures). Eight of nine runs kept `queued` meta, one settle lost its
  cost, and a parked run could not be approved ("no longer waiting"). Every
  statement now goes through one path that retries a non-database
  rejection once on a freshly checked-out client and destroys that client
  if it fails again (`src/nucleus-pgwire.ts`, injectable pool, five tests).
  Genuine database errors (SQLSTATE) are never retried. The root cause —
  what rejects with a non-Error under contention — is recorded there for a
  proper fix; the pool size and acquire timeout are unchanged.

### Changed — nav compression (C4, 2026-08-25)
- The header is five links — Inbox · Runs · Projects · Fleet · Settings — plus
  an avatar menu (Account, Sign out; new `POST /logout`). The other pages are
  sub-views switched by a link row under the title, driven by `?view=`:
  Runs → Reviews; Projects → Repos, Sources, Knowledge; Fleet → Workers,
  Spend; Settings → Governance, Team, System. Every old path still resolves:
  `/reviews`, `/sources`, `/knowledge`, `/spend` 302 to their new location
  (query preserved). `/policies` keeps its own path on purpose — its RBAC
  exemption is path-based, so a named viewer holding the `policies` grant
  must still reach it — and renders as the Governance sub-view of Settings.
  `/projects` joins the authority-governed paths (its edits check the
  `policies` grant in the route); Knowledge notes under it keep their editor
  rule in-route. One shared `redirect()` in `web/src/lib/http.server.ts`.
  Screenshot: `docs/images/nav-c4.png` (the dashboard has one theme).

### Added — load-aware admission (C2, 2026-08-25)
- The worker no longer fills the ceiling on a box that has no room: below
  `SHIP_MIN_FREE_MB` (default 600, measured `MemAvailable`) or above
  `SHIP_MAX_LOAD_PER_CPU` (default 1.5) a due run waits exactly as it does at
  the ceiling, the reason is logged once a minute, and the heartbeat carries
  `freeMemMB`, `load1`, `cpus` and `held` so the Fleet page says "held:
  memory" / "held: load". Removing the pressure resumes launches on the next
  pass, no restart. Sandbox CPU / memory limits come from the repo's project
  record (default 1 CPU / 1 GB, the daemon's).

### Added — Projects (C1, 2026-08-25)
- One record per repository (`src/projects.ts`; `projects.json` / `ship_projects`):
  clone URL, sandbox image / network / limits, intake policy and budget, test
  command, Observe service. Adding a project ALLOWS its repo — the effective
  allowlist is `SHIP_REPO_ALLOWLIST` (the floor) plus every project's clone URL,
  by exact repo. Its sandbox image, network and limits are materialised into
  the run input at enqueue and override the worker's `SHIP_SANDBOX_IMAGE` for
  that repo's runs, so a Go repo and a pnpm repo share one worker. A project's
  `sourcePolicy` (ignore / propose / auto) and daily budget override the
  source's for that repo's tasks in the intake sweep.
- Evidence is now a view of projects: `teploy-ship evidence set|list|remove`
  and `enqueueRun` are unchanged; existing `ship_evidence` rows are read
  through, and every `evidence set` moves the repo onto its project record.
- Dashboard `/projects` (list, add, `?repo=` detail with the webhook hint;
  edits need the `policies` grant, `auto` needs the `auto` grant) and
  `teploy-ship project set|list|remove`.
- Proven live on deploy-test: two throwaway Forgejo repos added through the
  page alone, one Go (`golang:1.24`, `go test ./...`) and one pnpm
  (`ship-sandbox-node:dev`, `pnpm test`), both webhook-proposed, both ran on
  the same worker in their own images side by side and opened PRs carrying
  `Tests: passed` with their own command; the same pnpm repo BEFORE its
  project existed ran in the worker image and reported `Tests: FAILED — go
  test ./...`.

## [0.2.0] - 2026-08-25

### Fixed — found by the capacity load test (2026-08-25)
- The concurrency ceiling was about half real: `launchDueBounded` counted an
  executing run twice (it is in both `launching` and `inflight` for its whole
  life), so `SHIP_MAX_CONCURRENT_RUNS=4` never held more than 3 runs and mostly
  sat at 2. Counts the union now; the test models the real membership.
- A terminal settle that failed after winning its exactly-once claim lost the
  run's cost from the ledger for good (one of 45 runs under load, on a
  transient pool rejection). The settle's reads and ledger write now retry, and
  a settle that still fails releases its own claim and logs it, so the state
  reads as unsettled rather than done.

### Added
- `docs/capacity.md`: a measured capacity figure on named hardware (4 vCPU /
  4 GB), the ceiling-vs-throughput table, the recommended ceiling for that box
  class and a rule of thumb for larger ones, with what was not measured and why.

### Added — pluggable harness (2026-08-24)
- `HarnessAdapter` (`src/harness.ts`): the loop that edits the tree is one
  implementation behind an interface. `native` (the existing durable loop,
  re-entry-pointed with no behaviour change — two pre-adapter run logs replay
  through the new path step-for-step in `harness.test.ts`) stays the default
  and the air-gapped fallback. Adapter id + contract version are materialised
  into every run input at enqueue (`SHIP_HARNESS`); a worker refuses a
  harness it lacks or a version the log did not record.
- `claude-code` and `opencode` adapters (`src/harness-external.ts`): the
  vendor binary runs headless inside the sandbox executor behind a recorded
  preflight step; credentials are forwarded by name (`SHIP_HARNESS_ENV`) and
  the log records names only. Publish gate, evidence legs and spend settle run
  on the tree the harness left. Contracts and sources in `docs/adapters.md`.
- Cost honesty for subscription-fed harnesses: usage carries `priced: false`,
  such runs go to a new unpriced-runs ledger (never the dollar ledger, never
  shown as $0), the Spend page shows "Unpriced runs" per source, and the run
  page shows an "unpriced run" chip. A priced external run records the
  harness's own dollar figure.
- Multi-harness attempts (`SHIP_HARNESS_ATTEMPTS`, repo runs, off by
  default): each listed harness works its own checkout, a recorded
  `harness-pick` step has the critic choose among the diffs, only the winner
  is published and the losers' workspaces are released.
- Settings shows the harness variables; `explain` knows the `error` outcome.
- Proven live 2026-08-25 on deploy-test: a native run and an opencode run
  (z.ai coding plan, in a sandbox image carrying the binary) each opened a PR
  with `Tests: passed`; the opencode run settled as an unpriced run. The
  sandbox daemon's egress allowlist (`SBX_EGRESS_ALLOW`) must name the vendor
  host for an external harness to reach its model.

### Fixed — dashboard pre-release pass (2026-08-24)
- Every Nucleus-backed store cached a FAILED table-ensure for the life of the
  process: one transient engine error at startup left that page 500ing on every
  request until a restart (found live: `/knowledge` returned "catalog
  persistence failed" for two days while the query itself worked from a fresh
  connection). A failed ensure is now retried on the next call. Seam test in
  `repo-memory.test.ts`; same fix in attributed-spend, code-index, evidence,
  fleet, intake, outbox, policies, steer, users.
- Settings named credentials Ship never reads (`FORGEJO_TOKEN`, `GITHUB_TOKEN`)
  and omitted the ones it does (`SHIP_GIT_TOKENS`, `SHIP_GIT_TOKEN`,
  `SHIP_GITHUB_TOKEN`, `SHIP_REPO_ALLOWLIST`, `AI_GATEWAY_KEY`). It now shows
  the real names, plus the evidence legs (tests / telemetry / preview and their
  config), intake settings, and `SHIP_MAX_STEPS`.
- Run page and login read `?decision=` / `?cancel=` / `?error=` from
  `window.location` inside the component, so the server rendered no banner and
  the client hydrated one in — a hydration mismatch. They are read in the
  loader now. The Inbox never showed its own `?decision=taken` outcome at all.
- Spend's "projected for today" extrapolated from minutes into the UTC day
  (ten cents at 00:02 read as $72); it waits for the first hour.
- Runs filter chips showed an empty table with headers and no message when a
  category had no rows; the `running` and `cancelling` statuses had no chip
  colour.
- Native `<select>` / `<input>` controls on Sources rendered in the platform's
  light theme on the dark page; form controls are styled globally now.
- Narrow screens: the header nav overflowed the viewport and the page scrolled
  horizontally; the nav now wraps to its own scrollable row and wide tables
  scroll inside themselves.

### Added
- Team policies (P2-3, the buyer half): `src/governance.ts`, the dashboard's
  **Policies** page, `/api/policies` and `teploy-ship policy …`.
  **Authority** — per action (`approve`, `auto`, `steer`, `policies`) the
  roles and named users allowed; deny by default; enforced server-side on
  the run page, the Inbox, the Sources form, `/api/runs/:id/decide` and
  `/api/policies` (a refused caller gets a 403 or a `?denied=` banner, never
  a silent no-op). Paths those grants govern are no longer role-locked in the
  layout, so a named viewer can hold `approve` — and a quick new run from
  the Inbox now needs `approve` like a launch does. **Auto windows** — per
  source or global (`*`), wall clock in an IANA zone; outside it an `auto`
  source parks its tasks as `propose` (the worker checks at every sweep and
  claims nothing). **Required reviewers** — per repo slug, requested on the
  PR via one call shape on both forges; materialised into the run input at
  enqueue (new recorded step `repo-reviewers`), and a refused request is the
  step's recorded outcome, never a failed run.
- Teams and roles (Teploy RBAC contract: admin/editor/viewer). Ship's single
  shared `SHIP_WEB_TOKEN` becomes multi-user: username/password accounts with
  three roles — **admin** (manage users, sources, secrets), **editor** (approve
  runs, launch work, mid-run steer), **viewer** (read-only). Since the approve
  button is remote code + spend approval, this gates *who can approve* vs who
  can only watch. Accounts persist in the runtime (file or Nucleus) via a new
  user store; passwords hashed with Node's built-in scrypt. Login now takes a
  username; the `SHIP_WEB_TOKEN` remains an **admin master credential** (login
  fallback + API bearer) so operators are never locked out and existing API
  callers keep working. Sessions are stateless signed cookies whose role is
  re-derived from the store on every request — so a demotion or removal takes
  effect immediately, not when the cookie expires. Manage accounts in Settings
  (admin only); change your own password in Account. Roles are modeled to map
  1:1 to a future OIDC claim for Phase 2 SSO federation.
- Cross-product dashboard switcher. A top-left dropdown lets you jump between the
  deployed Teploy dashboards — Dash, Observe, and Ship. Configure the sibling
  URLs with `TEPLOY_NAV_DASH_URL` and `TEPLOY_NAV_OBSERVE_URL` (same env
  convention across all three products); the switcher only appears once at least
  one sibling URL is set.
- Single sign-on (OIDC). Ship can act as an OpenID Connect relying party:
  delegate login to your own identity provider (Okta, Azure AD/Entra, Google
  Workspace, Keycloak, Authentik — "generic OIDC") or to Teploy Platform acting
  as the IdP for Cloud. The IdP authenticates the user; Ship verifies the signed
  ID token (authorization-code flow with PKCE, state, and nonce via
  `openid-client`) and maps a claim to the same admin/editor/viewer roles — a
  `teploy_role` claim wins, otherwise a group claim is matched to configured
  admin/editor/viewer groups, otherwise a configurable default (viewer). It then
  mints Ship's normal signed-cookie session (marked as an SSO session, whose
  role is carried in the tamper-proof cookie and re-read from the IdP on each
  login). Ship stays stateless — the in-flight state/nonce/PKCE verifier ride in
  a short-lived signed cookie, not a server store. Username/password login
  remains the break-glass path. Enable with `SHIP_OIDC_ISSUER` +
  `SHIP_OIDC_CLIENT_ID` (plus `_CLIENT_SECRET`, optional `_REDIRECT_URL`,
  `_SCOPES`, `_LABEL`, `_USERNAME_CLAIM`, `_ROLE_CLAIM`, `_GROUPS_CLAIM`,
  `_ADMIN_GROUP`/`_EDITOR_GROUP`/`_VIEWER_GROUP`, `_DEFAULT_ROLE`); register
  `https://<your-ship-host>/oidc/callback` as the redirect URI. The login page
  shows an SSO button when it's configured.
- Machine-callable approve/deny for a parked run:
  `POST /api/runs/<run-id>/decide`, JSON in and JSON out, authenticated with
  the existing `Authorization: Bearer <SHIP_WEB_TOKEN>` and requiring the
  editor role. The dashboard form on `runs/[id]` is the right surface for a
  person and the wrong one for a program, which would otherwise have to post
  form fields and parse a 302. Body: `approved` (required boolean), optional
  `reason`, optional `plan` (honoured only on a plan approval), and optional
  `event_name` to pin the decision to the park the caller actually saw — if the
  run has since parked on something else that is a 409, not a silent approval
  of something nobody looked at. Reuses the same
  deliverEvent → markWake → saveMeta primitive the form does, rather than a
  second resume path that would rot. Requires `@neutron-build/core` 0.1.8.
- `/api/*` now answers unauthenticated requests with `401` and a problem+json
  body instead of redirecting to `/login`. A program cannot fill in a login
  page, and a caller following the 302 would have parsed the login HTML as its
  result. Page routes still redirect.

### Fixed
- The session cookie was `SameSite=Strict`, which the SSO callback cannot
  survive. The callback sets the cookie and redirects to `/`, and that hop is
  the tail of a cross-site redirect chain starting at the identity provider —
  browsers withhold a Strict cookie on a cross-site-initiated top-level
  navigation, so the user would have landed on `/` with no session, bounced to
  `/login`, and appeared signed in only after a manual reload. Now `Lax`, which
  is still withheld on cross-origin POST. Password login never leaves the site,
  which is why Strict looked correct until SSO existed.
- `X-Forwarded-Proto`/`X-Forwarded-Host` were believed from any caller. Since
  the shipped `teploy.yml` uses `ingress: host`, the web process is published
  directly at `<server-ip>:7460` with no proxy in front, so those headers were
  client input — and the scheme derived from them decides whether the session
  cookie gets `Secure`. Sending `X-Forwarded-Proto: http` was enough to have
  sessions issued without it. The origin is now taken from `SHIP_PUBLIC_URL`
  when set, then from the forwarded headers only if `SHIP_TRUST_PROXY` is set,
  and otherwise from the request itself. (Dash gates the same logic on the peer
  IP against a trusted-proxy CIDR list; the web layer here only sees a
  `Request`, so the operator declares it rather than Ship inferring it.)
- Added an Origin/`Sec-Fetch-Site` check on state-changing requests, matching
  dash. `SameSite=Lax` already blocks the ordinary CSRF case; this covers a
  browser or intermediary that doesn't enforce it. Bearer callers send neither
  header and are unaffected — a bearer token is never attached ambiently.

First public release.

### What Ship is

A self-hosted coding agent: point it at a task and it plans, edits, runs, and reviews in a real workspace. Acts by writing and running code (the CodeAct strategy) rather than emitting structured tool-call JSON — each turn it thinks, runs one fenced Bash or Python block in a sandbox, observes the real output, and iterates. Self-host the dashboard and worker, bring your own model keys, and keep your code on your own infrastructure.

### Core loop

- CodeAct execution: think → act (one code block) → observe → repeat, against a persistent kernel that keeps variables alive across turns within a run.
- Durable runs: workflow state survives restarts and crashes; a run can park on an approval gate and resume exactly where it left off, without repeating completed model calls or shell commands.
- Configurable approval policy: live runs prompt on dangerous actions by default; durable runs park for review. Destructive/network/privilege-affecting actions are the ones gated.
- Loop and thrashing detection: repeated identical actions or repeated failures trigger a nudge, then an escalation to abort rather than burning an unbounded number of turns.
- Recovery and memory: oversized histories condense the middle turn range and keep the head + recent context; per-repo notes and a playbook (`SHIP.md`, `.ship/playbook.md`, or `AGENTS.md`/`CLAUDE.md`) persist lessons across runs on the same repo.

### Task intake

- Signed GitHub and Forgejo issue webhooks propose tasks from a `ship`-labeled issue; a follow-up `issue_comment` on an open PR proposes a review/steer task on the same run.
- Slack and Linear intake: an `@ship` mention or a labeled Linear issue creates a task the same way; run notifications (parked, failed, PR opened) post back with a link to the run.
- A CI-failure webhook (`workflow_run`/`check_run`) on a `ship`-authored PR proposes an auto-fix task with the failure log attached, closing the review loop without a human re-triggering it.
- Every automated launch path is bounded by daily launch count, concurrency, and per-source spend caps; a policy-read failure fails closed (no launch) rather than open.

### Repository work

- For repository tasks, Ship works from a `ship/run-<id>` branch, commits as it goes, and opens a pull request once its diff is non-empty — never force-pushes, never touches `main` directly.
- Per-repo codebase indexing: a repo run refreshes a chunked, embedded index of the codebase into Nucleus vector storage after clone, and the agent gets a `search` action to query it mid-run.
- Plan preview (opt-in per run) and mid-run steering: a run can pause for plan review before touching anything, and a dashboard operator can inject guidance into a running or parked run.

### Model and infrastructure

- Configurable model routing: Anthropic or OpenAI directly, or any OpenAI-compatible gateway (self-hosted or otherwise) — you choose the endpoint and hold the credentials. Routing is model-agnostic; performance is not. Ship is validated and prompt-tuned on specific model families — [docs/MODELS.md](docs/MODELS.md) records exactly which, on what sample size, and with what confidence interval.
- Sandboxed execution via `teploy-sandbox`, with a default-deny egress policy — a run can reach its git host, its model gateway, and package registries, and nothing else.
- Prompt-injection mitigations: untrusted issue/PR/repo content is framed explicitly as data, not instructions; a guardrail pass flags injection-shaped content in the run timeline; the approval gate stays in front of network/push actions regardless of what repo content says.
- Secrets are scoped per run source rather than dumped wholesale into the sandbox environment.
- Runs, spend, and audit-relevant events can forward to a self-hosted Teploy Observe instance.

### Self-hosting

- One `teploy deploy` brings up the dashboard, the worker, and a Nucleus store as a Teploy app — see [docs/DEPLOY.md](docs/DEPLOY.md) for webhook wiring, the sandbox, embeddings activation, and the full security model.
- Ships as a multi-arch (`amd64`/`arm64`) GHCR image (`ghcr.io/useteploy/teploy-ship`), built from source with no dependency on any unpublished package — `pnpm install && pnpm run build` works from a clean clone.

### Known gaps

- Multi-user auth/RBAC, SSO, and an IDE integration are deliberately deferred — see the project roadmap for the reasoning. Single-token auth is the current model; fine for solo/small self-hosting, not yet a team product.
- **Model portability is architectural, not yet broadly validated.** The routing seam reaches any Anthropic- or OpenAI-compatible endpoint, but the agent prompt was written and tuned while only ever observed against one model family. On a 9-instance cross-family smoke, a different family produced no patch in 5 of 9 runs — not a format failure, a prompt-tuning one. [docs/MODELS.md](docs/MODELS.md) has the numbers and the honest limits.
