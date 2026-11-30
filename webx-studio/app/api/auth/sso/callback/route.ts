import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { resolveSsoRuntimeConfig, ssoLogin, workspaceEngine } from "@/lib/cms/governance";
import { exchangeCode } from "@/lib/oidc";
import { CmsError } from "@/lib/cms/types";
import { SESSION_COOKIE, SESSION_TTL, REFRESH_COOKIE, REFRESH_TTL, ENGINE_COOKIE, SSO_PENDING_COOKIE } from "@/lib/config";
import {
  BrokerError, callerDetails, clearControlCookies, clearLegacyCookies, identity, safeNext, setPendingCookie, setSessionCookies,
} from "@/lib/identity";

type Pending = { via?: "control"; tenantKey: string; codeVerifier: string; state: string; nonce?: string; next?: string };

export async function GET(req: NextRequest) {
  const jar = await cookies();
  const pendingRaw = jar.get(SSO_PENDING_COOKIE)?.value;
  jar.delete(SSO_PENDING_COOKIE);
  if (!pendingRaw) return NextResponse.redirect(new URL("/login?error=sso_expired", req.url));

  let pending: Pending;
  try { pending = JSON.parse(pendingRaw); }
  catch { return NextResponse.redirect(new URL("/login?error=sso_expired", req.url)); }
  if (!pending || typeof pending.tenantKey !== "string" || typeof pending.codeVerifier !== "string" || typeof pending.state !== "string") {
    return NextResponse.redirect(new URL("/login?error=sso_expired", req.url));
  }
  const back = (error: string) =>
    NextResponse.redirect(new URL(`/login?tenant=${encodeURIComponent(pending.tenantKey)}&error=${encodeURIComponent(error)}`, req.url));

  if (pending.via === "control") return controlCallback(req, jar, pending, back);

  // The old SSO is only for a workspace that does not sign in through webx-control. The pending cookie is the browser's own (an
  // unsigned note of what the start route did), so it is not what decides: a workspace in "both" or "control" mode is refused
  // here however the cookie reads, and so is any when webx-control cannot be asked.
  const w = identity();
  if (w) {
    let ws;
    try { ws = await w.broker.workspace(pending.tenantKey); } catch { return back("sso_unavailable"); }
    if (ws && ws.mode !== "legacy") return back("sso_expired");
  }

  const cfg = await resolveSsoRuntimeConfig(pending.tenantKey);
  if (!cfg) return back("sso_disabled");

  let result: { email: string };
  try {
    result = await exchangeCode(cfg, new URL(req.url), pending.codeVerifier, pending.state);
  } catch {
    return back("sso_failed");
  }

  let login: { token: string; refresh: string | null };
  try {
    login = await ssoLogin(pending.tenantKey, result.email);
  } catch (e) {
    return back(e instanceof CmsError ? e.message : "sso_failed");
  }

  const base = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/" };
  clearControlCookies(jar);
  jar.set(SESSION_COOKIE, login.token, { ...base, maxAge: SESSION_TTL });
  jar.set(ENGINE_COOKIE, "strapi", { ...base, maxAge: SESSION_TTL });
  if (login.refresh) jar.set(REFRESH_COOKIE, login.refresh, { ...base, maxAge: REFRESH_TTL });

  // `next.startsWith("/")` alone lets a protocol-relative value through —
  // "//evil.com" passes that check but new URL("//evil.com", req.url)
  // resolves to https://evil.com, an open redirect at the end of a real
  // login flow. Found in a full-codebase audit (2026-09-12). safeNext rejects
  // "//" (and "/\") and confirms the resolved URL is same-origin.
  return NextResponse.redirect(new URL(safeNext(pending.next, req.url), req.url));
}

/** C4 step 6: the provider vouched for the person; webx-control decides whether they may sign in to the workspace, and how. */
async function controlCallback(req: NextRequest, jar: Awaited<ReturnType<typeof cookies>>, pending: Pending, back: (error: string) => NextResponse) {
  const w = identity();
  if (!w || typeof pending.nonce !== "string" || !pending.nonce) return back("sso_expired");
  // The workspace's settings are read again: one that went back to legacy, or changed its provider, in the meantime is not signed in to
  let ws;
  try { ws = await w.broker.workspace(pending.tenantKey); } catch { return back("sso_unavailable"); }
  if (!ws || ws.mode === "legacy" || !ws.issuer || !ws.clientId) return back("sso_disabled");
  if ((await workspaceEngine(pending.tenantKey)) !== "strapi") return back("control_engine_not_ready");

  let said: { email: string; emailVerified: boolean; sub: string; issuer: string; amr: string[] };
  try {
    said = await exchangeCode({ issuerUrl: ws.issuer, clientId: ws.clientId, clientSecret: ws.clientSecret || "" }, new URL(req.url), pending.codeVerifier, pending.state, pending.nonce);
  } catch {
    return back("sso_failed");
  }

  const { ip, userAgent } = await callerDetails();
  try {
    const begun = await w.broker.signIn({
      issuer: said.issuer, subject: said.sub, email: said.email, emailVerified: said.emailVerified, amr: said.amr,
      ip, userAgent, tenantKey: pending.tenantKey,
    });
    const next = safeNext(pending.next, req.url);
    if (begun.kind === "mfa") {
      // the person has a second factor: the sign-in waits in webx-control, and only its opaque id waits here
      setPendingCookie(jar, begun.pendingId, begun.expiresAt);
      return NextResponse.redirect(new URL(`/login?mfa=control&next=${encodeURIComponent(next)}`, req.url));
    }
    clearLegacyCookies(jar);
    setSessionCookies(jar, begun.session);
    return NextResponse.redirect(new URL(next, req.url));
  } catch (e) {
    // webx-control's reason (sessions.rs decide): not_a_member, unknown_user, user_disabled, email_not_verified, issuer_mismatch, ...
    return back(e instanceof BrokerError ? e.reason : "sso_failed");
  }
}
