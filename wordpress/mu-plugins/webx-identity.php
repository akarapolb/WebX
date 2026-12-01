<?php
// C4 step 9 (docs/c4-identity-plan.md, decision D18): WordPress believes who is acting only from webx-control's signed token.
//
// Studio calls WordPress on a service account's application password for a person signed in through webx-control, and for a
// background job's owner, and sends webx-control's 60-second engine token in X-WebX-Acting. This file checks that token as
// webx-control checks its own (strapi-cms/src/utils/webx-token.ts does the same for Strapi) and holds the call to what the token's
// person may do, since the service account itself may do anything:
//
//   - their workspace is the token's (the wtenant term of that key): they read, write and upload only there;
//   - their base role is the token's, applied from webx-control's role catalogue (webx-control/src/roles.rs):
//
//                read   create  update/delete  publish  media
//       admin    all    yes     all            yes      upload, change all
//       editor   all    yes     all            yes      upload, change all
//       author   own    yes     own            no       upload, change own
//       viewer   all    no      none           no       none
//       a super admin acting in a workspace: everything there. A role the catalogue does not know: nothing.
//
//     "Own" is what was made for them (_webx_owner, their webx-control id, recorded when an entry or image is made on their
//     behalf), or what their own WordPress account of the same e-mail wrote (its author), from before they signed in this way;
//   - their custom role is the token's, its permissions read from webx-control's copy (GET /engine/tenants/<key>/custom-roles,
//     kept 15 seconds). It only takes away, as custom-role-enforcement.php applies it to a person's own account; a role webx-control
//     does not have allows nothing;
//   - the call reaches the workspace's content (the post types custom-role-enforcement.php governs) and its media, and beside them
//     only the reads Studio needs (the wtenant terms, the type and taxonomy lists). Everything else is refused, the user list too.
//
// Nothing here fails open: a token that cannot be checked, or a custom role that cannot be looked up, is refused.
//
// The service accounts are WORDPRESS_SCHEDULER_USERNAME (Studio's scheduler) and the logins in WEBX_SERVICE_ACCOUNTS
// (comma-separated); logins, not e-mails, since a person can change their own e-mail. Another account's X-WebX-Acting is ignored:
// it acts as itself, as before. A shared service account's call without a token is the scheduler's own (bookkeeping, releases, new
// workspaces' terms): unscoped, as before.
//
// C4 step 10: each workspace has a service account of its own, the user `svc-<key>` (an editor), whose application password
// webx-control keeps (webx-control/src/credentials.rs) and Studio calls with for someone in that workspace. It is believed for its
// own workspace only, and refused without a token: a workspace's credential that leaks gives nothing on its own, never another
// workspace.
//
// Switched on by WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN in the container. With either unset a token is refused and nothing
// else changes; Studio sends one only when its operator says WordPress checks them (WEBX_WORDPRESS_CHECKS_ACTING=1).

const WEBX_ID_ISSUER = 'webx-control';
const WEBX_ID_AUDIENCE = 'engine';
/** Clocks differ a little between machines; webx-control's engine tokens last 60 seconds. */
const WEBX_ID_LEEWAY = 30;

/** webx-control's address and the engines' read-only credential, or null when step 9 is off here. */
function webx_id_config(): ?array
{
    $base = rtrim(trim((string) getenv('WEBX_CONTROL_URL')), '/');
    $token = trim((string) getenv('WEBX_CONTROL_ENGINE_TOKEN'));
    return ($base !== '' && $token !== '') ? ['base' => $base, 'token' => $token] : null;
}

/** base64url in its one canonical spelling, else null: a signature with other unused bits must not pass (webx-control's
 * verify_strict, Studio's and Strapi's checks). */
function webx_id_b64(string $s): ?string
{
    if (!preg_match('/^[A-Za-z0-9_-]*\z/', $s)) return null;
    $b = base64_decode(strtr($s, '-_', '+/') . str_repeat('=', (4 - strlen($s) % 4) % 4), true);
    if ($b === false) return null;
    return rtrim(strtr(base64_encode($b), '+/', '-_'), '=') === $s ? $b : null;
}

/** A JSON object's members, or null for anything else. */
function webx_id_object(?string $json): ?array
{
    if ($json === null) return null;
    $v = json_decode($json);
    return is_object($v) ? get_object_vars($v) : null;
}

/** webx-control's published signing keys (Ed25519 only, malformed entries skipped) by key id, or null when it cannot be read. */
function webx_id_fetch_keys(array $cfg): ?array
{
    $r = wp_remote_get($cfg['base'] . '/.well-known/jwks.json', ['timeout' => 5]);
    if (is_wp_error($r) || wp_remote_retrieve_response_code($r) !== 200) return null;
    $body = json_decode(wp_remote_retrieve_body($r), true);
    if (!is_array($body) || !is_array($body['keys'] ?? null)) return null;
    $keys = [];
    foreach ($body['keys'] as $k) {
        if (!is_array($k) || ($k['kty'] ?? null) !== 'OKP' || ($k['crv'] ?? null) !== 'Ed25519') continue;
        if (!is_string($k['kid'] ?? null) || $k['kid'] === '' || !is_string($k['x'] ?? null)) continue;
        if (array_key_exists('alg', $k) && $k['alg'] !== 'EdDSA') continue;
        $raw = webx_id_b64($k['x']);
        if ($raw === null || strlen($raw) !== 32) continue;
        $keys[$k['kid']] = $k['x'];
    }
    return $keys ?: null;
}

/** The public key `kid` names, as Studio and Strapi keep webx-control's key set (D16's rules for a verifier): read again after five
 * minutes or for a key id not seen before, at most once a minute, and kept up to a day while webx-control cannot be reached. */
function webx_id_key(string $kid): ?string
{
    $cfg = webx_id_config();
    if (!$cfg) return null;
    $now = time();
    $state = get_option('webx_id_keys');
    if (!is_array($state) || ($state['base'] ?? null) !== $cfg['base']) {
        $state = ['base' => $cfg['base'], 'keys' => [], 'fetched' => 0, 'tried' => 0];
    }
    $stale = $now - (int) $state['fetched'] > 5 * MINUTE_IN_SECONDS;
    if (($stale || !isset($state['keys'][$kid])) && $now - (int) $state['tried'] >= MINUTE_IN_SECONDS) {
        $state['tried'] = $now;
        $fresh = webx_id_fetch_keys($cfg);
        if ($fresh) {
            $state['keys'] = $fresh;
            $state['fetched'] = $now;
        }
        update_option('webx_id_keys', $state, false);
    }
    if ($now - (int) $state['fetched'] > DAY_IN_SECONDS) return null; // nothing fresher than a day: nobody is believed
    $x = $state['keys'][$kid] ?? null;
    return is_string($x) ? webx_id_b64($x) : null;
}

/** Checks an acting token as webx-control's own verify_token does (alg, kid, signature, iss, aud, the times with
 * WEBX_ID_LEEWAY, and every claim a verifier relies on). ['ok' => true, 'claims' => [...]] or ['ok' => false, 'why' => ...]. */
function webx_id_verify(string $token, int $now, callable $key_for): array
{
    $no = fn (string $why) => ['ok' => false, 'why' => $why];
    $text = fn ($v) => is_string($v) && $v !== '';
    $text_or_null = fn ($v) => $v === null || (is_string($v) && $v !== '');
    if ($token === '' || strlen($token) > 32 * 1024) return $no('not a token');
    $pieces = explode('.', $token);
    if (count($pieces) !== 3) return $no('not a token');
    [$h, $c, $s] = $pieces;
    $header = webx_id_object(webx_id_b64($h));
    if (!$header || ($header['alg'] ?? null) !== 'EdDSA') return $no('unsupported algorithm');
    if (!$text($header['kid'] ?? null)) return $no('no key id');
    $key = $key_for($header['kid']);
    if ($key === null || strlen($key) !== 32) return $no('unknown signing key');
    $sig = webx_id_b64($s);
    if ($sig === null || strlen($sig) !== 64) return $no('bad signature');
    try {
        $good = sodium_crypto_sign_verify_detached($sig, $h . '.' . $c, $key);
    } catch (Throwable $e) {
        $good = false;
    }
    if (!$good) return $no('bad signature');
    $cl = webx_id_object(webx_id_b64($c));
    if (!$cl) return $no('not a token');
    if (($cl['iss'] ?? null) !== WEBX_ID_ISSUER) return $no('wrong issuer');
    if (($cl['aud'] ?? null) !== WEBX_ID_AUDIENCE) return $no('wrong audience');
    if (!is_int($cl['exp'] ?? null) || !is_int($cl['nbf'] ?? null)) return $no('not a token');
    if ($cl['exp'] + WEBX_ID_LEEWAY <= $now) return $no('expired');
    if ($cl['nbf'] - WEBX_ID_LEEWAY > $now) return $no('not yet valid');
    if (!$text($cl['sub'] ?? null) || !$text($cl['uid'] ?? null) || !$text($cl['jti'] ?? null)) return $no('not a token');
    if (!$text($cl['tid'] ?? null) || !preg_match('/^[a-z0-9-]{2,32}\z/', $cl['tid'])) return $no('no workspace');
    if (!$text_or_null($cl['role'] ?? null) || !$text_or_null($cl['crole'] ?? null) || !is_bool($cl['sa'] ?? null)) return $no('not a token');
    $job = ($cl['purpose'] ?? null) === 'job';
    if ($job ? !$text($cl['job'] ?? null) : !$text($cl['sid'] ?? null)) return $no('neither a session nor a job');
    return ['ok' => true, 'claims' => [
        'email' => strtolower($cl['sub']), 'uid' => $cl['uid'], 'tenantKey' => $cl['tid'], 'role' => $cl['role'] ?? null,
        'customRole' => $cl['crole'] ?? null, 'superAdmin' => $cl['sa'], 'sid' => $job ? null : $cl['sid'], 'job' => $job ? $cl['job'] : null,
        'exp' => $cl['exp'],
    ]];
}

/** The logins whose X-WebX-Acting is believed: Studio's scheduler and WEBX_SERVICE_ACCOUNTS. */
function webx_id_service_logins(): array
{
    $names = array_merge([(string) getenv('WORDPRESS_SCHEDULER_USERNAME')], explode(',', (string) getenv('WEBX_SERVICE_ACCOUNTS')));
    return array_values(array_filter(array_map(fn ($n) => strtolower(trim($n)), $names), fn ($n) => $n !== ''));
}

/** The workspace whose own service account `user` is (the login `svc-<key>`, C4 step 10), or null for any other account. */
function webx_id_workspace_of($user): ?string
{
    if (!($user instanceof WP_User) || !$user->exists()) return null;
    return preg_match('/^svc-([a-z0-9-]{2,32})\z/', strtolower($user->user_login), $m) ? $m[1] : null;
}

function webx_id_is_service_account($user): bool
{
    if (!($user instanceof WP_User) || !$user->exists()) return false;
    return in_array(strtolower($user->user_login), webx_id_service_logins(), true) || webx_id_workspace_of($user) !== null;
}

/** Who the current request acts for: null when nobody (no X-WebX-Acting, or a call from an account that is not a service account,
 * whose header is ignored), a WP_Error when the token is not good, else the token's claims plus the workspace's term id and the
 * person's own WordPress account (0 for none). Read from the HTTP request itself, so every request of a batch is the same; worked
 * out once per request. */
function webx_id_acting()
{
    static $memo = [];
    $header = isset($_SERVER['HTTP_X_WEBX_ACTING']) ? trim((string) $_SERVER['HTTP_X_WEBX_ACTING']) : '';
    $user = wp_get_current_user();
    $deny = fn (string $why, int $status = 403) => new WP_Error('webx_forbidden', $why, ['status' => $status]);
    // a workspace's own service account acts only for someone in it (C4 step 10): on its own it may do nothing
    $own = webx_id_workspace_of($user);
    if ($header === '') {
        return $own !== null ? $deny("A workspace's service account acts only for someone, on webx-control's token (X-WebX-Acting).") : null;
    }
    if (!webx_id_is_service_account($user)) return null;
    if (array_key_exists($header, $memo)) return $memo[$header];
    if (!webx_id_config()) {
        return $memo[$header] = $deny('This WordPress does not check acting tokens: set WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN.');
    }
    if (!function_exists('sodium_crypto_sign_verify_detached')) {
        return $memo[$header] = $deny('This WordPress cannot check acting tokens: PHP has no libsodium.', 503);
    }
    $v = webx_id_verify($header, time(), 'webx_id_key');
    if (!$v['ok']) return $memo[$header] = $deny('The acting token is not good: ' . $v['why'] . '.');
    $a = $v['claims'];
    if ($own !== null && $own !== $a['tenantKey']) return $memo[$header] = $deny('This service account acts only in its own workspace.');
    $term = get_term_by('slug', $a['tenantKey'], 'wtenant');
    if (!$term || is_wp_error($term)) return $memo[$header] = $deny('The token names a workspace this WordPress does not have.');
    $a['termId'] = (int) $term->term_id;
    $own = get_user_by('email', $a['email']);
    $a['wpUserId'] = ($own && !webx_id_is_service_account($own)) ? (int) $own->ID : 0;
    return $memo[$header] = $a;
}

/** What the acting person's base role allows for `action` (read, create, update, delete, publish, upload): all, own or none. */
function webx_id_access(array $a, string $action): string
{
    if ($a['superAdmin']) return 'all';
    $table = [
        'read' => ['admin' => 'all', 'editor' => 'all', 'author' => 'own', 'viewer' => 'all'],
        'create' => ['admin' => 'all', 'editor' => 'all', 'author' => 'all'],
        'update' => ['admin' => 'all', 'editor' => 'all', 'author' => 'own'],
        'delete' => ['admin' => 'all', 'editor' => 'all', 'author' => 'own'],
        'publish' => ['admin' => 'all', 'editor' => 'all'],
        'upload' => ['admin' => 'all', 'editor' => 'all', 'author' => 'all'],
    ];
    return $table[$action][(string) ($a['role'] ?? '')] ?? 'none';
}

/** Whether a post or an image is the acting person's own. */
function webx_id_owns(array $a, WP_Post $post): bool
{
    if (get_post_meta($post->ID, '_webx_owner', true) === $a['uid']) return true;
    return $a['wpUserId'] > 0 && (int) $post->post_author === $a['wpUserId'];
}

/** The ids of a post type's entries in the acting person's workspace that are their own. */
function webx_id_own_ids(array $a, string $post_type): array
{
    $base = [
        'post_type' => $post_type, 'post_status' => 'any', 'fields' => 'ids', 'posts_per_page' => -1, 'no_found_rows' => true,
        'suppress_filters' => true, 'tax_query' => [['taxonomy' => 'wtenant', 'field' => 'term_id', 'terms' => [$a['termId']]]],
    ];
    $ids = get_posts($base + ['meta_key' => '_webx_owner', 'meta_value' => $a['uid']]);
    if ($a['wpUserId'] > 0) $ids = array_merge($ids, get_posts($base + ['author' => $a['wpUserId']]));
    return array_values(array_unique(array_map('intval', $ids)));
}

/** What a workspace's custom role allows on one content type, from webx-control's copy (kept 15 seconds). A role webx-control does
 * not have, or a type it says nothing about, allows nothing, as strapi-cms's resolver has it (deleting a role must not widen what
 * its holders may do). Null when webx-control cannot be asked: the caller refuses. */
function webx_id_custom_role(string $tenant, string $role_key, string $uid): ?array
{
    $cfg = webx_id_config();
    if (!$cfg) return null;
    $cache = 'webx_id_croles_' . md5($cfg['base'] . '|' . $tenant);
    $roles = get_transient($cache);
    if (!is_array($roles)) {
        $r = wp_remote_get($cfg['base'] . '/engine/tenants/' . rawurlencode($tenant) . '/custom-roles', [
            'timeout' => 5, 'headers' => ['Authorization' => 'Bearer ' . $cfg['token']],
        ]);
        if (is_wp_error($r) || wp_remote_retrieve_response_code($r) !== 200) return null;
        $body = json_decode(wp_remote_retrieve_body($r), true);
        if (!is_array($body) || !is_array($body['data'] ?? null)) return null;
        $roles = [];
        foreach ($body['data'] as $row) {
            if (!is_array($row) || ($row['tenantKey'] ?? null) !== $tenant || !is_string($row['roleKey'] ?? null)) continue;
            $roles[$row['roleKey']] = is_array($row['permissions'] ?? null) ? $row['permissions'] : [];
        }
        set_transient($cache, $roles, 15);
    }
    $perm = $roles[$role_key][$uid] ?? [];
    if (!is_array($perm)) $perm = [];
    return [
        'create' => !empty($perm['create']), 'update' => !empty($perm['update']), 'delete' => !empty($perm['delete']),
        'publish' => !empty($perm['publish']),
        'hidden' => is_array($perm['hidden'] ?? null) ? $perm['hidden'] : [], 'readonly' => is_array($perm['readonly'] ?? null) ? $perm['readonly'] : [],
    ];
}

function webx_id_deny(string $why, int $status = 403): WP_Error
{
    return new WP_Error('webx_forbidden', $why, ['status' => $status]);
}

/** A status a reader of the public site sees, or will at a set time: changing into or out of one is publishing. */
function webx_id_is_published($status): bool
{
    return $status === 'publish' || $status === 'future';
}

/** A write to a governed post type, or a read of one, for the acting person `a`: null when it may go ahead, else why not. */
function webx_id_police_content(WP_REST_Request $request, array $a, string $rest_base, ?int $id): ?WP_Error
{
    $uid = webx_crp_post_type_uid_map()[$rest_base];
    $method = $request->get_method();
    $role = $a['role'] ?? 'none';
    if ($method === 'GET' || $method === 'HEAD') {
        if ($id === null) return null; // a list: narrowed to the workspace, and to an author's own, by webx_id_narrow_query below
        $post = get_post($id);
        if (!$post) return null; // WordPress's own 404
        if (webx_crp_post_tenant_key($id) !== $a['tenantKey']) return webx_id_deny('Cross-tenant operation not permitted');
        $read = webx_id_access($a, 'read');
        if ($read === 'none' || ($read === 'own' && !webx_id_owns($a, $post))) return webx_id_deny("Your role ($role) does not permit this in this workspace.");
        return null;
    }

    if ($id === null) {
        if ($method !== 'POST') return null; // no such route: WordPress answers it
        $action = 'create';
        if (webx_id_access($a, 'create') === 'none') return webx_id_deny("Your role ($role) does not permit this in this workspace.");
        $target = webx_crp_submitted_tenant_key($request);
        if ($target === null) return webx_id_deny('A tenant scope is required for this content type.');
        if ($target !== $a['tenantKey']) return webx_id_deny('Cross-tenant operation not permitted');
        $publishing = webx_id_is_published($request->get_param('status'));
    } else {
        $post = get_post($id);
        if (!$post) return null; // WordPress's own 404
        $action = $method === 'DELETE' ? 'delete' : 'update';
        if (webx_crp_post_tenant_key($id) !== $a['tenantKey']) return webx_id_deny('Cross-tenant operation not permitted');
        // the only way a post changes workspace through REST is a tag in the request: it has to be their own
        if ($request->get_param('wtenant') !== null && webx_crp_submitted_tenant_key($request) !== $a['tenantKey']) {
            return webx_id_deny('Content stays in its own workspace.');
        }
        $access = webx_id_access($a, $action);
        if ($access === 'none' || ($access === 'own' && !webx_id_owns($a, $post))) {
            return webx_id_deny("Your role ($role) does not permit this in this workspace.");
        }
        $status = $request->get_param('status');
        $publishing = $action === 'update' && $status !== null && webx_id_is_published($status) !== webx_id_is_published($post->post_status);
    }
    if ($publishing && webx_id_access($a, 'publish') === 'none') return webx_id_deny("Your role ($role) does not publish.");

    if ($a['customRole'] !== null) {
        $perms = webx_id_custom_role($a['tenantKey'], $a['customRole'], $uid);
        if ($perms === null) return webx_id_deny('webx-control cannot be asked what this custom role allows.', 503);
        // as custom-role-enforcement.php has it for a person's own account: a change into or out of publishing is the publish
        // permission; a new entry made published needs both
        $needs = $action === 'update' && $publishing ? ['publish'] : array_merge([$action], $publishing ? ['publish'] : []);
        foreach ($needs as $need) {
            if (empty($perms[$need])) return webx_id_deny('This custom role does not permit this action on this content type.');
        }
        if ($action !== 'delete') {
            foreach (webx_crp_forbidden_fields($perms) as $field) {
                unset($request[$field]);
                $acf = $request->get_param('acf');
                if (is_array($acf) && array_key_exists($field, $acf)) {
                    unset($acf[$field]);
                    $request->set_param('acf', $acf);
                }
            }
        }
    }

    if ($action === 'create') {
        // made for them: theirs from the start, and written by their own WordPress account where they have one
        $GLOBALS['webx_id_new_owner'] = $a['uid'];
        if ($a['wpUserId'] > 0) $request->set_param('author', $a['wpUserId']);
    }
    // scoped before it is written: custom-role-enforcement.php's save_post backstop stands aside for it, as for its own
    $GLOBALS['webx_crp_rest_scoped'] = true;
    return null;
}

/** A media call (the library, an image, its edit and post-process routes) for the acting person `a`. */
function webx_id_police_media(WP_REST_Request $request, array $a, ?int $id): ?WP_Error
{
    $method = $request->get_method();
    $role = $a['role'] ?? 'none';
    if ($method === 'GET' || $method === 'HEAD') {
        if ($id === null) return null; // the library: narrowed to the workspace by webx_id_narrow_query below
        if (!get_post($id)) return null;
        if (webx_crp_post_tenant_key($id) !== $a['tenantKey']) return webx_id_deny('Cross-tenant operation not permitted');
        return webx_id_access($a, 'read') === 'none' ? webx_id_deny("Your role ($role) does not permit this in this workspace.") : null;
    }
    // a tag in the request, the only way an image changes workspace through REST, has to be their own
    if ($request->get_param('wtenant') !== null && webx_crp_submitted_tenant_key($request) !== $a['tenantKey']) {
        return webx_id_deny('Media can only be tagged with your own workspace.');
    }
    if ($id === null) {
        if (webx_id_access($a, 'upload') === 'none') return webx_id_deny("Your role ($role) does not upload media.");
    } else {
        $post = get_post($id);
        if (!$post) return null;
        if (webx_crp_post_tenant_key($id) !== $a['tenantKey']) return webx_id_deny('Cross-tenant operation not permitted');
        $access = webx_id_access($a, $method === 'DELETE' ? 'delete' : 'update');
        if ($access === 'none' || ($access === 'own' && !webx_id_owns($a, $post))) {
            return webx_id_deny("Your role ($role) does not permit this in this workspace.");
        }
    }
    // an upload, or an edited copy, is the workspace's and theirs as WordPress makes it (custom-role-enforcement.php's add_attachment
    // stamps the workspace, webx_id's below the owner)
    $GLOBALS['webx_crp_media_tenant'] = $a['tenantKey'];
    $GLOBALS['webx_id_new_owner'] = $a['uid'];
    return null;
}

/** Every REST call a service account makes for someone (X-WebX-Acting): held to that person, or refused. Runs before
 * custom-role-enforcement.php's own filter (priority 10), which then stands aside for it. */
add_filter('rest_request_before_callbacks', function ($response, $handler, WP_REST_Request $request) {
    if (is_wp_error($response)) return $response;
    $a = webx_id_acting();
    if ($a === null) return $response;
    if (is_wp_error($a)) return $a;

    $route = $request->get_route();
    $map = webx_crp_post_type_uid_map();
    if (preg_match('#^/wp/v2/media(?:/(\d+)(?:/(?:edit|post-process))?)?/?\z#', $route, $m)) {
        return webx_id_police_media($request, $a, isset($m[1]) ? (int) $m[1] : null) ?? $response;
    }
    if (preg_match('#^/wp/v2/([a-z_-]+)(?:/(\d+))?/?\z#', $route, $m) && isset($map[$m[1]])) {
        return webx_id_police_content($request, $a, $m[1], isset($m[2]) ? (int) $m[2] : null) ?? $response;
    }
    // what else a governed type has (its revisions and autosaves) is not reached this way
    if (preg_match('#^/wp/v2/([a-z_-]+)/#', $route, $m) && isset($map[$m[1]])) {
        return webx_id_deny('Acting for someone, this account reaches only the workspace\'s entries themselves.');
    }
    // the reads Studio needs beside the content: the workspaces' terms, and the type and taxonomy lists
    $method = $request->get_method();
    if (($method === 'GET' || $method === 'HEAD') && preg_match('#^/(?:wp/v2/(?:wtenant|types|taxonomies)(?:/[a-z0-9_-]+)?)?/?\z#', $route)) {
        return $response;
    }
    return webx_id_deny('Acting for someone, this account reaches only the workspace\'s content and media.');
}, 5, 3);

/** A list of a governed type, or of the media library, read for someone: their workspace's only, and of content an author's own. */
function webx_id_narrow_query(array $args, $request): array
{
    $a = webx_id_acting();
    if (!is_array($a)) return $args;
    $tax = is_array($args['tax_query'] ?? null) ? $args['tax_query'] : [];
    $tax[] = ['taxonomy' => 'wtenant', 'field' => 'term_id', 'terms' => [$a['termId']]];
    $args['tax_query'] = $tax;
    $type = is_string($args['post_type'] ?? null) ? $args['post_type'] : '';
    if ($type !== 'attachment' && webx_id_access($a, 'read') === 'own') {
        $mine = $type !== '' ? webx_id_own_ids($a, $type) : [];
        $asked = array_map('intval', (array) ($args['post__in'] ?? []));
        $ids = $asked ? array_values(array_intersect($asked, $mine)) : $mine;
        $args['post__in'] = $ids ?: [0];
    }
    if (webx_id_access($a, 'read') === 'none') $args['post__in'] = [0];
    return $args;
}
add_action('rest_api_init', function () {
    foreach (array_merge(webx_crp_governed_post_types(), ['attachment']) as $type) {
        add_filter("rest_{$type}_query", 'webx_id_narrow_query', 10, 2);
    }
});

// An entry or image made for someone is theirs from the start (what "own" is for an author).
add_action('wp_insert_post', function (int $post_id, WP_Post $post, bool $update) {
    $owner = $GLOBALS['webx_id_new_owner'] ?? null;
    if (!$owner || $update || wp_is_post_revision($post_id) || wp_is_post_autosave($post_id)) return;
    update_post_meta($post_id, '_webx_owner', $owner);
}, 10, 3);
add_action('add_attachment', function (int $post_id) {
    $owner = $GLOBALS['webx_id_new_owner'] ?? null;
    if ($owner) update_post_meta($post_id, '_webx_owner', $owner);
}, 10, 1);

add_filter('rest_request_after_callbacks', function ($response) {
    unset($GLOBALS['webx_id_new_owner']);
    return $response;
}, 10, 1);
