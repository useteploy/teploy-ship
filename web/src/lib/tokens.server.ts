import type { ApiToken, ApiTokenStore, ReadAuditStore, TokenCapability } from "teploy-ship/runtime";

/**
 * Token administration: the one service the Settings page and /api/tokens
 * share (lane 1.3a). Neither re-implements the policy — src/api-tokens.ts
 * validates, mints and persists; this turns a request into its input and
 * its errors into sentences an operator reads.
 *
 * Who may call it is not decided here: both callers are admin-only at the
 * route gate (route-access.server.ts) and check it again in their handler.
 * The plaintext exists in the return value of `createToken` and nowhere else.
 */

export interface TokenAdminDeps {
  tokens: Pick<ApiTokenStore, "create" | "list" | "revoke">;
  /** When present, the listing says how many reads each token has made (within the most recent rows). */
  audit?: Pick<ReadAuditStore, "recent">;
}

/** What a create request carries, before any of it is trusted. */
export interface NewTokenRequest {
  name?: unknown;
  capabilities?: unknown;
  repos?: unknown;
  expiresAt?: unknown;
}

/** How many audit rows the listing counts reads over. */
export const READ_COUNT_WINDOW = 1000;

/**
 * The request as the store's input. `repos` may be a list or one
 * newline/comma-separated string (a form textarea); `capabilities` must be a
 * list — there is no default, so nobody is granted more than they said. An
 * expiry of `YYYY-MM-DD` means the end of that day, which is what a person
 * who picks a date means by it.
 */
export function tokenInputOf(request: NewTokenRequest): { name: string; capabilities: TokenCapability[]; repos: string[]; expiresAt: string } {
  if (typeof request.name !== "string") throw new Error("token name is required");
  const capabilities = request.capabilities;
  if (!Array.isArray(capabilities) || capabilities.some((c) => typeof c !== "string")) {
    throw new Error("choose at least one capability (runs:status or runs:content)");
  }
  const repos = Array.isArray(request.repos)
    ? request.repos.flatMap((r) => (typeof r === "string" ? r.split(/[\s,]+/) : []))
    : typeof request.repos === "string"
      ? request.repos.split(/[\s,]+/)
      : [];
  let expiresAt = "";
  if (typeof request.expiresAt === "string" && request.expiresAt.trim() !== "") {
    const raw = request.expiresAt.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      // Date.parse rolls 2027-02-30 over to March instead of refusing it, so
      // the day is checked by reading the parsed instant back.
      const endOfDay = Date.parse(`${raw}T23:59:59.999Z`);
      if (!Number.isFinite(endOfDay) || !new Date(endOfDay).toISOString().startsWith(raw)) throw new Error("token expiry must be a real date (YYYY-MM-DD)");
      expiresAt = new Date(endOfDay).toISOString();
    } else {
      expiresAt = raw;
    }
  }
  return { name: request.name, capabilities: capabilities as TokenCapability[], repos: repos.filter((r) => r.trim() !== ""), expiresAt };
}

/** Mint a token. Throws an Error whose message is for the operator. */
export async function createToken(deps: TokenAdminDeps, request: NewTokenRequest, createdBy: string, now = new Date()): Promise<{ token: ApiToken; plaintext: string }> {
  return deps.tokens.create({ ...tokenInputOf(request), createdBy }, now);
}

export interface TokenListing {
  token: ApiToken;
  /** active, expired or revoked, judged now. */
  state: "active" | "expired" | "revoked";
  /** Answered reads within the audit window; absent when there is no audit store. */
  reads?: number;
}

/** Every token, newest first, with its state now. Never a hash, never a plaintext. */
export async function listTokens(deps: TokenAdminDeps, now: Date = new Date()): Promise<TokenListing[]> {
  const [tokens, rows] = await Promise.all([deps.tokens.list(), deps.audit ? deps.audit.recent(READ_COUNT_WINDOW) : Promise.resolve(null)]);
  const reads = new Map<string, number>();
  for (const row of rows ?? []) reads.set(row.tokenId, (reads.get(row.tokenId) ?? 0) + 1);
  return tokens.map((token) => ({
    token,
    state: token.revokedAt !== "" ? "revoked" : token.expiresAt !== "" && Date.parse(token.expiresAt) <= now.getTime() ? "expired" : "active",
    ...(rows !== null ? { reads: reads.get(token.id) ?? 0 } : {}),
  }));
}

/** Revoke a token by id. Null when no token has that id. */
export async function revokeToken(deps: TokenAdminDeps, id: unknown, now: Date = new Date()): Promise<ApiToken | null> {
  if (typeof id !== "string" || id === "") throw new Error("token id is required");
  return deps.tokens.revoke(id, now);
}
