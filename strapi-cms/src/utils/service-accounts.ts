/* The service accounts (C4 step 8): the engine accounts Studio calls Strapi with on someone else's behalf, the only ones whose
 * calls may name who is acting (X-WebX-Acting, or the old headers). Before step 8 that was the scheduler's account alone
 * (STRAPI_SCHEDULER_EMAIL); WEBX_SERVICE_ACCOUNTS adds more (comma-separated e-mails), for per-workspace credentials (step 10). */
export function serviceAccounts(env: Record<string, string | undefined> = process.env): Set<string> {
  const list = [env.STRAPI_SCHEDULER_EMAIL || 'scheduler@webx.local', ...(env.WEBX_SERVICE_ACCOUNTS || '').split(',')];
  return new Set(list.map((s) => s.trim().toLowerCase()).filter(Boolean));
}

export function isServiceAccount(email: unknown, env: Record<string, string | undefined> = process.env): boolean {
  return typeof email === 'string' && serviceAccounts(env).has(email.trim().toLowerCase());
}
