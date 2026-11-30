<?php
// Form submissions, and the files sent with them, are private (PDPA). Closed 2026-11-30.
//
// What was open:
// - complaint, application and contact_message are registered public:false but show_in_rest:true
//   (public-forms-post-types.php), and WordPress's REST API gives a published post of such a type to anyone who asks.
//   So /wp-json/wp/v2/complaint listed every complaint's subject and detail to anyone, without signing in;
//   /wp/v2/application did the same for applications' positions and notes, and /wp/v2/contact-message for each
//   sender's name (the post's title) and message. Names, e-mails and phones are encrypted (pii-crypto.php); nothing else is.
// - A complaint's attachment or an application's résumé was an ordinary media-library upload. Its URL was listed at
//   /wp/v2/media, and the file was served to anyone who had that URL or guessed it (WordPress keeps the name it was sent with).
//
// Now:
// - Reading these three types through REST needs WordPress's own right to edit others' posts of the type (an editor or an
//   administrator; citizens have no accounts). An account a workspace lists as its admin (custom-role-enforcement.php's
//   lookup) reads only that workspace's submissions; that lookup fails open, as it does for writes. The public site never
//   reads them: it posts them (public-forms-api.php), and a citizen tracks a complaint by its reference
//   (/webx/v1/complaints/track/<ref>). Both are unchanged.
// - A form's file is stored encrypted under a random name in uploads/webx-forms/. The key is WEBX_WP_PII_KEY, which also
//   encrypts the personal data: AES-256-GCM, "WXF1" + IV + tag + ciphertext. Apache refuses to serve that folder; nginx ignores
//   .htaccess, and there the encryption is what protects the file.
//   Its attachment post is kept, so the ACF field and every reader still have its id, and it is marked _webx_form_file.
//   It is left out of the media library: REST lists, wp-admin's grid and list, and attachment pages. It is served
//   decrypted only to someone who may read its submission:
//     GET /wp-json/webx/v1/form-files/<id>                   REST with an application password (migrate-wp-forms.mjs)
//     /wp-admin/admin-post.php?action=webx_form_file&id=<id>  signed in to wp-admin; the file's link there now points here
// - A file stored before this change is marked on the first request after it, and so is any file a submission's field
//   points at from then on. Being marked takes it out of the media library at once.
//   Its bytes stay where they were, unencrypted, until an administrator protects them. Either use Settings → WebX Forms →
//   "Protect stored files", or call POST /wp-json/webx/v1/form-files/protect (manage_options; up to 50 a call, so call
//   again until "remaining" is 0).
//   Each file is encrypted into webx-forms/ and checked to decrypt to the same bytes. Only then are the unencrypted file and
//   the copies WordPress made of it (an image's sizes, a PDF's preview) deleted. wp-admin shows how many are left.

define('WEBX_FF_META', '_webx_form_file');             // '1': a form's file (a complaint's attachment, an application's résumé)
define('WEBX_FF_ENC_META', '_webx_form_file_enc');     // 'v1': stored encrypted in webx-forms/; 'gone': nothing was on disk to protect
define('WEBX_FF_NAME_META', '_webx_form_file_name');   // the name it was sent with, for the download
define('WEBX_FF_PLAIN_META', '_webx_form_file_plain'); // while an older file is protected: its unencrypted copies, until deleted
define('WEBX_FF_DIR', 'webx-forms');
define('WEBX_FF_MAGIC', 'WXF1');
define('WEBX_FF_AAD', 'webx-form-file'); // a file's ciphertext cannot pass for a personal-data field's, nor the other way round
define('WEBX_FF_MARKED_OPTION', 'webx_form_files_marked');

/** The submission types, by REST base. */
function webx_forms_private_types(): array
{
    return ['complaint' => 'complaint', 'application' => 'application', 'contact-message' => 'contact_message'];
}

/** The ACF field of a submission type that holds its file's attachment id. */
function webx_ff_fields(): array
{
    return ['complaint' => 'attachment', 'application' => 'resume'];
}

/** The workspace (wtenant slug) a post is in, or null. */
function webx_forms_tenant_of(int $post_id): ?string
{
    $slugs = wp_get_post_terms($post_id, 'wtenant', ['fields' => 'slugs']);
    return (is_wp_error($slugs) || !$slugs) ? null : (string) $slugs[0];
}

/** The workspace the signed-in account administers, as custom-role-enforcement.php looks it up. Null for an account no
 * workspace lists (a WordPress administrator), and when the lookup cannot be made: it fails open, as every check there does. */
function webx_forms_caller_tenant(string $post_type): ?string
{
    if (!function_exists('webx_crp_fetch')) return null;
    $user = wp_get_current_user();
    if (!$user->exists() || empty($user->user_email)) return null;
    $uid = webx_crp_post_type_uid_map()[webx_crp_post_type_to_rest_base($post_type)] ?? null;
    if (!$uid) return null;
    $perms = webx_crp_fetch(strtolower($user->user_email), $uid);
    return is_array($perms) ? ($perms['tenantKey'] ?? null) : null;
}

/** Whether the signed-in account may read submissions of $post_type in workspace $tenant (null: one in no workspace).
 * Custom roles' "view" is not enforced here, as it is not anywhere in WordPress: Studio enforces it. */
function webx_forms_can_read(string $post_type, ?string $tenant): bool
{
    $pto = get_post_type_object($post_type);
    if (!$pto || !current_user_can($pto->cap->edit_others_posts)) return false;
    $caller = webx_forms_caller_tenant($post_type);
    return $caller === null || $tenant === null || $tenant === $caller;
}

function webx_forms_refused(): WP_Error
{
    return new WP_Error('rest_forbidden', 'Sorry, you are not allowed to do that.', ['status' => rest_authorization_required_code()]);
}

// --- reading submissions through REST ---------------------------------------------------------------------------------
// rest_request_before_callbacks, as custom-role-enforcement.php uses for writes (its note says why not rest_pre_dispatch).
add_filter('rest_request_before_callbacks', function ($response, $handler, WP_REST_Request $request) {
    if (is_wp_error($response) || !in_array($request->get_method(), ['GET', 'HEAD'], true)) return $response;
    $route = $request->get_route();
    $types = webx_forms_private_types();
    if (preg_match('#^/wp/v2/([a-z-]+)(?:/(\d+))?/?$#', $route, $m) && isset($types[$m[1]])) {
        $type = $types[$m[1]];
        // a list: the right to read the type; which rows it holds is narrowed to the account's workspace below
        if (!isset($m[2])) return webx_forms_can_read($type, null) ? $response : webx_forms_refused();
        $post = get_post((int) $m[2]);
        if (!$post || $post->post_type !== $type) return $response; // WordPress's own 404
        return webx_forms_can_read($type, webx_forms_tenant_of($post->ID)) ? $response : webx_forms_refused();
    }
    // a form's file has no media entry for anyone who may not read its submission (as if there were none)
    if (preg_match('#^/wp/v2/media/(\d+)/?$#', $route, $m) && webx_ff_is_form_file((int) $m[1]) && !webx_ff_can_read((int) $m[1])) {
        return new WP_Error('rest_post_invalid_id', 'Invalid post ID.', ['status' => 404]);
    }
    return $response;
}, 5, 3);

/** $query (a tax_query or a meta_query, possibly empty) AND $clause, nested so a relation the request set (OR) cannot widen it. */
function webx_forms_and($query, array $clause): array
{
    return (is_array($query) && $query) ? ['relation' => 'AND', $query, $clause] : [$clause];
}

add_action('rest_api_init', function () {
    foreach (webx_forms_private_types() as $type) {
        add_filter("rest_{$type}_query", function (array $args) use ($type) {
            $tenant = webx_forms_caller_tenant($type);
            if ($tenant === null) return $args;
            $term = get_term_by('slug', $tenant, 'wtenant');
            // a workspace whose term is missing sees nothing, as wp-admin's list does (custom-role-enforcement.php)
            $args['tax_query'] = webx_forms_and($args['tax_query'] ?? [], ['taxonomy' => 'wtenant', 'field' => 'term_id', 'terms' => [$term && !is_wp_error($term) ? (int) $term->term_id : 0]]);
            return $args;
        });
    }
});

// --- a form's file -------------------------------------------------------------------------------------------------
function webx_ff_is_form_file(int $id): bool
{
    return $id > 0 && get_post_meta($id, WEBX_FF_META, true) === '1';
}

/** [post type, post id] of the submission a form's file belongs to. That is its parent for a file stored since this change,
 * or the submission whose field holds it for an older one. [null, 0] when no submission holds it. */
function webx_ff_owner(int $id): array
{
    $parent = (int) wp_get_post_parent_id($id);
    $parent_type = $parent ? get_post_type($parent) : false;
    if ($parent_type && isset(webx_ff_fields()[$parent_type])) return [$parent_type, $parent];
    global $wpdb;
    $row = $wpdb->get_row($wpdb->prepare(
        "SELECT p.ID, p.post_type FROM {$wpdb->postmeta} m JOIN {$wpdb->posts} p ON p.ID = m.post_id
          WHERE m.meta_value = %s AND ((p.post_type = 'complaint' AND m.meta_key = 'attachment') OR (p.post_type = 'application' AND m.meta_key = 'resume'))
          LIMIT 1",
        (string) $id
    ));
    return $row ? [(string) $row->post_type, (int) $row->ID] : [null, 0];
}

/** Whether the signed-in account may have this form's file: whoever may read its submission. For a file no submission
 * holds, whoever may read complaints in the file's own workspace. */
function webx_ff_can_read(int $id): bool
{
    [$type, $owner] = webx_ff_owner($id);
    return webx_forms_can_read($type ?? 'complaint', webx_forms_tenant_of($owner ?: $id));
}

/** uploads/webx-forms/, made on first use with what keeps Apache from serving it. Returns [that folder, the uploads folder]. */
function webx_ff_dir(): array
{
    $up = wp_upload_dir(null, false);
    if (!empty($up['error'])) throw new Exception('the uploads folder: ' . $up['error']);
    $dir = trailingslashit($up['basedir']) . WEBX_FF_DIR;
    if (!is_dir($dir) && !wp_mkdir_p($dir)) throw new Exception("cannot make $dir");
    if (!file_exists("$dir/.htaccess")) {
        file_put_contents("$dir/.htaccess", "# Files sent with WebX's forms, encrypted (mu-plugins/public-forms-privacy.php): never served.\n"
            . "<IfModule mod_authz_core.c>\n  Require all denied\n</IfModule>\n<IfModule !mod_authz_core.c>\n  Order allow,deny\n  Deny from all\n</IfModule>\n");
    }
    if (!file_exists("$dir/index.php")) file_put_contents("$dir/index.php", "<?php // Silence is golden.\n");
    return [$dir, $up['basedir']];
}

function webx_ff_encrypt(string $bytes): string
{
    $iv = random_bytes(12);
    $tag = '';
    $ct = openssl_encrypt($bytes, 'aes-256-gcm', webx_pii_key(), OPENSSL_RAW_DATA, $iv, $tag, WEBX_FF_AAD, 16);
    if ($ct === false) throw new Exception('encrypting the file failed');
    return WEBX_FF_MAGIC . $iv . $tag . $ct;
}

/** Throws on anything but a file webx_ff_encrypt() wrote under this key, unchanged. */
function webx_ff_decrypt(string $blob): string
{
    if (strlen($blob) < 32 || substr($blob, 0, 4) !== WEBX_FF_MAGIC) throw new Exception('not an encrypted form file');
    $plain = openssl_decrypt(substr($blob, 32), 'aes-256-gcm', webx_pii_key(), OPENSSL_RAW_DATA, substr($blob, 4, 12), substr($blob, 16, 16), WEBX_FF_AAD);
    if ($plain === false) throw new Exception('the file does not decrypt (the wrong WEBX_WP_PII_KEY, or a damaged file)');
    return $plain;
}

/** Stores $bytes encrypted under a random name in webx-forms/ and checks that they read back. Returns the file's path. */
function webx_ff_write(string $bytes): string
{
    [$dir] = webx_ff_dir();
    $path = $dir . '/' . bin2hex(random_bytes(16)) . '.bin';
    $blob = webx_ff_encrypt($bytes);
    if (file_put_contents($path, $blob, LOCK_EX) !== strlen($blob)) {
        @unlink($path);
        throw new Exception('writing the encrypted file failed');
    }
    try {
        $back = file_get_contents($path);
        $same = $back !== false && hash_equals(hash('sha256', $bytes), hash('sha256', webx_ff_decrypt($back)));
    } catch (Exception $e) {
        $same = false;
    }
    if (!$same) {
        @unlink($path);
        throw new Exception('the encrypted file does not read back');
    }
    return $path;
}

/** A form's file as it arrives (a $_FILES entry), for submission $post_id in workspace $tenant. Its type is checked as WordPress
 * checks an upload, and it is stored encrypted. Returns ['id' => attachment id] or ['error' => what to tell the visitor]. */
function webx_ff_store_upload(array $file, string $tenant, int $post_id): array
{
    $check = wp_check_filetype_and_ext($file['tmp_name'], $file['name']);
    if (empty($check['ext']) || empty($check['type'])) return ['error' => 'ไม่รองรับไฟล์ประเภทนี้'];
    $bytes = file_get_contents($file['tmp_name']);
    if ($bytes === false) return ['error' => 'อัปโหลดไฟล์ไม่สำเร็จ'];
    $name = sanitize_file_name(wp_basename($check['proper_filename'] ?: $file['name']));
    try {
        $path = webx_ff_write($bytes);
    } catch (Exception $e) {
        error_log('[webx forms] storing a form\'s file failed: ' . $e->getMessage());
        return ['error' => 'อัปโหลดไฟล์ไม่สำเร็จ'];
    }
    $id = wp_insert_attachment(['post_mime_type' => $check['type'], 'post_title' => $name, 'post_content' => '', 'post_status' => 'inherit'], $path, $post_id, true);
    if (is_wp_error($id) || !$id) {
        wp_delete_file($path);
        return ['error' => 'อัปโหลดไฟล์ไม่สำเร็จ'];
    }
    update_post_meta($id, WEBX_FF_META, '1');
    update_post_meta($id, WEBX_FF_ENC_META, 'v1');
    update_post_meta($id, WEBX_FF_NAME_META, $name);
    webx_stamp_wtenant($id, $tenant);
    return ['id' => (int) $id];
}

/** Where an unencrypted form file's bytes are: the original of an image WordPress scaled, else the file. Null when none is on disk. */
function webx_ff_plain_path(int $id): ?string
{
    $orig = function_exists('wp_get_original_image_path') ? wp_get_original_image_path($id, true) : false;
    foreach ([$orig, get_attached_file($id, true)] as $p) {
        if ($p && is_file($p)) return $p;
    }
    return null;
}

/** The file, decrypted: ['bytes', 'mime', 'name'], or a WP_Error. A file not yet protected is read where it is. */
function webx_ff_read(int $id)
{
    $encrypted = get_post_meta($id, WEBX_FF_ENC_META, true) === 'v1';
    $path = $encrypted ? get_attached_file($id, true) : webx_ff_plain_path($id);
    if (!$path || !is_file($path)) return new WP_Error('webx_not_found', 'Not Found', ['status' => 404]);
    $bytes = file_get_contents($path);
    if ($bytes !== false && $encrypted) {
        try {
            $bytes = webx_ff_decrypt($bytes);
        } catch (Exception $e) {
            error_log("[webx forms] form file $id: " . $e->getMessage());
            $bytes = false;
        }
    }
    if ($bytes === false) return new WP_Error('webx_unreadable', 'The file could not be read', ['status' => 500]);
    $name = (string) get_post_meta($id, WEBX_FF_NAME_META, true);
    return ['bytes' => $bytes, 'mime' => get_post_mime_type($id) ?: 'application/octet-stream', 'name' => $name !== '' ? $name : wp_basename($path)];
}

/** A download's headers: always saved, never shown inline, never cached. */
function webx_ff_headers(array $f): array
{
    $ascii = preg_replace('/[^A-Za-z0-9._-]/', '_', $f['name']) ?: 'file';
    return [
        'Content-Type' => $f['mime'],
        'Content-Disposition' => 'attachment; filename="' . $ascii . '"; filename*=UTF-8\'\'' . rawurlencode($f['name']),
        'X-Content-Type-Options' => 'nosniff',
        'Cache-Control' => 'private, no-store',
    ];
}

add_action('rest_api_init', function () {
    register_rest_route('webx/v1', '/form-files/(?P<id>\d+)', [
        'methods' => 'GET',
        'permission_callback' => function (WP_REST_Request $r) {
            if (!is_user_logged_in()) return webx_forms_refused(); // the same answer whether the id is a form's file or not
            $id = (int) $r['id'];
            if (!webx_ff_is_form_file($id)) return new WP_Error('webx_not_found', 'Not Found', ['status' => 404]);
            return webx_ff_can_read($id) ? true : webx_forms_refused();
        },
        'callback' => function (WP_REST_Request $r) {
            $f = webx_ff_read((int) $r['id']);
            if (is_wp_error($f)) return $f;
            $res = new WP_REST_Response($f['bytes'], 200);
            $res->set_headers(webx_ff_headers($f));
            return $res;
        },
    ]);
    register_rest_route('webx/v1', '/form-files/protect', [
        'methods' => 'POST',
        'permission_callback' => function () {
            return current_user_can('manage_options') ? true : webx_forms_refused();
        },
        'callback' => function (WP_REST_Request $r) {
            return ['data' => webx_ff_protect_batch(max(1, min(200, (int) ($r->get_param('limit') ?: 50))))];
        },
    ]);
});

// The download route's body is the file itself, not JSON. The server has already sent the response's headers by now.
add_filter('rest_pre_serve_request', function ($served, $result, WP_REST_Request $request) {
    if ($served || $request->get_method() !== 'GET' || !preg_match('#^/webx/v1/form-files/\d+/?$#', $request->get_route())) return $served;
    if (!($result instanceof WP_REST_Response) || $result->is_error() || !is_string($result->get_data())) return $served;
    echo $result->get_data();
    return true;
}, 10, 3);

// wp-admin, signed in: what a form file's link points at (wp_get_attachment_url below). An application password is not
// taken here, only in REST: that is what the REST route is for.
add_action('admin_post_webx_form_file', function () {
    $id = (int) ($_GET['id'] ?? 0);
    if (!webx_ff_is_form_file($id)) wp_die('Not Found', '', ['response' => 404]);
    if (!webx_ff_can_read($id)) wp_die('Sorry, you are not allowed to do that.', '', ['response' => 403]);
    $f = webx_ff_read($id);
    if (is_wp_error($f)) wp_die(esc_html($f->get_error_message()), '', ['response' => (int) ($f->get_error_data()['status'] ?? 500)]);
    nocache_headers();
    foreach (webx_ff_headers($f) as $k => $v) header("$k: $v");
    echo $f['bytes'];
    exit;
});

add_filter('wp_get_attachment_url', function ($url, $id) {
    return webx_ff_is_form_file((int) $id) ? add_query_arg(['action' => 'webx_form_file', 'id' => (int) $id], admin_url('admin-post.php')) : $url;
}, 10, 2);

// Out of the media library: REST lists (Studio's included), wp-admin's grid and list, and attachment pages. A form's file is
// not an image for pages.
add_filter('rest_attachment_query', function (array $args) {
    $args['meta_query'] = webx_forms_and($args['meta_query'] ?? [], ['key' => WEBX_FF_META, 'compare' => 'NOT EXISTS']);
    return $args;
});
add_filter('ajax_query_attachments_args', function (array $q) {
    $q['meta_query'] = webx_forms_and($q['meta_query'] ?? [], ['key' => WEBX_FF_META, 'compare' => 'NOT EXISTS']);
    return $q;
});
add_action('pre_get_posts', function (WP_Query $q) {
    if (!is_admin() || !$q->is_main_query() || $q->get('post_type') !== 'attachment') return;
    $q->set('meta_query', webx_forms_and($q->get('meta_query'), ['key' => WEBX_FF_META, 'compare' => 'NOT EXISTS']));
});
add_action('template_redirect', function () {
    if (!is_attachment() || !webx_ff_is_form_file((int) get_queried_object_id())) return;
    global $wp_query;
    $wp_query->set_404();
    status_header(404);
    nocache_headers();
}, 0);

// --- which files are forms' files ---------------------------------------------------------------------------------
/** Marks the file a submission's field is set to, however it is set: the form, wp-admin, REST or WP-CLI. */
function webx_ff_mark_on_meta($meta_id, $object_id, $meta_key, $meta_value): void
{
    if ($meta_key !== 'attachment' && $meta_key !== 'resume') return;
    $type = get_post_type((int) $object_id);
    if (!$type || (webx_ff_fields()[$type] ?? null) !== $meta_key) return;
    $att = (int) (is_array($meta_value) ? ($meta_value['ID'] ?? $meta_value['id'] ?? 0) : $meta_value);
    if ($att > 0 && get_post_type($att) === 'attachment' && !webx_ff_is_form_file($att)) update_post_meta($att, WEBX_FF_META, '1');
}
add_action('added_post_meta', 'webx_ff_mark_on_meta', 10, 4);
add_action('updated_post_meta', 'webx_ff_mark_on_meta', 10, 4);

// Once, on the first request after this file is deployed: the files submissions already hold.
add_action('init', function () {
    if (get_option(WEBX_FF_MARKED_OPTION) === '1') return;
    global $wpdb;
    $ids = $wpdb->get_col(
        "SELECT DISTINCT m.meta_value FROM {$wpdb->postmeta} m JOIN {$wpdb->posts} p ON p.ID = m.post_id
          WHERE ((p.post_type = 'complaint' AND m.meta_key = 'attachment') OR (p.post_type = 'application' AND m.meta_key = 'resume'))
            AND m.meta_value REGEXP '^[0-9]+$'"
    );
    if ($wpdb->last_error) {
        error_log('[webx forms] finding the files submissions hold failed, tried again on the next request: ' . $wpdb->last_error);
        return;
    }
    foreach ((array) $ids as $id) {
        if (get_post_type((int) $id) === 'attachment' && !webx_ff_is_form_file((int) $id)) update_post_meta((int) $id, WEBX_FF_META, '1');
    }
    update_option(WEBX_FF_MARKED_OPTION, '1', true);
}, 30);

// --- protecting the files stored before this change ---------------------------------------------------------------------
/** Every file WordPress keeps for an attachment: the file, an image's original and sizes, an edited image's backups, a PDF's
 * previews. */
function webx_ff_plain_copies(int $id): array
{
    $file = get_attached_file($id, true);
    if (!$file) return [];
    $dir = dirname($file);
    $out = [$file];
    $meta = wp_get_attachment_metadata($id, true);
    if (is_array($meta)) {
        if (!empty($meta['original_image'])) $out[] = $dir . '/' . wp_basename($meta['original_image']);
        foreach (($meta['sizes'] ?? []) as $s) if (!empty($s['file'])) $out[] = $dir . '/' . wp_basename($s['file']);
    }
    $backups = get_post_meta($id, '_wp_attachment_backup_sizes', true);
    if (is_array($backups)) foreach ($backups as $b) if (!empty($b['file'])) $out[] = $dir . '/' . wp_basename($b['file']);
    return array_values(array_unique($out));
}

/** Deletes the unencrypted copies a protection listed. Throws if one is still there. */
function webx_ff_delete_plain(int $id): void
{
    $copies = get_post_meta($id, WEBX_FF_PLAIN_META, true);
    if (!is_array($copies)) return;
    [, $uploads] = webx_ff_dir();
    foreach ($copies as $f) {
        if (is_string($f) && $f !== '' && is_file($f)) wp_delete_file_from_directory($f, $uploads);
    }
    foreach ($copies as $f) {
        if (is_string($f) && $f !== '' && is_file($f)) throw new Exception("could not delete $f");
    }
    delete_post_meta($id, WEBX_FF_PLAIN_META);
    delete_post_meta($id, '_wp_attachment_backup_sizes');
}

/** Protects one form file. 'protected', or 'missing' when nothing is on disk to protect. Throws on a failure, and the
 * unencrypted file is then left as it was. */
function webx_ff_protect_one(int $id): string
{
    $state = get_post_meta($id, WEBX_FF_ENC_META, true);
    if ($state === 'v1' || $state === 'gone') {
        webx_ff_delete_plain($id); // an earlier run stopped after the switch, before the deletes
        return 'protected';
    }
    $src = webx_ff_plain_path($id);
    if (!$src) {
        update_post_meta($id, WEBX_FF_ENC_META, 'gone');
        return 'missing';
    }
    $bytes = file_get_contents($src);
    if ($bytes === false) throw new Exception("cannot read $src");
    $path = webx_ff_write($bytes);
    // listed before the switch, so a run that stops after it still knows what to delete
    update_post_meta($id, WEBX_FF_PLAIN_META, webx_ff_plain_copies($id));
    if ((string) get_post_meta($id, WEBX_FF_NAME_META, true) === '') update_post_meta($id, WEBX_FF_NAME_META, wp_basename($src));
    update_attached_file($id, $path);
    wp_update_attachment_metadata($id, []); // its sizes were copies of the unencrypted file
    update_post_meta($id, WEBX_FF_ENC_META, 'v1');
    webx_ff_delete_plain($id);
    return 'protected';
}

/** SQL for the form files still to protect: not encrypted yet, or encrypted with unencrypted copies still to delete. */
function webx_ff_unprotected_sql(string $select): string
{
    global $wpdb;
    return $wpdb->prepare(
        "SELECT $select FROM {$wpdb->postmeta} f
          WHERE f.meta_key = %s
            AND (NOT EXISTS (SELECT 1 FROM {$wpdb->postmeta} e WHERE e.post_id = f.post_id AND e.meta_key = %s)
                 OR EXISTS (SELECT 1 FROM {$wpdb->postmeta} l WHERE l.post_id = f.post_id AND l.meta_key = %s))",
        WEBX_FF_META, WEBX_FF_ENC_META, WEBX_FF_PLAIN_META
    );
}

function webx_ff_unprotected_count(): int
{
    global $wpdb;
    return (int) $wpdb->get_var(webx_ff_unprotected_sql('COUNT(*)'));
}

/** Protects up to $limit files: how many were protected, the ids that had nothing on disk, what failed, and how many remain. A
 * file that fails stays in "remaining", so call again only while a call protects something. */
function webx_ff_protect_batch(int $limit): array
{
    global $wpdb;
    $ids = $wpdb->get_col(webx_ff_unprotected_sql('f.post_id') . $wpdb->prepare(' ORDER BY f.post_id LIMIT %d', $limit));
    $protected = 0;
    $missing = $failed = [];
    foreach ($ids as $id) {
        try {
            if (webx_ff_protect_one((int) $id) === 'missing') $missing[] = (int) $id;
            else $protected++;
        } catch (Throwable $e) {
            $failed[] = ['id' => (int) $id, 'error' => $e->getMessage()];
            error_log("[webx forms] protecting form file $id failed: " . $e->getMessage());
        }
    }
    delete_transient('webx_ff_unprotected');
    return ['protected' => $protected, 'missing' => $missing, 'failed' => $failed, 'remaining' => webx_ff_unprotected_count()];
}

/** Settings → WebX Forms (public-forms-api.php's page): how many files are still unencrypted, and the button that protects them. */
function webx_ff_settings_section(): void
{
    $n = webx_ff_unprotected_count();
    echo '<h2>Files sent with forms</h2>';
    if (isset($_GET['webx_protected'])) {
        $left = (int) ($_GET['webx_left'] ?? 0);
        $failed = (int) ($_GET['webx_failed'] ?? 0);
        echo '<div class="notice ' . ($left || $failed ? 'notice-warning' : 'notice-success') . '"><p>' . (int) $_GET['webx_protected'] . ' file(s) protected'
            . ($failed ? ", $failed failed (the PHP error log says why)" : '') . ($left ? ", $left still to protect" : '') . '.</p></div>';
    }
    echo '<p>A complaint\'s attachment and an application\'s résumé are stored encrypted, and only an editor who may read the submission can download them.</p>';
    if (!$n) {
        echo '<p>Every stored file is protected.</p>';
        return;
    }
    echo '<p><strong>' . $n . ' file(s) stored before that are still unencrypted</strong>, at addresses anyone who has them can download. '
        . 'Protecting one encrypts it, checks the encrypted copy, then deletes the unencrypted file and the copies WordPress made of it.</p>';
    echo '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
    wp_nonce_field('webx_protect_form_files');
    echo '<input type="hidden" name="action" value="webx_protect_form_files">';
    submit_button('Protect stored files', 'primary', 'submit', false);
    echo '</form>';
}

add_action('admin_post_webx_protect_form_files', function () {
    if (!current_user_can('manage_options')) wp_die('Sorry, you are not allowed to do that.', '', ['response' => 403]);
    check_admin_referer('webx_protect_form_files');
    $start = microtime(true);
    $done = 0;
    do {
        $r = webx_ff_protect_batch(50);
        $done += $r['protected'];
    } while ($r['remaining'] > 0 && ($r['protected'] + count($r['missing'])) > 0 && microtime(true) - $start < 20);
    wp_safe_redirect(add_query_arg(
        ['page' => 'webx-forms', 'webx_protected' => $done, 'webx_left' => $r['remaining'], 'webx_failed' => count($r['failed'])],
        admin_url('options-general.php')
    ));
    exit;
});

add_action('admin_notices', function () {
    if (!current_user_can('manage_options')) return;
    $n = get_transient('webx_ff_unprotected');
    if ($n === false) {
        $n = webx_ff_unprotected_count();
        set_transient('webx_ff_unprotected', $n, 5 * MINUTE_IN_SECONDS);
    }
    if (!(int) $n) return;
    echo '<div class="notice notice-warning"><p><strong>WebX:</strong> ' . (int) $n . ' file(s) sent with complaints or job applications are still stored '
        . 'unencrypted, where anyone who has their address can download them. <a href="' . esc_url(admin_url('options-general.php?page=webx-forms')) . '">Protect them</a>.</p></div>';
});
