import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { sql } from "./db";
import { publicOrigin } from "./origin";
import { clearCookie, open, readCookies, requestIsSecure, seal, serializeCookie } from "./session";

const scrypt = promisify(scryptCb);
export const AUTH_COOKIE = "nexus_auth";
const AUTH_MAX_AGE = 60 * 60 * 24 * 30;

export type Account = { id: string; email: string; session_epoch?: number };
export type SignupResult = Account & { recoveryCode: string };

function newId(): string {
  return randomBytes(18).toString("base64url");
}

export function normalizeEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  if (email.length < 5 || email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

export function passwordProblem(value: string): string | null {
  if (value.length < 10 || value.length > 200) return "Use a password with 10 to 200 characters.";
  return null;
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = (await scrypt(password, salt, 64)) as Buffer;
  return `${salt.toString("base64url")}.${hash.toString("base64url")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltText, hashText] = stored.split(".");
  if (!saltText || !hashText) return false;
  const salt = Buffer.from(saltText, "base64url");
  const expected = Buffer.from(hashText, "base64url");
  const actual = (await scrypt(password, salt, 64)) as Buffer;
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function confirmProblem(password: string, confirm: string): string | null {
  if (password !== confirm) return "Passwords do not match.";
  return null;
}

function newRecoveryCode(): string {
  return `nxr_${randomBytes(18).toString("base64url")}`;
}

function hashRecovery(code: string): string {
  return createHash("sha256").update(code.trim()).digest("hex");
}

function recoveryMatches(code: string, stored: string | null): boolean {
  if (!stored) return false;
  const left = Buffer.from(hashRecovery(code), "hex");
  const right = Buffer.from(stored, "hex");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function authCookie(userId: string, req: Request, epoch = 1): string {
  const token = seal({ uid: userId, exp: Date.now() + AUTH_MAX_AGE * 1000, epoch });
  return serializeCookie(AUTH_COOKIE, token, AUTH_MAX_AGE, requestIsSecure(req));
}

export function clearAuthCookie(req: Request): string {
  return clearCookie(AUTH_COOKIE, req);
}

export async function readAccount(req: Request): Promise<Account | null> {
  const token = readCookies(req).get(AUTH_COOKIE);
  if (!token) return null;
  const value = open(token);
  if (!value || typeof value !== "object") return null;
  const bag = value as { uid?: unknown; exp?: unknown; epoch?: unknown };
  if (typeof bag.uid !== "string" || typeof bag.exp !== "number" || bag.exp < Date.now()) return null;
  const rows = await sql<Account>("select id, email, session_epoch from users where id = $1", [bag.uid]);
  const account = rows[0];
  if (!account) return null;
  const epoch = typeof bag.epoch === "number" ? bag.epoch : 1;
  if ((account.session_epoch ?? 1) !== epoch) return null;
  return { id: account.id, email: account.email, session_epoch: account.session_epoch ?? 1 };
}

export const SIGNUP_GENERIC = "If that email can be used for a new account, sign in to continue.";

export async function signup(email: string, password: string, confirm: string): Promise<SignupResult | { error: string } | { message: string }> {
  const normalized = normalizeEmail(email);
  if (!normalized) return { error: "Enter a valid email." };
  const problem = passwordProblem(password) ?? confirmProblem(password, confirm);
  if (problem) return { error: problem };
  const existing = await sql("select id from users where email = $1", [normalized]);
  if (existing.length) return { message: SIGNUP_GENERIC };
  const recoveryCode = newRecoveryCode();
  const account = { id: newId(), email: normalized, session_epoch: 1, recoveryCode };
  await sql("insert into users (id, email, password_hash, recovery_hash, session_epoch) values ($1, $2, $3, $4, 1)", [
    account.id,
    account.email,
    await hashPassword(password),
    hashRecovery(recoveryCode),
  ]);
  await sql("insert into workspaces (id, user_id, name) values ($1, $2, $3)", [newId(), account.id, "Shared brain"]);
  return account;
}

export async function login(email: string, password: string): Promise<Account | { error: string }> {
  const normalized = normalizeEmail(email);
  if (!normalized) return { error: "Email or password is wrong." };
  const rows = await sql<{ id: string; email: string; password_hash: string; session_epoch: number }>(
    "select id, email, password_hash, session_epoch from users where email = $1",
    [normalized],
  );
  const row = rows[0];
  if (!row || !(await verifyPassword(password, row.password_hash))) return { error: "Email or password is wrong." };
  return { id: row.id, email: row.email, session_epoch: row.session_epoch ?? 1 };
}

export async function resetPassword(
  email: string,
  recoveryCode: string,
  password: string,
  confirm: string,
): Promise<SignupResult | { error: string }> {
  const mismatch = passwordProblem(password) ?? confirmProblem(password, confirm);
  if (mismatch) return { error: mismatch };
  const normalized = normalizeEmail(email);
  const generic = { error: "Could not reset that password." };
  if (!normalized || !recoveryCode.trim()) return generic;
  const rows = await sql<{ id: string; email: string; recovery_hash: string | null; session_epoch: number }>(
    "select id, email, recovery_hash, session_epoch from users where email = $1",
    [normalized],
  );
  const row = rows[0];
  if (!row || !recoveryMatches(recoveryCode, row.recovery_hash)) return generic;
  const nextCode = newRecoveryCode();
  const epoch = (row.session_epoch ?? 1) + 1;
  await sql("update users set password_hash = $1, recovery_hash = $2, session_epoch = $3 where id = $4", [
    await hashPassword(password),
    hashRecovery(nextCode),
    epoch,
    row.id,
  ]);
  return { id: row.id, email: row.email, session_epoch: epoch, recoveryCode: nextCode };
}

const RESET_OK = "If that email has an account, a reset link is on the way.";

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function requestPasswordReset(email: string, fetchImpl: typeof fetch = fetch): Promise<{ message: string }> {
  const normalized = normalizeEmail(email);
  const apiKey = process.env.RESEND_API_KEY?.trim() ?? "";
  const origin = publicOrigin();
  if (!normalized || !apiKey || !origin) return { message: RESET_OK };
  const rows = await sql<{ id: string; email: string }>("select id, email from users where email = $1", [normalized]);
  const user = rows[0];
  if (!user) return { message: RESET_OK };
  const recent = await sql<{ n: string }>(
    "select count(*)::text as n from rate_events where bucket = $1 and at > $2",
    [`reset-email:${normalized}`, Date.now() - 15 * 60_000],
  );
  if (Number(recent[0]?.n ?? 0) >= 3) return { message: RESET_OK };
  await sql("insert into rate_events (id, bucket, at) values ($1, $2, $3)", [
    randomBytes(12).toString("base64url"),
    `reset-email:${normalized}`,
    Date.now(),
  ]);
  const token = randomBytes(32).toString("base64url");
  await sql("update password_reset_tokens set used_at = now() where user_id = $1 and used_at is null", [user.id]);
  await sql(
    "insert into password_reset_tokens (id, user_id, token_hash, expires_at) values ($1, $2, $3, now() + interval '30 minutes')",
    [randomBytes(12).toString("base64url"), user.id, hashToken(token)],
  );
  const from = process.env.RESEND_FROM_EMAIL?.trim() || "NEXUS <onboarding@resend.dev>";
  const link = `${origin}/#reset_token=${encodeURIComponent(token)}`;
  try {
    await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [user.email],
        subject: "Reset your NEXUS password",
        text: `Reset your password: ${link}\nThis link expires in 30 minutes.`,
      }),
    });
  } catch {
    // The response stays generic even if delivery fails.
  }
  return { message: RESET_OK };
}

export async function resetPasswordWithToken(
  token: string,
  password: string,
  confirm: string,
): Promise<Account | { error: string }> {
  const mismatch = passwordProblem(password) ?? confirmProblem(password, confirm);
  if (mismatch) return { error: mismatch };
  const generic = { error: "Could not reset that password." };
  if (!token.trim()) return generic;
  const claimed = await sql<{ user_id: string }>(
    "update password_reset_tokens set used_at = now() where token_hash = $1 and used_at is null and expires_at > now() returning user_id",
    [hashToken(token)],
  );
  const row = claimed[0];
  if (!row) return generic;
  const users = await sql<{ id: string; email: string; session_epoch: number }>(
    "select id, email, session_epoch from users where id = $1",
    [row.user_id],
  );
  const user = users[0];
  if (!user) return generic;
  const epoch = (user.session_epoch ?? 1) + 1;
  await sql("update users set password_hash = $1, session_epoch = $2 where id = $3", [await hashPassword(password), epoch, user.id]);
  return { id: user.id, email: user.email, session_epoch: epoch };
}

export async function rotateRecovery(userId: string, password: string): Promise<{ recoveryCode: string; session_epoch: number } | { error: string }> {
  const rows = await sql<{ password_hash: string; session_epoch: number }>(
    "select password_hash, session_epoch from users where id = $1",
    [userId],
  );
  const row = rows[0];
  if (!row || !(await verifyPassword(password, row.password_hash))) return { error: "Current password is wrong." };
  const recoveryCode = newRecoveryCode();
  const epoch = (row.session_epoch ?? 1) + 1;
  await sql("update users set recovery_hash = $1, session_epoch = $2 where id = $3", [hashRecovery(recoveryCode), epoch, userId]);
  return { recoveryCode, session_epoch: epoch };
}

export function isAccount(value: Account | SignupResult | { error: string } | { message: string }): value is Account {
  return "id" in value;
}

export function isSignup(value: SignupResult | { error: string }): value is SignupResult {
  return "recoveryCode" in value;
}
