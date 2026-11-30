"use client";
import { createContext, useContext, useEffect, useState } from "react";

export type Tenant = { key: string; name: string; plan?: string; brand?: { primaryColor?: string; color?: string } };
type Engine = "strapi" | "wordpress";
type Ctx = { tenants: Tenant[]; currentKey: string; setCurrentKey: (k: string) => void; current: Tenant | null; engine: Engine };

const TenantCtx = createContext<Ctx>({ tenants: [], currentKey: "", setCurrentKey: () => {}, current: null, engine: "strapi" });

/** `switchVia="control"` (C4 step 6): the person signed in through webx-control, whose session is in one workspace
 * (`activeKey`). Choosing another moves the session there (/api/auth/switch) and reloads, since everything on the page belongs
 * to the workspace it was in; webx-control may send them to sign in there instead (another provider). Otherwise the choice is
 * kept in the browser, as before. */
export function TenantProvider({ tenants, engine = "strapi", activeKey, switchVia, children }: {
  tenants: Tenant[]; engine?: Engine; activeKey?: string; switchVia?: "control"; children: React.ReactNode;
}) {
  const control = switchVia === "control";
  const [currentKey, setCurrentKeyState] = useState(control && activeKey ? activeKey : tenants[0]?.key ?? "");
  const current = tenants.find((t) => t.key === currentKey) ?? tenants[0] ?? null;

  // restore selection across navigations
  useEffect(() => {
    if (control) return;
    try { const s = localStorage.getItem("webx_tenant"); if (s && tenants.some((t) => t.key === s)) setCurrentKeyState(s); } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function moveSession(k: string) {
    if (k === currentKey) return;
    try {
      const r = await fetch("/api/auth/switch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tenantKey: k }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { window.location.reload(); return; }
      if (typeof j.signIn === "string" && j.signIn.startsWith("/login")) { window.location.assign(j.signIn); return; }
      if (r.status === 401) { window.location.assign("/login"); return; }
      window.alert(j.error || "This workspace could not be opened.");
    } catch {
      window.alert("Cannot reach the server.");
    }
  }

  const setCurrentKey = (k: string) => {
    if (control) { void moveSession(k); return; }
    setCurrentKeyState(k);
    try { localStorage.setItem("webx_tenant", k); } catch {}
  };

  // WebX Studio keeps one identity for every tenant — an admin managing
  // several sites should never see the tool itself change colour when
  // switching workspaces (the tenant's own brand colour only appears in the
  // Branding page's public-site preview, scoped to --psite-accent there).

  return <TenantCtx.Provider value={{ tenants, currentKey, setCurrentKey, current, engine }}>{children}</TenantCtx.Provider>;
}

export const useTenant = () => useContext(TenantCtx);
