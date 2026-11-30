// A person signed in through webx-control (docs/c4-identity-plan.md, C4 step 6): the session in this request, its cookies,
// and the broker calls with this deployment's settings. lib/identity-core.ts holds the checks; this file adds the request.
//
// With WEBX_CONTROL_IDENTITY off (the default) none of it does anything: controlSession() is null and the engines' own sign-in
// is the only way in, as before.
import "server-only";
import { cookies, headers } from "next/headers";
import {
  CONTROL_ACCESS_COOKIE, CONTROL_REFRESH_COOKIE, CONTROL_PENDING_COOKIE, CONTROL_AUTH_PATH,
  SESSION_COOKIE, REFRESH_COOKIE, ENGINE_COOKIE, MFA_PENDING_COOKIE,
} from "./config";
import {
  createBroker, createKeySet, createStatusCache, identityConfig, tokenMatchesSession, verifyAccessToken,
  type AccessClaims, type Broker, type IdentityConfig, type KeyLookup, type SessionTokens, type StatusCache,
} from "./identity-core";
import { clientAddress, trustedProxies } from "./clientAddress";

export { BrokerError } from "./identity-core";

/** A session made by webx-control, as Studio uses it. */
export type ControlSession = {
  token: string;
  uid: string;
  email: string;
  name: string | null;
  sid: string;
  /** the workspace the session is in: every request is scoped to it, a super admin's too */
  tenantKey: string;
  role: string | null;
  customRole: string | null;
  superAdmin: boolean;
  mfa: boolean;
  /** "enroll": the workspace requires a second factor and this person has none yet; nothing but setting one up is allowed */
  scope: "full" | "enroll";
  exp: number;
  workspaces: { key: string; role: string | null }[];
};

type Wiring = { cfg: IdentityConfig; broker: Broker; keyFor: KeyLookup; status: StatusCache };
// One per process, not per module: Next bundles route handlers and pages apart, so this file can be loaded more than once in a
// process, and a session ended by /api/auth/logout has to be forgotten by the cache the pages read as well (at once, not up to
// 30 seconds later). Other Studio processes ask webx-control again within 30 seconds (D16).
const holder = globalThis as typeof globalThis & { __webxIdentity?: Wiring | null };

/** This deployment's broker, key set and status cache, made once per process. */
export function identity(): Wiring | null {
  const cfg = identityConfig();
  if (!cfg) return null;
  const w = holder.__webxIdentity;
  if (!w || w.cfg.baseUrl !== cfg.baseUrl || w.cfg.token !== cfg.token || w.cfg.mode !== cfg.mode) {
    const broker = createBroker(cfg);
    holder.__webxIdentity = { cfg, broker, keyFor: createKeySet(() => broker.jwks()), status: createStatusCache((sid) => broker.status(sid)) };
  }
  return holder.__webxIdentity!;
}

const nowSecs = () => Math.floor(Date.now() / 1000);

function toSession(token: string, c: AccessClaims, workspaces: ControlSession["workspaces"]): ControlSession {
  return {
    token, uid: c.uid, email: c.sub, name: c.name, sid: c.sid, tenantKey: c.tid, role: c.role, customRole: c.crole,
    superAdmin: c.sa, mfa: c.mfa, scope: c.scope, exp: c.exp, workspaces,
  };
}

/** The session an access token stands for, when the token verifies and webx-control says the session is still that. */
export async function sessionFromToken(token: string): Promise<ControlSession | null> {
  const w = identity();
  if (!w || !token) return null;
  const v = await verifyAccessToken(token, w.keyFor, nowSecs());
  if (!v.ok) return null;
  const st = await w.status.get(v.claims.sid);
  if (st === "unavailable" || !st || !tokenMatchesSession(v.claims, st)) return null;
  return toSession(token, v.claims, st.workspaces);
}

/** The person signed in through webx-control in this request, or null (not signed in that way, or it is switched off). */
export async function controlSession(): Promise<ControlSession | null> {
  if (!identityConfig()) return null;
  let token: string | undefined;
  try { token = (await cookies()).get(CONTROL_ACCESS_COOKIE)?.value; } catch { return null; }
  return token ? sessionFromToken(token) : null;
}

/** Whether this request carries a webx-control access cookie at all (good or not). */
export async function hasControlCookie(): Promise<boolean> {
  if (!identityConfig()) return false;
  try { return Boolean((await cookies()).get(CONTROL_ACCESS_COOKIE)?.value); } catch { return false; }
}

/** The session id an access cookie names, proven by its signature even when it has expired: for logging out. */
export async function sessionIdForLogout(): Promise<string | null> {
  const w = identity();
  if (!w) return null;
  const token = (await cookies()).get(CONTROL_ACCESS_COOKIE)?.value;
  if (!token) return null;
  const v = await verifyAccessToken(token, w.keyFor, nowSecs(), { ignoreTimes: true });
  return v.ok ? v.claims.sid : null;
}

// ---------------------------------------------------------------- cookies

const secure = process.env.NODE_ENV === "production";
type Jar = Awaited<ReturnType<typeof cookies>>;

/** Puts a session's tokens in the cookies: the access token for every page, the refresh token for /api/auth only, never sent
 * from another site. Both last until the session's own end (24 hours at most), so an access token that has expired leads to a
 * refresh (middleware.ts) rather than to the sign-in page. */
export function setSessionCookies(jar: Jar, s: SessionTokens): void {
  const now = nowSecs();
  const until = s.absoluteExpiresAt && s.absoluteExpiresAt > now ? s.absoluteExpiresAt - now : 24 * 3600;
  jar.set(CONTROL_ACCESS_COOKIE, s.accessToken, { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: until });
  if (s.refreshToken) {
    jar.set(CONTROL_REFRESH_COOKIE, s.refreshToken, { httpOnly: true, secure, sameSite: "strict", path: CONTROL_AUTH_PATH, maxAge: until });
  }
}

/** The opaque id of a sign-in waiting for the person's second factor (nothing else: no token waits in a cookie). */
export function setPendingCookie(jar: Jar, pendingId: string, expiresAt: number): void {
  const maxAge = Math.max(1, Math.min(600, expiresAt - nowSecs()));
  jar.set(CONTROL_PENDING_COOKIE, pendingId, { httpOnly: true, secure, sameSite: "strict", path: CONTROL_AUTH_PATH, maxAge });
}

export function clearControlCookies(jar: Jar): void {
  jar.set(CONTROL_ACCESS_COOKIE, "", { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: 0 });
  jar.set(CONTROL_REFRESH_COOKIE, "", { httpOnly: true, secure, sameSite: "strict", path: CONTROL_AUTH_PATH, maxAge: 0 });
  jar.set(CONTROL_PENDING_COOKIE, "", { httpOnly: true, secure, sameSite: "strict", path: CONTROL_AUTH_PATH, maxAge: 0 });
}

/** The engines' own session cookies: cleared when a person signs in through webx-control, so one session is in force. */
export function clearLegacyCookies(jar: Jar): void {
  for (const name of [SESSION_COOKIE, REFRESH_COOKIE, ENGINE_COOKIE, MFA_PENDING_COOKIE]) jar.delete(name);
}

export async function refreshCookie(): Promise<string | null> {
  return (await cookies()).get(CONTROL_REFRESH_COOKIE)?.value || null;
}

export async function pendingCookie(): Promise<string | null> {
  return (await cookies()).get(CONTROL_PENDING_COOKIE)?.value || null;
}

// ---------------------------------------------------------------- who is asking

const PROXIES = trustedProxies(process.env.WEBX_TRUSTED_PROXIES);

/** The caller's address and browser, for webx-control's sign-in audit rows (lib/clientAddress.ts: the entry our own proxy added). */
export async function callerDetails(): Promise<{ ip: string | null; userAgent: string | null }> {
  const h = await headers();
  const ip = clientAddress(h.get("x-forwarded-for"), PROXIES);
  return { ip: ip && ip !== "unknown" ? ip.slice(0, 64) : null, userAgent: (h.get("user-agent") || "").slice(0, 200) || null };
}

/** A same-origin path to go to after signing in, or the dashboard: never another site ("//evil.example", "/\\evil.example"). */
export function safeNext(next: string | null | undefined, base: string): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return "/dashboard";
  try {
    const u = new URL(next, base);
    return u.origin === new URL(base).origin ? u.pathname + u.search + u.hash : "/dashboard";
  } catch {
    return "/dashboard";
  }
}
