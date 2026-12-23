import { NextResponse, type NextRequest } from "next/server";

/**
 * The parts of the request gate that don't depend on being one: the
 * cross-site check and the security headers. src/proxy.ts applies them to
 * nearly everything; the few routes it leaves out apply them themselves (see
 * ownGate in route-guard.ts), and both have to decide the same way.
 */

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * CSRF: the answer to a request that would change something and did not come
 * from this app's own pages, or null when it may go on.
 *
 * Compares the Origin / Referer against the *canonical* request host
 * (req.nextUrl.host), which Next.js derives from the address it bound, not
 * the client-supplied Host header, which is trivially spoofable behind a
 * misconfigured proxy. Behind a *correctly* configured proxy the public URL
 * is unknowable from the request, so the operator names it in
 * APP_ALLOWED_ORIGINS instead.
 */
export function crossOriginRefusal(req: NextRequest): NextResponse | null {
  if (!MUTATING_METHODS.has(req.method.toUpperCase())) return null;
  const refuse = (error: string, status: number) => NextResponse.json({ error }, { status });

  // Origin when there is one, else Referer.
  for (const name of ["Origin", "Referer"] as const) {
    const value = req.headers.get(name);
    if (!value) continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return refuse(`Invalid ${name} header`, 400);
    }
    return isAllowedOrigin(req.nextUrl.host, url)
      ? null
      : refuse("Cross-origin request blocked", 403);
  }

  // Some clients legitimately omit both headers (e.g. fetch with
  // credentials: "same-origin" from same-origin script in Safari). Accept
  // ONLY if the request appears same-origin via the Sec-Fetch-Site hint,
  // otherwise reject.
  const site = req.headers.get("sec-fetch-site");
  if (!site) return refuse("Missing Origin/Referer header", 403);
  return site === "same-origin" || site === "none"
    ? null
    : refuse("Cross-origin request blocked", 403);
}

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
// The "any interface" addresses. A server bound to one of these is reachable
// as localhost too — the Docker default, for instance — so a loopback Origin
// against an unspecified expected host is still the same machine.
const UNSPECIFIED_HOST = /^(?:0\.0\.0\.0|\[::\])$/;

/**
 * Public origins allowed to make mutating requests, from APP_ALLOWED_ORIGINS
 * (comma-separated, e.g. "https://admin.example.com").
 *
 * Behind a reverse proxy — Cloudflare Tunnel, nginx, a Docker network — the
 * browser's Origin is the public URL, while req.nextUrl.host is only ever the
 * address this process bound. Nothing in the request can tell the server its
 * public name safely (the Host header is attacker-controlled), so the operator
 * states it. Entries are normalised through URL#origin, which lowercases and
 * drops default ports exactly as browsers do when they send Origin, so the
 * comparison is a plain string equality.
 *
 * Parsed on first use: environment variables don't change while the process
 * runs, and a malformed entry is dropped rather than fatal — the app then
 * still works on its own host, which is the safe way to fail.
 */
let allowedOriginsCache: ReadonlySet<string> | null = null;

function allowedOrigins(): ReadonlySet<string> {
  if (allowedOriginsCache) return allowedOriginsCache;
  const out = new Set<string>();
  for (const part of (process.env.APP_ALLOWED_ORIGINS ?? "").split(",")) {
    const candidate = part.trim();
    if (!candidate) continue;
    try {
      const { origin } = new URL(candidate);
      if (origin !== "null") out.add(origin);
    } catch {
      // Ignored: see above.
    }
  }
  allowedOriginsCache = out;
  return out;
}

/** The CSRF decision: the server's own host, or an origin the operator named. */
function isAllowedOrigin(expectedHost: string, candidate: URL): boolean {
  return (
    sameOriginHost(expectedHost, candidate.host) ||
    allowedOrigins().has(candidate.origin)
  );
}

/** Split "host:port" into its parts, keeping bracketed IPv6 literals intact. */
function splitHostPort(hostport: string): [string, string] {
  const i = hostport.lastIndexOf(":");
  if (i === -1 || hostport.endsWith("]")) return [hostport, ""];
  return [hostport.slice(0, i), hostport.slice(i + 1)];
}

/**
 * Same-origin host comparison for the CSRF check above.
 *
 * Exact match is the normal answer. The one deliberate relaxation is the
 * local machine: Next canonicalises every loopback spelling in `req.nextUrl`
 * to `localhost`, so a user browsing http://127.0.0.1:3000 sends an Origin of
 * 127.0.0.1 against an expected host of localhost and would be refused even
 * though it is literally the same server; and a server bound to 0.0.0.0 (the
 * Docker default) reports that as its host while being reached as localhost.
 * All loopback names on the SAME port are that server; a different port is
 * still rejected, so another app on the machine can't forge requests here.
 */
function sameOriginHost(expected: string, actual: string): boolean {
  if (expected === actual) return true;
  const [expectedHostname, expectedPort] = splitHostPort(expected);
  const [actualHostname, actualPort] = splitHostPort(actual);
  return (
    expectedPort === actualPort &&
    (LOOPBACK_HOST.test(expectedHostname) ||
      UNSPECIFIED_HOST.test(expectedHostname)) &&
    LOOPBACK_HOST.test(actualHostname)
  );
}

/** The headers every response carries, API answers and pages alike. */
export function applySecurityHeaders<T extends Response>(res: T, csp?: string): T {
  // HSTS: force HTTPS for a year on production. Browsers ignore this on
  // non-HTTPS responses, so it's safe to set unconditionally.
  if (process.env.NODE_ENV === "production") {
    res.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "same-origin");
  res.headers.set("X-Frame-Options", "DENY");
  // Nothing in the app needs a sensor, camera or payment API; say so.
  res.headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
  );
  if (csp) res.headers.set("Content-Security-Policy", csp);
  return res;
}
