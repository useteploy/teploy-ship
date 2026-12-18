#!/usr/bin/env bash
# No live credentials, database or worker: prove the production SSR process
# actually serves through Docker's published port, not just inside loopback.
set -euo pipefail
image="${1:?usage: smoke-image.sh IMAGE}"
name="ship-image-check-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
# Worker-only names ride along: the web container must not keep them, in
# PID 1's environment or the server's (S-8), but must still report them.
docker run -d --name "$name" -p 127.0.0.1::7460 \
  -e SHIP_WEB_TOKEN=synthetic-image-check \
  -e SHIP_GIT_TOKEN=synthetic-worker-only \
  -e ANTHROPIC_AUTH_TOKEN=synthetic-worker-only \
  -e UNRELATED_SETTING=synthetic-unlisted \
  "$image" web --store file --port 7460 >/dev/null
port="$(docker port "$name" 7460/tcp)"
for attempt in $(seq 1 45); do
  if curl --fail --silent --max-time 2 "http://$port/login" >/dev/null; then
    curl --fail --silent --max-time 15 \
      -H 'Authorization: Bearer synthetic-image-check' "http://$port/setup" >/dev/null
    # S-9: the served CSP admits every inline script it rendered, by nonce or
    # hash, and never by 'unsafe-inline'.
    SHIP_WEB_TOKEN=synthetic-image-check node "$(dirname "$0")/check-csp.mjs" "http://$port" /login / /runs /fleet /setup
    # Every node process in the container (PID 1 and the server it spawned;
    # not this check's own `docker exec`, which gets the container's
    # configured environment): no worker-only value, no unlisted name, and
    # PID 1 says which worker-only names it was given.
    envs="$(docker exec "$name" sh -c 'for p in /proc/[0-9]*; do case "$(tr "\0" " " < "$p/cmdline" 2>/dev/null)" in node\ *) tr "\0" "\n" < "$p/environ" 2>/dev/null; echo "--- $p";; esac; done')"
    if [ "$(printf '%s\n' "$envs" | grep -c '^--- ')" -lt 2 ]; then
      echo 'Image failed: expected PID 1 and the web server among the node processes.' >&2
      exit 1
    fi
    if printf '%s\n' "$envs" | grep -q 'synthetic-worker-only\|synthetic-unlisted'; then
      echo 'Image failed: a worker-only or unlisted variable reached the web container processes.' >&2
      exit 1
    fi
    if ! docker exec "$name" sh -c 'tr "\0" "\n" < /proc/1/environ' | grep -q '^SHIP_WORKER_ONLY_SECRETS=.*SHIP_GIT_TOKEN'; then
      echo 'Image failed: PID 1 does not report the worker-only names it dropped.' >&2
      exit 1
    fi
    echo 'Image passed: login and authenticated pages respond through the published port under a nonce/hash CSP; no worker secret in any process.'
    exit 0
  fi
  sleep 1
done
docker logs "$name"
echo 'Image failed: no successful response through the published port.' >&2
exit 1
