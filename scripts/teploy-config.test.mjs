// The committed deploy configs never publish the dashboard on every interface
// (2026-12 audit, S-1, and its review): `ingress: host` with no `bind:` is
// 0.0.0.0, and Docker's DNAT runs before ufw, so the LAN reached a plain-HTTP
// dashboard carrying the master token and session cookies.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));

/** Top-level scalar keys of a teploy.yml — enough for these checks, no YAML dependency. */
function topLevel(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = /^([a-z_]+):[ \t]*([^#\n]*?)[ \t]*(?:#.*)?$/.exec(line);
    if (m && m[2] !== '') out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

const tailnet = (ip) => {
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(ip ?? '');
  return m !== null && Number(m[1]) >= 64 && Number(m[1]) <= 127;
};

/** The rule: a host-ingress config binds to loopback, or to its own server's tailnet address. */
export function bindProblem(text) {
  const cfg = topLevel(text);
  if (cfg.ingress !== 'host') return null;
  if (cfg.bind === undefined) return 'ingress: host with no bind: publishes on every interface';
  if (cfg.bind === '127.0.0.1' || cfg.bind === '::1') return null;
  if (!tailnet(cfg.bind)) return `bind: ${cfg.bind} is neither loopback nor a tailnet (100.64.0.0/10) address`;
  if (tailnet(cfg.server) && cfg.server !== cfg.bind) return `bind: ${cfg.bind} is not the tailnet address of server: ${cfg.server}`;
  return null;
}

test('the rule refuses the shapes that publish beyond the tailnet', () => {
  assert.match(bindProblem('ingress: host\nport: 7460\n'), /every interface/);
  assert.match(bindProblem('ingress: host\nbind: 0.0.0.0\n'), /neither loopback/);
  assert.match(bindProblem('ingress: host\nbind: 192.168.1.5\n'), /neither loopback/);
  assert.match(bindProblem('server: 100.64.0.1\ningress: host\nbind: 100.64.0.2\n'), /not the tailnet address/);
  assert.equal(bindProblem('server: 100.64.0.1\ningress: host\nbind: 100.64.0.1 # tailnet\n'), null);
  assert.equal(bindProblem('ingress: host\nbind: 127.0.0.1\n'), null);
  assert.equal(bindProblem('domain: x.example\n'), null, 'caddy ingress publishes nothing itself');
});

for (const file of ['teploy.yml', 'teploy.example.yml']) {
  test(`${file} does not publish the dashboard on every interface`, () => {
    assert.equal(bindProblem(readFileSync(`${root}${file}`, 'utf8')), null);
  });
}

// The live box's address lives in a gitignored destination overlay
// (teploy.prod.yml, `teploy deploy -d prod`), merged over teploy.yml. Check
// what that merge deploys wherever an overlay is present: a later top-level
// key wins in topLevel, as the overlay's scalars win in teploy's merge.
test('the shipped teploy.yml names no real host; a local overlay merged over it keeps the bind rule', () => {
  const base = readFileSync(`${root}teploy.yml`, 'utf8');
  const cfg = topLevel(base);
  assert.equal(tailnet(cfg.server), false, 'server: in the public teploy.yml is a placeholder; the address goes in the overlay');
  assert.equal(cfg.bind, '127.0.0.1');
  assert.equal(bindProblem(`${base}\nserver: 100.64.0.1\nbind: 100.64.0.1\n`), null);
  assert.match(bindProblem(`${base}\nserver: 100.64.0.1\nbind: 100.64.0.2\n`), /not the tailnet address/);
  for (const file of readdirSync(root).filter((f) => /^teploy\.[a-z0-9-]+\.ya?ml$/.test(f) && f !== 'teploy.example.yml')) {
    assert.equal(bindProblem(`${base}\n${readFileSync(`${root}${file}`, 'utf8')}`), null, `teploy.yml + ${file}`);
  }
});

test('a tailnet bind ships with the reboot-order drop-in, and the drop-in is valid shell', () => {
  // The live box binds its tailnet address (from its overlay), so the drop-in
  // must always ship, whatever the public file's placeholder says.
  const dropIn = readFileSync(`${root}deploy/host/docker-wait-for-tailscale.conf`, 'utf8');
  assert.match(dropIn, /^After=tailscaled\.service$/m);
  assert.match(dropIn, /^Wants=tailscaled\.service$/m);
  const exec = /^ExecStartPre=\/bin\/sh -c '(.*)'$/m.exec(dropIn);
  assert.ok(exec, 'an ExecStartPre that waits for the address');
  // systemd turns `$$` into `$` before running it.
  const script = exec[1].replaceAll('$$', '$');
  assert.equal(spawnSync('sh', ['-n', '-c', script]).status, 0, 'the wait parses as sh');
  assert.match(script, /exit 0'?$/, 'never blocks dockerd for good');
  // And it returns at once when tailscale0 has its address.
  const bin = mkdtempSync(join(tmpdir(), 'ship-dropin-'));
  try {
    writeFileSync(join(bin, 'ip'), '#!/bin/sh\necho "4: tailscale0    inet 100.64.0.1/32 scope global tailscale0"\n');
    chmodSync(join(bin, 'ip'), 0o755);
    const run = spawnSync('sh', ['-c', script], { env: { PATH: `${bin}:/usr/bin:/bin` }, timeout: 5000 });
    assert.equal(run.status, 0);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
  assert.match(readFileSync(`${root}docs/DEPLOY.md`, 'utf8'), /deploy\/host\/docker-wait-for-tailscale\.conf/);
});
