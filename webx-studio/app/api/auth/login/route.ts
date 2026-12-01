import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { strapiLogin } from "@/lib/strapi";
import { wordpressLogin } from "@/lib/wordpress";
import { SESSION_COOKIE, SESSION_TTL, REFRESH_COOKIE, REFRESH_TTL, ENGINE_COOKIE, MFA_PENDING_COOKIE, MFA_PENDING_TTL } from "@/lib/config";
import { isMfaEnabled, rosterTenantKeyOf } from "@/lib/cms/governance";
import { clearControlCookies, endCurrentControlSession, identity } from "@/lib/identity";

/** C4 step 6, WEBX_CONTROL_IDENTITY=control: a member of a workspace that signs in only through webx-control (its mode is
 * "control") may not use the old password sign-in. Decided before the password is tried, and refused when webx-control cannot
 * be asked (it is then the one that decides). A person on no workspace's roster (a super admin) keeps the old way until it is
 * retired (step 11). */
async function passwordRefusedFor(email: string): Promise<NextResponse | null> {
  const w = identity();
  if (!w || w.cfg.mode !== "control") return null;
  const unavailable = () => NextResponse.json({ error: "Sign-in is temporarily unavailable — please try again shortly." }, { status: 503 });
  // the workspace list has to be read for this: when it cannot be, nobody is let in by password (C4 step 6 review: an empty list
  // read as "on no workspace's roster", which let everyone in)
  let key: string | null;
  try { key = await rosterTenantKeyOf(String(email)); } catch { return unavailable(); }
  if (!key) return null;
  let ws;
  try { ws = await w.broker.workspace(key); }
  catch { return unavailable(); }
  if (ws?.mode !== "control") return null;
  return NextResponse.json({ error: "This workspace signs in with your organisation's account.", tenant: key, reason: "legacy_password_refused" }, { status: 403 });
}

export async function POST(req: Request) {
  const { email, password, engine } = await req.json().catch(() => ({}));
  if (!email || !password) {
    return NextResponse.json({ error: "Email and password required" }, { status: 400 });
  }
  const jar = await cookies();
  const base = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/" };

  // Which engine to authenticate against comes from the login form itself
  // (Phase 6 — engine is a per-tenant field, not a deployment-wide switch;
  // see docs/TECHNICAL.md), not inferred by trying both — that would double
  // login attempts against Strapi's own admin-login rate limiter for every
  // WordPress-tenant sign-in.
  if (engine === "wordpress") {
    // WordPress Application Passwords: "email" here is actually the WP
    // username, "password" the application password. Long-lived, no
    // rotation — no refresh cookie needed (see /api/auth/refresh).
    const res = await wordpressLogin(email, password);
    if (!res.ok) {
      if ("network" in res) return NextResponse.json({ error: "Cannot reach WordPress. Make sure it is running." }, { status: 502 });
      return NextResponse.json({ error: "Invalid username or application password" }, { status: 401 });
    }
    // a WordPress account whose e-mail is on the roster of a workspace that signs in only through webx-control does not get an
    // old-style session either (the check needs the account's e-mail, which WordPress gives once the password is right)
    const wpEmail = typeof res.user?.email === "string" ? res.user.email : "";
    if (wpEmail) {
      const refused = await passwordRefusedFor(wpEmail);
      if (refused) return refused;
    } else if (identity()?.cfg.mode === "control") {
      return NextResponse.json({ error: "This account has no e-mail address to check its workspace's sign-in by." }, { status: 403 });
    }
    await endCurrentControlSession();
    clearControlCookies(jar);
    jar.set(SESSION_COOKIE, res.token, { ...base, maxAge: SESSION_TTL });
    jar.set(ENGINE_COOKIE, "wordpress", { ...base, maxAge: SESSION_TTL });
    return NextResponse.json({ ok: true, user: { email: res.user?.email || res.user?.name } });
  }

  const refused = await passwordRefusedFor(email);
  if (refused) return refused;

  const res = await strapiLogin(email, password);
  if (!res.ok) {
    if ("network" in res) {
      return NextResponse.json(
        { error: "Cannot reach the Strapi backend. Make sure it is running." },
        { status: 502 }
      );
    }
    return NextResponse.json({ error: "Invalid email or password" }, { status: 401 });
  }
  // Real per-user MFA (see governance.ts's MFA functions) — opt-in per
  // admin, so an un-enrolled account's login is completely unaffected by
  // any of this. An enrolled account's real token isn't promoted to the
  // actual session cookie yet: it's stashed in a short-lived, distinct
  // cookie until a correct code lands at /api/auth/mfa/verify-login. Still
  // httpOnly throughout — the token never reaches client JS either way.
  let mfaOn: boolean;
  try {
    mfaOn = await isMfaEnabled(email);
  } catch {
    // A lookup failure here used to be swallowed into "not enrolled,"
    // silently letting an MFA-enrolled admin in on password alone — see
    // findMfaRow's own comment. Refuse the login instead; the same
    // condition (a transient Strapi/scheduler-credential blip) is retried
    // by the client on the next attempt.
    return NextResponse.json({ error: "Sign-in is temporarily unavailable — please try again shortly." }, { status: 503 });
  }
  if (mfaOn) {
    jar.set(MFA_PENDING_COOKIE, JSON.stringify({ token: res.token, refresh: res.refresh ?? null, email }), {
      ...base, maxAge: MFA_PENDING_TTL,
    });
    return NextResponse.json({ mfaRequired: true });
  }
  // Token is stored httpOnly — it never reaches client JavaScript (BFF security model).
  await endCurrentControlSession();
  clearControlCookies(jar);
  jar.set(SESSION_COOKIE, res.token, { ...base, maxAge: SESSION_TTL });
  jar.set(ENGINE_COOKIE, "strapi", { ...base, maxAge: SESSION_TTL });
  // store the rotating refresh token so the session can be silently renewed
  if (res.refresh) jar.set(REFRESH_COOKIE, res.refresh, { ...base, maxAge: REFRESH_TTL });
  return NextResponse.json({ ok: true, user: { email: res.user?.email } });
}
