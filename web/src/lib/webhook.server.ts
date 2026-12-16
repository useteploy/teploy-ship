import { createHash } from "node:crypto";

import { DELIVERY_TTL_S, RepoNotAllowedError, proposeExternal } from "teploy-ship/runtime";
import type { ProposeInput } from "teploy-ship/runtime";
import {
  builtinShadowEnabled,
  shadowBuiltinIntake,
  type BuiltinSourceId,
} from "teploy-ship/runtime";

import { incidentTaskFromObserveAlert, observeAlertKey, repoForObserveService } from "teploy-ship";

import { shipRuntime } from "./store.server.js";

/**
 * Shared plumbing for the public webhook receivers (Forgejo, GitHub, Slack,
 * Linear). These four routes are the only unauthenticated-at-the-middleware
 * surface Ship exposes, so the things every one of them must do live here
 * rather than being re-implemented (and drifting) four times.
 */

/** Default cap on a webhook body, before any signature work. Override with SHIP_WEBHOOK_MAX_BYTES. */
const DEFAULT_MAX_BYTES = 1024 * 1024;

export function maxWebhookBytes(): number {
  const raw = Number(process.env.SHIP_WEBHOOK_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_MAX_BYTES;
}

export class BodyTooLarge extends Error {
  constructor(limit: number) {
    super(`request body exceeds ${limit} bytes`);
    this.name = "BodyTooLarge";
  }
}

/**
 * Read a request body with a hard ceiling.
 *
 * `await request.text()` buffers whatever an unauthenticated client sends
 * BEFORE the HMAC can reject it, so body size is attacker-chosen and the
 * signature check is a CPU multiplier on top. Streaming with a running total
 * lets us hang up early: Content-Length is rejected outright when it is over
 * the limit, and a chunked body is abandoned the moment it crosses.
 */
export async function readCappedBody(request: Request, limit = maxWebhookBytes()): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLarge(limit);

  const body = request.body;
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > limit) throw new BodyTooLarge(limit);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

/** One guarded JSON parse, so a malformed body is a 400 and never a 500. */
export function parseJson<T>(body: string): T | null {
  try {
    return JSON.parse(body) as T;
  } catch {
    return null;
  }
}

/**
 * Has this exact delivery been processed before?
 *
 * An HMAC authenticates bytes; it says nothing about freshness, so a captured
 * delivery can be replayed forever. Every forge stamps a unique delivery id
 * (X-GitHub-Delivery, X-Forgejo-Delivery / X-Gitea-Delivery) — recording it
 * before acting turns "signed" into "signed and seen once".
 *
 * The id travels in a header OUTSIDE the signature, so on its own it stops a
 * replay that keeps the id and not one that sends the captured bytes under a
 * fresh id. Receivers therefore claim TWO keys: the id, and
 * `claimDeliveryByBody` — identical signed bytes are the same delivery
 * whatever id they travel under.
 *
 * Returns true when the delivery is NEW (caller should proceed). Recording is
 * atomic, so two concurrent deliveries of the same id collapse to one winner.
 */
export async function claimDelivery(source: string, deliveryId: string | null): Promise<boolean> {
  if (deliveryId === null || deliveryId.trim() === "") return true; // nothing to dedupe on
  const runtime = await shipRuntime();
  return runtime.deliveries.claim(source, deliveryId.trim());
}

/**
 * Claim the SIGNED BYTES of a delivery (audit 2026-12, S-6). True when no
 * delivery with exactly these bytes was claimed before. A forge's delivery id
 * is an unsigned header a replay can change; the body is what the HMAC covers.
 */
export async function claimDeliveryByBody(source: string, body: string): Promise<boolean> {
  const runtime = await shipRuntime();
  return runtime.deliveries.claim(`${source}-body`, `sha256:${createHash("sha256").update(body).digest("hex")}`);
}

/** A claimed delivery: give it back when processing failed, so the sender's retry is processed. */
export interface WebhookClaim {
  /**
   * Run the receiver's work under the claim. A throw or a 5xx answer releases
   * the claim (review of the 2026-12 audit fixes): the delivery was refused
   * as a duplicate on the sender's retry even though it was never processed.
   * A 4xx is an answer about the delivery itself and keeps it claimed.
   */
  settle(work: () => Promise<Response>): Promise<Response>;
}

/**
 * Claim a forge/Observe delivery by its signed bytes AND its delivery id
 * (S-6). Null when either was claimed before — a duplicate.
 */
export async function claimWebhookDelivery(source: string, body: string, deliveryId: string | null): Promise<WebhookClaim | null> {
  const runtime = await shipRuntime();
  const bodyKey = { source: `${source}-body`, id: `sha256:${createHash("sha256").update(body).digest("hex")}` };
  if (!(await runtime.deliveries.claim(bodyKey.source, bodyKey.id))) return null;
  const held = [bodyKey];
  const id = deliveryId?.trim() ?? "";
  if (id !== "") {
    if (!(await runtime.deliveries.claim(source, id))) return null;
    held.push({ source, id });
  }
  const release = async (): Promise<void> => {
    for (const key of held) await runtime.deliveries.release?.(key.source, key.id).catch(() => undefined);
  };
  return {
    async settle(work) {
      let response: Response;
      try {
        response = await work();
      } catch (error) {
        await release();
        throw error;
      }
      if (response.status >= 500) await release();
      return response;
    },
  };
}

/** The oldest a forge or Observe payload may be, by its own timestamps: the delivery ledger's memory. */
export const WEBHOOK_MAX_AGE_S = DELIVERY_TTL_S;

/**
 * Timestamps a forge or Observe payload carries about the event it reports:
 * GitHub and Forgejo/Gitea issue, comment, review, pull request, workflow run
 * and push shapes, and Observe's fire time. Only these paths — a `ping`'s
 * hook.created_at says nothing about when it was sent.
 */
const PAYLOAD_TIME_PATHS: ReadonlyArray<readonly string[]> = [
  ["issue", "updated_at"],
  ["comment", "created_at"],
  ["comment", "updated_at"],
  ["review", "submitted_at"],
  ["pull_request", "updated_at"],
  ["pull_request", "merged_at"],
  ["pull_request", "closed_at"],
  ["workflow_run", "updated_at"],
  ["head_commit", "timestamp"],
  ["repository", "pushed_at"],
  ["timestamp"],
];

function instantMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1000 : value;
  if (typeof value === "string" && value !== "") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

/**
 * Refuse a signed payload whose own newest timestamp is older than
 * WEBHOOK_MAX_AGE_S (review of the 2026-12 audit fixes). The replay claims
 * expire after the ledger's TTL; past it, a captured body would be "new"
 * again — unless the payload says it is old, which a forge's does. A payload
 * with none of these timestamps is not refused here (the claims still hold
 * for the TTL). Null when the payload may proceed.
 */
export function staleDeliveryRefusal(body: string, label: string, now = Date.now()): Response | null {
  const payload = parseJson<Record<string, unknown>>(body);
  if (payload === null || typeof payload !== "object") return null;
  let newest: number | undefined;
  const consider = (value: unknown): void => {
    const ms = instantMs(value);
    if (ms !== undefined && (newest === undefined || ms > newest)) newest = ms;
  };
  for (const path of PAYLOAD_TIME_PATHS) {
    let node: unknown = payload;
    for (const key of path) node = node !== null && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined;
    consider(node);
  }
  const commits = (payload as { commits?: unknown }).commits;
  if (Array.isArray(commits)) for (const commit of commits.slice(0, 50)) consider((commit as { timestamp?: unknown } | null)?.timestamp);
  if (newest === undefined || now - newest <= WEBHOOK_MAX_AGE_S * 1000) return null;
  return json(401, { title: `stale ${label} delivery`, detail: `the payload's newest timestamp is older than ${WEBHOOK_MAX_AGE_S}s` });
}

export function firstHeader(request: Request, ...names: string[]): string | null {
  for (const name of names) {
    const value = request.headers.get(name);
    if (value !== null && value !== "") return value;
  }
  return null;
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * Propose a task from a verified webhook and turn the outcome into a response.
 *
 * This lives here rather than in the route modules for a build reason worth
 * knowing: a route module's default export goes into the CLIENT bundle, and
 * anything it imports goes with it. `proposeExternal` reaches the runtime,
 * which reaches node:fs — so importing it directly from a route breaks the
 * browser build ("join is not exported by __vite-browser-external"). Modules
 * named *.server.ts are excluded from that graph, so the node-only call has to
 * sit behind one. Same reason PLAN_EVENT has its own dependency-free module.
 *
 * A refused repository becomes a 403 naming the allowlist rather than a silent
 * drop, because "nothing happened" is indistinguishable from Ship being broken.
 */
export async function proposeFromWebhook(input: ProposeInput): Promise<Response> {
  const runtime = await shipRuntime();
  try {
    const { created, task } = await proposeExternal(runtime, input);
    return json(created ? 201 : 200, { ok: true, taskId: task.taskId, created });
  } catch (error) {
    if (error instanceof RepoNotAllowedError) {
      return json(403, { title: "repository not allowed", detail: error.message });
    }
    throw error;
  }
}

/**
 * E7 EV3 — the built-in shadow, hung off every receiver that proposes through
 * proposeFromWebhook. Call it with the payload the builder was handed and the
 * input the builder produced (null when it skipped); the shadow re-evaluates
 * the equivalent default rule, logs any diff, counts matches, and never
 * proposes or writes anything but its counter. The flag gate comes FIRST so
 * SHIP_EVENT_RULES=off (the default) never even constructs the runtime.
 */
export async function shadowBuiltin(
  source: BuiltinSourceId,
  payload: unknown,
  input: ProposeInput | null,
  context: { repo?: string } = {},
): Promise<void> {
  if (!builtinShadowEnabled()) return;
  let runtime: Awaited<ReturnType<typeof shipRuntime>>;
  try {
    runtime = await shipRuntime();
  } catch (error) {
    console.log(`[event-rules shadow] error source=${source}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  await shadowBuiltinIntake(
    {
      config: runtime.config,
      policyOf: async (taskSource) => (await runtime.policies.list()).find((p) => p.source === taskSource)?.policy,
    },
    { source, payload, builtin: input, ...(context.repo !== undefined ? { repo: context.repo } : {}) },
  );
}


/**
 * Verify an Observe webhook signature.
 *
 * Observe signs Stripe-style: `X-Observe-Signature: sha256=<lowercase hex of
 * HMAC-SHA256(secret, "<unix-seconds>.<raw body>")>` with the timestamp
 * repeated in `X-Observe-Timestamp`
 * (teploy-observe/internal/platform/webhooks.go:134-161). Binding the
 * timestamp INTO the signed message is what makes the freshness check below
 * meaningful — an attacker replaying a captured body cannot move the clock
 * without invalidating the MAC.
 *
 * The freshness window is the replay bound for a captured body. Observe does
 * stamp a stable X-Observe-Delivery per firing (webhooks.go, reused across
 * retries) and the receivers dedupe on it, but the delivery id is not inside
 * the signed message, so the signed timestamp is what stops a replay with a
 * fresh header. The window is SHIP_OBSERVE_MAX_SKEW_S seconds either side of
 * now (default 300); a body older than that is refused even with a valid MAC.
 *
 * Returns null on success, or the response to send.
 */
export async function verifyObserveSignature(request: Request, body: string, secret: string): Promise<Response | null> {
  return verifyTimestampedSignature(request, body, secret, {
    signatureHeader: "x-observe-signature",
    timestampHeader: "x-observe-timestamp",
    label: "observe",
    skew: Number(process.env.SHIP_OBSERVE_MAX_SKEW_S),
  });
}

/**
 * Verify a Teploy Dash webhook signature (Event v1/v2, plan DASH_AUTOCONFIG
 * 2.5): `X-Teploy-Signature: sha256=<hex HMAC-SHA256(secret, "<unix-seconds>.
 * <raw body>")>` with the seconds in `X-Teploy-Timestamp` — the same
 * Stripe-style scheme as Observe, under the X-Teploy-* header family, with a
 * fixed 300-second freshness window either side of now.
 */
export async function verifyTeploySignature(request: Request, body: string, secret: string): Promise<Response | null> {
  return verifyTimestampedSignature(request, body, secret, {
    signatureHeader: "x-teploy-signature",
    timestampHeader: "x-teploy-timestamp",
    label: "teploy",
    skew: 300,
  });
}

async function verifyTimestampedSignature(
  request: Request,
  body: string,
  secret: string,
  scheme: { signatureHeader: string; timestampHeader: string; label: string; skew: number },
): Promise<Response | null> {
  const { createHmac, timingSafeEqual } = await import("node:crypto");
  const signature = request.headers.get(scheme.signatureHeader) ?? "";
  const timestamp = request.headers.get(scheme.timestampHeader) ?? "";
  // An unsigned delivery lands here as two empty headers: Observe omits both
  // when its stored secret is blank (webhooks.go:141). Ship requires the
  // secret, so that delivery must be refused rather than treated as "no
  // signature to check".
  const expected = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
  // Byte lengths, not string lengths: a non-ASCII header has more bytes than
  // characters, and timingSafeEqual throws (a 500) on unequal buffers.
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    return json(401, { title: `bad ${scheme.label} signature` });
  }
  // Checked AFTER the MAC, so the value being range-checked is one the sender
  // actually signed rather than a header any caller can set.
  const sent = Number(timestamp);
  if (!Number.isFinite(sent)) return json(401, { title: `bad ${scheme.label} signature timestamp` });
  // Never wider than the delivery ledger remembers a claim: past that, a
  // replay inside the window would be a new delivery (review of the 2026-12 fixes).
  const window = Math.min(Number.isFinite(scheme.skew) && scheme.skew > 0 ? scheme.skew : 300, WEBHOOK_MAX_AGE_S);
  if (Math.abs(Date.now() / 1000 - sent) > window) {
    return json(401, { title: `${scheme.label} delivery is outside the freshness window`, detail: `${window}s` });
  }
  return null;
}

/**
 * The repository an Observe alert is about, as a CLONE URL.
 *
 * Two hops, and both are needed. The evidence store answers service → repo
 * SLUG (`repoForObserveService`, src/evidence.ts) because that is the key
 * every evidence and telemetry record is filed under; a run needs a URL to
 * clone. The project record is the only place a slug's clone URL is written
 * (`Project.url`, src/projects.ts:35), so a repo configured through the legacy
 * `evidence set` path with no project record resolves to a slug and no URL —
 * which correctly yields an UNBOUND proposal rather than a run pointed at a
 * repository Ship cannot clone.
 *
 * Returns undefined for no match, an ambiguous match, or a slug with no URL.
 */
export async function observeRepoFor(payload: Parameters<typeof observeAlertKey>[0]): Promise<string | undefined> {
  const key = observeAlertKey(payload);
  if (key === "") return undefined;
  const runtime = await shipRuntime();
  const slug = repoForObserveService(await runtime.evidence.list(), key);
  if (slug === null) return undefined;
  const project = await runtime.projects.forRepo(slug);
  return project?.url;
}

/** Re-exported so the receiver route imports one module. */
export { incidentTaskFromObserveAlert };
