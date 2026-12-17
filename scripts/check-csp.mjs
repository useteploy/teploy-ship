#!/usr/bin/env node
// S-9: fetch dashboard pages from a running server and prove the CSP admits
// every inline script it rendered, and nothing by 'unsafe-inline': each inline
// <script> carries this response's nonce or is admitted by its SHA-256.
// Usage: node scripts/check-csp.mjs BASE_URL [path ...]   (SHIP_WEB_TOKEN for auth)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const [base, ...given] = process.argv.slice(2);
if (!base) throw new Error("usage: check-csp.mjs BASE_URL [path ...]");
const paths = given.length ? given : ["/login", "/", "/runs", "/fleet"];
const token = process.env.SHIP_WEB_TOKEN;

for (const path of paths) {
  const headers = path === "/login" || !token ? {} : { authorization: `Bearer ${token}` };
  const res = await fetch(new URL(path, base), { headers, redirect: "manual" });
  assert.equal(res.status, 200, `${path}: status ${res.status}`);
  const csp = res.headers.get("content-security-policy") ?? "";
  const scriptSrc = (csp.split(/;\s*/).find((d) => d.startsWith("script-src ")) ?? "").split(/\s+/).slice(1);
  assert.ok(scriptSrc.length > 0, `${path}: no script-src`);
  assert.ok(!scriptSrc.includes("'unsafe-inline'"), `${path}: script-src admits 'unsafe-inline'`);
  const nonces = scriptSrc.filter((s) => s.startsWith("'nonce-")).map((s) => s.slice(7, -1));
  assert.equal(nonces.length, 1, `${path}: exactly one nonce in script-src`);
  const html = await res.text();
  let inline = 0, byNonce = 0;
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const [, attrs, body] = m;
    if (/\bsrc=/i.test(attrs)) continue;
    if (/type="application\/(ld\+)?json"/i.test(attrs)) continue;
    inline++;
    const nonce = /\bnonce="([^"]*)"/.exec(attrs)?.[1];
    if (nonce !== undefined) {
      assert.equal(nonce, nonces[0], `${path}: a script's nonce differs from the header's`);
      byNonce++;
      continue;
    }
    const hash = `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`;
    assert.ok(scriptSrc.includes(hash), `${path}: inline script not admitted by the CSP: ${body.slice(0, 80)}`);
  }
  assert.ok(byNonce > 0, `${path}: the framework's data script carries the nonce`);
  console.log(`${path}: ${inline} inline scripts admitted (${byNonce} by nonce, ${inline - byNonce} by hash); no 'unsafe-inline'`);
}
