"use client";
// C4 step 6: where middleware.ts sends a page request whose webx-control access token has run out. The refresh cookie is sent
// to /api/auth only, and never on a request another site started, so the refresh is made from here, a page of Studio's own;
// then back to the page that was asked for, or to the sign-in page when the session is over.
import { Suspense, useEffect } from "react";
import { useSearchParams } from "next/navigation";

function safePath(next: string | null): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return "/dashboard";
  try {
    const u = new URL(next, window.location.origin);
    return u.origin === window.location.origin ? u.pathname + u.search + u.hash : "/dashboard";
  } catch {
    return "/dashboard";
  }
}

function Resume() {
  const params = useSearchParams();
  useEffect(() => {
    const next = safePath(params.get("next"));
    const toLogin = () => window.location.replace("/login?next=" + encodeURIComponent(next));
    // a refresh that does not stick (a clock far off, a cookie the browser will not keep) would bring the page straight back
    // here: after three times in a minute, sign in again instead of going round
    let tries: number[] = [];
    try { tries = JSON.parse(sessionStorage.getItem("webx_resume") || "[]").filter((t: number) => Date.now() - t < 60_000); } catch {}
    if (tries.length >= 3) { try { sessionStorage.removeItem("webx_resume"); } catch {} toLogin(); return; }
    try { sessionStorage.setItem("webx_resume", JSON.stringify([...tries, Date.now()])); } catch {}
    fetch("/api/auth/refresh", { method: "POST" })
      .then((r) => (r.ok ? window.location.replace(next) : toLogin()))
      .catch(toLogin);
  }, [params]);
  return <div className="auth"><p className="sub">Signing you back in…</p></div>;
}

export default function ResumePage() {
  return (
    <Suspense fallback={null}>
      <Resume />
    </Suspense>
  );
}
