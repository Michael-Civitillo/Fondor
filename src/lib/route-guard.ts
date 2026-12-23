import { NextResponse, type NextRequest } from "next/server";
import { authConfigured, SESSION_COOKIE_NAME, verifySessionToken } from "./auth";
import { applySecurityHeaders, crossOriginRefusal } from "./request-gate";

/**
 * The session check again, inside each route.
 *
 * The request gate (src/proxy.ts) is the first line and refuses a request
 * without a valid session before any route runs. But it is one place: several
 * published Next.js advisories were requests shaped to get past exactly that
 * kind of gate. With this check at the top of every non-public route, such a
 * bug reaches a refusal instead of a Google call. It is the same check the
 * gate makes (signature, expiry, not signed out), so a request the gate let
 * through always passes it.
 *
 * Returns the response to send when the request must be refused, or null
 * when it may go on.
 */
export async function sessionRefusal(req: NextRequest): Promise<NextResponse | null> {
  if (!authConfigured()) {
    return NextResponse.json(
      { error: "Server not configured: APP_PASSWORD is not set." },
      { status: 503 }
    );
  }
  const ok = await verifySessionToken(req.cookies.get(SESSION_COOKIE_NAME)?.value);
  return ok ? null : NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

/**
 * A route handler that does the request gate's work itself: session,
 * cross-site check, security headers. For the routes src/proxy.ts leaves out
 * because of the size of what is sent to them (see its `config`), and only
 * for those.
 *
 * Whatever the handler left unread of the request is read here and thrown
 * away before the answer goes out. A browser reads no answer until it has
 * finished sending: turned away half-way through a large upload, it would
 * wait for ever, or report a lost connection, and not show what was said.
 */
export function ownGate(
  handler: (req: NextRequest) => Promise<Response>
): (req: NextRequest) => Promise<Response> {
  return async (req) => {
    const refused = (await sessionRefusal(req)) ?? crossOriginRefusal(req);
    const res = refused ?? (await handler(req));
    await discardBody(req);
    return applySecurityHeaders(res);
  };
}

/** Read what is left of a request's body, keeping nothing of it. */
async function discardBody(req: NextRequest): Promise<void> {
  if (!req.body || req.bodyUsed || req.body.locked) return;
  const reader = req.body.getReader();
  try {
    while (!(await reader.read()).done);
  } catch {
    // The sender has gone.
  }
}
