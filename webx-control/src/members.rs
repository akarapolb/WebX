//! A workspace's own administrators (docs/c4-identity-plan.md, step 7). Once a workspace signs in through webx-control (`both` or
//! `control`), webx-control is where its people, their roles and how it signs in are kept, and Studio's Users, SSO and Security
//! screens read and write them here. Studio reads with its broker credential (it decides who may see what, as for every screen). A
//! change needs that credential and also the access token of the person making it, and webx-control decides for itself whether that
//! person may (D22): a good session of full scope in that workspace, of an admin there without a custom role, or of a super admin.
//! Every change is a row in the audit table under that person's address, with their session.
//!
//! What stays with the operator (the admin API): the workspace's `mode` and whether it trusts e-mails its provider did not verify,
//! disabling or deleting a person (who may belong to other workspaces), super admins, and sign-in identities.
//!
//! Rules beyond the plan's list, each with a test:
//!  - The last administrator stays: a change that would leave a workspace that has an enabled admin without a custom role with none
//!    is refused (`last_admin`). An operator can still do it.
//!  - A change of someone's role or custom role here ends their sessions here (the token names both), and only here: their sessions
//!    in other workspaces are not this workspace's to end. Taking them out does the same; their account stays, with whatever else
//!    it has.
//!  - A name is set only for a person made here: a workspace's administrator does not rename someone who may belong to others.
//!  - A new provider ends the sessions made with the old one, the administrator's own included (sessions.rs, put_policy).
use crate::db::Connection;
use crate::identity::{self, Keys, User};
use crate::mfa;
use crate::params;
use crate::roles;
use crate::secrets::SecretKey;
use crate::sessions::{self, Refusal};
use serde_json::{json, Value};

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}

/// The workspace's settings when it signs in through control: its people are kept here then, and not before.
fn switched(conn: &Connection, tenant: &str) -> Result<sessions::Policy, Refusal> {
    match sessions::policy(conn, tenant)? {
        None => Err(Refusal::new(404, "workspace_not_configured", "this workspace does not sign in through webx-control")),
        Some(p) if !p.signs_in() => Err(Refusal::new(409, "workspace_legacy", "this workspace does not sign in through webx-control yet: its engine keeps its people")),
        Some(p) => Ok(p),
    }
}

/// A person as the workspace's screens show them.
fn member_json(conn: &Connection, u: &User, tenant: &str) -> Result<Value, String> {
    Ok(json!({
        "email": u.email, "name": u.name, "role": u.role_in(tenant), "customRole": u.custom_role_in(tenant),
        "disabled": u.disabled, "superAdmin": u.super_admin, "mfaEnrolled": mfa::enrolled(conn, u.id)?,
    }))
}

/// The members of a workspace that signs in through control, by e-mail (Studio's Users screen, its seat count).
pub fn list(conn: &Connection, tenant: &str) -> Result<Vec<Value>, Refusal> {
    switched(conn, tenant)?;
    let emails = conn
        .query_map("SELECT u.email FROM users u JOIN memberships m ON m.user_id=u.id WHERE m.tenant_key=?1 ORDER BY u.email", params![tenant], |r| r.get::<_, String>(0))
        .map_err(e)?;
    let mut out = Vec::with_capacity(emails.len());
    for m in emails {
        if let Some(u) = identity::get(conn, &m)? {
            out.push(member_json(conn, &u, tenant)?);
        }
    }
    Ok(out)
}

/// One person as this workspace knows them: a member, or a super admin (who may act in every workspace); None for anyone else.
/// Studio asks before each slice of a background job whether its owner may still act here.
pub fn one(conn: &Connection, tenant: &str, email: &str) -> Result<Option<Value>, Refusal> {
    switched(conn, tenant)?;
    let Some(u) = identity::get(conn, email)? else { return Ok(None) };
    if !u.may_act_in(tenant) {
        return Ok(None);
    }
    Ok(Some(member_json(conn, &u, tenant)?))
}

/// The person behind `token` when they may do `action` (roles.rs: manage_people, manage_sign_in) in `tenant` (D22): a good session of
/// full scope in that workspace, of an admin there without a custom role or of a super admin. Returns them and their session's id.
fn manager(conn: &Connection, keys: &Keys, token: &str, tenant: &str, action: &str, now: i64) -> Result<(User, String), Refusal> {
    let (user, sid, in_tenant, scope) = sessions::person_of(conn, keys, token, now)?;
    if scope != "full" {
        return Err(Refusal::denied("mfa_enrolment_required", "set up a second factor first"));
    }
    if in_tenant.as_deref() != Some(tenant) {
        return Err(Refusal::denied("other_workspace", "this session works in another workspace"));
    }
    if !(user.super_admin || roles::may(user.role_in(tenant).unwrap_or(""), user.custom_role_in(tenant), action)) {
        return Err(Refusal::denied("not_an_administrator", "only an administrator of this workspace without a custom role may do this"));
    }
    Ok((user, sid))
}

/// How many people can manage the workspace: enabled admins without a custom role (a super admin belongs to no workspace, so is not
/// counted).
fn managers(conn: &Connection, tenant: &str) -> Result<i64, String> {
    conn.query_row(
        "SELECT COUNT(*) FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_key=?1 AND m.role='admin' AND m.custom_role IS NULL AND u.disabled=0",
        params![tenant],
        |r| r.get::<_, i64>(0),
    )
    .map_err(e)
}

fn last_admin() -> Refusal {
    Refusal::new(409, "last_admin", "this would leave the workspace without an administrator: make someone else one first")
}

/// Add a person to the workspace, or change their role or custom role in it. body: {role, customRole?, name?}. `customRole` left out
/// keeps the one they have (none for someone new); null takes it away. `name` is used only for a person made here. Returns the member
/// and whether the person was made here.
pub fn save(conn: &Connection, keys: &Keys, token: &str, tenant: &str, email: &str, body: &Value, now: i64) -> Result<(Value, bool), Refusal> {
    switched(conn, tenant)?;
    let (actor, sid) = manager(conn, keys, token, tenant, "manage_people", now)?;
    let email = email.trim().to_lowercase();
    if !identity::valid_email(&email) {
        return Err(Refusal::bad("email is not valid"));
    }
    let Some(fields) = body.as_object() else { return Err(Refusal::bad("body must be an object")) };
    if let Some(k) = fields.keys().find(|k| !["role", "customRole", "name"].contains(&k.as_str())) {
        return Err(Refusal::bad(&format!("{k} cannot be set here: disabling a person, super admins and sign-in identities are an operator's")));
    }
    let role = match body.get("role") {
        Some(Value::String(r)) if roles::is_base_role(r) => r.as_str(),
        _ => return Err(Refusal::bad(&format!("role must be one of {}", roles::BASE_ROLES.join(", ")))),
    };
    // None: keep what they have; Some(None): take it away
    let custom: Option<Option<String>> = match body.get("customRole") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(c)) if roles::valid_custom_role_key(c) => Some(Some(c.clone())),
        Some(_) => return Err(Refusal::bad("customRole must be a custom role's key, or null")),
    };
    let name = match body.get("name") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.chars().count() <= 200 && !s.chars().any(char::is_control) => Some(s.trim().to_string()).filter(|s| !s.is_empty()),
        Some(_) => return Err(Refusal::bad("name must be text of at most 200 characters")),
    };
    let tx = conn.unchecked_transaction().map_err(e)?;
    let before = identity::get(&tx, &email)?;
    let admins_before = managers(&tx, tenant)?;
    let at = sessions::stamp(now);
    let (user_id, created) = match &before {
        Some(u) => (u.id, false),
        None => {
            let id = tx
                .query_row("INSERT INTO users(email, name, disabled, super_admin, created_at, updated_at) VALUES (?1,?2,0,0,?3,?3) RETURNING id", params![email, name, at], |r| r.get::<_, i64>(0))
                .map_err(e)?;
            (id, true)
        }
    };
    let was = before.as_ref().and_then(|u| u.memberships.iter().find(|m| m.tenant_key == tenant)).map(|m| (m.role.clone(), m.custom_role.clone()));
    let new_custom = match (custom, &was) {
        (Some(c), _) => c,
        (None, Some((_, c))) => c.clone(),
        (None, None) => None,
    };
    tx.execute(
        "INSERT INTO memberships(user_id, tenant_key, role, custom_role) VALUES (?1,?2,?3,?4) ON CONFLICT(user_id, tenant_key) DO UPDATE SET role=?3, custom_role=?4",
        params![user_id, tenant, role, new_custom],
    )
    .map_err(e)?;
    if !created {
        tx.execute("UPDATE users SET updated_at=?2 WHERE id=?1", params![user_id, at]).map_err(e)?;
    }
    if admins_before > 0 && managers(&tx, tenant)? == 0 {
        return Err(last_admin());
    }
    let changed = was.as_ref().is_some_and(|(r, c)| r != role || *c != new_custom);
    if changed {
        sessions::end_where(&tx, now, "user_id=?1 AND tenant_key=?2", params![user_id, tenant], "membership_changed", &actor.email)?;
    }
    let action = match (&was, changed) {
        (None, _) => "member_added",
        (Some(_), true) => "member_changed",
        (Some(_), false) => "member_saved",
    };
    let detail = format!(
        "role={role}{}{} by session {sid}",
        new_custom.as_deref().map(|c| format!(" custom_role={c}")).unwrap_or_default(),
        if created { " (a new person)" } else { "" },
    );
    sessions::audit_row(&tx, now, action, "webx::membership", Some(&user_id.to_string()), Some(&email), Some(tenant), &actor.email, &detail)?;
    tx.commit().map_err(e)?;
    let u = identity::get(conn, &email)?.ok_or("the member vanished")?;
    Ok((member_json(conn, &u, tenant)?, created))
}

/// Take a person out of the workspace: their sessions here end; their account stays, with their other workspaces. False when they are
/// not a member.
pub fn remove(conn: &Connection, keys: &Keys, token: &str, tenant: &str, email: &str, now: i64) -> Result<bool, Refusal> {
    switched(conn, tenant)?;
    let (actor, sid) = manager(conn, keys, token, tenant, "manage_people", now)?;
    let tx = conn.unchecked_transaction().map_err(e)?;
    let Some(u) = identity::get(&tx, email)? else { return Ok(false) };
    let Some(m) = u.memberships.iter().find(|m| m.tenant_key == tenant) else { return Ok(false) };
    let admins_before = managers(&tx, tenant)?;
    tx.execute("DELETE FROM memberships WHERE user_id=?1 AND tenant_key=?2", params![u.id, tenant]).map_err(e)?;
    if admins_before > 0 && managers(&tx, tenant)? == 0 {
        return Err(last_admin());
    }
    sessions::end_where(&tx, now, "user_id=?1 AND tenant_key=?2", params![u.id, tenant], "membership_removed", &actor.email)?;
    let detail = format!("was role={}{} by session {sid}", m.role, m.custom_role.as_deref().map(|c| format!(" custom_role={c}")).unwrap_or_default());
    sessions::audit_row(&tx, now, "member_removed", "webx::membership", Some(&u.id.to_string()), Some(&u.email), Some(tenant), &actor.email, &detail)?;
    tx.commit().map_err(e)?;
    Ok(true)
}

/// A workspace's sign-in settings as Studio's screens show them (the client secret only as there or not), in any mode: Studio reads
/// the mode to know where the workspace's people are kept. None when the workspace has no settings here (it is `legacy` then).
pub fn settings(conn: &Connection, tenant: &str) -> Result<Option<Value>, String> {
    Ok(sessions::policy(conn, tenant)?.map(|p| p.to_json()))
}

/// What a workspace's administrator may change of how it signs in.
const ADMIN_SETTINGS: [&str; 7] = ["issuer", "clientId", "clientSecret", "allowJit", "jitRole", "mfaRequired", "acceptIdpMfa"];

/// A workspace's administrator changes how it signs in: any of ADMIN_SETTINGS, the rest kept as it is, with the operator's checks
/// (sessions.rs put_policy: an https issuer that is not a discovery document, a role made on the spot that manages nobody, the grace
/// period counted from when a second factor was first required). The mode and whether unverified e-mails count stay the operator's.
/// A new provider ends the sessions made with the old one, the administrator's own included. Returns the settings as saved.
pub fn save_settings(conn: &Connection, keys: &Keys, secrets: Option<&SecretKey>, token: &str, tenant: &str, body: &Value, now: i64) -> Result<Value, Refusal> {
    let current = switched(conn, tenant)?;
    let (actor, _) = manager(conn, keys, token, tenant, "manage_sign_in", now)?;
    let Some(fields) = body.as_object() else { return Err(Refusal::bad("body must be an object")) };
    if let Some(k) = fields.keys().find(|k| !ADMIN_SETTINGS.contains(&k.as_str())) {
        return Err(Refusal::bad(&format!("{k} cannot be changed here: the mode and whether unverified e-mails count are set by an operator")));
    }
    let mut merged = json!({
        "mode": current.mode, "issuer": current.issuer, "clientId": current.client_id, "allowJit": current.allow_jit, "jitRole": current.jit_role,
        "requireVerifiedEmail": current.require_verified_email, "mfaRequired": current.mfa_required, "acceptIdpMfa": current.accept_idp_mfa,
    });
    for (k, v) in fields {
        merged[k] = v.clone();
    }
    sessions::put_policy_as(conn, secrets, tenant, &merged, now, &actor.email).map_err(|m| Refusal::bad(&m))?;
    Ok(settings(conn, tenant)?.unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit;
    use crate::jobs;
    use crate::sessions::{Begun, Config, SignIn};

    const T0: i64 = 1_800_000_000;
    const DGA: &str = "https://idp.example/realms/dga";
    const PEA: &str = "https://idp.example/realms/pea";

    fn setup() -> (Connection, Keys, Config) {
        let c = crate::db::test_db();
        c.execute_batch(audit::DDL).unwrap();
        c.execute_batch(identity::DDL).unwrap();
        c.execute_batch(sessions::DDL).unwrap();
        sessions::migrate(&c).unwrap();
        c.execute_batch(mfa::DDL).unwrap();
        c.execute_batch(jobs::DDL).unwrap();
        let keys = Keys::load(&c, None, None).unwrap();
        for (t, i) in [("dga", DGA), ("pea", PEA)] {
            sessions::put_policy(&c, None, t, &json!({"mode": "both", "issuer": i, "clientId": "webx-studio"}), T0).unwrap();
        }
        let user = |email: &str, ms: Value| identity::upsert(&c, email, &json!({"memberships": ms}), &sessions::stamp(T0)).unwrap();
        user("ann@example.org", json!([{"tenantKey": "dga", "role": "admin"}, {"tenantKey": "pea", "role": "viewer"}]));
        user("bob@example.org", json!([{"tenantKey": "dga", "role": "editor"}]));
        user("cat@example.org", json!([{"tenantKey": "dga", "role": "admin", "customRole": "reviewer"}]));
        (c, keys, Config::default())
    }
    /// A session for `email` in `tenant` (signed in through the workspace's provider), and its access token.
    fn signed_in(c: &Connection, k: &Keys, cfg: &Config, email: &str, tenant: &str, now: i64) -> (String, String) {
        let req = SignIn {
            issuer: if tenant == "pea" { PEA } else { DGA }.into(), subject: format!("sub-{email}"), email: email.into(), email_verified: true,
            amr: vec![], ip: None, user_agent: None, tenant: tenant.into(),
        };
        match sessions::sign_in(c, k, cfg, &req, now).unwrap() {
            Begun::Session(v) => (v["sessionId"].as_str().unwrap().to_string(), v["accessToken"].as_str().unwrap().to_string()),
            Begun::MfaRequired(v) => panic!("no second factor expected: {v}"),
        }
    }
    fn reason<T: std::fmt::Debug>(r: Result<T, Refusal>) -> &'static str {
        r.unwrap_err().reason
    }
    fn live(c: &Connection, sid: &str, now: i64) -> bool {
        sessions::status(c, sid, now).unwrap().unwrap()["active"] == json!(true)
    }
    fn rows(c: &Connection, action: &str) -> Vec<(String, String, String)> {
        c.query_map("SELECT COALESCE(admin_email, ''), actor, target_ref FROM audit WHERE action=?1 ORDER BY id", params![action], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
    }

    #[test]
    fn an_administrator_adds_changes_and_removes_people() {
        let (c, k, cfg) = setup();
        let (_, ann) = signed_in(&c, &k, &cfg, "ann@example.org", "dga", T0);
        // someone new: made here, with the name given
        let (m, created) = save(&c, &k, &ann, "dga", "Dan@Example.org", &json!({"role": "author", "name": "Dan"}), T0 + 1).unwrap();
        assert!(created);
        assert_eq!((m["email"].clone(), m["name"].clone(), m["role"].clone(), m["customRole"].clone()), (json!("dan@example.org"), json!("Dan"), json!("author"), json!(null)));
        // someone who exists elsewhere (ann's pea viewer): a membership here, and their name stays theirs
        identity::upsert(&c, "eve@example.org", &json!({"name": "Eve", "memberships": [{"tenantKey": "pea", "role": "editor"}]}), &sessions::stamp(T0)).unwrap();
        let (m, created) = save(&c, &k, &ann, "dga", "eve@example.org", &json!({"role": "editor", "customRole": "reviewer", "name": "Mallory"}), T0 + 2).unwrap();
        assert!(!created);
        assert_eq!((m["name"].clone(), m["role"].clone(), m["customRole"].clone()), (json!("Eve"), json!("editor"), json!("reviewer")));
        let eve = identity::get(&c, "eve@example.org").unwrap().unwrap();
        assert_eq!(eve.role_in("pea"), Some("editor"), "her other workspace is untouched");
        // the list, by e-mail
        let emails: Vec<Value> = list(&c, "dga").unwrap().iter().map(|m| m["email"].clone()).collect();
        assert_eq!(emails, vec![json!("ann@example.org"), json!("bob@example.org"), json!("cat@example.org"), json!("dan@example.org"), json!("eve@example.org")]);
        // a custom role left out is kept; null takes it away
        let (m, _) = save(&c, &k, &ann, "dga", "eve@example.org", &json!({"role": "author"}), T0 + 3).unwrap();
        assert_eq!((m["role"].clone(), m["customRole"].clone()), (json!("author"), json!("reviewer")));
        let (m, _) = save(&c, &k, &ann, "dga", "eve@example.org", &json!({"role": "author", "customRole": null}), T0 + 4).unwrap();
        assert_eq!(m["customRole"], json!(null));
        // out of dga: her account stays, with pea
        assert!(remove(&c, &k, &ann, "dga", "eve@example.org", T0 + 5).unwrap());
        assert!(!remove(&c, &k, &ann, "dga", "eve@example.org", T0 + 6).unwrap(), "not a member any more");
        let eve = identity::get(&c, "eve@example.org").unwrap().unwrap();
        assert_eq!((eve.role_in("dga"), eve.role_in("pea")), (None, Some("editor")));
        // each change is on the record under the administrator's address, with the person it is about
        assert_eq!(rows(&c, "member_added").iter().map(|r| (r.0.as_str(), r.1.as_str())).collect::<Vec<_>>(), vec![("dan@example.org", "ann@example.org"), ("eve@example.org", "ann@example.org")]);
        assert_eq!(rows(&c, "member_changed").len(), 2);
        assert!(rows(&c, "member_removed")[0].2.starts_with("was role=author"));
    }

    #[test]
    fn only_an_administrator_without_a_custom_role_in_this_workspace_changes_its_people() {
        let (c, k, cfg) = setup();
        let body = json!({"role": "editor"});
        let (_, bob) = signed_in(&c, &k, &cfg, "bob@example.org", "dga", T0);
        assert_eq!(reason(save(&c, &k, &bob, "dga", "dan@example.org", &body, T0 + 1)), "not_an_administrator", "an editor");
        let (_, cat) = signed_in(&c, &k, &cfg, "cat@example.org", "dga", T0);
        assert_eq!(reason(save(&c, &k, &cat, "dga", "dan@example.org", &body, T0 + 1)), "not_an_administrator", "an admin with a custom role (D22)");
        assert_eq!(reason(remove(&c, &k, &cat, "dga", "bob@example.org", T0 + 1)), "not_an_administrator");
        // ann is dga's admin, but her session in pea (where she is a viewer) is not dga's: no reaching across workspaces
        let (_, ann_pea) = signed_in(&c, &k, &cfg, "ann@example.org", "pea", T0);
        assert_eq!(reason(save(&c, &k, &ann_pea, "dga", "dan@example.org", &body, T0 + 1)), "other_workspace");
        assert_eq!(reason(save(&c, &k, &ann_pea, "pea", "dan@example.org", &body, T0 + 1)), "not_an_administrator");
        // a token that is not a live session's
        assert_eq!(reason(save(&c, &k, "not.a.token", "dga", "dan@example.org", &body, T0 + 1)), "unauthenticated");
        let (sid, ann) = signed_in(&c, &k, &cfg, "ann@example.org", "dga", T0);
        sessions::logout(&c, &sid, T0 + 1).unwrap();
        assert_eq!(reason(save(&c, &k, &ann, "dga", "dan@example.org", &body, T0 + 2)), "unauthenticated", "after logout");
        // a super admin acting in the workspace may
        identity::upsert(&c, "root@example.org", &json!({"superAdmin": true, "memberships": []}), &sessions::stamp(T0)).unwrap();
        sessions::set_identities(&c, "root@example.org", &json!({"identities": [{"issuer": DGA, "subject": "sub-root@example.org"}]}), T0).unwrap();
        let (_, root) = signed_in(&c, &k, &cfg, "root@example.org", "dga", T0);
        assert!(save(&c, &k, &root, "dga", "dan@example.org", &body, T0 + 1).is_ok());
        assert_eq!(count(&c, "SELECT COUNT(*) FROM audit WHERE action LIKE 'member_%'"), 1, "only the super admin's change happened");
    }

    #[test]
    fn a_session_that_must_set_up_a_second_factor_manages_nothing() {
        let (c, k, cfg) = setup();
        sessions::put_policy(&c, None, "dga", &json!({"mode": "both", "issuer": DGA, "clientId": "webx-studio", "mfaRequired": true, "mfaRequiredAt": "2026-01-01T00:00:00.000Z"}), T0).unwrap();
        let (_, ann) = signed_in(&c, &k, &cfg, "ann@example.org", "dga", T0);
        assert_eq!(reason(save(&c, &k, &ann, "dga", "dan@example.org", &json!({"role": "editor"}), T0 + 1)), "mfa_enrolment_required");
        assert_eq!(reason(save_settings(&c, &k, None, &ann, "dga", &json!({"mfaRequired": false}), T0 + 1)), "mfa_enrolment_required");
    }

    #[test]
    fn the_last_administrator_stays() {
        let (c, k, cfg) = setup();
        let (_, ann) = signed_in(&c, &k, &cfg, "ann@example.org", "dga", T0);
        assert_eq!(reason(save(&c, &k, &ann, "dga", "ann@example.org", &json!({"role": "editor"}), T0 + 1)), "last_admin");
        assert_eq!(reason(save(&c, &k, &ann, "dga", "ann@example.org", &json!({"role": "admin", "customRole": "reviewer"}), T0 + 1)), "last_admin", "a custom role takes managing away");
        assert_eq!(reason(remove(&c, &k, &ann, "dga", "ann@example.org", T0 + 1)), "last_admin");
        assert_eq!(identity::get(&c, "ann@example.org").unwrap().unwrap().role_in("dga"), Some("admin"), "nothing changed");
        // with a second administrator, ann may step down
        save(&c, &k, &ann, "dga", "bob@example.org", &json!({"role": "admin"}), T0 + 2).unwrap();
        save(&c, &k, &ann, "dga", "ann@example.org", &json!({"role": "editor"}), T0 + 3).unwrap();
        assert_eq!(identity::get(&c, "ann@example.org").unwrap().unwrap().role_in("dga"), Some("editor"));
    }

    #[test]
    fn a_change_ends_the_persons_sessions_here_and_nowhere_else() {
        let (c, k, cfg) = setup();
        let (_, ann) = signed_in(&c, &k, &cfg, "ann@example.org", "dga", T0);
        identity::upsert(&c, "bob@example.org", &json!({"memberships": [{"tenantKey": "dga", "role": "editor"}, {"tenantKey": "pea", "role": "editor"}]}), &sessions::stamp(T0)).unwrap();
        let (bob_dga, _) = signed_in(&c, &k, &cfg, "bob@example.org", "dga", T0);
        let (bob_pea, _) = signed_in(&c, &k, &cfg, "bob@example.org", "pea", T0);
        // saving what he has already ends nothing
        save(&c, &k, &ann, "dga", "bob@example.org", &json!({"role": "editor"}), T0 + 1).unwrap();
        assert!(live(&c, &bob_dga, T0 + 2) && live(&c, &bob_pea, T0 + 2));
        save(&c, &k, &ann, "dga", "bob@example.org", &json!({"role": "viewer"}), T0 + 3).unwrap();
        assert!(!live(&c, &bob_dga, T0 + 4), "his dga session named his old role");
        assert!(live(&c, &bob_pea, T0 + 4), "pea's is not dga's to end");
        let (bob_dga, _) = signed_in(&c, &k, &cfg, "bob@example.org", "dga", T0 + 5);
        remove(&c, &k, &ann, "dga", "bob@example.org", T0 + 6).unwrap();
        assert!(!live(&c, &bob_dga, T0 + 7) && live(&c, &bob_pea, T0 + 7));
        let ended: Vec<String> = c.query_map("SELECT target_ref FROM audit WHERE action='revoke' ORDER BY id", params![], |r| r.get(0)).unwrap();
        assert_eq!(ended, vec!["membership_changed", "membership_removed"]);
    }

    #[test]
    fn what_an_administrator_sends_is_checked() {
        let (c, k, cfg) = setup();
        let (_, ann) = signed_in(&c, &k, &cfg, "ann@example.org", "dga", T0);
        for (email, body, why) in [
            ("dan@example.org", json!({"role": "owner"}), "a role the catalogue does not know"),
            ("dan@example.org", json!({}), "no role"),
            ("dan@example.org", json!({"role": "editor", "customRole": "Not A Key"}), "a custom role key"),
            ("dan@example.org", json!({"role": "editor", "superAdmin": true}), "making a super admin"),
            ("dan@example.org", json!({"role": "editor", "disabled": true}), "disabling"),
            ("dan@example.org", json!({"role": "editor", "name": "x".repeat(201)}), "a long name"),
            ("not an address", json!({"role": "editor"}), "an e-mail"),
            ("dan@example.org", json!(["editor"]), "not an object"),
        ] {
            assert_eq!(reason(save(&c, &k, &ann, "dga", email, &body, T0 + 1)), "bad_request", "{why}");
        }
        assert_eq!(count(&c, "SELECT COUNT(*) FROM users WHERE email='dan@example.org'"), 0);
    }

    #[test]
    fn a_workspace_that_does_not_sign_in_through_control_keeps_its_people_in_its_engine() {
        let (c, k, cfg) = setup();
        let (_, ann) = signed_in(&c, &k, &cfg, "ann@example.org", "dga", T0);
        sessions::put_policy(&c, None, "orst", &json!({"mode": "legacy"}), T0).unwrap();
        assert_eq!(reason(list(&c, "orst")), "workspace_legacy");
        assert_eq!(reason(one(&c, "orst", "ann@example.org")), "workspace_legacy");
        assert_eq!(reason(list(&c, "nowhere")), "workspace_not_configured");
        assert_eq!(reason(save(&c, &k, &ann, "orst", "dan@example.org", &json!({"role": "editor"}), T0 + 1)), "workspace_legacy");
        // dga going back to legacy (the rollback) ends ann's session, and her change with it
        sessions::put_policy(&c, None, "dga", &json!({"mode": "legacy"}), T0 + 2).unwrap();
        assert_eq!(reason(save(&c, &k, &ann, "dga", "dan@example.org", &json!({"role": "editor"}), T0 + 3)), "workspace_legacy");
        // the mode is readable in every case: Studio asks it to know where people are kept
        assert_eq!(settings(&c, "orst").unwrap().unwrap()["mode"], json!("legacy"));
        assert_eq!(settings(&c, "nowhere").unwrap(), None);
    }

    #[test]
    fn one_person_as_the_workspace_knows_them() {
        let (c, _, _) = setup();
        identity::upsert(&c, "root@example.org", &json!({"superAdmin": true, "memberships": []}), &sessions::stamp(T0)).unwrap();
        assert_eq!(one(&c, "dga", "bob@example.org").unwrap().unwrap()["role"], json!("editor"));
        assert_eq!(one(&c, "dga", "BOB@example.org").unwrap().unwrap()["email"], json!("bob@example.org"));
        let root = one(&c, "dga", "root@example.org").unwrap().unwrap();
        assert_eq!((root["role"].clone(), root["superAdmin"].clone()), (json!(null), json!(true)), "a super admin may act anywhere");
        assert_eq!(one(&c, "pea", "bob@example.org").unwrap(), None, "not a member of pea");
        assert_eq!(one(&c, "dga", "nobody@example.org").unwrap(), None);
        identity::upsert(&c, "bob@example.org", &json!({"disabled": true, "memberships": [{"tenantKey": "dga", "role": "editor"}]}), &sessions::stamp(T0)).unwrap();
        assert_eq!(one(&c, "dga", "bob@example.org").unwrap().unwrap()["disabled"], json!(true), "shown, and shown disabled");
    }

    #[test]
    fn an_administrator_changes_how_the_workspace_signs_in_but_not_its_mode() {
        let (c, k, cfg) = setup();
        let key = {
            use base64::engine::general_purpose::STANDARD;
            use base64::Engine;
            SecretKey::from_base64(&STANDARD.encode([7u8; 32])).unwrap()
        };
        let (ann_sid, ann) = signed_in(&c, &k, &cfg, "ann@example.org", "dga", T0);
        let (bob_sid, bob) = signed_in(&c, &k, &cfg, "bob@example.org", "dga", T0);
        // an editor may not
        assert_eq!(reason(save_settings(&c, &k, Some(&key), &bob, "dga", &json!({"mfaRequired": true}), T0 + 1)), "not_an_administrator");
        // the requirement and the secret; the rest stays
        let s = save_settings(&c, &k, Some(&key), &ann, "dga", &json!({"mfaRequired": true, "clientSecret": "s3cret", "acceptIdpMfa": true}), T0 + 2).unwrap();
        assert_eq!((s["mfaRequired"].clone(), s["hasClientSecret"].clone(), s["acceptIdpMfa"].clone(), s["issuer"].clone(), s["mode"].clone()), (json!(true), json!(true), json!(true), json!(DGA), json!("both")));
        assert!(s.get("clientSecret").is_none(), "never shown");
        let first = s["mfaRequiredAt"].clone();
        let s = save_settings(&c, &k, Some(&key), &ann, "dga", &json!({"allowJit": true, "jitRole": "viewer"}), T0 + 60).unwrap();
        assert_eq!((s["mfaRequiredAt"].clone(), s["hasClientSecret"].clone()), (first, json!(true)), "the grace period does not start again; the secret is kept");
        // what stays the operator's, and the operator's checks
        for (body, why) in [
            (json!({"mode": "control"}), "the mode"),
            (json!({"requireVerifiedEmail": false}), "unverified e-mails"),
            (json!({"mfaRequiredAt": "2020-01-01T00:00:00.000Z"}), "backdating the grace period"),
            (json!({"issuer": "https://evil.example/.well-known/openid-configuration"}), "a discovery document as the issuer"),
            (json!({"issuer": "http://idp.internal/realms/x"}), "an issuer that is not https"),
            (json!({"allowJit": true, "jitRole": "admin"}), "people made on the spot who manage the workspace"),
            (json!({"clientSecret": ""}), "an empty secret"),
        ] {
            assert_eq!(reason(save_settings(&c, &k, Some(&key), &ann, "dga", &body, T0 + 61)), "bad_request", "{why}");
        }
        assert_eq!(sessions::policy(&c, "dga").unwrap().unwrap().mode, "both");
        // a new provider ends the sessions made with the old one, the administrator's own included, under her name
        save_settings(&c, &k, Some(&key), &ann, "dga", &json!({"issuer": "https://idp.example/realms/dga-2"}), T0 + 62).unwrap();
        assert!(!live(&c, &ann_sid, T0 + 63) && !live(&c, &bob_sid, T0 + 63));
        let saved = rows(&c, "workspace_identity_saved");
        assert_eq!(saved.iter().filter(|r| r.1 == "ann@example.org").count(), 3, "three saves by ann, after the operator's two");
        assert!(saved.last().unwrap().2.contains("issuer=https://idp.example/realms/dga-2"));
    }

    fn count(c: &Connection, sql: &str) -> i64 {
        c.query_row(sql, params![], |r| r.get(0)).unwrap()
    }
}
