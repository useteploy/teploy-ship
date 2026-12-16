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

const github = await import("../routes/hooks/github.js");
const forgejo = await import("../routes/hooks/forgejo.js");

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
