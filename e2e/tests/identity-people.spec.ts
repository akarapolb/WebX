import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { createHmac } from "node:crypto";
import { WEBX_STUDIO, DGA_EDITOR_EMAIL, STRAPI_URL, STRAPI_SCHEDULER_EMAIL, STRAPI_SCHEDULER_PASSWORD } from "./_helpers";

// C4 step 7 (docs/c4-identity-plan.md), in a real browser against the real stack: dga signs in through webx-control ("both"), so
// webx-control keeps its people, roles and MFA requirement, and Studio's Users and Security screens work there; Strapi is kept in
// step (its roster and an engine account for someone new, whose password sign-in "both" keeps). Checked: the Users screen lists
// webx-control's members; an administrator adds someone (who then signs in to Strapi's own sign-in with the one-time password, on
// dga's roster), changes their role and removes them (their password sign-in then fails); a member who is not an administrator
// is refused at the API; a person the workspace requires a second factor of, past the grace period, is refused everything at the
// API until they set one up on the Security screen, after which Studio opens.
//
// Needs what identity-control-plane.spec.ts needs (webx-control with the broker credential, Studio with WEBX_CONTROL_IDENTITY=both),
// and runs after it, alone: it switches dga to "both" while it runs and back to legacy at the end.
const CONTROL = (process.env.AUDIT_CONTROL_URL || "").replace(/\/$/, "");
const ADMIN = process.env.AUDIT_CONTROL_ADMIN_TOKEN || "";
const BROKER = process.env.IDENTITY_BROKER_TOKEN || "";
const MOCK_OIDC_PORT = Number(process.env.MOCK_OIDC_PORT || 9401);
const READER = "dga-reader@dga.local";
const NEWCOMER = "e2e-newcomer@dga.local";

const control = async (method: string, path: string, token: string, body?: unknown) => {
  const r = await fetch(CONTROL + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
};

/** dga's plan, set in Strapi as its scheduler: the seed gives dga none ("free", one seat), and webx-control's members are counted */
async function dgaPlan(plan?: string): Promise<string | undefined> {
  const login = await fetch(`${STRAPI_URL}/admin/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: STRAPI_SCHEDULER_EMAIL, password: STRAPI_SCHEDULER_PASSWORD }) });
  const auth = { authorization: "Bearer " + ((await login.json()) as any).data.token, "content-type": "application/json" };
  const rows = ((await (await fetch(`${STRAPI_URL}/content-manager/collection-types/api::tenant.tenant?pageSize=200`, { headers: auth })).json()) as any).results ?? [];
  const dga = rows.find((t: any) => t.key === "dga");
  if (plan !== undefined) {
    const r = await fetch(`${STRAPI_URL}/content-manager/collection-types/api::tenant.tenant/${dga.documentId}`, { method: "PUT", headers: auth, body: JSON.stringify({ plan }) });
    expect(r.ok, `dga's plan: ${r.status}`).toBeTruthy();
  }
  return dga.plan ?? undefined;
}

/** RFC 6238, as an authenticator app computes it from the key the Security screen shows (base32). */
function totp(secret: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const h = createHmac("sha1", key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

test.describe.serial("A workspace whose people webx-control keeps", () => {
  test.skip(!CONTROL || !ADMIN || !BROKER || !STRAPI_SCHEDULER_PASSWORD, "AUDIT_CONTROL_URL, AUDIT_CONTROL_ADMIN_TOKEN, IDENTITY_BROKER_TOKEN and STRAPI_SCHEDULER_PASSWORD required");

  let idp: { issuer: string; clientId: string; clientSecret: string; setNext(e: string): void; stop(): Promise<void> };
  let admin: BrowserContext;
  let page: Page;
  let tempPassword = "";
  let originalPlan: string | undefined;

  const inPage = (p: Page, path: string, init?: { method?: string; body?: unknown }) =>
    p.evaluate(async ([path, init]) => {
      const r = await fetch(path, { method: init?.method ?? "GET", headers: init?.body ? { "Content-Type": "application/json" } : {}, body: init?.body ? JSON.stringify(init.body) : undefined });
      return { status: r.status, json: await r.json().catch(() => null) };
    }, [path, init] as const);

  async function signIn(context: BrowserContext, email: string): Promise<Page> {
    idp.setNext(email);
    const p = await context.newPage();
    await p.goto(WEBX_STUDIO + "/login?next=/dashboard");
    const button = p.getByRole("button", { name: "Sign in with your organisation" });
    await expect(button).toBeVisible({ timeout: 20_000 });
    await p.getByLabel("Workspace").fill("dga");
    await button.click();
    await expect(p).not.toHaveURL(/\/login/, { timeout: 30_000 });
    return p;
  }

  test.beforeAll(async ({ browser }) => {
    originalPlan = await dgaPlan();
    await dgaPlan("pro");
    const { startMockOidc } = await import("../support/mock-oidc.mjs");
    idp = await startMockOidc({ port: MOCK_OIDC_PORT, users: [{ email: DGA_EDITOR_EMAIL }, { email: READER }] });
    const ws = await control("PUT", "/admin/tenants/dga/identity", ADMIN, { mode: "both", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret });
    expect([200, 201], JSON.stringify(ws.json)).toContain(ws.status);
    // dga's editor is dga's administrator in webx-control; a second person is an editor there
    for (const [email, role] of [[DGA_EDITOR_EMAIL, "admin"], [READER, "editor"]]) {
      const u = await control("PUT", `/admin/users/${email}`, ADMIN, { memberships: [{ tenantKey: "dga", role }] });
      expect([200, 201], JSON.stringify(u.json)).toContain(u.status);
    }
    admin = await browser.newContext();
    page = await signIn(admin, DGA_EDITOR_EMAIL);
  });

  test.afterAll(async () => {
    await admin?.close();
    await control("DELETE", "/admin/tenants/dga/identity", ADMIN).catch(() => {});
    for (const email of [READER, NEWCOMER]) await control("DELETE", `/admin/users/${email}`, ADMIN).catch(() => {});
    await dgaPlan(originalPlan ?? "free").catch(() => {});
    await idp?.stop();
  });

  test("the Users screen lists webx-control's members with their roles there", async () => {
    await page.goto(WEBX_STUDIO + "/users");
    const me = page.locator(`[data-testid="user-row"][data-email="${DGA_EDITOR_EMAIL}"]`);
    await expect(me).toBeVisible({ timeout: 20_000 });
    await expect(me.getByTestId("user-role")).toHaveValue("admin");
    await expect(page.locator(`[data-testid="user-row"][data-email="${READER}"]`).getByTestId("user-role")).toHaveValue("editor");
  });

  test("an administrator adds someone: webx-control has them, and Strapi's own sign-in takes their one-time password on dga's roster", async ({ browser }) => {
    await page.getByTestId("add-user-btn").click();
    await page.getByTestId("new-user-firstname").fill("New");
    await page.getByTestId("new-user-lastname").fill("Comer");
    await page.getByTestId("new-user-email").fill(NEWCOMER);
    await page.getByTestId("new-user-role").selectOption("author");
    await page.getByTestId("create-user-submit").click();
    // Studio keeps the workspace list 30 seconds: until it sees the plan set above, the seat limit refuses (rightly, for "free") and the
    // form says so; it is sent again until the plan is seen
    const pw = page.getByTestId("temp-password");
    await expect.poll(async () => {
      if (await pw.isVisible()) return "shown";
      const said = (await page.locator(".scrim .badge.b-warn").first().textContent({ timeout: 1_000 }).catch(() => "")) || "";
      if (/seat/i.test(said)) await page.getByTestId("create-user-submit").click();
      else if (said) return said;
      return "waiting";
    }, { timeout: 60_000, intervals: [3_000] }).toBe("shown");
    tempPassword = (await pw.textContent())!.trim();
    expect(tempPassword.length).toBeGreaterThan(8);
    await page.getByTestId("temp-password-done").click();
    await expect(page.locator(`[data-testid="user-row"][data-email="${NEWCOMER}"]`)).toBeVisible();
    const m = await control("GET", `/internal/tenants/dga/members/${NEWCOMER}`, BROKER);
    expect(m.json?.data?.role).toBe("author");

    const theirs = await browser.newContext();
    const signedIn = await theirs.request.post(WEBX_STUDIO + "/api/auth/login", { data: { email: NEWCOMER, password: tempPassword } });
    expect(signedIn.status(), await signedIn.text()).toBe(200);
    const who = await theirs.request.get(WEBX_STUDIO + "/api/cms/auth/me");
    expect((await who.json()).email).toBe(NEWCOMER);
    const tenants = await theirs.request.get(WEBX_STUDIO + "/api/cms/tenants");
    expect((await tenants.json()).map((t: any) => t.key)).toEqual(["dga"]);
    await theirs.close();
  });

  test("an administrator changes a role there", async () => {
    await page.locator(`[data-testid="user-row"][data-email="${NEWCOMER}"]`).getByTestId("user-role").selectOption("editor");
    await expect.poll(async () => (await control("GET", `/internal/tenants/dga/members/${NEWCOMER}`, BROKER)).json?.data?.role, { timeout: 15_000 }).toBe("editor");
  });

  test("a member who is not an administrator is refused at the API (D22)", async ({ browser }) => {
    const ctx = await browser.newContext();
    const reader = await signIn(ctx, READER);
    const add = await inPage(reader, "/api/cms/auth/users?tenant=dga", { method: "POST", body: { firstname: "X", lastname: "", email: "x@dga.local", roleId: "author" } });
    expect(add.status).toBe(403);
    const change = await inPage(reader, `/api/cms/auth/users/${encodeURIComponent(NEWCOMER)}?tenant=dga&email=${encodeURIComponent(NEWCOMER)}`, { method: "PUT", body: { role: "admin" } });
    expect(change.status).toBe(403);
    await ctx.close();
  });

  test("removing someone: out of webx-control, and their password sign-in stops", async ({ browser }) => {
    const row = page.locator(`[data-testid="user-row"][data-email="${NEWCOMER}"]`);
    await row.getByTestId("remove-user-btn").click();
    await row.getByTestId("remove-user-btn").click();
    await expect(row).toHaveCount(0, { timeout: 20_000 });
    expect((await control("GET", `/internal/tenants/dga/members/${NEWCOMER}`, BROKER)).status).toBe(404);
    const theirs = await browser.newContext();
    const again = await theirs.request.post(WEBX_STUDIO + "/api/auth/login", { data: { email: NEWCOMER, password: tempPassword } });
    expect(again.ok(), "their engine account went with their last workspace").toBeFalsy();
    await theirs.close();
  });

  test("past the grace period a person without a second factor is refused everything at the API until they set one up", async ({ browser }) => {
    const required = await control("PUT", "/admin/tenants/dga/identity", ADMIN, {
      mode: "both", issuer: idp.issuer, clientId: idp.clientId, mfaRequired: true, mfaRequiredAt: "2026-01-01T00:00:00.000Z",
    });
    expect(required.status, JSON.stringify(required.json)).toBe(200);
    const ctx = await browser.newContext();
    const reader = await signIn(ctx, READER);
    const before = await inPage(reader, "/api/cms/entries/api::service.service?pageSize=1");
    expect(before.status, "an `enroll` session is nobody to Studio's API").toBe(403);
    expect((await inPage(reader, "/api/cms/auth/users?tenant=dga")).status).toBe(403);

    await reader.goto(WEBX_STUDIO + "/account/security");
    await reader.getByTestId("mfa-enable").first().click();
    // the key, as an authenticator app reads it from the setup URI the screen offers
    const uri = (await reader.locator("details .mono").filter({ hasText: "otpauth://" }).first().textContent({ timeout: 20_000 }))!.trim();
    const secret = new URL(uri).searchParams.get("secret")!;
    expect(secret).toMatch(/^[A-Z2-7]+=*$/);
    await reader.getByTestId("mfa-code-input").first().fill(totp(secret));
    await reader.getByTestId("mfa-confirm").click();
    await expect(reader.getByTestId("mfa-recovery-done")).toBeVisible({ timeout: 20_000 });
    await reader.getByTestId("mfa-recovery-done").click();
    await expect.poll(async () => (await inPage(reader, "/api/cms/auth/users?tenant=dga")).status, { timeout: 20_000 }).toBe(200);
    expect((await control("GET", `/admin/users/${READER}/mfa`, ADMIN)).json?.data?.enrolled).toBe(true);
    await ctx.close();
  });
});
