/**
 * A stand-in for Google at the far end of a real connection, reached the way
 * a server reaches Google.
 *
 * fake-google.ts takes the place of the client's fetch and answers with Node's
 * own Response, which is quick and is enough for nearly everything. It is not
 * what a server does, though. The Google HTTP client (gaxios) uses
 * `window.fetch` only where there is a window; on a server it fetches with the
 * node-fetch it bundles, whose answers are another kind of object: the body is
 * a Node stream, with no cancel(), and it counts as read only when it was read
 * through the answer's own methods. Code that handles an answer's body itself
 * can be right with the one and wrong with the other. Reading a message as it
 * comes in was: on a server it lost what Google said in a refusal and left
 * connections open, with every test passing.
 *
 * So here nothing of the client is replaced. Its requests leave through
 * Node's https.request, which is pointed at a local HTTP server for the length
 * of the test file. Nothing can leave the machine: the real https.request is
 * never called, and the global fetch refuses to be used.
 *
 * Test-only: nothing in the app imports this file.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import zlib from "node:zlib";
import type { Tenant } from "../tenant-types";
import { ADMIN, SERVICE_ACCOUNT_CLIENT_ID } from "./fake-google";

export type WireHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL
) => void | Promise<void>;

/** One answer the stand-in began. */
export interface WireAnswer {
  method: string;
  url: URL;
  /**
   * "sent": all of it left this end. "closed": the connection went first,
   * which for an answer that is too large to fit a connection's buffers means
   * that the reader closed it. null while neither has happened.
   */
  ended: "sent" | "closed" | null;
}

/** An answer in JSON, compressed the way Google does it when asked to. */
export function sayJson(
  res: http.ServerResponse,
  body: unknown,
  status = 200,
  opts: { gzip?: boolean } = {}
): void {
  const text = Buffer.from(JSON.stringify(body), "utf-8");
  const sent = opts.gzip ? zlib.gzipSync(text) : text;
  res.writeHead(status, {
    "content-type": "application/json; charset=UTF-8",
    "content-length": sent.byteLength,
    ...(opts.gzip ? { "content-encoding": "gzip" } : {}),
  });
  res.end(sent);
}

/** A Google-shaped refusal. */
export const sayError = (
  res: http.ServerResponse,
  status: number,
  message: string,
  reason: string
): void =>
  sayJson(
    res,
    { error: { code: status, message, errors: [{ message, domain: "global", reason }] } },
    status
  );

export class WireGoogle {
  answers: WireAnswer[] = [];
  handler: WireHandler = (_req, res) => sayError(res, 404, "nothing stands in for this", "notFound");

  reset(handler: WireHandler): void {
    this.answers = [];
    this.handler = handler;
  }

  answersTo(pathSuffix: string): WireAnswer[] {
    return this.answers.filter((a) => a.url.pathname.endsWith(pathSuffix));
  }
}

const PROXY_VARIABLES = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((name) => [
  name,
  name.toLowerCase(),
]);

/**
 * Install the stand-in for the whole test file and make a tenant whose key
 * file is real enough to sign with. Call once, at the top level of a test
 * file that does not also install the other stand-in: that one makes a
 * window, and the client would fetch through it.
 */
export function installWireGoogle(): { google: WireGoogle; tenant: () => Tenant } {
  const google = new WireGoogle();
  const open = new Set<net.Socket>();
  const realRequest = https.request;
  const realFetch = globalThis.fetch;
  const proxies = new Map<string, string>();
  let server: http.Server | null = null;
  let agent: http.Agent | null = null;
  let tmpDir = "";
  let tenant: Tenant | null = null;

  before(async () => {
    if ((globalThis as { window?: unknown }).window !== undefined) {
      throw new Error("installWireGoogle: there is a window, so the client would not fetch as a server does");
    }
    // The tenant first, and without waiting for anything: a hook that a test
    // file registers after this one runs as soon as this one first waits.
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-google-test-"));
    const keyFile = path.join(tmpDir, "key.json");
    fs.writeFileSync(
      keyFile,
      JSON.stringify({
        type: "service_account",
        client_email: "scanner@test-project.iam.gserviceaccount.com",
        client_id: SERVICE_ACCOUNT_CLIENT_ID,
        private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
      })
    );
    tenant = { id: "t1", name: "Test", color: "blue", credentialsFile: keyFile, adminEmail: ADMIN };

    // The client would send its requests to a proxy named here. They are
    // answered locally whatever it asks for, so this is for tidiness only.
    for (const name of PROXY_VARIABLES) {
      const value = process.env[name];
      if (value !== undefined) proxies.set(name, value);
      delete process.env[name];
    }
    // Should the client ever fetch with the global fetch on a server too,
    // these tests have to say so, and not ask the real Google.
    globalThis.fetch = (() => {
      throw new Error("wire-google: the client was expected to fetch with node-fetch, not the global fetch");
    }) as typeof fetch;

    const standIn = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `https://${req.headers["x-asked-of"] ?? "google.invalid"}`);
      if (url.pathname.endsWith("/token")) {
        req.resume();
        return sayJson(res, { access_token: "token-1", expires_in: 3600, token_type: "Bearer" });
      }
      const answer: WireAnswer = { method: req.method ?? "GET", url, ended: null };
      google.answers.push(answer);
      res.on("finish", () => (answer.ended ??= "sent"));
      res.on("close", () => (answer.ended ??= "closed"));
      try {
        await google.handler(req, res, url);
      } catch {
        res.destroy();
      }
    });
    server = standIn;
    standIn.on("connection", (socket) => {
      open.add(socket);
      socket.on("close", () => open.delete(socket));
    });
    // Connections are kept for the next request, as Node's own agent keeps them.
    const kept = new http.Agent({ keepAlive: true });
    agent = kept;
    (https as { request: unknown }).request = (target: string | URL, options: http.RequestOptions = {}) => {
      const asked = new URL(String(target));
      return http.request({
        host: "127.0.0.1",
        port: (standIn.address() as net.AddressInfo).port,
        path: asked.pathname + asked.search,
        method: options.method,
        headers: { ...(options.headers as http.OutgoingHttpHeaders), "x-asked-of": asked.host },
        agent: kept,
      });
    };
    await new Promise<void>((resolve) => standIn.listen(0, "127.0.0.1", resolve));
  });

  after(async () => {
    (https as { request: unknown }).request = realRequest;
    globalThis.fetch = realFetch;
    for (const [name, value] of proxies) process.env[name] = value;
    agent?.destroy();
    for (const socket of open) socket.destroy();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(null)));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return {
    google,
    tenant: () => {
      if (!tenant) throw new Error("installWireGoogle: tenant() called before the tests started");
      return tenant;
    },
  };
}
