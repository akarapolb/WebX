# WebX e2e suite

Playwright tests covering the full WebX Studio + WordPress + public-site pipeline. Added in Phase 10 — there was no test infrastructure anywhere in this repo before this.

## Pre-flight (this repo doesn't orchestrate these as one stack)

Before running the suite, have all 4 running yourself — Playwright does not start any of them (see `playwright.config.ts`'s comment for why public-site in particular is deliberately excluded from auto-start):

```bash
# Strapi + Postgres
cd .. && docker compose up -d
cd strapi-cms && npm run develop   # separate terminal, or already running

# WordPress (ORST/RoyalSociety content)
docker compose -f ../docker-compose.wordpress.yml up -d

# webx-studio
cd ../webx-studio && npm run dev   # :3000

# public-site — build fresh, then serve the static export
cd ../public-site && npm run build && npx serve out -l 8095
```

## Running

```bash
npm install
npx playwright install --with-deps chromium   # first time only
npm test                    # all suites
npm run test:public         # public-site rendering + nav-overlap regression check only
npm run test:studio         # WebX Studio round trip (needs WP_ADMIN_APP_PASSWORD)
npm run test:users          # user management + rebuild-now (needs STRAPI_SCHEDULER_PASSWORD)
npm run test:wp-admin       # WordPress admin direct edit (needs WP_ADMIN_PASSWORD)
npm run test:agent-panel    # WebX Agent docked panel + workspace UI (mocked backend, needs STRAPI_SCHEDULER_PASSWORD only)
npm run test:agent          # WebX Agent real backend run (needs DGA_EDITOR_PASSWORD + webx-studio pointed at the mock LLM — see Suite 5)
npm run test:isolation      # cross-tenant isolation (needs DGA_EDITOR_PASSWORD + PEA_EDITOR_PASSWORD)
```

## Suite 1 — public-site rendering

No credentials needed. Runs against the built static export. Checks every page on both tenants (`orst`, `royalsociety`) for a clean load, no console errors, no broken image requests, no leftover `[bracketed]` placeholder text, and — as a standing regression guard for the header-nav overlap bug found and fixed in Phase 9/10 — that no two header controls visually overlap at 375/768/1280/1440/1920px. It also checks that each About page shows what editors wrote for its timeline, mission and bureaus, read from WordPress's REST API (`WORDPRESS_URL`).

## Suite 2 — WebX Studio round trip

Needs `WP_ADMIN_APP_PASSWORD` — a WordPress **Application Password** (Users → Profile → Application Passwords in wp-admin), the same kind already used by `webx-studio`'s own `.env.local` (`WORDPRESS_SCHEDULER_APP_PASSWORD`). Set it in your shell, never commit it:

```bash
export WP_ADMIN_APP_PASSWORD="xxxx xxxx xxxx xxxx xxxx xxxx"
npm run test:studio
```

Logs into WebX Studio with the WordPress engine, opens a Mission Item (a Phase 10 ACF-backed content type), edits its numeric `Order` field, saves, then verifies the change via a direct WordPress REST fetch — and restores the original value afterward so re-runs stay idempotent.

A second check opens the same Mission Item and lists the fields its editor offers: its body (`content`), and no `excerpt` or `tenantKey`. WordPress keeps an excerpt only for a post type that has one (Mission Item, Timeline Event, Org Unit and Document have none), and takes one sent for the others without keeping it, so an Excerpt field there lost what was typed in it on save. `tenantKey` is the workspace's key, which the WordPress adapter derives from the entry's tenant term and governance checks; WordPress does not store it, so a Tenant key field lost what was typed in it too.

The WordPress user it signs in as (`WP_ADMIN_USER`, default `wpadmin`) must be on a WordPress workspace's roster, such as `orst-editor` with the e-mail `orst-editor@orst.local` that Strapi's seed lists for `orst`. Studio shows a WordPress session only its own workspace's content, and none to a user whose workspace does not resolve, which includes WordPress's own administrator. The Mission Items come from `wordpress/seed-about-content.mjs`.

## Suite 3 — user management + rebuild-now

Needs `STRAPI_SCHEDULER_PASSWORD` (matches webx-studio's own `.env.local` — the seeded scheduler service account, a real Strapi super-admin) to log into WebX Studio's Strapi tab:

```bash
export STRAPI_SCHEDULER_PASSWORD="the scheduler account's password"
npm run test:users
```

Covers Users & Roles' own workspace picker (confirms it reaches a WordPress-engine tenant — `orst` — from a Strapi session, which the sidebar switcher deliberately never does), creating and removing a user against both a WordPress-engine and a Strapi-engine workspace (verified directly against each backend, not just the UI's own claim — a real login for the Strapi case, a real REST lookup for the WordPress case), and the Status page's "Rebuild now" button (waits for a real `next build` to complete, so this one runs slower than the rest). The WordPress round-trip test additionally needs `WP_ADMIN_APP_PASSWORD` (same as Suite 2) and is skipped without it.

## Suite 4 — WordPress admin direct edit

Needs `WP_ADMIN_PASSWORD` — the wp-admin user's **real interactive password**, not the Application Password above (WordPress's login form rejects Application Passwords by design). Set it yourself; this suite is skipped entirely if it's absent:

```bash
export WP_ADMIN_PASSWORD="the real wp-admin password"
npm run test:wp-admin
```

Logs directly into `/wp-admin`, edits an Org Unit's excerpt through WordPress's own edit screen (not through WebX Studio at all), and verifies the change via REST — confirming the Phase 10 content types are genuinely editable by an admin who never opens WebX Studio, not just through it.

## Suite 5 — WebX Agent, real backend run

Exercises the actual Phase 8 backend contract end to end: `POST /api/agent/run`'s
SSE event stream, the agent's own tool-calling turn loop actually writing a
real draft field through `governed.update`, and audit attribution
(`actor:"agent"`, `action:"agent_update"`). Needs a real **tenant-scoped**
session — the scheduler account used elsewhere in this suite always resolves
to autonomy level `"off"` (reason `"unscoped"`) by design (see
`governance.ts`'s `resolveAgentPolicy`), so it can never exercise a real run.

```bash
export STRAPI_SCHEDULER_PASSWORD="the scheduler account's password"   # also needed here, to flip dga's plan/policy and verify results directly
export DGA_EDITOR_PASSWORD="dga-editor@dga.local's password"          # strapi-cms/src/seed/seed.ts's own seeded dga tenant editor
```

Also needs the **already-running** webx-studio dev server to have been
started with `LITELLM_URL` pointing at the mock LLM server (port 4010) — env vars in
`lib/llm.ts` are read once at module load, not per request, so this can't be
injected per-test-run the way credentials above can:

```bash
# from webx-studio/, before starting the dev server for this suite:
echo "LITELLM_URL=http://localhost:4010" >> .env.local   # or edit the existing empty line
npm run dev
```

```bash
npm run test:agent
```

The test itself starts and stops `webx-studio/tests/harness/mockLlmServer.ts`
(a scenario-driven OpenAI-`/chat/completions`-compatible server — no real
model, deterministic: the `write-draft-field` scenario in
`webx-studio/tests/scenarios/` calls `write_draft_fields` against a real seeded
dga article on turn 1 and ends the run on turn 2). The server checks every
request webx-studio sends against the provider tool-calling protocol, and the
test fails if any request broke it (`GET /__mock/report`). The test also
temporarily bumps dga's plan + agent
autonomy level via the Strapi admin API so the run isn't blocked by either
gate — reverting both, and the article's own title, in `afterAll` regardless
of pass/fail. Revert `LITELLM_URL` back to empty (or remove the line) and
restart the dev server once you're done — leaving a mock LLM wired into a
normal dev session means every other AI feature (translate, per-field ✦
actions, `list_reviews`-style admin flows) would also start talking to the
mock instead of degrading gracefully or hitting a real model.

## Suite 6 — WebX Agent, docked panel + workspace UI

Pure UI coverage of `components/agent/*` (the docked panel, the `/agent`
full-page workspace) via `page.route()` mocks of every `/api/agent/*` call —
no LiteLLM, no mock LLM server, no tenant plan/policy setup, and it runs
against whatever the currently logged-in session's OWN tenant happens to be
(irrelevant, since nothing agent-related hits the real backend). Only needs
`STRAPI_SCHEDULER_PASSWORD` (for the login itself — `middleware.ts` gates
every route on a session cookie regardless of what's mocked).

```bash
export STRAPI_SCHEDULER_PASSWORD="the scheduler account's password"
npm run test:agent-panel
```

Covers: the topbar toggle + ⌘/Ctrl+J + open-state persistence across a
reload (`localStorage["webx_agent_open"]`), a streamed assistant reply
rendering from a canned SSE body, a tool-call + proposal rendering with
Apply correctly disabled when no matching editor is open (`targetMatches()`
in `AgentProvider.tsx`), the `"off"` empty state hiding the toggle/FAB
entirely, and the `/agent` workspace hydrating a mocked thread list plus its
Settings tab. Background jobs (Phase 9): a template previewed then started
from the Jobs tab opening the job's page (checklist, timeline, top-bar jobs
indicator), a job waiting for an answer shown in Thai and answered, the Jobs
tab with background jobs turned off, and **Continue in background** turning a
stopped conversation into a job. Schedules: a weekly audit saved from the
Schedules tab with its recurrence, then turned off.

## Suite 7 — cross-tenant isolation

Added in a full-codebase audit (2026-09-12), which found no test anywhere in
this repo — unit or e2e — exercising the single most security-critical
guarantee the whole system makes: tenant A cannot read or write tenant B's
data. That gap is exactly why real cross-tenant bugs shipped undetected
(see `cross-tenant-isolation.spec.ts`'s own header comment for the list).

It runs in CI (`.github/workflows/ci.yml`'s `e2e-cross-tenant-isolation`
job, on every push/PR, against a freshly-seeded throwaway Strapi +
webx-studio pair — the first suite wired in, once a 2026-09-12 audit noticed
the docs called suites like this "CI gates" when none of them ran). The
others run in CI as well since 2026-12-01: suites 1–4 (user management's
WordPress round trip and "Rebuild now" included) and `dgahub-a11y.spec.ts`
in `e2e-full-stack`, against WordPress seeded with ORST's and the Royal
Society's content (DEPLOY.md's seed scripts) and the public site built and
served from `out` on port 8095; suites 5 and 6 and MFA enforcement in
`e2e-studio-suites`; the control-plane suites in `e2e-audit-control-plane`
and `e2e-identity`. DGA's own hub content lives in DGA-WebPublic, so in CI
the hub template's pages are built from a stand-in with neutral content in
the same shape (`support/seed-stand-in-hub.mjs`: every block type the
template draws, Thai and English, an image, made-up indices); run the a11y
suite against the real hub from DGA-WebPublic with `HUB_URL`.

Logs in as both seeded demo-tenant editors (`dga-editor@dga.local`,
`pea-editor@pea.local`) and confirms, through webx-studio's real governed
API, that neither can read, list, update, or delete the other's rows —
covering both a content type that's always been tenant-scoped (`service`)
and one that was found missing from tenant scoping in the same audit
(`block-type`), so a regression in either shows up here. Needs
`DGA_EDITOR_PASSWORD` + `PEA_EDITOR_PASSWORD`:

```bash
export DGA_EDITOR_PASSWORD="dga-editor's password"
export PEA_EDITOR_PASSWORD="pea-editor's password"
npm run test:isolation
```

## Config

`WP_ADMIN_USER`, `PUBLIC_SITE_URL`, `WEBX_STUDIO_URL`, `STRAPI_URL`, `WORDPRESS_URL`, `DGA_EDITOR_EMAIL`, `PEA_EDITOR_EMAIL`, `MOCK_LITELLM_PORT` are all overridable via env vars (see `tests/_helpers.ts`) — the defaults match this repo's standard local dev ports and seeded accounts.

## Suite 8 — audit log in the control plane

`audit-control-plane.spec.ts` (track C3, `docs/target-architecture.md`). With
`WEBX_CONTROL_URL` and `WEBX_CONTROL_SERVICE_TOKEN` set on webx-studio, the audit
log lives in `webx-control`, not Strapi. It signs in as the seeded `dga` and `pea`
editors, makes governed changes (two updates of a `dga` service, put back
afterwards) and checks that the rows are in the control plane, attributed to the
editor and workspace; that the Audit Log screen's API shows `dga` its own rows
and `pea` none of them; that an audit row cannot be edited or deleted through
Studio; and that Strapi's own audit table received nothing.

Runs in CI as the `e2e-audit-control-plane` job. By hand: start Strapi and
webx-control (`WEBX_CONTROL_SERVICE_TOKEN=... webx-control --db x.db --port
1400`), start webx-studio with the two variables above, then:

```sh
AUDIT_CONTROL_URL=http://localhost:1400 AUDIT_CONTROL_TOKEN=<the service token> \
STRAPI_SCHEDULER_PASSWORD=... DGA_EDITOR_PASSWORD=... PEA_EDITOR_PASSWORD=... \
  npx playwright test tests/audit-control-plane.spec.ts
```

Studio rate-limits sign-ins (429 after several in a short time), so restart it
between repeated local runs. Creates are avoided because a workspace at its plan
item limit refuses them (403), which has nothing to do with audit.

## Suite 9 — signing in through the control plane

`identity-control-plane.spec.ts` (C4 step 6, `docs/c4-identity-plan.md`). It starts a mock
sign-in provider (`support/mock-oidc.mjs`: OpenID Connect discovery, authorize, token and keys;
it signs in whoever the test names next and asks nothing, so it is for tests only), sets the
`dga` and `pea` workspaces to sign in through `webx-control` (mode `both`, so passwords still work)
and back to `legacy` at the end, and checks in a real browser: "Sign in with your organisation"
on the sign-in page, the cookies (no engine token in the browser; the refresh token only for
`/api/auth`, `SameSite=Strict`), content read from Strapi as the person through the service
credential (another workspace's row out of reach), two tabs refreshing at once, an access token
that has run out refreshed on the way to a page, moving the session to `pea` (where Strapi refuses
an editor not on its roster), and logging out ending the session in `webx-control` so a copied
cookie opens nothing.

Runs in CI in the `e2e-audit-control-plane` job, last. By hand: start webx-control with
`WEBX_CONTROL_AUTH_TOKEN` and `WEBX_CONTROL_SECRET_KEY` as well as the tokens above, start
webx-studio with `WEBX_CONTROL_IDENTITY=both` and the same `WEBX_CONTROL_AUTH_TOKEN`, then:

```sh
AUDIT_CONTROL_URL=http://localhost:1400 AUDIT_CONTROL_ADMIN_TOKEN=<the admin token> \
IDENTITY_BROKER_TOKEN=<the broker credential> DGA_EDITOR_PASSWORD=... PEA_EDITOR_PASSWORD=... \
  npx playwright test tests/identity-control-plane.spec.ts
```

The provider listens on port 9400 (`MOCK_OIDC_PORT`).
