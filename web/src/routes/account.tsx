import { shipRuntime } from "../lib/store.server.js";
import { currentSessionId, currentUser, revokeUserSessions } from "../lib/session.server.js";
import { requireRouteRole } from "../lib/route-access.server.js";

export const config = { mode: "app" };

interface AccountData {
  user: string;
  role: string;
  tokenSession: boolean;
}

export async function loader({ request }: { request: Request }): Promise<AccountData> {
  await requireRouteRole(request, "/account", "loader");
  const me = await currentUser(request);
  return { user: me?.user ?? "", role: me?.role ?? "viewer", tokenSession: me?.user === "token" };
}

export async function action({ request }: { request: Request }): Promise<{ error?: string; ok?: string }> {
  await requireRouteRole(request, "/account", "action");
  const me = await currentUser(request);
  if (me === null) return { error: "Not signed in." };
  const form = await request.formData();
  const runtime = await shipRuntime();

  // "Sign out everywhere else": every other session this identity holds ends
  // on its next request; this browser stays signed in. For the master
  // credential that is every session anyone opened with the token.
  if (String(form.get("intent") ?? "") === "signout-others") {
    const sid = await currentSessionId(request);
    const ended = await revokeUserSessions(me.user, sid !== null ? { exceptSid: sid } : {}, { sessions: runtime.webSessions });
    return { ok: ended === 0 ? "No other sessions were signed in." : `Signed out ${ended} other session${ended === 1 ? "" : "s"}.` };
  }

  if (me.user === "token") {
    return { error: "You are signed in with the access token, not a user account — nothing to change here." };
  }
  const current = String(form.get("current") ?? "");
  const next = String(form.get("next") ?? "");
  if ((await runtime.users.verify(me.user, current)) === null) {
    return { error: "Current password is incorrect." };
  }
  try {
    await runtime.users.setPassword(me.user, next);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Failed." };
  }
  // A changed password ends every OTHER session (audit 2026-12, S-2): the
  // usual reason to change one is that someone else may have it. This browser
  // keeps its session — it just proved the current password.
  const sid = await currentSessionId(request);
  const ended = await revokeUserSessions(me.user, sid !== null ? { exceptSid: sid } : {}, { sessions: runtime.webSessions });
  return { ok: ended > 0 ? `Password changed. Signed out ${ended} other session${ended === 1 ? "" : "s"}.` : "Password changed." };
}

export default function Account({ data, actionData }: { data: AccountData; actionData?: { error?: string; ok?: string } }) {
  return (
    <>
      <h1 class="page">Account</h1>
      <p class="meta">
        Signed in as <b>{data.user}</b> · role <b>{data.role}</b>.
      </p>
      {data.tokenSession && actionData?.error !== undefined && <p style="color:var(--red)">{actionData.error}</p>}
      {data.tokenSession && actionData?.ok !== undefined && <p style="color:var(--green)">{actionData.ok}</p>}
      {data.tokenSession ? (
        <p class="meta">
          You are signed in with the server access token, not a personal account. Ask an admin to create you an account
          on <a href="/settings?view=team">Settings</a>.
        </p>
      ) : (
        <>
          <h2 class="section">Change password</h2>
          {actionData?.error !== undefined && <p style="color:var(--red)">{actionData.error}</p>}
          {actionData?.ok !== undefined && <p style="color:var(--green)">{actionData.ok}</p>}
          <form method="post" class="login" style="margin:8px 0">
            <input type="password" name="current" placeholder="current password" autocomplete="current-password" />
            <input type="password" name="next" placeholder="new password (8+ chars)" autocomplete="new-password" />
            <button type="submit">Change password</button>
          </form>
        </>
      )}
      <h2 class="section">Sessions</h2>
      <p class="meta">Sign out every other browser signed in as {data.user}. This one stays signed in.</p>
      <form method="post" style="margin:8px 0">
        <input type="hidden" name="intent" value="signout-others" />
        <button type="submit">Sign out everywhere else</button>
      </form>
    </>
  );
}
