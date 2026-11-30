import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { SESSION_COOKIE, REFRESH_COOKIE, ENGINE_COOKIE } from "@/lib/config";
import { clearControlCookies, identity, sessionIdForLogout } from "@/lib/identity";

// C4 step 6: a session made by webx-control is ended there, so its tokens stop working everywhere at once (other tabs, and
// Studio's own 30-second cache of the session is dropped here). The session is the one the access cookie's signature proves,
// expired or not; a cookie that does not verify ends nothing but is cleared all the same.
export async function POST() {
  const jar = await cookies();
  const w = identity();
  let told = true;
  if (w) {
    const sid = await sessionIdForLogout().catch(() => null);
    if (sid) {
      w.status.forget(sid);
      try { await w.broker.end(sid); } catch { told = false; }
      w.status.forget(sid);
    }
    clearControlCookies(jar);
  }
  jar.delete(SESSION_COOKIE);
  jar.delete(REFRESH_COOKIE);
  jar.delete(ENGINE_COOKIE);
  if (!told) {
    return NextResponse.json({ ok: false, error: "Signed out here, but the sign-in service could not be told: the session ends on its own." }, { status: 502 });
  }
  return NextResponse.json({ ok: true });
}
