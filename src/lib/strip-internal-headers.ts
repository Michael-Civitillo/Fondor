import http from "node:http";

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
 */
const NEVER_FROM_OUTSIDE = ["x-prerender-revalidate", "x-prerender-revalidate-if-generated"];

const DONE = Symbol.for("open-admin.strip-internal-headers");

/** Remove those headers from every request, before anything else sees it. */
export function stripInternalHeaders(): void {
  const proto = http.Server.prototype as http.Server & { [DONE]?: true };
  if (proto[DONE]) return;
  proto[DONE] = true;
  const emit = proto.emit;
  proto.emit = function (this: http.Server, event: string | symbol, ...args: unknown[]) {
    const req = args[0];
    if (req instanceof http.IncomingMessage) {
      for (const name of NEVER_FROM_OUTSIDE) delete req.headers[name];
    }
    return (emit as (...a: unknown[]) => boolean).call(this, event, ...args);
  } as typeof emit;
}
