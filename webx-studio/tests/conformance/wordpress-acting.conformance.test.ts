// C4 step 9 against a live WordPress (docs/c4-identity-plan.md): when a service account calls on someone's behalf, WordPress
// believes who is acting only from webx-control's signed token (wordpress/mu-plugins/webx-identity.php), and holds the call to what
// that person may do: their workspace, their base role (webx-control's catalogue), their custom role. A stand-in for webx-control
// serves the key set and the workspaces' custom roles on CONFORMANCE_CONTROL_PORT, on every address, since WordPress runs in a
// container and reaches it through host.docker.internal (its WEBX_CONTROL_URL points there and its WEBX_CONTROL_ENGINE_TOKEN is
// CONFORMANCE_ENGINE_TOKEN); the tokens are made here with its key, so forged, expired and odd ones can be made too.
//
//   CONFORMANCE_WP_URL=http://localhost:8081/wp-json
//   CONFORMANCE_WP_SERVICE_USER=wpadmin  CONFORMANCE_WP_SERVICE_APP_PASSWORD=...   (WordPress's WORDPRESS_SCHEDULER_USERNAME)
//   CONFORMANCE_WP_MAIN_USER=orst-editor CONFORMANCE_WP_MAIN_APP_PASSWORD=...      (an editor of orst, for "another account")
//   CONFORMANCE_CONTROL_PORT=1499 CONFORMANCE_ENGINE_TOKEN=...
//
// CI runs it in the conformance-wordpress job. It writes timeline events and an image prefixed "acting<time>" and removes them.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { PNG_1X1 } from "./suite";

const env = (k: string) => process.env[k] || "";
const URL_ = env("CONFORMANCE_WP_URL").replace(/\/$/, "");
const PORT = Number(env("CONFORMANCE_CONTROL_PORT") || 0);
const ENGINE_TOKEN = env("CONFORMANCE_ENGINE_TOKEN");
const SERVICE = Buffer.from(`${env("CONFORMANCE_WP_SERVICE_USER")}:${env("CONFORMANCE_WP_SERVICE_APP_PASSWORD")}`).toString("base64");
const EDITOR = Buffer.from(`${env("CONFORMANCE_WP_MAIN_USER")}:${env("CONFORMANCE_WP_MAIN_APP_PASSWORD")}`).toString("base64");
const MAIN = env("CONFORMANCE_WP_MAIN_TENANT") || "orst";
const OTHER = env("CONFORMANCE_WP_OTHER_TENANT") || "royalsociety";
const configured = Boolean(URL_ && PORT && ENGINE_TOKEN && env("CONFORMANCE_WP_SERVICE_USER") && env("CONFORMANCE_WP_SERVICE_APP_PASSWORD"));
const TYPE = "timeline-event"; // wp:timeline

const { privateKey: KEY, publicKey: PUB } = crypto.generateKeyPairSync("ed25519");
const JWK = PUB.export({ format: "jwk" }) as { x: string };
const KID = Buffer.from(JWK.x, "base64url").subarray(0, 8).toString("base64url");
const { privateKey: OTHER_KEY } = crypto.generateKeyPairSync("ed25519");
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const nowSecs = () => Math.floor(Date.now() / 1000);

// the workspaces' custom roles, as webx-control keeps a copy of them (records "custom-role")
const CUSTOM_ROLES: Record<string, unknown[]> = {
  [MAIN]: [{ tenantKey: MAIN, roleKey: "no-delete", name: "No delete", permissions: { "wp:timeline": { create: true, update: true, delete: false, publish: true } } }],
};

/** A token as webx-control makes one for an engine (identity.rs issue_token, aud "engine"): an editor of MAIN unless `over` says. */
function token(over: Record<string, unknown> = {}, o: { key?: crypto.KeyObject; kid?: string } = {}): string {
  const t = nowSecs();
  const h = b64({ alg: "EdDSA", typ: "JWT", kid: o.kid ?? KID });
  const c = b64({
    iss: "webx-control", aud: "engine", sub: `ed@${MAIN}.example`, uid: "u-ed", sid: "S-acting", tid: MAIN, role: "editor", crole: null, sa: false,
    superAdmin: false, mfa: true, amr: [], scope: "full", tenants: [], iat: t, nbf: t, exp: t + 60, jti: crypto.randomUUID(), ...over,
  });
  return `${h}.${c}.${crypto.sign(null, Buffer.from(`${h}.${c}`), o.key ?? KEY).toString("base64url")}`;
}
const editor = () => token();
const author = () => token({ sub: `au@${MAIN}.example`, uid: "u-au", role: "author" });
const viewer = () => token({ sub: `vi@${MAIN}.example`, uid: "u-vi", role: "viewer" });
const otherEditor = () => token({ sub: `ed@${OTHER}.example`, uid: "u-other", tid: OTHER });

describe("WordPress believes who is acting only from webx-control's signed token (C4 step 9)", {
  skip: configured ? false : "CONFORMANCE_WP_URL, CONFORMANCE_CONTROL_PORT, CONFORMANCE_ENGINE_TOKEN and the service account's application password required",
}, () => {
  let control: http.Server;
  const prefix = `acting${Date.now()}`;
  const made: { type: string; id: number }[] = [];
  const terms: Record<string, number> = {};

  /** The REST API on the service account (or `as`), acting for whoever `t` names. */
  async function wp(method: string, path: string, t?: string, body?: unknown, as = SERVICE, extra: Record<string, string> = {}) {
    const r = await fetch(`${URL_}${path}`, {
      method,
      headers: { Authorization: `Basic ${as}`, ...(body === undefined || body instanceof Uint8Array ? {} : { "Content-Type": "application/json" }), ...(t ? { "X-WebX-Acting": t } : {}), ...extra },
      body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json().catch(() => null)) as any };
  }
  async function create(t: string, title: string, over: Record<string, unknown> = {}, as = SERVICE) {
    const r = await wp("POST", `/wp/v2/${TYPE}`, t, { title, status: "draft", wtenant: [terms[MAIN]], ...over }, as);
    if (r.status === 201 && r.json?.id) made.push({ type: TYPE, id: r.json.id });
    return r;
  }
  const titles = (r: { json: any }) => (Array.isArray(r.json) ? r.json : []).map((p: any) => p.title?.raw ?? p.title?.rendered ?? "");
  const list = (t: string) => wp("GET", `/wp/v2/${TYPE}?context=edit&per_page=100&status=draft,publish&search=${prefix}`, t);

  before(async () => {
    control = http.createServer((req, res) => {
      const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.url === "/.well-known/jwks.json") return send(200, { keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: KID, x: JWK.x }] });
      const m = /^\/engine\/tenants\/([a-z0-9-]+)\/custom-roles$/.exec(req.url || "");
      if (m) {
        if (req.headers.authorization !== `Bearer ${ENGINE_TOKEN}`) return send(401, { error: "the engine credential" });
        return send(200, { data: CUSTOM_ROLES[m[1]] ?? [] });
      }
      send(404, {});
    });
    // every address: WordPress, in its container, comes in through the Docker host's gateway
    await new Promise<void>((ok) => control.listen(PORT, "0.0.0.0", ok));
    for (const key of [MAIN, OTHER]) {
      const r = await fetch(`${URL_}/wp/v2/wtenant?slug=${key}`);
      const [t] = (await r.json()) as any[];
      assert.ok(t?.id, `WordPress has the ${key} workspace's term`);
      terms[key] = t.id;
    }
  });

  after(async () => {
    for (const m of made.reverse()) await wp("DELETE", `/wp/v2/${m.type}/${m.id}?force=true`).catch(() => {});
    await new Promise<void>((ok) => control?.close(() => ok()));
  });

  it("an editor's token: they write in their workspace, and only its people read or change it", async () => {
    const r = await create(editor(), `${prefix} editor`);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.deepEqual(r.json.wtenant, [terms[MAIN]]);
    assert.ok(titles(await list(editor())).includes(`${prefix} editor`), "their workspace reads it");
    const other = await list(otherEditor());
    assert.equal(other.status, 200);
    assert.ok(!titles(other).includes(`${prefix} editor`), "another workspace's list does not have it");
    assert.equal((await wp("GET", `/wp/v2/${TYPE}/${r.json.id}?context=edit`, otherEditor())).status, 403, "nor reads it by id");
    assert.equal((await wp("POST", `/wp/v2/${TYPE}/${r.json.id}`, otherEditor(), { title: "taken" })).status, 403, "nor changes it");
    assert.equal((await wp("DELETE", `/wp/v2/${TYPE}/${r.json.id}?force=true`, otherEditor())).status, 403, "nor deletes it");
    // nor can it be put into another workspace, or made there
    assert.equal((await wp("POST", `/wp/v2/${TYPE}/${r.json.id}`, editor(), { wtenant: [terms[OTHER]] })).status, 403);
    assert.equal((await create(editor(), `${prefix} elsewhere`, { wtenant: [terms[OTHER]] })).status, 403);
    assert.equal((await create(editor(), `${prefix} nowhere`, { wtenant: [] })).status, 403);
  });

  it("forged, expired, Studio's own and malformed tokens are refused, and so is a workspace WordPress does not have", async () => {
    const bad: [string, string][] = [
      ["another key under webx-control's key id", token({}, { key: OTHER_KEY })],
      ["an unknown key", token({}, { key: OTHER_KEY, kid: "nope" })],
      ["expired", token({ exp: nowSecs() - 120, nbf: nowSecs() - 180, iat: nowSecs() - 180 })],
      ["not yet valid", token({ nbf: nowSecs() + 600, exp: nowSecs() + 660 })],
      ["Studio's own token, for another audience", token({ aud: "webx-studio" })],
      ["another issuer", token({ iss: "someone-else" })],
      ["no session and no job", token({ sid: null })],
      ["no workspace", token({ tid: "Not A Key" })],
      ["a workspace WordPress does not have", token({ tid: "nowhere" })],
      ["garbage", "a.b.c"],
    ];
    for (const [what, t] of bad) {
      assert.equal((await list(t)).status, 403, what);
      assert.equal((await create(t, `${prefix} ${what}`)).status, 403, what);
    }
  });

  it("a viewer reads their workspace and changes nothing", async () => {
    const mine = await create(editor(), `${prefix} for the viewer`);
    assert.equal(mine.status, 201);
    assert.ok(titles(await list(viewer())).includes(`${prefix} for the viewer`));
    assert.equal((await create(viewer(), `${prefix} viewer`)).status, 403);
    assert.equal((await wp("POST", `/wp/v2/${TYPE}/${mine.json.id}`, viewer(), { title: "changed" })).status, 403);
    assert.equal((await wp("DELETE", `/wp/v2/${TYPE}/${mine.json.id}?force=true`, viewer())).status, 403);
    const upload = await wp("POST", "/wp/v2/media", viewer(), new Uint8Array(PNG_1X1), SERVICE, {
      "Content-Type": "image/png", "Content-Disposition": `attachment; filename="${prefix}-viewer.png"`,
    });
    assert.equal(upload.status, 403, "nor uploads");
  });

  it("an author changes only what they made, and publishes nothing", async () => {
    const theirs = await create(editor(), `${prefix} the editor's`);
    assert.equal(theirs.status, 201);
    const own = await create(author(), `${prefix} the author's`);
    assert.equal(own.status, 201, JSON.stringify(own.json));
    assert.equal((await create(author(), `${prefix} published at once`, { status: "publish" })).status, 403);
    assert.equal((await wp("POST", `/wp/v2/${TYPE}/${own.json.id}`, author(), { title: `${prefix} the author's, edited` })).status, 200);
    assert.equal((await wp("POST", `/wp/v2/${TYPE}/${own.json.id}`, author(), { status: "publish" })).status, 403, "publishing their own");
    assert.equal((await wp("POST", `/wp/v2/${TYPE}/${theirs.json.id}`, author(), { title: "changed" })).status, 403, "the editor's");
    assert.equal((await wp("DELETE", `/wp/v2/${TYPE}/${theirs.json.id}?force=true`, author())).status, 403);
    assert.equal((await wp("GET", `/wp/v2/${TYPE}/${theirs.json.id}?context=edit`, author())).status, 403, "reading the editor's draft");
    const seen = titles(await list(author()));
    assert.ok(seen.includes(`${prefix} the author's, edited`) && !seen.includes(`${prefix} the editor's`), "their list has their own only");
    // an editor publishes it
    assert.equal((await wp("POST", `/wp/v2/${TYPE}/${own.json.id}`, editor(), { status: "publish" })).status, 200);
  });

  it("a custom role, from webx-control's copy, narrows; one webx-control does not have allows nothing", async () => {
    const r = await create(token({ crole: "no-delete" }), `${prefix} no delete`);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal((await wp("DELETE", `/wp/v2/${TYPE}/${r.json.id}?force=true`, token({ crole: "no-delete" }))).status, 403);
    assert.equal((await create(token({ crole: "gone" }), `${prefix} gone`)).status, 403);
  });

  it("an image uploaded for someone is their workspace's; another workspace cannot change it", async () => {
    const up = await wp("POST", "/wp/v2/media", editor(), new Uint8Array(PNG_1X1), SERVICE, {
      "Content-Type": "image/png", "Content-Disposition": `attachment; filename="${prefix}.png"`,
    });
    assert.equal(up.status, 201, JSON.stringify(up.json));
    made.push({ type: "media", id: up.json.id });
    const seen = await wp("GET", `/wp/v2/media/${up.json.id}?context=edit`, editor());
    assert.deepEqual(seen.json?.wtenant, [terms[MAIN]], "stamped with the token's workspace as it was made");
    assert.equal((await wp("POST", `/wp/v2/media/${up.json.id}`, otherEditor(), { caption: "taken" })).status, 403);
    assert.equal((await wp("GET", `/wp/v2/media/${up.json.id}?context=edit`, otherEditor())).status, 403);
    assert.equal((await wp("POST", `/wp/v2/media/${up.json.id}`, editor(), { wtenant: [terms[OTHER]] })).status, 403, "nor moved there");
  });

  it("acting for someone, the service account reaches only the workspace's content and media", async () => {
    assert.equal((await wp("GET", "/wp/v2/users?context=edit", editor())).status, 403, "the user list");
    assert.equal((await wp("GET", "/wp/v2/users/me?context=edit", editor())).status, 403, "who it is");
    assert.equal((await wp("POST", "/wp/v2/wtenant", editor(), { name: `${prefix}`, slug: `${prefix}` })).status, 403, "a new workspace term");
    assert.equal((await wp("POST", "/wp/v2/settings", editor(), { title: "taken" })).status, 403, "the site's settings");
    assert.equal((await wp("GET", "/wp/v2/wtenant?per_page=100", editor())).status, 200, "the workspaces' terms are read");
    // posts keep revisions (timeline events have no such route, and WordPress answers 404 before any plugin sees the call)
    const post = await wp("POST", "/wp/v2/posts", editor(), { title: `${prefix} revisions`, status: "draft", wtenant: [terms[MAIN]] });
    assert.equal(post.status, 201, JSON.stringify(post.json));
    made.push({ type: "posts", id: post.json.id });
    assert.equal((await wp("GET", `/wp/v2/posts/${post.json.id}/revisions`, editor())).status, 403, "an entry's revisions");
    // without a token the account is the scheduler's own, as before (step 10 scopes that)
    assert.equal((await wp("GET", "/wp/v2/users/me?context=edit")).status, 200);
  });

  it("another account's token is ignored: it acts as itself", async () => {
    if (!env("CONFORMANCE_WP_MAIN_APP_PASSWORD")) return;
    // a viewer's token, which WordPress would refuse a write for: the editor's own account writes anyway
    const r = await create(viewer(), `${prefix} the editor's own account`, {}, EDITOR);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    // and an administrator's token for another workspace gives it nothing there
    assert.equal((await create(token({ tid: OTHER, role: "admin", sa: true }), `${prefix} lent`, { wtenant: [terms[OTHER]] }, EDITOR)).status, 403);
  });
});
