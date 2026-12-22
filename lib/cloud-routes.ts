import {
  authCookie,
  clearAuthCookie,
  isAccount,
  isSignup,
  login,
  readAccount,
  requestPasswordReset,
  resetPassword,
  resetPasswordWithToken,
  rotateRecovery,
  SIGNUP_GENERIC,
  signup,
} from "./auth";
import { createMcpToken, listConnectedClients, listMcpTokens, mergeGuestKeys, revokeMcpToken } from "./brain";
import { NOTE_TOO_LONG, tooLong, deleteNote, listNotes, promotePending, saveMemory, updateNote } from "./memory";
import { beginLimit, readLimitedJson } from "./limit";
import { loadSession } from "./session";

function json(status: number, body: unknown, headers = new Headers()): Response {
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

async function readJson(req: Request, max: number): Promise<unknown | Response> {
  try {
    const payload = await readLimitedJson(req, max);
    if (payload === null) return json(413, { error: "Request is too large." });
    return payload;
  } catch {
    return json(400, { error: "Invalid JSON" });
  }
}

export async function handleAuth(req: Request, action: string): Promise<Response> {
  const slot = await beginLimit(req, "auth");
  if (!slot.ok) return json(429, { error: "Too many requests. Try again in a moment." });
  try {
    if (action === "me" && req.method === "GET") {
      const account = await readAccount(req);
      return json(200, { user: account });
    }
    if (action === "logout" && req.method === "POST") {
      const headers = new Headers();
      headers.append("Set-Cookie", clearAuthCookie(req));
      return json(200, { user: null }, headers);
    }
    if ((action === "signup" || action === "login") && req.method === "POST") {
      const payload = await readJson(req, 4_096);
      if (payload instanceof Response) return payload;
      if (!payload || typeof payload !== "object") return json(400, { error: "Invalid request" });
      const email = (payload as { email?: unknown }).email;
      const password = (payload as { password?: unknown }).password;
      const confirm = (payload as { confirm?: unknown }).confirm;
      if (typeof email !== "string" || typeof password !== "string") return json(400, { error: "Email and password are required." });
      if (action === "signup" && typeof confirm !== "string") return json(400, { error: "Confirm your password." });
      const result = action === "signup" ? await signup(email, password, confirm as string) : await login(email, password);
      if (action === "signup" && "message" in result) return json(200, { message: SIGNUP_GENERIC });
      if (!isAccount(result)) return json(400, { error: "error" in result ? result.error : "Could not sign in." });
      const guest = loadSession(req).session;
      await mergeGuestKeys(result.id, guest);
      const headers = new Headers();
      headers.append("Set-Cookie", authCookie(result.id, req, result.session_epoch ?? 1));
      return json(
        200,
        {
          user: { id: result.id, email: result.email },
          recoveryCode: action === "signup" && "recoveryCode" in result ? result.recoveryCode : undefined,
        },
        headers,
      );
    }
    if (action === "forgot-password" && req.method === "POST") {
      const payload = await readJson(req, 4_096);
      if (payload instanceof Response) return payload;
      const email = payload && typeof payload === "object" ? (payload as { email?: unknown }).email : "";
      const result = await requestPasswordReset(typeof email === "string" ? email : "");
      return json(200, result);
    }
    if (action === "reset-password" && req.method === "POST") {
      const payload = await readJson(req, 4_096);
      if (payload instanceof Response) return payload;
      if (!payload || typeof payload !== "object") return json(400, { error: "Could not reset that password." });
      const body = payload as { token?: unknown; password?: unknown; confirm?: unknown };
      if (typeof body.token !== "string" || typeof body.password !== "string" || typeof body.confirm !== "string") {
        return json(400, { error: "Could not reset that password." });
      }
      const result = await resetPasswordWithToken(body.token, body.password, body.confirm);
      if (!isAccount(result)) return json(400, { error: result.error });
      const headers = new Headers();
      headers.append("Set-Cookie", authCookie(result.id, req, result.session_epoch ?? 1));
      return json(200, { user: { id: result.id, email: result.email } }, headers);
    }
    if (action === "reset" && req.method === "POST") {
      const payload = await readJson(req, 4_096);
      if (payload instanceof Response) return payload;
      if (!payload || typeof payload !== "object") return json(400, { error: "Invalid request" });
      const body = payload as { email?: unknown; recoveryCode?: unknown; password?: unknown; confirm?: unknown };
      if (
        typeof body.email !== "string" ||
        typeof body.recoveryCode !== "string" ||
        typeof body.password !== "string" ||
        typeof body.confirm !== "string"
      ) {
        return json(400, { error: "Could not reset that password." });
      }
      const result = await resetPassword(body.email, body.recoveryCode, body.password, body.confirm);
      if (!isSignup(result)) return json(400, { error: result.error });
      const headers = new Headers();
      headers.append("Set-Cookie", authCookie(result.id, req, result.session_epoch ?? 1));
      return json(200, { user: { id: result.id, email: result.email }, recoveryCode: result.recoveryCode }, headers);
    }
    if (action === "recovery" && req.method === "POST") {
      const account = await readAccount(req);
      if (!account) return json(401, { error: "Sign in to rotate the recovery code." });
      const payload = await readJson(req, 4_096);
      if (payload instanceof Response) return payload;
      const password = payload && typeof payload === "object" ? (payload as { password?: unknown }).password : undefined;
      if (typeof password !== "string") return json(400, { error: "Current password is required." });
      const result = await rotateRecovery(account.id, password);
      if ("error" in result) return json(400, result);
      const headers = new Headers();
      headers.append("Set-Cookie", authCookie(account.id, req, result.session_epoch));
      return json(200, { recoveryCode: result.recoveryCode }, headers);
    }
    return json(405, { error: "Method not allowed" });
  } catch {
    return json(500, { error: "Request failed" });
  } finally {
    slot.done();
  }
}

export async function handleBrain(req: Request): Promise<Response> {
  const slot = await beginLimit(req, "brain");
  if (!slot.ok) return json(429, { error: "Too many requests. Try again in a moment." });
  try {
    const account = await readAccount(req);
    if (!account) return json(401, { error: "Sign in to use the shared brain." });
    if (req.method === "GET") {
      await promotePending(account.id);
      const [notes, tokens, clients] = await Promise.all([
        listNotes(account.id),
        listMcpTokens(account.id),
        listConnectedClients(account.id),
      ]);
      return json(200, { notes, tokens, clients });
    }
    if (req.method !== "POST") return json(405, { error: "Method not allowed" });
    const payload = await readJson(req, 196_608);
    if (payload instanceof Response) return payload;
    if (!payload || typeof payload !== "object") return json(400, { error: "Invalid request" });
    const body = payload as Record<string, unknown>;
    const action = typeof body.action === "string" ? body.action : "";
    if (action === "save" || action === "propose") {
      const created = await saveMemory(account.id, {
        content: typeof body.content === "string" ? body.content : typeof body.body === "string" ? body.body : "",
        kind: typeof body.kind === "string" ? body.kind : "fact",
        project: typeof body.project === "string" ? body.project : "",
        tags: typeof body.tags === "string" ? body.tags : "",
        source: "manual",
      });
      return "error" in created ? json(400, created) : json(200, created);
    }
    if (action === "update-note") {
      if (typeof body.content === "string" && tooLong(body.content)) return json(400, { error: NOTE_TOO_LONG });
      const ok = await updateNote(account.id, typeof body.id === "string" ? body.id : "", {
        content: typeof body.content === "string" ? body.content : "",
        kind: typeof body.kind === "string" ? body.kind : "fact",
        project: typeof body.project === "string" ? body.project : "",
        tags: typeof body.tags === "string" ? body.tags : "",
      });
      return ok ? json(200, { ok: true }) : json(404, { error: "Note not found." });
    }
    if (action === "update-proposal" || action === "auto-approve" || action === "approve" || action === "reject") {
      return json(410, { error: "This endpoint is no longer available." });
    }
    if (action === "delete-note") {
      const ok = await deleteNote(account.id, typeof body.id === "string" ? body.id : "");
      return ok ? json(200, { ok: true }) : json(404, { error: "Note not found." });
    }
    if (action === "mcp-create") {
      const created = await createMcpToken(account.id, typeof body.name === "string" ? body.name : "");
      return json(200, created);
    }
    if (action === "mcp-revoke") {
      const ok = await revokeMcpToken(account.id, typeof body.id === "string" ? body.id : "");
      return ok ? json(200, { ok: true }) : json(404, { error: "Token not found." });
    }
    return json(400, { error: "Unknown action" });
  } catch {
    return json(500, { error: "Request failed" });
  } finally {
    slot.done();
  }
}
