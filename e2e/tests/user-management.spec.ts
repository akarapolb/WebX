import { test, expect } from "@playwright/test";
import {
  WEBX_STUDIO, WORDPRESS_URL, STRAPI_URL, WP_ADMIN_USER, WP_ADMIN_APP_PASSWORD,
  STRAPI_SCHEDULER_EMAIL, STRAPI_SCHEDULER_PASSWORD,
} from "./_helpers";

// Covers the centralized user-management feature (create/list/remove users
// for any workspace, including a WordPress-engine one reached through a
// Strapi session) and the Status page's "Rebuild now" control. Logs in as
// the seeded scheduler service account (a real Strapi super-admin — see
// strapi-cms/src/seed/seed.ts's seedScheduler), the one Strapi login this
// repo already guarantees exists in any dev setup, rather than provisioning
// a dedicated e2e account.
//
// Requires STRAPI_SCHEDULER_PASSWORD (matches webx-studio's own .env.local)
// and, for the WordPress round-trip test specifically, WP_ADMIN_APP_PASSWORD
// (same requirement as studio-roundtrip.spec.ts) to verify against WordPress
// directly rather than trusting the UI's own claim.
test.describe("WebX Studio user management + public-site rebuild", () => {
  test.skip(!STRAPI_SCHEDULER_PASSWORD, "STRAPI_SCHEDULER_PASSWORD not set — see e2e/README.md");

  // Logs in ONCE for the whole file, not per test — Strapi's own
  // /admin/login rate limiter trips easily in this dev environment (see the
  // scheduler-account comment in governance.ts) and 4 real logins back to
  // back was enough to hit it directly while writing this suite. The
  // session cookie is httpOnly, so it's captured via storageState and
  // seeded into each test's own page/context instead of re-authenticating.
  let sessionState: any;

  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(WEBX_STUDIO + "/login");
    await page.getByRole("tab", { name: "Strapi" }).click();
    await page.getByPlaceholder("admin@webx.io").fill(STRAPI_SCHEDULER_EMAIL);
    await page.getByPlaceholder("••••••••").fill(STRAPI_SCHEDULER_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });
    sessionState = await context.storageState();
    await context.close();
  });

  test.beforeEach(async ({ context }) => {
    await context.addCookies(sessionState.cookies);
  });

  test("Users & Roles workspace picker reaches a WordPress-engine tenant from a Strapi session", async ({ page }) => {
    // This is the whole point of Users & Roles having its own picker,
    // separate from the sidebar switcher: the sidebar deliberately excludes
    // WordPress-engine tenants (a Strapi session can't edit their CONTENT —
    // see strapi-cms's console controller), but user management has no such
    // restriction. If this were still routing through activeAdapter() (the
    // Strapi session's own engine) instead of the tenant's own engine, this
    // would 500 instead of listing real WordPress users. A workspace's people
    // are the engine's users on its roster in Strapi (adminEmails), so the
    // WordPress workspace picked (the first in the list) needs someone there:
    // CI's e2e-full-stack makes orst-editor and royalsociety-editor, whom
    // Strapi's seed puts on those rosters.
    //
    // The list for the workspace the page opens on is held back until after the pick: a late answer for the workspace
    // picked before must not replace the picked one's list. Found in e2e-full-stack, where the first call to the route was
    // the slower one (the dev server compiling it): this test passed showing people under the name of a WordPress
    // workspace that had nobody on its roster, the people of the workspace the page opened on.
    let picked = "";
    const held: Promise<unknown>[] = []; // each held-back list, once the page has it
    await page.route("**/api/cms/auth/users?*", async (route) => {
      const req = route.request();
      if (req.method() === "GET" && !picked) {
        held.push(req.response().catch(() => null));
        await new Promise((r) => setTimeout(r, 3_000));
      }
      await route.continue().catch(() => {});
    });
    await page.goto(WEBX_STUDIO + "/users");
    const picker = page.getByTestId("users-workspace-picker");
    await expect(picker).toBeVisible({ timeout: 10_000 });

    const wpOption = picker.locator("option", { hasText: "(WordPress)" }).first();
    await expect(wpOption).toHaveCount(1);
    const wpValue = await wpOption.getAttribute("value");
    expect(wpValue).toBeTruthy();

    picked = wpValue!;
    const pickedList = page.waitForResponse((r) => r.url().includes("/api/cms/auth/users?tenant=" + encodeURIComponent(picked)));
    await picker.selectOption(wpValue!);
    const expected = ((await (await pickedList).json()) as any[]).map((u) => u.email).sort();
    await expect(page.getByTestId("user-row").first()).toBeVisible({ timeout: 10_000 });
    await Promise.all(held);
    await page.waitForTimeout(500); // time to render a held-back list, were it taken
    const shown = await page.getByTestId("user-row").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-email")).sort());
    expect(held.length, "the list the page opened on was held back").toBeGreaterThan(0);
    expect(shown, "the picked workspace's people, not the ones of the workspace the page opened on").toEqual(expected);
  });

  test("creating and removing a user round-trips through WordPress", async ({ page, request }) => {
    test.skip(!WP_ADMIN_APP_PASSWORD, "WP_ADMIN_APP_PASSWORD not set — see e2e/README.md");

    await page.goto(WEBX_STUDIO + "/users");
    await page.getByTestId("users-workspace-picker").selectOption("orst");
    await expect(page.getByTestId("user-row").first()).toBeVisible({ timeout: 10_000 });

    const email = `e2e-wp-${Date.now()}@orst.local`;
    const auth = "Basic " + Buffer.from(`${WP_ADMIN_USER}:${WP_ADMIN_APP_PASSWORD}`).toString("base64");

    try {
      await page.getByTestId("add-user-btn").click();
      await page.getByTestId("new-user-firstname").fill("E2E");
      await page.getByTestId("new-user-lastname").fill("WpTest");
      await page.getByTestId("new-user-email").fill(email);
      await page.getByTestId("new-user-role").selectOption("editor");
      await page.getByTestId("create-user-submit").click();

      const pwEl = page.getByTestId("temp-password");
      await expect(pwEl).toBeVisible({ timeout: 15_000 });
      const tempPassword = (await pwEl.textContent()) || "";
      expect(tempPassword.length).toBeGreaterThan(8); // a real generated password, not an empty/placeholder string
      await page.getByTestId("temp-password-done").click();

      const row = page.getByTestId("user-row").filter({ hasText: email });
      await expect(row).toBeVisible({ timeout: 10_000 });

      // Verify directly against WordPress — the UI could be showing a stale
      // or wishful list, so confirm the account genuinely exists there too.
      const search = await request.get(
        `${WORDPRESS_URL}/wp-json/wp/v2/users?search=${encodeURIComponent(email)}&context=edit`,
        { headers: { Authorization: auth } }
      );
      expect(search.ok()).toBeTruthy();
      const found = (await search.json()).find((u: any) => u.email === email);
      expect(found, `${email} should be a real WordPress user`).toBeTruthy();
    } finally {
      // Always attempt cleanup, even if an assertion above failed midway —
      // an e2e run shouldn't accumulate throwaway admin accounts.
      const row = page.getByTestId("user-row").filter({ hasText: email });
      if (await row.count()) {
        await row.getByTestId("remove-user-btn").click();
        await row.getByTestId("remove-user-btn").click(); // second click confirms
        await expect(row).toHaveCount(0, { timeout: 10_000 });
      }
    }

    // Removing them should have deleted the underlying account too — this
    // was their only workspace membership, not just hidden it from the list.
    const after = await request.get(
      `${WORDPRESS_URL}/wp-json/wp/v2/users?search=${encodeURIComponent(email)}&context=edit`,
      { headers: { Authorization: auth } }
    );
    expect((await after.json()).length, `${email} should no longer exist in WordPress`).toBe(0);
  });

  /** dga's plan, set in Strapi as its scheduler: the seed gives dga none ("free", one seat, already taken), so adding a person there
   * is refused by the seat limit unless the plan allows more (as identity-people.spec.ts does). */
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

  test("creating and removing a user round-trips through Strapi", async ({ page, request }) => {
    test.setTimeout(90_000); // up to 30 seconds more until Studio sees the plan raised below
    const originalPlan = await dgaPlan();
    await dgaPlan("pro");
    test.info().annotations.push({ type: "plan", description: `dga's plan raised from ${originalPlan ?? "none"} to pro for this test` });
    await page.goto(WEBX_STUDIO + "/users");
    await page.getByTestId("users-workspace-picker").selectOption("dga");
    await expect(page.getByTestId("user-row").first()).toBeVisible({ timeout: 10_000 });

    const email = `e2e-strapi-${Date.now()}@dga.local`;

    try {
      await page.getByTestId("add-user-btn").click();
      await page.getByTestId("new-user-firstname").fill("E2E");
      await page.getByTestId("new-user-lastname").fill("StrapiTest");
      await page.getByTestId("new-user-email").fill(email);

      // Strapi's own role names/ids vary per instance — pick the first real
      // option (index 1, past the "Select a role…" placeholder) rather than
      // hardcoding one.
      const roleSelect = page.getByTestId("new-user-role");
      await expect(roleSelect.locator("option").nth(1)).toBeAttached({ timeout: 10_000 });
      const roleValue = await roleSelect.locator("option").nth(1).getAttribute("value");
      await roleSelect.selectOption(roleValue!);
      await page.getByTestId("create-user-submit").click();

      // Studio keeps the workspace list 30 seconds (governance.ts, refreshTenantCache): until it sees the plan raised above,
      // the seat limit refuses (rightly, for "free") and the form says so; it is sent again until the plan is seen, as in
      // identity-people.spec.ts. Found in e2e-full-stack, where the tests before this one had just filled that list.
      const pwEl = page.getByTestId("temp-password");
      await expect.poll(async () => {
        if (await pwEl.isVisible()) return "shown";
        const said = (await page.locator(".scrim .badge.b-warn").first().textContent({ timeout: 1_000 }).catch(() => "")) || "";
        if (/seat/i.test(said)) await page.getByTestId("create-user-submit").click();
        else if (said) return said;
        return "waiting";
      }, { timeout: 60_000, intervals: [3_000] }).toBe("shown");
      const tempPassword = (await pwEl.textContent()) || "";
      expect(tempPassword.length).toBeGreaterThan(8);
      await page.getByTestId("temp-password-done").click();

      const row = page.getByTestId("user-row").filter({ hasText: email });
      await expect(row).toBeVisible({ timeout: 10_000 });

      // A genuinely working, login-capable account (proves Strapi's
      // two-call create-then-activate flow actually left it usable) — not
      // just a UI claim.
      const loginResp = await request.post(`${STRAPI_URL}/admin/login`, { data: { email, password: tempPassword } });
      const loginBody = await loginResp.json();
      expect(loginBody?.data?.token, "the new Strapi user should be able to log in with its temp password").toBeTruthy();
    } finally {
      const row = page.getByTestId("user-row").filter({ hasText: email });
      if (await row.count()) {
        await row.getByTestId("remove-user-btn").click();
        await row.getByTestId("remove-user-btn").click();
        await expect(row).toHaveCount(0, { timeout: 10_000 });
      }
      await dgaPlan(originalPlan ?? "free").catch(() => {});
    }
  });

  test("Rebuild now forces a public-site rebuild", async ({ page }) => {
    test.setTimeout(180_000); // a real `next build` can run well past Playwright's default 30s

    // The page has hydrated and asked for the build's status (so the click below is not lost before hydration, and the
    // dev server has compiled the status route before a build starts)
    const statusAsked = page.waitForResponse((r) => r.url().includes("/api/cms/public-site/status"), { timeout: 30_000 });
    await page.goto(WEBX_STUDIO + "/status");
    await statusAsked;
    const lastBuiltEl = page.getByTestId("public-site-last-built");
    await expect(lastBuiltEl).toBeVisible({ timeout: 10_000 });
    const before = await lastBuiltEl.getAttribute("data-last-built");

    await page.getByTestId("rebuild-now-btn").click();

    // A real build takes well over a minute (observed: ~70s for this
    // site's ~118 pages) — asserting straight for data-building="false"
    // races the click: if that check's very first poll lands before
    // Status.tsx's own fetch/state-update from the click has landed,
    // "false" is still literally true from BEFORE the click, and the
    // assertion passes instantly without ever having observed a real
    // build cycle (found live: the whole test completed in ~2.5s while
    // the server log showed the actual rebuild still finishing a minute
    // later). Confirming the "true" transition first closes that race.
    const statusBadge = page.getByTestId("public-site-status");
    await expect(statusBadge).toHaveAttribute("data-building", "true", { timeout: 10_000 });
    await expect(statusBadge).toHaveAttribute("data-building", "false", { timeout: 150_000 });

    const after = await lastBuiltEl.getAttribute("data-last-built");
    expect(after, "lastBuiltAt should have advanced past its pre-click value").not.toBe(before);
    expect(after).toBeTruthy();
  });
});
