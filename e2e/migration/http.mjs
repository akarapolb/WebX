// HTTP helpers for the migration rehearsal: calls with a token, a cookie jar that follows redirects by hand (a sign-in through an
// OIDC provider crosses Studio, the provider and Studio again), Studio's password and organisation sign-ins, and TOTP codes.
import { createHmac } from "node:crypto";

export async function call(method, url, { token, headers = {}, body, form } = {}) {
  const h = { connection: "close", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers };
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { h["content-type"] = "application/json"; payload = JSON.stringify(body); }
  const r = await fetch(url, { method, headers: h, body: payload, redirect: "manual", signal: AbortSignal.timeout(120_000) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, ok: r.ok, json, text, headers: r.headers };
}

/** Every row of a list route that pages with page/pageSize and answers { data, meta.pagination.pageCount }. */
export async function all(url, token, pageSize = 200) {
  const rows = [];
  for (let page = 1; ; page++) {
    const sep = url.includes("?") ? "&" : "?";
    const r = await call("GET", `${url}${sep}page=${page}&pageSize=${pageSize}`, { token });
    if (!r.ok) throw new Error(`GET ${url}: HTTP ${r.status} ${r.text.slice(0, 300)}`);
    rows.push(...(r.json?.data ?? []));
    const pages = r.json?.meta?.pagination?.pageCount ?? 1;
    if (page >= pages || !(r.json?.data ?? []).length) return rows;
  }
}

/** Cookies by host, enough for Studio's own (path / and /api/auth) and a provider's. */
export class Jar {
  constructor() { this.byHost = new Map(); }
  take(url, headers) {
    const host = new URL(url).host;
    const jar = this.byHost.get(host) ?? new Map();
    for (const line of headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a) || (/^\s*expires=/i.test(a) && Date.parse(a.split("=")[1]) < Date.now()));
      if (expired || value === "") jar.delete(name);
      else jar.set(name, value);
    }
    this.byHost.set(host, jar);
  }
  header(url) {
    const jar = this.byHost.get(new URL(url).host);
    return jar && jar.size ? [...jar].map(([k, v]) => `${k}=${v}`).join("; ") : undefined;
  }
  get(url, name) { return this.byHost.get(new URL(url).host)?.get(name); }
}

/** A request that follows redirects itself, carrying the jar's cookies: { status, url, json, text, hops }. */
export async function browse(url, jar, { method = "GET", body, headers = {}, maxHops = 12 } = {}) {
  const hops = [];
  let current = url, m = method, b = body;
  for (let i = 0; i <= maxHops; i++) {
    const h = { connection: "close", ...headers };
    const cookie = jar.header(current);
    if (cookie) h.cookie = cookie;
    if (b !== undefined) h["content-type"] = "application/json";
    const r = await fetch(current, { method: m, headers: h, body: b === undefined ? undefined : JSON.stringify(b), redirect: "manual", signal: AbortSignal.timeout(120_000) });
    jar.take(current, r.headers);
    hops.push(`${m} ${current} -> ${r.status}`);
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      await r.arrayBuffer().catch(() => {});
      current = new URL(r.headers.get("location"), current).toString();
      m = "GET"; b = undefined;
      continue;
    }
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, url: current, json, text, hops };
  }
  throw new Error(`more than ${maxHops} redirects from ${url}:\n${hops.join("\n")}`);
}

export function decodeJwt(token) {
  try { return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8")); } catch { return null; }
}

/** RFC 6238 with SHA-1, 30 s steps and 6 digits, from a base32 secret (what authenticator apps use). */
export function totp(secretBase32, at = Date.now()) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of secretBase32.replace(/=+$/, "").replace(/\s+/g, "").toUpperCase()) {
    const v = alphabet.indexOf(c);
    if (v < 0) throw new Error("the secret is not base32");
    bits += v.toString(2).padStart(5, "0");
  }
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const h = createHmac("sha1", key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** A code for this secret that has not been used yet: a code once accepted is never accepted again (webx-control keeps the last
 *  30-second step used, as Strapi does), so a second sign-in in the same step waits for the next one. */
const lastStep = new Map();
export async function freshCode(secretBase32) {
  const stepNow = () => Math.floor(Date.now() / 30_000);
  const used = lastStep.get(secretBase32);
  if (used !== undefined && stepNow() <= used) await new Promise((ok) => setTimeout(ok, (used + 1) * 30_000 - Date.now() + 500));
  const step = stepNow();
  lastStep.set(secretBase32, step);
  return totp(secretBase32, step * 30_000 + 1_000);
}

/** Studio's password sign-in (POST /api/auth/login), with the second factor's code when one is asked and a secret is known.
 *  For a WordPress workspace `email` is the WordPress login and `password` an application password ({ engine: "wordpress" }).
 *  { status, jar, json, mfa: whether a code was asked } */
export async function passwordSignIn(studio, email, password, { totpSecret, engine } = {}) {
  const jar = new Jar();
  const r = await browse(`${studio}/api/auth/login`, jar, { method: "POST", body: { email, password, ...(engine ? { engine } : {}) } });
  const asked = Boolean(r.json?.mfaRequired);
  if (r.status === 200 && asked && totpSecret) {
    const v = await browse(`${studio}/api/auth/mfa/verify-login`, jar, { method: "POST", body: { code: await freshCode(totpSecret) } });
    return { status: v.status, jar, json: v.json, mfa: true };
  }
  return { status: r.status, jar, json: r.json, mfa: asked };
}

/** Signs in to Studio through a workspace's organisation provider (the mock), as `email`:
 *  { ok, claims (webx_cs's), url (where it ended), hops, jar } */
export async function organisationSignIn(studio, idp, tenant, email, { totpSecret } = {}) {
  const jar = new Jar();
  idp.setNext(email);
  let r = await browse(`${studio}/api/auth/sso/login?tenant=${encodeURIComponent(tenant)}&next=${encodeURIComponent("/content")}`, jar);
  // a person with a second factor in webx-control is sent to the code step: complete it when the secret is known
  if (!jar.get(studio, "webx_cs") && totpSecret && /\/login/.test(r.url)) {
    const v = await browse(`${studio}/api/auth/mfa/verify-login`, jar, { method: "POST", body: { code: await freshCode(totpSecret) } });
    r = { ...v, hops: [...r.hops, ...v.hops] };
  }
  const cs = jar.get(studio, "webx_cs");
  return { ok: Boolean(cs), claims: cs ? decodeJwt(decodeURIComponent(cs)) : null, url: r.url, hops: r.hops, jar, status: r.status, json: r.json };
}
