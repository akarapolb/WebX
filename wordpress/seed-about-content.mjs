// One-off migration: the About pages' structured sections for ORST and
// RoyalSociety — the timeline (timeline-event), the mission (mission-item)
// and the academic bureaus (org-unit) — plus ORST's About narrative (the
// "orst-about" page's own content). seed-royalsociety-layout.mjs and
// seed-orst-sources.mjs bind those About blocks to these post types, but no
// script created any posts of them, so on a fresh install the About pages
// showed those sections empty, and ORST's "overview" and "at-a-glance"
// blocks kept their bracketed placeholders (app/orst/[page]/page.tsx fills
// them from this page's content and from the timeline and org units).
//
// The starting content is the RoyalSociety template's own About items
// (public-site/templates/royalsociety/content/about.json: "about-intro",
// "history", "structure", "mission"), reused for ORST as the dev environment
// had it (ORST is the Royal Society's own office), except ORST's mission,
// which comes from ORST's about.json (its icons are in ORST's sprite). Thai
// only: the `_en` fields are left to editors.
//
// Run after seed-tenants.mjs and seed-orst-layout.mjs. Safe to re-run: an
// entry already there (same title, same tenant) and a page content someone
// has written are kept, not overwritten.
//
// Usage: node wordpress/seed-about-content.mjs

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function loadEnvLocal() {
  const envPath = path.join(repoRoot, "webx-studio", ".env.local");
  const out = {};
  try {
    for (const line of readFileSync(envPath, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2].trim();
    }
  } catch {}
  return out;
}

const envFile = loadEnvLocal();
const WORDPRESS_URL = (process.env.WORDPRESS_URL || envFile.WORDPRESS_URL || "http://localhost:8081/wp-json").replace(/\/$/, "");
const WP_USER = process.env.WORDPRESS_SCHEDULER_USERNAME || envFile.WORDPRESS_SCHEDULER_USERNAME;
const WP_PASS = process.env.WORDPRESS_SCHEDULER_APP_PASSWORD || envFile.WORDPRESS_SCHEDULER_APP_PASSWORD;
if (!WP_USER || !WP_PASS) {
  console.error("Missing WORDPRESS_SCHEDULER_USERNAME / WORDPRESS_SCHEDULER_APP_PASSWORD (checked env and webx-studio/.env.local)");
  process.exit(1);
}
const AUTH = "Basic " + Buffer.from(WP_USER + ":" + WP_PASS).toString("base64");

async function req(reqPath, opts = {}) {
  const r = await fetch(WORDPRESS_URL + reqPath, {
    ...opts,
    headers: { "Content-Type": "application/json", Authorization: AUTH, ...(opts.headers || {}) },
  });
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!r.ok) throw new Error(reqPath + " -> " + r.status + ": " + (body.message || text).slice(0, 300));
  return body;
}

async function wtenantId(key) {
  const terms = await req("/wp/v2/wtenant?per_page=100");
  const t = terms.find((x) => x.slug === key);
  if (!t) throw new Error('No wtenant term found for "' + key + '" (run seed-tenants.mjs first)');
  return t.id;
}

const about = (tenant) => JSON.parse(readFileSync(path.join(repoRoot, "public-site", "templates", tenant, "content", "about.json"), "utf8"));
const block = (page, id) => {
  const b = (page.blocks || []).find((x) => x.id === id);
  if (!b) throw new Error('about.json has no block "' + id + '"');
  return b;
};
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const rs = about("royalsociety");
const orst = about("orst");

const timeline = block(rs, "history").items.map((i, n) => ({
  title: i.title, content: i.body || "", acf: { year: i.year || "", status_label: i.statusLabel || "", order: n + 1 },
}));
const orgUnits = block(rs, "structure").items.map((i, n) => ({ title: i.title, content: i.body || "", acf: { order: n + 1 } }));
const mission = (page) => block(page, "mission").items.map((i, n) => ({
  title: i.title, content: i.body || "", acf: { icon: i.icon || "", order: n + 1 },
}));

const SECTIONS = {
  orst: { "timeline-event": timeline, "mission-item": mission(orst), "org-unit": orgUnits },
  royalsociety: { "timeline-event": timeline, "mission-item": mission(rs), "org-unit": orgUnits },
};

/** Creates the entry unless this tenant already has one with the same title. */
async function ensure(type, termId, entry) {
  const rows = await req("/wp/v2/" + type + "?wtenant=" + termId + "&search=" + encodeURIComponent(entry.title) +
    "&status=publish,draft,pending,future&per_page=50&context=edit");
  if (rows.some((r) => r.title?.raw === entry.title)) return "kept";
  await req("/wp/v2/" + type, {
    method: "POST",
    body: JSON.stringify({ title: entry.title, content: entry.content, status: "publish", wtenant: [termId], acf: entry.acf }),
  });
  return "created";
}

/** ORST's About narrative, the RoyalSociety About page's introduction, unless the page already has content. */
async function orstNarrative() {
  const rows = await req("/wp/v2/pages?slug=orst-about&status=publish,draft,pending,future&per_page=5&context=edit");
  const page = rows[0];
  if (!page) throw new Error("Page not found: orst-about (run seed-orst-layout.mjs first)");
  if ((page.content?.raw || "").trim()) return "kept";
  const intro = block(rs, "about-intro");
  const html = [intro.html || "", ...(intro.items || []).map((i) => "<p><strong>" + esc(i.title) + "</strong> " + esc(i.body) + "</p>")].join("\n");
  await req("/wp/v2/pages/" + page.id, { method: "POST", body: JSON.stringify({ content: html }) });
  return "written";
}

async function main() {
  for (const [tenant, types] of Object.entries(SECTIONS)) {
    const termId = await wtenantId(tenant);
    for (const [type, entries] of Object.entries(types)) {
      const tally = { created: 0, kept: 0 };
      for (const entry of entries) tally[await ensure(type, termId, entry)]++;
      console.log(tenant + " " + type + ": created " + tally.created + ", kept " + tally.kept);
    }
  }
  console.log("orst-about content: " + (await orstNarrative()));
  console.log("done.");
}

main().catch((err) => { console.error(err); process.exit(1); });
