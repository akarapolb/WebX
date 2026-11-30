// Signing in through webx-control (docs/c4-identity-plan.md, C4 step 6), Studio's side: the token checks match webx-control's
// own (webx-control/src/identity.rs, verify_token), the key set and the 30-second session check behave as decided (D16) and fail
// closed, the broker calls carry the broker credential only, and a request with such a session is scoped to its workspace and
// reaches Strapi with the service credential plus who is acting, never more. Tokens here are signed with a key made for the
// test, exactly as webx-control signs them (EdDSA over base64url header.claims, kid = the key's first 8 bytes).
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const STRAPI = "http://strapi.test";
const CONTROL = "http://control.test";
const BROKER = "broker-credential-for-tests";

// ---- the signing key, as webx-control has one ------------------------------------------------------------------------
const { privateKey: KEY, publicKey: PUB } = crypto.generateKeyPairSync("ed25519");
const JWK = PUB.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
const KID = Buffer.from(JWK.x, "base64url").subarray(0, 8).toString("base64url");
const { privateKey: OTHER_KEY, publicKey: OTHER_PUB } = crypto.generateKeyPairSync("ed25519");
const OTHER_JWK = OTHER_PUB.export({ format: "jwk" }) as { x: string };
const OTHER_KID = Buffer.from(OTHER_JWK.x, "base64url").subarray(0, 8).toString("base64url");

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function mint(claims: Record<string, unknown>, opts: { key?: crypto.KeyObject; kid?: string; alg?: string } = {}): string {
  const h = b64({ alg: opts.alg ?? "EdDSA", typ: "JWT", kid: opts.kid ?? KID });
  const c = b64(claims);
  const sig = crypto.sign(null, Buffer.from(`${h}.${c}`), opts.key ?? KEY);
  return `${h}.${c}.${sig.toString("base64url")}`;
}
const now = () => Math.floor(Date.now() / 1000);
function claims(over: Record<string, unknown> = {}): Record<string, unknown> {
  const t = now();
  return {
    iss: "webx-control", aud: "webx-studio", sub: "ann@dga.local", uid: "12", name: "Ann", sid: "S1", tid: "dga", role: "editor", crole: null,
    sa: false, superAdmin: false, mfa: false, amr: ["pwd"], scope: "full", tenants: [{ key: "dga", role: "editor" }],
    iat: t, nbf: t, exp: t + 900, jti: "j-" + Math.random().toString(36).slice(2), ...over,
  };
}

// ---- every call the code makes goes here -------------------------------------------------------------------------------
type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
let calls: Call[] = [];
let controlDown = false;
const statuses = new Map<string, Record<string, unknown>>();
const live = (sid: string, over: Record<string, unknown> = {}) =>
  statuses.set(sid, { sessionId: sid, active: true, reason: null, tenantKey: "dga", scope: "full", mfa: false, workspaces: [{ key: "dga", role: "editor" }, { key: "pea", role: "viewer" }], ...over });
const TENANTS = [
  { key: "dga", name: "DGA", engine: "strapi", adminEmails: ["ann@dga.local"] },
  { key: "pea", name: "PEA", engine: "strapi", adminEmails: ["bob@pea.local"] },
  { key: "orst", name: "ORST", engine: "wordpress", adminEmails: ["cat@orst.local"] },
];
const realFetch = globalThis.fetch;
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let extra: ((c: Call) => Response | null) | null = null;
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const raw = init?.headers;
  const headers: Record<string, string> = raw instanceof Headers ? Object.fromEntries(raw.entries()) : { ...(raw as Record<string, string> | undefined) };
  const call: Call = { url: String(input instanceof Request ? input.url : input), method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : undefined };
  calls.push(call);
  const special = extra?.(call);
  if (special) return special;
  if (call.url.startsWith(CONTROL)) {
    if (controlDown) throw new TypeError("fetch failed");
    if (call.url === `${CONTROL}/.well-known/jwks.json`) return jsonRes({ keys: [{ ...JWK, kid: KID, alg: "EdDSA", use: "sig" }] });
    const m = /\/internal\/sessions\/([^/?]+)$/.exec(call.url);
    if (m && call.method === "GET") {
      const s = statuses.get(decodeURIComponent(m[1]));
      return s ? jsonRes({ data: s }) : jsonRes({ data: null, error: { status: 404, details: { reason: "not_found" } } }, 404);
    }
    return jsonRes({ data: null, error: { status: 404, details: { reason: "not_found" } } }, 404);
  }
  if (call.url === `${STRAPI}/admin/login`) return jsonRes({ data: { token: "scheduler-token", user: { email: "scheduler@webx.local" } } });
  if (call.url.includes("api::tenant.tenant")) return jsonRes({ results: TENANTS, pagination: { total: TENANTS.length, pageCount: 1 } });
  if (call.url.startsWith(`${STRAPI}/admin/users?`)) {
    return jsonRes({ data: { results: [{ id: 41, email: "ann@dga.local", isActive: true, roles: [{ name: "Editor" }] }, { id: 42, email: "dan@dga.local", isActive: false, roles: [{ name: "Editor" }] }, { id: 43, email: "auth@dga.local", isActive: true, roles: [{ name: "Author" }] }] } });
  }
  return jsonRes({ results: [] });
}

type Lib = {
  core: typeof import("../lib/identity-core");
  id: typeof import("../lib/identity");
  strapi: typeof import("../lib/strapi");
  auth: typeof import("../lib/engineAuth");
  cms: typeof import("../lib/cms/strapi");
  gov: typeof import("../lib/cms/governance");
  checks: typeof import("../lib/startupChecks");
  proxy: typeof import("../app/api/strapi/[...path]/route");
  NextRequest: typeof import("next/server").NextRequest;
  workAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
  workUnitAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
};
let lib: Lib;

function inRequest<T>(cookie: string, fn: () => Promise<T>, extraHeaders: Record<string, string> = {}): Promise<T> {
  const req = new lib.NextRequest("http://studio.test/", { headers: { ...(cookie ? { cookie } : {}), ...extraHeaders } });
  return lib.workAsyncStorage.run({ route: "/test", page: "/test" }, () =>
    lib.workUnitAsyncStorage.run({ type: "request", phase: "render", cookies: req.cookies, headers: req.headers }, fn));
}

before(async () => {
  process.env.STRAPI_URL = STRAPI;
  process.env.STRAPI_INTERNAL_SECRET = "internal-secret";
  process.env.STRAPI_SCHEDULER_EMAIL = "scheduler@webx.local";
  process.env.STRAPI_SCHEDULER_PASSWORD = "scheduler-password";
  process.env.WEBX_CONTROL_IDENTITY = "both";
  process.env.WEBX_CONTROL_URL = CONTROL;
  process.env.WEBX_CONTROL_AUTH_TOKEN = BROKER;
  for (const name of ["WEBX_CONTROL_SERVICE_TOKEN", "LITELLM_URL", "WEBX_SESSION_COOKIE", "WEBX_ENGINE_COOKIE"]) delete process.env[name];
  const work = await import("next/dist/server/app-render/work-async-storage.external");
  const workUnit = await import("next/dist/server/app-render/work-unit-async-storage.external");
  lib = {
    core: await import("../lib/identity-core"),
    id: await import("../lib/identity"),
    strapi: await import("../lib/strapi"),
    auth: await import("../lib/engineAuth"),
    cms: await import("../lib/cms/strapi"),
    gov: await import("../lib/cms/governance"),
    checks: await import("../lib/startupChecks"),
    proxy: await import("../app/api/strapi/[...path]/route"),
    NextRequest: (await import("next/server")).NextRequest,
    workAsyncStorage: work.workAsyncStorage as unknown as Lib["workAsyncStorage"],
    workUnitAsyncStorage: workUnit.workUnitAsyncStorage as unknown as Lib["workUnitAsyncStorage"],
  };
  globalThis.fetch = fakeFetch as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => { calls = []; controlDown = false; extra = null; });

const keyFor = async (kid: string) => (kid === KID ? PUB : null);

// ---- the token -------------------------------------------------------------------------------------------------------

describe("an access token is checked as webx-control checks it", () => {
  it("a session token verifies and reads as webx-control wrote it", async () => {
    const v = await lib.core.verifyAccessToken(mint(claims({ crole: "reviewer", sub: "Ann@DGA.local" })), keyFor, now());
    assert.ok(v.ok);
    if (v.ok) {
      assert.equal(v.claims.sub, "ann@dga.local");
      assert.equal(v.claims.sid, "S1");
      assert.equal(v.claims.tid, "dga");
      assert.equal(v.claims.role, "editor");
      assert.equal(v.claims.crole, "reviewer");
      assert.equal(v.claims.scope, "full");
      assert.deepEqual(v.claims.amr, ["pwd"]);
    }
  });

  const refused: [string, () => string, string][] = [
    ["alg none", () => { const t = mint(claims(), { alg: "none" }); return t; }, "unsupported algorithm"],
    ["another algorithm", () => mint(claims(), { alg: "HS256" }), "unsupported algorithm"],
    ["a key the set does not have", () => mint(claims(), { kid: "unknown-kid" }), "unknown signing key"],
    ["another key under the set's kid", () => mint(claims(), { key: OTHER_KEY }), "bad signature"],
    ["changed claims", () => { const [h, , s] = mint(claims()).split("."); return `${h}.${b64(claims({ role: "admin" }))}.${s}`; }, "bad signature"],
    ["no signature", () => mint(claims()).split(".").slice(0, 2).join(".") + ".", "bad signature"],
    ["another issuer", () => mint(claims({ iss: "someone-else" })), "wrong issuer"],
    ["an engine's token", () => mint(claims({ aud: "engine" })), "wrong audience"],
    ["the audience as a list", () => mint(claims({ aud: ["webx-studio"] })), "wrong audience"],
    ["no audience (a first-version token)", () => mint(claims({ aud: undefined })), "wrong audience"],
    ["expired more than 30 seconds ago", () => mint(claims({ exp: now() - 31 })), "token expired"],
    ["not valid for another minute", () => mint(claims({ nbf: now() + 60 })), "token not yet valid"],
    ["a token with no session (/internal/token)", () => mint(claims({ sid: null })), "not a session token"],
    ["a token with no workspace", () => mint(claims({ tid: null })), "not a session token"],
    ["a background job's token", () => mint(claims({ purpose: "job", job: "job-1" })), "not a session token"],
    ["a scope Studio does not know", () => mint(claims({ scope: "admin" })), "not a token"],
    ["no subject", () => mint(claims({ sub: "" })), "not a token"],
    ["no times", () => mint(claims({ exp: undefined })), "not a token"],
    ["too long", () => "a".repeat(33 * 1024), "not a token"],
    ["not a token at all", () => "not.a.token", "not a token"],
  ];
  for (const [what, token, why] of refused) {
    it(`refuses ${what}`, async () => {
      const v = await lib.core.verifyAccessToken(token(), keyFor, now());
      assert.deepEqual(v, { ok: false, why });
    });
  }

  it("allows 30 seconds of clock difference, either way", async () => {
    assert.ok((await lib.core.verifyAccessToken(mint(claims({ exp: now() - 20 })), keyFor, now())).ok);
    assert.ok((await lib.core.verifyAccessToken(mint(claims({ nbf: now() + 20 })), keyFor, now())).ok);
  });

  it("an expired token can still prove whose session it is (to log out), a forged one cannot", async () => {
    assert.ok((await lib.core.verifyAccessToken(mint(claims({ exp: now() - 3600 })), keyFor, now(), { ignoreTimes: true })).ok);
    assert.equal((await lib.core.verifyAccessToken(mint(claims({ exp: now() - 3600 }), { key: OTHER_KEY }), keyFor, now(), { ignoreTimes: true })).ok, false);
  });
});

// ---- the key set -----------------------------------------------------------------------------------------------------

describe("the key set", () => {
  const set = (keys: unknown[]) => ({ keys });
  const jwk = { ...JWK, kid: KID, alg: "EdDSA" };
  const other = { kty: "OKP", crv: "Ed25519", x: OTHER_JWK.x, kid: OTHER_KID, alg: "EdDSA" };

  it("is fetched once and kept five minutes", async () => {
    let t = 1_000_000, n = 0;
    const keyFor = lib.core.createKeySet(async () => { n++; return set([jwk]); }, () => t);
    assert.ok(await keyFor(KID));
    t += 4 * 60_000;
    assert.ok(await keyFor(KID));
    assert.equal(n, 1);
    t += 2 * 60_000;
    assert.ok(await keyFor(KID));
    assert.equal(n, 2);
  });

  it("a key it does not have is fetched again (a rotation), at most once a minute", async () => {
    let t = 1_000_000, keys = [jwk], n = 0;
    const keyFor = lib.core.createKeySet(async () => { n++; return set(keys); }, () => t);
    assert.ok(await keyFor(KID));
    assert.equal(await keyFor(OTHER_KID), null);
    assert.equal(n, 2);
    keys = [other, jwk];
    t += 10_000;
    assert.equal(await keyFor(OTHER_KID), null, "not within the minute");
    assert.equal(n, 2);
    t += 60_000;
    assert.ok(await keyFor(OTHER_KID), "the new key, after the minute");
  });

  it("when webx-control cannot be reached the keys it gave serve a day, then nothing verifies", async () => {
    let t = 1_000_000, down = false;
    const keyFor = lib.core.createKeySet(async () => { if (down) throw new Error("down"); return set([jwk]); }, () => t);
    assert.ok(await keyFor(KID));
    down = true;
    t += 23 * 3600_000;
    assert.ok(await keyFor(KID));
    t += 2 * 3600_000;
    assert.equal(await keyFor(KID), null);
  });

  it("takes Ed25519 keys only", () => {
    const parsed = lib.core.parseJwks(set([jwk, { ...jwk, kid: "rsa", kty: "RSA" }, { ...jwk, kid: "short", x: "AAAA" }, { ...jwk, kid: "hs", alg: "HS256" }, null, "x"]));
    assert.deepEqual([...parsed.keys()], [KID]);
  });
});

// ---- is the session still good -------------------------------------------------------------------------------------

describe("the session check", () => {
  const good = { active: true, reason: null, tenantKey: "dga", scope: "full", mfa: false, workspaces: [] };

  it("asks webx-control at most every 30 seconds per session", async () => {
    let t = 0, n = 0;
    const cache = lib.core.createStatusCache(async () => { n++; return good; }, () => t);
    await cache.get("S1"); t += 29_000; await cache.get("S1");
    assert.equal(n, 1);
    t += 2_000; await cache.get("S1");
    assert.equal(n, 2);
    cache.forget("S1"); await cache.get("S1");
    assert.equal(n, 3, "a session ended or moved here is asked about again at once");
  });

  it("fails closed: when webx-control cannot be asked and nothing recent is known, the session is not good", async () => {
    let t = 0, down = false;
    const cache = lib.core.createStatusCache(async () => { if (down) throw new Error("down"); return good; }, () => t);
    assert.equal(await cache.get("S1"), good);
    down = true;
    t += 10_000;
    assert.equal(await cache.get("S1"), good, "within the 30 seconds");
    t += 25_000;
    assert.equal(await cache.get("S1"), "unavailable");
  });

  it("two requests at once share one question", async () => {
    let n = 0;
    const cache = lib.core.createStatusCache(async () => { n++; await new Promise((r) => setTimeout(r, 20)); return good; });
    await Promise.all([cache.get("S9"), cache.get("S9"), cache.get("S9")]);
    assert.equal(n, 1);
  });

  it("a token is good only while it still says what its session is (R12)", async () => {
    const v = await lib.core.verifyAccessToken(mint(claims()), keyFor, now());
    assert.ok(v.ok);
    if (!v.ok) return;
    assert.equal(lib.core.tokenMatchesSession(v.claims, good), true);
    assert.equal(lib.core.tokenMatchesSession(v.claims, { ...good, active: false }), false, "ended");
    assert.equal(lib.core.tokenMatchesSession(v.claims, { ...good, tenantKey: "pea" }), false, "moved in another tab");
    assert.equal(lib.core.tokenMatchesSession(v.claims, { ...good, scope: "enroll" }), false);
    assert.equal(lib.core.tokenMatchesSession(v.claims, { ...good, mfa: true }), false, "a second factor set up since");
  });
});

// ---- the broker calls --------------------------------------------------------------------------------------------------

describe("the broker calls", () => {
  const cfg = { mode: "both" as const, baseUrl: CONTROL, token: BROKER };

  it("carry the broker credential, and only it", async () => {
    extra = (c) => (c.url.endsWith("/internal/sessions") ? jsonRes({ data: { sessionId: "S2", accessToken: "a", accessExpiresAt: 1, refreshToken: "S2.r" } }, 201) : null);
    const b = lib.core.createBroker(cfg);
    const begun = await b.signIn({ issuer: "https://idp.example", subject: "s", email: "ann@dga.local", emailVerified: true, amr: [], tenantKey: "dga" });
    assert.equal(begun.kind, "session");
    assert.equal(calls[0].headers.Authorization, `Bearer ${BROKER}`);
    assert.equal(calls[0].method, "POST");
  });

  it("a person with a second factor gets a pending id, not a session", async () => {
    extra = (c) => (c.url.endsWith("/internal/sessions") ? jsonRes({ data: { mfaRequired: true, pendingId: "P1", expiresAt: 99 } }, 202) : null);
    assert.deepEqual(await lib.core.createBroker(cfg).signIn({ issuer: "https://i", subject: "s", email: "a@b.c", emailVerified: true, amr: [], tenantKey: "dga" }), { kind: "mfa", pendingId: "P1", expiresAt: 99 });
  });

  it("a refusal carries webx-control's reason, and an unreachable webx-control is a 503", async () => {
    extra = (c) => (c.url.endsWith("/internal/sessions") ? jsonRes({ data: null, error: { status: 403, message: "not a member", details: { reason: "not_a_member" } } }, 403) : null);
    await assert.rejects(lib.core.createBroker(cfg).signIn({ issuer: "https://i", subject: "s", email: "a@b.c", emailVerified: true, amr: [], tenantKey: "dga" }),
      (e: any) => e instanceof lib.core.BrokerError && e.status === 403 && e.reason === "not_a_member");
    controlDown = true;
    extra = null;
    await assert.rejects(lib.core.createBroker(cfg).status("S1"), (e: any) => e.status === 503 && e.reason === "control_unreachable");
  });

  it("one refresh at a time per refresh token: two tabs at once share the answer", async () => {
    let n = 0;
    extra = (c) => {
      if (!c.url.endsWith("/internal/sessions/refresh")) return null;
      n++;
      return jsonRes({ data: { sessionId: "S3", accessToken: "new", accessExpiresAt: 2, refreshToken: "S3.next" } });
    };
    const b = lib.core.createBroker(cfg);
    const [x, y] = await Promise.all([b.refresh("S3.old"), b.refresh("S3.old")]);
    assert.equal(n, 1);
    assert.deepEqual(x, y);
  });
});

// ---- a request signed in through webx-control ------------------------------------------------------------------------

describe("a request signed in through webx-control", () => {
  const cookie = (token: string) => `webx_cs=${token}`;

  it("is the session the cookie names, with the workspaces webx-control lists", async () => {
    live("S10");
    const s = await inRequest(cookie(mint(claims({ sid: "S10" }))), () => lib.id.controlSession());
    assert.ok(s);
    assert.equal(s?.email, "ann@dga.local");
    assert.equal(s?.tenantKey, "dga");
    assert.deepEqual(s?.workspaces.map((w) => w.key), ["dga", "pea"]);
    assert.ok(calls.some((c) => c.url === `${CONTROL}/internal/sessions/S10` && c.headers.Authorization === `Bearer ${BROKER}`));
  });

  it("is nothing once the session has ended, moved, or cannot be checked", async () => {
    live("S11", { active: false, reason: "revoked: logout" });
    assert.equal(await inRequest(cookie(mint(claims({ sid: "S11" }))), () => lib.id.controlSession()), null);
    live("S12", { tenantKey: "pea" });
    assert.equal(await inRequest(cookie(mint(claims({ sid: "S12" }))), () => lib.id.controlSession()), null, "a token from before a move");
    controlDown = true;
    assert.equal(await inRequest(cookie(mint(claims({ sid: "S13" }))), () => lib.id.controlSession()), null, "fail closed");
  });

  it("is nothing with the switch off, whatever the cookie says", async () => {
    live("S14");
    process.env.WEBX_CONTROL_IDENTITY = "off";
    try {
      assert.equal(await inRequest(cookie(mint(claims({ sid: "S14" }))), () => lib.id.controlSession()), null);
    } finally {
      process.env.WEBX_CONTROL_IDENTITY = "both";
    }
  });

  it("is the person the engine knows by that e-mail, scoped to the session's workspace: naming another is refused", async () => {
    live("S15");
    await inRequest(cookie(mint(claims({ sid: "S15" }))), async () => {
      const me = await lib.gov.requireUser();
      assert.deepEqual(me, { id: 41, email: "ann@dga.local", roles: ["Editor"], isSuperAdmin: false });
      assert.equal(await lib.gov.resolveRequestTenantKey(), "dga");
      assert.equal(await lib.gov.resolveRequestTenantKey("dga"), "dga");
      await assert.rejects(lib.gov.resolveRequestTenantKey("pea"), (e: any) => e.status === 403);
    });
  });

  it("a super admin's session is scoped too: they move the session to act elsewhere", async () => {
    live("S16", { tenantKey: "pea" });
    await inRequest(cookie(mint(claims({ sid: "S16", tid: "pea", sa: true, superAdmin: true, role: null }))), async () => {
      assert.equal(await lib.gov.resolveRequestTenantKey(), "pea");
      await assert.rejects(lib.gov.resolveRequestTenantKey("dga"), (e: any) => e.status === 403);
    });
  });

  it("a session that may only set up a second factor has no roles and no engine credential", async () => {
    live("S17", { scope: "enroll" });
    await inRequest(cookie(mint(claims({ sid: "S17", scope: "enroll" }))), async () => {
      assert.deepEqual((await lib.gov.requireUser()).roles, []);
      assert.equal(await lib.auth.engineAuth(), null);
    });
  });

  it("calls Strapi with the scheduler's credential, naming the person and the workspace; WordPress gets nothing", async () => {
    live("S18");
    await inRequest(cookie(mint(claims({ sid: "S18" }))), async () => {
      assert.deepEqual(await lib.auth.engineAuth(), { credential: "scheduler-token", acting: { email: "ann@dga.local", tenantKey: "dga" } });
      assert.equal(await lib.auth.engineAuth("wordpress"), null);
      calls = [];
      await lib.cms.strapiAdapter.entries.list("api::article.article");
      const call = calls.find((c) => c.url.includes("api::article.article"));
      assert.equal(call?.headers.Authorization, "Bearer scheduler-token");
      assert.equal(call?.headers["X-WebX-Acting-Email"], "ann@dga.local");
      assert.equal(call?.headers["X-WebX-Acting-Tenant"], "dga");
    });
  });

  it("a credential put in place with withServiceToken still wins (bookkeeping, the scheduler, jobs)", async () => {
    live("S19");
    const got = await inRequest(cookie(mint(claims({ sid: "S19" }))), () => lib.strapi.withServiceToken("service-token", () => lib.auth.engineAuth()));
    assert.deepEqual(got, { credential: "service-token" });
  });

  it("writes content only as someone both sides let write anything: an admin or editor whose Strapi account is an Editor (until step 8)", async () => {
    const refused = (what: RegExp) => (e: any) => e.status === 403 && what.test(e.message);
    live("S40");
    await inRequest(cookie(mint(claims({ sid: "S40", role: "viewer" }))), async () => {
      await assert.rejects(lib.gov.governed.create("api::article.article", { title: "x" }), refused(/cannot create content/));
      await assert.rejects(lib.gov.governed.update("api::article.article", "d1", { title: "x" }), refused(/cannot change content/));
      await assert.rejects(lib.gov.governed.remove("api::article.article", "d1"), refused(/cannot delete content/));
      await assert.rejects(lib.gov.governed.publish("api::article.article", "d1"), refused(/cannot publish/));
      await assert.rejects(lib.gov.governed.media.upload(new File(["x"], "a.txt")), refused(/cannot upload media/));
    });
    live("S41");
    // an editor in webx-control whose Strapi account is an Author: Strapi would not let them publish, and does not see them here
    await inRequest(cookie(mint(claims({ sid: "S41", sub: "auth@dga.local", role: "editor" }))), async () => {
      await assert.rejects(lib.gov.governed.publish("api::article.article", "d1"), refused(/cannot publish/));
    });
    live("S42");
    await inRequest(cookie(mint(claims({ sid: "S42", role: "editor" }))), async () => {
      await assert.doesNotReject(lib.gov.assertControlContentWrite("api::article.article", "create content"));
      await assert.doesNotReject(lib.gov.assertControlContentWrite(null, "upload media"));
    });
    // an engine session is not touched by the rule: Strapi applies the person's own role there
    await inRequest("webx_session=person-token", async () => {
      await assert.doesNotReject(lib.gov.assertControlContentWrite("api::article.article", "create content"));
    });
  });

  it("a session in a WordPress workspace reaches no engine (C4 step 9)", async () => {
    live("S20", { tenantKey: "orst" });
    await inRequest(cookie(mint(claims({ sid: "S20", tid: "orst" }))), async () => {
      await assert.rejects(lib.gov.governed.list("api::article.article"), (e: any) => e.status === 409);
    });
  });
});

// ---- the Strapi proxy ------------------------------------------------------------------------------------------------

describe("the Strapi proxy, for a session made by webx-control", () => {
  const call = (cookie: string, method: string, path: string[], search = "", body?: string) =>
    inRequest(cookie, async () => {
      const req = new lib.NextRequest(`http://studio.test/api/strapi/${path.join("/")}${search}`, { method, headers: { cookie }, body });
      const handler = (lib.proxy as any)[method] as (r: any, ctx: any) => Promise<Response>;
      return handler(req, { params: Promise.resolve({ path }) });
    });

  it("pins a route that takes ?tenant= to the session's workspace", async () => {
    live("S30");
    const r = await call(`webx_cs=${mint(claims({ sid: "S30" }))}`, "GET", ["api", "analytics", "summary"], "?tenant=pea&range=30");
    assert.equal(r.status, 200);
    const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/api/analytics/summary`));
    assert.ok(sent);
    const q = new URL(sent!.url).searchParams;
    assert.equal(q.get("tenant"), "dga");
    assert.equal(q.get("range"), "30");
    assert.equal(sent!.headers["X-WebX-Acting-Tenant"], "dga");
  });

  it("passes on only the session's own workspace from console/context, and the person, not the scheduler", async () => {
    live("S31");
    extra = (c) => (c.url.startsWith(`${STRAPI}/api/console/context`)
      ? jsonRes({ admin: { email: "scheduler@webx.local", isSuper: true }, tenants: TENANTS.map((t) => ({ key: t.key, name: t.name, brand: {} })) })
      : null);
    const r = await call(`webx_cs=${mint(claims({ sid: "S31" }))}`, "GET", ["api", "console", "context"]);
    const j = await r.json();
    assert.deepEqual(j.tenants.map((t: any) => t.key), ["dga"]);
    assert.equal(j.admin.email, "ann@dga.local");
    assert.equal(j.admin.isSuper, false);
  });

  it("refuses an upload (outside Strapi's document service) and a viewer's branding change", async () => {
    live("S32");
    const up = await call(`webx_cs=${mint(claims({ sid: "S32" }))}`, "POST", ["upload"], "", "x");
    assert.equal(up.status, 403);
    live("S33");
    const put = await call(`webx_cs=${mint(claims({ sid: "S33", role: "viewer" }))}`, "PUT", ["api", "console", "branding"], "", "{}");
    assert.equal(put.status, 403);
    assert.ok(!calls.some((c) => c.method === "PUT" || c.url.endsWith("/upload")), "nothing reached Strapi");
  });

  it("an engine session's request is passed on as before, query and all", async () => {
    const r = await call("webx_session=person-token", "GET", ["api", "analytics", "summary"], "?tenant=pea");
    assert.equal(r.status, 200);
    const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/api/analytics/summary`));
    assert.equal(sent?.url, `${STRAPI}/api/analytics/summary?tenant=pea`);
    assert.equal(sent?.headers.Authorization, "Bearer person-token");
  });
});

// ---- the rest ------------------------------------------------------------------------------------------------------------

describe("startup checks for the switch", () => {
  it("off needs nothing; both and control need the address and the broker credential, which is not the service token", () => {
    assert.deepEqual(lib.checks.identityProblems({}), []);
    assert.deepEqual(lib.checks.identityProblems({ WEBX_CONTROL_IDENTITY: "off" }), []);
    assert.match(lib.checks.identityProblems({ WEBX_CONTROL_IDENTITY: "on" }).join(), /must be off, both or control/);
    assert.match(lib.checks.identityProblems({ WEBX_CONTROL_IDENTITY: "both", WEBX_CONTROL_URL: "http://c" }).join(), /WEBX_CONTROL_AUTH_TOKEN/);
    assert.match(lib.checks.identityProblems({ WEBX_CONTROL_IDENTITY: "control", WEBX_CONTROL_URL: "http://c", WEBX_CONTROL_AUTH_TOKEN: "x", WEBX_CONTROL_SERVICE_TOKEN: "x" }).join(), /must not be the same/);
    assert.deepEqual(lib.checks.identityProblems({ WEBX_CONTROL_IDENTITY: "both", WEBX_CONTROL_URL: "http://c", WEBX_CONTROL_AUTH_TOKEN: "x", WEBX_CONTROL_SERVICE_TOKEN: "y" }), []);
    assert.throws(() => lib.checks.assertSafeToStart({ WEBX_CONTROL_IDENTITY: "both" }), /will not start/);
  });
});

describe("where a sign-in goes back to", () => {
  it("a path of this site, never another site", () => {
    const base = "https://studio.example.org/api/auth/sso/callback";
    assert.equal(lib.id.safeNext("/content?x=1#a", base), "/content?x=1#a");
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example/", "javascript:alert(1)", "", null, undefined]) {
      assert.equal(lib.id.safeNext(bad as any, base), "/dashboard", String(bad));
    }
  });
});
