import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import {
  WEBX_STUDIO, studioContext,
  DGA_EDITOR_EMAIL, DGA_EDITOR_PASSWORD, PEA_EDITOR_EMAIL, PEA_EDITOR_PASSWORD,
} from "./_helpers";

// C4 step 6 (docs/c4-identity-plan.md): signing in to Studio through webx-control, in a real browser, against the real stack.
// A mock sign-in provider (../support/mock-oidc.mjs, started here) vouches for dga's editor; dga and pea sign in through
// webx-control ("both": the password sign-in stays). Checked: the sign-in page's "Sign in with your organisation", the
// cookies as designed (no engine token in the browser, the refresh token for /api/auth only and never sent from another
// site), content read from Strapi as that person through the service credential (Strapi's acting backstop: another
// workspace's row stays out of reach), two tabs refreshing at once, an access token that has run out refreshed on the way to
// a page, moving the session to another workspace (where, C4 step 8, Strapi takes who they are from webx-control's signed token:
// pea's viewer reads and does not write), and logging out
// ending the session in webx-control at once, so a copied cookie opens nothing.
//
// Needs Studio started with WEBX_CONTROL_IDENTITY=both and WEBX_CONTROL_AUTH_TOKEN, webx-control with the same broker
// credential and WEBX_CONTROL_SECRET_KEY, and here AUDIT_CONTROL_URL, AUDIT_CONTROL_ADMIN_TOKEN, IDENTITY_BROKER_TOKEN.
const CONTROL = (process.env.AUDIT_CONTROL_URL || "").replace(/\/$/, "");
const ADMIN = process.env.AUDIT_CONTROL_ADMIN_TOKEN || "";
const BROKER = process.env.IDENTITY_BROKER_TOKEN || "";
const MOCK_OIDC_PORT = Number(process.env.MOCK_OIDC_PORT || 9400);

const control = async (method: string, path: string, token: string, body?: unknown) => {
  const r = await fetch(CONTROL + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) as any };
};
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());

test.describe.serial("Signing in through webx-control", () => {
  test.skip(
    !CONTROL || !ADMIN || !BROKER || !DGA_EDITOR_PASSWORD || !PEA_EDITOR_PASSWORD,
    "AUDIT_CONTROL_URL, AUDIT_CONTROL_ADMIN_TOKEN, IDENTITY_BROKER_TOKEN, DGA_EDITOR_PASSWORD and PEA_EDITOR_PASSWORD required"
  );

  let idp: { issuer: string; clientId: string; clientSecret: string; stop(): Promise<void> };
  let context: BrowserContext;
  let page: Page;
  let peaServiceId = "";

  const cookie = async (name: string) => (await context.cookies()).find((c) => c.name === name);
  const inPage = (p: Page, path: string, init?: { method?: string; body?: unknown }) =>
    p.evaluate(async ([path, init]) => {
      const r = await fetch(path, { method: init?.method ?? "GET", headers: init?.body ? { "Content-Type": "application/json" } : {}, body: init?.body ? JSON.stringify(init.body) : undefined });
      return { status: r.status, json: await r.json().catch(() => null) };
    }, [path, init] as const);

  test.beforeAll(async ({ browser }) => {
    const { startMockOidc } = await import("../support/mock-oidc.mjs");
    idp = await startMockOidc({ port: MOCK_OIDC_PORT, users: [{ email: DGA_EDITOR_EMAIL }] });
    for (const key of ["dga", "pea"]) {
      const r = await control("PUT", `/admin/tenants/${key}/identity`, ADMIN, { mode: "both", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret });
      expect([200, 201], `identity settings for ${key}: ${JSON.stringify(r.json)}`).toContain(r.status);
    }
    // dga's editor in webx-control: an editor of dga and, to move the session there, a viewer of pea (not on pea's Strapi roster)
    const u = await control("PUT", `/admin/users/${DGA_EDITOR_EMAIL}`, ADMIN, { name: "DGA Editor", memberships: [{ tenantKey: "dga", role: "editor" }, { tenantKey: "pea", role: "viewer" }] });
    expect([200, 201], JSON.stringify(u.json)).toContain(u.status);

    // one of pea's services, read as pea's own editor (password sign-in, which "both" keeps)
    const pea = await studioContext(browser, PEA_EDITOR_EMAIL, PEA_EDITOR_PASSWORD);
    const list = await pea.request.get(WEBX_STUDIO + "/api/cms/entries/api::service.service?pageSize=1");
    expect(list.ok(), "pea reads its own services").toBeTruthy();
    const { data } = await list.json();
    expect(data.length, "pea has a seeded service").toBeGreaterThan(0);
    peaServiceId = data[0].documentId ?? data[0].id;
    await pea.close();

    context = await browser.newContext();
    page = await context.newPage();
  });

  test.afterAll(async () => {
    await context?.close();
    for (const key of ["dga", "pea"]) await control("DELETE", `/admin/tenants/${key}/identity`, ADMIN).catch(() => {});
    await idp?.stop();
  });

  test("the sign-in page offers the organisation's account; it signs in and goes where it was asked", async () => {
    await page.goto(WEBX_STUDIO + "/login?next=/content");
    const button = page.getByRole("button", { name: "Sign in with your organisation" });
    await expect(button).toBeVisible({ timeout: 20_000 });
    await page.getByLabel("Workspace").fill("dga");
    await button.click();
    await expect(page).toHaveURL(/\/content/, { timeout: 30_000 });

    const cs = await cookie("webx_cs"), cr = await cookie("webx_cr");
    expect(cs, "the access cookie").toBeTruthy();
    expect(cs!.httpOnly).toBe(true);
    expect(cs!.sameSite).toBe("Lax");
    expect(cs!.path).toBe("/");
    expect(cr, "the refresh cookie").toBeTruthy();
    expect(cr!.httpOnly).toBe(true);
    expect(cr!.sameSite).toBe("Strict");
    expect(cr!.path).toBe("/api/auth");
    expect(await cookie("webx_session"), "no engine token in the browser").toBeUndefined();
    const c = claimsOf(cs!.value);
    expect([c.iss, c.aud, c.tid, c.role, c.sub]).toEqual(["webx-control", "webx-studio", "dga", "editor", DGA_EDITOR_EMAIL]);

    const st = await control("GET", `/internal/sessions/${c.sid}`, BROKER);
    expect(st.json?.data?.active).toBe(true);
  });

  test("content comes from Strapi as that person: their workspace's rows, and another workspace's row is out of reach", async () => {
    const me = await inPage(page, "/api/cms/auth/me");
    expect(me.status).toBe(200);
    expect(me.json?.email ?? me.json?.data?.email).toBe(DGA_EDITOR_EMAIL);
    const list = await inPage(page, "/api/cms/entries/api::service.service?pageSize=100");
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    expect(list.json.data.find((d: any) => (d.documentId ?? d.id) === peaServiceId), "pea's service is not in dga's list").toBeUndefined();
    const other = await inPage(page, "/api/cms/entries/api::service.service/" + peaServiceId);
    expect(other.status, "pea's service by id").not.toBe(200);
  });

  test("two tabs refreshing at once both stay signed in", async () => {
    const second = await context.newPage();
    await second.goto(WEBX_STUDIO + "/dashboard");
    await expect(second).toHaveURL(/\/dashboard/);
    const [a, b] = await Promise.all([inPage(page, "/api/auth/refresh", { method: "POST" }), inPage(second, "/api/auth/refresh", { method: "POST" })]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    await second.goto(WEBX_STUDIO + "/dashboard");
    await expect(second).toHaveURL(/\/dashboard/);
    expect((await inPage(second, "/api/cms/auth/me")).status).toBe(200);
    await second.close();
  });

  test("an access token that has run out is refreshed on the way to the page", async () => {
    // A real expiry: CI starts webx-control with --token-ttl 60. The refresh is only for the access cookie's own session (the step 6
    // review: a refresh cookie planted from a sibling site must not work), so a made-up cookie would not do. With no page open,
    // nothing refreshes the token in the background; once it is within the middleware's 30 seconds of its end, a page is opened.
    for (const p of context.pages()) await p.close();
    const before = (await cookie("webx_cs"))!.value;
    const wait = claimsOf(before).exp * 1000 - 30_000 - Date.now() + 2_000;
    test.skip(wait > 120_000, "needs webx-control started with a short --token-ttl (CI uses 60)");
    test.setTimeout(wait + 90_000);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    page = await context.newPage();
    const visited: string[] = [];
    page.on("framenavigated", (f) => { if (f === page.mainFrame()) visited.push(new URL(f.url()).pathname); });
    await page.goto(WEBX_STUDIO + "/content");
    await expect(page).toHaveURL(/\/content/, { timeout: 30_000 });
    expect(visited, "the page went through /auth/resume").toContain("/auth/resume");
    const after = (await cookie("webx_cs"))!.value;
    expect(claimsOf(after).exp).toBeGreaterThan(claimsOf(before).exp);
    expect(claimsOf(after).sid).toBe(claimsOf(before).sid);
  });

  test("moving the session to another workspace: webx-control moves it, and there the person is what webx-control says, a viewer", async () => {
    const moved = await inPage(page, "/api/auth/switch", { method: "POST", body: { tenantKey: "pea" } });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    const c = claimsOf((await cookie("webx_cs"))!.value);
    expect(c.tid).toBe("pea");
    expect(c.role).toBe("viewer");
    expect((await control("GET", `/internal/sessions/${c.sid}`, BROKER)).json.data.tenantKey).toBe("pea");
    // C4 step 8 (CI's Strapi checks webx-control's acting token): webx-control, not pea's Strapi roster, says who they are there:
    // pea's viewer reads pea's rows, and writes nothing
    const there = await inPage(page, "/api/cms/entries/api::service.service?pageSize=100");
    expect(there.status, JSON.stringify(there.json)).toBe(200);
    expect(there.json.data.some((d: any) => (d.documentId ?? d.id) === peaServiceId), "pea's service, read as pea's viewer").toBeTruthy();
    const write = await inPage(page, "/api/cms/entries/api::service.service", { method: "POST", body: { title: "a viewer's" } });
    expect(write.status, "a viewer writes nothing").toBe(403);
    const back = await inPage(page, "/api/auth/switch", { method: "POST", body: { tenantKey: "dga" } });
    expect(back.status).toBe(200);
  });

  test("logging out ends the session in webx-control at once: a copied cookie opens nothing", async ({ browser }) => {
    const copied = (await cookie("webx_cs"))!.value;
    const sid = claimsOf(copied).sid;
    const out = await inPage(page, "/api/auth/logout", { method: "POST" });
    expect(out.status).toBe(200);
    expect(await cookie("webx_cs")).toBeUndefined();
    expect(await cookie("webx_cr")).toBeUndefined();
    const st = await control("GET", `/internal/sessions/${sid}`, BROKER);
    expect(st.json.data.active).toBe(false);
    expect(st.json.data.reason).toMatch(/logout/);

    const thief = await browser.newContext();
    await thief.addCookies([{ name: "webx_cs", value: copied, url: WEBX_STUDIO, httpOnly: true, sameSite: "Lax" }]);
    const p = await thief.newPage();
    await p.goto(WEBX_STUDIO + "/dashboard");
    await expect(p).toHaveURL(/\/login/, { timeout: 20_000 });
    const api = await thief.request.get(WEBX_STUDIO + "/api/cms/entries/api::service.service?pageSize=1");
    expect(api.ok(), "and no API call either").toBeFalsy();
    await thief.close();
  });
});
