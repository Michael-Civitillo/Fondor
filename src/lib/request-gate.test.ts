/**
 * What stands between the network and the routes: the gate (src/proxy.ts),
 * and the same checks in the routes that the gate leaves out.
 */
import "./test-support/isolated-env";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { NextRequest } from "next/server";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import { crossOriginRefusal } from "./request-gate";
import { ownGate } from "./route-guard";
import "../../scripts/strip-internal-headers.cjs";
import { config as proxyConfig, proxy } from "@/proxy";
import { safeNextPath } from "./safe-next";

const BASE = "http://localhost:3000";
const API = path.join(process.cwd(), "src/app/api");
/** What Next.js hands on of a body that went through the gate. */
const GATE_BODY_LIMIT = 10 * 1024 * 1024;

const routes = (fs.readdirSync(API, { recursive: true }) as string[])
  .filter((f) => path.basename(f) === "route.ts")
  .map((f) => ({
    url: `/api/${path.dirname(f).split(path.sep).join("/")}`,
    source: fs.readFileSync(path.join(API, f), "utf-8"),
  }));

/** Whether the gate's matcher covers a path, read the way Next.js reads it. */
const gated = (url: string) => {
  assert.equal(proxyConfig.matcher.length, 1);
  return new RegExp(`^${proxyConfig.matcher[0]}$`).test(url);
};

describe("which requests go through the gate", () => {
  it("found the routes to look at", () => assert.ok(routes.length > 50, String(routes.length)));

  it("covers every route but the ones that do its work themselves", () => {
    for (const { url, source } of routes) {
      const own = /= ownGate\(/.test(source);
      assert.equal(gated(url), !own, url);
      if (own) {
        // Every method, and no handler beside the wrapped ones.
        assert.doesNotMatch(source, /export (async )?function (GET|POST|PUT|PATCH|DELETE)/, url);
      }
    }
    assert.ok(gated("/tenants") && gated("/") && gated("/api/admin/mailbox-import/labels"));
    // Any other spelling of a path that is left out is not left out.
    assert.ok(gated("/api/admin/mailbox-import/") && gated("/api/admin/mailbox-import.json"));
  });

  it("leaves out every route that takes more than the gate lets through", () => {
    for (const { url, source } of routes) {
      const cap = /const MAX_BODY_BYTES = ([\d_ *]+);/.exec(source)?.[1];
      if (!cap) continue;
      const bytes = cap.replaceAll("_", "").split("*").reduce((n, x) => n * Number(x), 1);
      if (bytes > GATE_BODY_LIMIT) assert.equal(gated(url), false, `${url} takes ${bytes} bytes`);
    }
  });

  it("and every route checks the session itself, but the ones for signing in", () => {
    const open = routes.filter(({ source }) => !/sessionRefusal\(|= ownGate\(/.test(source));
    assert.deepEqual(open.map((r) => r.url).sort(), [
      "/api/auth/launch",
      "/api/auth/launch-ticket",
      "/api/auth/login",
      "/api/auth/logout",
      "/api/auth/oidc/callback",
      "/api/auth/oidc/start",
      "/api/auth/sso/status",
    ]);
  });
});

describe("the way to the sign-in page", () => {
  it("remembers the whole address that was asked for, and nothing from elsewhere", async () => {
    const sentTo = async (asked: string) => {
      const res = await proxy(new NextRequest(`${BASE}${asked}`));
      assert.equal(res.status, 307, asked);
      const to = new URL(res.headers.get("location") ?? "");
      assert.deepEqual([to.origin, to.pathname], [BASE, "/login"], asked);
      // As the sign-in page reads it.
      return safeNextPath(to.searchParams.get("next"));
    };
    // A link that names an account and its tenant lands on both.
    assert.equal(await sentTo("/offboarding?user=u1%40example.com&tenant=abc123"), "/offboarding?user=u1%40example.com&tenant=abc123");
    assert.equal(await sentTo("/groups"), "/groups");
    // What the router adds to its own requests is not part of the page.
    assert.equal(await sentTo("/users?_rsc=1a2b3&q=ann"), "/users?q=ann");
    // And a query can't send anybody off the site.
    assert.equal(await sentTo("/users?next=https://evil.example/"), "/users?next=https%3A%2F%2Fevil.example%2F");
  });
});

describe("the page to go on to after signing in", () => {
  it("is never the sign-in page itself, or an API route, however it is spelt", () => {
    // With a fragment or a slash after it, the sign-in page got past, and
    // somebody who had just signed in was shown the form again.
    for (const next of ["/login", "/login?x=1", "/login#x", "/login/", "/login/?a=1", "/login//#x", "/api/tenants", "/api", "/api/"]) {
      assert.equal(safeNextPath(next), "/", next);
    }
    // Written in percent signs, they are the same pages to a server. And a
    // path that cannot be made out is no page.
    for (const next of ["/%6Cogin", "/%6cogin/#x", "/login%2F", "/%61pi/tenants", "/a%zz"]) {
      assert.equal(safeNextPath(next), "/", next);
    }
    assert.equal(safeNextPath("/users?q=100%25&next=%2Flogin"), "/users?q=100%25&next=%2Flogin");
    // Pages of their own, whatever they begin or end with.
    for (const next of ["/login-help", "/apiary", "/users/login", "/groups#x", "/groups/?a=1", "/"]) {
      assert.equal(safeNextPath(next), next, next);
    }
  });
});

describe("crossOriginRefusal", () => {
  const status = (headers: Record<string, string>, method = "POST") =>
    crossOriginRefusal(new NextRequest(`${BASE}/api/x`, { method, headers }))?.status ?? null;

  it("lets the app's own pages through and nobody else's", () => {
    assert.equal(status({ origin: BASE }), null);
    assert.equal(status({ origin: "http://127.0.0.1:3000" }), null, "the same machine");
    assert.equal(status({ origin: "https://evil.example" }), 403);
    assert.equal(status({ origin: "http://localhost:4000" }), 403, "another app on this machine");
    assert.equal(status({ origin: "null" }), 400);
    assert.equal(status({ referer: `${BASE}/bulk` }), null);
    assert.equal(status({ referer: "https://evil.example/x" }), 403);
    assert.equal(status({ origin: "https://evil.example", referer: `${BASE}/` }), 403);
  });

  it("without either header, only when the browser says where it came from", () => {
    assert.equal(status({}), 403);
    assert.equal(status({ "sec-fetch-site": "same-origin" }), null);
    assert.equal(status({ "sec-fetch-site": "same-site" }), 403);
  });

  it("has nothing to say about reading", () => {
    assert.equal(status({ origin: "https://evil.example" }, "GET"), null);
  });
});

describe("ownGate", () => {
  const request = (headers: Record<string, string>, body = "x".repeat(1000)) =>
    new NextRequest(`${BASE}/api/x`, { method: "POST", headers, body });

  it("refuses without a session or from another site, and reads the body to its end", async () => {
    let ran = 0;
    const route = ownGate(async () => {
      ran++;
      return Response.json({ ok: true });
    });
    const cookie = `${SESSION_COOKIE_NAME}=${await createSessionToken()}`;

    const nobody = request({ origin: BASE });
    assert.equal((await route(nobody)).status, 401);
    assert.equal(nobody.bodyUsed, true, "or the sender would wait for ever");
    assert.equal((await route(request({ origin: "https://evil.example", cookie }))).status, 403);
    assert.equal(ran, 0);

    const fine = request({ origin: BASE, cookie });
    const res = await route(fine);
    assert.equal(res.status, 200);
    assert.equal(ran, 1);
    assert.equal(fine.bodyUsed, true);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
  });
});

describe("strip-internal-headers.cjs", () => {
  it("removes the header that makes Next.js skip the gate, and leaves the rest", async () => {
    let seen: http.IncomingHttpHeaders = {};
    const server = http.createServer((req, res) => {
      seen = req.headers;
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    try {
      await new Promise<void>((resolve, reject) => {
        http
          .get(
            {
              host: "127.0.0.1",
              port,
              agent: false,
              headers: { "X-Prerender-Revalidate": "abc", "x-prerender-revalidate-if-generated": "1", "x-other": "kept" },
            },
            (res) => res.resume().on("end", resolve)
          )
          .on("error", reject);
      });
    } finally {
      server.close();
    }
    assert.equal(seen["x-prerender-revalidate"], undefined);
    assert.equal(seen["x-prerender-revalidate-if-generated"], undefined);
    assert.equal(seen["x-other"], "kept");
  });
});
