# Self-hosting Teploy Ship

Issues in, pull requests out, on your own box. One `teploy deploy` from
this repo brings up the dashboard, the worker, and a PostgreSQL store; the
optional gateway and sandbox daemon complete the production shape.

> **Without the sandbox daemon (the default install), agent commands run inside
> the worker container, as the worker's own user, next to every secret the
> worker holds** — the git token, the model key, the database password. Ship
> refuses tasks from webhooks, Slack and issues on such a worker, but a task you
> type still reads repository content and web pages that can carry a prompt
> injection. Treat a no-sandbox install as operator-only; §3 is the way out.

> **Setting Ship up for the first time?** [QUICKSTART.md](QUICKSTART.md) is the
> ten-minute path; this document is the complete model behind it.
>
> **Upgrading an install that already exists?** See
> [UPGRADING.md](UPGRADING.md). Migrations are forward-only and a durable run
> enqueued under old code is replayed under the new one — both have rules.
>
> **Looking for a specific environment variable?** [FLAGS.md](FLAGS.md) is the
> generated reference for every key the code reads — default, accepted values,
> where it is read, which side reads it. CI regenerates and checks it
> (`node scripts/flag-reference.mjs --check`); this document remains the prose
> authority for the model behind the settings that matter.

## What runs where

| Piece | What | How it deploys |
|---|---|---|
| `ship` (web + worker) | dashboard/webhooks + the durable agent executor | `teploy deploy` from this repo (server-side image build) |
| `ship-postgres` | durable runs, intake, spend, code index (PostgreSQL 17, pgvector build; Nucleus is a legacy opt-in, `--store nucleus`) | accessory in `teploy.yml` (automatic) |
| `ship-gateway` | BYO-model AI gateway; provider keys never reach ship | `teploy deploy` from `../teploy-gateway` (optional but recommended) |
| `teploy-sandbox` | per-run containers with default-deny egress | systemd service on the host (see below) |
| sandbox images | what a run's container boots | `images/build.sh` on the server (see [Sandbox images](#sandbox-images)) |

## Supported platforms and forges

Stated 2026-09-23.

- **Installs: linux/amd64 only.** The deployment pins `platform: linux/amd64`
  (`teploy.yml`).
- **arm64 installs are NOT supported.** The Nucleus arm64 image fails at
  startup with a `GLIBC_2.38` mismatch (open upstream item; the matching
  amd64 image is what production runs and what passed the isolated receipt
  probe). Arm64 enablement is blocked on that upstream fix — it cannot be
  worked around from here. Publishing CLI release artifacts for arm64 (they
  are, and the container image checksum-verifies whichever matches its
  `TARGETARCH`) does not change this: without a working store there is no
  install.
- **Forges: Forgejo, Gitea and GitHub** — webhooks, tokens and per-repo
  settings for all three, with origin-qualified project identity (§2 and
  UPGRADING.md "Repository identity storage"): same-named repositories on
  different forges keep separate settings.
- **Web UI browsers: anything modern.** No version matrix is pinned or
  required.

## 1. Bring-up

### The one-command path

```sh
./install.sh --host 203.0.113.10 --user root mybox
```

That provisions the server, generates the three secrets nobody should be
copying between installs, asks for the two only you can supply (a forge token
and a model key), builds the sandbox images **on the server**, builds Ship, and
deploys. Roughly ten minutes on a cold box, most of it the sandbox image.

It writes two files, both gitignored: `ship-secrets.env` (mode 0600, real
values) and `teploy.install.yml` (a teploy destination overlay carrying your
server name and the env this box needs). The tracked `teploy.yml` is never
edited — its `env:` block points at the author's own gateway and Observe
instance, and the overlay blanks those.

**Moving to a second host.** Ship's secrets live in teploy's age store *on the
server*: `teploy secret list` opens an ssh connection to read them, so an
install used to have exactly one copy of its own credentials and no way to
stand a second box up from them. That is now two commands:

```sh
./install.sh --export-secrets ship.env --host <old-ip> --user <u> oldbox
./install.sh --secrets-file  ship.env --host <new-ip> --user <u> newbox
```

`ship.env` holds real values. It is chmod 600, gitignored, excluded from the
teploy build context, and yours to delete once the new box is up. It carries the
whole worker environment, not just the secret store: `--export-secrets` also
reads the non-secret settings (`NUCLEUS_URL`, `AI_GATEWAY_URL`, `SHIP_MODEL`,
`SHIP_REPO_ALLOWLIST`, …) back off the running worker container, because those
live in `teploy.yml` rather than in the secret store and a bundle without them
was never a startable configuration.

### Adding a WORKER to an existing fleet — `teploy-ship join`

The two commands above stand up a whole second Ship. To add a second *worker*
to the Ship you already have — one dashboard, one store, more execution —
`join` is the one command:

```sh
teploy-ship join http://<controller>:7460 --secrets ship.env \
  --nucleus-url postgres://ship@<controller-tailnet-ip>:5432/ship \
  --sandbox http://172.18.0.1:7439 --start
```

It verifies, in one pass, that this box can actually reach every dependency
before it writes anything:

| Check | What it proves |
|---|---|
| `bundle` | the file carries a startable configuration, and names what is missing if not |
| `controller` | `GET /health` is 200 and the controller's own store is `ok` (`store`; older controllers only report the legacy `nucleus` field) |
| `controller-token` | the controller *accepts* this token — a typo fails here, not on the Fleet page |
| `store` | a real connection and a real round trip to the store, with the bundle's `PGPASSWORD` |
| `store-kind` | the worker will speak the store's dialect: `--store`, else the bundle's `SHIP_STORE`, else what the engine's `version()` says; a stated kind the engine contradicts fails here instead of as `kv_setnx … does not exist` on every call |
| `sandbox:<url>` | **every** daemon in the pool answers `/health` and accepts `SHIP_SANDBOX_TOKEN` |
| `forge:<origin>` | the forge authenticates the deploy token. "Set" is not "works" |
| `model` | the gateway answers, or the worker will call the provider directly |
| `colocation` | this box is not the forge's own box ([the B4 gate](#forge-co-location)) |

Failures are listed together, with a fix line each, and **nothing is written and
no worker is started unless every check passed** — the point of the command is
that it never leaves a box half-joined and looking fine. Warnings (no sandbox
configured, an empty allowlist) never block.

On success it writes `~/.config/teploy-ship/worker.env` (mode 0600) and either
runs the worker in the foreground (`--start`) or prints the systemd unit.

**`join` never fetches credentials over the network.** You carry them, in the
bundle. The reasoning — what a credential-distribution endpoint would have to
do, and what a stolen join token would get you — is the `PRE-DECIDED` block at
the top of `src/join.ts`. Per-install secrets (`SHIP_SESSION_SECRET`,
`SHIP_WEBHOOK_SECRET`, `SHIP_WEB_TOKEN`, the Slack and Linear signing secrets)
are dropped on the way in rather than shared between hosts.

Two things a first join usually trips over, both reported by name:

- **`NUCLEUS_URL` is a docker network alias.** (`NUCLEUS_URL` is the store
  URL's historical name; it names the PostgreSQL store too.)
  `postgres://ship@ship-postgres` resolves only inside the controller's own
  docker network, and the accessory publishes no host port. Publish the store
  on the tailnet (it already requires a password) and pass `--nucleus-url`.
  (This is the store decision in `_internal/MASTER_PLAN.md` B3: the store over
  the tailnet, with credentials.)
- **`AI_GATEWAY_URL` is the same shape** (`http://ship-gateway:8089`). Publish
  the gateway on the tailnet, or clear it and set `ANTHROPIC_API_KEY` so this
  worker calls the provider directly.

**Adding a sandbox host rather than a worker** is smaller and often the better
answer — runs are bound by model latency, not by the box (`docs/capacity.md`),
so one worker driving N sandbox daemons is where the throughput is.
`SHIP_SANDBOX_URL` is a comma-separated list, and `join --sandbox <url>` appends
to it (deduped) rather than replacing it.

### The manual path

Prereqs on your machine: the `teploy` CLI pointed at your server
(`servers.yml`). Node, pnpm and a local build are no longer deploy
prerequisites: `teploy deploy` syncs the source (per `.teployignore`) and
the image's builder stage compiles `dist/` and `web/dist` on the server
from the lockfile, so the image cannot carry a build output that predates
its source. The runtime image still installs its Neutron SDK dependencies
from the public npm registry.

```sh
# nothing to build first — the image compiles from this checkout

# secrets (once; injected into web + worker on every deploy)
teploy secret set SHIP_WEB_TOKEN=<dashboard login/bearer, 32+ random characters>
teploy secret set SHIP_SESSION_SECRET=<optional, 32+ characters; signs dashboard sessions>
teploy secret set SHIP_WEBHOOK_SECRET=<webhook HMAC>
teploy secret set SHIP_GIT_TOKEN=<forgejo/gitea deploy token>
teploy secret set SHIP_GITHUB_TOKEN=<github token>        # only for github.com repos
teploy secret set AI_GATEWAY_KEY=<key from teploy-gateway>  # or ANTHROPIC_API_KEY directly
teploy secret set CODEX_API_KEY=<openai api key>            # only for SHIP_HARNESS=codex runs (docs/adapters.md, "codex")
# codex can also ride the gateway instead of OpenAI directly: forward the pair
# AI_GATEWAY_URL + AI_GATEWAY_KEY (already set above) and codex routes through
# teploy-gateway — the gateway endpoint must be Responses-compatible (/v1/responses).

# optional: provision the first named admin at web boot (see "Accounts" below)
teploy secret set SHIP_BOOTSTRAP_ADMIN_USER=<username>
teploy secret set SHIP_BOOTSTRAP_ADMIN_PASSWORD=<at least 8 characters>

teploy deploy
```

The dashboard is at `<server>:7460` (`ingress: host`). It is plain HTTP and
a Docker-published port is **not** gated by an ordinary `ufw` rule: set
`bind:` so it is published on the tailnet address or on loopback behind
`tailscale serve` — see [Dashboard exposure](#dashboard-exposure-tailnet-only).
Log in with `SHIP_WEB_TOKEN` — or set the two bootstrap secrets below and
let the first boot create a named admin — then add named accounts so people
stop sharing it.

### Deploying from a destination overlay

The tracked `teploy.yml` is the template for Ship's own deployment, and it is
public, so it names no real host: `server: your-server`, `bind: 127.0.0.1`, and
no sandbox, Observe or preview addresses. The values that belong to one box go
in a **gitignored destination overlay** beside it, `teploy.prod.yml`:

```yaml
# teploy.prod.yml (gitignored; example values)
server: 100.64.0.10          # the box's tailnet address
bind: 100.64.0.10            # the same address — see "Dashboard exposure"
env:
  SHIP_SANDBOX_URL: http://100.64.0.11:7439,http://100.64.0.12:7439
  OBSERVE_ENDPOINT: http://100.64.0.10:3000
  SHIP_PREVIEW_TAILNET_IP: 100.64.0.11
  SHIP_PREVIEW_MAIN_URL: ship-preview-proof=http://100.64.0.11/
```

```sh
teploy plan -d prod      # read-only: what the deploy would change
teploy deploy -d prod
```

teploy merges the overlay over `teploy.yml`: scalars replace, `env:` and
`volumes:` merge key by key, so the overlay carries only what differs. A bare
`teploy deploy` (no `-d`) targets the placeholder and fails to connect —
deliberately, so it cannot aim at the wrong box. `scripts/teploy-config.test.mjs`
checks the bind rule on the public file and on any overlay present in the
checkout. The source sync never sends teploy config or overlays to the server.

## 1b. Accounts and roles

`SHIP_WEB_TOKEN` stays valid as an admin master credential and as the API
bearer, but the dashboard is multi-user: named accounts with the canonical
Teploy roles.

| Role | Can |
|---|---|
| `admin` | everything, including managing accounts |
| `editor` | start runs, approve/deny parked runs, change settings |
| `viewer` | read-only |

Create accounts in Settings → Users (Account has self-service password
change). Passwords are scrypt-hashed, and a local user's role is re-read from
the store on every request, so a demotion takes effect immediately.

**Sessions are revocable** (since the 2026-12 audit). The `ship_session`
cookie is signed and names a server-side session row (`ship_web_sessions`, or
`web-sessions.json` in file mode, holding only a SHA-256 of the id), which is
checked on every request:

- **Sign out** ends that session on the server, not just in the browser.
- **Changing your password** ends every other session of the account; an
  admin **password reset** or **removing an account** ends all of them.
- **Account → "Sign out everywhere else"** ends every other session of the
  identity you are signed in as (for the master token: every session opened
  with it). **Rotating `SHIP_WEB_TOKEN`** ends every session opened with it.
- A session idles out after **3 days** without a visit and ends **7 days**
  after sign-in however active it is (an SSO session also re-authenticates at
  the IdP every 12 hours).

**The signing key.** `SHIP_SESSION_SECRET` (at least 32 characters) if set;
otherwise Ship generates a random key on first boot and keeps it in the state
directory as `session-secret`, mode 0600 (`/data/session-secret` in the
image). It is never derived from `SHIP_WEB_TOKEN`. Deleting the file (or
changing the variable) signs everyone out. Run every web process of one
deployment on the same state volume, or set `SHIP_SESSION_SECRET` on all of
them. `SHIP_WEB_TOKEN` itself must be at least 16 characters (32+ random
recommended): `teploy-ship web` refuses to start with a shorter one.

### Scoped API tokens

A script or agent that reads runs should not hold `SHIP_WEB_TOKEN`. Mint it
a scoped API token instead (Settings → Team & access → API tokens, or
`POST /api/tokens`): named, revocable, bound to an allowlist of `owner/repo`
repositories, and read-only — it can never approve, launch or change
anything, and it answers `403` on every page, every write route and on
minting further tokens. `runs:status` reads what a run is (state, times,
pull request, cost); `runs:content` additionally reads what it said, under a
best-effort redaction that may still include secrets a tool printed. Every
read a token makes is recorded, and the record is kept for
`SHIP_READ_AUDIT_RETENTION_DAYS` days (90 by default) before it is pruned. An
agent can use the same token over MCP
(`SHIP_MCP_SERVER=on`, `POST /api/mcp`) — the same three reads, nothing
more. Details and the endpoints:
[docs/API_TOKENS.md](API_TOKENS.md).

### Accounts: bootstrapping the first admin

A fresh install has no local account, which used to leave `SHIP_WEB_TOKEN`
as the de-facto login. Two secrets provision the first admin instead — set
both and the web process creates the account when it starts:

```sh
teploy secret set SHIP_BOOTSTRAP_ADMIN_USER=<username>
teploy secret set SHIP_BOOTSTRAP_ADMIN_PASSWORD=<at least 8 characters>
```

- **Boot behavior.** At web start only (the worker never runs it): if the
  users store holds no local principals yet, the named account is created
  with the `admin` role, scrypt-hashed like every password. One log line
  names the username; the password is never logged.
- **No overwrite.** An install that already has any local account skips the
  bootstrap entirely, however the env is set — it never touches existing
  accounts, roles, or passwords.
- **Once ever, atomically.** The bootstrap claims a one-time marker in the
  store before creating anything, so two web processes starting together (a
  rolling deploy's old and new process) cannot create two admins. Removing
  every local account later does not re-open it while the claim stands.
- **Idempotent.** Later boots are silent no-ops; leave the secrets set or
  clear them, it changes nothing. Setting only one of the two is refused
  with one log line naming the missing variable — no half-bootstrap.
- **Alongside SSO.** Independent of OIDC: with SSO configured, the
  bootstrapped local admin remains a break-glass account, and password
  login stays available next to the SSO button either way.
- **Changing the password later.** In the dashboard: an admin resets it in
  Settings → Users, or the user changes it on Account. There is no CLI
  command for account management yet — a known follow-up, not an oversight.
- **If a boot dies between the claim and the account** (a narrow, once-ever
  window), bootstrap stays closed on later boots. `SHIP_WEB_TOKEN` still
  signs in as admin — use it to create the account by hand in Settings →
  Users.

### Single sign-on (OIDC)

Optional and off by default. Set `SHIP_OIDC_ISSUER` and
`SHIP_OIDC_CLIENT_ID` and the login page offers an SSO button; Ship acts
as an OpenID Connect relying party (authorization code + PKCE). Password
login stays available as the break-glass path. Register
`https://<your-ship-host>/oidc/callback` as the redirect URI.

| Variable | Default | Description |
|---|---|---|
| `SHIP_OIDC_ISSUER` | _(none)_ | IdP issuer URL (discovery base). Required to enable SSO. |
| `SHIP_OIDC_CLIENT_ID` | _(none)_ | OAuth client ID. Required to enable SSO. |
| `SHIP_OIDC_CLIENT_SECRET` | _(none)_ | OAuth client secret. Omit for a public (PKCE-only) client. |
| `SHIP_OIDC_REDIRECT_URL` | _(derived)_ | Callback URL. Derived from the request Host when unset; set it explicitly behind a proxy that rewrites Host. Must be `.../oidc/callback`. |
| `SHIP_OIDC_SCOPES` | `openid profile email` | Space/comma-separated scopes (`openid` is always included). Add `groups` for group-based role mapping. |
| `SHIP_OIDC_LABEL` | `Single sign-on` | Text on the SSO button. |
| `SHIP_OIDC_USERNAME_CLAIM` | `preferred_username` | Claim used as the username (falls back to `email`, then `sub`). |
| `SHIP_OIDC_ROLE_CLAIM` | `teploy_role` | Claim carrying the role directly (`admin`/`editor`/`viewer`). Checked first. |
| `SHIP_OIDC_GROUPS_CLAIM` | `groups` | Claim listing the user's groups, used when no direct role claim matches. |
| `SHIP_OIDC_ADMIN_GROUP` | _(none)_ | Group whose members become `admin`. |
| `SHIP_OIDC_EDITOR_GROUP` | _(none)_ | Group whose members become `editor`. |
| `SHIP_OIDC_VIEWER_GROUP` | _(none)_ | Group whose members become `viewer`. |
| `SHIP_OIDC_DEFAULT_ROLE` | `viewer` | Role for an authenticated user matching no role claim or group (least privilege). |

### Telling Ship its public address

Ship derives the origin it was reached on to build the OIDC redirect URI and
to decide whether session cookies get the `Secure` attribute.

`X-Forwarded-Proto` and `X-Forwarded-Host` are only believed when
`SHIP_TRUST_PROXY` is set — the shipped `teploy.yml` uses `ingress: host`, so
the web process is published straight at `<server-ip>:7460` with nothing in
front of it, and those headers are whatever the caller typed. Left untrusted,
`X-Forwarded-Proto: http` from any client would be enough to have session
cookies minted without `Secure`.

| Variable | Default | Description |
|---|---|---|
| `SHIP_PUBLIC_URL` | _(none)_ | The external URL Ship is reached at, e.g. `https://ship.example.com`. Authoritative when set — use this behind a proxy in preference to `SHIP_TRUST_PROXY`. Also makes run links in notifications clickable and shows full webhook URLs on `/sources`. |
| `SHIP_TRUST_PROXY` | _(unset)_ | Set to `1` to believe `X-Forwarded-Proto`/`X-Forwarded-Host`. Only set this when a reverse proxy you control is the sole path to Ship. |
| `SHIP_DISCOVERY` | off | Serve `/.well-known/teploy.json` so a Teploy Dash can recognise this instance (see [Sibling discovery](#sibling-discovery-programme-b)). Off by default because this one port also carries the webhook receivers; turn it on only when the port is not internet-facing. |
| `SHIP_MCP_SERVER` | off | **Set on the web process** (the Side column says worker only because the flag's grammar lives in the ship package; nothing but the web process serves the endpoint). Serve the inbound MCP server at `POST /api/mcp` for scoped API tokens: three read tools over the same services as the JSON run endpoints, for an agent with a `tps_` token. Off by default; while off the path answers `404`. While on, a browser's `Origin` must be `SHIP_PUBLIC_URL` (or `SHIP_DASHBOARD_URL`). See [Scoped API tokens](#scoped-api-tokens) and [docs/API_TOKENS.md](API_TOKENS.md). |
| `SHIP_READ_AUDIT_RETENTION_DAYS` | `90` | **Set on the web process** (the Side column says worker only because the flag's grammar lives in the ship package; the web process is where the rows are written and where the prune runs). How many days the read audit keeps "which token read which run": a row recorded more than this many days ago is deleted. Whole days, 1 to 3650; unset, garbage or below 1 is 90. A longer retention is never clamped down — that would delete rows an operator meant to keep. The prune runs at most once a day per web process, off the request's path, and can never refuse a read. See [Scoped API tokens](#scoped-api-tokens) and [docs/API_TOKENS.md](API_TOKENS.md). |
| `SHIP_DASHBOARD_URL` | _(falls back to `SHIP_PUBLIC_URL`)_ | The dashboard URL published in the discovery document when it differs from the public URL (nothing else reads it). |

If you terminate TLS at a proxy, set one of these — otherwise Ship sees a
plain-HTTP request and will not mark the session cookie `Secure`.

Role resolution order: a recognized `teploy_role` claim wins; otherwise
groups are matched (admin > editor > viewer); otherwise the default role.
SSO users are not stored locally — their role comes fresh from the IdP on
every login, so manage them in your IdP.

### Dashboard exposure (tailnet only)

The dashboard is plain HTTP on :7460 and carries the master token, passwords
and session cookies. With `ingress: host` and no `bind:`, teploy publishes it
on **every** interface, and a Docker-published port is DNAT'd before an
ordinary `ufw`/nftables INPUT rule sees it — a `ufw allow from 100.64.0.0/10`
rule does **not** keep the LAN out (2026-12 audit, S-1). Pick one:

1. **Tailscale HTTPS (recommended).** Publish on loopback and let Tailscale
   terminate TLS for the tailnet:

   ```yaml
   # teploy.yml
   ingress: host
   port: 7460
   bind: 127.0.0.1
   ```

   ```sh
   # on the box, once (persists across reboots)
   tailscale serve --bg --https=443 http://127.0.0.1:7460
   teploy secret set SHIP_PUBLIC_URL=https://<box>.<tailnet>.ts.net
   ```

   `SHIP_PUBLIC_URL` being `https://` is what makes session cookies `Secure`.
   Tailscale's HTTPS needs MagicDNS and HTTPS certificates enabled for the
   tailnet. Anything that reached the old `http://<ip>:7460` (forge webhooks,
   Dash's product switcher, scripts) must move to the new URL — or to the
   docker-network alias `http://ship-web:7460` when it runs on the same box.

2. **Tailnet address, plain HTTP.** `bind: <the box's 100.x.y.z>` publishes on
   the tailnet only; the address works for every existing client. Caveat:
   Docker refuses to start a container whose bind address does not exist yet,
   so after a reboot where `tailscaled` comes up after `dockerd` the dashboard
   stays down. Install the drop-in this repository ships, which orders
   dockerd after `tailscaled` **and** waits (up to 90 s) for the tailnet
   address to exist — `After=tailscaled.service` alone is not enough, because
   tailscaled reports itself started before the address is assigned:

   ```sh
   install -D -m 0644 deploy/host/docker-wait-for-tailscale.conf \
     /etc/systemd/system/docker.service.d/10-wait-for-tailscale.conf
   systemctl daemon-reload
   ```

   The alternative is to allow non-local binds
   (`sysctl -w net.ipv4.ip_nonlocal_bind=1`, persisted in `/etc/sysctl.d/`),
   which lets Docker bind the address before it exists — box-wide, so prefer
   the drop-in. Ship's own deployment uses this shape (its `bind:` is in the
   destination overlay; see "Deploying from a destination overlay").

`install.sh` does (2) when `--host` is a Tailscale address and (1)'s
`bind: 127.0.0.1` otherwise; `--bind` overrides. Verify from a LAN machine
that `curl -m 5 http://<lan-ip>:7460/login` fails.

### Self-hosted identity providers

Any OIDC provider works. Two are worth calling out because if you already
run Teploy you probably already run one of them, so SSO costs you no new
software.

**Forgejo** (or Gitea) is a full OIDC provider. Its discovery document
advertises `openid profile email groups` and a `groups` claim.

1. Register an OAuth2 application — Site Administration → Applications for
   an org-wide one, or user Settings → Applications for a personal one.
   Set the redirect URI to `https://<your-ship-host>/oidc/callback`.
2. Point Ship at it:

```sh
teploy secret set SHIP_OIDC_ISSUER=https://forgejo.example.com
teploy secret set SHIP_OIDC_CLIENT_ID=<client id>
teploy secret set SHIP_OIDC_CLIENT_SECRET=<client secret>
teploy secret set SHIP_OIDC_SCOPES="openid profile email groups"
teploy secret set SHIP_OIDC_ADMIN_GROUP=platform:owners
teploy secret set SHIP_OIDC_EDITOR_GROUP=platform:deployers
```

- Request `groups` explicitly. It is not in the default scopes, and
  without it no group matches, so every user lands on
  `SHIP_OIDC_DEFAULT_ROLE`.
- Forgejo emits one entry per org (`platform`) and one per team
  (`platform:deployers`). Group comparison is exact and case-sensitive,
  so copy the names as Forgejo spells them.
- Forgejo cannot mint a custom claim, so leave `ROLE_CLAIM` at its
  default and map roles by group.
- Each dashboard needs its own OAuth2 application because the redirect
  URIs differ, but Dash, Observe, and Ship can all map against the same
  orgs and teams.

**OpenBao** also serves OIDC (`identity/oidc/provider`), which is
convenient if you already run it for `teploy secret --provider openbao`.
Create a provider, an assignment, and a client, then use the provider's
discovery URL as the issuer:

```sh
teploy secret set SHIP_OIDC_ISSUER=https://openbao.example.com/v1/identity/oidc/provider/teploy
```

Map roles with a scope template that emits a `groups` array (matched as
above), or one that emits a `teploy_role` string — OpenBao can produce a
custom claim, so the direct role claim is available here and takes
precedence over groups.

## 2. Connect a source

Add a webhook on the repo (or org):

- URL: `http://<server>:7460/hooks/forgejo` or `/hooks/github`
- Secret: the `SHIP_WEBHOOK_SECRET` value (Forgejo: HMAC signature;
  GitHub: `X-Hub-Signature-256`)
- Events: issues, issue comments, **pull request reviews**, **pull request
  review comments**, labels
  - GitHub: `issues`, `issue_comment`, `pull_request_review`,
    `pull_request_review_comment`, `label`
  - Forgejo/Gitea: `issues`, `issue_comment`, `pull_request_comment`,
    `pull_request_review`, `pull_request_review_comment`, `pull_request_label`
    (Forgejo splits an approval out under `pull_request_review_approved` /
    `_rejected`; subscribing to all of them is harmless — Ship drops
    approvals, since an approval is not a request for work)

Then label an issue **`ship`**. Unlabeled events are ignored — the label
is the opt-in. The issue appears in the dashboard inbox as a *proposed*
task; Launch it, or flip the source to **auto** on the Sources page.
Auto is bounded three ways: a daily launch cap, a concurrency ceiling,
and a per-source daily spend budget (`SHIP_DAILY_BUDGET_USD`).

### PR review loop

Any non-`[teploy-ship]` comment, review, or inline review comment on a
followable PR proposes a follow-up task; the run checks out the PR
branch, addresses the feedback, pushes, and replies.

**Followable** means either of:

- the PR carries the `ship` label (exact, case-sensitive), or
- the PR's head branch starts with `ship/` **and lives in the same
  repository** — which is every PR Ship opens, so Ship's own PRs need no
  human labelling.

The same-repository half is not optional. Anyone may open a pull request
from a *fork* whose branch is named `ship/anything`; without that clause
an outsider could self-authorise an agent run driven by their own comment
text, holding the repository's git token. Labelling a fork PR `ship` is
still a deliberate maintainer action and still works.

A batched review ("Request changes" with N inline notes) is delivered as
**N+1 webhooks** — one review plus one per note. Ship coalesces them onto
a single task keyed on the review, so three inline comments produce one
run and one push, not four. An inline comment carries its file, line,
diff side and diff hunk into the task, so the agent gets an address and
not just a complaint.

### Slack and Linear

Step-by-step guide for self-hosters (Slack app manifest, scopes, Linear
webhook, the public HTTPS requirement, troubleshooting):
**[INTEGRATIONS_SLACK_LINEAR.md](INTEGRATIONS_SLACK_LINEAR.md)**. Summary:

- **Slack**: create an app with an `app_mention` event subscription
  pointed at `/hooks/slack`, set `SHIP_SLACK_SIGNING_SECRET` (the app's
  signing secret), and invite the bot. `@ship fix the flaky test
  repo:https://…` proposes a task (the `repo:` token binds it to a
  repository; without one it's a workspace task).
- **Linear**: add a webhook for Issue events at `/hooks/linear` with
  `SHIP_LINEAR_SIGNING_SECRET`. Issues labeled `ship` become tasks;
  put `repo:<clone-url>` in the description to bind a repository.
  Deliveries whose signed `webhookTimestamp` is over 5 minutes off are
  refused (replay bound).
- **Notifications**: set `SHIP_SLACK_WEBHOOK_URL` (an incoming-webhook
  URL) and `SHIP_PUBLIC_URL` — Ship pings the channel when a run parks
  for approval/plan review and when it completes or fails, with a link.

### Observe alerts — incidents in

A firing Observe alert becomes an `incident` proposal in Ship's inbox.

Register the webhook in Observe (admin JWT required):

```
POST /api/v1/platform/webhooks
{"site_id":"<site>","name":"teploy-ship","webhook_type":"http",
 "url":"https://ship.example.com/hooks/observe"}
```

The response carries `secret` **once and only once** — Observe generates
it and there is no reveal or rotate endpoint, so lose it and you delete
and recreate the hook. Put it on Ship's **web** process as
`SHIP_OBSERVE_SIGNING_SECRET`. Without it the route answers 503 and
nothing is accepted.

Two things will bite before anything else does:

- **The URL must be publicly routable.** Observe dials webhook targets
  through `netsafe`, which blocks loopback, RFC1918 **and 100.64.0.0/10**
  at connect time. A Ship reachable only over the tailnet never receives
  a delivery, and the failure is a log line on the Observe side only.
- **Register against the site whose service you have bound to a repo.**
  The repository is a reverse lookup: the alert's service (today, its
  site) is matched against `observeService` on the project record, the
  same value `teploy-ship evidence set --repo <url> --observe-service
  <name>` writes. No match, or two repos claiming one service, and the
  proposal arrives unbound rather than pointed at the wrong repository —
  bind it by hand from the inbox and fix the record.

Deliveries are signed Stripe-style: `X-Observe-Signature:
sha256=<hex HMAC-SHA256(secret, "<unix-seconds>.<body>")>` with the same
seconds in `X-Observe-Timestamp`. Ship verifies the MAC, then refuses a
body signed more than `SHIP_OBSERVE_MAX_SKEW_S` seconds ago (default
300) — that window is the replay bound, because the timestamp is inside
the signed message and cannot be moved without breaking the MAC.

**Policy: `observe` is never `auto`.** An incident is not something to
run unattended; leave the source's policy at `propose` and launch from
the inbox. The worker only auto-launches a source explicitly set to
`auto`, so an unconfigured `observe` already behaves this way.

An alert that keeps breaching fires once per rule cooldown and each
firing carries a new `alert_id`, which is the dedupe key — so a long
outage proposes a fresh incident each cooldown. Dismiss the duplicates,
or raise the rule's cooldown.

### Teploy Dash alerts — incidents in

Teploy Dash owns uptime, backup, restore-test, domain, operation and audit
signals and can push them to Ship as **incidents** (the Incidents page, not
the inbox). Point a Dash `ship` (or plain `webhook`) channel at:

```
https://ship.example.com/api/incidents/intake/dash
```

and give it the same secret you set on Ship's **web** process as
`SHIP_DASH_INTAKE_SECRET`. Unset, the route answers 503 and nothing is
written. It is a different route and a different secret from the Observe
incident intake (`/api/incidents/intake`, `SHIP_INCIDENT_INTAKE_SECRET`):
each sender verifies against its own path.

The wire contract is Event v2 (v1 bodies are read by `status` alone):
`X-Teploy-Signature: sha256=<hex HMAC-SHA256(secret, "<unix-seconds>.<body>")>`
with the seconds in `X-Teploy-Timestamp` (refused outside ±300 s), and
the body's `delivery_id` as the dedupe key (it is signed; the
`X-Teploy-Delivery` header is the fallback), so a resent delivery collapses.
A delivery that fails to process is not remembered, so Dash's retry goes
through. What Ship does with each event:

- `incident_opened` / `incident_repeat` / v1 `down` — one incident per
  `incident_id` (fallback `rule_id`, then `monitor_id`); a repeat updates the
  open one, never a second record.
- `incident_recovered` / `status: "up"` — closes it as **recovered**, with
  Dash's message kept as the evidence; `reason: "retired"` closes it as
  **resolved**. Dash's own `recover_after` already judged recovery, so Ship's
  Observe recovery watch does not touch Dash incidents. A recovery that
  arrives while a diagnosis or remediation run is in flight is applied when
  that run settles.
- A recovery that arrives **before** its open (Dash retries a failed open
  with backoff) marks that `incident_id` settled; the late open is skipped.
- `kind: "test"`, and `source: "audit"` with no app — answered 200, nothing
  recorded.

**Attribution** binds an incident to one repository by its `app` (fallback
`service`, then `monitor_name`), matched exactly against the project's
**Teploy apps** (`teploy-ship project set <repo> --teploy-apps a,b`, or the
Projects page), then its **deploy app**, then its **Observe service**. No
match, or two projects claiming the name, parks the incident on
needs-attribution with the candidates listed.

**Auto-diagnose (opt-in, read-only).** With `SHIP_INCIDENT_AUTO_DIAGNOSE=on`
on the worker, a project that sets `--incident-auto-diagnose <minutes>` gets
the read-only diagnosis scan started for a Dash or Observe incident still
open and undiagnosed after that many minutes — once per incident, at most
`SHIP_INCIDENT_AUTO_DIAGNOSE_MAX_PER_HOUR` (default 3) per hour across the
deployment. A remediation run still starts only from an explicit authorize on
the Incidents page.

### Sibling discovery (Programme B)

The image carries `LABEL dev.teploy.product=ship`, so a Teploy Dash scanning
its fleet can find this container. What it confirms it with:

```
GET /.well-known/teploy.json
-> {"product":"ship","version":…,"instance_id":…,
    "dashboard_url":…,"capabilities":["dash_intake"]}
```

Unauthenticated, no secrets, grants nothing — it is how another Teploy
product recognises this instance *before* an admin connects anything. The
document mirrors Observe's (`teploy-observe` `cmd/observe/discovery.go`):

- **Default off**, and that is deliberate. Observe keeps this document off
  its internet-facing ingest listener; Ship has one port for both the
  dashboard and the HMAC-authenticated webhook receivers, and it may be the
  port you publish. `SHIP_DISCOVERY=on` on the **web** process is your
  declaration that this port is not internet-facing; until then the route
  answers 404 like any unknown path.
- `instance_id` is generated once and persisted in the store (config key
  `SHIP_INSTANCE_ID`), so it survives container replacement — and a restored
  copy claims to be the original. Before running a restored copy alongside
  the original, remove that config key (Settings shows it as a runtime
  config entry) so the copy takes a new identity. Observe automates this
  with `observe reidentify` because it must also revoke service tokens;
  Ship mints nothing yet, so the manual step is the whole job.
- `dashboard_url` is `SHIP_DASHBOARD_URL`, falling back to `SHIP_PUBLIC_URL`
  (one port serves dashboard and webhooks, so the public URL *is* the
  dashboard URL). Never taken from the request's Host header; empty means
  unknown and the client must ask.
- `capabilities` says only what a consumer can do next, conditioned on the
  wiring that makes it true: `dash_intake` appears only while
  `SHIP_DASH_INTAKE_SECRET` is set.

### Connecting Ship to Akiroo

Akiroo is a workspace; Ship is the thing that does the work. The hop
between them runs in **one direction only: Ship pulls.**

There are two ways to establish it. The browser-mediated connect is the
normal one; the environment variables remain for installs that prefer
their configuration in the manifest.

**Connect from the browser (no redeploy).** **Ship starts it.** Sign in
to Ship's dashboard as an **admin**, open **Settings, System, Akiroo**
and follow **Connect a workspace** (or go straight to `/connect`). Type
the workspace address, press **Start connect**, and Ship sends you to
that workspace's approval page. Approve there as an owner and the browser
comes back to Ship, which exchanges the approved handshake for a pull
token **server-side** — the token never travels through the browser. The
worker picks the connector up on its next poll, within seconds. Nothing
is redeployed and no secret is set.

**The direction is the security property, and it is worth knowing why.**
The first version had Akiroo start the handshake and Ship approve it,
guarded by a pairing phrase. That could not be made safe: whoever starts
the flow holds the code, so an attacker with any workspace held both the
code and the phrase derived from it, and a mailed link plus a phrase was
enough to bind someone else's Ship to their workspace. Reversing it fixes
that structurally rather than by adding a check — Ship completes only a
handshake it started and holds local state for, so an unsolicited
"re-authorize your Ship" link now lands on a Ship with no matching row
and is refused, with no credential requested and nothing stored.

The browser carries a request id and a **challenge** (the sha256 of a
verifier Ship keeps); the verifier itself only ever travels in the
server-to-server exchange. So even a fully observed browser leg — history,
access log, `Referer`, an extension with tab access — cannot be turned
into a pull token. Handshakes expire after ten minutes and are single-use.

On the way back the browser also carries a **delivery code**, which Akiroo
mints when the owner approves and sends only to the Ship address its
approval page displayed. The exchange requires all three — request id,
verifier, delivery code. That is what stops the remaining trick: an
attacker could otherwise start a handshake of their own, get an owner to
approve a page naming the owner's OWN familiar Ship, and then redeem the
token from their own server. With the delivery code they must choose
between naming the real Ship, which then receives the code they need, and
naming their own address, which is the unfamiliar host the owner is
looking at. Ship forwards the code to the workspace and stores it nowhere.

One more thing worth knowing if your Akiroo lives under a path prefix:
Ship addresses the workspace by its **full base**, prefix included, on
every leg — the approval link, the exchange and the ongoing poll. So the
address you type here and Akiroo's own `PUBLIC_BASE_URL` have to be the
same string, and the return leg refuses and names both values when they
are not.

**Or set two variables on the worker** (both or neither):

```
AKIROO_URL=https://app.akiroo.com
AKIROO_PULL_TOKEN=ship_pull_…
```

Mint the token once, in Akiroo, under **Settings, Connections, Teploy
Ship, Handing over work**. It is shown exactly once and only ever
compared thereafter; rotating it stops the old one immediately.

**Precedence, and why it is this way round.** A value stored by the
connect handshake WINS over the environment variable of the same name.
The handshake is the more recent deliberate act of an operator who was
looking at the connector at the time. The two values are resolved as a
*pair*, never independently — a stored URL is never paired with an
environment token, because that would send one workspace's live pull
token to another workspace's server every five seconds; a half-set pair
refuses to poll and says so. Settings, System, Akiroo names which source
is in effect for each value.

**Set `SHIP_CONFIG_KEY`** (the same value on the controller and every
worker; `teploy-ship join` carries it into a joined worker) and the stored
pull token is encrypted at rest, so a reader who can reach Ship's Nucleus
but not its environment does not get it. Rotating that key makes the
stored token unreadable — re-run the connect, which takes twenty seconds.

This is not on by default, and the reason is a real constraint rather than
an oversight: sealing is only useful if the process that READS the token
can open it, and that process is the **worker**, while the process that
completes the handshake is the **web** one. No existing per-install secret
reaches both — `SHIP_SESSION_SECRET` and `SHIP_WEB_TOKEN` are stripped
from every joined worker (`NOT_FOR_A_WORKER` in `src/join.ts`), the git
and model credentials are stripped from web (`WORKER_ONLY_SECRETS` in
`src/web-env.ts`), and `NUCLEUS_URL` is the address of the very store this
would protect. A key derived from any of them would work on a single box
and encrypt the token to nobody on a joined fleet. So it stays explicit,
and **Settings, System, Akiroo** states plainly whether the token is
sealed on this install.

**Ship needs only outbound HTTPS. No inbound port, no tunnel, no public
URL, no DNS record.** That is the point of the direction: a worker on a
VPS behind Tailscale, or on a laptop, participates fully. It also means
**Akiroo never holds a forge token** — Ship, which already has the
credential it opens pull requests with, is the one that creates the
issue.

What flows, both ways:

- Someone presses **Send to Ship** on an Akiroo work item. Ship collects
  it on its next sweep (the intake interval, default 5s), opens a
  `ship`-labelled issue on the project's repository, and proposes it —
  under the same dedupe key the forge webhook uses, so the two collapse
  into one task whether or not that repo has a webhook configured.
- A room agent asks a question of a repository. That is an outbox row of
  kind `scan` (`{repo, question, ref: "room-scan:<id>", model?}`); Ship
  enqueues a read-only `mode: "scan"` run for it and opens **no issue** —
  a scan is a question, not a work record. See `docs/scan.md`, "Scans from
  Akiroo".
- The run's outcome goes back as a signed run event. **This leg is not
  optional**: set `SHIP_NOTIFY_URL` to Akiroo's
  `/api/webhooks/teploy_ship/<org>` and `SHIP_NOTIFY_SECRET` to that
  connection's inbound secret (Akiroo, Connections, Teploy Ship, rotate
  secret — shown once). With the URL unset the notifier is disabled and every
  outcome is dropped silently, so Akiroo never learns a run finished; a
  deployment ran that way for a day before anyone noticed (2026-08-28). A pull request moves the work item
  to **review** with the link; a failure moves it to **blocked** with the
  reason. Every run event carries `origin` (`source`, `dedupe_key`, and
  `work_item_ref` — `work-item:<id>` for an issue that came from a work
  item, `room-scan:<id>` for a scan), which is what Akiroo routes on. A
  scan run additionally carries `mode: "scan"` and, once completed,
  `findings: { found, findings, errors, summary }` with `summary` the run's
  write-up truncated to 8000 chars; the payload stays under 64 KB, with
  any shortening noted in `errors`.
- Approving or denying a **parked run** from Akiroo's queue also travels
  by pull: if Akiroo has no reachable Ship URL configured — the normal
  case — it queues the decision and Ship collects it. A Ship that *does*
  have a public URL gets the decision pushed directly and nothing is
  queued.

Health check with no logs: if Akiroo's Connections card shows queued work
and **Last collected** is not moving, this worker is not polling. Check
the two variables above and that the worker process is up.

### CI auto-fix

Subscribe the repo's webhook to **workflow run** events (same endpoint,
same secret). A failed CI run on one of Ship's own PRs (head branch
`ship/…`) proposes a review task carrying the failure context; the run
reproduces the failure, fixes it on the PR branch, and pushes — deduped
per failing SHA, so one red check is one fix attempt.

## 3. Sandbox (required for tasks that arrive from outside)

The worker starts without one and warns. What it will not do is execute a
task that came from a webhook, a chat message, or an issue body — those
runs fail with the reason on the run.

The approval policy is a list of command regexes, which is a useful prompt
and not a boundary: the same effects are one `node -e`, `nc`, `find -delete`
or `getattr(os, "sys"+"tem")` away, and the agent writes the commands. On
the local executor the blast radius is the host and everything the worker
can reach. So untrusted work needs isolation — but the check belongs on the
run rather than on the process, because a worker that refuses to boot is a
worker whose operator sets the override and never revisits it.

Runs you launch yourself (`teploy-ship run`, `teploy-ship fix`, the
dashboard's new-run form) work unsandboxed. That is a person choosing to
trust their own machine. `SHIP_ALLOW_UNSANDBOXED_INTAKE=1` extends that to
external tasks on a genuinely disposable box.

### The audit trail

`teploy-ship audit` exports the run history as CSV or JSON — what ran, when,
from which intake source, **who asked for it**, **who approved it**, on which
worker, against which repository, what it cost, and what pull request it
opened.

```sh
teploy-ship audit --since 2026-08-01T00:00:00Z --format csv > runs.csv
```

Three columns carry the attribution, and the second is the one people skip:

| column | what it is |
|---|---|
| `actor` | stable id of whoever asked for the run |
| `actorKind` | how that identity was established — `user`, `cli`, `intake`, `unknown` |
| `approvedBy` | stable ids of everyone who granted an approval, in order |

**`actorKind` is not decoration, it is how much the name is worth.**

- `user` — an authenticated dashboard session. For SSO the id is `issuer#sub`,
  never the username, so the row keeps pointing at the *person* after a rename.
- `cli` — `user@host`, attested by the operating system of the machine the
  command ran on. A real operator, vouched for by their box rather than by Ship.
- `intake` — a handle a webhook payload asserted. The delivery signature proves
  the payload came from your forge; it does **not** prove the forge is honest
  about who wrote the issue. Trustworthy to the same degree your forge is.
- `unknown` — nobody could be named. Runs enqueued before attribution existed,
  and CI-triggered runs, where a machine asked and naming the pusher would put a
  real person on a run they never authorised.

`attributable` is `false` for exactly the `unknown` case, so a reader wanting
only accountable actions filters on one column. The footer of a human-readable
export counts them (`3 of 40 name nobody`) rather than printing a blanket
caveat.

**What it still is not:** proof. Ship records who a surface said was acting; it
does not re-verify a webhook's claim about authorship. An auditor should be told
what `actorKind` means, and `intake` rows are as good as the forge that sent
them — no better.

Retention is your storage's, not Ship's: the export reads the same durable
event logs the runs are made of, and nothing prunes them.

Attribution lives on the run's **metadata**, never in the recorded workflow
input. That is deliberate: every field in the input gates which steps a replay
expects, so putting the actor there would change how in-flight runs replay. You
can turn attribution on with runs already in the queue.

### Evidence on a `fix` pull request

`teploy-ship fix` runs the live loop with its own inline publish, so for a
while none of the verification chain was reachable from it: its pull request
body was the agent's summary and nothing else — the agent's own account of its
own work, which is the claim the finish gate exists because models get wrong.

It now attaches the same Verification section the worker does, from the same
code, using the same variables:

| piece | when it runs on `fix` |
|---|---|
| tests | `--tests`, or the default ask (on since 2026-10-18; `SHIP_TESTS=0/false/no/off` opts out) — plus `SHIP_TEST_COMMAND`. Run before the push, like the worker. |
| telemetry | whenever the three `OBSERVE_*` variables are set. A read is safe, so configuration is the ask. |
| preview | **`--preview` or `SHIP_PREVIEW=1` AND `SHIP_PREVIEW_DIR`.** Both, deliberately. |

The preview needs the explicit ask because it is the only one that changes the
world: it shells the `teploy` CLI with credentials that reach real servers, and
`fix` typically runs on a laptop where a stale `SHIP_PREVIEW_DIR` should not
quietly deploy anything.

None of it can fail the run — the fix is pushed and the PR is open before any
of this starts. And a surface wired for none of it adds *nothing* to the body,
rather than printing "not deployed, not measured, not tested" on every pull
request, which would train a reviewer to skip the section that sometimes
carries the real thing.

The sandbox daemon gives every run its own container with **default-deny
egress** — an internal bridge with no route out, plus an allowlist proxy
(package registries + GitHub built in) on the bridge gateway.

<a id="network-tiers"></a>
#### Three network tiers, and what each one genuinely cannot do

| tier | what the container joins | use it for |
| --- | --- | --- |
| `none` | no network at all | a run that must not reach anything. **It cannot `git clone`** — the clone happens inside the container — so no repo task can run on it. |
| `allowlist` | the internal bridge + the daemon's proxy | **the default.** Registries, Debian, GitHub, plus this repo's own entries. |
| `open` | ordinary egress | anything the box can reach. Operator-started work only — see the downgrade below. |

`egress` is the old spelling of `allowlist`; it is still accepted everywhere and
is still what Ship puts on the wire for that tier, so a daemon that has not been
upgraded keeps working.

**Unset means `allowlist`.** It used to mean the daemon's own default, `none`,
which is a sandbox that cannot clone — an install where nobody set
`SHIP_SANDBOX_NETWORK` could run no repo task at all and looked broken rather
than closed. `none` is still available; it is now a choice rather than an
accident.

**An externally-sourced task is never run on `open`.** A task that arrived
through a webhook, an issue body or a chat message is downgraded to `allowlist`
whatever the project record says, and the run page and `teploy-ship explain`
both say that it was. This is the same rule as the isolated-executor refusal:
the agent writes the commands, a stranger wrote the prompt, and unrestricted
egress out of a container holding a git credential is an exfiltration channel.
Full network access is for work an operator started.

**What is genuinely impossible on `allowlist`, not merely unconfigured:**

- **SSH remotes and `git://` cannot work.** The boundary is injected as
  `HTTP_PROXY`/`HTTPS_PROXY`, so only proxy-aware tooling is *filtered*;
  everything else has no route out at all, because the bridge is created
  `--internal` and has no default route. `git@forge:owner/repo` and
  `git://…` have nothing to dial. Use an HTTPS clone URL on the project record.
  No allowlist entry fixes this — there is no entry to add.
- **Only ports 80 and 443**, unless an entry names a port. `git.internal:3000`
  opens 3000 for that host; `git.internal` does not.
- A tool that ignores the proxy environment (a hand-rolled socket, some JVM
  defaults, `nc`) is not filtered — it is simply unreachable.

Per-repo entries live on the project record, so widening one repo widens nothing
else on the box:

```sh
teploy-ship project set tyler/my-gem --network allowlist \
  --egress-allow "rubygems.org,index.rubygems.org,.hex.pm,git.internal:3000"
```

Entries are `host`, `.suffix` or `host:port`, and they are UNIONED with the
daemon's built-ins, never replacing them. This is the answer to a Ruby, Java,
PHP, .NET or Elixir project failing its first dependency install; the remedy
used to be editing a systemd unit on the sandbox host, which widened the
allowlist for every project sharing it.

A run that is refused says so: the turn's row on the run timeline reads
`network blocked: <host>` with the remedy beside it, `teploy-ship explain`
leads with it, and the agent's own observation is annotated so it stops
retrying a wall and hands the host back instead of burning its turn budget.

A daemon that predates per-run entries ignores `egressAllow` rather than
rejecting the create — those hosts stay blocked, and now say so by name.

```sh
# on the server
install -m 0755 teploy-sandbox /usr/local/bin/
systemctl enable --now teploy-sandbox     # unit: serve --addr 0.0.0.0:7439
ufw allow from 172.18.0.0/16 to any port 7439 proto tcp   # teploy app net → daemon
ufw allow from 172.31.99.0/24 to any port 7443 proto tcp  # sandbox net → egress proxy
```

Extend the allowlist for EVERY project on this host via the unit env:
`SBX_EGRESS_ALLOW=git.internal:3000,.mycorp.dev` — entries are `host`,
`.suffix`, or `host:port`; portless entries open only 80/443. Prefer the
per-repo list on the project record (above) when only one repo needs a host:
this env widens the boundary for every project sharing the daemon, and it takes
a restart.

Point ship at it (in `teploy.yml` env or secrets):
`SHIP_SANDBOX_URL=http://172.18.0.1:7439`, `SHIP_SANDBOX_TOKEN=<token
from /var/lib/teploy-sandbox/token>`, `SHIP_SANDBOX_IMAGE=ship-sandbox-go:dev`
(pick your stack). `SHIP_SANDBOX_NETWORK` is optional and defaults to
`allowlist`. Those are the worker-wide defaults: a repo's project record
(dashboard Projects page, or `teploy-ship project set <repo> --image
ship-sandbox-node:dev --network allowlist --egress-allow rubygems.org`)
overrides the image, network tier, egress entries and limits for that repo's
runs.

**A Rust project (Nucleus in Neutron) is the worked example of why those
overrides exist.** The default images carry no `cargo`, so a run on a Rust tree
cannot build or test, and detection would pick the repo root's `go test ./...`
and report a green suite that never touched the crate. Build the Rust image on
the sandbox host (`images/build.sh rust` → `ship-sandbox-rust:dev`; rust
stable, node, python3, gcc, rustfmt, clippy; never the worker default) and put
everything Nucleus needs on its project record, sized for a 347k-line cold
build rather than for a small Go module:

```sh
teploy-ship project set http://100.108.123.49:49152/tyler/neutron.git \
  --image ship-sandbox-rust:dev --memory-mb 6144 --cpus 3 \
  --test-command "cd nucleus && cargo test --lib -q" --test-timeout-ms 3600000 \
  --egress-allow crates.io,static.crates.io,index.crates.io
```

`--lib` on purpose: Nucleus's integration tests are `--test-threads=1` and run
for hours; the pull request gate is the unit suite, the rest is CI's. On a
7.8 GB sandbox host a 6 GB cap means one such run at a time — set
`SHIP_MAX_CONCURRENT_RUNS=1` fleet-wide while Nucleus work is flowing, or give
the box memory, because there is no per-project slot count. Turn the
[warm cache](#warm-cache) on for it: a cold `target/` every run is the
difference between ten minutes and an hour. And if the daemon runs on a
different box than the worker, tell the worker so
(`SHIP_SANDBOX_HOST_MEMORY_MB`, `SHIP_SANDBOX_HOST_CPUS`, below): derived
limits are otherwise sized from the worker's own `/proc/meminfo`, which on a
29 GB worker and a 7.8 GB daemon host hands every run a 4 GB cap.

`SHIP_SANDBOX_URL` is a **list**. Comma-separated, it names several daemons;
each run is placed on the least-loaded healthy one, a host that refuses work is
skipped until it recovers, and a run already placed on a host that dies fails
with the host named rather than being silently moved (its workspace only ever
existed there). Adding a box is adding a URL:

```sh
teploy-ship join http://<controller>:7460 --secrets ship.env \
  --sandbox http://<new-host>:7439        # appended to the list, deduped
```

Each daemon has its own token in `/var/lib/teploy-sandbox/token`, so a pool
either shares one token or is joined a host at a time; `join` checks every URL
in the list and names the one that rejected it.

<a id="warm-cache"></a>
#### The warm repo cache

Clone + install is the fixed cost of every run, and the daemon can keep a
per-repo template — a ready clone with its dependencies installed — that each
run boots a private COPY of. Start the daemon with a cache root to enable it:

```sh
# unit: serve --addr 0.0.0.0:7439 --cache-root /var/lib/teploy-sandbox/cache --cache-max-gb 20
systemctl edit teploy-sandbox    # add the flags, then: systemctl restart teploy-sandbox
df -h /var/lib/teploy-sandbox    # the cap is LRU across templates, not a reservation
```

Ship uses it automatically: a repo run (not a PR run) asks for its repo's
volume, reuses the clone and dependency tree if one is there, and publishes the
volume back as the template when the repo is new or its lockfiles have moved.
The run timeline carries a `warm-cache` step saying which of those happened.

**Nothing about it can fail a run.** A daemon started without `--cache-root`
refuses the option, and the create is retried cold; a missing template is an
ordinary cold clone; a cache that cannot be written is reported on the timeline
and ignored. `SHIP_WARM_CACHE=0` on the dashboard and workers turns the whole
thing off — set it if a repo's cached tree is ever suspected of poisoning runs,
and drop that repo's template with
`curl -X DELETE -H "authorization: Bearer $TOKEN" $SHIP_SANDBOX_URL/v1/warmcache/<slug>`.

<a id="snapshot-gc"></a>
#### Snapshot housekeeping (park images)

Every park takes a snapshot image (`teploy-sbx-snap:*`) and the restore that
ends the park never deleted it: merge-park and delegate-park images
accumulated by the hundred on long-lived hosts. The worker now sweeps them
(`src/snapshot-gc.ts`), once a minute like the warm-thread sweeper: an image
is deleted only when the run that took it is terminal (completed, failed or
cancelled — a run parked at a decision KEEPS its image, that is what it
restores from) and no live warm-thread record points at it (a merge-park
image that became its thread's warmth survives until that record expires).
Deletion failures are logged as `[snapshot-gc]` lines and retried the next
pass; they never affect a run.

Notes for operators:

- The sweeper is active only when every host in `SHIP_SANDBOX_URL` supports
  explicit snapshot deletion (the same all-or-nothing rule as taking them).
- Each pass examines the newest 200 runs only. Images of runs older than
  that — including the backlog from before this sweeper existed — are not
  reached: clean those once by hand on each sandbox host
  (`docker images 'teploy-sbx-snap:*'` then `docker rmi` what no live
  thread-warm record names).
- Watching a host: `docker images 'teploy-sbx-snap:*' | wc -l` should fall
  to roughly (live warm records + parked runs' images) after the first
  passes.

<a id="sandbox-images"></a>
### Sandbox images

`images/` is where a run's container comes from. `install.sh` builds them for
you; to build or rebuild by hand, **on the server** (the images must exist on
the machine whose docker daemon creates run containers):

```sh
images/build.sh                       # go + node, every harness baked, :dev
images/build.sh go                    # just the Go image
images/build.sh --harness none node   # a plain pnpm sandbox, native runs only
images/build.sh --tag v3 --harness claude-code go
```

| Image | Carries |
|---|---|
| `ship-sandbox-go:<tag>` | Go 1.25, node 22 + npm, git, python3, plus the declared harnesses |
| `ship-sandbox-node:<tag>` | node 22, pnpm (pinned), build-essential, git, plus the declared harnesses |
| `ship-sandbox-harness:<tag>` | alias of `ship-sandbox-go` when harnesses were baked — the name existing workers already carry |

Every version is pinned in `images/versions.json`: base images by digest, the
harness binaries by exact npm version. That file is the single source of truth
— `src/harness.ts:HARNESS_PACKAGES` mirrors it and a test fails when they
drift, and `build.sh` refuses to build if a Dockerfile's `ARG` default has
wandered off.

**The opencode pin is the 2.x line (D6)**: `@opencode/cli@2.0.26` — the 1.x
`opencode-ai` package ends at 1.19.3 and 2.x moved to a scoped package. An
image that still bakes the old `opencode-ai@1.18.23` keeps working (the
adapter drives both contracts and picks by the binary's reported version);
rebuild when you want v2's session-resume steering, which the 1.x line cannot
do.

**Runs are not root, and cannot become root.** Every image defines `ship`
(uid 1000, home `/home/ship`) and owns its toolchain caches (`GOPATH`,
`CARGO_HOME`/`RUSTUP_HOME`, corepack's pnpm; the pnpm store and `GOCACHE`
live in the home). teploy-sandbox runs each container as that user unless
the project opts into root — `teploy-ship project set <repo> --sandbox-user
root` (`default` clears it), or `sandbox_user: "root"` on Akiroo's project
row — the way GitHub Actions runners and devcontainers work: permission
tests that root silently passes (chmod 000, then expect EACCES) behave.
**Since the 2026-12 audit there is no sudo** (it used to be passwordless,
which let agent code replace `git` or `sh` for Ship's own credentialed
steps): a repository whose suite needs root opts in with `--sandbox-user
root`, and packages a suite needs belong in the image. PATH lists the
root-owned system directories before the user-owned `GOPATH/bin` and
`CARGO_HOME/bin`, and each image build fails if anything ahead of `/usr/bin`
is writable by `ship`. The images carry no `USER` line; the daemon picks per
run, and an image without the account (an older build, a project's own
image) still runs as root. Rebuild the images (`images/build.sh`) to pick
this up.

**Go is pinned to 1.25, not 1.24.** Three repos need 1.25, and on a 1.24
sandbox every Go pull request arrived marked `tests: failed` on 2026-08-26 — a
base-image mismatch that reviewers read as the agent's fault, and it cost a
day. Do not pin it back; a test enforces this.

### Harnesses: declare, then bake

A harness is the program that edits the tree — `native` (Ship's own loop, which
needs nothing installed), `claude-code`, `opencode`, or `codex`.

Declaring one and installing one are separate acts, deliberately:

- **Declare** on the project record — the Projects page's *harness* field, or
  the worker-wide `SHIP_HARNESS`. `enqueueRun` resolves it to an id + contract
  version and records it in the run input.
- **Bake** into the image with `images/build.sh --harness <id>`.

Nothing installs a harness at run time, and it is not an oversight. A run-time
install needs the sandbox to reach npm — the egress hole default-deny exists to
close — and it lets the binary drift under a running worker. `selectAdapter`
(`src/harness.ts`) refuses to replay a run under a harness version other than
the one its log recorded, so drift does not merely change behaviour, it makes
old runs unreplayable.

A run whose declared harness is missing from its image records a
`harness-preflight` step that says so, names the build command, and ends the
run without spending anything.

**Steering an external harness (D6/D7)** needs nothing extra at deploy time:
the run records the vendor session id (`opencode --session`, claude's
`session_id`), and operator notes are delivered by resuming it — one more
exec per batch, recorded like every other step. The steer box on the run
page appears for it as soon as the run's harness contract is 2 or later; see
docs/adapters.md for the exact semantics and the 1.x refusal.

**Sealed harness credentials (H2, `SHIP_HARNESS_CRED=on`).** With the flag on
(set it on BOTH web and worker — enqueue admits, the worker delivers), the
Projects page stores an API key per project and harness profile, sealed with
`SHIP_CONFIG_KEY`. The run input records only references (project, profile,
env name, version); the worker unseals at exec time and hands the value to the
harness through the exec env. Enqueue refuses, before the run exists, a
profile with no credential and any provider host the routing policy does not
permit — including hosts an `OPENCODE_CONFIG_CONTENT` blob declares (baseURLs,
remote MCP servers, remote `instructions` URLs); a blob that names an npm
provider package, plugins, a local MCP command, or leaves session sharing on
(`share` other than `"disabled"`, legacy `autoshare: true`) is refused. Flag
off: nothing is stored, admitted or recorded, and inputs are byte-identical.

**The forwarded-credential scan (`SHIP_CREDENTIAL_SCAN`, default `on`).** Runs
for every run, flag or not: before a push and before any snapshot image, Ship
looks for the exact credential values the run was handed: verbatim (each
distinctive line of a multi-line value) or base64-encoded at any byte offset,
followed by anything (so `echo $KEY | base64` and a key inside a larger
encoded blob both match). Only unwrapped base64 is matched: a long value
encoded with line wrapping (GNU `base64` breaks at 76 columns) is not.
The push scan stages the tree and reads `git diff --cached` plus `git log -p`
since the base commit recorded at checkout (fetched from the remote before the
agent runs, so moving `origin/<base>` inside the sandbox cannot narrow it; the
push counts its commits from the same sha), with replacement refs ignored, so
it judges exactly what would ship. The snapshot scan walks the workspace
(gitignored files included), `/tmp`, `/var/tmp`, the vendor session stores of
the run's harnesses under the container's `$HOME`, and bounded home leak
sites: `$HOME` two levels deep (`~/.npmrc`, `~/.git-credentials`,
`~/.gitconfig`, `~/.netrc`, shell history, `~/.docker/config.json`, ...),
`~/.config` four deep, and `~/.cache` three deep with bulk caches (go-build,
pip, ms-playwright, huggingface, torch, node-gyp) pruned, files over 1 MiB
(256 KiB in `~/.cache`) skipped. It reads regular files only (POSIX `find` +
`grep -F`, BusyBox images included). A finding refuses the push or skips the
image and names the credential, never the file or value. A scan that could
not run (timeout, unreadable root, a failing producer) is never a pass: the
push is held and the step retried with "the credential scan could not run:
<reason>", not a request to rotate anything; before any snapshot after such a
failure, the scan's temporary needle files are swept in a separate exec, and
if that sweep cannot be confirmed the image is refused even under `warn`. Values: `on` refuses; `warn` records the would-be refusal on the
`repo-push` / `thread-snapshot` step (the merge-park snapshot logs it) and lets
the push or snapshot proceed; `off` skips the scan. Any other value means
`on`. `warn` and `off` are for an image the scan misjudges while it is being
fixed — they let a leaked key leave the sandbox.

<a id="test-detect"></a>
### Detecting the test command

A repo used to owe Ship a `teploy-ship evidence set <repo> --test-command …`
before a single pull request could carry a suite result, and the worker-wide
`SHIP_TEST_COMMAND` is by construction wrong for every repo but the one it was
written for. So when a repo has no explicit command, Ship reads its root **at
enqueue** and infers one:

| Signal | Command |
|---|---|
| `package.json` with a real `scripts.test` | `<pm> install… && <pm> test` — pnpm/yarn/bun/npm from `packageManager` or the lockfile |
| a `Makefile` with a `test:` target | `make test` |
| `go.mod` | `go test ./...` |
| `Cargo.toml` | `cargo test` |
| pytest config (`[tool.pytest…]`, `pytest.ini`, `conftest.py`, `tox.ini`) | `python3 -m pytest -q` |

Notes that matter:

- **An explicit entry always wins.** The Projects page's *test command* field
  and `teploy-ship evidence set` both still do exactly what they did.
- **The JS commands include the install.** The suite runs in a container over a
  fresh clone, so `pnpm test` with no `node_modules` would report FAILED for a
  suite that never executed.
- **npm's placeholder is not a suite.** A `scripts.test` that is still
  `echo "Error: no test specified"` falls through to the next signal.
- **It happens at enqueue, never at execution.** Evidence is materialised into
  the run input so a replay runs the command the log was written under. Reading
  the tree at execution time would let a repo change between enqueue and replay
  and silently run a different suite.
- **It reads the forge API, not a clone** — one root listing plus at most three
  small files, against an origin the allowlist names. An origin the allowlist
  does not name is not contacted at all, authenticated or otherwise.
- **A wrong guess is bounded.** With `SHIP_TESTS_FEEDBACK` on (the default),
  the same command runs as a baseline *before* the agent edits anything, so a
  command the sandbox cannot run is reported as pre-existing breakage rather
  than blamed on the run.
- Detection is memoised per repo for ten minutes so a webhook burst is not four
  forge round trips per event.

## 4. Codebase indexing (optional)

Give the agent semantic code search: any OpenAI-compatible
`/v1/embeddings` endpoint works. The gateway proxies one — its
`teploy.yml` ships an Ollama accessory:

```sh
# once, on the gateway box
docker exec ship-gateway-ollama ollama pull nomic-embed-text
```

Then set `SHIP_EMBED_MODEL: ollama/nomic-embed-text` in ship's env
(SHIP_EMBED_URL/_KEY default to the gateway settings). Repo runs index
the clone incrementally (file-hash diff) into Nucleus vectors and the
agent gets a ```search action.

## 5. Security model (what protects what)

- **Label gate**: only `ship`-labeled issues/PRs ever become tasks;
  webhooks are HMAC-verified.
- **Approvals**: destructive/network/privilege actions park the run for
  a human decision (dashboard or CLI); plan-preview (`--plan` / the
  "plan first" checkbox) parks before anything runs at all.
- **Injection defense**: external task text is framed as
  data-not-instructions; matched injection patterns surface as an
  `injection-guard` step on the run timeline.
- **Egress**: sandbox runs can only reach allowlisted hosts; everything
  else has no route.
- **Secrets**: in a sandbox, agent commands run in their own container,
  which holds none of the operator's env secrets. On the local executor —
  the default install, with no sandbox daemon — they run in the worker
  container as the worker's own user: Ship removes the secret variables it
  knows from each command's environment, but that is a filter, not a
  boundary. The same user can read the worker process's environment
  (`/proc/<pid>/environ`), the data volume, and the store with the worker's
  credentials. Treat a no-sandbox install as operator-only (§3). Git tokens
  are picked per host (Forgejo vs GitHub).
- **The web container's environment**: teploy injects an app's secrets into
  every process, so the dashboard container is started with the worker's
  forge and model credentials too. The web process keeps an *allowlist*
  (`src/web-env.ts`): the keys the web process reads (generated from the
  flag reference over the web app's import graph,
  `src/web-env.generated.ts`), the non-secret harness settings, and the
  system and PostgreSQL client variables (`PG*`: the store password rides
  `PGPASSWORD`), minus the worker-only credentials (`SHIP_GIT_TOKEN`,
  `SHIP_GIT_TOKENS`, `SHIP_GITHUB_TOKEN`, `SHIP_SANDBOX_TOKEN`,
  `AI_GATEWAY_KEY`, `SHIP_EMBED_KEY` and every harness credential such as
  `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CODEX_API_KEY`). The image's
  entrypoint applies the same list to PID 1 before it starts node when the
  command is `web`, so `/proc/1/environ` does not hold them either; any
  other command, the worker included, starts with its environment
  untouched. The names (never the values) of the removed credentials are in
  `SHIP_WORKER_ONLY_SECRETS`, so Settings shows them as set on the worker. A
  variable the web process needs must be one the code reads: anything else
  set on the deployment is not passed to it. Per-process environment in
  teploy would keep the worker secrets out of the web container entirely;
  until then this is the boundary.
- **Spend**: per-source daily budgets + global concurrency caps.

### Forge co-location

A worker **refuses to start on the forge's own box**, and says exactly what it
detected. The reason is not hypothetical: the sandbox egress allowlist permits
the forge by design — a run has to clone and push — so on the forge's machine
that permission is a local hop to every repository and every credential it
holds, with one container boundary between them instead of a container boundary
plus a network. `SHIP_ALLOW_FORGE_COLOCATION=1` overrides it, and the override
is logged on every start.

Four checks, in order (`src/colocation.ts`): the origin is loopback; it resolves
onto this process's own interfaces; **the forge's port answers on this process's
own default gateway** — a container's gateway is the docker bridge on its host,
so this asks "is the forge on my box?" and costs one TCP connect; and the same
question asked from inside a sandbox, which is the right question once
`SHIP_SANDBOX_URL` names hosts the worker is not on.

The third check exists because the fourth is inert on the standard deployment: an
egress sandbox network is docker-`internal`, so a run container has no default
route at all and the sandbox-side probe can never find its host. `join` runs the
same detector before it writes anything, so a first join on the wrong box fails
with the explanation rather than with a worker that exits during startup.

## Day-2

- `teploy deploy -d prod` redeploys (plain `teploy deploy` when your
  `teploy.yml` names its own server); secrets persist. Run state lives in the
  store (the postgres accessory's volume) — containers are disposable.
- The data volume (`/deployments/ship/volumes/ship-data`, mounted at `/data`)
  must be owned by uid 1000. `install.sh` does it on a fresh install; a volume
  teploy creates later is root-owned, and every file-backed shadow then
  records nothing (2026-10-16 incident). Fix: `chown 1000:1000
  /deployments/ship/volumes/ship-data`. Web and worker log an ERROR at
  startup when it is wrong, and `teploy-ship doctor` fails `data-dir-writable`.
- The store image is pinned (`pgvector/pgvector:0.8.0-pg17`): bump it
  deliberately with `teploy accessory upgrade postgres <image>`. A pgvector
  release within pg17 is low-risk; a PostgreSQL major version is a
  dump/restore, not a redeploy. (A legacy Nucleus install upgrades its
  `nucleus` accessory the same way.)
- CI runs on Forgejo Actions (`.forgejo/workflows/ci.yml`) with a
  sibling-Neutron checkout — register any docker-labeled runner.

## Security-relevant settings

These have defaults that are safe but restrictive; the first is the one a
new deployment actually has to set.

| Variable | Default | What it does |
|---|---|---|
| `SHIP_GIT_TOKENS` | unset | JSON of origin → token: `{"https://github.com":"ghp_…","https://git.example.com":"…"}`. **This is the recommended way to configure credentials**, and it doubles as the allowlist — naming an origin here says Ship may talk to it, so there is no second variable to remember — unless `SHIP_REPO_ALLOWLIST` already names that origin more narrowly (`https://github.com/your-org`), which then stands. |
| `SHIP_REPO_ALLOWLIST` | derived from `SHIP_GIT_TOKENS` | Only needed when you use the origin-less `SHIP_GIT_TOKEN`, which has no host attached and would otherwise go wherever a URL says. Comma-separated, and can be narrower than an origin: `https://github.com/your-org`. |
| `SHIP_GIT_TOKEN_ORIGIN` | unset | Binds `SHIP_GIT_TOKEN` to ONE origin (`https://git.example.com`). Without it, the single token is sent to every allowlisted origin — a run on a second forge is handed the first forge's token (audit 2026-12, S-5). Set, the token is sent to no other origin (an allowlisted repository elsewhere is cloned with no credential; the worker logs a startup warning while an unbound token would reach more than one origin). It only binds the token: it does not add to the allowlist, so external work still needs `SHIP_REPO_ALLOWLIST` (or a `SHIP_GIT_TOKENS` entry). A value that is not an origin binds the token to nothing: it is sent nowhere until fixed. |
| `SHIP_GIT_OUTSIDE_SANDBOX` | on | Credentialed clone/fetch/push run on the worker in a Ship-owned staging repository (`SHIP_GIT_STAGING_DIR`, default `/data/git-staging`); objects reach the workspace as git bundles, capped by `SHIP_GIT_BUNDLE_MAX_BYTES` (256 MiB) and uploaded to the sandbox in parts of at most 32 MiB (the sandbox daemon accepts 64 MiB per file). The forge token never enters the agent's container. The worker image needs `git` (it has it) and network reach to the forge; `/data` must be writable by the worker. `off` is an escape hatch back to the in-container path. |
| `SHIP_HARNESS_CRED` | unset | `on` enables sealed per-project harness credentials and the enqueue-time destination gate for external harnesses (see *Sealed harness credentials* under Harnesses). Set on both web and worker. |
| `SHIP_CREDENTIAL_SCAN` | **on** | The forwarded-credential scan before every push and snapshot. `warn` records and proceeds, `off` skips; anything else is `on`. See *The forwarded-credential scan* under Harnesses. |
| `SHIP_ALLOW_UNSANDBOXED_INTAKE` | unset | Lets externally-sourced tasks run without a sandbox. Only for a disposable box. |
| `SHIP_MODEL_PRICING` | unset | JSON of model → rates for a model Ship does not ship a price for: `{"my-model":{"inputPer1M":2,"outputPer1M":8}}`. Without it an unrecognised **hosted** model is charged the highest known rate so the spend cap cannot fail open. |
| `SHIP_LOCAL_MODEL_PREFIXES` | `ollama/ local/ lmstudio/ vllm/ …` | Model prefixes that run on your own hardware and therefore cost nothing. Extend if your local runtime uses a different prefix. |
| `SHIP_QUOTA_MODEL_PREFIXES` | unset | Model prefixes billed as a flat subscription (`zai/,zai-coding-plan/`). Their runs are counted in the unpriced ledger, not priced. Precedence: an explicit `SHIP_MODEL_PRICING` entry for a model beats a prefix match here, so a model you have declared a rate for is priced; a prefix beats only the built-in table. |
| `SHIP_REQUIRE_EDIT` | **on** | Hold a finish declared over an unchanged tree, bounded at two holds, on the **durable** path — the one a webhook launches. On by default since 2026-08-20, because without it a production run can finish "fixed" having written nothing and open a pull request that says so. Set to `0` to turn it off. A run that takes the hold and still has not edited eight turns later ends there rather than running to the step cap. Only newly-enqueued runs are affected: the flag is written into the run input, so anything already enqueued replays exactly as it was recorded. See `docs/MODELS.md` §3. |
| `SHIP_INCIDENT_FIX` | unset | `on` gates an authorised incident remediation on a REPRODUCING TEST (EV6, E7.2 W2): a run enqueued by the incident page's authorize action (explicit human approval only in v1 — Decision 13; no policy or event rule can reach it) records `requireReproTest` and gains the `repro-test` publish step — the changed test files run on the base revision (must FAIL) and on head (must PASS) with the project's own test command, and anything but `reproduced` (`does-not-reproduce`, `no-test-change`, `unavailable`, `fails-on-head`, `errored`) still publishes the draft pull request but HOLDS it at the merge boundary with the outcome named; an approval cannot silently clear the hold. The incident record links the outcome (`remediation.outcome.repro`). The gate implies `changeClass` and `mergeGate`, so their explicit `false` is refused at enqueue. Accepts only `on` (the `SHIP_STEER_REPLY` grammar); unset or any other value drops the option entirely — no input field, no step, and a remediation enqueued before the flag replays byte-identically. Set it on BOTH web and worker (the web container enqueues the remediation run). |
| `SHIP_LOOK` | on (unset) | Offer the ```look action (S12, text-first browser perception): the agent observes the run's own in-sandbox browser session as accessibility-tree text with `[ref=eN]` labels — `find=`/`ref=`/`depth=` narrow it structurally. On since 2026-10-18 (`0`/`false`/`no`/`off` disables) and byte-identical when off: the action is not parseable and the prompt does not mention it. Needs a sandbox image with Chromium + the pinned Playwright (`images/build.sh node`); refused on runs whose recorded network tier is `none`, and on the `open` tier unless the run was enqueued with plan review (`input.plan` — the perception input's D3 rule: open tier plus a browser requires a reviewed plan). Observations arrive wrapped in the `<untrusted-content>` data frame the system prompt already declares. Materialised into the run input at enqueue (it admits a `turn-N-look` step), so only newly-enqueued runs get it and replays return the recorded snapshot without launching anything. |
| `SHIP_LOOK_IMAGE_MODEL` | unset | Image mode for ```look (S12 gated slice): ```look image=on captures a viewport PNG of the same settled render as the text snapshot, **in addition to** it — text stays primary. The value names the vision-capable model the pixel-carrying turns route to (owner decision 2026-10-15: `glm-5.3-flash` on the zai plan, `docs/DECISIONS_OPEN_2026-10-04.md`; Anthropic/OpenAI the fallback). Only takes effect with `SHIP_LOOK` on. The screenshot lands as a temporary `look-image` artifact (PNG allowlist, sha256, the screenshot retention, data-class tag) and the observation message carries the ImagePart built from the stored bytes beside the fenced text; only the newest 2 screenshots stay in message history as ImageParts, older collapse to a digest placeholder. Materialised as `input.lookImage` at enqueue — it admits the `turn-N-look-image` step — so replays re-read the artifact instead of re-screenshotting, degrading to text + digest once retention has taken it. **Hard rule (D4):** look-image artifacts are never attached to pull requests — `uploadPrAsset` refuses the class outright, the stricter-for-now superset of "no public-mirror PRs" until a repo-level mirrors-publicly flag exists. UNSET, an image look refuses with a message naming this variable — never a silent blind call to a model that cannot see. The live (`swebench`) loop refuses image looks; it has no artifact store or replay. |
| `SHIP_LOOK_IMAGE_MAX` | `3` | Per-run cap on image looks (screenshots), materialised as `input.lookImage.max`. At the cap, an image look refuses loudly naming this variable; the text snapshot keeps working. Junk values fall back to the default rather than disabling the mode. |
| `SHIP_DELEGATE` | on (unset) | Offer the ```delegate action (S20/S22, bounded child work): the agent spawns ONE child run — a READ-ONLY SCAN run carrying its lineage (`parentRunId`, the task root) and its gates (trust, network tier, spend source, all copied from the parent's recorded input, never widened; nothing change-shaped is copied) — then parks until the child finishes and merges its summary back as its next observation, a recorded CONTEXT TRANSFER on the `turn-N-delegate-wait` step. Since the 2026-10-17 live finding, children NEVER edit, push or open pull requests (scan mode: publish gate disabled, ```edit/```create refused), never park on a human decision (asks not offered and refused by name; approval-required actions denied automatically with the reason recorded), and the parent remains the only writer producing the single PR — the child's deliverable is the findings/answer/proposed-patch report in its summary. On since 2026-10-18 (`0`/`false`/`no`/`off` disables) and byte-identical when off: the action is not parseable and the prompt does not mention it. The park reuses the ask machinery's snapshot/restore over the engine's sleeping-run wake (the worker already wakes sleeping runs), so no new sweep or wake source exists; a parked parent releases its slot and repo lock, and the child rides the ordinary admission. Children are marked `delegateChild` and can never themselves delegate (refused by name), and the flag never reaches them even with this set. Materialised into the run input at enqueue (it admits the `turn-N-delegate-*` steps), so only newly-enqueued runs get it and replays return the recorded transfer without touching the child. Suppressed on scans. See `docs/COORDINATOR_DESIGN.md`. |
| `SHIP_DELEGATE_MAX` | `2` | Hard cap on delegated children per TASK ROOT, counted from the root's delegation ledger (a config-store record; same-process claims serialise under the file lock, cross-process the deterministic child id plus the launch journal is the boundary). Refusals reach the model as an observation, never a failed run. Clamped to at most 16; junk values fall back to the default. |
| `SHIP_DELEGATE_WAIT_MS` | `1800000` | How long a parent's delegate-wait may poll (30s apart) before it gives up on the child and records the honest "child did not finish" context transfer (status `timeout`) instead of parking forever — the backstop for an orphaned or lost child. Decided inside the recorded wait step, so replay reads the recorded result, never a recomputed clock. `0` is honoured (one poll, then give up); junk falls back to the default; clamped to at most 6 hours. |
| `SHIP_DELEGATE_TARGETS` | unset | Where a delegated child may run (DT2): an allowlist of targets the parent names with ```delegate target=<id>. JSON `[{"id":"glm","harness":"native","model":"zai/glm-5.3"}]` (or `{"glm":{"harness":…,"model":…}}`), or the simple list `glm=native:zai/glm-5.3,cc=claude-code:glm-5.3`. Ids are lowercase letters, digits, `.`, `_`, `-`; harnesses must be known; a malformed value allows nothing. A project narrows it with `teploy-ship project set <repo> --delegate-targets <id,id>\|none` (`""` clears back to the whole list). Every targeted spawn runs the routing policy's data-class gate (destination, then retention, then the rest of `whyNot`) **whatever `SHIP_MODEL_ROUTING` is set to**: with no `SHIP_MODEL_ROUTING_POLICY` loaded, every target is refused; a model the policy does not list is refused; the task facts are `SHIP_MODEL_ROUTING_DATA_CLASS` / `_DESTINATIONS` / `_MAX_RETENTION` (default `private`, nothing allowed). An external-harness target must name the model this deployment configures for that harness (`SHIP_HARNESS_MODEL[_<ID>]`), and the provider host its forwarded env selects must equal the policy entry's destination host. Each refusal reaches the parent as an observation naming its code. An admitted child records `delegateTarget` (target, policy version, file digest, destination) in its input, executes on the target's model (`input.model`) and is priced on it, and gets a `selection` row in `ship_model_segments`. Offered targets are materialised into the parent's input at enqueue (`delegateTargets`, only with `SHIP_DELEGATE` on), so set it on both web and worker; a delegation without `target=` is unchanged. |
| `SHIP_STEER_REPLY` | on (unset) | Two-way steering on the native loop (D2, S03/S13). On unless explicitly turned off: unset means on, `0`/`false`/`no`/`off` disable (the `SHIP_THREAD_VIEW` grammar). With it: the agent may write a ```reply block before its action — a message into the operator's thread that does not end the turn or pause the run (read off the recorded think text, no step of its own); each operator message carries a mode — `steer` (default, today's behaviour: applied at the next turn boundary) or `queue` (held until the agent's next checkpoint: the turn after it posts a reply, or its next ```finish, which the message then holds); and an operator **interrupt** stops the in-flight action at its next safe point — before it starts (effect recorded `not done`), or, for a python kernel cell, by a real cancel (effect `unknown`). A running bash command or edit **cannot** be cancelled (the executor contract has no abort): it runs to completion, is recorded `done`, and the interrupt is delivered right after. The run page's steer composer gains a steer/queue toggle and an interrupt button on such runs; queue and interrupt are refused for runs enqueued without the flag; the thread view (`SHIP_THREAD_VIEW`) shows agent replies, modes and interrupt effects. Byte-identical when off: prompt, parse and step sequence unchanged. Materialised into the run input at enqueue (`steerReply`; it admits the `turn-N-held` / `turn-N-finish-held` steps), so set it on BOTH web and worker (the web container enqueues UI tasks) and only newly-enqueued runs get it. Queued messages and interrupts live in their own lazily-created table (`ship_steer_held`); plain notes stay in `ship_steer`. See `docs/STEERING_DESIGN.md`. |
| `SHIP_FORK` | on (unset) | Offers **Fork run** on a settled run's page (DF1, `src/fork.ts`); on since 2026-10-18, `0`/`false`/`no`/`off` disables: a fork is a NEW task that carries the source's recorded history as text (the D3 prior-run context, materialised into its task at enqueue), starts a new `ship/<forkRunId>` branch at the source's last recorded pushed commit — or the default branch when it pushed nothing, which the task says — and opens a pull request of its own; the source run's PR and branch are untouched (that is the difference from a follow-up, which edits the same PR). Only `completed`/`failed`/`cancelled` runs, or one parked at its merge review, may be forked; anything else in flight is refused by name (`FORK_SOURCE_NOT_SETTLED`, naming the run and its state) inside the enqueue, so every surface — page, HTTP API (`fork` in `examples/http-client.mjs`), a future CLI — gets the same refusal and a stale tab cannot fork a resumed run. Authority is the follow-up's (`approve`: editor or above, actor recorded). Lineage is recorded as `input.forkOf` — never `parentRunId`, because a fork is its own task root — and shown on the run page and in the thread view. Admits NO workflow step, so runs without it replay byte-identically and a fork shares the fingerprint of the equivalent non-fork run; set it on BOTH web and worker (the web container enqueues the fork). |
| `SHIP_MCP` | unset | `on` offers the MCP client in the native loop (D1, `docs/MCP_DESIGN.md`) for repos whose project record declares servers (`teploy-ship project set <repo> --mcp <json\|file>`): each server carries its S24 manifest and the administrator's grant. Tools are offered only when the server lists them, the manifest declares them and the grant covers every declared effect/host/scope (read-only by default; write tools need an explicit grant); undeclared tools are refused. The agent calls ```mcp mcp.SERVER.TOOL with JSON arguments; each call is a recorded `turn-N-mcp` step (replay never re-contacts the server) whose output is capped, scrubbed and framed as `<untrusted-content>`. stdio servers run INSIDE the run's sandbox (per call, needs `node` in the image, may not declare secrets); remote streamable-HTTP servers are called from the worker through the resolved-address check and a pinned fetch. Off by default and byte-identical when off: the action does not parse, the prompt does not mention it, no step is admitted. Materialised into the run input at enqueue (with the data class, `SHIP_MCP_REMOTE_HOSTS`, `SHIP_MCP_REMOTE_PORTS`, the `SHIP_TOOL_MANIFEST` mode and `SHIP_MCP_REMOTE_PRIVATE`), so only newly-enqueued runs get it. Suppressed on scans. With `SHIP_TOOL_MANIFEST=on` a call that contradicts its declaration (e.g. the server marks a declared read-only tool destructive) is refused; `shadow` records it and proceeds. |
| `SHIP_MCP_REMOTE_HOSTS` | unset | Deployment allowlist for remote MCP servers (comma-separated hosts; `*.example.com` covers subdomains). A remote server is contacted only when its host is here AND in its project grant's hosts. Unset = no remote MCP server is ever contacted. |
| `SHIP_MCP_REMOTE_PORTS` | unset | Remote MCP ports beyond the scheme default (comma-separated integers). A remote MCP server whose URL names any other port is refused before a connection is made — the URL's own port is never trusted as permission. Unset = only 443 (https) / 80 (http). Materialised into the run input at enqueue like `SHIP_MCP_REMOTE_HOSTS`, so already-enqueued runs keep the ports they were recorded with. |
| `SHIP_MCP_REMOTE_PRIVATE` | unset | `allow` lets remote MCP servers that declare `private` in their `dataClasses` receive runs whose project data class is `private` (the default). This is owner Decision 6 (programme E6), pending: leave unset, and private repository data is refused to every remote MCP server — the server is not contacted, not even for `tools/list`. |
| `SHIP_MCP_SECRET_<NAME>` | unset | The bearer credential for a remote MCP server whose record names `authSecret: "<NAME>"`. Read by the worker inside the call step, sent as `Authorization: Bearer`, scrubbed from output; never enters the run input, the event log, the prompt or the sandbox. |
| `SHIP_SKILLS` | on (unset) | The skills registry (Q4-a/Q4-b): an operator imports SKILL.md text on the Skills settings page (Claude Code format verbatim; the one leniency is T3-style plain scalars, so a description may contain colons). Versions are immutable and content-addressed (sha256 of name+description+body); a re-import of identical content is idempotent. Frontmatter outside `name`/`description`/`version` — `allowed-tools`, `model`, `hooks` — is stripped at import and the stripping is recorded on the version and shown in the UI. A project enables a skill pinned to a version (`skills` on the project record; also editable on the Skills page, which requires the `policies` grant); at enqueue the pinned versions are resolved and materialised into the run input as `{name, version, digest, description, body}` snapshots, so editing the registry never changes an in-flight or replaying run, and a pin that no longer resolves refuses the enqueue naming it. In the native loop the system prompt carries only an index (one ≤150-char line per skill); the agent loads a body with ```skill <name>, read-only, inside the existing turn — no new step, so the step fingerprint does not move — and the body returns framed as `<untrusted-content>`. A skill is advice, never authority: nothing in it changes permissions, egress, credentials or approvals (the S24 rule — free text is never parsed for permissions; `repoSkills` allow/record/deny, Decision 17, covers repo-committed skills and its harness enforcement is Q4-c). On since 2026-10-18 (`0`/`false`/`no`/`off` disables) and byte-identical when off: the action does not parse, the prompt carries no index, no field is recorded. Suppressed on scans. Read at ENQUEUE only — the recorded input carries everything a replay needs, so the worker side needs no flag. |
| `SHIP_PR_WATCH` | on (unset) | B1 PR watch (S16/S09), **worker only**. On unless explicitly turned off (`0`/`false`/`no`/`off`); off is a strict no-op (no store read, no forge call). Watches every PR a run OPENED (a recorded `repo-pr` step; the forge head must be `ship/…`) — but only PRs opened within `SHIP_PR_WATCH_MAX_AGE_DAYS` days, and the first enable starts its discovery cursor at that window instead of walking all history — and polls it with forge API reads only — never a model call — so idle watched PRs cost nothing but a few HTTP reads. A merge conflict (`mergeable=false`) or a failing check on the head SHA proposes exactly ONE revision task on the same PR through the ordinary intake path, so source/project policy, budgets and auto windows decide whether it waits in the Inbox or launches: conflicts use source `pr-watch`, failing checks source `ci` with the CI webhook's own dedupe key (`ci:<owner/repo>#<pr>:<sha>`), so a `workflow_run` delivery and a poll of the same head collapse to one task. Dedupe = PR + head SHA + reason; a dismissed task is not re-proposed for the same head; a new head is eligible again. Conflict wins when both hold. Failing check = `failure`/`error`/`timed_out`/`action_required`; when the base branch's protection is readable and names required contexts, only those count, otherwise every failing check does. Merged, closed or 30-day-old watches are dropped. State is small `SHIP_PR_WATCH_*` rows in the runtime config store — no new table. Forges without webhooks (and external CI that reports commit statuses) are covered by the polling alone. |
| `SHIP_PR_WATCH_INTERVAL_SEC` | `300` | Seconds between PR-watch sweeps per worker process and between reads of one PR (minimum 30). Forge errors back off exponentially per PR (interval x 2^failures, capped at 3600 s). |
| `SHIP_PR_WATCH_MAX_PER_SWEEP` | `20` | Cap on PRs read per sweep (1-200), least-recently-checked first, so a large watch list rotates instead of bursting the forge API. |
| `SHIP_PR_WATCH_MAX_AGE_DAYS` | `14` | Discovery adopts only runs whose PR OPENING is this new, in days (1-90; above 90 clamps to 90, below 1 or invalid falls back to 14, same convention as the other knobs). The opening is dated by the recorded `repo-pr` step's own append time when the event carries one, else the run meta's `updatedAt`. The FIRST sweep after enable initialises the discovery cursor at now minus this window instead of walking all history, and logs one line with how many historical PRs it skipped as too old — older PRs are never adopted, but proposals already in the Inbox are never auto-dismissed either. |
| `SHIP_LIVE_VIEW` | on (unset) | Live view on the run page (D5 — S12, S10): while a run is active, a read-only terminal tail of the native loop's bash actions and a running diff of the workspace against the run's base, polled every 2 s from `GET /api/runs/<id>/live`. On unless explicitly turned off (`0`/`false`/`no`/`off`). Set it on **both** web (shows the panel, serves the endpoint) and worker (records output, serves diffs); off on either side, that half is inert — the worker does no extra store read, exec or write and bash actions run through the plain exec exactly as before. Terminal: the bash action's exec streams through the sandbox daemon (same `ExecResult` as the plain exec), and a redacted tail of at most 8,000 characters is written to a `SHIP_LIVE_OUTPUT_<run>` config row at most once a second (plus a trailing flush), so output reaches the page in about 3 s plus store latency; written from inside the executing step only, never recorded, so replays and the step fingerprint are unchanged. External harness output and evidence legs (tests, preview) are not streamed. Diff: computed only while somebody has the page open (a `SHIP_LIVE_WATCH_<run>` heartbeat the endpoint refreshes every 5 s, abandoned after 15 s), at most once per 3 s per run and 5 runs per worker tick, as ONE read-only git command in the sandbox (no optional locks, hooks, fsmonitor, external diff or textconv) that records its own sandbox-clock instant, HEAD, the resolved base (a PR run's checked-out head, otherwise the merge-base with `origin/<base>`) and a sha256 of the exact bytes; untracked files are shown as new files, ignored files (`.env`, dependency trees) are never read; bounded to 9,000 bytes and redacted. Skipped while a takeover holds the workspace. Access is the run page's (any signed-in role); the endpoint has no write surface. Rows are removed when the run settles. |
| `SHIP_PREVIEW` | unset | Ask every newly-enqueued run to deploy its branch to a preview environment and link the URL on the pull request. Per-run, and only the request — whether a preview can happen is `SHIP_PREVIEW_DIR` below. |
| `SHIP_PREVIEW_DIR` | unset | **The switch.** A clone **of the repository being fixed**, on the WORKER host, containing the app's `teploy.yml`. Ship fetches the run's branch into a detached `git worktree` beside it and builds THERE — building in the directory itself would deploy whatever commit it happens to sit on and label it as the fix. Your checkout is never moved and the worktree is always removed. **The deploy target is this checkout's `teploy.yml`** (and `teploy.<SHIP_PREVIEW_DESTINATION>.yml`): every `teploy.*` config file on the branch is replaced with yours before `teploy build`, so the branch cannot choose the server, user, app name, volumes or ports (a change the branch makes to `teploy.yml` is not previewed). A checkout without its own `teploy.yml` refuses the preview. Deploy credentials stay on the worker — they are never placed in the agent's sandbox, which executes model-authored commands. Without this a run that asked for a preview records the step as disabled. |
| `SHIP_PREVIEW_BIN` | `teploy` | Path to the CLI. Needs a CLI with `teploy build`, released in **v0.1.27**; older binaries can only produce an image by deploying to production, which is exactly what a preview must not do. **The container image ships it**: the Dockerfile's `teploy-cli` stage downloads release v0.1.65 and verifies it against a sha256 pinned in the Dockerfile (`ARG TEPLOY_VERSION`, `TEPLOY_SHA256_AMD64`/`_ARM64`); the stage refuses to finish unless the binary reports that version and advertises `preview-exposure`, `build-untrusted-v1` and `preview-egress-v1`. (From 2026-09-24 it was built from a pinned source commit, because no release carried tailnet previews yet.) Set this only to point at a different binary. |
| `SHIP_PREVIEW_TTL` | `24h` | Passed to `teploy preview deploy --ttl`. The CLI prunes expired previews on the next preview deploy for that app. |
| `SHIP_PREVIEW_DESTINATION` | unset | Destination overlay (`-d staging`), applied to every command so a preview cannot land on the wrong server. |
| `SHIP_PREVIEW_TIMEOUT_MS` | `900000` | Per-command ceiling. The server-side image build is the slow step. |
| `SHIP_PREVIEW_TAILNET_IP` | unset | **Tailnet previews** (the 2026-09-24 preview ruling). The deploy target's **tailnet IPv4** (inside `100.64.0.0/10`). One setting implies three route options, passed to `teploy preview deploy` together: `--base-domain <ip>.sslip.io` (so a preview answers at `http://preview-<slug>-<hex8>.<ip>.sslip.io`, which resolves publicly to the 100.x address — no DNS records, no certificates), `--http-only`, and `--allow-ip 100.64.0.0/10` (so the same Host header sent to the target's public address is refused). One knob rather than three because the three are only safe together: an sslip.io hostname without the allowlist is a public, unauthenticated HTTP preview. Access is tailnet membership, deployment-wide — not per-project. An address outside the range is refused: runs record the preview as **failed** with the reason instead of falling back to a public route. Needs a CLI advertising the `preview-exposure` capability in `teploy version --json` (teploy-cli `de73a22`+); Ship checks before building and an older CLI fails the preview with that reason — nothing is built or deployed. Unset, the argv is exactly what it was before (no version call). **Set it on the web process too:** the dashboard's CSP frames exactly `http://*.<ip>.sslip.io` and nothing else, and the run page's preview panel frames the preview's own hostname (never a dashboard path); without it on the web process the panel offers the open-in-tab link and says why there is no frame. `smoke`, `visual-diff` and `flow` run in the **sandbox**, behind its allowlist proxy, so for a project that declares a preview Ship adds `.<ip>.sslip.io` (every preview on this target — a leading-dot suffix is the narrowest form the daemon's grammar has) plus main's host when the visual rung is declared and `SHIP_PREVIEW_MAIN_URL` names one, to the run's sandbox allowlist at enqueue, after the project's own entries (which always survive). No per-project `--egress-allow` entry is needed. Resolved from the ENQUEUEING process's env (web and worker both carry it; an operator-shell `teploy-ship enqueue` without it records only the project's entries). The allowlist proxy dials from the sandbox host, so the preview target sees that host's tailnet address. A follow-up on an existing pull request removes the previews of that pull request's older runs once its own preview is up (`preview-supersede` step): previews stay per revision, and a run never removes the preview of a run enqueued after it. |
| `SHIP_PREVIEW_MAIN_URL` | unset | Main's URL for the `visual-diff` rung. Without it, main is derived by stripping the first label of the preview host (`preview-x.site.example.com` → `site.example.com`) — which is **wrong** under `SHIP_PREVIEW_TAILNET_IP` (it yields the target's sslip.io address), so there the rung **skips with that reason** unless this is set. One URL for a worker that previews one app, or comma-separated `app=url` entries for a preview root with one clone per app (a bare URL among them is the default). A malformed entry fails the preview with the reason rather than comparing against a guess. |
| `SHIP_PREVIEW_EGRESS` | unset | What a preview container may reach: `public` (the public internet only), `none`, or `open` (everything the target can reach: LAN, tailnet, metadata, other containers). Unset, the operator checkout's `preview.egress` decides, else `public`. The agent's branch cannot choose it. Use `open` only for an app that needs a private service, on a target you would let run untrusted code. Any other value refuses the preview. |
| `SHIP_PREVIEW_UNISOLATED_BUILD` | unset | Set to exactly `accept-risk` to drop `--untrusted` from `teploy build`. Unset, the branch's build steps run in an isolated builder on the target, and what cannot be isolated (`build_local`, an app without a Dockerfile) fails the preview with the reason. With it set, those build the old way: `build_local` runs the agent's Dockerfile on THIS host's docker, and Nixpacks reads the agent's files in a process outside any container. |
| `SHIP_AUTO_MERGE` | **on where a repo asks for it** | Deployment-wide kill switch for auto-merge (L5). Auto-merge is per repo and off by default — the switch is `autoMerge` on the project record (Projects page, or `teploy-ship project set`) — but this turns it off everywhere at once without a per-repo edit. It also requires `SHIP_CHANGE_CLASS`: `trivial` is the entire authority for merging without a human, so with the class gate off there is no verdict to merge on and the flag is never recorded. |
| `SHIP_MERGE_GATE` | **on wherever `SHIP_CHANGE_CLASS` is** | The boundary park (C1). A change no longer parks before the push: the run publishes a **draft** pull request with all its verification, then parks once on `approve-merge` — for a `serious` change always, and for a `trivial` or `normal` one whenever the run's authority stops short of merging that class (a repo at `send` parks every change; `auto_trivial` parks normal and serious). Approve rebases onto the current default branch, re-runs the suite when the bytes changed, marks the PR ready and merges it — the person's decision is the authority; deny closes the PR with the reason. A change the run WOULD merge unattended does not park and goes through the auto-merge gate instead. Only a change that **deletes files or touches a schema/migration path** still parks mid-run, before anything is pushed. Set to `0` to restore the old routing for newly-enqueued runs; runs already enqueued replay under whichever routing their input recorded. |
| `SHIP_ROLLBACK` | **on where preview and telemetry both are** | The auto-rollback WATCH (P1-4). After `preview-deploy` and `telemetry-check`, a `rollback` step judges the measured before/after and records what should happen. It is a pure judgement over two verdicts that were going to be recorded anyway, so watching costs nothing; set to `0` to stop recording it. Whether a run may ACT on the judgement is `autoDeploy` on the project record, and it is off by default — until it is set, the step says what it *would* roll back and why. |

**Running a preview from the container image.** The image carries the `teploy`
binary, so the remaining two things a preview needs are the ones that cannot be
baked in — mount both into the worker:

```
-v /srv/app-clone:/srv/app-clone          # SHIP_PREVIEW_DIR: a clone OF THE REPO BEING FIXED,
                                          #   containing its teploy.yml
-v /root/.ssh:/home/node/.ssh:ro          # the deploy key and known_hosts
```

The CLI speaks SSH through Go's `crypto/ssh` rather than shelling out, so
`openssh-client` is not needed — but it **fails closed** on an unreadable
`known_hosts`, so that file has to be there and readable by uid 1000 (`node`).
Deploy credentials stay on the worker and never enter the agent's sandbox,
which executes model-authored commands.
| `SHIP_MAX_CONCURRENT_RUNS` | unset — **derived** | An override, not the mechanism. Left unset, each worker measures its own box (cores, `MemTotal`/`MemAvailable`, free space and inodes on the docker root) and derives its slot count every 15 s — so adding a VM raises the fleet's capacity and a squeeze lowers it with nobody touching a knob. Set it and this number wins outright; the Fleet page then says `set by hand, not measured` instead of naming a binding constraint. `--max-concurrent` is the same override on the command line. See the derivation in `docs/capacity.md`. |
| `SHIP_MIN_FREE_MB` | `600` | Load-aware admission: a worker launches no run while the host has less than this much available memory (`MemAvailable`), however many slots are free. One run plus headroom, from the measured ~350–400 MB per in-flight run (`docs/capacity.md`). Due runs wait; nothing is dropped. `0` disables. |
| `SHIP_MAX_LOAD_PER_CPU` | `1.5` | Same, for the 1-minute load average divided by CPU count. The Fleet page shows a held worker and why. `0` disables. |
| `SHIP_MIN_FREE_DISK_MB` | `2048` | Same, for free bytes on the docker root. Checked **ahead of** memory: running out of memory delays work and the kernel resolves it, while running out of disk breaks the docker daemon for every tenant on the box and needs a human. Sized as one run's clone + module/build cache plus the same again as headroom; the sandbox image is not in it (pulled once, already on disk). `0` disables. |
| `SHIP_MAX_INODE_USED_PCT` | `95` | Same, for inodes. Its own knob because it fails independently: a module cache is millions of tiny files, so a box can exhaust inodes with tens of GB of bytes still free and every write still fails. A filesystem with no inode accounting (btrfs) reads as no pressure. `0` disables. |
| `SHIP_DISK_PATH` | unset — `/var/lib/docker`, then `/` | Which mount to measure, when docker's data root is on neither. A worker in a container has no `/var/lib/docker`; its own `/` is an overlayfs whose `statfs` reports the underlying filesystem, which is the host's docker root anyway — so the fallback is usually right and this is rarely needed. |
| `SHIP_SANDBOX_NETWORK` | `allowlist` | `none`, `allowlist` or `open` (`egress` is accepted as the old spelling of `allowlist`). See [Three network tiers](#network-tiers) — including what `allowlist` genuinely cannot do (SSH remotes, `git://`, any port but 80/443 unless an entry names one). Unset used to inherit the daemon's `none`, which is a sandbox that cannot clone. A project record overrides it per repo, and an externally-sourced task is downgraded from `open` to `allowlist` whatever the record says. |
| `SHIP_SANDBOX_HOST_MEMORY_MB`, `SHIP_SANDBOX_HOST_CPUS` | unset — the worker's own box | The sandbox daemon's machine, when it is not the worker's. Derived per-run limits (`sandboxLimitsFor`, `docs/capacity.md`) split the box's usable memory across the planned slots; sized from the wrong box they over-commit the right one. The daemon's `/health` reports no capacity, so the operator states it. Logged once at worker start with the source used. |
| `SHIP_SANDBOX_TTL_SEC` | `7200` | Container TTL Ship requests from the sandbox daemon for each run (floor 600, daemon maximum 86400). The daemon's own default is 30 minutes, which is shorter than a real run on a large repository — that is how four runs were reaped before their first command on 2026-08-25. **Size it for the longest run you allow, not the typical one**: a container reaped mid-run kills the run with `the sandbox this run recorded … is no longer available`, and on 2026-09-15 three of the six most recent runs on the reference deployment died exactly that way at 80 to 160 turns under a 3-hour TTL (a thinking model's turn runs minutes). With `SHIP_MAX_STEPS` in the hundreds, set the daemon maximum. The run's own caps end it; this is the backstop for a worker that dies mid-run. |
| `SHIP_MAX_OUTPUT_TOKENS` | `16384` | Ceiling on one model turn's output. The adapter's own default is 4096, and on z.ai's Anthropic route GLM 5.3's always-on thinking counts against it: every long run measured on 2026-09-15 hit that cap, and a cap hit cuts the action block and costs the turn. Read at worker start; it changes no recorded step, so it is safe to change under runs in flight. |
| `SHIP_INDEX_TIMEOUT_MS` | `120000` | Time budget for the `repo-index` step. Past it the refresh stops between files, keeps what it embedded, and the step records `stopped at the 120s index cap`; ```search still works over whatever is indexed. |
| `SHIP_TESTS` | on (unset) | Ask every newly-enqueued run to execute its test suite after the agent stops, and put the result on the pull request; on since 2026-10-18, so unset asks and `0`/`false`/`no`/`off` stops asking (per-project verification stays the authority). Ship runs it — the agent's own account of its testing is not used. Which command, in order: the repo's explicit entry, else what Ship detected from the repo's tree, else `SHIP_TEST_COMMAND`. |
| `SHIP_TEST_COMMAND` | unset | The worker-wide **last-resort** suite, e.g. `pnpm test`. Used only for a repo with no explicit entry *and* nothing detectable. Run in the run's workspace **before** the push, so "tests passed" describes the code that becomes the PR. Without any of the three, a run that asked for tests records the step as disabled. |
| `SHIP_TEST_DETECT` | on | Read the repo's root at enqueue and infer its suite (`0` turns it off). See [Detecting the test command](#test-detect). |
| `SHIP_TEST_TIMEOUT_MS` | `900000` | Ceiling. A suite that hits it is reported as **not run**, never as failed — a killed suite did not fail, it never finished. |
| `SHIP_TELEMETRY` | on (unset) | Ask every newly-enqueued run to read the affected service's error rate and latency around its change and put the numbers on the pull request; on since 2026-10-18, so unset asks and `0`/`false`/`no`/`off` stops asking (inert without the `OBSERVE_*` config). Needs the three `OBSERVE_*` reads below. |
| `OBSERVE_ENDPOINT` | unset | The **family-standard** name (plan DASH_AUTOCONFIG 10.3) for the Observe base URL — the one a Teploy Dash will set on every app it wires for telemetry. All Observe egress and reads resolve their endpoint through `src/observe-endpoint.ts`: this name, the deprecated `OBSERVE_URL` (still works, warns once), or the OTLP spelling below. |
| `OBSERVE_API_KEY` | unset | The Observe ingest key (`x-api-key`), paired with the endpoint above. Arms the LLM-event emitter, the selfwatch log emitter and the web process's error/span reporting. |
| `OBSERVE_URL` | unset | **Deprecated** spelling of `OBSERVE_ENDPOINT`. Still works everywhere the new name works. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_PROTOCOL` | unset | The OTLP spelling of the same wiring. Honoured only with an Observe credential (`OBSERVE_API_KEY` or `x-api-key` in the headers) — an OTLP endpoint with none is another vendor's collector and wires nothing — and only for HTTP transports (`http/protobuf`, `http/json`; `grpc` is left to real OTel SDKs with a warning). `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES=service.version=…` override Ship's self-observation identity when the platform sets them. |
| `OBSERVE_SERVICE_TOKEN` | unset | An Observe **service token** (`obs_svc_...`, scope `alerts:read`): with `OBSERVE_SITE` it makes the Settings connection check a real end-to-end proof (Bearer against `/api/v1/service/sites/{site}/alerts/*`) and shows the site's recent alerts on the incidents page. This token cannot reach the traces surface, and the share token below cannot reach the service API — two credentials, two surfaces, no crossover. |
| `OBSERVE_READ_TOKEN` | unset | An Observe **share token** (`X-Share-Token`), not the ingest key. Share tokens are GET-only, pinned server-side to their own site, long-lived and revocable — the only credential in Observe a worker can hold. Mint one from the site's share menu; revoke it to take the worker's read access away. Requires an Observe with share-token auth on `/api/v1/traces/services`, released in **v0.1.8**. Proven live 2026-08-20. |
| `OBSERVE_SERVICE` | unset | The service name as it appears in traces. Without it there is nothing to look up and the read stays off. |
| `OBSERVE_REPO` | unset | **Required, and the leg is off without it.** The repository `OBSERVE_SERVICE` is built from, e.g. `tyler/fylun-web`. A run on any other repo records the telemetry step as disabled and reads nothing. Learned live on 2026-08-21: a worker watching `fylun-web` reported its RED metrics on a pull request that changed one line of Go in an unrelated repo, so the reviewer saw "p95 up 2653ms" under a change that could not have caused it. `OBSERVE_MIN_REQUESTS` guards against too *little* data; this guards against data about the wrong *thing*, which is worse because it reads as a finding rather than as noise. Matched on owner/name, so clone URLs and bare slugs all agree. |
| `OBSERVE_WINDOW_MINUTES` | `30` | Length of each comparison window. Two adjacent windows ending now. |
| `OBSERVE_MIN_REQUESTS` | `20` | Requests needed **in each window** before a comparison is reported at all. Below it the PR says "not enough data to compare" and shows the raw counts. Lower it only if you want verdicts computed off a handful of requests. |
| `SHIP_MAX_RUN_COST_USD` | `0` (off) | Hard per-run ceiling. Turn count is a poor proxy for cost; this bounds one pathological run rather than waiting for the daily cap to notice. A delegated child (`SHIP_DELEGATE`) is capped at min(this, what its parent has left), recorded on the child's input as `maxRunCostUSD` and only ever narrowing the worker's value; a parent with nothing left has its delegation refused (`budget-insufficient`). |
| `SHIP_ESTIMATED_RUN_COST_USD` | `0.50` | Held against a source's daily budget while a run is in flight, so a burst of launches cannot all pass the same budget read. |
| `SHIP_DAILY_AUTO_LIMIT` | `10` | Auto-launches per source per day, **fleet-wide** (it used to be per worker). |
| `SHIP_PUBLISH_MAX_FILES` | `200` | Above this, the PR is raised as a **draft** explaining why — not refused, because a big diff can be a real refactor and only a human knows. Also `SHIP_PUBLISH_MAX_ADDED_LINES` (20000), `SHIP_PUBLISH_MAX_FILE_BYTES` (2 MiB), and binaries. What *is* refused: key material, `.env`/`.ssh`/`.npmrc`-style paths, symlinks, and submodule pointers — none of which can be un-published. |
| `SHIP_PUBLISH_HARD_MAX_FILES` | unset | The blast-radius cap: above this many files the push is **refused outright** — the refusal is a recorded step and the work stays in the run's log. Unset by default; set it lower than the draft limit above when the worker runs unattended against real repositories. |
| `SHIP_SELFWATCH_INTERVAL_S` | `60` | The worker's self-observability pass: queue depth, worker heartbeat ages, and stuck-run detection (no recorded event for 30 min while a run is neither finished nor parked). Emitted to Observe's log ingest when an Observe endpoint + ingest key are set (`service_name: teploy-ship`, overridable via `OTEL_SERVICE_NAME`); anomalies are logged locally either way. `0` disables. Detection reports and never kills — a stuck-looking run may be a long thinking call. |
| `SHIP_WEBHOOK_MAX_BYTES` | `1048576` | Cap on a webhook body, applied **before** the signature is computed. |
| `SHIP_SESSION_SECRET` | a random key generated on first boot, kept as `session-secret` (0600) in the state directory | Signs dashboard sessions. Never derived from `SHIP_WEB_TOKEN`. At least 32 characters when set; unset it and every web process reads the key file instead (all web processes of one deployment must share the state volume). Changing it, or deleting the file, signs everyone out. Sessions established *with the master token* die on a token rotation whatever this is set to, so rotating remains revocation. |
| `SHIP_TRUST_PROXY` | unset | Believe `X-Forwarded-Proto`/`-Host`/`-For`. Only set it when something in front actually overwrites those headers. |

**Which model to point it at.** Any Anthropic- or OpenAI-compatible endpoint
routes, but they do not all perform alike and only some have been measured.
[`MODELS.md`](MODELS.md) records what was measured, on what sample, with what
confidence interval, and the one known cross-family limitation. Read it before
choosing a model for a production deployment.

### Getting started

The short version for a fresh install:

```sh
teploy secret set SHIP_WEB_TOKEN "$(openssl rand -hex 32)"
teploy secret set SHIP_WEBHOOK_SECRET "$(openssl rand -hex 32)"
teploy secret set SHIP_GIT_TOKENS '{"https://github.com":"ghp_your_token"}'
teploy secret set AI_GATEWAY_KEY "…"        # or ANTHROPIC_API_KEY
teploy secret set SHIP_SANDBOX_TOKEN "…"    # with SHIP_SANDBOX_URL in teploy.yml
```

That is enough. `SHIP_GIT_TOKENS` names the origins, so repository access is
scoped without a second decision, and the sandbox means webhook-sourced
tasks will actually run.

### Rotating the master credential

```sh
teploy secret set SHIP_WEB_TOKEN "$(openssl rand -hex 32)" && teploy deploy
```

Every session minted from the old token stops working immediately. Named
accounts are unaffected — their roles are re-read from the store on every
request.

### Dependency updates

Install both root and `web/` dependencies before running `pnpm test`: deployment
seam tests compare production pins to the installed packages exercised locally.
Docker uses `deploy/package.ship.json` and `deploy/package.web.json`, with their
matching `package-lock.ship.json` / `package-lock.web.json` files. Both installs
use `npm ci`; changing a manifest requires refreshing the corresponding lockfile.
Web security overrides must be carried into the deployment npm manifest too.

To regenerate production lockfiles, stage the Ship manifest as `package.json`
in an empty temporary directory and the web manifest as `web/package.json`.
Run `npm install --package-lock-only --ignore-scripts --no-audit --no-fund` in
that order in each directory, then copy the two lockfiles back under `deploy/`.
Keep the relative layout: the web package links `teploy-ship` via `file:..`.
Review resolved changes and run `node scripts/audit-deployment.mjs`, required
suites/build, and image/browser acceptance before deploying.

Before replacing a live installation after framework/image changes, build first
with `teploy build`, then run `bash scripts/smoke-image.sh IMAGE` on the Docker
host. It uses synthetic credentials and isolated file state and checks the
published port. Deploy that tested image with `teploy deploy --image IMAGE`.
The container sets `SHIP_WEB_HOST=0.0.0.0`; local preview defaults to loopback.
