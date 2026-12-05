#!/usr/bin/env node
// The migration rehearsal: every workspace (dga and pea on Strapi, orst and royalsociety on WordPress) moved from the old layout,
// where the engines keep people, sign-in, second factors, bookkeeping and visitors' records, to the new one, where webx-control
// keeps them and the engines keep content (docs/target-architecture.md, docs/c4-identity-plan.md), on throwaway copies, in the
// order an operator follows (docs/migration-runbook.md). Each phase runs its tools as a dry run first, then for real, then again
// (a second run must copy nothing new), compares what webx-control holds with what the old side held, turns the switch on, checks
// the platform still works through it, turns it off again (the rollback) and back on, and builds the public site where the
// phase could change it, comparing the build with the one before the move (rust-engine/tools/build-diff.mjs).
//
//   node e2e/migration/rehearse.mjs [--out <dir>] [--until P6] [--no-check-export] [--stand-in-hub] [--keep-strapi]
//                                   [--strapi-port 1337] [--control-port 1400] [--studio-port 3000] [--idp-port 9400]
//
// Starts Strapi (strapi-cms, its own SQLite file .tmp/rehearsal.db, freshly seeded by Strapi's bootstrap; removed at the end with
// the files that run of Strapi put in public/uploads, unless --keep-strapi, and at the start of the next run), webx-control (the
// release build, webx-control/target/release) and Studio (next dev, its own .next-rehearsal directory) itself, with throwaway
// secrets made for the run. WordPress, when WORDPRESS_URL is set (CI only: docker-compose.wordpress.yml, already up, seeded with
// ORST's and the Royal Society's content and people), is started again through compose with each phase's switches.
//
// Environment: WORDPRESS_URL (…/wp-json), WP_ADMIN_USER and WP_ADMIN_APP_PASSWORD (an administrator's application password),
// WP_ORST_EDITOR_APP_PASSWORD (optional: Studio's WordPress sign-in as orst-editor), WEBX_WP_PII_KEY, STRAPI_INTERNAL_SECRET and
// WEBX_SCHEDULER_SECRET as the WordPress container has them. Without WORDPRESS_URL the WordPress workspaces' steps are skipped.
//
// Writes <out>/report.md (and appends it to $GITHUB_STEP_SUMMARY), <out>/inventory-before.json, the builds in <out>/builds and
// every service's and tool's output in <out>/logs. Exit 0 when every phase passed.
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ROOT, Service, WordPress, answers, buildSite, cleanupAll, describeEnv, diffBuilds, keepFiles, run } from "./stack.mjs";
import { Jar, all, browse, call, organisationSignIn, passwordSignIn } from "./http.mjs";
import { compareWithControl, counts } from "./compare.mjs";

// ---------------------------------------------------------------------------------------------------------------- settings
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const WORK = resolve(opt("out", join(tmpdir(), `webx-rehearsal-${new Date().toISOString().replace(/[:.]/g, "-")}`)));
const UNTIL = opt("until", "P11");
const CHECK_EXPORT = !flag("no-check-export");
const HUB = flag("stand-in-hub");
const PORT = { strapi: +opt("strapi-port", "1337"), control: +opt("control-port", "1400"), studio: +opt("studio-port", "3000"), idp: +opt("idp-port", "9400") };
// the WordPress container reaches the host's Strapi, Studio and webx-control (host.docker.internal), so in CI they listen on every
// address; on a developer's machine only on this one
const LISTEN = process.env.WORDPRESS_URL ? "0.0.0.0" : "127.0.0.1";
const STRAPI = `http://localhost:${PORT.strapi}`;
const CONTROL = `http://localhost:${PORT.control}`;
const CONTROL_FROM_WORDPRESS = `http://host.docker.internal:${PORT.control}`;
const STUDIO = `http://localhost:${PORT.studio}`;
const WP = process.env.WORDPRESS_URL
  ? { url: process.env.WORDPRESS_URL.replace(/\/$/, ""), user: process.env.WP_ADMIN_USER || "wpadmin", appPassword: process.env.WP_ADMIN_APP_PASSWORD || "" }
  : null;
if (WP && !WP.appPassword) { console.error("WP_ADMIN_APP_PASSWORD is required with WORDPRESS_URL"); process.exit(2); }
// orst-editor's WordPress application password (CI makes one): the old sign-in of a WordPress workspace, checked in P7
const WP_EDITOR = WP && process.env.WP_ORST_EDITOR_APP_PASSWORD ? { tenant: "orst", login: "orst-editor", appPassword: process.env.WP_ORST_EDITOR_APP_PASSWORD } : null;
const controlExe = join(ROOT, "webx-control", "target", "release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
if (!existsSync(controlExe)) { console.error(`no webx-control release build at ${controlExe}: cargo build --release in webx-control first`); process.exit(2); }

const hex = (n = 12) => randomBytes(n).toString("hex");
const b64key = () => randomBytes(32).toString("base64");
/** The run's secrets: made here, never a developer's own (except the ones the WordPress container was started with). */
const S = {
  internal: process.env.STRAPI_INTERNAL_SECRET || `rehearsal-internal-${hex()}`,
  scheduler: `Rehearsal${hex(8)}Aa1`,
  dgaEditor: `Dga${hex(8)}Aa1`,
  peaEditor: `Pea${hex(8)}Aa1`,
  pii: b64key(), // Strapi's PII_ENCRYPTION_KEY and webx-control's WEBX_PII_KEY: the same key
  studioKey: b64key(), // Studio's WEBX_ENCRYPTION_KEY until retire-legacy, then rotated
  studioKeyAfter: b64key(),
  controlSecret: b64key(),
  service: `svc-${hex()}`, admin: `adm-${hex()}`, auth: `auth-${hex()}`, engine: `eng-${hex()}`,
  schedulerSecret: process.env.WEBX_SCHEDULER_SECRET || `sched-${hex()}`,
  wpPii: process.env.WEBX_WP_PII_KEY || "8T3GXAx5LOM96ftKURajyBAnzlIHzeqXq+o2jRUYxes=", // docker-compose.wordpress.yml's default
};
const SCHEDULER_EMAIL = "scheduler@webx.local";
const INV_BEFORE = join(WORK, "inventory-before.json");
const SNAPSHOT = join(WORK, "snapshot.json");
const CONTROL_DB = join(WORK, "control.db");
const LOGS = join(WORK, "logs");
mkdirSync(LOGS, { recursive: true });
rmSync(CONTROL_DB, { force: true });
// next dev and next build into a directory of their own rewrite these: put back as they were at the end
const restoreFiles = keepFiles(["webx-studio", "public-site"].flatMap((d) => [join(ROOT, d, "tsconfig.json"), join(ROOT, d, "next-env.d.ts")]));
// Strapi's throwaway database, and the files that run of Strapi puts in strapi-cms/public/uploads, which a developer's own Strapi
// shares: the names there before the run are noted beside the database, and only files the rehearsal's database names that were
// not there before are removed (a run stopped before its end is tidied at the start of the next one)
const STRAPI_DB = join(ROOT, "strapi-cms", ".tmp", "rehearsal.db");
const UPLOADS = join(ROOT, "strapi-cms", "public", "uploads");
const UPLOADS_BEFORE = `${STRAPI_DB}.uploads-before.json`;
const afterword = [];
afterword.push(tidyStrapi("a run before this one"));
mkdirSync(dirname(STRAPI_DB), { recursive: true });
writeFileSync(UPLOADS_BEFORE, JSON.stringify(existsSync(UPLOADS) ? readdirSync(UPLOADS) : []));

// ---------------------------------------------------------------------------------------------------------------- services
const STRAPI_SWITCHES = ["WEBX_CONTROL_URL", "WEBX_CONTROL_SERVICE_TOKEN", "WEBX_CONTROL_ENGINE_TOKEN", "WEBX_CONTROL_HOLDS", "WEBX_CONTROL_OWNS", "WEBX_LEGACY_SIGN_IN", "WEBX_LEGACY_ACTING", "WEBX_SERVICE_ACCOUNTS"];
const STUDIO_SWITCHES = ["WEBX_CONTROL_URL", "WEBX_CONTROL_SERVICE_TOKEN", "WEBX_CONTROL_HOLDS", "WEBX_CONTROL_QUEUE", "WEBX_CONTROL_REBUILDS", "WEBX_CONTROL_IDENTITY", "WEBX_CONTROL_AUTH_TOKEN", "WEBX_ENGINE_CHECKS_ACTING", "WEBX_WORDPRESS_CHECKS_ACTING", "WEBX_RUST_CHECKS_ACTING", "WEBX_LEGACY_SIGN_IN", "WEBX_CONTROL_OWNS"];
// Strapi and Next read a developer's own env files for anything not set here, a switch the phase has off included: one set there
// would be on behind the rehearsal's back, so the run stops before it starts (the names are said, never the values)
{
  const files = { "strapi-cms": [[".env"], STRAPI_SWITCHES], "webx-studio": [[".env", ".env.local", ".env.development", ".env.development.local"], STUDIO_SWITCHES] };
  const found = [];
  for (const [dir, [names, switches]] of Object.entries(files)) {
    for (const n of names) {
      const f = join(ROOT, dir, n);
      if (!existsSync(f)) continue;
      const set = readFileSync(f, "utf8").split(/\r?\n/).map((l) => /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(l)?.[1]).filter((k) => k && switches.includes(k));
      if (set.length) found.push(`${dir}/${n}: ${set.join(", ")}`);
    }
  }
  if (found.length) { console.error(`these set switches the rehearsal turns on and off itself; comment them out for the run:\n  ${found.join("\n  ")}`); process.exit(2); }
}

const strapi = new Service("strapi", {
  cmd: process.execPath,
  // no browser opens: only the admin panel's own dev server opens one, and --no-watch-admin leaves it off
  args: [join(ROOT, "strapi-cms", "node_modules", "@strapi", "strapi", "bin", "strapi.js"), "develop", "--no-watch-admin", "--no-build-admin"],
  cwd: join(ROOT, "strapi-cms"),
  baseEnv: {
    HOST: LISTEN, PORT: String(PORT.strapi),
    // strapi-cms/.env (a developer's) is read too, for anything not set here: everything that matters is set here
    DATABASE_CLIENT: "sqlite", DATABASE_FILENAME: ".tmp/rehearsal.db",
    APP_KEYS: `${hex()},${hex()}`, API_TOKEN_SALT: hex(), ADMIN_JWT_SECRET: hex(), TRANSFER_TOKEN_SALT: hex(), JWT_SECRET: hex(), ENCRYPTION_KEY: hex(),
    PII_ENCRYPTION_KEY: S.pii, STRAPI_SCHEDULER_PASSWORD: S.scheduler, WEBX_INTERNAL_SECRET: S.internal,
    DGA_EDITOR_PASSWORD: S.dgaEditor, PEA_EDITOR_PASSWORD: S.peaEditor,
    MFA_ENABLED: "false", STRAPI_TELEMETRY_DISABLED: "true", WEBX_PUBLIC_SITE_ORIGINS: "",
    // Every tool run signs in to Strapi once, and here they all sign in as one account (the scheduler's, which Studio signs in as
    // too), minutes apart: Strapi's own limit (config/admin.ts, 20 sign-ins per account and address in 10 minutes) refused the
    // run's 21st. The rehearsal does in minutes what an operator does over days; the live Strapi keeps its limit (the runbook says
    // what to do on a 429). Studio's own limits are raised the same way below.
    ADMIN_LOGIN_RATE_LIMIT_MAX: "1000",
  },
  cleared: STRAPI_SWITCHES,
  ready: () => answers(`${STRAPI}/api/tenants/keys`, (s) => s === 200),
  // a fresh database's first start makes every table and seeds four workspaces: under a minute in CI, a quarter of an hour or
  // more on a busy Windows machine
  readyTimeoutMs: 40 * 60_000,
  logDir: LOGS,
});
const control = new Service("control", {
  cmd: controlExe,
  args: ["--db", CONTROL_DB, "--port", String(PORT.control), "--host", LISTEN],
  cwd: join(ROOT, "webx-control"),
  baseEnv: {
    WEBX_CONTROL_DATABASE_URL: "", WEBX_CONTROL_SERVICE_TOKEN: S.service, WEBX_CONTROL_ADMIN_TOKEN: S.admin, WEBX_CONTROL_AUTH_TOKEN: S.auth,
    WEBX_CONTROL_ENGINE_TOKEN: S.engine, WEBX_CONTROL_SECRET_KEY: S.controlSecret, WEBX_PII_KEY: S.pii, WEBX_TRUSTED_PROXIES: "0",
    WEBX_ENGINE_URL: STRAPI, RUST_LOG: "info",
  },
  cleared: ["WEBX_SMTP_URL", "WEBX_PUBLIC_SITE_ORIGINS", "WEBX_CONTROL_SIGNING_KEY", "WEBX_CONTROL_SIGNING_KEY_PREVIOUS"],
  ready: () => answers(`${CONTROL}/_health`, (s) => s === 200),
  readyTimeoutMs: 60_000,
  logDir: LOGS,
});
const studio = new Service("studio", {
  cmd: process.execPath,
  // In CI no -H: next dev then listens on every address (the WordPress container reaches it) and still makes its own addresses with
  // localhost, where -H 0.0.0.0 would put 0.0.0.0 in them (the sign-in callbacks, whose cookies are localhost's)
  args: [join(ROOT, "webx-studio", "node_modules", "next", "dist", "bin", "next"), "dev", "-p", String(PORT.studio), ...(LISTEN === "0.0.0.0" ? [] : ["-H", "localhost"])],
  cwd: join(ROOT, "webx-studio"),
  baseEnv: {
    NEXT_DIST_DIR: ".next-rehearsal", NEXT_TELEMETRY_DISABLED: "1",
    STRAPI_URL: STRAPI, STRAPI_SCHEDULER_EMAIL: SCHEDULER_EMAIL, STRAPI_SCHEDULER_PASSWORD: S.scheduler, STRAPI_INTERNAL_SECRET: S.internal,
    ...(WP ? { WORDPRESS_URL: WP.url, WORDPRESS_SCHEDULER_USERNAME: WP.user, WORDPRESS_SCHEDULER_APP_PASSWORD: WP.appPassword } : {}),
    WEBX_AUTH_RATE_MAX: "1000", WEBX_API_RATE_MAX: "6000", PUBLIC_SITE_AUTO_REBUILD: "off",
    WEBX_ENCRYPTION_KEY: S.studioKey, WEBX_WP_PII_KEY: S.wpPii, WEBX_SCHEDULER_SECRET: S.schedulerSecret,
    // webx-studio/.env.local (a developer's) is read for anything not set: these keep it from reaching their own setup. The job
    // worker runs (only "0" stops it), as it does on a live Studio: the seed's content audit job needs it.
    // The assistant is on too (only AGENT_ENABLED=0 turns it off, as a developer's file may): the seed's schedules and job need it.
    WEBX_SESSION_TTL: "", NEXT_PUBLIC_PUBLIC_SITE_URL: "", PUBLIC_SITE_DIR: "", AGENT_WORKER_ENABLED: "1", AGENT_ENABLED: "1",
  },
  cleared: STUDIO_SWITCHES,
  ready: () => answers(`${STUDIO}/login`, (s) => s === 200),
  readyTimeoutMs: 10 * 60_000,
  logDir: LOGS,
});
const wordpress = WP ? new WordPress({ url: WP.url, logDir: LOGS, baseEnv: { STRAPI_INTERNAL_SECRET: S.internal, WEBX_WP_PII_KEY: S.wpPii, WEBX_SCHEDULER_SECRET: S.schedulerSecret } }) : null;

// ---------------------------------------------------------------------------------------------------------------- the report
const report = [];
const phases = [];
let current = null;
const now = () => Date.now();
const secs = (t0) => Math.round((now() - t0) / 1000);
const say = (m) => console.log(`[rehearsal] ${m}`);

class Failed extends Error {}
/** A phase: its steps run in order and the first failure ends the rehearsal (later phases build on it). */
async function phase(id, title, fn) {
  if (phases.some((p) => !p.ok)) return;
  if (order(id) > order(UNTIL)) return;
  current = { id, title, steps: [], ok: true, t0: now() };
  phases.push(current);
  say(`=== ${id} ${title}`);
  try { await fn(); } catch (e) {
    current.ok = false;
    if (!(e instanceof Failed)) current.steps.push({ ok: false, text: "unexpected error", detail: String(e?.stack || e).slice(0, 3000) });
  }
  current.seconds = secs(current.t0);
  say(`=== ${id} ${current.ok ? "passed" : "FAILED"} in ${current.seconds} s`);
}
const order = (id) => Number(String(id).replace(/^P/, ""));
/** A step: fn returns a detail line (or nothing); a thrown error fails the step and the phase. */
async function step(text, fn) {
  const t0 = now();
  say(`- ${text}`);
  try {
    const detail = await fn();
    current.steps.push({ ok: true, text, detail: detail ?? "", seconds: secs(t0) });
    if (detail) say(`  ${String(detail).split("\n").join("\n  ")}`);
  } catch (e) {
    const detail = String(e?.message || e);
    current.steps.push({ ok: false, text, detail, seconds: secs(t0) });
    current.ok = false;
    say(`  FAILED: ${detail}`);
    throw new Failed(text);
  }
}
/** A step that is reported but does not stop the rehearsal (something to look at, not a blocker). */
async function note(text, fn) {
  try { const d = await fn(); current.steps.push({ ok: true, text, detail: d ?? "", note: true }); if (d) say(`  note: ${d}`); }
  catch (e) { current.steps.push({ ok: true, text, detail: `could not check: ${e?.message || e}`, note: true }); }
}
const must = (cond, message) => { if (!cond) throw new Error(message); };

// ---------------------------------------------------------------------------------------------------------------- helpers
const toolEnv = () => ({
  STRAPI_URL: STRAPI, STRAPI_ADMIN_EMAIL: SCHEDULER_EMAIL, STRAPI_ADMIN_PASSWORD: S.scheduler, STRAPI_INTERNAL_SECRET: S.internal,
  STRAPI_OPERATOR_EMAIL: SCHEDULER_EMAIL, STRAPI_OPERATOR_PASSWORD: S.scheduler, STRAPI_SCHEDULER_EMAIL: SCHEDULER_EMAIL,
  WEBX_CONTROL_URL: CONTROL, WEBX_CONTROL_SERVICE_TOKEN: S.service, WEBX_CONTROL_ADMIN_TOKEN: S.admin,
  WEBX_ENCRYPTION_KEY: studio.baseEnv.WEBX_ENCRYPTION_KEY,
  ...(WP ? {
    WORDPRESS_URL: WP.url, WP_USER: WP.user, WP_APP_PASSWORD: WP.appPassword, WEBX_WP_PII_KEY: S.wpPii,
    WORDPRESS_OPERATOR_USER: WP.user, WORDPRESS_OPERATOR_APP_PASSWORD: WP.appPassword, WORDPRESS_SCHEDULER_USERNAME: WP.user,
  } : {}),
});
/** Runs one of the move's tools (webx-control/tools/…) and returns its output; a run whose exit code is not `expect` fails. */
async function tool(script, args = [], { expect = 0, env = {} } = {}) {
  const r = await run(process.execPath, [join(ROOT, script), ...args], { env: { ...toolEnv(), ...env }, log: join(LOGS, "tools.log") });
  if (r.code !== expect) throw new Error(`${script} ${args.join(" ")} exited ${r.code} (expected ${expect}):\n${r.out.trim().split("\n").slice(-25).join("\n")}`);
  return r.out.trim();
}
/** A copy tool's "<collection>: read N: A added, S already there…" lines → { collection: { read, added, skipped, line } }; the
 *  search statistics' line also counts what was merged into a query already counted, counted more since, not taken (looks like
 *  personal data) and over the cap: "added" is then everything that changed a count, "skipped" everything else read. */
function copied(out) {
  const res = {};
  for (const m of out.matchAll(/^([a-z][a-z-]*): read (\d+): (.*)$/gm)) {
    const n = (label) => +(new RegExp(`(\\d+) ${label}`).exec(m[3])?.[1] ?? 0);
    if (!/\d+ added/.test(m[3])) continue;
    res[m[1]] = m[1] === "search-stat"
      ? { read: +m[2], added: n("added") + n("merged into") + n("counted more since"), skipped: n("already there") + n("not taken") + n("over the workspace's cap"), line: m[0] }
      : { read: +m[2], added: n("added"), skipped: n("already there"), line: m[0] };
  }
  return res;
}
/** The dry run, the copy, and the copy again: the second copy must add nothing. Returns the copy's lines. */
async function dryCopyAgain(script, args = []) {
  const dry = await tool(script, [...args, "--dry-run"]);
  const first = await tool(script, args);
  const again = await tool(script, args);
  const a = copied(first), b = copied(again);
  for (const [c, n] of Object.entries(b)) must(n.added === 0, `${script} run again added ${n.added} ${c} row(s): a second run must copy nothing new`);
  // every row read is copied or already there; one left behind (a row with no workspace, say) is the operator's to settle first
  for (const [c, n] of Object.entries(a)) must(n.added + n.skipped === n.read, `${script} left ${c} rows behind: ${n.line}`);
  const unfiled = first.split("\n").filter((l) => /had no tenant and were left/.test(l));
  must(unfiled.length === 0, `${script} left rows with no workspace behind (the operator files them with --default-tenant <key>, or decides to leave them):\n${unfiled.join("\n")}`);
  return [`dry run: ${lastLines(dry, 6)}`, `copy: ${lastLines(first, 8)}`, `again: ${Object.entries(b).map(([c, n]) => `${c} ${n.skipped} already there`).join(", ") || lastLines(again, 3)}`].join("\n");
}
const lastLines = (s, n) => s.split("\n").filter(Boolean).slice(-n).join(" | ");
const FORM_KINDS = ["complaint", "application", "registration", "contact-message"];
/** A forms tool's dry run: it must read each inbox's submissions the inventory has from that engine (rows with this id field). */
async function dryRunReads(script, idField) {
  const out = await tool(script, ["--dry-run"]);
  const inv = JSON.parse(readFileSync(INV_BEFORE, "utf8"));
  const problems = [];
  for (const kind of FORM_KINDS) {
    const want = Object.values(inv.tenants ?? {}).flatMap((t) => t[kind] ?? []).filter((r) => r[idField] !== undefined && r[idField] !== null).length;
    const got = new RegExp(`^${kind}: read (\\d+)`, "m").exec(out);
    if (!got) { if (want) problems.push(`${kind}: no line, ${want} expected`); continue; }
    if (+got[1] !== want) problems.push(`${kind}: read ${got[1]}, the inventory has ${want}`);
  }
  for (const l of out.split("\n")) if (/had no tenant/.test(l)) problems.push(`${l.trim()} (settled before P9 with --default-tenant <key>)`);
  must(problems.length === 0, `${script} --dry-run: ${problems.join("; ")}\n${lastLines(out, 8)}`);
  return lastLines(out, 6);
}
/** A forms tool's --move: each old submission is copied with its file, then deleted from the engine; run again, it finds none. */
async function moveAndAgain(script) {
  const first = await tool(script, ["--move"]);
  for (const [c, n] of Object.entries(copied(first))) {
    must(n.added + n.skipped === n.read, `${script} --move left ${c} rows behind: ${n.line}`);
    must(+(/(\d+) deleted from/.exec(n.line)?.[1] ?? -1) === n.read, `${script} --move did not delete every ${c} row it read: ${n.line}`);
  }
  const unfiled = first.split("\n").filter((l) => /had no tenant/.test(l));
  must(unfiled.length === 0, `${script} --move left submissions with no workspace in the engine:\n${unfiled.join("\n")}`);
  const again = await tool(script, ["--move"]);
  const left = [...again.matchAll(/^([a-z][a-z-]*): read (\d+)/gm)].filter((m) => +m[2] > 0);
  must(left.length === 0, `${script} --move run again still found ${left.map((m) => `${m[2]} ${m[1]}`).join(", ")} in the engine`);
  return `${lastLines(first, 6)}\nagain: nothing left in the engine`;
}

async function compare(kinds) {
  const inv = JSON.parse(readFileSync(INV_BEFORE, "utf8"));
  const r = await compareWithControl(inv, { control: CONTROL, serviceToken: S.service, adminToken: S.admin, kinds });
  must(r.results.length > 0, `the inventory holds none of ${kinds.join(", ")}`);
  if (!r.ok) throw new Error(r.lines.filter((l) => l.startsWith("FAIL")).join("\n"));
  return r.lines.join("\n");
}

const site = (extra = {}) => ({ STRAPI_URL: STRAPI, ...(WP ? { WORDPRESS_URL: WP.url } : {}), ...extra });
const builds = [];
async function build(label, env) {
  const b = await buildSite(label, { work: WORK, env: site(env), checkExport: CHECK_EXPORT });
  builds.push({ label, env: describeEnv(env) + (b.retried ? ` (${b.retried})` : "") });
  return `${b.seconds} s, settings: ${describeEnv(env)}${b.retried ? `; ${b.retried}` : ""}`;
}
async function sameBuild(a, b) {
  const d = await diffBuilds(join(WORK, "builds", a), join(WORK, "builds", b), WORK, `${a}-${b}`);
  must(d.same, `${b} differs from ${a}: ${d.summary}\n${d.out.split("\n").filter((l) => l.startsWith("  - ")).slice(0, 12).join("\n")}`);
  return `${b} = ${a}: ${d.summary}`;
}

/** Studio, signed in with a password, as a person of the workspace (Strapi's seeded editors). */
async function studioAs(tenant) {
  const who = { dga: ["dga-editor@dga.local", S.dgaEditor], pea: ["pea-editor@pea.local", S.peaEditor] }[tenant];
  if (!who) throw new Error(`no password sign-in for ${tenant}`);
  const s = await passwordSignIn(STUDIO, who[0], who[1]);
  must(s.status === 200, `Studio's password sign-in as ${who[0]}: HTTP ${s.status} ${JSON.stringify(s.json)}`);
  return s.jar;
}
/** Every row Studio lists for a content type, as this session sees it, and the total it gives ({ data, total, pageCount }). */
async function studioRows(jar, uid) {
  const rows = [];
  let total = 0;
  for (let page = 1; page < 50; page++) {
    const r = await browse(`${STUDIO}/api/cms/entries/${encodeURIComponent(uid)}?page=${page}&pageSize=100`, jar);
    must(r.status === 200, `Studio GET /api/cms/entries/${uid}: HTTP ${r.status} ${r.text.slice(0, 300)}`);
    const got = r.json?.data ?? [];
    rows.push(...got);
    total = r.json?.total ?? rows.length;
    if (page >= (r.json?.pageCount ?? 1) || !got.length) break;
  }
  return { rows, total };
}
/** Every id Studio lists for a content type, as this session sees it. */
async function studioIds(jar, uid) {
  return new Set((await studioRows(jar, uid)).rows.map((x) => x.documentId ?? x.id));
}
/** What Studio shows a workspace's people of the visitors' statistics: how many cookie choices, and each search's count (by
 *  language and query as webx-control keys them: spaces collapsed, lower case, so the two sides can be put next to each other). */
const queryKey = (locale, q) => `${locale ?? ""}|${String(q ?? "").split(/\s+/).filter(Boolean).join(" ").toLowerCase()}`;
async function studioStatistics(tenant) {
  const jar = (await orgSignIn(tenant, staffOf(tenant))).jar;
  const consent = (await studioRows(jar, "api::consent-log.consent-log")).total;
  const searches = new Map();
  for (const r of (await studioRows(jar, "api::search-stat.search-stat")).rows) {
    const k = queryKey(r.locale, r.query);
    searches.set(k, (searches.get(k) ?? 0) + (r.count ?? 0));
  }
  return { consent, searches };
}
function sameSearches(want, got) {
  const out = [];
  for (const k of new Set([...want.keys(), ...got.keys()])) if ((want.get(k) ?? 0) !== (got.get(k) ?? 0)) out.push(`"${k}": ${want.get(k) ?? 0} expected, ${got.get(k) ?? 0} shown`);
  return out;
}
/** Studio lists every row the inventory holds of a kind for this workspace (read through whatever Studio reads now). */
async function studioListsAll(tenant, kind, uid) {
  const inv = JSON.parse(readFileSync(INV_BEFORE, "utf8"));
  const want = (inv.tenants?.[tenant]?.[kind] ?? []).map((r) => r.documentId).filter(Boolean);
  // the old sign-in until the workspaces sign in through webx-control alone (P7), then the organisation's
  const jar = studioOn.WEBX_CONTROL_IDENTITY === "control" ? (await orgSignIn(tenant, staffOf(tenant))).jar : await studioAs(tenant);
  const { rows } = await studioRows(jar, uid);
  const ids = new Set(rows.map((x) => x.documentId ?? x.id));
  const missing = want.filter((id) => !ids.has(id));
  must(missing.length === 0, `Studio (${tenant}) does not list ${missing.length} of ${want.length} ${kind} row(s): ${missing.slice(0, 5).join(", ")}`);
  must(rows.length === ids.size, `Studio (${tenant}) lists ${rows.length} ${kind} row(s) for ${ids.size} id(s): one shows twice`);
  return `Studio lists all ${want.length} of ${tenant}'s ${kind} row(s), each once (${ids.size} in all)`;
}

/** Where two answers differ, leaving out each store's own bookkeeping (row ids and times), or null when they are the same. */
function settingsDiff(a, b, path = "") {
  const OWN = new Set(["id", "createdAt", "updatedAt", "publishedAt", "createdBy", "updatedBy", "locale", "localizations"]);
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path || "(top)"}: ${a.length} item(s), now ${b.length}`;
    for (let i = 0; i < a.length; i++) { const d = settingsDiff(a[i], b[i], `${path}[${i}]`); if (d) return d; }
    return null;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (OWN.has(k)) continue;
      const d = settingsDiff(a[k] ?? null, b[k] ?? null, path ? `${path}.${k}` : k);
      if (d) return d;
    }
    return null;
  }
  return JSON.stringify(a) === JSON.stringify(b) ? null : `${path || "(top)"}: was ${JSON.stringify(a)?.slice(0, 120)}, now ${JSON.stringify(b)?.slice(0, 120)}`;
}

const strapiJwt = async () => {
  const r = await call("POST", `${STRAPI}/admin/login`, { body: { email: SCHEDULER_EMAIL, password: S.scheduler }, headers: { "X-Internal-Secret": S.internal } });
  must(r.json?.data?.token, `Strapi's /admin/login as the scheduler: HTTP ${r.status}`);
  return r.json.data.token;
};

/** The workspace registry as the public site reads it: webx-control's answers must be Strapi's (keys, resolve per locale). */
async function registryParity() {
  const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((kk) => [kk, x[kk]])) : x));
  const a = await call("GET", `${STRAPI}/api/tenants/keys`), b = await call("GET", `${CONTROL}/api/tenants/keys`);
  must(a.status === 200 && b.status === 200, `tenant keys: Strapi ${a.status}, webx-control ${b.status}`);
  must(JSON.stringify(a.json) === JSON.stringify(b.json), `tenant keys differ: Strapi ${JSON.stringify(a.json)}, webx-control ${JSON.stringify(b.json)}`);
  let n = 0;
  for (const t of a.json.data) for (const locale of ["th", "en"]) {
    const x = await call("GET", `${STRAPI}/api/tenants/resolve?tenant=${t.key}&locale=${locale}`);
    const y = await call("GET", `${CONTROL}/api/tenants/resolve?tenant=${t.key}&locale=${locale}`);
    must(x.status === y.status && canon(x.json) === canon(y.json), `resolve ${t.key} ${locale} differs (Strapi ${x.status}, webx-control ${y.status})`);
    n++;
  }
  return `${a.json.data.length} workspace(s) (${a.json.data.map((t) => t.key).join(", ")}), ${n} resolve answers the same`;
}

// identity: the mock organisation provider and the workspaces' sign-in settings
let idp = null;
async function identity(tenant) {
  const r = await call("GET", `${CONTROL}/admin/tenants/${tenant}/identity`, { token: S.admin });
  return r.status === 200 ? r.json?.data ?? null : null;
}
/** Sets a workspace's mode, keeping its provider (the migrated one, or the mock when it has none) and its other settings. */
async function setMode(tenant, mode) {
  const cur = (await identity(tenant)) ?? {};
  const body = { mode };
  for (const k of ["issuer", "clientId", "allowJit", "jitRole", "requireVerifiedEmail", "mfaRequired", "mfaRequiredAt", "acceptIdpMfa"]) if (cur[k] !== undefined && cur[k] !== null) body[k] = cur[k];
  if (!body.issuer || body.issuer !== idp.issuer) { body.issuer = idp.issuer; body.clientId = idp.clientId; body.clientSecret = idp.clientSecret; }
  const r = await call("PUT", `${CONTROL}/admin/tenants/${tenant}/identity`, { token: S.admin, body });
  must(r.status === 200 || r.status === 201, `PUT /admin/tenants/${tenant}/identity ${mode}: HTTP ${r.status} ${r.text.slice(0, 300)}`);
  return r.json?.data;
}
function peopleOf(tenant) {
  const inv = JSON.parse(readFileSync(INV_BEFORE, "utf8"));
  return inv.tenants?.[tenant]?.people ?? [];
}
/** The workspace's most senior person who still signs in (an admin where there is one): Studio shows them everything of it. */
function staffOf(tenant) {
  const rank = ["admin", "editor", "author", "viewer"];
  const at = (r) => (rank.indexOf(r) + 1) || rank.length + 1;
  const p = peopleOf(tenant).filter((x) => x.expect && x.active !== false).sort((a, b) => at(a.expect) - at(b.expect))[0];
  must(p, `the inventory has no one of ${tenant} who signs in`);
  return p;
}
function totpSecretOf(email) {
  const inv = JSON.parse(readFileSync(INV_BEFORE, "utf8"));
  for (const t of Object.values(inv.tenants ?? {})) for (const m of t.mfa ?? []) if (String(m.email).toLowerCase() === email.toLowerCase()) return m.secretForTest;
  return undefined;
}
/** A person of the workspace signs in through its organisation provider and gets a session for it with the role they should have. */
async function orgSignIn(tenant, person) {
  const s = await organisationSignIn(STUDIO, idp, tenant, person.email, { totpSecret: totpSecretOf(person.email) });
  must(s.ok, `${person.email} could not sign in to ${tenant} through webx-control (ended at ${s.url}, HTTP ${s.status}):\n${s.hops.join("\n")}`);
  must(s.claims?.tid === tenant, `${person.email}'s session is for ${s.claims?.tid}, not ${tenant}`);
  if (person.expect) must(s.claims?.role === person.expect, `${person.email} signed in to ${tenant} as ${s.claims?.role}, expected ${person.expect}`);
  return s;
}

// ---------------------------------------------------------------------------------------------------------------- the phases
const studioOn = {}; // Studio's switches so far: each phase adds to them
const strapiOn = {};
const wordpressOn = {};
const siteOn = {}; // the public-site build's
let statsBefore = null; // what Studio showed of cookie choices and searches once they were copied (P9), for P10
const TENANTS_STRAPI = ["dga", "pea"];
const TENANTS_WP = WP ? ["orst", "royalsociety"] : [];
const ALL_TENANTS = [...TENANTS_STRAPI, ...TENANTS_WP];

try {
  await phase("P0", "The old setup, with every kind of data in it", async () => {
    await step("Strapi starts with the old settings (its bootstrap seeds the four workspaces)", async () => `ready in ${await strapi.start({})} s`);
    if (HUB) await step("a stand-in DGA hub for the hub template's pages", () => tool("e2e/support/seed-stand-in-hub.mjs", [], { env: { STRAPI_SCHEDULER_PASSWORD: S.scheduler, WEBX_INTERNAL_SECRET: S.internal } }).then((o) => lastLines(o, 2)));
    await step("Studio starts with the old settings", async () => `ready in ${await studio.start({})} s`);
    if (WP) await step("WordPress runs with the old settings", async () => `ready in ${await wordpress.start({})} s`);
    await step("data in the old layout for every workspace (seed-old-state.mjs), and the inventory of it", async () => {
      const out = await tool("e2e/migration/seed-old-state.mjs", ["--inventory", INV_BEFORE], {
        env: {
          STRAPI_SCHEDULER_EMAIL: SCHEDULER_EMAIL, STRAPI_SCHEDULER_PASSWORD: S.scheduler, WEBX_STUDIO_URL: STUDIO,
          // the seed's own stand-in provider, for pea's old SSO (P7 starts the rehearsal's on --idp-port)
          SEED_OIDC_PORT: String(PORT.idp + 1),
          DGA_EDITOR_PASSWORD: S.dgaEditor, PEA_EDITOR_PASSWORD: S.peaEditor,
          ...(WP ? { WP_ADMIN_USER: WP.user, WP_ADMIN_APP_PASSWORD: WP.appPassword } : {}),
        },
      });
      const c = counts(JSON.parse(readFileSync(INV_BEFORE, "utf8")));
      return `${lastLines(out, 3)}\n${Object.entries(c).map(([t, k]) => `${t}: ${Object.entries(k).filter(([, n]) => n).map(([kind, n]) => `${n} ${kind}`).join(", ")}`).join("\n")}`;
    });
    await step("build B0: the public sites as they are today", () => build("B0", {}));
  });

  await phase("P1", "Keys, webx-control, and the workspace registry", async () => {
    await step("Strapi's workspaces exported (rust-engine/tools/export-snapshot.mjs)", () => tool("rust-engine/tools/export-snapshot.mjs", ["--strapi", STRAPI, "--out", SNAPSHOT]).then((o) => lastLines(o, 2)));
    await step("imported into a new webx-control database (webx-control import --snapshot)", async () => {
      const r = await run(controlExe, ["import", "--snapshot", SNAPSHOT, "--db", CONTROL_DB], { log: join(LOGS, "tools.log") });
      must(r.code === 0, `import exited ${r.code}: ${r.out.slice(-1500)}`);
      return lastLines(r.out, 2);
    });
    await step("webx-control starts (keys: secret key, PII key = Strapi's, five tokens)", async () => `ready in ${await control.start({})} s`);
    await step("webx-control answers the tenant routes exactly as Strapi does", registryParity);
    await step("build B1: the workspaces read from webx-control", async () => {
      siteOn.WEBX_CONTROL_URL = CONTROL;
      const before = (await call("GET", `${CONTROL}/_health`)).json?.served ?? 0;
      const d = await build("B1", { ...siteOn });
      const after = (await call("GET", `${CONTROL}/_health`)).json?.served ?? 0;
      must(after > before, "the build asked webx-control nothing: WEBX_CONTROL_URL did not reach it");
      return `${d}; webx-control answered ${after - before} tenant request(s)`;
    });
    await step("B1 is the same as B0", () => sameBuild("B0", "B1"));
  });

  await phase("P2", "Bookkeeping: the audit log, page templates and versions, threads, reviews, releases (C3)", async () => {
    await step("migrate-audit: dry run, copy, copy again", async () => {
      const inv = JSON.parse(readFileSync(INV_BEFORE, "utf8"));
      const expected = Object.values(inv.tenants).reduce((n, t) => n + (t["audit-log"]?.length ?? 0), 0);
      const dry = await tool("webx-control/tools/migrate-audit.mjs", ["--dry-run"]);
      const inStrapi = +(/dry run: (\d+) row/.exec(dry)?.[1] ?? -1);
      must(inStrapi >= expected, `the dry run saw ${inStrapi} audit row(s); the inventory holds ${expected}`);
      const first = await tool("webx-control/tools/migrate-audit.mjs");
      const again = await tool("webx-control/tools/migrate-audit.mjs");
      const m1 = /read (\d+) row\(s\) from Strapi: (\d+) added, (\d+) already there/.exec(first), m2 = /read (\d+) row\(s\) from Strapi: (\d+) added, (\d+) already there/.exec(again);
      must(m1 && +m1[2] === inStrapi, `the copy: ${first}`);
      must(m2 && +m2[2] === 0, `run again, it added rows: ${again}`);
      return `${inStrapi} row(s): ${first}; again: ${again}`;
    });
    await step("migrate-records (page-template, page-version, agent-thread, review, release): dry run, copy, copy again", () => dryCopyAgain("webx-control/tools/migrate-records.mjs"));
    await step("webx-control holds every row the old side had", () => compare(["audit-log", "page-template", "page-version", "agent-thread", "review", "release"]));
    await step("switch: Studio and Strapi use webx-control (WEBX_CONTROL_URL, WEBX_CONTROL_SERVICE_TOKEN)", async () => {
      Object.assign(studioOn, { WEBX_CONTROL_URL: CONTROL, WEBX_CONTROL_SERVICE_TOKEN: S.service });
      Object.assign(strapiOn, { WEBX_CONTROL_URL: CONTROL, WEBX_CONTROL_SERVICE_TOKEN: S.service });
      const a = await strapi.restart(strapiOn), b = await studio.restart(studioOn);
      return `Strapi ready in ${a} s, Studio in ${b} s`;
    });
    await step("Studio shows the moved page versions (now read from webx-control)", () => studioListsAll("dga", "page-version", "api::page-version.page-version"));
    await step("rollback: both without the switch, and Studio shows Strapi's copy", async () => {
      await strapi.restart({}); await studio.restart({});
      return studioListsAll("dga", "page-version", "api::page-version.page-version");
    });
    await step("switch on again", async () => { await strapi.restart(strapiOn); await studio.restart(studioOn); return studioListsAll("pea", "page-version", "api::page-version.page-version"); });
  });

  await phase("P3", "What webx-control holds from now on, one type at a time: field policies, menu items, workspace records", async () => {
    await step("field-policy: dry run, copy, copy again; then compared", async () => `${await dryCopyAgain("webx-control/tools/migrate-records.mjs", ["--types", "field-policy"])}\n${await compare(["field-policy"])}`);
    await step("switch: WEBX_CONTROL_HOLDS=field-policy on Studio, and on Strapi with its engine token", async () => {
      studioOn.WEBX_CONTROL_HOLDS = "field-policy";
      // Strapi reads a held field policy from webx-control with the engine token; it also turns on its acting-token check (C4
      // step 8), which believes the old headers for every workspace still on legacy, as all are now
      Object.assign(strapiOn, { WEBX_CONTROL_HOLDS: "field-policy", WEBX_CONTROL_ENGINE_TOKEN: S.engine });
      await strapi.restart(strapiOn); await studio.restart(studioOn);
      return studioListsAll("dga", "page-version", "api::page-version.page-version");
    });
    await step("menu-item: dry run, copy, copy again; then compared", async () => `${await dryCopyAgain("webx-control/tools/migrate-records.mjs", ["--types", "menu-item"])}\n${await compare(["menu-item"])}`);
    await step("switch: WEBX_CONTROL_HOLDS adds menu-item (Studio, Strapi, the public-site build)", async () => {
      studioOn.WEBX_CONTROL_HOLDS = strapiOn.WEBX_CONTROL_HOLDS = siteOn.WEBX_CONTROL_HOLDS = "field-policy,menu-item";
      await strapi.restart(strapiOn); await studio.restart(studioOn);
      return "ok";
    });
    await step("tenant: dry run, copy, copy again", () => dryCopyAgain("webx-control/tools/migrate-records.mjs", ["--types", "tenant"]));
    let settingsBefore;
    await step("switch: WEBX_CONTROL_HOLDS adds tenant on Studio; the workspace's settings read the same", async () => {
      const jar = await studioAs("dga");
      settingsBefore = (await browse(`${STUDIO}/api/cms/tenants`, jar)).json;
      studioOn.WEBX_CONTROL_HOLDS = "field-policy,menu-item,tenant";
      await studio.restart(studioOn);
      const after = (await browse(`${STUDIO}/api/cms/tenants`, await studioAs("dga"))).json;
      const d = settingsDiff(settingsBefore, after);
      must(!d, `Studio's /api/cms/tenants changed: ${d}`);
      return "Studio's workspace settings read the same from webx-control";
    });
    await step("build B2: menus from webx-control (WEBX_CONTROL_HOLDS=menu-item)", () => build("B2", { ...siteOn }));
    await step("B2 is the same as B0", () => sameBuild("B0", "B2"));
    await step("rollback: Studio without WEBX_CONTROL_HOLDS reads the workspace from Strapi again, then on again", async () => {
      await studio.restart({ ...studioOn, WEBX_CONTROL_HOLDS: undefined });
      const back = (await browse(`${STUDIO}/api/cms/tenants`, await studioAs("dga"))).json;
      const d = settingsDiff(settingsBefore, back);
      must(!d, `after the rollback Studio's workspace settings differ: ${d}`);
      await studio.restart(studioOn);
      return "ok";
    });
  });

  // The visitors' forms are only tried here. A submission is something people work on (its stage, its notes), so it is never in
  // two places that can both be changed: it is moved (copied, then deleted from the engine) in one go at P9, just before the
  // public sites send new ones to webx-control, which then knows every old reference before it gives out a new one. Cookie
  // choices and search statistics wait for P9 too: the public sites post them to Strapi until B3.
  await phase("P4", "Visitors' forms: the settings and the dry runs (C5)", async () => {
    if (WP) await step("form settings for the WordPress workspaces (their reference prefixes, where notices go)", async () => {
      for (const [t, prefix] of [["orst", "ORST"], ["royalsociety", "RS"]]) {
        const r = await call("PUT", `${CONTROL}/admin/tenants/${t}/forms`, { token: S.admin, body: { refPrefix: prefix, notifyEmail: `forms@${t}.local` } });
        must(r.ok, `PUT /admin/tenants/${t}/forms: HTTP ${r.status} ${r.text.slice(0, 200)}`);
      }
      return "orst ORST, royalsociety RS";
    });
    await step("migrate-forms --dry-run (Strapi's four inboxes)", () => dryRunReads("webx-control/tools/migrate-forms.mjs", "documentId"));
    if (WP) await step("migrate-wp-forms --dry-run (WordPress's three inboxes; it decrypts with WEBX_WP_PII_KEY, so the key is checked)", () => dryRunReads("webx-control/tools/migrate-wp-forms.mjs", "wpId"));
  });

  // The queue first, then its schedules: copied before the switch, a schedule could still run from Strapi's copy and move on
  // there, and the copy never overwrites what webx-control already holds.
  await phase("P5", "The job queue, then the assistant's schedules (C5)", async () => {
    await step("no job is waiting, running or paused in Strapi's queue (jobs are not copied: the queue switches between them; up to 3 minutes)", async () => {
      const jwt = await strapiJwt();
      const open = ["queued", "running", "paused"].map((x, i) => `filters[runState][$in][${i}]=${x}`).join("&");
      for (let i = 0; ; i++) {
        const r = await call("GET", `${STRAPI}/content-manager/collection-types/api::agent-job.agent-job?page=1&pageSize=100&${open}`, { token: jwt, headers: { "X-Internal-Secret": S.internal } });
        must(r.ok, `Strapi's agent jobs: HTTP ${r.status} ${r.text.slice(0, 200)}`);
        const left = r.json?.results ?? [];
        if (!left.length) break;
        must(i < 36, `${left.length} job(s) still open in Strapi after 3 minutes: ${left.map((j) => `${j.documentId} ${j.runState}`).join(", ")}`);
        await new Promise((ok) => setTimeout(ok, 5_000));
      }
      const running = await all(`${CONTROL}/internal/jobs?runState=running`, S.service);
      must(running.length === 0, `${running.length} job(s) running in webx-control`);
      return "none open";
    });
    await step("switch: WEBX_CONTROL_QUEUE=1 on Studio", async () => { studioOn.WEBX_CONTROL_QUEUE = "1"; return `Studio ready in ${await studio.restart(studioOn)} s`; });
    await step("migrate-records (agent-schedule), at once: dry run, copy, copy again; then compared", async () => `${await dryCopyAgain("webx-control/tools/migrate-records.mjs", ["--types", "agent-schedule"])}\n${await compare(["agent-schedule"])}`);
  });

  await phase("P6", "People, roles, sign-in settings and second factors (C4 steps 3 and 4)", async () => {
    await step("migrate-users: dry run (who keeps managing each workspace), copy, copy again", async () => {
      const dry = await tool("webx-control/tools/migrate-users.mjs", ["--dry-run"]);
      await tool("webx-control/tools/migrate-users.mjs");
      await tool("webx-control/tools/migrate-users.mjs");
      return dry.split("\n").filter((l) => /^\s+[a-z0-9-]+: \d+ member/.test(l) || /no longer/.test(l)).slice(0, 12).join("\n");
    });
    await step("migrate-mfa: dry run, copy, copy again", async () => {
      const dry = await tool("webx-control/tools/migrate-mfa.mjs", ["--dry-run"]);
      const first = await tool("webx-control/tools/migrate-mfa.mjs");
      const again = await tool("webx-control/tools/migrate-mfa.mjs");
      return `${lastLines(dry, 2)}\n${lastLines(first, 2)}\nagain: ${lastLines(again, 2)}`;
    });
    await step("webx-control has every person with the role they should have, the custom roles, second factors and sign-in settings; nobody off the rosters", () => compare(["people", "custom-role", "mfa", "sso", "outsiders"]));
  });

  await phase("P7", "Signing in through webx-control, one workspace at a time (C4 steps 6 to 9)", async () => {
    await step("the organisation provider (a stand-in) knows every person", async () => {
      const { startMockOidc } = await import("../support/mock-oidc.mjs");
      const inv = JSON.parse(readFileSync(INV_BEFORE, "utf8"));
      const emails = new Set(["dga-editor@dga.local", "pea-editor@pea.local"]);
      for (const t of Object.values(inv.tenants)) for (const p of t.people ?? []) emails.add(String(p.email).toLowerCase());
      idp = await startMockOidc({ port: PORT.idp, users: [...emails].map((email) => ({ email })) });
      idp.clientId ??= "webx-studio"; idp.clientSecret ??= "mock-secret";
      return `${idp.issuer}, ${emails.size} people`;
    });
    await step("switch: Studio signs in through webx-control (WEBX_CONTROL_IDENTITY=both) and says the engines check acting tokens", async () => {
      Object.assign(studioOn, { WEBX_CONTROL_IDENTITY: "both", WEBX_CONTROL_AUTH_TOKEN: S.auth, WEBX_ENGINE_CHECKS_ACTING: "1", ...(WP ? { WEBX_WORDPRESS_CHECKS_ACTING: "1" } : {}) });
      if (WP) {
        Object.assign(wordpressOn, { WEBX_CONTROL_URL: CONTROL_FROM_WORDPRESS, WEBX_CONTROL_ENGINE_TOKEN: S.engine });
        await wordpress.restart(wordpressOn);
      }
      return `Studio ready in ${await studio.restart(studioOn)} s`;
    });
    for (const t of ["pea", "dga", ...TENANTS_WP]) {
      const people = peopleOf(t).filter((p) => p.expect && p.active !== false);
      await step(`${t}: both ways in (mode both): each person through the provider with their role; the old way still works`, async () => {
        must(people.length > 0, `the inventory names nobody of ${t} with an expected role`);
        await setMode(t, "both");
        const lines = [];
        for (const p of people) { const s = await orgSignIn(t, p); lines.push(`${p.email} ${s.claims.role}`); }
        if (TENANTS_STRAPI.includes(t)) await studioAs(t);
        if (WP_EDITOR?.tenant === t) {
          const o = await passwordSignIn(STUDIO, WP_EDITOR.login, WP_EDITOR.appPassword, { engine: "wordpress" });
          must(o.status === 200, `${WP_EDITOR.login}'s old sign-in (a WordPress application password) answered ${o.status} in mode both: ${JSON.stringify(o.json)}`);
          lines.push(`${WP_EDITOR.login} the old way too`);
        }
        return lines.join(", ");
      });
      await step(`${t}: rollback to legacy and back`, async () => {
        await setMode(t, "legacy");
        const s = await organisationSignIn(STUDIO, idp, t, people[0].email);
        if (TENANTS_STRAPI.includes(t)) await studioAs(t);
        await setMode(t, "both");
        return `legacy: through webx-control ${s.ok ? "still signed in (the old SSO)" : "refused"}, the old sign-in works; both again`;
      });
    }
    await step("switch: WEBX_CONTROL_IDENTITY=control on Studio (refuses the old sign-in to a workspace in control mode)", async () => { studioOn.WEBX_CONTROL_IDENTITY = "control"; return `Studio ready in ${await studio.restart(studioOn)} s`; });
    for (const t of ["pea", "dga", ...TENANTS_WP]) {
      await step(`${t}: through webx-control alone (mode control); the old sign-in refused`, async () => {
        await setMode(t, "control");
        const p = peopleOf(t).find((x) => x.expect && x.active !== false);
        const s = await orgSignIn(t, p);
        if (TENANTS_STRAPI.includes(t)) {
          const who = { dga: ["dga-editor@dga.local", S.dgaEditor], pea: ["pea-editor@pea.local", S.peaEditor] }[t];
          const old = await passwordSignIn(STUDIO, who[0], who[1]);
          must(old.status === 403, `the old sign-in for ${who[0]} answered ${old.status}, expected 403 in control mode`);
        }
        if (WP_EDITOR?.tenant === t) {
          const old = await passwordSignIn(STUDIO, WP_EDITOR.login, WP_EDITOR.appPassword, { engine: "wordpress" });
          must(old.status === 403, `${WP_EDITOR.login}'s old sign-in (a WordPress application password) answered ${old.status}, expected 403 in control mode`);
        }
        // a call through Studio on the person's behalf reaches the engine with webx-control's acting token
        const r = await browse(`${STUDIO}/api/cms/entries/${encodeURIComponent("api::page-version.page-version")}?pageSize=5`, s.jar);
        must(r.status === 200, `as ${p.email}, Studio's list answered ${r.status}: ${r.text.slice(0, 200)}`);
        return `${p.email} signed in as ${s.claims.role}`;
      });
    }
    await note("someone with a second factor signs in with a code from their migrated authenticator", async () => {
      const inv = JSON.parse(readFileSync(INV_BEFORE, "utf8"));
      for (const [t, k] of Object.entries(inv.tenants)) for (const m of k.mfa ?? []) {
        if (!m.secretForTest) continue;
        const p = (k.people ?? []).find((x) => String(x.email).toLowerCase() === String(m.email).toLowerCase()) ?? { email: m.email };
        const s = await orgSignIn(t, p);
        return `${m.email} signed in to ${t} with a code`;
      }
      return "the inventory gives no authenticator secret to sign in with";
    });
  });

  await phase("P8", "Each workspace's own engine credential (C4 step 10)", async () => {
    for (const t of ALL_TENANTS) {
      const engine = TENANTS_STRAPI.includes(t) ? "strapi" : "wordpress";
      await step(`${t}: provision (dry run, then for real); Studio works for them through it; removed (the rollback) and provisioned again`, async () => {
        await tool("webx-control/tools/engine-credentials.mjs", ["provision", "--tenant", t, "--engine", engine, "--dry-run"]);
        await tool("webx-control/tools/engine-credentials.mjs", ["provision", "--tenant", t, "--engine", engine]);
        const kept = await call("GET", `${CONTROL}/admin/engines/${t}/credential`, { token: S.admin });
        must(kept.status === 200, `webx-control keeps no credential for ${t}: HTTP ${kept.status}`);
        const p = peopleOf(t).find((x) => x.expect && x.active !== false);
        const check = async () => {
          const s = await orgSignIn(t, p);
          const r = await browse(`${STUDIO}/api/cms/entries/${encodeURIComponent("api::page-version.page-version")}?pageSize=5`, s.jar);
          must(r.status === 200, `as ${p.email} Studio answered ${r.status}`);
        };
        await check();
        await tool("webx-control/tools/engine-credentials.mjs", ["remove", "--tenant", t, "--engine", engine]);
        await check();
        await tool("webx-control/tools/engine-credentials.mjs", ["provision", "--tenant", t, "--engine", engine]);
        await check();
        return `svc account on ${engine}; works with it, without it, and with it again`;
      });
    }
  });

  await phase("P9", "The old submissions move to webx-control, then the public sites send visitors' forms there (PUBLIC_CONTROL_URL)", async () => {
    await step("webx-control can send mail and knows the public sites' origins", async () => {
      return `ready in ${await control.restart({ WEBX_SMTP_URL: "smtp://127.0.0.1:2525", WEBX_PUBLIC_SITE_ORIGINS: "http://localhost:8080" })} s (mail goes to an address nothing listens on: notices wait in the outbox)`;
    });
    await step("migrate-forms --move: each of Strapi's submissions copied with its file, then deleted there; run again, none left", () => moveAndAgain("webx-control/tools/migrate-forms.mjs"));
    if (WP) await step("migrate-wp-forms --move: the same for WordPress's", () => moveAndAgain("webx-control/tools/migrate-wp-forms.mjs"));
    await step("webx-control holds every submission (personal data the same once decrypted) and its file", () => compare(FORM_KINDS));
    await step("Studio lists dga's complaints, each once", () => studioListsAll("dga", "complaint", "api::complaint.complaint"));
    await step("an old complaint is tracked by its reference through webx-control", async () => {
      const inv = JSON.parse(readFileSync(INV_BEFORE, "utf8"));
      const old = (inv.tenants?.dga?.complaint ?? []).find((r) => r.ref);
      must(old, "the inventory has no dga complaint with a reference");
      const r = await call("GET", `${CONTROL}/api/complaints/track/${encodeURIComponent(old.ref)}?tenant=dga`);
      must(r.status === 200 && String(r.json?.data?.ref ?? "").toUpperCase() === String(old.ref).toUpperCase(), `GET /api/complaints/track/${old.ref}?tenant=dga: HTTP ${r.status} ${r.text.slice(0, 200)}`);
      if (old.stage !== undefined) must(r.json.data.stage === old.stage, `${old.ref}: stage ${r.json.data.stage}, was ${old.stage}`);
      return `${old.ref}: found${old.stage !== undefined ? `, stage ${old.stage}` : ""}`;
    });
    await step("build B3 with PUBLIC_CONTROL_URL: the new baseline", async () => { siteOn.PUBLIC_CONTROL_URL = CONTROL; return build("B3", { ...siteOn }); });
    await note("B3 against B0: where they differ (by design: the forms' address)", async () => (await diffBuilds(join(WORK, "builds", "B0"), join(WORK, "builds", "B3"), WORK, "B0-B3")).summary);
    for (const t of ALL_TENANTS) {
      await step(`${t}: a complaint through webx-control's public route gets a reference`, async () => {
        const c = await call("GET", `${CONTROL}/api/captcha`);
        const [a, b] = String(c.json?.data?.question ?? "").match(/\d+/g)?.map(Number) ?? [];
        must(c.json?.data?.id && Number.isFinite(a + b), `the captcha: HTTP ${c.status}`);
        const r = await call("POST", `${CONTROL}/api/complaints?tenant=${t}`, { body: { data: { type: "complaint", subject: `Rehearsal ${t}`, detail: "A complaint made by the migration rehearsal.", anonymous: false, name: "Rehearsal Visitor", email: `visitor@${t}.local` }, captchaId: c.json.data.id, captchaAnswer: String(a + b) } });
        must(r.ok && (r.json?.data?.ref || r.json?.ref), `POST /api/complaints?tenant=${t}: HTTP ${r.status} ${r.text.slice(0, 300)}`);
        return `reference ${r.json?.data?.ref ?? r.json?.ref}`;
      });
    }
    // Cookie choices and searches now go to webx-control too: what Strapi took before is copied (each copy marked as Strapi's,
    // so Studio, which still reads Strapi's own, leaves the copies out and counts nothing twice).
    let shown = null;
    await step("what Studio shows dga's people of cookie choices and searches, before they are copied", async () => {
      shown = await studioStatistics("dga");
      return `${shown.consent} cookie choice(s), ${shown.searches.size} search(es)`;
    });
    await step("migrate-records (consent-log, search-stat): dry run, copy, copy again", () => dryCopyAgain("webx-control/tools/migrate-records.mjs", ["--types", "consent-log,search-stat"]));
    await step("webx-control holds every cookie choice and every search's counts; none that looks like personal data", () => compare(["consent-log", "search-stat"]));
    await step("Studio shows the same: each cookie choice and each search counted once", async () => {
      const now = await studioStatistics("dga");
      must(now.consent === shown.consent, `Studio lists ${now.consent} cookie choice(s), ${shown.consent} before the copy`);
      const d = sameSearches(shown.searches, now.searches);
      must(d.length === 0, `Studio's search counts changed with the copy:\n${d.slice(0, 10).join("\n")}`);
      return `${now.consent} cookie choice(s), ${now.searches.size} search(es), as before`;
    });
    statsBefore = shown;
  });

  await phase("P10", "webx-control owns them: the engines' copies switched off (WEBX_CONTROL_OWNS=1, C6)", async () => {
    // A visitor's browser can hold a page from before B3 for a while, and it still posts to Strapi: the copies and the move run
    // once more, last thing before Strapi's routes close, and take what came that way.
    const stale = { consentId: randomUUID(), query: "rehearsal stale page", locale: "th", subject: "Rehearsal: sent from a page from before B3" };
    await step("a visitor on a page from before B3 still posts to Strapi: a cookie choice, a search, a complaint", async () => {
      const c = await call("POST", `${STRAPI}/api/consent-logs?tenant=dga`, { body: { data: { consentId: stale.consentId, action: "accept_all", categories: { necessary: true, analytics: true, marketing: false }, language: stale.locale, path: "/", userAgent: "migration rehearsal" } } });
      must(c.ok, `Strapi POST /api/consent-logs: HTTP ${c.status} ${c.text.slice(0, 200)}`);
      const s = await call("POST", `${STRAPI}/api/search-stats/log?tenant=dga`, { body: { q: stale.query, locale: stale.locale, results: 2 } });
      must(s.ok, `Strapi POST /api/search-stats/log: HTTP ${s.status} ${s.text.slice(0, 200)}`);
      const q = await call("GET", `${STRAPI}/api/captcha`);
      const [a, b] = String(q.json?.data?.question ?? "").match(/\d+/g)?.map(Number) ?? [];
      must(q.json?.data?.id && Number.isFinite(a + b), `Strapi's captcha: HTTP ${q.status} ${q.text.slice(0, 200)}`);
      const f = await call("POST", `${STRAPI}/api/complaints?tenant=dga`, { body: { data: { type: "complaint", subject: stale.subject, detail: "A complaint the migration rehearsal sends to Strapi after the switch.", anonymous: false, name: "Late Visitor", email: "late-visitor@dga.local" }, captchaId: q.json.data.id, captchaAnswer: String(a + b) } });
      must(f.ok, `Strapi POST /api/complaints: HTTP ${f.status} ${f.text.slice(0, 300)}`);
      stale.ref = f.json?.data?.ref ?? f.json?.ref;
      return `Strapi took all three (complaint ${stale.ref ?? "with no reference shown"})`;
    });
    await step("migrate-records (consent-log, search-stat) once more, the last copy before the switch: it takes those two and nothing else", async () => {
      const out = await tool("webx-control/tools/migrate-records.mjs", ["--types", "consent-log,search-stat"]);
      const c = copied(out);
      for (const k of ["consent-log", "search-stat"]) must(c[k]?.added === 1, `${k}: ${c[k]?.line ?? lastLines(out, 4)} (1 new expected)`);
      const got = await all(`${CONTROL}/internal/records/consent-log?filter=${encodeURIComponent(`consentId:eq:${stale.consentId}`)}`, S.service);
      must(got.length === 1, `webx-control holds ${got.length} cookie choice(s) with the stale page's consentId`);
      return `${c["consent-log"].line}\n${c["search-stat"].line}`;
    });
    await step("migrate-forms --move once more: it moves that complaint and nothing else", async () => {
      const out = await tool("webx-control/tools/migrate-forms.mjs", ["--move"]);
      const c = copied(out);
      must(c.complaint?.added === 1 && /1 deleted from/.test(c.complaint.line), `complaint: ${c.complaint?.line ?? lastLines(out, 4)} (1 moved expected)`);
      for (const k of FORM_KINDS.filter((x) => x !== "complaint")) must(!c[k] || c[k].read === 0, `${k}: ${c[k]?.line} (nothing expected)`);
      const got = await all(`${CONTROL}/internal/records/complaint?filter=${encodeURIComponent("tenantKey:eq:dga")}`, S.service);
      must(got.some((r) => r.subject === stale.subject), "webx-control does not hold the late complaint");
      return c.complaint.line;
    });
    if (WP) await step("migrate-wp-forms --move once more: anything WordPress took since", () => moveAndAgain("webx-control/tools/migrate-wp-forms.mjs"));
    await step("webx-control still holds every submission", () => compare(FORM_KINDS));
    await step("switch: WEBX_CONTROL_OWNS=1 on Studio, Strapi and WordPress", async () => {
      studioOn.WEBX_CONTROL_OWNS = strapiOn.WEBX_CONTROL_OWNS = "1";
      await strapi.restart(strapiOn); await studio.restart(studioOn);
      if (WP) { wordpressOn.WEBX_CONTROL_OWNS = "1"; await wordpress.restart(wordpressOn); }
      return "ok";
    });
    const gone = async () => {
      const jwt = await strapiJwt();
      const paths = ["/api/complaints", "/api/consent-logs", "/api/search-stats/log", "/api/captcha"];
      for (const p of paths) { const r = await call(p.endsWith("/log") ? "POST" : "GET", STRAPI + p, { body: p.endsWith("/log") ? {} : undefined }); must(r.status === 410, `Strapi ${p}: ${r.status}, expected 410`); }
      for (const uid of ["api::audit-log.audit-log", "api::complaint.complaint", "api::agent-schedule.agent-schedule", "api::menu-item.menu-item"]) {
        const r = await call("GET", `${STRAPI}/content-manager/collection-types/${uid}`, { token: jwt, headers: { "X-Internal-Secret": S.internal } });
        must(r.status === 410, `Strapi's content-manager ${uid}: ${r.status}, expected 410`);
      }
      if (WP) { const r = await call("GET", `${WP.url}/webx/v1/captcha`); must(r.status === 410, `WordPress's captcha: ${r.status}, expected 410`); }
      return `${paths.length} Strapi routes, 4 content-manager types${WP ? ", WordPress's form routes" : ""}: 410 Gone`;
    };
    await step("the engines' moved routes answer 410 Gone", gone);
    await step("Studio lists dga's complaints from webx-control alone", async () => {
      const jar = (await orgSignIn("dga", staffOf("dga"))).jar;
      const ids = await studioIds(jar, "api::complaint.complaint");
      const inControl = await all(`${CONTROL}/internal/records/complaint?filter=${encodeURIComponent("tenantKey:eq:dga")}`, S.service);
      must(ids.size === inControl.length, `Studio lists ${ids.size}, webx-control holds ${inControl.length}`);
      return `${ids.size} complaint(s), each once`;
    });
    await step("Studio shows dga's cookie choices and searches from webx-control alone: as before, with the stale page's two", async () => {
      const now = await studioStatistics("dga");
      must(now.consent === statsBefore.consent + 1, `Studio lists ${now.consent} cookie choice(s); ${statsBefore.consent} before, and 1 since`);
      const want = new Map(statsBefore.searches);
      // a query that looks like personal data was never copied: with Strapi's switched off, Studio no longer shows it
      const inv = JSON.parse(readFileSync(INV_BEFORE, "utf8"));
      for (const r of inv.tenants?.dga?.["search-stat"] ?? []) if (r.personal) want.delete(queryKey(r.locale, r.query));
      const k = queryKey(stale.locale, stale.query);
      want.set(k, (want.get(k) ?? 0) + 1);
      const d = sameSearches(want, now.searches);
      must(d.length === 0, `Studio's search counts:\n${d.slice(0, 10).join("\n")}`);
      return `${now.consent} cookie choice(s), ${now.searches.size} search(es)`;
    });
    await step("build B4: the same as B3", async () => `${await build("B4", { ...siteOn })}\n${await sameBuild("B3", "B4")}`);
    await step("rollback: OWNS off on Strapi, its routes answer again; then on again", async () => {
      await strapi.restart({ ...strapiOn, WEBX_CONTROL_OWNS: undefined });
      const r = await call("GET", `${STRAPI}/api/captcha`);
      must(r.status !== 410, "with OWNS off Strapi's captcha still answers 410");
      await strapi.restart(strapiOn);
      return gone();
    });
  });

  await phase("P11", "Retiring the engines' own sign-in (C4 step 11; the soak shortened to 0 days for the rehearsal)", async () => {
    const keep = SCHEDULER_EMAIL;
    await step("retire-legacy: the dry run says what would change", async () => lastLines(await tool("webx-control/tools/retire-legacy.mjs", ["--keep", keep, "--soak-days", "0"]), 8));
    await step("retire-legacy --apply", async () => lastLines(await tool("webx-control/tools/retire-legacy.mjs", ["--keep", keep, "--soak-days", "0", "--apply"]), 8));
    await step("switch: WEBX_LEGACY_SIGN_IN=off on Studio and Strapi; Studio's WEBX_ENCRYPTION_KEY rotated", async () => {
      studioOn.WEBX_LEGACY_SIGN_IN = strapiOn.WEBX_LEGACY_SIGN_IN = "off";
      studio.baseEnv.WEBX_ENCRYPTION_KEY = S.studioKeyAfter;
      await strapi.restart(strapiOn); await studio.restart(studioOn);
      const r = await call("POST", `${STUDIO}/api/auth/login`, { body: { email: "dga-editor@dga.local", password: S.dgaEditor } });
      must(r.status === 410, `Studio's password sign-in answered ${r.status}, expected 410`);
      return "the old sign-in answers 410";
    });
    for (const t of ALL_TENANTS) await step(`${t}: everyone still signs in through webx-control`, async () => {
      const lines = [];
      for (const p of peopleOf(t).filter((x) => x.expect && x.active !== false)) { const s = await orgSignIn(t, p); lines.push(`${p.email} ${s.claims.role}`); }
      return lines.join(", ");
    });
    await step("purge-mfa: Strapi's old second-factor enrolments (dry run, then --apply; 0 days for the rehearsal)", async () => {
      const dry = await tool("webx-control/tools/retire-legacy.mjs", ["purge-mfa", "--after-days", "0"]);
      const done = await tool("webx-control/tools/retire-legacy.mjs", ["purge-mfa", "--after-days", "0", "--apply"]);
      return `${lastLines(dry, 3)}\n${lastLines(done, 3)}`;
    });
    await step("build B5: the same as B3", async () => `${await build("B5", { ...siteOn })}\n${await sameBuild("B3", "B5")}`);
  });
} finally {
  try { await idp?.stop?.(); } catch {}
  await cleanupAll();
  restoreFiles();
  afterword.push(flag("keep-strapi") ? `Strapi's database kept (--keep-strapi): ${STRAPI_DB}` : tidyStrapi("this run"));
  writeRedactedInventory();
  writeReport();
}

/** The upload files a Strapi database names (each file's url and its formats' urls, /uploads/<name>). */
function uploadsNamedIn(dbPath) {
  const from = createRequire(join(ROOT, "strapi-cms", "package.json"));
  let db;
  try { const { DatabaseSync } = from("node:sqlite"); db = new DatabaseSync(dbPath, { readOnly: true }); }
  catch { const Database = from("better-sqlite3"); db = new Database(dbPath, { readonly: true }); }
  const names = new Set();
  const add = (url) => { const m = /^\/uploads\/([^/?#]+)$/.exec(String(url ?? "")); if (m) names.add(decodeURIComponent(m[1])); };
  try {
    for (const r of db.prepare("SELECT url, formats FROM files").all()) {
      add(r.url);
      let f = r.formats;
      try { f = typeof f === "string" ? JSON.parse(f) : f; } catch { f = null; }
      for (const v of Object.values(f ?? {})) add(v?.url);
    }
  } finally { db.close(); }
  return names;
}

/** Removes the rehearsal's Strapi database and the upload files that run made; says what it did, or what it left and why. */
function tidyStrapi(whose) {
  if (!existsSync(STRAPI_DB) && !existsSync(UPLOADS_BEFORE)) return `Strapi's database: none left by ${whose}`;
  let removed = 0, left = "";
  try {
    if (existsSync(STRAPI_DB)) {
      // without the note of what was there before, no file is taken for the rehearsal's own
      const before = new Set(existsSync(UPLOADS_BEFORE) ? JSON.parse(readFileSync(UPLOADS_BEFORE, "utf8")) : existsSync(UPLOADS) ? readdirSync(UPLOADS) : []);
      for (const name of uploadsNamedIn(STRAPI_DB)) {
        if (before.has(name) || !existsSync(join(UPLOADS, name))) continue;
        rmSync(join(UPLOADS, name), { force: true });
        removed++;
      }
    }
    for (const f of [STRAPI_DB, `${STRAPI_DB}-journal`, `${STRAPI_DB}-wal`, `${STRAPI_DB}-shm`, UPLOADS_BEFORE]) rmSync(f, { force: true });
  } catch (e) {
    left = `; not finished (${e.message}): remove ${STRAPI_DB} and the uploads it names by hand`;
  }
  const said = `Strapi's database from ${whose} removed, with the ${removed} upload file(s) that run made${left}`;
  console.log(`[rehearsal] ${said}`);
  return said;
}

/** The inventory without its throwaway test secrets (an authenticator's, an SSO client's), for CI's report artifact. */
function writeRedactedInventory() {
  try {
    const strip = (v) => (Array.isArray(v) ? v.map(strip)
      : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /^(secretForTest|clientSecret)$/.test(k) && x ? "(left out)" : strip(x)]))
      : v);
    writeFileSync(join(WORK, "inventory-before.redacted.json"), `${JSON.stringify(strip(JSON.parse(readFileSync(INV_BEFORE, "utf8"))), null, 2)}
`);
  } catch {}
}

function writeReport() {
  const ok = phases.length > 0 && phases.every((p) => p.ok) && order(phases.at(-1).id) >= order(UNTIL);
  const lines = [`# Migration rehearsal: ${ok ? "passed" : "FAILED"}`, "",
    `${new Date().toISOString()}. Workspaces: ${ALL_TENANTS.join(", ")}${WP ? "" : " (WordPress not run: no WORDPRESS_URL)"}. Phases up to ${UNTIL}.`, "",
    "| Phase | | Time |", "|---|---|---|",
    ...phases.map((p) => `| ${p.id} ${p.title} | ${p.ok ? "passed" : "**failed**"} | ${p.seconds ?? "?"} s |`), ""];
  for (const p of phases) {
    lines.push(`## ${p.id} ${p.title}`, "");
    for (const s of p.steps) {
      lines.push(`- ${s.ok ? (s.note ? "note:" : "ok:") : "**FAILED:**"} ${s.text}${s.seconds !== undefined ? ` (${s.seconds} s)` : ""}`);
      if (s.detail) lines.push("", "  ```", ...String(s.detail).split("\n").slice(0, 40).map((l) => `  ${l}`), "  ```", "");
    }
    lines.push("");
  }
  lines.push("## Builds", "", ...builds.map((b) => `- ${b.label}: ${b.env}`), "");
  lines.push("## Afterwards", "", ...afterword.map((a) => `- ${a}`), "");
  const text = lines.join("\n");
  writeFileSync(join(WORK, "report.md"), text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
  say(`report: ${join(WORK, "report.md")}`);
  process.exitCode = ok ? 0 : 1;
}
