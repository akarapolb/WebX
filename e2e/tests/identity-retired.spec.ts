import { test, expect, type Browser, type BrowserContext } from "@playwright/test";
import { WEBX_STUDIO, STRAPI_URL, STRAPI_SCHEDULER_EMAIL, STRAPI_SCHEDULER_PASSWORD } from "./_helpers";

// C4 step 11's "done means" (docs/c4-identity-plan.md), on the real stack with the old sign-in retired: every workspace signs in
// through webx-control alone ("control"), Studio has WEBX_LEGACY_SIGN_IN=off, and Strapi and WordPress check webx-control's acting
// token. A mock sign-in provider (../support/mock-oidc.mjs) vouches for whoever the spec signs in next. Checked: the old password
// sign-in answers 410; cross-tenant isolation for two Strapi workspaces (dga, pea) and two WordPress ones (orst, royalsociety);
// user management through webx-control (an administrator adds, changes and takes out a person); MFA enforcement with the grace
// period backdated through webx-control, not Strapi's tenant row.
//
// Needs Studio started as the e2e-identity CI job starts it, and here AUDIT_CONTROL_URL, AUDIT_CONTROL_ADMIN_TOKEN, and for the
// WordPress part IDENTITY_WORDPRESS=1.
const CONTROL = (process.env.AUDIT_CONTROL_URL || "").replace(/\/$/, "");
const ADMIN = process.env.AUDIT_CONTROL_ADMIN_TOKEN || "";
const WORDPRESS = process.env.IDENTITY_WORDPRESS === "1";
const MOCK_OIDC_PORT = Number(process.env.MOCK_OIDC_PORT || 9401);
const run = `ret${Date.now().toString(36)}`;

const PEOPLE = {
  dgaAdmin: "admin@dga.local", dgaEditor: "dga-editor@dga.local", peaEditor: "pea-editor@pea.local",
  orst: "editor@orst.local", rs: "editor@royalsociety.local", noFactor: "nofactor@dga.local",
};
const control = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(CONTROL + path, { method, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
};
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());

/** A workspace's plan, set in Strapi as its scheduler (a service account, which still signs in): the seed gives dga none ("free",
 * one seat), and webx-control's members are counted against it. */
async function plan(key: string, value?: string): Promise<string | undefined> {
  const login = await fetch(`${STRAPI_URL}/admin/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: STRAPI_SCHEDULER_EMAIL, password: STRAPI_SCHEDULER_PASSWORD }) });
  const auth = { authorization: "Bearer " + ((await login.json()) as any).data.token, "content-type": "application/json" };
  const rows = ((await (await fetch(`${STRAPI_URL}/content-manager/collection-types/api::tenant.tenant?pageSize=200`, { headers: auth })).json()) as any).results ?? [];
  const t = rows.find((x: any) => x.key === key);
  if (value !== undefined) {
    const r = await fetch(`${STRAPI_URL}/content-manager/collection-types/api::tenant.tenant/${t.documentId}`, { method: "PUT", headers: auth, body: JSON.stringify({ plan: value }) });
    expect(r.ok, `${key}'s plan: ${r.status}`).toBeTruthy();
  }
  return t.plan ?? undefined;
}

test.describe.serial("The old sign-in retired: everyone through webx-control (C4 step 11)", () => {
  test.skip(!CONTROL || !ADMIN || !STRAPI_SCHEDULER_PASSWORD, "AUDIT_CONTROL_URL, AUDIT_CONTROL_ADMIN_TOKEN and STRAPI_SCHEDULER_PASSWORD required");
  let originalPlan: string | undefined;

  let idp: { issuer: string; clientId: string; clientSecret: string; setNext(email: string): void; stop(): Promise<void> };
  const contexts: BrowserContext[] = [];

  /** A browser context signed in to `tenant` through webx-control as `email` (the mock provider vouches for them). */
  async function signIn(browser: Browser, tenant: string, email: string): Promise<BrowserContext> {
    const context = await browser.newContext();
    contexts.push(context);
    idp.setNext(email);
    const r = await context.request.get(`${WEBX_STUDIO}/api/auth/sso/login?tenant=${tenant}&next=/content`);
    const cs = (await context.cookies()).find((c) => c.name === "webx_cs");
    expect(cs, `${email} signed in to ${tenant} (ended at ${r.url()}, ${r.status()})`).toBeTruthy();
    expect(claimsOf(cs!.value).tid).toBe(tenant);
    return context;
  }
  const get = async (c: BrowserContext, path: string) => {
    const r = await c.request.get(WEBX_STUDIO + path);
    return { status: r.status(), json: await r.json().catch(() => null) as any };
  };
  const send = async (c: BrowserContext, method: "post" | "put" | "delete", path: string, data?: unknown) => {
    const r = await c.request[method](WEBX_STUDIO + path, data === undefined ? {} : { data });
    return { status: r.status(), json: await r.json().catch(() => null) as any };
  };
  const idOf = (row: any) => String(row?.documentId ?? row?.id);

  test.beforeAll(async () => {
    const { startMockOidc } = await import("../support/mock-oidc.mjs");
    idp = await startMockOidc({ port: MOCK_OIDC_PORT, users: Object.values(PEOPLE).map((email) => ({ email })) });
    const workspaces = ["dga", "pea", ...(WORDPRESS ? ["orst", "royalsociety"] : [])];
    for (const key of workspaces) {
      const r = await control("PUT", `/admin/tenants/${key}/identity`, { mode: "control", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret });
      expect([200, 201], `${key}: ${JSON.stringify(r.json)}`).toContain(r.status);
    }
    const member = async (email: string, tenantKey: string, role: string) => {
      const r = await control("PUT", `/admin/users/${email}`, { name: email.split("@")[0], memberships: [{ tenantKey, role }] });
      expect([200, 201], JSON.stringify(r.json)).toContain(r.status);
    };
    await member(PEOPLE.dgaAdmin, "dga", "admin");
    await member(PEOPLE.dgaEditor, "dga", "editor");
    await member(PEOPLE.peaEditor, "pea", "editor");
    await member(PEOPLE.noFactor, "pea", "editor");
    originalPlan = await plan("dga");
    await plan("dga", "pro");
    if (WORDPRESS) {
      await member(PEOPLE.orst, "orst", "editor");
      await member(PEOPLE.rs, "royalsociety", "editor");
    }
  });

  test.afterAll(async () => {
    await plan("dga", originalPlan ?? "free").catch(() => {});
    for (const c of contexts) await c.close().catch(() => {});
    await idp?.stop();
  });

  test("the old password sign-in answers 410", async ({ request }) => {
    const r = await request.post(WEBX_STUDIO + "/api/auth/login", { data: { email: PEOPLE.dgaEditor, password: "anything" } });
    expect(r.status()).toBe(410);
    expect((await r.json()).reason).toBe("legacy_retired");
  });

  test("Strapi workspaces: each person reads and writes their own workspace's content only", async ({ browser }) => {
    const dga = await signIn(browser, "dga", PEOPLE.dgaEditor);
    const pea = await signIn(browser, "pea", PEOPLE.peaEditor);
    const made = await send(dga, "post", "/api/cms/entries/api::faq.faq", { question: `${run} dga's`, answer: "a", order: 1, locale: "th" });
    expect([200, 201], JSON.stringify(made.json)).toContain(made.status);
    const dgaRow = made.json?.data ?? made.json;
    const theirs = await get(pea, "/api/cms/entries/api::faq.faq?pageSize=200&locale=th");
    expect(theirs.status).toBe(200);
    expect(theirs.json.data.some((r: any) => r.question === `${run} dga's`), "pea does not list dga's").toBe(false);
    expect((await get(pea, `/api/cms/entries/api::faq.faq/${idOf(dgaRow)}?locale=th`)).status, "nor reads it by id").not.toBe(200);
    expect((await send(pea, "put", `/api/cms/entries/api::faq.faq/${idOf(dgaRow)}?locale=th`, { question: "taken" })).status, "nor changes it").not.toBe(200);
    expect((await get(dga, "/api/cms/entries/api::faq.faq?pageSize=200&locale=th")).json.data.some((r: any) => r.question === `${run} dga's`)).toBe(true);
    await send(dga, "delete", `/api/cms/entries/api::faq.faq/${idOf(dgaRow)}?locale=th`);
  });

  test("WordPress workspaces: the same, through WordPress's own check of the token", async ({ browser }) => {
    test.skip(!WORDPRESS, "IDENTITY_WORDPRESS=1 needs WordPress in this job");
    const orst = await signIn(browser, "orst", PEOPLE.orst);
    const rs = await signIn(browser, "royalsociety", PEOPLE.rs);
    const made = await send(orst, "post", "/api/cms/entries/wp:timeline", { title: `${run} orst's`, year: "2569" });
    expect([200, 201], JSON.stringify(made.json)).toContain(made.status);
    const row = made.json?.data ?? made.json;
    const theirs = await get(rs, "/api/cms/entries/wp:timeline?pageSize=100");
    expect(theirs.status, JSON.stringify(theirs.json)).toBe(200);
    expect(theirs.json.data.some((r: any) => r.title === `${run} orst's`), "royalsociety does not list orst's").toBe(false);
    expect((await get(rs, `/api/cms/entries/wp:timeline/${idOf(row)}`)).status, "nor reads it by id").not.toBe(200);
    expect((await send(rs, "put", `/api/cms/entries/wp:timeline/${idOf(row)}`, { title: "taken" })).status, "nor changes it").not.toBe(200);
    await send(orst, "delete", `/api/cms/entries/wp:timeline/${idOf(row)}`);
  });

  test("user management through webx-control: an administrator adds, changes and takes out a person", async ({ browser }) => {
    const admin = await signIn(browser, "dga", PEOPLE.dgaAdmin);
    const email = `${run}@dga.local`;
    const added = await send(admin, "post", "/api/cms/auth/users?tenant=dga", { email, firstname: "New", lastname: "Person", roleId: "author" });
    expect([200, 201], JSON.stringify(added.json)).toContain(added.status);
    const m = await control("GET", `/admin/users/${email}`);
    expect(m.json?.data?.memberships?.[0]).toMatchObject({ tenantKey: "dga", role: "author" });
    const changed = await send(admin, "put", `/api/cms/auth/users/${encodeURIComponent(email)}?tenant=dga`, { role: "editor" });
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    expect((await control("GET", `/admin/users/${email}`)).json?.data?.memberships?.[0]?.role).toBe("editor");
    // an editor manages nobody
    const editor = await signIn(browser, "dga", PEOPLE.dgaEditor);
    expect((await send(editor, "post", "/api/cms/auth/users?tenant=dga", { email: `${run}-2@dga.local`, firstname: "x", lastname: "y", roleId: "author" })).status).toBe(403);
    const removed = await send(admin, "delete", `/api/cms/auth/users/${encodeURIComponent(email)}?tenant=dga&email=${encodeURIComponent(email)}`);
    expect([200, 204], JSON.stringify(removed.json)).toContain(removed.status);
    expect((await control("GET", `/admin/users/${email}`)).json?.data?.memberships ?? []).toEqual([]);
  });

  test("MFA enforcement: past the grace period (backdated in webx-control), a person without a factor only sets one up", async ({ browser }) => {
    const past = new Date(Date.now() - 60 * 86_400_000).toISOString();
    const r = await control("PUT", "/admin/tenants/pea/identity", { mode: "control", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, mfaRequired: true, mfaRequiredAt: past });
    expect([200, 201], JSON.stringify(r.json)).toContain(r.status);
    try {
      const c = await signIn(browser, "pea", PEOPLE.noFactor);
      const cs = (await c.cookies()).find((x) => x.name === "webx_cs")!;
      expect(claimsOf(cs.value).scope, "a session that may only set up a second factor").toBe("enroll");
      expect([401, 403], "and reaches no content").toContain((await get(c, "/api/cms/entries/api::faq.faq?pageSize=1&locale=th")).status);
    } finally {
      await control("PUT", "/admin/tenants/pea/identity", { mode: "control", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret });
    }
  });
});
