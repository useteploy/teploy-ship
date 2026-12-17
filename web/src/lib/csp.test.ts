import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { dashboardCsp } from "./csp.js";
import { INLINE_SCRIPT_HASHES, newCspNonce } from "./csp-hashes.server.js";
import * as inline from "./inline-scripts.js";
import { INLINE_SCRIPTS } from "./inline-scripts.js";
import { withSecurityHeaders } from "./response-security.server.js";

const scriptSrc = (csp: string) => {
  const d = csp.split("; ").find((x) => x.startsWith("script-src "));
  assert.ok(d, "a script-src directive");
  return d.split(" ").slice(1);
};

test("S-9: script-src never admits 'unsafe-inline', with or without a nonce and hashes", () => {
  for (const csp of [dashboardCsp(), dashboardCsp("preview.test"), dashboardCsp(undefined, { nonce: "abc", hashes: INLINE_SCRIPT_HASHES })]) {
    const src = scriptSrc(csp);
    assert.equal(src.includes("'unsafe-inline'"), false, csp);
    assert.equal(src.includes("'unsafe-eval'"), false, csp);
    assert.equal(src[0], "'self'");
  }
});

test("S-9: every dashboard inline script is admitted by its SHA-256, and nothing else is", () => {
  assert.equal(INLINE_SCRIPT_HASHES.length, INLINE_SCRIPTS.length);
  const src = scriptSrc(dashboardCsp(undefined, { hashes: INLINE_SCRIPT_HASHES }));
  for (const body of INLINE_SCRIPTS) {
    const h = `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`;
    assert.ok(src.includes(h), `hash for ${body.slice(0, 40)}`);
  }
  assert.deepEqual(src, ["'self'", ...INLINE_SCRIPT_HASHES.map((h) => `'${h}'`)]);
});

test("S-9: every inline <script> in the routes and views renders a constant from inline-scripts.ts", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const exported = new Set(Object.entries(inline).filter(([, v]) => typeof v === "string").map(([k]) => k));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".tsx")) files.push(p);
    }
  };
  walk(root);
  let seen = 0;
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/<script\b[^>]*?(\/>|>)/g)) {
      const tag = m[0];
      if (/\bsrc=/.test(tag) || /type="application\/(ld\+)?json"/.test(tag)) continue;
      const name = /dangerouslySetInnerHTML=\{\{\s*__html:\s*([A-Z_]+)\s*\}\}/.exec(tag)?.[1];
      assert.ok(name !== undefined && exported.has(name), `${file}: inline script must render an inline-scripts.ts constant (its hash is in the CSP): ${tag}`);
      seen++;
    }
  }
  assert.equal(seen, 6, "NAV_PROGRESS, SHIP_LIVE, NOW_TICK and three page live hooks");
});

test("S-9: the response's CSP nonce is the one handed in, fresh per response", () => {
  const a = newCspNonce();
  const b = newCspNonce();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9+/]{22}==$/);
  const res = withSecurityHeaders(new Response(`<script nonce="${a}">1</script>`, { headers: { "content-type": "text/html" } }), new Request("http://ship.test/"), a);
  const src = scriptSrc(res.headers.get("content-security-policy") ?? "");
  assert.ok(src.includes(`'nonce-${a}'`));
  assert.equal(src.filter((s) => s.startsWith("'nonce-")).length, 1);
  assert.equal(src.includes("'unsafe-inline'"), false);
});
