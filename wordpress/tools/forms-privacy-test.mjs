#!/usr/bin/env node
// Checks, against a running WordPress, that form submissions and the files sent with them are private
// (wordpress/mu-plugins/public-forms-privacy.php). CI's conformance-wordpress job runs it after the conformance suite. It needs the
// WebX mu-plugins and the Strapi that names each editor's workspace (custom-role-enforcement.php), as that job has.
//
//   WP_URL=http://localhost:8081 WP_ADMIN_USER=wpadmin WP_ADMIN_APP_PASSWORD=... \
//   WP_MAIN_USER=orst-editor WP_MAIN_APP_PASSWORD=... WP_OTHER_USER=royalsociety-editor WP_OTHER_APP_PASSWORD=... \
//   [WP_EXEC="docker compose -f docker-compose.wordpress.yml exec -T wordpress"] \
//   [WP_CLI="docker compose -f docker-compose.wordpress.yml exec -T wp-cli wp --path=/var/www/html"] \
//     node wordpress/tools/forms-privacy-test.mjs
//
// The main editor administers orst and the other royalsociety. WP_EXEC, if set, is a shell in the WordPress container, used to
// look at what is on disk. WP_CLI, if set, is used to unmark a file and check that the first request marks it again, as for a
// file stored before the change. It submits one complaint, one application and one contact message, so the forms' rate limits
// (5 in 10 minutes from one address) allow a few runs in a row.
import { execFileSync } from "node:child_process";

const env = (k) => {
  const v = process.env[k];
  if (!v) { console.error(`${k} is required`); process.exit(2); }
  return v;
};
const SITE = env("WP_URL").replace(/\/+$/, "");
const API = `${SITE}/wp-json`;
const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;
const ADMIN = basic(env("WP_ADMIN_USER"), env("WP_ADMIN_APP_PASSWORD"));
const MAIN = basic(env("WP_MAIN_USER"), env("WP_MAIN_APP_PASSWORD"));
const OTHER = basic(env("WP_OTHER_USER"), env("WP_OTHER_APP_PASSWORD"));
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

let failures = 0;
const check = (what, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || !detail ? "" : `\n     ${String(detail).slice(0, 800)}`}`);
  if (!ok) failures++;
};
const call = (path, { auth, method = "GET", body, headers = {} } = {}) =>
  fetch(path.startsWith("http") ? path : `${API}${path}`, { method, body, redirect: "manual", headers: { ...(auth ? { authorization: auth } : {}), ...headers } });
const json = async (path, opts) => {
  const r = await call(path, opts);
  return { status: r.status, body: await r.json().catch(() => null) };
};
/** a fresh captcha, answered (public-forms-api.php: "a + b = ?") */
async function captcha() {
  const { body } = await json("/webx/v1/captcha");
  const [a, b] = String(body?.data?.question || "").match(/\d+/g).map(Number);
  return { captchaId: body.data.id, captchaAnswer: String(a + b) };
}
const form = (fields, file) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append(file.field, new Blob([file.bytes], { type: "text/plain" }), file.name);
  return fd;
};
/** the post of a type whose title is $title, as its workspace's editor sees it (context=edit: every field, ACF's included) */
async function postTitled(restBase, title) {
  const { body } = await json(`/wp/v2/${restBase}?context=edit&status=any&per_page=20&search=${encodeURIComponent(title)}`, { auth: MAIN });
  return Array.isArray(body) ? body.find((p) => p.title?.raw === title) : undefined;
}
const sh = (script) => {
  const [cmd, ...args] = process.env.WP_EXEC.split(/\s+/);
  return execFileSync(cmd, [...args, "sh", "-c", script], { encoding: "utf8" });
};
const wpCli = (...args) => {
  const [cmd, ...pre] = process.env.WP_CLI.split(/\s+/);
  return execFileSync(cmd, [...pre, ...args], { encoding: "utf8" });
};

let ORST_TERM;
try {
  ORST_TERM = (await json("/wp/v2/wtenant?slug=orst", { auth: ADMIN })).body?.[0]?.id;
  check("(setup) the orst workspace's term", ORST_TERM > 0, ORST_TERM);
  // 1. what a visitor sends: a complaint with an attachment, an application with a résumé, a contact message
  const complaintFile = { field: "attachment", name: `evidence-${RUN}.txt`, bytes: `complaint attachment ${RUN}` };
  const sent = await json("/webx/v1/complaints/submit", { method: "POST", body: form({ tenant: "orst", type: "ร้องเรียน", subject: `privacy ${RUN}`, detail: `detail ${RUN}`, name: "สมชาย ทดสอบ", email: "somchai@example.test", phone: "0811111111", ...(await captcha()) }, complaintFile) });
  const ref = sent.body?.data?.ref;
  check("a visitor sends a complaint with an attachment", sent.status === 200 && /^ORST-CMP-\d{4}-\d{6}$/.test(ref || ""), JSON.stringify(sent));
  const resumeFile = { field: "resume", name: `cv-${RUN}.txt`, bytes: `resume ${RUN}` };
  const applied = await json("/webx/v1/applications", { method: "POST", body: form({ tenant: "orst", jobId: "J-1", position: `privacy ${RUN}`, name: "สมหญิง ทดสอบ", email: "somying@example.test", phone: "0822222222", note: `note ${RUN}`, ...(await captcha()) }, resumeFile) });
  const appRef = applied.body?.data?.ref;
  check("and an application with a résumé", applied.status === 200 && /^ORST-APP-/.test(appRef || ""), JSON.stringify(applied));
  const sender = `ผู้ส่ง ${RUN}`;
  const contacted = await json("/webx/v1/contact-messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tenant: "orst", name: sender, email: "x@example.test", phone: "", subject: `privacy ${RUN}`, message: `message ${RUN}`, ...(await captcha()) }) });
  check("and a contact message", contacted.status === 200 && contacted.body?.data?.ok === true, JSON.stringify(contacted));

  // 2. its workspace's editor reads them, with the file's id
  const complaint = await postTitled("complaint", ref);
  const application = await postTitled("application", appRef);
  const message = await postTitled("contact-message", sender);
  check("its workspace's editor reads the three, with their fields", complaint?.acf?.subject === `privacy ${RUN}` && application?.acf?.position === `privacy ${RUN}` && message?.acf?.message === `message ${RUN}`, JSON.stringify({ complaint: complaint?.acf, application: application?.acf, message: message?.acf }));
  const att = Number(complaint?.acf?.attachment), cv = Number(application?.acf?.resume);
  check("the complaint and the application hold their files' ids", att > 0 && cv > 0, JSON.stringify({ att, cv }));

  // 3. nobody else reads them
  for (const t of ["complaint", "application", "contact-message"]) {
    const r = await call(`/wp/v2/${t}`);
    check(`anyone: the list /wp/v2/${t} is refused`, r.status === 401, r.status);
  }
  for (const [t, p] of [["complaint", complaint], ["application", application], ["contact-message", message]]) {
    const r = await call(`/wp/v2/${t}/${p?.id}`);
    check(`anyone: one ${t} is refused`, r.status === 401, r.status);
  }
  const other = await call(`/wp/v2/complaint/${complaint?.id}`, { auth: OTHER });
  check("another workspace's editor: the complaint is refused", other.status === 403, other.status);
  const otherList = await json("/wp/v2/complaint?context=edit&status=any&per_page=100", { auth: OTHER });
  check("another workspace's editor: it is not in their list", otherList.status === 200 && Array.isArray(otherList.body) && !otherList.body.some((p) => p.id === complaint?.id), JSON.stringify(otherList.body?.map?.((p) => p.id)));
  const filtered = await json(`/wp/v2/complaint?context=edit&status=any&per_page=100&tax_relation=OR&wtenant=${ORST_TERM}`, { auth: OTHER });
  check("not even by asking for orst's posts with tax_relation=OR", filtered.status === 200 && Array.isArray(filtered.body) && !filtered.body.some((p) => p.id === complaint?.id), JSON.stringify(filtered.body?.map?.((p) => p.id) ?? filtered));
  check("its workspace's editor lists it", (await json("/wp/v2/complaint?context=edit&status=any&per_page=100", { auth: MAIN })).body?.some?.((p) => p.id === complaint?.id));
  const tracked = await json(`/webx/v1/complaints/track/${ref}`);
  check("a visitor still tracks the complaint by its reference", tracked.status === 200 && tracked.body?.data?.ref === ref, JSON.stringify(tracked));

  // 4. the files: out of the media library, served only to who may read the submission, decrypted
  for (const id of [att, cv]) {
    const r = await call(`/wp/v2/media/${id}`);
    check(`anyone: the file ${id} has no media entry`, r.status === 404, r.status);
  }
  const anyoneMedia = await json("/wp/v2/media?per_page=100");
  check("anyone: the files are not in the media library's list", Array.isArray(anyoneMedia.body) && !anyoneMedia.body.some((m) => m.id === att || m.id === cv), JSON.stringify(anyoneMedia.body?.map?.((m) => m.id)));
  const editorMedia = await json("/wp/v2/media?per_page=100&context=edit", { auth: MAIN });
  check("its editor: not in the media library either (a form's file is not an image for pages)", Array.isArray(editorMedia.body) && !editorMedia.body.some((m) => m.id === att || m.id === cv), JSON.stringify(editorMedia.body?.map?.((m) => m.id)));
  check("anyone: the download is refused", (await call(`/webx/v1/form-files/${att}`)).status === 401);
  check("anyone: the wp-admin download is refused", !(await call(`${SITE}/wp-admin/admin-post.php?action=webx_form_file&id=${att}`)).ok);
  check("another workspace's editor: the download is refused", (await call(`/webx/v1/form-files/${att}`, { auth: OTHER })).status === 403);
  check("another workspace's editor: its media entry is not there", (await call(`/wp/v2/media/${att}`, { auth: OTHER })).status === 404);
  for (const [id, f] of [[att, complaintFile], [cv, resumeFile]]) {
    const r = await call(`/webx/v1/form-files/${id}`, { auth: MAIN });
    const bytes = await r.text();
    const cd = r.headers.get("content-disposition") || "";
    check(`its workspace's editor downloads ${f.name}, decrypted, as an attachment under its name, not cached`, r.status === 200 && bytes === f.bytes && cd.startsWith("attachment;") && cd.includes(f.name) && /no-store/.test(r.headers.get("cache-control") || "") && /^text\/plain/.test(r.headers.get("content-type") || ""), JSON.stringify({ status: r.status, bytes: bytes.slice(0, 200), cd }));
  }
  const adminView = await json(`/wp/v2/media/${att}?context=edit`, { auth: ADMIN });
  check("its link is wp-admin's signed-in download, not an address in uploads", String(adminView.body?.source_url || "").includes("admin-post.php?action=webx_form_file"), JSON.stringify(adminView.body?.source_url));

  // 5. a file stored the old way: an ordinary upload, which an application then points at
  const legacyBytes = `legacy resume ${RUN}`;
  const up = await json("/wp/v2/media", { auth: ADMIN, method: "POST", body: legacyBytes, headers: { "content-type": "text/plain", "content-disposition": `attachment; filename="legacy-${RUN}.txt"` } });
  const legacy = up.body?.id, legacyUrl = up.body?.source_url;
  check("(setup) an upload of the kind forms made before", up.status === 201 && legacy > 0 && /\/wp-content\/uploads\//.test(legacyUrl || ""), JSON.stringify(up));
  const before = await call(legacyUrl);
  check("(before) anyone downloads it from its address: what was wrong", before.status === 200 && (await before.text()) === legacyBytes, before.status);
  const legacyRef = `ORST-APP-2569-${String(Date.now() % 1e6).padStart(6, "0")}`;
  const old = await json("/wp/v2/application", { auth: ADMIN, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: legacyRef, status: "publish", wtenant: [ORST_TERM], acf: { ref: legacyRef, position: `legacy ${RUN}`, resume: legacy } }) });
  check("(setup) an application that holds it", old.status === 201 && Number(old.body?.acf?.resume) === legacy, JSON.stringify(old.body?.acf ?? old));
  check("once a submission holds it, it has no media entry for anyone", (await call(`/wp/v2/media/${legacy}`)).status === 404);
  if (process.env.WP_CLI) {
    // as a file stored before this change: unmarked, until the first request after the change marks every file a submission holds
    wpCli("post", "meta", "delete", String(legacy), "_webx_form_file");
    wpCli("option", "delete", "webx_form_files_marked");
    const r = await call(`/wp/v2/media/${legacy}`);
    check("a file a submission held before the change is marked on the first request after it", r.status === 404, r.status);
  }
  const stillThere = await call(legacyUrl);
  check("(until protected) its old address still serves it", stillThere.status === 200 && (await stillThere.text()) === legacyBytes, stillThere.status);
  check("only an administrator protects stored files", (await call("/webx/v1/form-files/protect", { auth: MAIN, method: "POST" })).status === 403);
  const prot = await json("/webx/v1/form-files/protect", { auth: ADMIN, method: "POST" });
  check("protecting the stored files", prot.status === 200 && prot.body?.data?.protected >= 1 && prot.body.data.remaining === 0 && prot.body.data.failed.length === 0, JSON.stringify(prot));
  const after = await call(legacyUrl);
  check("(protected) its old address serves nothing", after.status === 404, after.status);
  const dl = await call(`/webx/v1/form-files/${legacy}`, { auth: MAIN });
  const dlBytes = await dl.text();
  check("its workspace's editor still downloads it, under its old name", dl.status === 200 && dlBytes === legacyBytes && (dl.headers.get("content-disposition") || "").includes(`legacy-${RUN}.txt`), JSON.stringify({ status: dl.status, dlBytes }));
  const again = await json("/webx/v1/form-files/protect", { auth: ADMIN, method: "POST" });
  check("protecting again finds nothing to do", again.body?.data?.protected === 0 && again.body.data.remaining === 0, JSON.stringify(again));

  // 6. on disk: nothing sent with a form is in the clear, and the folder it is in is not served
  if (process.env.WP_EXEC) {
    const clear = sh(`grep -rlF '${RUN}' /var/www/html/wp-content/uploads || true`).trim();
    check("no file under uploads holds what a form sent in the clear", clear === "", clear);
    const bin = sh("find /var/www/html/wp-content/uploads/webx-forms -name '*.bin' | head -n 1").trim();
    const served = bin ? await call(`${SITE}/wp-content/uploads/webx-forms/${bin.split("/").pop()}`) : null;
    check("the encrypted files' folder is not served", served?.status === 403, `${bin} ${served?.status}`);
  }

  // 7. deleting a submission's file, as migrate-wp-forms.mjs --move does, still works and leaves nothing to download
  const del = await call(`/wp/v2/media/${att}?force=true`, { auth: ADMIN, method: "DELETE" });
  check("an administrator deletes a form's file", del.status === 200, del.status);
  check("and it is gone", (await call(`/webx/v1/form-files/${att}`, { auth: MAIN })).status === 404);
  for (const [t, p] of [["complaint", complaint], ["application", application], ["contact-message", message], ["application", old.body]]) {
    if (p?.id) await call(`/wp/v2/${t}/${p.id}?force=true`, { auth: ADMIN, method: "DELETE" });
  }
  for (const id of [cv, legacy]) if (id) await call(`/wp/v2/media/${id}?force=true`, { auth: ADMIN, method: "DELETE" });
} catch (e) {
  console.error(e);
  failures++;
}
console.log(failures ? `\n${failures} failure(s)` : "\nWordPress form privacy: all checks passed");
process.exit(failures ? 1 : 0);
