// What webx-control holds after the move, compared with the inventory seed-old-state.mjs took of the old side (Strapi and WordPress).
// The inventory's shape is seed-old-state.mjs's: { tenants: { <key>: { <kind>: [row] } }, shared: { "field-policy", outsiders } };
// each row names its Strapi documentId (or a WordPress post's wpId, filed in webx-control as wp-<collection>-<post id>) and the
// fields to compare. Every field a row records is compared, except those noted below, so the seed decides what is checked.
import { all, call } from "./http.mjs";

/** The kinds read from webx-control's records (GET /internal/records/<kind>), by workspace. */
export const RECORD_KINDS = ["page-template", "page-version", "agent-thread", "review", "release", "menu-item", "custom-role", "consent-log", "complaint", "application", "registration", "contact-message"];
const FORM_FILE = { complaint: "attachment", application: "resume" };
const ID_FIELDS = new Set(["documentId", "wpId", "id"]);

const iso = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : v);
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]));
  if (typeof v === "string") {
    const t = v.trim();
    // JSON kept as text on one side (WordPress's steps and extra) and as JSON on the other
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) { try { return canon(JSON.parse(t)); } catch {} }
    return iso(v);
  }
  return v ?? null;
}
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const short = (v) => { const s = JSON.stringify(v); return s && s.length > 80 ? s.slice(0, 77) + "…" : s; };

export function controlId(kind, row) {
  if (row.documentId) return row.documentId;
  if (row.wpId !== undefined && row.wpId !== null) return `wp-${kind}-${row.wpId}`;
  return null;
}

/** One kind of one workspace: { expected, found, missing[], differing[], extra } */
function compareRows(kind, expected, actual, { skip = [], check } = {}) {
  const byId = new Map(actual.map((r) => [r.documentId, r]));
  const res = { expected: expected.length, found: 0, missing: [], differing: [], extra: 0 };
  const wanted = new Set();
  for (const row of expected) {
    const id = controlId(kind, row);
    wanted.add(id);
    const got = id ? byId.get(id) : undefined;
    if (!got) { res.missing.push(id ?? short(row)); continue; }
    res.found++;
    for (const [k, v] of Object.entries(row)) {
      if (ID_FIELDS.has(k) || skip.includes(k)) continue;
      if (!same(v, got[k])) res.differing.push(`${id} ${k}: was ${short(v)}, now ${short(got[k])}`);
    }
    if (check) for (const problem of check(row, got)) res.differing.push(`${id} ${problem}`);
  }
  res.extra = actual.filter((r) => !wanted.has(r.documentId)).length;
  return res;
}

const ok = (r) => r.missing.length === 0 && r.differing.length === 0;

/** Reads webx-control and compares it with the inventory, for the kinds named (all when none). Returns { ok, lines[], results }. */
export async function compareWithControl(inventory, { control, serviceToken, adminToken, kinds }) {
  const want = (k) => !kinds || kinds.includes(k);
  const results = [];
  const add = (tenant, kind, r, note = "") => results.push({ tenant, kind, ...r, ok: ok(r), note });

  for (const [tenant, inv] of Object.entries(inventory.tenants ?? {})) {
    const q = `filter=${encodeURIComponent(`tenantKey:eq:${tenant}`)}`;
    if (want("audit-log") && inv["audit-log"]) {
      const rows = await all(`${control}/internal/audit?${q}`, serviceToken, 500);
      add(tenant, "audit-log", compareRows("audit-log", inv["audit-log"], rows));
    }
    for (const kind of RECORD_KINDS) {
      if (!want(kind) || !inv[kind]) continue;
      const rows = await all(`${control}/internal/records/${kind}?${q}`, serviceToken, 500);
      const file = FORM_FILE[kind];
      add(tenant, kind, compareRows(kind, inv[kind], rows, {
        skip: ["file"],
        // a form's file: webx-control keeps its own copy, so only that there is one is compared
        check: (row, got) => (file && row.file && !got[file] ? [`${file}: was ${short(row.file)}, now none`] : []),
      }));
    }
    if (want("search-stat") && inv["search-stat"]) {
      const rows = await all(`${control}/internal/records/search-stat?${q}`, serviceToken, 500);
      const key = (r) => `${String(r.query ?? "").trim().toLowerCase()}|${r.locale ?? ""}`;
      const got = new Map(rows.map((r) => [key(r), r]));
      const r = { expected: 0, found: 0, missing: [], differing: [], extra: 0 };
      for (const row of inv["search-stat"]) {
        const g = got.get(key(row));
        if (row.personal) {
          if (g) r.differing.push(`"${row.query}" looks like personal data and should have been left behind, but was copied`);
          continue;
        }
        r.expected++;
        if (!g) { r.missing.push(`"${row.query}" (${row.locale})`); continue; }
        r.found++;
        for (const k of ["count", "results", "zeroCount"]) if (row[k] !== undefined && !same(row[k], g[k])) r.differing.push(`"${row.query}" ${k}: was ${row[k]}, now ${g[k]}`);
      }
      r.extra = rows.length - r.found;
      add(tenant, "search-stat", r, "queries that look like personal data must not be copied");
    }
    if (want("agent-schedule") && inv["agent-schedule"]) {
      const rows = await all(`${control}/internal/schedules?tenantKey=${encodeURIComponent(tenant)}`, serviceToken, 200);
      add(tenant, "agent-schedule", compareRows("agent-schedule", inv["agent-schedule"], rows));
    }
    if (want("people") && inv.people) {
      const users = (await call("GET", `${control}/admin/users`, { token: adminToken })).json?.data ?? [];
      const byEmail = new Map(users.map((u) => [String(u.email).toLowerCase(), u]));
      const r = { expected: inv.people.length, found: 0, missing: [], differing: [], extra: 0 };
      for (const p of inv.people) {
        const email = String(p.email ?? "").toLowerCase();
        const u = byEmail.get(email);
        const m = u?.memberships?.find((x) => x.tenantKey === tenant);
        if (!u || !m) { r.missing.push(`${email}${u ? " (in webx-control, not a member here)" : ""}`); continue; }
        r.found++;
        if (p.expect && m.role !== p.expect) r.differing.push(`${email}: role ${m.role}, expected ${p.expect}${p.why ? ` (${p.why})` : ""}`);
        if ((p.customRole ?? null) !== (m.customRole ?? null)) r.differing.push(`${email}: custom role ${m.customRole ?? "none"}, expected ${p.customRole ?? "none"}`);
        if (p.active === false && !u.disabled) r.differing.push(`${email}: inactive before, not disabled now`);
        if (p.active !== false && u.disabled) r.differing.push(`${email}: active before, disabled now`);
      }
      r.extra = users.filter((u) => u.memberships?.some((x) => x.tenantKey === tenant) && !inv.people.some((p) => String(p.email).toLowerCase() === String(u.email).toLowerCase())).length;
      add(tenant, "people", r);
    }
    if (want("mfa") && inv.mfa) {
      const r = { expected: inv.mfa.length, found: 0, missing: [], differing: [], extra: 0 };
      for (const m of inv.mfa) {
        const s = await call("GET", `${control}/admin/users/${encodeURIComponent(m.email)}/mfa`, { token: adminToken });
        if (s.status !== 200) { r.missing.push(`${m.email} (HTTP ${s.status})`); continue; }
        const d = s.json?.data ?? {};
        if (m.enabled && !d.enrolled) { r.missing.push(`${m.email}: not enrolled in webx-control`); continue; }
        r.found++;
        if (m.recoveryCodesLeft !== undefined && d.recoveryCodesLeft !== m.recoveryCodesLeft) r.differing.push(`${m.email}: ${d.recoveryCodesLeft} recovery code(s) left, was ${m.recoveryCodesLeft}`);
      }
      add(tenant, "mfa", r);
    }
    if (want("sso") && inv.sso) {
      const r = { expected: inv.sso.length, found: 0, missing: [], differing: [], extra: 0 };
      for (const s of inv.sso) {
        const g = await call("GET", `${control}/admin/tenants/${encodeURIComponent(tenant)}/identity`, { token: adminToken });
        const d = g.json?.data;
        if (g.status !== 200 || !d) { r.missing.push(`sign-in settings (HTTP ${g.status})`); continue; }
        r.found++;
        if (s.issuer && d.issuer !== s.issuer) r.differing.push(`issuer: was ${s.issuer}, now ${d.issuer}`);
        if (s.clientId && d.clientId !== s.clientId) r.differing.push(`clientId: was ${s.clientId}, now ${d.clientId}`);
        if (s.clientSecret && !d.hasClientSecret) r.differing.push("the client secret was not carried");
        if (s.mfaRequired !== undefined && Boolean(d.mfaRequired) !== Boolean(s.mfaRequired)) r.differing.push(`mfaRequired: was ${s.mfaRequired}, now ${d.mfaRequired}`);
      }
      add(tenant, "sso", r);
    }
  }

  if (want("field-policy") && inventory.shared?.["field-policy"]) {
    const rows = await all(`${control}/internal/records/field-policy`, serviceToken, 500);
    add("(all)", "field-policy", compareRows("field-policy", inventory.shared["field-policy"], rows));
  }
  if (want("outsiders") && inventory.shared?.outsiders) {
    const users = (await call("GET", `${control}/admin/users`, { token: adminToken })).json?.data ?? [];
    const r = { expected: 0, found: 0, missing: [], differing: [], extra: 0 };
    for (const o of inventory.shared.outsiders) {
      const who = String(o.email ?? o.wpLogin ?? "").toLowerCase();
      const u = users.find((x) => String(x.email).toLowerCase() === who || (o.wpLogin && String(x.email).toLowerCase().startsWith(`${who}@`)));
      if (u && (u.superAdmin || u.memberships?.length)) r.differing.push(`${who} is on no roster but reached webx-control (${u.superAdmin ? "super admin" : u.memberships.map((m) => `${m.tenantKey}:${m.role}`).join(", ")})`);
    }
    add("(all)", "outsiders", r, "accounts on no roster must not be copied");
  }

  const lines = results.map((r) => `${r.ok ? "ok  " : "FAIL"} ${r.tenant} ${r.kind}: ${r.found}/${r.expected} found${r.extra ? `, ${r.extra} more in webx-control` : ""}`
    + (r.missing.length ? `; missing ${r.missing.slice(0, 5).join(", ")}${r.missing.length > 5 ? ` and ${r.missing.length - 5} more` : ""}` : "")
    + (r.differing.length ? `; ${r.differing.slice(0, 5).join("; ")}${r.differing.length > 5 ? ` and ${r.differing.length - 5} more` : ""}` : ""));
  return { ok: results.every((r) => r.ok), lines, results };
}

/** How many rows of each kind the inventory holds, per workspace: for the report. */
export function counts(inventory) {
  const out = {};
  for (const [t, inv] of Object.entries(inventory.tenants ?? {})) out[t] = Object.fromEntries(Object.entries(inv).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0]));
  return out;
}
