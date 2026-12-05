#!/usr/bin/env node
// The old layout, filled in for the migration rehearsal (e2e/migration/rehearse.mjs, phase P0): every kind of data the move to
// webx-control carries, in all four workspaces (dga and pea on Strapi, orst and royalsociety on WordPress), made the way the platform
// makes it today, then an inventory of what Strapi and WordPress hold, in the shape e2e/migration/compare.mjs compares with what
// webx-control holds after the move.
//
//   node e2e/migration/seed-old-state.mjs [--inventory <file.json>] [--only-inventory]
//
//   --inventory <file>   where the inventory goes (default e2e/migration/inventory.json, which git ignores)
//   --only-inventory     make nothing: read what is there and write the inventory
//
// Safe to run again: whatever a run finds already made (by its name, key or e-mail) is not made twice.
//
// How each kind is made:
//  - People. The workspaces' administrators (dga-admin, pea-admin: Strapi's Super Admin role, on their workspace's roster) are
//    added by an operator (Strapi's scheduler, whom Studio takes for unscoped) on Studio's people screen (POST /api/cms/auth/users);
//    everyone else by their workspace's administrator on the same screen, a custom role made on Studio's roles screen
//    (/api/cms/roles) included. dga-admin sets up an authenticator (/api/cms/mfa/start, /confirm), signs in once with a recovery
//    code, and requires a second factor of dga (/api/cms/security). pea-admin saves pea's SSO settings with a client secret
//    (/api/cms/sso); pea-sso@pea.local then signs in through the provider (a stand-in, e2e/support/mock-oidc.mjs, on
//    SEED_OIDC_PORT), which makes their account and sso-credential (Studio's /api/auth/sso/login and callback).
//    What Studio has no screen for is done in Strapi as an operator would, and said so in the notes: the plans raised to
//    enterprise (seats and the assistant, as identity-people.spec.ts does), a Strapi role with no base role ("Viewer"), an account
//    on no roster (outsider-editor@webx.local, which must not reach webx-control), an account switched off (dga-former@dga.local).
//    A person on two rosters (both-editor@webx.local) is added to pea's by the operator, through Studio's workspace record.
//  - Bookkeeping, by each workspace's administrator in Studio (/api/cms/entries and /api/agent/*, with the bodies Studio's screens
//    send): page templates, page versions (named by workspace, as the visual builder names them), a thread, two reviews (one waiting),
//    two releases (one scheduled, one published), the field policies (two, no workspace), the assistant's policy, schedules (two
//    per Strapi workspace, one per WordPress one) and a content audit job, which Studio's worker runs (waited for, else
//    cancelled). The audit log is what these writes leave in Strapi.
//  - Visitors' records, through the public routes the sites use: cookie choices (/api/consent-logs), searches
//    (/api/search-stats/log) and, with their captcha, Strapi's forms (a complaint with an attachment, an application with a résumé,
//    a registration, a contact message) for dga and pea, WordPress's (/webx/v1/...: a complaint and an application with a file
//    each, a contact message) for orst and royalsociety. Two searches that look like personal data (an e-mail address, a 13-digit
//    ID) are made in Strapi's content manager, since the public route drops such queries now: they stand for rows from before.
//  - WordPress, only with WORDPRESS_URL: <t>-admin, -author, -contributor and -subscriber (made by CI) put on their workspace's
//    roster (<t>-editor is on it from Strapi's seed; <t>-outsider stays off), and an application password made for <t>-admin, who
//    signs in to Studio with it and makes that workspace's records as above.
//
// Environment: STRAPI_URL (http://localhost:1337), WEBX_STUDIO_URL (Studio with its old settings; http://localhost:3000),
// STRAPI_SCHEDULER_EMAIL (scheduler@webx.local), STRAPI_SCHEDULER_PASSWORD (required), STRAPI_INTERNAL_SECRET (Strapi's
// WEBX_INTERNAL_SECRET, sent as X-Internal-Secret to its admin routes, as the platform's tools send it), WORDPRESS_URL
// (…/wp-json; without it the WordPress part is skipped), WP_ADMIN_USER and WP_ADMIN_APP_PASSWORD (a WordPress administrator and an
// application password of theirs),
// WEBX_ENCRYPTION_KEY (Studio's: the inventory then gives pea's SSO client secret as saved), WEBX_WP_PII_KEY (WordPress's: the
// names and e-mail addresses of WordPress's forms decrypted), SEED_PEOPLE_PASSWORD (the password of the people made here),
// SEED_OIDC_PORT (9411), SEED_JOB_WAIT_SECONDS (180).
// Studio needs STRAPI_INTERNAL_SECRET, WEBX_ENCRYPTION_KEY, its job worker (AGENT_WORKER_ENABLED other than 0), next dev (an SSO
// provider on localhost is refused otherwise) and, for the WordPress part, WORDPRESS_URL with WORDPRESS_SCHEDULER_USERNAME and
// WORDPRESS_SCHEDULER_APP_PASSWORD.
//
// The inventory (takeInventory below): { version: 1, takenAt, wordpress, tenants: { <key>: { <kind>: [row] } },
// shared: { "field-policy", outsiders }, notes? }. Kinds are webx-control's collection names; a row names its Strapi documentId, or
// a WordPress post's wpId. It holds throwaway test secrets (an authenticator secret, an SSO client secret). A workspace's people,
// with the role each should have in webx-control (`expect`, `why`), follow webx-control/tools/users-map.mjs: the roster's people
// with an account of the workspace's own engine (Strapi's for dga and pea, WordPress's for orst and royalsociety, whose people are
// left out when WordPress is not read, as migrate-users.mjs then does not speak for them); WordPress's service users are not people.
// WORDPRESS_SCHEDULER_USERNAME and WEBX_WP_SERVICE_ACCOUNTS name them as they do for migrate-users.mjs.
//
// Exit code: 0 done, 1 something could not be made or read (said on stderr and in the inventory's notes; the inventory is still
// written), 2 a setting is missing.
import { createDecipheriv, createHash, createHmac } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------------------------------------------- settings
const argv = process.argv.slice(2);
const HERE = dirname(fileURLToPath(import.meta.url));
const at = argv.indexOf("--inventory");
const strayFlags = argv.filter((a) => a.startsWith("--") && a !== "--inventory" && a !== "--only-inventory");
if (strayFlags.length || (at >= 0 && (!argv[at + 1] || argv[at + 1].startsWith("--")))) {
  console.error("usage: node e2e/migration/seed-old-state.mjs [--inventory <file.json>] [--only-inventory]");
  process.exit(2);
}
const INVENTORY_FILE = resolve(at >= 0 ? argv[at + 1] : join(HERE, "inventory.json"));
const ONLY_INVENTORY = argv.includes("--only-inventory");

const env = process.env;
const STRAPI = (env.STRAPI_URL || "http://localhost:1337").replace(/\/+$/, "");
const STUDIO = (env.WEBX_STUDIO_URL || "http://localhost:3000").replace(/\/+$/, "");
const SCHEDULER = { email: env.STRAPI_SCHEDULER_EMAIL || "scheduler@webx.local", password: env.STRAPI_SCHEDULER_PASSWORD || "" };
const SECRET = env.STRAPI_INTERNAL_SECRET ? { "x-internal-secret": env.STRAPI_INTERNAL_SECRET } : {};
const WP = env.WORDPRESS_URL ? { url: env.WORDPRESS_URL.replace(/\/+$/, ""), user: env.WP_ADMIN_USER || "", appPassword: env.WP_ADMIN_APP_PASSWORD || "" } : null;
const PASSWORD = env.SEED_PEOPLE_PASSWORD || "MigSeed#2569a";
const OIDC_PORT = Number(env.SEED_OIDC_PORT || 9411);
const JOB_WAIT_MS = Number(env.SEED_JOB_WAIT_SECONDS || 180) * 1000;
const STUDIO_KEY = env.WEBX_ENCRYPTION_KEY || "";
const WP_PII_KEY = env.WEBX_WP_PII_KEY || "";
if (!SCHEDULER.password) { console.error("STRAPI_SCHEDULER_PASSWORD is required"); process.exit(2); }
if (WP && (!WP.user || !WP.appPassword)) { console.error("WP_ADMIN_USER and WP_ADMIN_APP_PASSWORD are required with WORDPRESS_URL"); process.exit(2); }

const STRAPI_TENANTS = ["dga", "pea"];
const WP_TENANTS = ["orst", "royalsociety"];
const ALL_TENANTS = [...STRAPI_TENANTS, ...WP_TENANTS];
const UID = {
  tenant: "api::tenant.tenant", audit: "api::audit-log.audit-log", template: "api::page-template.page-template",
  version: "api::page-version.page-version", thread: "api::agent-thread.agent-thread", review: "api::review.review",
  release: "api::release.release", menu: "api::menu-item.menu-item", role: "api::custom-role.custom-role",
  policy: "api::field-policy.field-policy", consent: "api::consent-log.consent-log", search: "api::search-stat.search-stat",
  complaint: "api::complaint.complaint", application: "api::application.application", registration: "api::registration.registration",
  contact: "api::contact-message.contact-message", schedule: "api::agent-schedule.agent-schedule", job: "api::agent-job.agent-job",
  mfa: "api::mfa-enrollment.mfa-enrollment", ssoCredential: "api::sso-credential.sso-credential",
};
/** What this seed names its records by, so that a second run finds them. */
const MARK = "Migration seed";
const FORM_MARK = "[mig-seed]";
const OUTSIDER = "outsider-editor@webx.local";
const BOTH = "both-editor@webx.local";
const SSO = { clientId: "webx-studio", clientSecret: "mig-seed-oidc-client-secret-2569", person: "pea-sso@pea.local", issuer: `http://localhost:${OIDC_PORT}` };
const APP_PASSWORD_NAME = "migration-seed";
const TERMINAL = new Set(["done", "failed", "cancelled", "stuck_crash"]);

/** Each Strapi workspace's people; the first is its administrator, whom the operator adds. Their editors come from Strapi's seed. */
const PEOPLE = {
  dga: [
    { email: "dga-admin@dga.local", firstname: "DGA", lastname: "Admin", role: "Super Admin" },
    { email: "dga-author@dga.local", firstname: "DGA", lastname: "Author", role: "Author" },
    { email: "dga-viewer@dga.local", firstname: "DGA", lastname: "Viewer", role: "Viewer" },
    { email: "dga-reviewer@dga.local", firstname: "DGA", lastname: "Reviewer", custom: true },
    { email: "dga-former@dga.local", firstname: "DGA", lastname: "Former", role: "Author", switchOff: true },
    { email: BOTH, firstname: "Both", lastname: "Editor", role: "Editor" },
  ],
  pea: [
    { email: "pea-admin@pea.local", firstname: "PEA", lastname: "Admin", role: "Super Admin" },
    { email: "pea-author@pea.local", firstname: "PEA", lastname: "Author", role: "Author" },
    { email: "pea-viewer@pea.local", firstname: "PEA", lastname: "Viewer", role: "Viewer" },
  ],
};
/** The WordPress people CI makes per workspace (<t>-<what>, e-mail <login>@<t>.local) that this seed puts on the roster. */
const WP_ROSTER = ["admin", "author", "contributor", "subscriber"];
const CUSTOM_ROLES = {
  dga: { name: "Content Reviewer", permissions: { "api::article.article": { view: true, update: true }, "api::page.page": { view: true } } },
  orst: { name: "Proofreader", permissions: { "wp:post": { view: true, update: true }, "wp:page": { view: true } } },
};
const FIELD_POLICIES = [
  { role: "Author", contentType: "api::article.article", hidden: ["views"], readonly: ["slug", "featured"] },
  { role: "Editor", contentType: "api::page.page", hidden: [], readonly: ["slug"] },
];
const SCHEDULES = {
  strapi: [
    { name: `${MARK}: weekly content audit`, recurrence: { freq: "weekly", byWeekday: [1], hour: 6, minute: 30, tz: "Asia/Bangkok" } },
    { name: `${MARK}: monthly content audit`, recurrence: { freq: "monthly", byMonthDay: 15, hour: 7, minute: 0, tz: "Asia/Bangkok" } },
  ],
  wordpress: [
    { name: `${MARK}: weekly content audit`, recurrence: { freq: "weekly", byWeekday: [3], hour: 9, minute: 15, tz: "Asia/Bangkok" } },
  ],
};
/** Searches as visitors make them: some repeated, one finding nothing. */
const SEARCHES = [
  { q: "ภาษีเงินได้", locale: "th", results: 12, times: 3 },
  { q: "E-Service", locale: "en", results: 5, times: 2 },
  { q: "สมัครงาน", locale: "th", results: 3, times: 1 },
  { q: "zzz no such page", locale: "en", results: 0, times: 2 },
  { q: "Opening hours", locale: "en", results: 4, times: 1 },
];
/** Searches that look like personal data: kept from before the public route dropped them, and not to be moved. */
const PERSONAL_SEARCHES = [
  { query: "somchai.jaidee@example.com", locale: "th" },
  { query: "1101700203451", locale: "th" },
];

// ---------------------------------------------------------------------------------------------------------------- helpers
const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lc = (s) => String(s ?? "").trim().toLowerCase();
const enc = encodeURIComponent;
const short = (s, n = 300) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const errOf = (r) => short(typeof r.json?.error === "string" ? r.json.error : r.json?.error?.message ?? r.json?.message ?? r.text);
const qs = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
const byKey = (t) => ({ "filters[tenantKey][$eq]": t });
const byRel = (t) => ({ "filters[tenant][key][$eq]": t });
const idOf = (e) => String(e?.documentId ?? e?.id ?? "");
const titleOf = (e) => {
  const t = e?.title;
  return String((t && typeof t === "object" ? t.raw ?? t.rendered : t) ?? e?.name ?? e?.label ?? e?.slug ?? "").replace(/<[^>]+>/g, "").trim().slice(0, 120);
};

const notes = [];
const failures = [];
const note = (s) => { notes.push(s); log(`  note  ${s}`); };
/** One thing to make or read: its failure is said and recorded, and the run goes on. Returns what fn returns, or undefined. */
async function step(label, fn) {
  try {
    const r = await fn();
    log(`  ok    ${label}${typeof r === "string" && r ? `: ${r}` : ""}`);
    return r === undefined ? true : r;
  } catch (e) {
    const m = short(e?.message ?? e, 700);
    failures.push(`${label}: ${m}`);
    console.error(`  FAIL  ${label}: ${m}`);
    return undefined;
  }
}

/** fetch, never following redirects; a 429 is waited out (Retry-After), a refused connection or a failed read asked again. */
async function http(method, url, { headers = {}, json, form, timeoutMs = 120_000, tries = 5 } = {}) {
  const h = { connection: "close", ...headers };
  let body;
  if (json !== undefined) { h["content-type"] = "application/json"; body = JSON.stringify(json); }
  else if (form !== undefined) body = form;
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { method, headers: h, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const code = e?.cause?.code ?? e?.code ?? e?.name ?? "";
      if (attempt < tries && (code === "ECONNREFUSED" || method === "GET")) { await sleep(2000 * attempt); continue; }
      throw new Error(`${method} ${url}: ${code} ${e?.cause?.message ?? e?.message ?? e}`.trim());
    }
    const text = await res.text();
    if (res.status === 429 && attempt < tries) {
      const wait = Math.min(70, Math.max(2, Number(res.headers.get("retry-after")) || 15 * attempt));
      log(`        (429 from ${new URL(url).pathname}: waiting ${wait} s)`);
      await sleep(wait * 1000 + 300);
      continue;
    }
    let parsed = null;
    if (text) { try { parsed = JSON.parse(text); } catch { /* not JSON */ } }
    return { status: res.status, ok: res.ok, headers: res.headers, text, json: parsed, location: res.headers.get("location") };
  }
}

/** Cookies by host (an SSO sign-in crosses Studio, the provider and Studio again). */
class Jar {
  constructor() { this.byHost = new Map(); }
  take(url, headers) {
    const host = new URL(url).host;
    const jar = this.byHost.get(host) ?? new Map();
    for (const line of headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
      const gone = !value || attrs.some((a) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a) || (/^\s*expires\s*=/i.test(a) && Date.parse(a.slice(a.indexOf("=") + 1)) < Date.now()));
      if (gone) jar.delete(name); else jar.set(name, value);
    }
    this.byHost.set(host, jar);
  }
  header(url) { const jar = this.byHost.get(new URL(url).host); return jar?.size ? [...jar].map(([k, v]) => `${k}=${v}`).join("; ") : undefined; }
  get(url, name) { return this.byHost.get(new URL(url).host)?.get(name); }
}

/** At most `max` calls in any `windowMs`: Strapi takes 60 POSTs a minute to /api/* from one address, and 30 searches. */
function pacer(max, windowMs) {
  const times = [];
  return async () => {
    for (;;) {
      const now = Date.now();
      while (times.length && now - times[0] >= windowMs) times.shift();
      if (times.length < max) { times.push(now); return; }
      await sleep(windowMs - (now - times[0]) + 100);
    }
  };
}
const paceStrapiPost = pacer(45, 60_000);
const paceSearch = pacer(25, 60_000);

/** RFC 6238: SHA-1, 30-second steps, 6 digits, from a base32 secret (what Studio's authenticator setup shows). */
function totp(secret, now = Date.now()) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0;
  const bytes = [];
  for (const ch of String(secret).toUpperCase().replace(/[^A-Z2-7]/g, "")) {
    value = (value << 5) | A.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 0xff); value &= (1 << bits) - 1; }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const h = createHmac("sha1", Buffer.from(bytes)).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, "0");
}
const untilNextStep = () => sleep(30_500 - (Date.now() % 30_000));

/** The same UUID (v4 in form) for the same name, so a cookie choice made again is found. */
function uuidFrom(name) {
  const h = createHash("sha256").update(name).digest();
  h[6] = (h[6] & 0x0f) | 0x40;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Studio's lib/crypto.ts and WordPress's pii-crypto.php alike: AES-256-GCM, base64 iv.ciphertext.tag, a 12-byte IV. */
function decryptGcm(keyB64, payload) {
  const [iv, ct, tag] = String(payload).split(".").map((p) => Buffer.from(p, "base64"));
  const d = createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
}
/** What webx_pii_encrypt() writes, exactly (migrate-wp-forms.mjs's inCipherFormat). */
function inCipherFormat(v) {
  const p = typeof v === "string" ? v.split(".") : [];
  return p.length === 3 && /^[A-Za-z0-9+/]{16}$/.test(p[0]) && /^[A-Za-z0-9+/]+={0,2}$/.test(p[1]) && p[1].length % 4 === 0 && /^[A-Za-z0-9+/]{22}==$/.test(p[2]);
}

/** strapi-cms/src/utils/search-query.ts: what Strapi stores of a search, "" for one that looks like personal data. */
function normaliseQuery(q) {
  const s = String(q ?? "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 100);
  if (!s) return "";
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(s)) return "";
  for (const run of s.match(/\d+(?:[\s-]\d+)*/g) || []) {
    const groups = run.split(/[\s-]/);
    if (groups.join("").length >= 9 && !groups.every((g) => g.length === 4)) return "";
  }
  return s;
}

const thaiDate = () => new Intl.DateTimeFormat("th-TH-u-ca-buddhist", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Bangkok" }).format(new Date());
/** A one-page PDF, for the forms' attachments. */
function tinyPdf(text) {
  const stream = `BT /F1 12 Tf 20 100 Td (${text.replace(/[()\\]/g, "")}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// ---------------------------------------------------------------------------------------------------------------- Strapi
/** Strapi's admin API and content manager, as its scheduler (an operator's credential; what the move's tools read with too). */
class StrapiAdmin {
  async login() {
    const r = await http("POST", `${STRAPI}/admin/login`, { headers: SECRET, json: { email: SCHEDULER.email, password: SCHEDULER.password } });
    if (!r.ok || !r.json?.data?.token) throw new Error(`Strapi's /admin/login as ${SCHEDULER.email}: HTTP ${r.status} ${errOf(r)}`);
    this.token = r.json.data.token;
  }
  async req(method, path, opts = {}) {
    let r;
    for (let i = 0; i < 2; i++) {
      r = await http(method, STRAPI + path, { ...opts, headers: { authorization: `Bearer ${this.token}`, ...SECRET, ...(opts.headers || {}) } });
      if (r.status !== 401) break;
      await this.login();
    }
    return r;
  }
  async must(method, path, opts = {}, what) {
    const r = await this.req(method, path, opts);
    if (!r.ok) throw new Error(`${what ?? `Strapi ${method} ${path.split("?")[0]}`}: HTTP ${r.status} ${errOf(r)}`);
    return r.json;
  }
  cm(uid, rest = "") { return `/content-manager/collection-types/${uid}${rest}`; }
  /** Every row of a type (the content manager's list: the draft of a type with drafts), a page at a time. */
  async rows(uid, query = {}) {
    const out = [];
    for (let page = 1; page < 1000; page++) {
      const j = await this.must("GET", this.cm(uid, `?${qs({ page, pageSize: 100, sort: "id:asc", ...query })}`));
      const rows = j?.results ?? j?.data ?? [];
      out.push(...rows);
      if (page >= (j?.pagination?.pageCount ?? 1) || !rows.length) break;
    }
    return out;
  }
  async count(uid, query = {}) {
    const j = await this.must("GET", this.cm(uid, `?${qs({ page: 1, pageSize: 1, ...query })}`));
    return j?.pagination?.total ?? (j?.results ?? []).length;
  }
  async get(uid, documentId) { const j = await this.must("GET", this.cm(uid, `/${documentId}`)); return j?.data ?? j; }
  async create(uid, data) { const j = await this.must("POST", this.cm(uid), { json: data }); return j?.data ?? j; }
  async update(uid, documentId, data) { const j = await this.must("PUT", this.cm(uid, `/${documentId}`), { json: data }); return j?.data ?? j; }
  async users() {
    const out = [];
    for (let page = 1; page < 100; page++) {
      const j = await this.must("GET", `/admin/users?${qs({ page, pageSize: 100 })}`);
      const rows = j?.data?.results ?? [];
      out.push(...rows);
      if (page >= (j?.data?.pagination?.pageCount ?? 1) || !rows.length) break;
    }
    return out;
  }
  async roles() { return (await this.must("GET", "/admin/roles"))?.data ?? []; }
}
const strapi = new StrapiAdmin();
const readTenants = async () => new Map((await strapi.rows(UID.tenant)).map((t) => [t.key, t]));
const readUsers = async () => new Map((await strapi.users()).map((u) => [lc(u.email), u]));

// ---------------------------------------------------------------------------------------------------------------- Studio
/** Someone signed in to Studio: its cookies, and how to sign in again when the session ends. */
class Session {
  constructor(label, creds) { this.label = label; this.creds = creds; this.jar = new Jar(); }
  async req(method, path, { json, form } = {}) {
    const url = STUDIO + path;
    const cookie = this.jar.header(url);
    const r = await http(method, url, { json, form, headers: { accept: "application/json", ...(cookie ? { cookie } : {}) } });
    this.jar.take(url, r.headers);
    return r;
  }
  async call(method, path, opts = {}, what) {
    let r = await this.req(method, path, opts);
    if (r.status === 401 && this.creds && !path.startsWith("/api/auth/")) { await signIn(this); r = await this.req(method, path, opts); }
    if (!r.ok) throw new Error(`${what ?? `Studio ${method} ${path.split("?")[0]}`} as ${this.label}: HTTP ${r.status} ${errOf(r)}`);
    return r.json;
  }
}
/** Studio's sign-in form: a password (a WordPress application password with engine "wordpress"), then a code when it asks. */
async function signIn(s) {
  const { email, password, engine, totpSecret, recoveryCode } = s.creds;
  let r;
  for (let i = 1; ; i++) {
    r = await s.req("POST", "/api/auth/login", { json: { email, password, ...(engine ? { engine } : {}) } });
    // 503: Studio could not ask Strapi whether the person has a second factor, "please try again shortly", as its sign-in page does
    if (r.status !== 503 || i >= 4) break;
    await sleep(5000 * i);
  }
  if (r.status !== 200) throw new Error(`Studio's sign-in as ${email}: HTTP ${r.status} ${errOf(r)}`);
  if (!r.json?.mfaRequired) return s;
  if (recoveryCode) {
    const v = await s.req("POST", "/api/auth/mfa/verify-login", { json: { code: recoveryCode } });
    if (!v.ok) throw new Error(`Studio refused ${email}'s recovery code: HTTP ${v.status} ${errOf(v)}`);
    return s;
  }
  const secret = typeof totpSecret === "function" ? await totpSecret() : totpSecret;
  if (!secret) throw new Error(`Studio asks ${email} for a second factor, and no authenticator secret is known`);
  for (let i = 0; ; i++) {
    const v = await s.req("POST", "/api/auth/mfa/verify-login", { json: { code: totp(secret) } });
    if (v.ok) return s;
    if (i >= 1) throw new Error(`Studio refused ${email}'s authenticator code: HTTP ${v.status} ${errOf(v)}`);
    await untilNextStep();
  }
}
async function studio(label, creds) { const s = new Session(label, creds); await signIn(s); return s; }

/** Studio keeps the workspace list for 30 seconds: a plan or roster changed in Strapi reaches its checks only after that. */
const STALE = /seat|plan|upgrade|turned off|is off|not enabled|paid|cannot be read/i;
async function untilFresh(fn, ms = 45_000) {
  const until = Date.now() + ms;
  for (;;) {
    try { return await fn(); } catch (e) {
      if (!STALE.test(String(e?.message)) || Date.now() > until) throw e;
      await sleep(5000);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------- WordPress
class WordPress {
  constructor() { this.auth = `Basic ${Buffer.from(`${WP.user}:${WP.appPassword}`).toString("base64")}`; }
  req(method, path, opts = {}) { return http(method, WP.url + path, { ...opts, headers: { authorization: this.auth, ...(opts.headers || {}) } }); }
  async must(method, path, opts = {}, what) {
    const r = await this.req(method, path, opts);
    if (!r.ok) throw new Error(`${what ?? `WordPress ${method} ${path.split("?")[0]}`}: HTTP ${r.status} ${errOf(r)}`);
    return r;
  }
  async all(path) {
    const out = [];
    for (let page = 1; page < 500; page++) {
      const r = await this.must("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const rows = Array.isArray(r.json) ? r.json : [];
      out.push(...rows);
      if (page >= Number(r.headers.get("x-wp-totalpages") || 1) || !rows.length) break;
    }
    return out;
  }
  /** Every account, with its e-mail and roles, in migrate-users.mjs's order (so that of two with one e-mail, the same is taken). */
  users() { return this.all("/wp/v2/users?context=edit&orderby=id&order=asc"); }
  async termId(slug) { return (await this.all("/wp/v2/wtenant")).find((t) => t.slug === slug)?.id ?? null; }
  /** A form's posts (any status, as stored), with ACF's fields. */
  posts(restBase) { return this.all(`/wp/v2/${restBase}?context=edit&status=any&orderby=id&order=asc&acf_format=light`); }
}

// ---------------------------------------------------------------------------------------------------------------- the run's state
const ctx = {
  tenants: new Map(), // key -> Strapi's tenant row
  users: new Map(), // e-mail -> Strapi admin user
  op: null, // the operator's Studio session
  sessions: {}, // workspace -> its administrator's Studio session
  jobs: [], // jobs to wait for: { key, id, title, session }
  totp: new Map(), // e-mail -> the authenticator secret Studio showed this run
  rosterChangedAt: 0,
  wp: WP ? new WordPress() : null,
  wpUsers: null, // WordPress's accounts, when it was read
  wpRan: false,
};

/** An authenticator secret for a second sign-in: the one Studio showed this run, Strapi's record, or the last inventory's. */
async function knownTotpSecret(email) {
  if (ctx.totp.has(lc(email))) return ctx.totp.get(lc(email));
  const row = (await strapi.rows(UID.mfa, { "filters[adminEmail][$eqi]": email }))[0];
  if (row?.secret) return row.secret;
  try {
    const prev = JSON.parse(readFileSync(INVENTORY_FILE, "utf8"));
    for (const t of Object.values(prev.tenants ?? {})) for (const m of t.mfa ?? []) if (lc(m.email) === lc(email) && m.secretForTest) return m.secretForTest;
  } catch { /* no earlier inventory */ }
  return null;
}

/** Puts e-mail addresses on a workspace's roster through Studio's record of the workspace, as an operator (unscoped). */
async function ensureRoster(key, emails) {
  const t = (await readTenants()).get(key);
  if (!t) throw new Error(`Strapi has no workspace ${key}`);
  const have = new Set((t.adminEmails || []).map(lc));
  const add = [...new Set(emails.map(lc))].filter((e) => e && !have.has(e));
  if (!add.length) return "already on the roster";
  if (!ctx.op) throw new Error("the operator is not signed in to Studio");
  await ctx.op.call("PUT", `/api/cms/entries/${enc(UID.tenant)}/${t.documentId}`, { json: { adminEmails: [...(t.adminEmails || []), ...add] } }, "the workspace's roster");
  ctx.rosterChangedAt = Date.now();
  return `added ${add.join(", ")}`;
}
/** Waits until Studio's workspace list has been read again since the last roster change. */
async function rosterSettled() {
  const wait = ctx.rosterChangedAt + 31_000 - Date.now();
  if (wait > 0) { log(`        (Studio reads the rosters again within 30 s: waiting ${Math.ceil(wait / 1000)} s)`); await sleep(wait); }
}

// ---------------------------------------------------------------------------------------------------------------- seeding
async function strapiAsOperator() {
  log("\n== In Strapi, as an operator (what Studio has no screen for)");
  await step("plans raised to enterprise where lower (seats and the assistant; Strapi's content manager, as identity-people.spec.ts does)", async () => {
    const changed = [];
    for (const key of ALL_TENANTS) {
      const t = ctx.tenants.get(key);
      if (!t || t.plan === "enterprise") continue;
      await strapi.update(UID.tenant, t.documentId, { plan: "enterprise" });
      changed.push(`${key} ${t.plan || "none (free)"} -> enterprise`);
    }
    return changed.join(", ") || "all already enterprise";
  });
  await step('a Strapi role with no base role in webx-control, "Viewer" (Strapi\'s admin API, POST /admin/roles)', async () => {
    if ((await strapi.roles()).some((r) => r.name === "Viewer")) return "already there";
    await strapi.must("POST", "/admin/roles", { json: { name: "Viewer", description: "Reads content (made by the migration seed)" } });
    return "made";
  });
  await step(`${OUTSIDER}: an Editor account on no workspace's roster (Strapi's admin API: Studio puts everyone it adds on a roster)`, async () => {
    if (ctx.users.has(OUTSIDER)) return "already there";
    const editor = (await strapi.roles()).find((r) => r.code === "strapi-editor");
    if (!editor) throw new Error("Strapi has no Editor role");
    const u = (await strapi.must("POST", "/admin/users", { json: { email: OUTSIDER, firstname: "Outside", lastname: "Editor", roles: [editor.id] } }))?.data;
    await strapi.must("PUT", `/admin/users/${u.id}`, { json: { password: PASSWORD, isActive: true } });
    return "made";
  });
}

async function operatorInStudio() {
  log("\n== In Studio, as the operator");
  ctx.op = await step(`the operator (${SCHEDULER.email}, a Super Admin on no roster: unscoped) signs in to Studio`, () => studio("the operator", { email: SCHEDULER.email, password: SCHEDULER.password }));
  if (!ctx.op) { ctx.op = null; return; }
  for (const key of STRAPI_TENANTS) {
    if (!ctx.tenants.has(key)) continue;
    const admin = PEOPLE[key][0];
    await step(`${key}: ${admin.email} (Super Admin) added to ${key} on Studio's people screen`, async () => {
      if (ctx.users.has(admin.email)) return `already there; ${await ensureRoster(key, [admin.email])}`;
      const roles = await ctx.op.call("GET", `/api/cms/auth/roles?tenant=${key}`);
      const sa = (roles || []).find((r) => r.name === "Super Admin");
      if (!sa) throw new Error("Studio offers the operator no Super Admin role");
      await untilFresh(() => ctx.op.call("POST", `/api/cms/auth/users?tenant=${key}`, { json: { email: admin.email, firstname: admin.firstname, lastname: admin.lastname, roleId: sa.id, password: PASSWORD } }));
      return "added";
    });
  }
  if (!WP) return;
  await step("WordPress: its people (GET /wp/v2/users)", async () => { ctx.wpUsers = await ctx.wp.users(); return `${ctx.wpUsers.length} account(s)`; });
  if (!ctx.wpUsers) return;
  for (const key of WP_TENANTS) {
    if (!ctx.tenants.has(key)) continue;
    await step(`${key}: ${WP_ROSTER.map((w) => `${key}-${w}`).join(", ")} put on ${key}'s roster (Studio's workspace record, as the operator)`, async () => {
      const emails = [];
      for (const w of WP_ROSTER) {
        const u = ctx.wpUsers.find((x) => lc(x.username) === `${key}-${w}`);
        if (u?.email) emails.push(u.email); else note(`WordPress has no ${key}-${w}: not put on ${key}'s roster`);
      }
      return ensureRoster(key, emails);
    });
  }
}

/** A workspace's administrator signed in to Studio, or null (said why). */
async function adminSession(key, label, creds) {
  const s = await step(`${key}: ${label} signs in to Studio`, () => studio(label, creds));
  if (!s) { note(`${key}: nothing more made in this workspace through Studio: ${label} could not sign in`); return null; }
  ctx.sessions[key] = s;
  return s;
}

async function strapiWorkspace(key) {
  if (!ctx.tenants.has(key)) return;
  const admin = PEOPLE[key][0];
  log(`\n== ${key}: its administrator ${admin.email} in Studio`);
  const S = await adminSession(key, admin.email, { email: admin.email, password: PASSWORD, totpSecret: () => knownTotpSecret(admin.email) });
  if (!S) return;

  if (key === "dga") {
    await step("dga: dga-admin sets up an authenticator (Studio's /api/cms/mfa/start and /confirm), then signs in once with a recovery code", async () => {
      const status = await S.call("GET", "/api/cms/mfa/status");
      if (status?.enabled) return "already set up";
      const started = await S.call("POST", "/api/cms/mfa/start", { json: {} });
      const secret = started?.secret ?? new URL(started.otpauthUri).searchParams.get("secret");
      let confirmed = null;
      for (let i = 0; !confirmed; i++) {
        const r = await S.req("POST", "/api/cms/mfa/confirm", { json: { code: totp(secret) } });
        if (r.ok) confirmed = r.json;
        else if (i >= 1) throw new Error(`confirming: HTTP ${r.status} ${errOf(r)}`);
        else await untilNextStep();
      }
      ctx.totp.set(lc(admin.email), secret);
      const codes = confirmed?.recoveryCodes ?? [];
      if (!codes.length) return "set up; Studio showed no recovery codes";
      await studio(`${admin.email} (recovery code)`, { email: admin.email, password: PASSWORD, recoveryCode: codes[0] });
      return `set up; ${codes.length} recovery codes shown, one used to sign in`;
    });
    await step("dga: a second factor required in dga (Studio's /api/cms/security: 14 days' grace from now)", async () => {
      const s = await S.call("GET", "/api/cms/security");
      if (s?.mfaRequired) return `already required (since ${s.mfaRequiredAt})`;
      await S.call("PUT", "/api/cms/security", { json: { mfaRequired: true } });
      return "required";
    });
  }

  const roleKey = CUSTOM_ROLES[key] ? await step(`${key}: custom role "${CUSTOM_ROLES[key].name}" (Studio's roles screen, /api/cms/roles)`, () => ensureCustomRole(S, key)) : null;

  ctx.users = await readUsers();
  for (const p of PEOPLE[key].slice(1)) {
    await step(`${key}: ${p.email} (${p.custom ? `custom role ${typeof roleKey === "string" ? roleKey : CUSTOM_ROLES[key].name}` : p.role}) added by ${admin.email} on Studio's people screen`, async () => {
      if (ctx.users.has(p.email)) return "already there";
      let roleId;
      if (p.custom) {
        if (typeof roleKey !== "string") throw new Error("the custom role could not be made");
        roleId = `custom:${roleKey}`;
      } else {
        const roles = await S.call("GET", `/api/cms/auth/roles?tenant=${key}`);
        roleId = (roles || []).find((r) => r.name === p.role)?.id;
        if (roleId === undefined) throw new Error(`Studio offers ${admin.email} no role named ${p.role}`);
      }
      await untilFresh(() => S.call("POST", `/api/cms/auth/users?tenant=${key}`, { json: { email: p.email, firstname: p.firstname, lastname: p.lastname, roleId, password: PASSWORD } }));
      return "added";
    });
  }
  for (const p of PEOPLE[key].filter((x) => x.switchOff)) {
    await step(`${key}: ${p.email} switched off (Strapi's admin API, PUT /admin/users/:id: Studio has no such switch)`, async () => {
      const u = (await readUsers()).get(p.email);
      if (!u) throw new Error("no such account");
      if (u.isActive === false) return "already off";
      await strapi.must("PUT", `/admin/users/${u.id}`, { json: { isActive: false } });
      return "off";
    });
  }

  if (key === "dga") {
    await step("field policies (two, no workspace) by dga-admin on Studio's field access screen", async () => {
      const made = [];
      for (const fp of FIELD_POLICIES) {
        if ((await strapi.rows(UID.policy, { "filters[role][$eq]": fp.role, "filters[contentType][$eq]": fp.contentType })).length) continue;
        await S.call("POST", `/api/cms/entries/${enc(UID.policy)}`, { json: fp });
        made.push(`${fp.role} on ${fp.contentType}`);
      }
      return made.length ? `made ${made.join(", ")}` : "already there";
    });
  }
  if (key === "pea") {
    await step(`pea: SSO settings with a client secret (Studio's /api/cms/sso; the provider, a stand-in, at ${SSO.issuer})`, async () => {
      const cur = await S.call("GET", "/api/cms/sso?tenant=pea");
      if (cur?.enabled && cur.issuerUrl === SSO.issuer && cur.clientId === SSO.clientId && cur.hasSecret) return "already saved";
      await S.call("PUT", "/api/cms/sso?tenant=pea", { json: { enabled: true, issuerUrl: SSO.issuer, clientId: SSO.clientId, clientSecret: SSO.clientSecret } });
      return "saved";
    });
  }
  await workspaceRecords(key, S, admin.email, { uids: ["api::page.page", "api::article.article"], dialect: "gov-portal", schedules: SCHEDULES.strapi });
}

async function ensureCustomRole(S, key) {
  const def = CUSTOM_ROLES[key];
  const found = (await S.call("GET", `/api/cms/roles?tenant=${key}`) || []).find((r) => r.name === def.name);
  if (found) return found.roleKey;
  const made = await S.call("POST", `/api/cms/roles?tenant=${key}`, { json: { name: def.name, permissions: def.permissions } });
  if (made?.roleKey) return made.roleKey;
  const again = (await S.call("GET", `/api/cms/roles?tenant=${key}`) || []).find((r) => r.name === def.name);
  if (!again) throw new Error("made, but not listed");
  return again.roleKey;
}

/** Published entries of the first type that has some (the oldest first, so that every run picks the same), as the workspace's
 * administrator sees them in Studio. */
async function contentFor(S, uids) {
  for (const uid of uids) {
    const r = await S.req("GET", `/api/cms/entries/${enc(uid)}?pageSize=5&status=published&sort=${enc("createdAt:asc")}`);
    const rows = (r.ok ? r.json?.data ?? [] : []).filter((e) => idOf(e));
    if (rows.length) return rows.map((e) => ({ uid, id: idOf(e), title: titleOf(e) || idOf(e) }));
  }
  return null;
}

/** The assistant's policy, the bookkeeping, the schedules and a job, made by the workspace's administrator in Studio. */
async function workspaceRecords(key, S, adminEmail, { uids, dialect, schedules }) {
  const content = await step(`${key}: published content for the records to point at (${uids.join(", ")})`, async () => {
    const c = await contentFor(S, uids);
    if (!c) throw new Error(`Studio lists no published ${uids.join(" or ")} in ${key}`);
    return c;
  });
  const first = content?.[0], second = content?.[1] ?? content?.[0];
  const item = (e) => ({ contentType: e.uid, documentRef: e.id, title: e.title });
  const now = () => new Date().toISOString();
  const entries = `/api/cms/entries`;

  await step(`${key}: the assistant on (read, background jobs, schedules; Studio's /api/agent/policy)`, async () => {
    const p = await S.call("GET", `/api/agent/policy?tenant=${key}`);
    if (p?.level && p.level !== "off" && p.background && p.schedules) return `already on (${p.level})`;
    const body = { ...(p || {}), level: p?.level && p.level !== "off" ? p.level : "read", background: true, schedules: true };
    await untilFresh(() => S.call("PUT", `/api/agent/policy?tenant=${key}`, { json: body }));
    return `on (${body.level})`;
  });

  await step(`${key}: two page templates (Studio's visual builder: "save as template")`, async () => {
    const blocks = dialect === "gov-portal"
      ? [{ __component: "block.hero", heading: `${MARK} (${key})`, subheading: "A page template kept through the move", align: "left" },
        { __component: "block.richtext", body: "<p>Made by e2e/migration/seed-old-state.mjs.</p>" }]
      : [{ __component: "notice", title: `${MARK} (${key})`, body: "A page template kept through the move." }];
    const made = [];
    for (const tpl of [
      { key: `mig-seed-${key}-landing`, name: `${MARK}: landing page (${key})`, description: "A landing page", dialect, blocks },
      { key: `mig-seed-${key}-notice`, name: `${MARK}: notice page (${key})`, description: "A notice page", dialect, blocks: blocks.slice(-1) },
    ]) {
      if ((await strapi.rows(UID.template, { "filters[key][$eq]": tpl.key })).length) continue;
      await S.call("POST", `${entries}/${enc(UID.template)}`, { json: tpl });
      made.push(tpl.key);
    }
    return made.length ? `made ${made.join(", ")}` : "already there";
  });

  if (first) {
    await step(`${key}: three page versions of "${first.title}" (Studio's visual builder: "save version")`, async () => {
      const made = [];
      for (let i = 1; i <= 3; i++) {
        const label = `${MARK} v${i}`;
        if ((await strapi.rows(UID.version, { ...byKey(key), "filters[label][$eq]": label })).length) continue;
        // VisualBuilder.tsx's saveVersion body: Studio does not stamp a page version's workspace, the builder sends it
        await S.call("POST", `${entries}/${enc(UID.version)}`, { json: { documentRef: first.id, contentType: first.uid, tenantKey: key, label, data: { title: `${first.title} (${label})`, blocks: [] } } });
        made.push(label);
      }
      return made.length ? `made ${made.join(", ")}` : "already there";
    });
  }

  await step(`${key}: a thread with the assistant (Studio's /api/agent/threads)`, async () => {
    const title = `${MARK}: notes for the move (${key})`;
    if ((await strapi.rows(UID.thread, { ...byKey(key), "filters[title][$eq]": title })).length) return "already there";
    await S.call("POST", "/api/agent/threads", { json: { tenantKey: key, title, context: { seed: "migration" } } });
    return "made";
  });

  if (first) {
    await step(`${key}: two reviews (one waiting, one approved: Studio's "send for review" and review board)`, async () => {
      const done = [];
      for (const [title, stage] of [[`${MARK}: review waiting (${key})`, "in_review"], [`${MARK}: review approved (${key})`, "approved"]]) {
        let row = (await strapi.rows(UID.review, { ...byRel(key), "filters[title][$eq]": title }))[0];
        if (!row) {
          row = await S.call("POST", `${entries}/${enc(UID.review)}`, { json: { documentRef: first.id, contentType: first.uid, title, stage: "in_review", requestedBy: adminEmail, history: [{ from: "draft", to: "in_review", by: adminEmail, at: now() }] } });
          done.push(`made "${title}"`);
        }
        if (stage === "approved" && row.stage !== "approved") {
          await S.call("PUT", `${entries}/${enc(UID.review)}/${idOf(row)}`, { json: { stage: "approved", history: [...(Array.isArray(row.history) ? row.history : []), { from: row.stage || "in_review", to: "approved", by: adminEmail, at: now() }] } });
          done.push("approved one");
        }
      }
      return done.join(", ") || "already there";
    });
    await step(`${key}: two releases (one scheduled a month ahead, one published: Studio's releases screen)`, async () => {
      const done = [];
      const findRelease = async (name) => (await strapi.rows(UID.release, { ...byRel(key), "filters[name][$eq]": name }))[0];
      const scheduledName = `${MARK}: scheduled release (${key})`, publishedName = `${MARK}: published release (${key})`;
      let r1 = await findRelease(scheduledName);
      if (!r1) { r1 = await S.call("POST", `${entries}/${enc(UID.release)}`, { json: { name: scheduledName, state: "draft", items: [item(second)] } }); done.push("made the scheduled one"); }
      if (r1.state !== "scheduled") {
        const when = new Date(Date.now() + 30 * 86_400_000);
        when.setUTCMinutes(0, 0, 0);
        await S.call("PUT", `${entries}/${enc(UID.release)}/${idOf(r1)}`, { json: { state: "scheduled", scheduledAt: when.toISOString() } });
        done.push(`scheduled for ${when.toISOString()}`);
      }
      let r2 = await findRelease(publishedName);
      if (!r2) { r2 = await S.call("POST", `${entries}/${enc(UID.release)}`, { json: { name: publishedName, state: "draft", items: [item(first)] } }); done.push("made the published one"); }
      if (r2.state !== "done" && r2.state !== "failed") {
        // as Releases.tsx publishNow: each item published, then the release marked done (or failed, saying which items failed)
        const failedItems = [];
        for (const it of Array.isArray(r2.items) ? r2.items : []) {
          const p = await S.req("POST", `${entries}/${enc(it.contentType)}/${enc(it.documentRef)}/publish`, { json: {} });
          if (!p.ok) failedItems.push(`${it.title || it.documentRef}: HTTP ${p.status} ${errOf(p)}`);
        }
        if (failedItems.length) {
          await S.call("PUT", `${entries}/${enc(UID.release)}/${idOf(r2)}`, { json: { state: "failed", note: `${failedItems.length} item(s) failed to publish:\n${failedItems.join("\n")}` } });
          note(`${key}: the published release's item did not publish, so the release is "failed": ${failedItems.join("; ")}`);
          done.push("publishing it failed");
        } else {
          await S.call("PUT", `${entries}/${enc(UID.release)}/${idOf(r2)}`, { json: { state: "done", publishedAt: now() } });
          done.push("published");
        }
      }
      return done.join(", ") || "already there";
    });
  }

  if (!first) return;
  await step(`${key}: ${schedules.length} schedule(s) of a content audit (Studio's /api/agent/schedules)`, async () => {
    const made = [];
    for (const s of schedules) {
      const name = `${s.name} (${key})`;
      if ((await strapi.rows(UID.schedule, { ...byKey(key), "filters[name][$eq]": name })).length) continue;
      await untilFresh(() => S.call("POST", "/api/agent/schedules", { json: { name, template: "audit_all", params: { contentTypes: [first.uid], max: 20 }, recurrence: s.recurrence, lang: "th" } }));
      made.push(s.recurrence.freq);
    }
    return made.length ? `made ${made.join(", ")}` : "already there";
  });
  await step(`${key}: a content audit job (Studio's /api/agent/jobs; its worker runs it)`, async () => {
    const title = `${MARK}: content audit (${key})`;
    let row = (await strapi.rows(UID.job, { ...byKey(key), "filters[title][$eq]": title }))[0];
    let made = false;
    if (!row) { row = await untilFresh(() => S.call("POST", "/api/agent/jobs", { json: { title, template: "audit_all", params: { contentTypes: [first.uid], max: 3 }, lang: "en" } })); made = true; }
    const id = idOf(row);
    if (TERMINAL.has(row.runState)) return `already ${row.runState}`;
    ctx.jobs.push({ key, id, title, session: S });
    return `${made ? "made" : "found"}, ${row.runState || "queued"} (${id})`;
  });
}

/** pea-sso@pea.local signs in through pea's provider: Studio makes their account (Editor), sso-credential and roster place. */
async function ssoPerson() {
  if (!ctx.tenants.has("pea")) return;
  log("\n== pea: someone signs in through the workspace's SSO provider");
  await step(`pea: ${SSO.person} signs in through the provider (Studio's /api/auth/sso/login, the stand-in at ${SSO.issuer}, Studio's callback)`, async () => {
    const creds = await strapi.rows(UID.ssoCredential, { "filters[adminEmail][$eqi]": SSO.person });
    const pea = (await readTenants()).get("pea");
    if (creds.length && (pea.adminEmails || []).map(lc).includes(SSO.person)) return "already did (an sso-credential, a place on pea's roster)";
    const { startMockOidc } = await import("../support/mock-oidc.mjs");
    const idp = await startMockOidc({ port: OIDC_PORT, host: "localhost", clientId: SSO.clientId, clientSecret: SSO.clientSecret, users: [{ email: SSO.person }] });
    try {
      idp.setNext(SSO.person);
      const jar = new Jar();
      const hops = [];
      let url = `${STUDIO}/api/auth/sso/login?tenant=pea`;
      for (let i = 0; i < 12; i++) {
        const cookie = jar.header(url);
        const r = await http("GET", url, { headers: cookie ? { cookie } : {} });
        jar.take(url, r.headers);
        hops.push(`${new URL(url).host}${new URL(url).pathname} ${r.status}`);
        if (r.status >= 300 && r.status < 400 && r.location) { url = new URL(r.location, url).toString(); continue; }
        break;
      }
      const ended = new URL(url);
      if (ended.searchParams.get("error") || !jar.get(STUDIO, "webx_session")) throw new Error(`no Studio session at the end: ${hops.join(" -> ")} (ended at ${ended.pathname}${ended.search})`);
      return `signed in (${hops.length} hops)`;
    } finally {
      await Promise.race([idp.stop(), sleep(3000)]);
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------- visitors
async function strapiCaptcha() {
  const r = await http("GET", `${STRAPI}/api/captcha`);
  const [a, b] = String(r.json?.data?.question ?? "").match(/\d+/g)?.map(Number) ?? [];
  if (!r.ok || !r.json?.data?.id || !Number.isFinite(a + b)) throw new Error(`Strapi's /api/captcha: HTTP ${r.status} ${errOf(r)}`);
  return { id: r.json.data.id, answer: String(a + b) };
}
async function strapiPost(path, opts, what) {
  await paceStrapiPost();
  const r = await http("POST", STRAPI + path, opts);
  if (!r.ok) throw new Error(`${what}: HTTP ${r.status} ${errOf(r)}`);
  return r;
}
/** A row of a type with a tenant relation, made in the content manager, filed under the workspace (relation formats vary). */
async function createWithTenant(uid, data, key) {
  const t = ctx.tenants.get(key);
  const row = await strapi.create(uid, { ...data, tenant: { connect: [{ id: t.id }] } });
  const filed = async () => (await strapi.count(uid, { ...byRel(key), "filters[documentId][$eq]": row.documentId })) > 0;
  if (await filed()) return row;
  for (const tenant of [t.id, { connect: [{ documentId: t.documentId }] }, t.documentId]) {
    await strapi.update(uid, row.documentId, { tenant }).catch(() => null);
    if (await filed()) return row;
  }
  throw new Error(`made ${row.documentId}, but it could not be filed under ${key}`);
}

function consentChoices(key) {
  const base = key === "dga" ? "" : `/${key}`;
  return [
    { action: "accept_all", categories: { necessary: true, analytics: true, marketing: true }, language: "th", path: base || "/" },
    { action: "reject", categories: { necessary: true, analytics: false, marketing: false }, language: "th", path: `${base}/news` },
    { action: "custom", categories: { necessary: true, analytics: true, marketing: false }, language: "en", path: `/en${base}/services` },
    { action: "accept_all", categories: { necessary: true, analytics: true, marketing: true }, language: "en", path: `/en${base || "/"}` },
    { action: "custom", categories: { necessary: true, analytics: false, marketing: true }, language: "th", path: `${base}/contact` },
  ].map((c, i) => ({ ...c, consentId: uuidFrom(`mig-seed consent ${key} ${i + 1}`) }));
}

async function visitors(key) {
  if (!ctx.tenants.has(key)) return;
  await step(`${key}: five cookie choices (accept, reject, custom; POST /api/consent-logs, as the sites' cookie banner)`, async () => {
    const have = new Set((await strapi.rows(UID.consent, byRel(key))).map((r) => r.consentId));
    let made = 0;
    for (const c of consentChoices(key)) {
      if (have.has(c.consentId)) continue;
      await strapiPost(`/api/consent-logs?tenant=${key}`, { json: { data: { ...c, userAgent: "Mozilla/5.0 (migration seed)" } } }, "POST /api/consent-logs");
      made++;
    }
    return made ? `made ${made}` : "already there";
  });
  await step(`${key}: searches (${SEARCHES.length} queries, ${SEARCHES.reduce((n, s) => n + s.times, 0)} in all, one finding nothing; POST /api/search-stats/log, as the sites' search)`, async () => {
    let made = 0;
    for (const s of SEARCHES) {
      const query = normaliseQuery(s.q);
      const row = (await strapi.rows(UID.search, { ...byRel(key), "filters[query][$eq]": query, "filters[locale][$eq]": s.locale }))[0];
      for (let n = row?.count ?? 0; n < s.times; n++) {
        await paceSearch();
        await strapiPost(`/api/search-stats/log?tenant=${key}`, { json: { q: s.q, locale: s.locale, results: s.results } }, "POST /api/search-stats/log");
        made++;
      }
    }
    return made ? `made ${made}` : "already there";
  });
  await step(`${key}: two searches that look like personal data (an e-mail address, a 13-digit ID), in Strapi's content manager`, async () => {
    let made = 0;
    for (const p of PERSONAL_SEARCHES) {
      if ((await strapi.rows(UID.search, { ...byRel(key), "filters[query][$eq]": p.query, "filters[locale][$eq]": p.locale })).length) continue;
      await createWithTenant(UID.search, { query: p.query, locale: p.locale, count: 1, results: 0, zeroCount: 1, lastAt: new Date().toISOString() }, key);
      made++;
    }
    return made ? `made ${made}` : "already there";
  });
}

async function strapiForms(key) {
  if (!ctx.tenants.has(key)) return;
  const T = key.toUpperCase();
  await step(`${key}: a complaint with an attachment (POST /api/complaints/submit, multipart, with the captcha)`, async () => {
    const subject = `${FORM_MARK} ${key}: เว็บไซต์แสดงผลไม่ครบ`;
    const have = await strapi.rows(UID.complaint, { ...byRel(key), "filters[subject][$eq]": subject });
    if (have.length) return `already there (${have[0].ref})`;
    const c = await strapiCaptcha();
    const fd = new FormData();
    fd.append("data", JSON.stringify({ type: "ปัญหาระบบ/เว็บไซต์/แอป", subject, detail: `หน้าบริการบางหน้าแสดงผลไม่ครบ (migration seed, ${key})`, anonymous: false, name: `สมหญิง ทดสอบ ${T}`, email: `complainant.${key}@example.com`, phone: "0812345678", date: thaiDate() }));
    fd.append("files.attachment", new Blob([tinyPdf(`Migration seed: complaint evidence (${key})`)], { type: "application/pdf" }), `complaint-evidence-${key}.pdf`);
    fd.append("captchaId", c.id);
    fd.append("captchaAnswer", c.answer);
    const r = await strapiPost(`/api/complaints/submit?tenant=${key}`, { form: fd }, "POST /api/complaints/submit");
    return `ref ${r.json?.data?.ref}`;
  });
  await step(`${key}: an application with a résumé (POST /api/applications/submit, multipart, with the captcha)`, async () => {
    const position = `${FORM_MARK} ${key}: นักวิเคราะห์ระบบ`;
    const have = await strapi.rows(UID.application, { ...byRel(key), "filters[position][$eq]": position });
    if (have.length) return `already there (${have[0].ref})`;
    const c = await strapiCaptcha();
    const fd = new FormData();
    fd.append("data", JSON.stringify({ position, jobId: `mig-seed-${key}`, name: `สมชาย ผู้สมัคร ${T}`, email: `applicant.${key}@example.com`, phone: "0898765432", note: "Migration seed", date: thaiDate() }));
    fd.append("files.resume", new Blob([tinyPdf(`Migration seed: resume (${key})`)], { type: "application/pdf" }), `resume-${key}.pdf`);
    fd.append("captchaId", c.id);
    fd.append("captchaAnswer", c.answer);
    const r = await strapiPost(`/api/applications/submit?tenant=${key}`, { form: fd }, "POST /api/applications/submit");
    return `ref ${r.json?.data?.ref}`;
  });
  await step(`${key}: a registration (POST /api/registrations, with the captcha)`, async () => {
    const local = `migseed.${key}`;
    const have = await strapi.rows(UID.registration, { ...byRel(key), "filters[username][$startsWith]": local });
    if (have.length) return `already there (${have[0].username})`;
    const c = await strapiCaptcha();
    const r = await strapiPost(`/api/registrations?tenant=${key}`, { json: { data: { utype: "ประชาชน", firstname: "ทดสอบ", lastname: `ลงทะเบียน ${T}`, email: `${local}@example.com`, phone: "0823456789", nidMasked: "1-••••-•••••-••-1", verified: false }, captchaId: c.id, captchaAnswer: c.answer } }, "POST /api/registrations");
    return `username ${r.json?.data?.username ?? r.json?.data?.attributes?.username ?? "(not said)"}`;
  });
  await step(`${key}: a contact message (POST /api/contact-messages, with the captcha)`, async () => {
    const subject = `${FORM_MARK} ${key}: สอบถามเวลาทำการ`;
    if ((await strapi.rows(UID.contact, { ...byRel(key), "filters[subject][$eq]": subject })).length) return "already there";
    const c = await strapiCaptcha();
    await strapiPost(`/api/contact-messages?tenant=${key}`, { json: { data: { name: `สมศรี ติดต่อ ${T}`, email: `contact.${key}@example.com`, phone: "021234567", subject, message: "สำนักงานเปิดทำการวันเสาร์หรือไม่ (migration seed)" }, captchaId: c.id, captchaAnswer: c.answer } }, "POST /api/contact-messages");
    return "sent";
  });
}

// ---------------------------------------------------------------------------------------------------------------- WordPress
async function wpCaptcha() {
  const r = await http("GET", `${WP.url}/webx/v1/captcha`);
  const [a, b] = String(r.json?.data?.question ?? "").match(/\d+/g)?.map(Number) ?? [];
  if (!r.ok || !r.json?.data?.id || !Number.isFinite(a + b)) throw new Error(`WordPress's /webx/v1/captcha: HTTP ${r.status} ${errOf(r)}`);
  return { id: r.json.data.id, answer: String(a + b) };
}
async function wpPost(path, opts, what) {
  const r = await http("POST", WP.url + path, opts);
  if (!r.ok) throw new Error(`${what}: HTTP ${r.status} ${errOf(r)}`);
  return r;
}
const withTerm = (posts, termId) => posts.filter((p) => Array.isArray(p.wtenant) && p.wtenant.includes(termId));

async function wordpressWorkspace(key) {
  if (!ctx.tenants.has(key) || !ctx.wpUsers) return;
  const login = `${key}-admin`;
  log(`\n== ${key}: its administrator ${login} (WordPress) in Studio`);
  const user = ctx.wpUsers.find((u) => lc(u.username) === login);
  if (!user) { note(`${key}: WordPress has no ${login}, so nothing is made in ${key} through Studio`); }
  const appPassword = user ? await step(`${key}: an application password for ${login} (WordPress's /wp/v2/users/${user.id}/application-passwords)`, async () => {
    const list = (await ctx.wp.must("GET", `/wp/v2/users/${user.id}/application-passwords`)).json || [];
    for (const p of list.filter((x) => x.name === APP_PASSWORD_NAME)) await ctx.wp.must("DELETE", `/wp/v2/users/${user.id}/application-passwords/${p.uuid}`);
    const made = (await ctx.wp.must("POST", `/wp/v2/users/${user.id}/application-passwords`, { json: { name: APP_PASSWORD_NAME } })).json;
    if (!made?.password) throw new Error("WordPress gave no password");
    return made.password;
  }) : null;
  const S = typeof appPassword === "string" ? (await rosterSettled(), await adminSession(key, login, { email: login, password: appPassword, engine: "wordpress" })) : null;
  if (S) {
    if (CUSTOM_ROLES[key]) await step(`${key}: custom role "${CUSTOM_ROLES[key].name}" (Studio's roles screen, /api/cms/roles)`, () => ensureCustomRole(S, key));
    let uids = ["wp:page", "wp:post"];
    await step(`${key}: the content types Studio governs here`, async () => {
      const types = (await S.call("GET", `/api/cms/roles/content-types?tenant=${key}`) || []).map((t) => t.uid);
      uids = [...uids.filter((u) => types.includes(u)), ...types.filter((u) => !uids.includes(u))];
      return uids.join(", ");
    });
    await workspaceRecords(key, S, user.email, { uids, dialect: ctx.tenants.get(key).publicTemplate === key ? key : "gov-portal", schedules: SCHEDULES.wordpress });
  }
  await wordpressForms(key);
}

async function wordpressForms(key) {
  const T = key.toUpperCase();
  const term = await step(`${key}: its wtenant term in WordPress`, async () => {
    const id = await ctx.wp.termId(key);
    if (!id) throw new Error(`WordPress has no wtenant term ${key}`);
    return id;
  });
  if (!term) return;
  const txt = (what) => new Blob([`Migration seed: ${what} (${key})\n`], { type: "text/plain" });
  await step(`${key}: a complaint with a file (WordPress's POST /webx/v1/complaints/submit, multipart, with the captcha)`, async () => {
    const subject = `${FORM_MARK} ${key}: เว็บไซต์แสดงผลไม่ครบ`;
    const have = withTerm(await ctx.wp.posts("complaint"), term).find((p) => p.acf?.subject === subject);
    if (have) return `already there (${have.acf?.ref ?? have.id})`;
    const c = await wpCaptcha();
    const fd = new FormData();
    for (const [k, v] of Object.entries({ tenant: key, type: "ปัญหาระบบ/เว็บไซต์/แอป", subject, detail: `หน้าบริการบางหน้าแสดงผลไม่ครบ (migration seed, ${key})`, anonymous: "false", name: `สมหญิง ทดสอบ ${T}`, email: `complainant.${key}@example.com`, phone: "0812345678", captchaId: c.id, captchaAnswer: c.answer })) fd.append(k, v);
    fd.append("attachment", txt("complaint evidence"), `complaint-evidence-${key}.txt`);
    const r = await wpPost("/webx/v1/complaints/submit", { form: fd }, "POST /webx/v1/complaints/submit");
    return `ref ${r.json?.data?.ref}`;
  });
  await step(`${key}: an application with a file (WordPress's POST /webx/v1/applications, multipart, with the captcha)`, async () => {
    const position = `${FORM_MARK} ${key}: นักวิชาการคอมพิวเตอร์`;
    const have = withTerm(await ctx.wp.posts("application"), term).find((p) => p.acf?.position === position);
    if (have) return `already there (${have.acf?.ref ?? have.id})`;
    const c = await wpCaptcha();
    const fd = new FormData();
    for (const [k, v] of Object.entries({ tenant: key, jobId: `mig-seed-${key}`, position, name: `สมชาย ผู้สมัคร ${T}`, email: `applicant.${key}@example.com`, phone: "0898765432", note: "Migration seed", captchaId: c.id, captchaAnswer: c.answer })) fd.append(k, v);
    fd.append("resume", txt("resume"), `resume-${key}.txt`);
    const r = await wpPost("/webx/v1/applications", { form: fd }, "POST /webx/v1/applications");
    return `ref ${r.json?.data?.ref}`;
  });
  await step(`${key}: a contact message (WordPress's POST /webx/v1/contact-messages, with the captcha)`, async () => {
    const subject = `${FORM_MARK} ${key}: สอบถามเวลาทำการ`;
    if (withTerm(await ctx.wp.posts("contact-message"), term).some((p) => p.acf?.subject === subject)) return "already there";
    const c = await wpCaptcha();
    await wpPost("/webx/v1/contact-messages", { json: { tenant: key, name: `สมศรี ติดต่อ ${T}`, email: `contact.${key}@example.com`, phone: "021234567", subject, message: "สำนักงานเปิดทำการวันเสาร์หรือไม่ (migration seed)", captchaId: c.id, captchaAnswer: c.answer } }, "POST /webx/v1/contact-messages");
    return "sent";
  });
}

// ---------------------------------------------------------------------------------------------------------------- the jobs
async function waitForJobs() {
  if (!ctx.jobs.length) return;
  log(`\n== The jobs (up to ${Math.round(JOB_WAIT_MS / 1000)} s for Studio's worker)`);
  const open = new Map(ctx.jobs.map((j) => [j.id, j]));
  const until = Date.now() + JOB_WAIT_MS;
  const stateOf = async (j) => { const r = await j.session.req("GET", `/api/agent/jobs/${enc(j.id)}`); return r.ok ? r.json : null; };
  while (open.size && Date.now() < until) {
    for (const j of [...open.values()]) {
      const s = await stateOf(j);
      if (TERMINAL.has(s?.runState)) { open.delete(j.id); log(`  ok    ${j.key}: "${j.title}" ${s.runState}${s.outcome ? ` (${s.outcome})` : ""}`); }
    }
    if (open.size) await sleep(4000);
  }
  for (const j of open.values()) {
    await step(`${j.key}: "${j.title}" did not finish in time: cancelled (Studio's /api/agent/jobs/:id/cancel)`, async () => {
      await j.session.call("POST", `/api/agent/jobs/${enc(j.id)}/cancel`, { json: {} });
      for (let i = 0; i < 10; i++) {
        const s = await stateOf(j);
        if (TERMINAL.has(s?.runState)) { note(`${j.key}: the job "${j.title}" did not finish within ${Math.round(JOB_WAIT_MS / 1000)} s (is Studio's worker running?), so it was cancelled`); return s.runState; }
        await sleep(2000);
      }
      throw new Error("still not finished after the cancel");
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------- the inventory
// The rules of webx-control/tools/users-map.mjs (its header; FROM_STRAPI, FROM_WORDPRESS), written out here rather than imported:
// the inventory states what the move should do, so that compare.mjs checks the tool against the rule, not the tool against itself.
const FROM_STRAPI = { "strapi-super-admin": "admin", "strapi-editor": "editor", "strapi-author": "author" };
const FROM_WORDPRESS = { administrator: "admin", editor: "editor", author: "author", contributor: "author", subscriber: "viewer" };
const RANK = { admin: 3, editor: 2, author: 1, viewer: 0 };
const highest = (bases) => bases.reduce((best, b) => (best === null || RANK[b] > RANK[best] ? b : best), null) ?? "viewer";
/** WordPress's service users, not people (users-map's isServiceAccount, as retire-legacy.mjs's serviceAccounts gives it). */
const WP_SERVICE = new Set([lc(env.WORDPRESS_SCHEDULER_USERNAME), ...String(env.WEBX_WP_SERVICE_ACCOUNTS || "").split(",").map(lc)].filter(Boolean));
const isWpService = (login) => WP_SERVICE.has(lc(login)) || /^svc-[a-z0-9-]{2,32}$/.test(lc(login));

/** A Strapi workspace's person: the highest base role their Strapi roles give (any other role: viewer), the custom role on top. */
function strapiPerson(email, u, customRole) {
  const roles = u.roles || [];
  const expect = highest(roles.map((r) => FROM_STRAPI[r.code] ?? "viewer"));
  const active = u.isActive !== false && u.blocked !== true;
  const parts = roles.map((r) => (FROM_STRAPI[r.code] ? `Strapi role ${r.name} -> ${FROM_STRAPI[r.code]}` : `Strapi role ${r.name} has no base role, read as viewer`));
  let why = `users-map.mjs: ${parts.join("; ") || "no Strapi role, read as viewer"}${roles.length > 1 ? ` (the highest: ${expect})` : ""}`;
  if (customRole) why += `; customRoleAssignments adds the custom role ${customRole}`;
  if (!active) why += "; the account is switched off, so webx-control keeps it disabled";
  return { email, strapiRoles: roles.map((r) => r.name), customRole, active, expect, why };
}
/** A WordPress workspace's person: their WordPress account's role (the highest of its roles; any other role, or none: viewer). */
function wpPerson(email, p, customRole) {
  const parts = p.roles.map((r) => (FROM_WORDPRESS[lc(r)] ? `WordPress role ${r} -> ${FROM_WORDPRESS[lc(r)]}` : `WordPress role ${r} has no base role, read as viewer`));
  let why = `users-map.mjs: ${parts.join("; ") || "no role on the WordPress site, read as viewer"}${p.roles.length > 1 ? ` (the highest: ${p.role})` : ""}`;
  if (customRole) why += `; customRoleAssignments adds the custom role ${customRole}`;
  return { email, wpLogin: p.login, wpRole: p.roles.join(", ") || null, customRole, active: true, expect: p.role, why };
}

async function takeInventory() {
  log("\n== The inventory");
  const inv = { version: 1, takenAt: new Date().toISOString(), wordpress: ctx.wpRan, tenants: {}, shared: {} };
  const read = async (label, fn, fallback) => {
    try { return await fn(); } catch (e) {
      const m = `${label} could not be read: ${short(e?.message ?? e)}`;
      failures.push(m);
      console.error(`  FAIL  ${m}`);
      return fallback;
    }
  };
  const tenants = await readTenants();
  const users = await readUsers();
  const rosters = new Map([...tenants].map(([k, t]) => [k, new Set((t.adminEmails || []).map(lc))]));
  const onAnyRoster = (email) => [...rosters.values()].some((r) => r.has(lc(email)));
  const ssoCreds = await read("sso-credential", () => strapi.rows(UID.ssoCredential), []);
  const enrolments = await read("mfa-enrollment", () => strapi.rows(UID.mfa), []);
  let wpUsers = null;
  if (WP) wpUsers = ctx.wpUsers ?? await read("WordPress's people", () => ctx.wp.users(), null);
  if (WP && wpUsers) ctx.wpRan = inv.wordpress = true;
  const isWordPress = (t) => (t?.engine || "strapi") === "wordpress";
  // WordPress's people, as users-map.mjs takes them: not a service user, an e-mail on a WordPress workspace's roster (the first
  // account with that e-mail), the highest base role of its WordPress roles
  const wpPeople = new Map(); // e-mail -> { login, roles, role, workspaces }
  const wpService = [];
  for (const u of wpUsers || []) {
    const login = String(u.username ?? u.slug ?? u.id ?? "");
    if (isWpService(login)) { wpService.push(login); continue; }
    const email = lc(u.email);
    if (!email) continue;
    if (wpPeople.has(email)) { note(`${email} is in WordPress twice (${wpPeople.get(email).login}, ${login}): the first is used, as migrate-users.mjs does`); continue; }
    const workspaces = [...tenants.values()].filter((t) => isWordPress(t) && rosters.get(t.key).has(email)).map((t) => t.key);
    if (!workspaces.length) continue;
    const roles = (Array.isArray(u.roles) ? u.roles : []).map(String);
    wpPeople.set(email, { login, roles, role: highest(roles.map((r) => FROM_WORDPRESS[lc(r)] ?? "viewer")), workspaces });
  }
  if (wpService.length) note(`WordPress's service users (${wpService.join(", ")}) are not people: left out, as migrate-users.mjs skips them`);
  if (!wpUsers) note(`WordPress not read (${WP ? "it could not be" : "no WORDPRESS_URL"}): migrate-users.mjs does not speak for its workspaces then, so orst's and royalsociety's people (and their forms) are left out; what Strapi keeps for them is in`);
  const others = [...tenants.keys()].filter((k) => !ALL_TENANTS.includes(k));
  if (others.length) note(`Strapi has other workspaces, not inventoried: ${others.join(", ")}`);

  const pick = (fields) => (r) => Object.fromEntries([["documentId", r.documentId], ...fields.map((f) => [f, r[f] ?? null])]);
  for (const key of ALL_TENANTS) {
    const t = tenants.get(key);
    if (!t) { note(`Strapi has no workspace ${key}: left out`); continue; }
    const k = {};
    const kind = async (name, uid, query, fields) => { const rows = await read(`${key} ${name}`, () => strapi.rows(uid, query), null); if (rows) k[name] = rows.map(pick(fields)); };
    await kind("audit-log", UID.audit, byKey(key), ["action", "contentType", "tenantKey", "at"]);
    await kind("page-template", UID.template, byKey(key), ["key", "name"]);
    await kind("page-version", UID.version, byKey(key), ["documentRef", "contentType", "label"]);
    await kind("agent-thread", UID.thread, byKey(key), ["title", "ownerEmail"]);
    await kind("review", UID.review, byRel(key), ["title", "stage", "kind"]);
    await kind("release", UID.release, byRel(key), ["name", "state", "scheduledAt", "publishedAt"]);
    const menu = await read(`${key} menu-item`, async () => {
      // the content manager lists drafts. An item is what the public sites show: its published version where it has one (the
      // label and publishedAt migrate-records copies), else its draft, unpublished
      const published = new Map((await strapi.rows(UID.menu, { ...byRel(key), status: "published" })).map((r) => [r.documentId, r]));
      return (await strapi.rows(UID.menu, byRel(key))).map((r) => {
        const shown = published.get(r.documentId);
        return { documentId: r.documentId, label: (shown ?? r).label ?? null, publishedAt: shown?.publishedAt ?? null };
      });
    }, null);
    if (menu) k["menu-item"] = menu;
    await kind("custom-role", UID.role, byKey(key), ["roleKey", "name", "permissions"]);
    await kind("consent-log", UID.consent, byRel(key), ["consentId", "action", "categories", "path"]);
    const searches = await read(`${key} search-stat`, () => strapi.rows(UID.search, byRel(key)), null);
    if (searches) {
      k["search-stat"] = searches.map((r) => ({ ...pick(["query", "locale", "count", "results", "zeroCount"])(r), ...(r.query && !normaliseQuery(r.query) ? { personal: true } : {}) }));
      const personal = k["search-stat"].filter((r) => r.personal).length;
      if (personal) note(`${key}: ${personal} search-stat row(s) look like personal data (personal: true) and must not be moved (the public route drops such queries now, so this seed makes them in Strapi's content manager)`);
    }
    for (const [name, uid, file] of [["complaint", UID.complaint, "attachment"], ["application", UID.application, "resume"], ["registration", UID.registration, null], ["contact-message", UID.contact, null]]) {
      const rows = await read(`${key} ${name}`, () => strapiFormRows(name, uid, file, key), null);
      if (!rows) continue;
      const fromWp = WP_TENANTS.includes(key) && wpUsers && name !== "registration" ? await read(`${key} ${name} in WordPress`, () => wpFormRows(name, key), []) : [];
      k[name] = [...rows, ...fromWp];
    }
    await kind("agent-schedule", UID.schedule, byKey(key), ["name", "ownerEmail", "recurrence", "enabled", "nextRunAt"]);
    const jobs = await read(`${key} agent-job`, () => strapi.rows(UID.job, byKey(key)), null);
    if (jobs) k["agent-job"] = jobs.map((r) => ({ documentId: r.documentId, status: r.runState ?? null, outcome: r.outcome ?? null, ...(r.scheduleId ? { scheduleId: r.scheduleId } : {}) }));

    // people (users-map.mjs): everyone on the roster with an account of the workspace's own engine, with that account's role. A
    // WordPress workspace's are WordPress's accounts (none when WordPress is not read: migrate-users does not speak for it then); a
    // Strapi workspace's are Strapi's, but not one whose Strapi account is switched off while a WordPress account of theirs signs in
    // (their record keeps only the WordPress workspaces)
    const assignments = new Map(Object.entries(t.customRoleAssignments || {}).map(([e, r]) => [lc(e), r ? String(r) : null]));
    const wpWorkspace = isWordPress(t);
    if (!wpWorkspace || wpUsers) {
      const people = [];
      const left = [];
      for (const email of rosters.get(key)) {
        const customRole = assignments.get(email) ?? null;
        const u = users.get(email), w = wpPeople.get(email);
        if (wpWorkspace) {
          if (w) people.push(wpPerson(email, w, customRole));
          else left.push(`${email} (${u ? "a Strapi account only: it cannot work in a WordPress workspace" : "no WordPress account"})`);
          continue;
        }
        if (!u) { left.push(`${email} (no Strapi account${w ? ", a WordPress one only" : ""})`); continue; }
        const p = strapiPerson(email, u, customRole);
        if (!p.active && w) { left.push(`${email} (the Strapi account is switched off and the WordPress one signs in: webx-control keeps only ${w.workspaces.join(", ")})`); continue; }
        if (ssoCreds.some((c) => lc(c.adminEmail) === email && c.tenantKey === key)) p.ssoCredential = true;
        people.push(p);
      }
      k.people = people;
      if (left.length) note(`${key}: on the roster but not one of its people in webx-control (users-map.mjs): ${left.join("; ")}`);
    }

    // second factors of its people (none given where its people are not)
    const whose = new Set((k.people ?? []).map((p) => p.email));
    if (k.people) k.mfa = enrolments.filter((e) => whose.has(lc(e.adminEmail))).map((e) => {
      const used = new Set((Array.isArray(e.recoveryCodesUsed) ? e.recoveryCodesUsed : []).map(lc));
      const left = (Array.isArray(e.recoveryCodesHash) ? e.recoveryCodesHash : []).map(lc).filter((h) => !used.has(h)).length;
      const secret = e.secret || ctx.totp.get(lc(e.adminEmail));
      if (!secret) note(`${key}: ${e.adminEmail}'s authenticator secret is not readable (a private field the content manager did not give)`);
      return { email: lc(e.adminEmail), enabled: Boolean(e.enabled), recoveryCodesLeft: left, ...(secret ? { secretForTest: secret } : {}) };
    });

    // sign-in settings: the SSO provider and client, and the second-factor requirement
    const sso = t.sso || {}, security = t.features?.security || {};
    k.sso = [];
    if (sso.issuerUrl || security.mfaRequired) {
      let clientSecret = null;
      if (sso.clientSecretEnc) {
        if (STUDIO_KEY) {
          try { clientSecret = decryptGcm(STUDIO_KEY, sso.clientSecretEnc); } catch { failures.push(`${key}: the SSO client secret does not decrypt with WEBX_ENCRYPTION_KEY (is it Studio's?)`); }
        } else if (sso.issuerUrl === SSO.issuer && sso.clientId === SSO.clientId) {
          clientSecret = SSO.clientSecret;
          note(`${key}: the SSO client secret given is the one this seed saves (no WEBX_ENCRYPTION_KEY to decrypt what Studio keeps)`);
        } else note(`${key}: the SSO client secret is not given (no WEBX_ENCRYPTION_KEY to decrypt it)`);
      }
      k.sso.push({ issuer: sso.issuerUrl ?? null, clientId: sso.clientId ?? null, clientSecret, mfaRequired: Boolean(security.mfaRequired), enabled: Boolean(sso.enabled), mfaRequiredAt: security.mfaRequiredAt ?? null });
    }
    inv.tenants[key] = k;
  }

  // rows that no workspace's list reaches
  await read("rows with no workspace", async () => {
    for (const [name, uid] of [["audit-log", UID.audit], ["page-template", UID.template], ["page-version", UID.version], ["agent-thread", UID.thread], ["custom-role", UID.role], ["agent-schedule", UID.schedule], ["agent-job", UID.job]]) {
      const n = await strapi.count(uid, { "filters[tenantKey][$null]": true });
      if (!n) continue;
      let what = "";
      if (name === "audit-log") {
        const by = new Map();
        for (const r of await strapi.rows(uid, { "filters[tenantKey][$null]": true })) { const w = `${r.action} ${r.contentType ?? ""} by ${r.adminEmail ?? "?"}`.replace(/\s+/g, " "); by.set(w, (by.get(w) ?? 0) + 1); }
        what = `: ${[...by].map(([w, c]) => `${w} x${c}`).join(", ")}`;
      }
      note(`${name}: ${n} row(s) name no workspace (tenantKey empty${what}), so no workspace's list holds them`);
    }
    for (const [name, uid] of [["review", UID.review], ["release", UID.release], ["menu-item", UID.menu], ["consent-log", UID.consent], ["search-stat", UID.search], ["complaint", UID.complaint], ["application", UID.application], ["registration", UID.registration], ["contact-message", UID.contact]]) {
      let n = await strapi.count(uid);
      for (const key of tenants.keys()) n -= await strapi.count(uid, byRel(key));
      if (n > 0) note(`${name}: ${n} row(s) belong to no workspace, so no workspace's list holds them`);
    }
  });

  const policies = await read("field-policy", () => strapi.rows(UID.policy), null);
  if (policies) inv.shared["field-policy"] = policies.map(pick(["role", "contentType", "hidden", "readonly"]));
  const outsiders = [];
  for (const [email, u] of users) {
    if (onAnyRoster(email)) continue;
    if ((u.roles || []).some((r) => r.code === "strapi-super-admin")) { note(`${email}: a Strapi Super Admin on no roster (an operator): webx-control makes them a super admin, so not an outsider`); continue; }
    outsiders.push({ email });
  }
  // WordPress's accounts on no roster: migrate-users lists them and copies none (a service user is not a person, said above)
  for (const w of wpUsers || []) {
    const login = String(w.username ?? w.slug ?? w.id ?? "");
    if (isWpService(login) || onAnyRoster(w.email)) continue;
    const roles = (Array.isArray(w.roles) ? w.roles : []).map(lc);
    if (roles.includes("administrator")) { note(`WordPress's ${login}: an administrator on no roster (an operator, let in unscoped today; migrate-users leaves making one a super admin to the operator), so not counted as an outsider`); continue; }
    outsiders.push({ wpLogin: login, tenant: ALL_TENANTS.find((key) => lc(login).startsWith(`${key}-`)) ?? null });
  }
  inv.shared.outsiders = outsiders;
  const all = [...notes, ...failures.map((f) => `not made or not read: ${f}`)];
  if (all.length) inv.notes = all;
  return inv;
}

/** Strapi's submissions of a workspace, their personal data as Strapi gives it (decrypted) and their file's name. */
async function strapiFormRows(name, uid, file, key) {
  const out = [];
  for (const r of await strapi.rows(uid, byRel(key))) {
    let media = file ? r[file] : null;
    if (file && media === undefined) media = (await strapi.get(uid, r.documentId))?.[file];
    if (Array.isArray(media)) media = media[0];
    const row = { documentId: r.documentId };
    if (name === "complaint" || name === "application") row.ref = r.ref ?? null;
    if (name === "registration") { row.firstname = r.firstname ?? null; row.lastname = r.lastname ?? null; } else row.name = r.name ?? null;
    row.email = r.email ?? null;
    row.file = media?.name ?? null;
    out.push(row);
  }
  return out;
}

const WP_FORMS = { complaint: { restBase: "complaint", file: "attachment" }, application: { restBase: "application", file: "resume" }, "contact-message": { restBase: "contact-message", file: null } };
let wpTerms = null;
let wpKeyNoted = false;
/** WordPress's submissions of a workspace (migrate-wp-forms.mjs reads them the same way), personal data decrypted. */
async function wpFormRows(name, key) {
  const def = WP_FORMS[name];
  wpTerms ??= new Map((await ctx.wp.all("/wp/v2/wtenant")).map((t) => [t.slug, t.id]));
  const term = wpTerms.get(key);
  if (!term) throw new Error(`WordPress has no wtenant term ${key}`);
  const plain = (v) => {
    if (!inCipherFormat(v)) return v ?? null;
    if (!WP_PII_KEY) { if (!wpKeyNoted) { wpKeyNoted = true; note("WordPress's forms: names and e-mail addresses left encrypted (no WEBX_WP_PII_KEY)"); } return v; }
    return decryptGcm(WP_PII_KEY, v);
  };
  const out = [];
  for (const p of withTerm(await ctx.wp.posts(def.restBase), term)) {
    const acf = p.acf && typeof p.acf === "object" ? p.acf : {};
    const row = { wpId: p.id };
    if (name !== "contact-message") row.ref = acf.ref ?? null;
    row.name = name === "contact-message" ? (p.title?.raw ?? p.title?.rendered ?? null) : plain(acf.name);
    row.email = plain(acf.email);
    const media = def.file ? Number(acf[def.file] && typeof acf[def.file] === "object" ? acf[def.file].ID ?? acf[def.file].id : acf[def.file]) || 0 : 0;
    row.file = media ? await wpFileName(media) : null;
    out.push(row);
  }
  return out;
}
async function wpFileName(id) {
  const r = await ctx.wp.req("GET", `/webx/v1/form-files/${id}`);
  const h = r.ok ? r.headers.get("content-disposition") || "" : "";
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(h);
  if (star) { try { return decodeURIComponent(star[1].trim()); } catch { /* the plain one */ } }
  const plain = /filename\s*=\s*"([^"]*)"/i.exec(h) || /filename\s*=\s*([^;]+)/i.exec(h);
  if (plain) return plain[1].trim();
  const m = await ctx.wp.req("GET", `/wp/v2/media/${id}?context=edit`);
  return (m.ok && (m.json?.source_url ? decodeURIComponent(m.json.source_url.split("/").pop()) : m.json?.title?.raw)) || `file-${id}`;
}

// ---------------------------------------------------------------------------------------------------------------- main
async function main() {
  log(`seed-old-state: Strapi ${STRAPI}, Studio ${STUDIO}${WP ? `, WordPress ${WP.url}` : " (no WordPress)"}${ONLY_INVENTORY ? ", inventory only" : ""}`);
  try { await strapi.login(); } catch (e) { console.error(e.message); return 1; }
  ctx.tenants = await readTenants();
  ctx.users = await readUsers();
  const missing = ALL_TENANTS.filter((k) => !ctx.tenants.has(k));
  if (missing.length) note(`Strapi has no workspace ${missing.join(", ")}: nothing made there`);

  if (!ONLY_INVENTORY) {
    const t0 = Date.now();
    await strapiAsOperator();
    ctx.tenants = await readTenants();
    await operatorInStudio();
    for (const key of STRAPI_TENANTS) await strapiWorkspace(key);
    if (ctx.op && ctx.tenants.has("dga") && ctx.tenants.has("pea")) await step(`pea: ${BOTH} (already on dga's roster) put on pea's too (Studio's workspace record, as the operator)`, () => ensureRoster("pea", [BOTH]));
    await ssoPerson();
    log("\n== Visitors, through the public routes");
    for (const key of ALL_TENANTS) await visitors(key);
    for (const key of STRAPI_TENANTS) await strapiForms(key);
    if (WP && ctx.wpUsers) { ctx.wpRan = true; for (const key of WP_TENANTS) await wordpressWorkspace(key); }
    else if (!WP) note("the WordPress part was skipped: no WORDPRESS_URL");
    await waitForJobs();
    log(`\n  made in ${Math.round((Date.now() - t0) / 1000)} s`);
  }

  const inventory = await takeInventory();
  mkdirSync(dirname(INVENTORY_FILE), { recursive: true });
  writeFileSync(INVENTORY_FILE, `${JSON.stringify(inventory, null, 2)}\n`);
  log(`\ninventory: ${INVENTORY_FILE}`);
  for (const [key, kinds] of Object.entries(inventory.tenants)) log(`  ${key}: ${Object.entries(kinds).map(([k, v]) => `${v.length} ${k}`).join(", ")}`);
  log(`  shared: ${inventory.shared["field-policy"]?.length ?? "?"} field-policy, ${inventory.shared.outsiders.length} outsiders (${inventory.shared.outsiders.map((o) => o.email ?? `${o.wpLogin}@wordpress`).join(", ") || "none"})`);
  if (failures.length) {
    console.error(`\n${failures.length} thing(s) could not be made or read:`);
    for (const f of failures) console.error(`  - ${f}`);
    return 1;
  }
  log("done");
  return 0;
}

main().then(
  (code) => { process.exitCode = code; },
  (e) => { console.error(e?.stack ?? e); process.exitCode = 1; },
).finally(() => {
  // nothing should be left open; if something is (a provider's socket), it does not keep the run from ending
  setTimeout(() => process.exit(process.exitCode ?? 0), 5000).unref();
});
