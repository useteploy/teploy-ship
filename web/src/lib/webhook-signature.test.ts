import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * SHIP-08: the GitHub and Forgejo receivers compared the signature's STRING
 * length before `timingSafeEqual`, which compares BYTES and throws when they
 * differ. A header of the right character count with one non-ASCII character
 * turned an unsigned request into a 500 and a stack trace in the log.
 */
process.env.TEPLOY_SHIP_STATE = mkdtempSync(join(tmpdir(), "ship-webhook-signature-"));
process.env.SHIP_STORE = "file";
process.env.SHIP_WEB_TOKEN ??= "webhook-signature-tests";
const SECRET = "webhook-signature-secret";
process.env.SHIP_WEBHOOK_SECRET = SECRET;
const OBSERVE_SECRET = "observe-signature-secret";
process.env.SHIP_OBSERVE_SIGNING_SECRET = OBSERVE_SECRET;

const github = await import("../routes/hooks/github.js");
const forgejo = await import("../routes/hooks/forgejo.js");
const observe = await import("../routes/hooks/observe.js");
const { claimWebhookDelivery, staleDeliveryRefusal, WEBHOOK_MAX_AGE_S } = await import("./webhook.server.js");

const BODY = JSON.stringify({ zen: "signature probe" });
const HEX = createHmac("sha256", SECRET).update(BODY).digest("hex");

const RECEIVERS = [
  { name: "github", route: github, header: "x-hub-signature-256", prefix: "sha256=", event: { "x-github-event": "ping" }, delivery: "x-github-delivery" },
  { name: "forgejo", route: forgejo, header: "x-gitea-signature", prefix: "", event: { "x-gitea-event": "ping" }, delivery: "x-gitea-delivery" },
  { name: "forgejo (x-forgejo-signature)", route: forgejo, header: "x-forgejo-signature", prefix: "", event: { "x-forgejo-event": "ping" }, delivery: "x-forgejo-delivery" },
] as const;

function post(receiver: (typeof RECEIVERS)[number], signature: string | null, extra: Record<string, string> = {}): Request {
  return new Request(`https://ship.test/hooks/${receiver.name.split(" ")[0]}`, {
    method: "POST",
    body: BODY,
    headers: { "content-type": "application/json", ...receiver.event, ...(signature !== null ? { [receiver.header]: signature } : {}), ...extra },
  });
}

for (const receiver of RECEIVERS) {
  test(`${receiver.name}: a malformed signature is a 401, never a crash`, async () => {
    const malformed: Array<[string, string | null]> = [
      ["absent", null],
      ["empty", ""],
      ["wrong, right length", `${receiver.prefix}${"0".repeat(64)}`],
      // Same CHARACTER count as a real signature; each é is two UTF-8 bytes.
      ["non-ASCII, right character count", `${receiver.prefix}${"é".repeat(64)}`],
      ["one non-ASCII character in an otherwise correct signature", `${receiver.prefix}${HEX.slice(0, 63)}é`],
      ["non-ASCII, right byte count", `${receiver.prefix}${"é".repeat(32)}`],
      ["too short", `${receiver.prefix}${HEX.slice(0, 10)}`],
      ["too long", `${receiver.prefix}${HEX}00`],
    ];
    for (const [label, signature] of malformed) {
      const response = await receiver.route.action({ request: post(receiver, signature) });
      assert.equal(response.status, 401, label);
    }
  });

  test(`${receiver.name}: the correct signature is still accepted`, async () => {
    const response = await receiver.route.action({ request: post(receiver, `${receiver.prefix}${HEX}`) });
    assert.notEqual(response.status, 401);
    assert.ok(response.status < 500, `status ${response.status}`);
  });
}

/**
 * Audit 2026-12, S-6. The delivery id is a header outside the signature: a
 * replay that kept the id was already refused, one that sent the captured
 * bytes under a fresh id was processed again. The signed bytes are claimed
 * too, so identical bytes are the same delivery whatever id they carry.
 */
for (const receiver of RECEIVERS) {
  test(`${receiver.name}: a captured body replayed under a NEW delivery id is a duplicate, not a second delivery`, async () => {
    // Bytes of this test's own: the claim is on the signed body, so a body
    // an earlier test in this file already delivered would be a repeat here.
    const body = JSON.stringify({ zen: "replay probe", receiver: receiver.name });
    const signature = `${receiver.prefix}${createHmac("sha256", SECRET).update(body).digest("hex")}`;
    const send = (headers: Record<string, string>) => {
      const request = new Request(`https://ship.test/hooks/${receiver.name.split(" ")[0]}`, {
        method: "POST",
        body,
        headers: { "content-type": "application/json", ...receiver.event, [receiver.header]: signature, ...headers },
      });
      return receiver.route.action({ request });
    };

    // Both forgejo rows share one route and one delivery log: distinct ids too.
    const ids = { first: `delivery-${receiver.name.length}-1`, second: `delivery-${receiver.name.length}-2` };
    const firstText = await (await send({ [receiver.delivery]: ids.first })).text();
    assert.doesNotMatch(firstText, /duplicate delivery/, "the first arrival is new");

    const replay = await send({ [receiver.delivery]: ids.first });
    assert.match(await replay.text(), /duplicate delivery/, "the same id is refused, as before");

    const underNewId = await send({ [receiver.delivery]: ids.second });
    assert.equal(underNewId.status, 200, "a replay is not an error the forge would retry");
    assert.match(await underNewId.text(), /duplicate delivery/, "the same signed bytes under a fresh id are still the same delivery");
  });
}

/**
 * Review of the 2026-12 audit fixes. The replay claims expire after the
 * delivery ledger's TTL, so a captured body replayed after it was "new" again:
 * a payload is now refused when its own newest timestamp is older than the
 * TTL. And a claim is given back when processing fails, so the forge's retry
 * is processed instead of answered "duplicate".
 */
const OLD = new Date(Date.now() - (WEBHOOK_MAX_AGE_S + 3600) * 1000).toISOString();
const FRESH = new Date().toISOString();

for (const receiver of RECEIVERS.slice(0, 2)) {
  test(`${receiver.name}: a signed payload older than the replay ledger's memory is refused`, async () => {
    const send = (body: string, id: string) =>
      receiver.route.action({
        request: new Request(`https://ship.test/hooks/${receiver.name}`, {
          method: "POST",
          body,
          headers: {
            "content-type": "application/json",
            ...receiver.event,
            [receiver.header]: `${receiver.prefix}${createHmac("sha256", SECRET).update(body).digest("hex")}`,
            [receiver.delivery]: id,
          },
        }),
      });
    const stale = JSON.stringify({ action: "created", issue: { number: 1, updated_at: OLD }, comment: { id: 9, created_at: OLD, body: "replayed" }, repository: { full_name: "o/r" } });
    const refused = await send(stale, `stale-${receiver.name}`);
    assert.equal(refused.status, 401);
    assert.match(await refused.text(), /stale/);
    // The same shape with a fresh timestamp is processed (not refused as stale).
    const fresh = JSON.stringify({ action: "created", issue: { number: 1, updated_at: FRESH }, repository: { full_name: "o/r" }, n: receiver.name });
    const ok = await send(fresh, `fresh-${receiver.name}`);
    assert.doesNotMatch(await ok.text(), /stale/);
    // A refused stale payload did not consume a claim: nothing was processed.
    assert.notEqual((await send(stale, `stale-${receiver.name}-again`)).status, 200);
  });
}

test("observe: a payload whose own fire time is older than the TTL is refused, even freshly signed", async () => {
  const body = JSON.stringify({ alert_id: "a-old", rule_name: "r", timestamp: OLD });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha256=${createHmac("sha256", OBSERVE_SECRET).update(`${ts}.${body}`).digest("hex")}`;
  const response = await observe.action({
    request: new Request("https://ship.test/hooks/observe", {
      method: "POST",
      body,
      headers: { "content-type": "application/json", "x-observe-timestamp": ts, "x-observe-signature": sig, "x-observe-delivery": "od-stale" },
    }),
  });
  assert.equal(response.status, 401);
  assert.match(await response.text(), /stale/);
});

test("observe: SHIP_OBSERVE_MAX_SKEW_S cannot widen the signed-timestamp window past the ledger's memory", async () => {
  process.env.SHIP_OBSERVE_MAX_SKEW_S = String(WEBHOOK_MAX_AGE_S * 10);
  try {
    const body = JSON.stringify({ alert_id: "a-skew", rule_name: "r" });
    const ts = String(Math.floor(Date.now() / 1000) - WEBHOOK_MAX_AGE_S - 3600);
    const sig = `sha256=${createHmac("sha256", OBSERVE_SECRET).update(`${ts}.${body}`).digest("hex")}`;
    const response = await observe.action({
      request: new Request("https://ship.test/hooks/observe", {
        method: "POST",
        body,
        headers: { "content-type": "application/json", "x-observe-timestamp": ts, "x-observe-signature": sig },
      }),
    });
    assert.equal(response.status, 401);
    assert.match(await response.text(), /freshness window/);
  } finally {
    delete process.env.SHIP_OBSERVE_MAX_SKEW_S;
  }
});

test("staleDeliveryRefusal: newest of the payload's own timestamps decides; none means no opinion", () => {
  assert.equal(staleDeliveryRefusal(JSON.stringify({ issue: { updated_at: FRESH }, comment: { created_at: OLD } }), "x"), null, "a fresh comment on an old issue");
  assert.notEqual(staleDeliveryRefusal(JSON.stringify({ commits: [{ timestamp: OLD }], repository: { pushed_at: Math.floor(Date.parse(OLD) / 1000) } }), "x"), null);
  assert.equal(staleDeliveryRefusal(JSON.stringify({ zen: "ping", hook: { created_at: OLD } }), "x"), null, "a ping's hook dates are not the delivery's");
  assert.equal(staleDeliveryRefusal("not json", "x"), null);
});

test("a claim is given back when processing throws or answers 5xx, and kept on a 4xx or success", async () => {
  const body = (n: string) => JSON.stringify({ claim: n });
  const thrown = await claimWebhookDelivery("claimtest", body("throw"), "id-throw");
  assert.ok(thrown);
  await assert.rejects(() => thrown.settle(async () => { throw new Error("store down"); }), /store down/);
  assert.ok(await claimWebhookDelivery("claimtest", body("throw"), "id-throw"), "the retry is processed, not a duplicate");

  const failed = await claimWebhookDelivery("claimtest", body("500"), "id-500");
  assert.equal((await failed!.settle(async () => new Response("", { status: 503 }))).status, 503);
  assert.ok(await claimWebhookDelivery("claimtest", body("500"), "id-500"));

  for (const status of [200, 403]) {
    const kept = await claimWebhookDelivery("claimtest", body(String(status)), `id-${status}`);
    await kept!.settle(async () => new Response("", { status }));
    assert.equal(await claimWebhookDelivery("claimtest", body(String(status)), `id-${status}`), null, `${status} keeps the claim`);
    assert.equal(await claimWebhookDelivery("claimtest", body(String(status)), `other-${status}`), null, "by its bytes too");
  }
});
