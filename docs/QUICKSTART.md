# Quickstart — your first tested pull request

This is the shortest honest path from nothing to *a pull request Ship opened,
carrying the test result that proves it*. It skips the gateway, the sandbox
daemon and webhooks — all of which are worth having and none of which you need
to see the loop work.

`docs/DEPLOY.md` is the full deployment and security model. Read it second.

> **Read this before you point it at anything.** This path installs **no
> sandbox**. Without the sandbox daemon, every command the agent runs executes
> **inside the worker container, as the worker's own user, next to every secret
> the worker holds** — your git token, your model key, the database password.
> Ship removes those variables from the commands' environment, but the same
> user can read them back from the worker process. Ship refuses tasks that
> arrive from webhooks, Slack or issues on such a worker; a task you type is
> still exposed to prompt injection in the repository content and pages it
> reads. Use it for your own repositories and your own tasks, and install the
> sandbox (`docs/DEPLOY.md` §3) before giving it anything else.

**What you need before you start**

- A Linux box you can `ssh` into, with Docker. Ship brings up three containers
  (web, worker, and a PostgreSQL store) and idles at roughly 200 MB.
- The `teploy` CLI on your machine: `brew install useteploy/tap/teploy`
  (macOS). On Linux, take the binary from a
  [release](https://github.com/useteploy/teploy-cli/releases/latest)
  (`teploy_linux_amd64.tar.gz`; verify against the release's `checksums.txt`)
  and put it on your PATH.
- Ship's source on the machine you run the install from — a `git clone` or an
  unpacked release tarball. **No Node or pnpm is needed locally**: the image
  compiles `dist/` and `web/dist/` on the server, from that source.
- A model key. An Anthropic API key works as-is. A key for an
  Anthropic-COMPATIBLE endpoint (z.ai's GLM route) works too, wired
  differently — see "Model keys that are not Anthropic's" below.
- A git token for the repository you want Ship to work in, scoped to that
  repository and nothing else: on GitHub a **fine-grained** personal access
  token for the one repository with "Contents" and "Pull requests" read/write
  (not a classic `repo`-scope PAT, which covers every repository you can
  write); on Forgejo an access token for an account that can write only there.
  Protect the default branch as well. Ship's own git commands carry this token
  inside the environment the agent works in, so its reach is what a mistake
  costs (`AUDIT_OPEN.md`, "SHIP-02").
- `ssh` to the server working from this machine, with the server's keys in
  `known_hosts` for **every** key type: teploy may negotiate ECDSA where your
  own `ssh` used ED25519, and refuses the mismatch. `ssh-keyscan <server-ip>
  >> ~/.ssh/known_hosts` (no `-t`) covers it.

---

## The whole thing, in one command

```sh
git clone https://github.com/useteploy/teploy-ship && cd teploy-ship
./install.sh --host 203.0.113.10 --user root --allow https://github.com/your-org mybox
# an Anthropic-compatible endpoint instead of Anthropic:
#   ./install.sh ... --model-url https://api.z.ai/api/anthropic --model glm-5.3 mybox
```

It provisions the server, generates `SHIP_WEB_TOKEN` / `SHIP_SESSION_SECRET` /
`SHIP_WEBHOOK_SECRET` / `SHIP_CONFIG_KEY` and the database password, asks for
the two values only you can supply (a forge token and a model key), builds
Ship on the server, and deploys it with a PostgreSQL store. Everything it
generated is in `ship-secrets.env` (chmod 600) — keep it: a re-run reuses it,
and the database only accepts the password it was created with. It builds the sandbox images
only when a sandbox daemon is installed — nothing else uses them, and they were
three quarters of the install's wall clock. `--allow` is the forge origin your
token may be sent to; without it every repository is refused until you add a
project on the dashboard. Skip to step 5.

Measured on a clean box (2026-09-24, one 2-cpu container as laptop and
server): `install.sh` took 18 minutes, 13.6 of them building the sandbox
images it now skips without a daemon; the first run on a small repository
took under a minute from enqueue to pull request. The install without sandbox images has
not been timed end to end yet.

The rest of this page is the same thing by hand, for when you want to see each
piece.

---

## 1. Register the server

```sh
teploy server add mybox 203.0.113.10 --user root          # or edit ~/.teploy/servers.yml
teploy setup 203.0.113.10 --name mybox                    # installs Docker + Caddy if absent
```

## 2. Get Ship

```sh
git clone https://github.com/useteploy/teploy-ship && cd teploy-ship
```

**No local build is needed — and none is used.** `teploy deploy` syncs the
source and the image compiles `dist/` and `web/dist/` on the server, from
that source, so a build that predates the deploy cannot ship under the new
revision's label (four did, on 2026-10-18). `pnpm install` (root and `web/`)
is only for developing Ship itself.

Then make the config yours — **from `teploy.example.yml`, not the repo's own
`teploy.yml`**, which is the maintainer's production shape (gateway, sandbox
host, host-bind mounts; stripping it by hand is ~13 edits and the first one
missed crash-loops the worker):

```sh
cp teploy.example.yml teploy.yml     # then change the lines marked CHANGE
teploy validate                      # parses it and checks the server
```

The example is the minimal shape: web, worker and the PostgreSQL store
(pgvector's pg17 build, password authentication on), tests on, no sandbox.
Nucleus, the store Ship used before 2026-10-14, is still supported as a
commented opt-in in the example; nothing new should start on it. The 2026-09-24 rerun deployed it with only the CHANGE lines edited
and got a verified pull request from it.

**Where the dashboard is published — decide now, before the first deploy.**
The example sets `bind: 127.0.0.1`. Without a `bind:`, `ingress: host`
publishes 7460 on EVERY interface, and a Docker-published port is **not**
gated by an ordinary `ufw` rule. To reach the dashboard from your own
machine, either

- set `bind:` to the box's Tailscale address and open
  `http://<that address>:7460` (plain HTTP inside WireGuard), or
- keep loopback and run `tailscale serve --bg --https=443 http://127.0.0.1:7460`
  on the box, then set `SHIP_PUBLIC_URL` to the `https://` URL it gives you
  (HTTPS, `Secure` cookies).

DEPLOY.md, "Dashboard exposure", has both in full, with the reboot caveat of
binding a Tailscale address.

## 3. Set the secrets

Never in `teploy.yml`. From the repo directory:

```sh
db_password="$(openssl rand -hex 32)"
teploy secret set \
  SHIP_WEB_TOKEN="$(openssl rand -hex 32)" \
  SHIP_SESSION_SECRET="$(openssl rand -hex 32)" \
  SHIP_WEBHOOK_SECRET="$(openssl rand -hex 32)" \
  SHIP_CONFIG_KEY="$(openssl rand -hex 32)" \
  SHIP_DB_PASSWORD="$db_password" PGPASSWORD="$db_password" \
  ANTHROPIC_API_KEY="sk-ant-…" \
  SHIP_GIT_TOKEN="<your git token>"
```

Keep `SHIP_WEB_TOKEN` — it is your dashboard login. The database password goes
in twice, same value: `SHIP_DB_PASSWORD` is what the postgres accessory reads,
`PGPASSWORD` is what web and worker read (the store URL in `teploy.yml` stays
password-free). Keep it: PostgreSQL only applies it when it first creates its
data directory. `SHIP_CONFIG_KEY` seals the credentials Ship stores; keep it
too, since values sealed under it cannot be read without it.

### Model keys that are not Anthropic's

An Anthropic key needs `ANTHROPIC_API_KEY` and nothing else. For an
Anthropic-compatible endpoint, set the key as `AI_GATEWAY_KEY` instead and put
these in `teploy.yml`'s `env:` (the example carries them commented out):

```yaml
AI_GATEWAY_URL: https://api.z.ai/api/anthropic
SHIP_MODEL: glm-5.3                    # UNPREFIXED: the endpoint gets it verbatim
SHIP_ANTHROPIC_WIRE_PREFIXES: glm      # speak Anthropic's wire to ids starting glm
```

Verified live on 2026-09-23 and 2026-09-24. `ANTHROPIC_BASE_URL` is **not**
read — setting it sends your key to api.anthropic.com (`invalid x-api-key`) —
and `SHIP_MODEL: anthropic/glm-5.3` reaches z.ai as `anthropic/glm-5.3`
(`Unknown Model`). `install.sh --model-url` writes exactly this shape.

### One server-side step

teploy creates the `ship-data` volume's host directory owned by root, and
Ship's image runs as uid 1000. Without a sandbox daemon every run's workspace
lives there, so every run would die at its first step (`EACCES … /data`):

```sh
ssh root@203.0.113.10 'mkdir -p /deployments/ship/volumes/ship-data && chown 1000:1000 /deployments/ship/volumes/ship-data'
```

`install.sh` does this for you; the worker warns at boot if it was missed.

## 4. Deploy

```sh
teploy deploy
```

This builds the image on the server, starts the PostgreSQL accessory,
health-checks the web process (`/health` answers 503 until it can reach the
store), and only then stops the old containers. Roughly two minutes on
a first run, fifteen seconds after that.

The dashboard is where `bind:` published it (step 2): `http://<server>:7460`
is the server's Tailscale address, or the `https://` URL `tailscale serve`
gave you. Check from a LAN client that `curl -m 5 http://<lan-ip>:7460/login`
fails — the bind address, not a firewall rule, is what keeps the LAN out.

## 5. Give it something to do

The dashboard is the natural first surface: open `http://<server>:7460`, sign
in with `SHIP_WEB_TOKEN`, and compose the task on the Inbox — the project,
its settings and its approvals are all right there.

From a terminal, the same ask is one command, run INSIDE the worker
container — it has the deployment's store, token and settings, and the image's
entrypoint is `node /app/dist/cli.js` (there is no `teploy-ship` on its PATH):

```sh
ssh root@203.0.113.10 'docker exec $(docker ps -qf name=ship-worker) node /app/dist/cli.js \
  enqueue "The failing test in parser_test.go describes the bug. Fix it." \
  --repo https://github.com/your-org/your-repo --store postgres'
```

It answers with the run id and a `tests:` line saying which suite the run will
run (or that it will run none, and why). A bare `teploy-ship enqueue` on your
laptop writes to the CLI's LOCAL file store — the deployment's worker never
sees it. The store is not published outside the server's docker network, on
purpose; `--store postgres --nucleus-url …` from elsewhere needs a route to it
(a second worker does this — `teploy-ship join`), and such an enqueue inherits
the evidence asks the deployment's worker published at boot.

That queues a durable run. A worker picks it up within a few seconds; the
same `docker exec … node /app/dist/cli.js` prefix runs these:

```sh
teploy-ship runs --store postgres                  # what exists, and its state
teploy-ship explain <run-id> --store postgres      # what happened, and what to do about it
```

`explain` is the one to reach for when a run does not do what you expected. It
reads the run's event log and answers in operator terms — where it stopped, and
the next action — rather than handing you three hundred events.

**What you should see:** a run reaching `completed`, and a pull request on your
repository whose body carries the agent's summary. Total cost for a small,
well-specified fix is a few cents.

## 6. Make the pull request carry evidence

The step that makes Ship different from a code generator: **Ship runs your test
suite itself, after the agent stops and before the push**, and puts the result
in the pull request body. The agent's own account of its testing is not used —
models get that wrong, which is why the check exists.

`teploy.example.yml` and `install.sh` already set `SHIP_TESTS=1` (the ask is
also on by default since 2026-10-18, so an unset `SHIP_TESTS` asks too); the first
run above carries a Verification section when the repo's suite can run where
the run executes. Without a sandbox daemon that is the worker container, which
has node, npm and git and nothing else: a JavaScript suite runs, a Go or Python
suite reports "not run" (never "failed") until the sandbox daemon and its
images are in (`docs/DEPLOY.md` — the sandbox daemon). To turn the ask off by hand:

```sh
teploy secret set SHIP_TESTS=0
teploy deploy
```

You usually do not have to type the command at all. With no per-repo entry,
Ship reads the repo's root at enqueue and infers the suite — `package.json`
`scripts.test` (with the install the fresh clone needs), a Makefile `test:`
target, `go.mod`, `Cargo.toml`, pytest config. `SHIP_TEST_COMMAND` is the
last resort under that, not the first choice.

Two things to get right:

- Whatever command runs must be runnable **in the sandbox image**
  (`SHIP_SANDBOX_IMAGE`). `pnpm test` against a Go image reports "not run" —
  correct, and useless. `images/build.sh` builds `ship-sandbox-go:dev` and
  `ship-sandbox-node:dev`; pick per repo on the Projects page.
- Repos whose suite the guess gets wrong get their own command, keyed by repo,
  and an explicit entry always wins:

  ```sh
  teploy-ship evidence set tyler/my-go-repo --test-command "go test ./..."
  teploy-ship evidence set tyler/my-ts-repo --test-command "pnpm test"
  teploy-ship evidence set tyler/my-ts-repo --observe-service my-ts-svc  # if Observe watches it
  ```

  A repo with a `testCommand` gets its suite run even where `SHIP_TESTS` was
  never set: the config is the ask.

  The same record is the dashboard's **Projects** page (`/projects`): adding a
  repo there allows it (no `SHIP_REPO_ALLOWLIST` edit), picks the sandbox
  image its runs boot (a Go repo and a pnpm repo can share one worker), picks
  which harness edits its tree, and sets its test command. `teploy-ship project
  set <clone-url> --image ship-sandbox-node:dev --test-command "pnpm test"` is
  the CLI form; `evidence set` writes the same record.

Enqueue another task and the pull request now carries a Verification section:

```
## Verification

Tests: **passed** — `go test ./...`, 0s.

Run by Teploy Ship after the agent stopped, not reported by the agent.
```

A failing suite still publishes the pull request, marked failed with its output
and captioned that the failure may or may not be caused by the change. A suite
that could not be *run* is reported as "not run", never as "failed" — a killed
suite did not fail, it never finished.

---

## Where to go next

| you want | read |
|---|---|
| Webhooks, so issues become runs without you typing | `docs/DEPLOY.md` — intake sources |
| A sandbox with default-deny egress for untrusted tasks | `docs/DEPLOY.md` — the sandbox daemon |
| Preview deploys and telemetry on the pull request | `docs/DEPLOY.md` — `SHIP_PREVIEW_*`, `OBSERVE_*` |
| Which models actually work, with numbers | `docs/MODELS.md` |
| Upgrading this install later | `docs/UPGRADING.md` — **read before your second deploy** |
| A second box: another worker, or another sandbox host | `docs/DEPLOY.md` — `teploy-ship join` |

## If it does not work

The four common cases are below; **[TROUBLESHOOTING.md](TROUBLESHOOTING.md)**
is the consolidated operator guide (worker holds, store blips, known_hosts,
sandbox TTLs, firewall ports).

**The run sits in `waiting`.** It parked on an approval. `teploy-ship explain
<run-id>` names what it asked for; approve from the dashboard or with
`teploy-ship approve <run-id>`.

**The run never starts.** `teploy-ship explain <run-id>` says whether any
worker is alive. Two causes: the worker is up but cannot reach its store
(`docker logs ship-worker-<sha>` shows `tick failed (store unreachable?)` — a
worker unsure of its policy launches nothing, deliberately), or the worker
exits at boot and docker restarts it forever (`docker ps -a` shows
`Restarting`; the log names the check, usually `a sandbox URL is set but no
token`).

**"repository not allowed".** `SHIP_REPO_ALLOWLIST` does not cover the origin
you passed. This is the guard working, not a bug.

**The pull request has no Verification section.** A worker wired for none of the
evidence legs adds nothing to the body rather than printing "not tested, not
deployed, not measured" — that would train you to skip the section that
sometimes carries the real thing. Check `SHIP_TESTS` carries no explicit off
value, and that the repo has a
command: detection needs one of `package.json` `scripts.test`, a Makefile
`test:` target, `go.mod`, `Cargo.toml` or pytest config at the root, otherwise
set one on the Projects page.

The installer builds from `teploy.example.yml` in a private temporary context,
then applies its generated `teploy.install.yml`. It does not inherit the
maintainer's production mounts, preview destinations, or integration settings.
The temporary context is removed when the installer exits. Re-run the installer
to update that installation; do not run `teploy deploy -d install` against the
repository's maintainer configuration. The manual path uses the example as your
own `teploy.yml`.
