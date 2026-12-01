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
import { controlSession, hasControlCookie, identity, type ControlSession } from "./identity";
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
  /** webx-control's signed 60-second token for this person or job (C4 step 8), when it gave one: what Strapi believes. */
  token?: string;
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
  if (!credential) return null;
  const token = await actingToken(`s:${cs.sid}:${cs.tenantKey}`, { sessionId: cs.sid, tenantKey: cs.tenantKey });
  return { credential, acting: { email: cs.email, tenantKey: cs.tenantKey, ...(token ? { token } : {}) } };
}

/** The session cookie's token, or a withServiceToken credential; inside a background job, plus the job's owner (and, C4 step 8,
 * webx-control's token for the job, where it holds the job and the workspace signs in through it). */
async function legacyEngineAuth(): Promise<EngineAuth | null> {
  const credential = await sessionToken();
  if (!credential) return null;
  const job = actingSession();
  if (!job) return { credential };
  const token = job.jobId ? await actingToken(`j:${job.jobId}`, { purpose: "job", jobId: job.jobId, ownerEmail: job.email, tenantKey: job.tenantKey }) : undefined;
  return { credential, acting: { email: job.email, tenantKey: job.tenantKey, jobId: job.jobId, ...(token ? { token } : {}) } };
}

/** webx-control's acting tokens, one per session or job, kept until 15 seconds before they end (they last 60): one per process, as
 * the identity wiring is (Next bundles modules apart). */
const tokenHolder = globalThis as typeof globalThis & { __webxActingTokens?: Map<string, { token: string; until: number }> };

/** webx-control's signed token for an engine call (C4 step 8), or undefined when it has none to give: the switch is off here, the
 * workspace still signs in the old way (control acts for nobody there), or the job is not one it holds. The call then names the
 * person in the old headers only, which Strapi believes for a workspace that does not sign in through webx-control and refuses for
 * one that does. Never thrown: Strapi is where a missing token is refused. */
async function actingToken(key: string, body: Record<string, string>): Promise<string | undefined> {
  const w = identity();
  if (!w) return undefined;
  const tokens = (tokenHolder.__webxActingTokens ??= new Map());
  const now = Math.floor(Date.now() / 1000);
  const hit = tokens.get(key);
  if (hit && hit.until > now) return hit.token;
  try {
    const t = await w.broker.engineToken(body);
    if (typeof t?.token !== "string" || typeof t.expiresAt !== "number") return undefined;
    if (tokens.size > 5000) tokens.clear();
    tokens.set(key, { token: t.token, until: t.expiresAt - 15 });
    return t.token;
  } catch {
    return undefined;
  }
}

/** The request headers that carry `auth` on a call to `engine`: the credential in that engine's scheme and, for Strapi,
 * who the call is made for (strapi-cms believes these two headers only from the scheduler account,
 * strapi-cms/src/index.ts). WordPress gets no acting headers: it has no way to act for someone yet (step 9). */
export function engineAuthHeaders(engine: EngineKind, auth: EngineAuth): Record<string, string> {
  if (engine === "wordpress") return { Authorization: "Basic " + auth.credential };
  // the signed token where there is one (C4 step 8), and the old headers beside it, for a Strapi from before step 8 (which knows
  // only them) and for a workspace still on the old way (where Strapi believes them)
  const acting: Record<string, string> = auth.acting
    ? { "X-WebX-Acting-Email": auth.acting.email, "X-WebX-Acting-Tenant": auth.acting.tenantKey, ...(auth.acting.token ? { "X-WebX-Acting": auth.acting.token } : {}) }
    : {};
  return { Authorization: "Bearer " + auth.credential, ...acting };
}
