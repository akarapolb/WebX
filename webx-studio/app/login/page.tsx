"use client";
import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Icon from "@/components/Icon";
import { sameSitePath } from "@/lib/safePath";

const ENGINES = [
  { id: "strapi" as const, label: "Strapi", sub: "Sign in with your Strapi administrator account.", idLabel: "Email", idPlaceholder: "admin@webx.io", idType: "email" as const, pwLabel: "Password", pwPlaceholder: "••••••••" },
  { id: "wordpress" as const, label: "WordPress", sub: "Sign in with your WordPress username and Application Password.", idLabel: "Username", idPlaceholder: "org-editor", idType: "text" as const, pwLabel: "Application Password", pwPlaceholder: "xxxx xxxx xxxx xxxx" },
];

const SSO_ERRORS: Record<string, string> = {
  missing_tenant: "No workspace specified for SSO sign-in.",
  sso_disabled: "SSO isn't enabled for this workspace.",
  sso_expired: "Your sign-in attempt expired — please try again.",
  sso_failed: "SSO sign-in failed — please try again or contact an administrator.",
  // sign-in through webx-control (C4 step 6): its reasons (webx-control/src/sessions.rs) and Studio's own
  sso_unavailable: "The sign-in service cannot be reached — please try again shortly.",
  unknown_workspace: "There is no workspace with that name.",
  control_engine_not_ready: "This workspace cannot be opened with your organisation's account yet.",
  legacy_retired: "Signing in with an engine account has been retired: sign in with your organisation's account.",
  not_a_member: "Your account is not a member of this workspace. Ask one of its administrators to add you.",
  unknown_user: "There is no account for you in this workspace. Ask one of its administrators to add you.",
  user_disabled: "Your account is disabled.",
  email_not_verified: "Your organisation's sign-in has not verified your e-mail address.",
  issuer_mismatch: "That is not this workspace's sign-in provider.",
  subject_changed: "Your e-mail address already signs in here as someone else. Ask an administrator to fix the link.",
  super_admin_needs_operator_link: "A platform administrator signs in only through an account an operator has linked.",
  workspace_legacy: "This workspace does not use your organisation's sign-in.",
  workspace_not_configured: "This workspace does not use your organisation's sign-in.",
  mfa_required: "This workspace requires a second factor: sign in again and enter your code.",
};

function Login() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const ssoTenant = searchParams.get("tenant") || "";
  const nextParam = searchParams.get("next") || "";
  // a sign-in through webx-control waiting for the person's code (app/api/auth/sso/callback): the code step straight away
  const controlMfa = searchParams.get("mfa") === "control";
  const [orgOn, setOrgOn] = useState(false);
  const [orgKey, setOrgKey] = useState(ssoTenant);
  const [engine, setEngine] = useState<"strapi" | "wordpress">("strapi");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [mfaStep, setMfaStep] = useState(controlMfa);
  const [mfaCode, setMfaCode] = useState("");
  const [ssoAvailable, setSsoAvailable] = useState(false);
  const cfg = ENGINES.find((e) => e.id === engine)!;

  useEffect(() => {
    const errParam = searchParams.get("error");
    if (errParam) setErr(SSO_ERRORS[errParam] || errParam);
  }, [searchParams]);

  // whether this Studio offers signing in with an organisation's account through webx-control (WEBX_CONTROL_IDENTITY)
  useEffect(() => {
    fetch("/api/auth/sso/status").then((r) => (r.ok ? r.json() : null)).then((j) => setOrgOn(Boolean(j?.organisation))).catch(() => setOrgOn(false));
  }, []);
  function orgSignIn(e: { preventDefault(): void }) {
    e.preventDefault();
    const key = orgKey.trim().toLowerCase();
    if (!key) { setErr("Enter your workspace's name."); return; }
    window.location.assign("/api/auth/sso/login?tenant=" + encodeURIComponent(key) + (nextParam ? "&next=" + encodeURIComponent(nextParam) : ""));
  }

  useEffect(() => {
    if (!ssoTenant) { setSsoAvailable(false); return; }
    fetch("/api/auth/sso/status?tenant=" + encodeURIComponent(ssoTenant))
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => setSsoAvailable(Boolean(j?.enabled)))
      .catch(() => setSsoAvailable(false));
  }, [ssoTenant]);

  const ssoLoginHref = "/api/auth/sso/login?tenant=" + encodeURIComponent(ssoTenant) + (nextParam ? "&next=" + encodeURIComponent(nextParam) : "");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr("");
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, engine }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.mfaRequired) { setMfaStep(true); setBusy(false); return; }
      if (r.ok) { router.replace("/dashboard"); router.refresh(); }
      else { setErr(j.error || "Sign-in failed"); setBusy(false); }
    } catch { setErr("Cannot reach the server"); setBusy(false); }
  }

  async function submitMfa(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr("");
    try {
      const r = await fetch("/api/auth/mfa/verify-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: mfaCode }),
      });
      if (r.ok) { router.replace(controlMfa ? (sameSitePath(nextParam, window.location.origin) ?? "/dashboard") : "/dashboard"); router.refresh(); }
      else {
        const j = await r.json().catch(() => ({}));
        setErr(j.error || "Verification failed"); setBusy(false);
        // the sign-in it was for is over (expired, or refused when decided again): start again
        if (controlMfa && r.status === 401 && j.reason) { setMfaStep(false); }
      }
    } catch { setErr("Cannot reach the server"); setBusy(false); }
  }

  if (mfaStep) {
    return (
      <div className="auth">
        <form className="auth-card" onSubmit={submitMfa}>
          <div className="auth-logo">
            <div className="brand-mark">W</div>
            <div><h1>WebX <span className="gw">Studio</span></h1></div>
          </div>
          <p className="sub">Enter the 6-digit code from your authenticator app, or a recovery code.</p>
          <p className="auth-err">{err}</p>
          <div className="fld ic">
            <label htmlFor="mfaCode">Code</label>
            <Icon name="hash" />
            <input id="mfaCode" type="text" inputMode="numeric" autoComplete="one-time-code" autoFocus required
              value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} placeholder="000000" />
          </div>
          <button className="btn btn--p" type="submit" disabled={busy}>
            {busy ? "Verifying…" : <>Verify <Icon name="arrow" className="ic-arrow" /></>}
          </button>
          <div className="auth-foot">
            <Icon name="shield" /> Two-factor authentication
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="auth">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-logo">
          <div className="brand-mark">W</div>
          <div><h1>WebX <span className="gw">Studio</span></h1></div>
        </div>
        {orgOn && !ssoAvailable && (
          <div style={{ display: "grid", gap: 8, marginBottom: 14 }}>
            <div className="fld ic">
              <label htmlFor="orgKey">Workspace</label>
              <Icon name="lock" />
              <input id="orgKey" type="text" autoComplete="organization" value={orgKey}
                onChange={(e) => setOrgKey(e.target.value)} placeholder="dga" />
            </div>
            <button type="button" className="btn btn--p" onClick={orgSignIn} style={{ display: "flex", justifyContent: "center" }}>
              <Icon name="lock" /> Sign in with your organisation
            </button>
            <div className="sub" style={{ textAlign: "center" }}>or sign in with a password</div>
          </div>
        )}
        {ssoAvailable && (
          <>
            <a href={ssoLoginHref} className="btn btn--p" style={{ display: "flex", justifyContent: "center", marginBottom: 14 }}>
              <Icon name="lock" /> Continue with SSO
            </a>
            <div className="sub" style={{ textAlign: "center", marginBottom: 14 }}>or sign in with a password</div>
          </>
        )}
        <div className="auth-seg" role="tablist" aria-label="Backend">
          {ENGINES.map((e) => (
            <button key={e.id} type="button" role="tab" aria-selected={engine === e.id}
              onClick={() => { setEngine(e.id); setErr(""); }}>
              {e.label}
            </button>
          ))}
        </div>
        <p className="sub">{cfg.sub}</p>
        <p className="auth-err">{err}</p>
        <div className="fld ic">
          <label htmlFor="email">{cfg.idLabel}</label>
          <Icon name={engine === "wordpress" ? "user" : "mail"} />
          <input id="email" type={cfg.idType} autoComplete="username" required value={email}
            onChange={(e) => setEmail(e.target.value)} placeholder={cfg.idPlaceholder} />
        </div>
        <div className="fld ic">
          <label htmlFor="password">{cfg.pwLabel}</label>
          <Icon name="lock" />
          <input id="password" type="password" autoComplete="current-password" required value={password}
            onChange={(e) => setPassword(e.target.value)} placeholder={cfg.pwPlaceholder} />
        </div>
        <button className="btn btn--p" type="submit" disabled={busy}>
          {busy ? "Signing in…" : <>Sign in <Icon name="arrow" className="ic-arrow" /></>}
        </button>
        <div className="auth-foot">
          <Icon name="shield" /> Secured with httpOnly session · token never touches the browser
        </div>
      </form>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <Login />
    </Suspense>
  );
}
