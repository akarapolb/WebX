// Where the credentials for calls to a content engine come from (docs/c4-identity-plan.md, step 5). The engine adapters,
// the AI routes, the /api/strapi proxy and the app layout ask here instead of reading the session cookie (only
// lib/strapi.ts's own helpers still read it directly), so a second way in can be added in this file without changing the
// places that call an engine.
//
// Today there is one way in, the legacy one: the engine's own token the person signed in with (the session cookie: a
// Strapi admin token, or the WordPress Basic string), or the credential governance put in place with withServiceToken
// (the scheduler's, for bookkeeping and for background jobs); inside a background job the call also names the job's
// owner. Step 6 adds the control-plane session, where a call carries the workspace's service credential and a
// short-lived signed acting token; it goes in engineAuth() below, beside the legacy one. Whatever it looks like, a
// credential put in place with withServiceToken must keep winning over the person's own session, as it does now.
import "server-only";
import { actingSession, serviceTokenOverride, sessionToken } from "./strapi";
import { controlSession, hasControlCookie, type ControlSession } from "./identity";
import { schedulerStrapiToken } from "./serviceCredentials";

/** The engines these credentials are for. */
export type EngineKind = "strapi" | "wordpress";

/** Who an engine call is made for, when its credential is not that person's own. In the legacy implementation only a
 * background job has one: the scheduler's credential, acting as the job's owner. Not to be confused with lib/strapi.ts's
 * actingSession(), which governance reads as "inside a background job" (it switches on limits meant only for jobs): a
 * person's own calls may carry an EngineActing later (step 6), but must never set that. */
export type EngineActing = {
  email: string;
  tenantKey: string;
  /** Set when the call is made by a background job. */
  jobId?: string;
};

/** What a call to an engine authenticates with. */
export type EngineAuth = {
  /** Strapi: an admin bearer token. WordPress: the Basic-auth string, base64 of `user:application-password`. */
  credential: string;
  acting?: EngineActing;
};

/** The credential for engine calls made here, or null when there is none (the caller then refuses as unauthenticated).
 * `engine` is the engine the call goes to (Strapi unless said).
 *
 * C4 step 6: for a person signed in through webx-control, Studio holds no engine credential of theirs. Their calls carry the
 * scheduler's service credential and name them as the one acting, as a background job's do: Strapi believes that only from
 * the scheduler account, and only for a person on the workspace's roster with an active account of their own
 * (strapi-cms/src/index.ts, actingIdentity), then scopes and polices the call as that person. WordPress cannot do that yet
 * (C4 step 9), so such a person gets no WordPress credential; nor does a session that may only set up a second factor. */
export async function engineAuth(engine: EngineKind = "strapi"): Promise<EngineAuth | null> {
  // a credential put in place with withServiceToken (bookkeeping, the release scheduler, a background job) keeps winning
  if (serviceTokenOverride()) return legacyEngineAuth();
  const cs = await controlSession();
  if (cs) return engine === "strapi" ? controlEngineAuth(cs) : null;
  // a webx-control cookie whose session is not good is never an engine session (fail closed)
  if (await hasControlCookie()) return null;
  return legacyEngineAuth();
}

/** The credential for a session made by webx-control that the caller has already resolved: the scheduler's, naming the person and
 * the session's workspace. None for a session that may only set up a second factor. */
export async function controlEngineAuth(cs: ControlSession): Promise<EngineAuth | null> {
  if (cs.scope !== "full") return null;
  const credential = await schedulerStrapiToken();
  return credential ? { credential, acting: { email: cs.email, tenantKey: cs.tenantKey } } : null;
}

/** The session cookie's token, or a withServiceToken credential; inside a background job, plus the job's owner. */
async function legacyEngineAuth(): Promise<EngineAuth | null> {
  const credential = await sessionToken();
  if (!credential) return null;
  const job = actingSession();
  if (!job) return { credential };
  return { credential, acting: { email: job.email, tenantKey: job.tenantKey, jobId: job.jobId } };
}

/** The request headers that carry `auth` on a call to `engine`: the credential in that engine's scheme and, for Strapi,
 * who the call is made for (strapi-cms believes these two headers only from the scheduler account,
 * strapi-cms/src/index.ts). WordPress gets no acting headers: it has no way to act for someone yet (step 9). */
export function engineAuthHeaders(engine: EngineKind, auth: EngineAuth): Record<string, string> {
  if (engine === "wordpress") return { Authorization: "Basic " + auth.credential };
  const acting: Record<string, string> = auth.acting
    ? { "X-WebX-Acting-Email": auth.acting.email, "X-WebX-Acting-Tenant": auth.acting.tenantKey }
    : {};
  return { Authorization: "Bearer " + auth.credential, ...acting };
}
