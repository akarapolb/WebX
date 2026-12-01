// Which engines can act for a person signed in through webx-control (docs/c4-identity-plan.md, steps 6, 8 and 9). Such a person
// has no engine credential of their own: their calls carry a service account's, and the engine holds the call to them. Strapi does
// from step 6 (the old acting headers, checked against its roster; webx-control's signed token from step 8). WordPress does from
// step 9, once it checks webx-control's token itself (wordpress/mu-plugins/webx-identity.php, with WEBX_CONTROL_URL and
// WEBX_CONTROL_ENGINE_TOKEN in its container): without that, a call on the WordPress service account would be the scheduler's,
// unscoped, so a WordPress workspace is opened this way only when the operator says WordPress checks the token. Read each time.

/** Strapi checks webx-control's acting token itself (C4 step 8): said by the operator, WEBX_ENGINE_CHECKS_ACTING=1. */
export function strapiChecksActing(): boolean {
  return process.env.WEBX_ENGINE_CHECKS_ACTING === "1";
}

/** WordPress checks webx-control's acting token itself (C4 step 9): said by the operator, WEBX_WORDPRESS_CHECKS_ACTING=1. */
export function wordpressChecksActing(): boolean {
  return process.env.WEBX_WORDPRESS_CHECKS_ACTING === "1";
}

/** Whether a workspace on `engine` can be opened by a person signed in through webx-control. */
export function engineActsForControl(engine: string | null | undefined): boolean {
  if (engine === "strapi") return true;
  if (engine === "wordpress") return wordpressChecksActing();
  return false;
}

/** Whether the workspace's engine applies the person's base role from the token itself (an author's own entries, no publishing, a
 * viewer's reads), so Studio's own write rule for such a session can leave the role to it. */
export function engineChecksRole(engine: string | null | undefined): boolean {
  return engine === "wordpress" ? wordpressChecksActing() : strapiChecksActing();
}
