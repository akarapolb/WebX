import { test } from "node:test";
import assert from "node:assert/strict";
import { baseRole, mapUsers, mapWorkspace, valid, wordpressRole } from "./users-map.mjs";
import { serviceAccounts } from "./retire-legacy.mjs";

const tenants = [
  { key: "dga", adminEmails: ["Ann@Example.org", "bob@example.org", "sue@example.org"], customRoleAssignments: { "ANN@example.org": "reviewer" } },
  { key: "pea", adminEmails: ["ann@example.org"] },
  { key: "orst", adminEmails: [] },
];
const editor = { code: "strapi-editor", name: "Editor" };
const author = { code: "strapi-author", name: "Author" };
const sup = { code: "strapi-super-admin", name: "Super Admin" };
const lite = { code: "author-lite-x1", name: "Author Lite" };

test("a Strapi role becomes a base role: the highest one, and an unknown one is a viewer", () => {
  assert.equal(baseRole([editor]), "editor");
  assert.equal(baseRole([author]), "author");
  assert.equal(baseRole([sup]), "admin");
  assert.equal(baseRole([author, editor]), "editor");
  assert.equal(baseRole([lite]), "viewer");
  assert.equal(baseRole([]), "viewer");
});

test("a user's workspaces are the tenants that list them, with the base role and the custom role there", () => {
  const { users, notes } = mapUsers([{ email: "ANN@example.org", firstname: "Ann", lastname: "Lee", isActive: true, roles: [editor] }], tenants);
  assert.deepEqual(users[0], { email: "ann@example.org", body: { name: "Ann Lee", disabled: false, superAdmin: false, memberships: [{ tenantKey: "dga", role: "editor", customRole: "reviewer" }, { tenantKey: "pea", role: "editor", customRole: null }] } });
  assert.deepEqual(notes, []);
});

test("a super admin on no tenant is unscoped; one listed on a tenant is that workspace's admin", () => {
  const { users } = mapUsers([
    { email: "root@example.org", isActive: true, roles: [sup] },
    { email: "bob@example.org", isActive: true, roles: [sup] },
  ], tenants);
  assert.equal(users[0].body.superAdmin, true);
  assert.deepEqual(users[0].body.memberships, []);
  assert.equal(users[1].body.superAdmin, false);
  assert.deepEqual(users[1].body.memberships, [{ tenantKey: "dga", role: "admin", customRole: null }]);
});

test("an inactive or blocked account is disabled; a Strapi role with no base role is reported", () => {
  const { users, notes } = mapUsers([
    { email: "x@example.org", isActive: false, roles: [lite] },
    { email: "y@example.org", isActive: true, blocked: true, roles: [editor] },
  ], tenants);
  assert.deepEqual(users[0].body, { name: null, disabled: true, superAdmin: false, memberships: [] });
  assert.equal(users[1].body.disabled, true);
  assert.ok(notes.some((n) => n.includes("x@example.org") && n.includes("Author Lite") && n.includes("viewer")));
});

test("a user without an e-mail, or listed twice, is reported, not guessed", () => {
  const r = mapUsers([{ firstname: "No", roles: [] }, { email: "a@b.co", roles: [editor] }, { email: "A@B.co", roles: [sup] }], tenants);
  assert.equal(r.users.length, 1);
  assert.equal(r.notes.length, 2);
});

test("an assignment to a custom role that does not exist is reported (it allows nothing until it does)", () => {
  const people = [{ email: "ann@example.org", roles: [editor] }, { email: "sue@example.org", roles: [sup] }];
  assert.ok(mapUsers(people, tenants, { customRoles: [] }).notes.some((n) => n.includes('"reviewer" does not exist')));
  assert.deepEqual(mapUsers(people, tenants, { customRoles: [{ tenantKey: "dga", roleKey: "reviewer" }] }).notes, []);
});

test("the report: today every member manages people, roles and SSO, custom role or not; here only an admin without one does", () => {
  const people = [
    { email: "ann@example.org", roles: [editor] }, // dga with a custom role, pea without: manages both today (people, roles, SSO), neither after
    { email: "bob@example.org", roles: [editor] }, // dga: manages today, not after
    { email: "sue@example.org", roles: [sup] }, // dga: admin
  ];
  const { report, blocking } = mapUsers(people, tenants);
  const dga = report.find((r) => r.tenantKey === "dga");
  assert.deepEqual(dga.admins, ["sue@example.org"]);
  assert.deepEqual(dga.losing, ["ann@example.org (editor + reviewer)", "bob@example.org (editor)"]);
  assert.equal(dga.noAdmin, false);
  const pea = report.find((r) => r.tenantKey === "pea");
  assert.deepEqual([pea.admins, pea.losing, pea.noAdmin], [[], ["ann@example.org (editor)"], true]);
  assert.equal(report.find((r) => r.tenantKey === "orst"), undefined, "a workspace with nobody in it is not reported");
  assert.equal(blocking.length, 1);
  assert.match(blocking[0], /^pea would have no admin.*--promote pea:<email> \(today's: ann@example\.org\)/);
});

test("a workspace whose every member has a custom role still names who manages it today", () => {
  const ts = [{ key: "dga", adminEmails: ["a@x.org", "b@x.org"], customRoleAssignments: { "a@x.org": "limited", "b@x.org": "limited" } }];
  const { report, blocking } = mapUsers([{ email: "a@x.org", roles: [editor] }, { email: "b@x.org", roles: [editor] }], ts);
  assert.deepEqual(report[0].losing, ["a@x.org (editor + limited)", "b@x.org (editor + limited)"]);
  assert.match(blocking[0], /today's: a@x\.org, b@x\.org/);
});

test("a promotion names the admin: that member becomes admin there and nothing stops the copy", () => {
  const people = [{ email: "ann@example.org", roles: [editor] }, { email: "sue@example.org", roles: [sup] }];
  const { users, report, blocking } = mapUsers(people, tenants, { promote: ["pea:Ann@Example.org"] });
  assert.deepEqual(blocking, []);
  assert.deepEqual(users[0].body.memberships, [{ tenantKey: "dga", role: "editor", customRole: "reviewer" }, { tenantKey: "pea", role: "admin", customRole: null }]);
  assert.deepEqual(report.find((r) => r.tenantKey === "pea").promoted, ["ann@example.org"]);
});

test("a promotion of someone who is not a member, or written wrong, stops the copy", () => {
  const people = [{ email: "ann@example.org", roles: [sup] }];
  assert.ok(mapUsers(people, tenants, { promote: ["orst:ann@example.org"] }).blocking.some((b) => b.includes("not a member of orst")));
  assert.ok(mapUsers(people, tenants, { promote: ["dga"] }).blocking.some((b) => b.includes("tenant:email")));
});

test("an admin with a custom role, or a disabled one, does not count as the workspace's admin", () => {
  const ts = [{ key: "dga", adminEmails: ["a@x.org", "b@x.org"], customRoleAssignments: { "a@x.org": "limited" } }];
  const { report } = mapUsers([{ email: "a@x.org", roles: [sup] }, { email: "b@x.org", isActive: false, roles: [sup] }], ts);
  assert.equal(report[0].noAdmin, true);
});

test("what webx-control would refuse stops the copy before anything is written", () => {
  // a workspace key Studio's sign-up can make (up to 40 characters, or one) that control does not take
  const long = { key: "department-of-something-very-long-name", adminEmails: ["a@x.org"] };
  const r = mapUsers([{ email: "a@x.org", roles: [sup] }, { email: "not-an-email", roles: [editor] }], [long, { key: "ok", adminEmails: ["c@x.org"], customRoleAssignments: { "c@x.org": "Has Spaces" } }, { key: "z", adminEmails: [] }], {});
  assert.ok(r.blocking.some((b) => b.includes('"department-of-something-very-long-name"')));
  assert.ok(r.blocking.some((b) => b.includes('"z"')));
  assert.ok(r.blocking.some((b) => b.startsWith("not-an-email")));
  assert.equal(mapWorkspace(long, null).blocking.length, 1);
  assert.ok(mapUsers([{ email: "c@x.org", roles: [sup] }], [{ key: "ok", adminEmails: ["c@x.org"], customRoleAssignments: { "c@x.org": "Has Spaces" } }]).blocking.some((b) => b.includes('custom role key "Has Spaces"')));
});

test("a name longer than control keeps is cut at a character, in bytes as control counts", () => {
  const thai = "ก".repeat(80); // 240 bytes in UTF-8
  const { users, notes } = mapUsers([{ email: "a@x.org", firstname: thai, roles: [editor] }], []);
  assert.equal(Buffer.byteLength(users[0].body.name), 198);
  assert.equal([...users[0].body.name].length, 66);
  assert.ok(notes.some((n) => n.includes("was cut")));
});

test("a workspace's sign-in settings are copied as legacy, with its provider, secret and MFA requirement", () => {
  const t = { key: "dga", sso: { enabled: true, issuerUrl: "https://idp.example/realms/dga", clientId: "studio", clientSecretEnc: "enc", realm: "dga" }, features: { security: { mfaRequired: true, mfaRequiredAt: "2026-10-01T00:00:00.000Z" } } };
  const w = mapWorkspace(t, (v) => (v === "enc" ? "plain-secret" : null), Date.parse("2026-11-26T00:00:00Z"));
  assert.deepEqual(w.body, { mode: "legacy", allowJit: false, requireVerifiedEmail: true, issuer: "https://idp.example/realms/dga", clientId: "studio", clientSecret: "plain-secret", mfaRequired: true, mfaRequiredAt: "2026-10-01T00:00:00.000Z" });
  assert.deepEqual(w.blocking, []);
  assert.ok(w.notes.some((n) => n.includes("allowJit")), "today's on-the-spot accounts are named");
});

test("a secret that cannot be carried stops the copy; nothing to carry is no settings", () => {
  const t = { key: "dga", sso: { enabled: true, issuerUrl: "https://idp.example/realms/dga", clientId: "studio", clientSecretEnc: "enc" } };
  assert.ok(mapWorkspace(t, null).blocking[0].includes("WEBX_ENCRYPTION_KEY"));
  assert.ok(mapWorkspace(t, () => { throw new Error("bad tag"); }).blocking[0].includes("does not decrypt"));
  assert.equal(mapWorkspace({ key: "pea" }, null).body, null);
  assert.equal(mapWorkspace({ key: "pea", features: { security: { mfaRequired: false } } }, null).body, null);
});

test("what control would refuse in the settings is reported and left out, and the rest is still copied", () => {
  const w = mapWorkspace({ key: "dga", sso: { issuerUrl: "http://keycloak:8080/realms/dga", clientId: "c" }, features: { security: { mfaRequired: true, mfaRequiredAt: "not a date" } } }, null);
  assert.deepEqual(w.body, { mode: "legacy", allowJit: false, requireVerifiedEmail: true, mfaRequired: true });
  assert.ok(w.notes[0].includes("not copied"));
  const odd = mapWorkspace({ key: "dga", sso: { issuerUrl: "https://idp.example/realms/dga", clientId: "has space" }, features: { security: { mfaRequired: true, mfaRequiredAt: "2099-01-01T00:00:00.000Z" } } }, null, Date.parse("2026-11-26T00:00:00Z"));
  assert.deepEqual(odd.body, { mode: "legacy", allowJit: false, requireVerifiedEmail: true, issuer: "https://idp.example/realms/dga", mfaRequired: true });
  assert.ok(odd.notes.some((n) => n.includes("client id")) && odd.notes.some((n) => n.includes("in the future")));
});

test("which providers, keys and addresses control takes", () => {
  for (const ok of ["https://idp.example/realms/dga", "http://localhost:8080/realms/dga", "http://127.0.0.1:8080/x", "http://kc.localhost/realms/a"]) assert.ok(valid.issuer(ok), ok);
  for (const bad of ["http://keycloak:8080/realms/dga", "ftp://x", "https://idp.example/?a=1", "https://idp.example/#x", "https://u@idp.example", "https://idp.example/realms/dga ", "https://idp.example/a b", "not a url", ""]) assert.ok(!valid.issuer(bad), bad);
  for (const ok of ["dga", "a1", "pea-2", "a".repeat(32)]) assert.ok(valid.tenant(ok), ok);
  for (const bad of ["a", "a".repeat(33), "DGA", "กรม", "a_b", ""]) assert.ok(!valid.tenant(bad), bad);
  for (const ok of ["a@b.co", "first.last@dept.go.th"]) assert.ok(valid.email(ok), ok);
  for (const bad of ["@b.co", "a@b", "a@.b.co", "a@b.co.", "a b@c.co", ""]) assert.ok(!valid.email(bad), bad);
  for (const ok of ["reviewer", "ผู้ตรวจ", "team-2"]) assert.ok(valid.customRoleKey(ok), ok);
  for (const bad of ["", "Reviewer", "a b", "x".repeat(65)]) assert.ok(!valid.customRoleKey(bad), bad);
});

// The WordPress workspaces' people (ORST, the Royal Society): WordPress's accounts on the workspace's roster, with their WordPress role
const orst = { key: "orst", engine: "wordpress", adminEmails: ["wanda@example.org", "ann@example.org", "Carl@Example.org", "sam@example.org", "sue@example.org", "svc-orst@svc.webx.internal"], customRoleAssignments: { "sam@example.org": "translator" } };
const royal = { key: "royalsociety", engine: "wordpress", adminEmails: ["shop@example.org", "ann@example.org"] };
const dgaS = { key: "dga", engine: "strapi", adminEmails: ["ann@example.org", "sue@example.org", "bob@example.org"] };
const wpUsers = [
  { id: 1, username: "wanda", name: "Wanda", email: "wanda@example.org", roles: ["administrator"] },
  { id: 2, username: "ann-wp", name: "Ann (WP)", email: "ANN@example.org", roles: ["author"] },
  { id: 3, username: "carl", name: "Carl", email: "carl@example.org", roles: ["contributor"] },
  { id: 4, username: "sam", name: "Sam", email: "sam@example.org", roles: ["subscriber"] },
  { id: 5, username: "shop", name: "Shop", email: "shop@example.org", roles: ["shop_manager"] },
  { id: 6, username: "nobody", name: "Nobody", email: "nobody@example.org", roles: ["editor"] },
  { id: 7, username: "boss", name: "Boss", email: "boss@example.org", roles: ["administrator"] },
  { id: 8, username: "svc-orst", name: "Service", email: "svc-orst@svc.webx.internal", roles: ["editor"] },
  { id: 9, username: "scheduler", name: "Scheduler", email: "scheduler@example.org", roles: ["editor"] },
  { id: 10, username: "bob-wp", name: "Bob", email: "bob@example.org", roles: ["editor"] },
];
const strapiPeople = [
  { email: "ann@example.org", firstname: "Ann", isActive: true, roles: [editor] },
  { email: "sue@example.org", firstname: "Sue", isActive: true, roles: [sup] },
  { email: "bob@example.org", firstname: "Bob", isActive: false, roles: [editor] },
];
const isService = serviceAccounts({ WORDPRESS_SCHEDULER_USERNAME: "scheduler" }).wordpress;
const byEmail = (users, e) => users.find((u) => u.email === e);

test("a WordPress role becomes a base role: the highest one, and any other is a viewer", () => {
  assert.equal(wordpressRole(["administrator"]), "admin");
  assert.equal(wordpressRole(["editor"]), "editor");
  assert.equal(wordpressRole(["author"]), "author");
  assert.equal(wordpressRole(["contributor"]), "author");
  assert.equal(wordpressRole(["subscriber"]), "viewer");
  assert.equal(wordpressRole(["shop_manager"]), "viewer");
  assert.equal(wordpressRole(["subscriber", "Editor"]), "editor");
  assert.equal(wordpressRole([]), "viewer");
});

test("without WordPress's users the WordPress workspaces are not spoken for, and that is said", () => {
  const { users, notes, spokenFor, wordpress, report } = mapUsers(strapiPeople, [dgaS, orst, royal]);
  assert.deepEqual(spokenFor, ["dga"]);
  assert.equal(wordpress, null);
  assert.deepEqual(byEmail(users, "ann@example.org").body.memberships, [{ tenantKey: "dga", role: "editor", customRole: null }], "no membership of a WordPress workspace is made from Strapi");
  assert.equal(byEmail(users, "sue@example.org").body.superAdmin, false, "a Strapi super admin on a roster is not unscoped, a WordPress workspace's roster included");
  assert.ok(notes.some((n) => n.includes("the people of the WordPress workspaces (orst, royalsociety) were not copied") && n.includes("WORDPRESS_URL, WP_USER and WP_APP_PASSWORD")));
  assert.deepEqual(report.map((r) => r.tenantKey), ["dga"]);
});

test("with WordPress's users, each WordPress workspace's people are copied with their WordPress role there", () => {
  const { users, notes, blocking, spokenFor, wordpress } = mapUsers(strapiPeople, [dgaS, orst, royal], { wordpressUsers: wpUsers, isServiceAccount: isService, promote: ["royalsociety:shop@example.org"] });
  assert.deepEqual(blocking, []);
  assert.deepEqual(spokenFor, ["dga", "orst", "royalsociety"]);
  assert.deepEqual(byEmail(users, "wanda@example.org").body, { name: "Wanda", disabled: false, superAdmin: false, memberships: [{ tenantKey: "orst", role: "admin", customRole: null }] });
  assert.deepEqual(byEmail(users, "carl@example.org").body.memberships, [{ tenantKey: "orst", role: "author", customRole: null }], "a contributor is an author; the roster's case does not matter");
  assert.deepEqual(byEmail(users, "sam@example.org").body.memberships, [{ tenantKey: "orst", role: "viewer", customRole: "translator" }], "a subscriber is a viewer, with the workspace's custom role");
  assert.deepEqual(byEmail(users, "shop@example.org").body.memberships, [{ tenantKey: "royalsociety", role: "admin", customRole: null }], "promoted");
  assert.ok(notes.some((n) => n.includes('shop@example.org: WordPress role "shop_manager" has no base role, read as viewer')));
  // one person on both engines: one record, each workspace with its own engine's role
  assert.deepEqual(byEmail(users, "ann@example.org").body, { name: "Ann", disabled: false, superAdmin: false, memberships: [{ tenantKey: "dga", role: "editor", customRole: null }, { tenantKey: "orst", role: "author", customRole: null }, { tenantKey: "royalsociety", role: "author", customRole: null }] });
  assert.equal(users.filter((u) => u.email === "ann@example.org").length, 1);
  // on a WordPress workspace's roster with a Strapi account only: not a member there, and said
  assert.deepEqual(byEmail(users, "sue@example.org").body.memberships, [{ tenantKey: "dga", role: "admin", customRole: null }]);
  assert.ok(notes.some((n) => n.includes("sue@example.org is on the roster of orst, a WordPress workspace, with no WordPress account")));
  // the service users are not people, and the rest are listed
  assert.deepEqual(wordpress, { read: 10, copied: 5, service: 2, unlisted: [
    "nobody <nobody@example.org> (editor)",
    "boss <boss@example.org> (administrator): a WordPress administrator, whom Studio lets in unscoped today; not made a super admin here (do that by hand if they should stay one)",
    "bob-wp <bob@example.org> (editor): on the roster of dga only, which does not run on WordPress",
  ] });
  assert.equal(byEmail(users, "svc-orst@svc.webx.internal"), undefined);
  assert.equal(byEmail(users, "nobody@example.org"), undefined);
  assert.equal(byEmail(users, "bob@example.org").body.disabled, true, "on no WordPress roster: Strapi's inactive account decides, as before");
});

test("someone whose Strapi account is inactive but whose WordPress account signs in keeps the WordPress workspaces only", () => {
  const ts = [dgaS, { ...orst, adminEmails: [...orst.adminEmails, "bob@example.org"] }, royal];
  const { users, notes } = mapUsers(strapiPeople, ts, { wordpressUsers: wpUsers, isServiceAccount: isService, promote: ["royalsociety:shop@example.org"] });
  assert.deepEqual(byEmail(users, "bob@example.org").body, { name: "Bob", disabled: false, superAdmin: false, memberships: [{ tenantKey: "orst", role: "editor", customRole: null }] });
  assert.ok(notes.some((n) => n.includes("bob@example.org: the Strapi account is inactive or blocked, so dga is left out; the WordPress workspaces (orst) are kept")));
  // without WordPress's users the same person is disabled, as before
  assert.equal(byEmail(mapUsers(strapiPeople, ts).users, "bob@example.org").body.disabled, true);
});

test("a WordPress workspace with no administrator on its roster stops the copy until one is promoted", () => {
  const { blocking, report } = mapUsers([], [orst, royal], { wordpressUsers: wpUsers, isServiceAccount: isService });
  assert.deepEqual(report.find((r) => r.tenantKey === "orst").admins, ["wanda@example.org"]);
  assert.equal(blocking.length, 1);
  assert.match(blocking[0], /^royalsociety would have no admin.*--promote royalsociety:<email> \(today's: ann@example\.org, shop@example\.org\)/);
});

test("what webx-control would refuse of a WordPress account on a roster stops the copy; one on no roster is only listed", () => {
  const odd = [{ id: 1, username: "x", email: "not-an-email", roles: ["editor"] }, { id: 2, username: "y", email: "bad address@example.org", roles: ["editor"] }, { id: 3, username: "z", roles: ["editor"] }];
  const r = mapUsers([], [{ key: "orst", engine: "wordpress", adminEmails: ["bad address@example.org", "q@example.org"] }], { wordpressUsers: odd });
  assert.deepEqual(r.blocking.filter((b) => b.includes("not an e-mail address")), ["bad address@example.org (WordPress user y): not an e-mail address webx-control accepts"]);
  assert.deepEqual(r.wordpress.unlisted, ["x <not-an-email> (editor)"]);
  assert.ok(r.notes.includes("WordPress user z has no e-mail: not copied"));
});
