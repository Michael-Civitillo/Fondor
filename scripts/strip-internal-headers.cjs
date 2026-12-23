/**
 * Headers Next.js uses to ask itself to regenerate a page. A request that
 * carries the first one with the right value is taken for such a request, and
 * Next then skips the request gate (src/proxy.ts) for it. The value is made
 * when the app is built and is the same in every copy of a release, so
 * anybody who has downloaded one has it. Open Admin has no pages to
 * regenerate: nobody has a reason to send either.
 *
 * What the gate protects is checked again in every route (route-guard.ts),
 * so this alone gave nothing away. It should not be the only thing standing.
 *
 * Loading this file removes them from every request, before anything else sees
 * it. It has to be loaded before the server listens: Next takes requests while
 * it is still starting, and answers them once it has. So it is put in front of
 * the standalone server.js (scripts/prune-standalone.mjs) and is loaded first
 * by `npm start`. src/instrumentation.ts loads it for every other way of
 * starting, where it misses the first moments. Plain JavaScript in one piece,
 * because it is copied into server.js as it is.
 */
(function stripInternalHeaders() {
  const http = require("node:http");
  const NEVER_FROM_OUTSIDE = ["x-prerender-revalidate", "x-prerender-revalidate-if-generated"];
  const DONE = Symbol.for("open-admin.strip-internal-headers");

  const proto = http.Server.prototype;
  if (proto[DONE]) return;
  proto[DONE] = true;
  const emit = proto.emit;
  proto.emit = function (event, ...args) {
    if (args[0] instanceof http.IncomingMessage) {
      for (const name of NEVER_FROM_OUTSIDE) delete args[0].headers[name];
    }
    return emit.call(this, event, ...args);
  };
})();
