import { NextResponse, type NextRequest } from "next/server";
import { authConfigured, verifySessionToken, SESSION_COOKIE_NAME } from "@/lib/auth";
import { applySecurityHeaders, crossOriginRefusal } from "@/lib/request-gate";

const PUBLIC_PATHS = new Set([
  "/login",
  "/api/auth/login",
  "/api/auth/logout",
  // Single sign-on: the login page needs to know what to offer, and the
  // provider round-trip happens before a session exists. The start route
  // gates its test mode on a session itself; the callback trusts only the
  // signed handshake cookie it issued.
  "/api/auth/sso/status",
  "/api/auth/oidc/start",
  "/api/auth/oidc/callback",
  // Desktop build only (both answer 404 elsewhere): the launcher trades the
  // password for a one-time ticket and the browser redeems it for a session.
  "/api/auth/launch-ticket",
  "/api/auth/launch",
]);

/**
 * Request gate (Next.js "proxy", the Node.js successor of edge middleware)
 * that enforces:
 *
 *   1. APP_PASSWORD must be set. If it isn't, the entire app refuses to serve
 *      anything except /login (which itself will tell the operator to set it).
 *      This means Open Admin can never be accidentally deployed wide-open.
 *
 *   2. Authenticated session for every page and API route.
 *
 *   3. CSRF defence on mutating API requests: same-origin Origin / Referer
 *      header check, validated against the canonical request URL host (NOT
 *      the client-controlled Host header). This stops an attacker from using
 *      a forged Host header to bypass the same-origin check.
 *
 *   4. HSTS in production responses, so browsers refuse to fall back to HTTP.
 *
 *   5. A per-request nonce Content-Security-Policy on everything it decorates.
 */
export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // One fresh nonce per request, on both the response policy and the request
  // headers: Next stamps the nonce it finds in the incoming CSP onto every
  // script it renders, and the root layout reads x-nonce for its inline theme
  // script. Both are set (never appended), so a client can't smuggle its own.
  const nonce = newNonce();
  const csp = contentSecurityPolicy(nonce);
  const withSecurityHeaders = (res: NextResponse) => applySecurityHeaders(res, csp);
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("content-security-policy", csp);
  requestHeaders.set("x-nonce", nonce);
  const passThrough = () =>
    NextResponse.next({ request: { headers: requestHeaders } });

  // Static assets and Next internals: let through.
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/favicon") ||
    pathname === "/logo.svg"
  ) {
    return withSecurityHeaders(passThrough());
  }

  const isApi = pathname.startsWith("/api/");

  // Refuse to serve anything if no APP_PASSWORD has been configured.
  // The login page itself remains accessible so the operator can see why.
  if (!authConfigured()) {
    if (PUBLIC_PATHS.has(pathname)) {
      return withSecurityHeaders(passThrough());
    }
    if (isApi) {
      return withSecurityHeaders(
        NextResponse.json(
          {
            error:
              "Server not configured: APP_PASSWORD is not set. Open Admin refuses to run mutating actions without it.",
          },
          { status: 503 }
        )
      );
    }
    return withSecurityHeaders(
      NextResponse.redirect(new URL("/login", req.url))
    );
  }

  const isPublic = PUBLIC_PATHS.has(pathname);

  if (!isPublic) {
    const token = req.cookies.get(SESSION_COOKIE_NAME)?.value;
    const ok = await verifySessionToken(token);
    if (!ok) {
      if (isApi) {
        return withSecurityHeaders(
          NextResponse.json({ error: "Unauthorized" }, { status: 401 })
        );
      }
      const url = new URL("/login", req.url);
      // `next` is this site's own path and query, never the full request URL.
      // The query belongs to it: a link that names a tenant or an account
      // must land on that one after signing in, and not on whichever tenant
      // the server has active. The login page validates it again.
      const query = new URLSearchParams(req.nextUrl.search);
      query.delete("_rsc");
      const search = query.size > 0 ? `?${query}` : "";
      const safeNext = pathname.startsWith("/") && !pathname.startsWith("//")
        ? `${pathname}${search}`
        : "/";
      url.searchParams.set("next", safeNext);
      return withSecurityHeaders(NextResponse.redirect(url));
    }
  }

  // CSRF: same-origin check on mutating API calls (see crossOriginRefusal).
  if (isApi) {
    const refused = crossOriginRefusal(req);
    if (refused) return withSecurityHeaders(refused);
  }

  return withSecurityHeaders(passThrough());
}

/** 16 random bytes, base64 — a fresh script nonce for one response. */
function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/**
 * The response policy. Scripts are allowed by nonce only — 'strict-dynamic'
 * lets the nonced Next bootstrap load the chunks it needs, and makes 'self'
 * irrelevant for script, so an injected <script src> on our own origin is dead
 * too. Styles deliberately keep 'unsafe-inline': Tailwind and React both write
 * style attributes at runtime, and the risk worth a policy here is script
 * execution, not CSS. Nothing in the browser talks to a third-party origin —
 * every Google API call happens server-side and next/font self-hosts the fonts
 * — so connect-src stays on 'self'; img-src and font-src add only the inline
 * data:/blob: forms the UI builds for itself (CSV and export downloads).
 */
function contentSecurityPolicy(nonce: string): string {
  // Every page this app serves gets the same policy, the single sign-on
  // interstitials included: they read the nonce off the forwarded request
  // (x-nonce) and stamp it on their inline script, so none of them needs an
  // 'unsafe-inline' carve-out.
  const scriptSrc = `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`;
  // `next dev` compiles modules with eval and pushes updates over a websocket.
  // Neither exists in a production build, and without them the dev console is
  // nothing but violations.
  const dev = process.env.NODE_ENV !== "production";
  return [
    "default-src 'self'",
    dev ? `${scriptSrc} 'unsafe-eval'` : scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    dev ? "connect-src 'self' ws:" : "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

/**
 * Everything but static files, and but two routes that take large uploads.
 * For whatever passes through here Next.js reads the whole body into memory
 * first, and hands on no more than its first 10 MB. An import batch with one
 * large message in it arrived cut short, and could not be read; and a body
 * was held in memory before the route could say it was busy or refuse it.
 * Those two do this gate's work themselves: see ownGate in lib/route-guard.
 * (request-gate.test.ts keeps this list and the routes' limits in step.)
 */
export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|api/admin/mailbox-import$|api/admin/security-check/history$).*)",
  ],
};
