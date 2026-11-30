import { roleAllows, tokenAllowsRepo } from "teploy-ship/runtime";
import type { RunMeta, ShipRuntime } from "teploy-ship/runtime";
import type { WorkflowEvent } from "@neutron-build/workflow";

import { repoSlug } from "../../../dist/repository-reference.js";
import { shipRuntime } from "./store.server.js";
import type { Principal } from "./session.server.js";

/**
 * May this principal view this run and everything bound to it (its
 * recordings and screenshots on the artifact route)? THE one place that
 * answers it.
 *
 * Two kinds of caller, one rule each (lane 1.3a):
 *
 *   - A person (a session, the master token): any signed-in viewer may view
 *     every run, exactly as before. Roles are deployment-wide; when
 *     per-project membership exists, it changes here and nowhere else.
 *   - A scoped API token (`Principal.token`): only when the run's repository
 *     is in the token's allowlist, as an exact `owner/repo` match on the slug
 *     every run records (RunMeta.repo). A run with no repository is in
 *     nobody's allowlist, and a token whose grant is somehow empty allows
 *     nothing.
 *
 * The run is named by its id. A token's answer costs one lookup to find the
 * run's repository unless the caller, who has often already read the run,
 * supplies it through `deps.repoOf`; a person's answer never costs a lookup.
 *
 * A refusal is always expressed as "not found" by the callers (404, the same
 * body an unknown run gets), never as 403: a 403 would confirm that a run of
 * another repository exists.
 */
export interface RunAccessDeps {
  /** Where a run's `owner/name` repository slug comes from. Defaults to the configured store. */
  repoOf?: (runId: string) => Promise<string | undefined>;
}

export type MayViewRun = (user: Principal, runId: string, deps?: RunAccessDeps) => Promise<boolean>;

export async function mayViewRun(user: Principal, runId: string, deps: RunAccessDeps = {}): Promise<boolean> {
  if (!roleAllows(user.role, "viewer")) return false;
  if (user.token === undefined) return true;
  return tokenAllowsRepo(user.token, await (deps.repoOf ?? repoOfRunInStore)(runId));
}

/**
 * The `owner/name` slug of the repository a run works on, from what has
 * already been read: RunMeta.repo (recorded at enqueue), else the
 * `run-started` input reduced the same way for a run that predates the field.
 * Undefined for a workspace-only run, and for no run at all.
 *
 * RunMeta.repo is a slug by contract — enqueue stores `repoSlug(url)`, never
 * the reference — but a hand-edited or migrated store can hold anything, and
 * every other reader of a stored repo key here folds it (`repoSlug(x) ?? x`,
 * see scoped-repo-stats.ts). So a value that is a reference is reduced; one
 * that is neither is compared as it is, which matches no allowlist.
 */
export function repoOfRun(meta: Pick<RunMeta, "repo"> | null | undefined, events: readonly WorkflowEvent[]): string | undefined {
  if (meta?.repo !== undefined && meta.repo !== "") return repoSlug(meta.repo) ?? meta.repo.trim().toLowerCase();
  const started = events.find((e) => e.type === "run-started");
  const input = (started?.data as { input?: { repo?: unknown } } | undefined)?.input;
  return typeof input?.repo === "string" ? (repoSlug(input.repo) ?? undefined) : undefined;
}

/** A run's repository, reading its meta and — only if meta does not say — its log. */
export async function runRepoOf(runtime: Pick<ShipRuntime, "loadMeta" | "store">, runId: string): Promise<string | undefined> {
  const meta = await runtime.loadMeta(runId);
  const fromMeta = repoOfRun(meta, []);
  if (fromMeta !== undefined) return fromMeta;
  return repoOfRun(meta, await runtime.store.load(runId));
}

/** The default lookup against the configured store. A store that cannot answer names no repository, which allows nothing. */
async function repoOfRunInStore(runId: string): Promise<string | undefined> {
  try {
    return await runRepoOf(await shipRuntime(), runId);
  } catch {
    return undefined;
  }
}

/**
 * May this principal download this artifact? A bound artifact follows its
 * run; one without a run binding predates it and is admin-only, fail-closed.
 * The route answers 404 either way, so a refusal does not confirm the id.
 */
export async function mayViewArtifact(
  user: Principal,
  artifact: { runId?: string },
  mayView: MayViewRun = mayViewRun,
  deps: RunAccessDeps = {},
): Promise<boolean> {
  if (artifact.runId === undefined) return user.role === "admin";
  return mayView(user, artifact.runId, deps);
}
