/**
 * Drive, Gmail and Directory behaviour fixed after the 0.3.0 review, against
 * the stand-in for Google: scans that could not read something say so, Drive
 * transfers count each item once, imports report what lost its labels, and
 * the admin account is recognised by account rather than by the address typed.
 */
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import {
  assertNotImpersonatedAdmin,
  buildInitialTransferCursor,
  changePrimaryDomain,
  type DriveTransferCursor,
  type DriveTransferProgress,
  exportMailboxPage,
  getUser,
  importMessageBatch,
  isAlreadyExistsError,
  listActivityEvents,
  listDriveFolders,
  listExternallySharedDriveFiles,
  listExternallySharedFiles,
  NoSuchAccountError,
  removeGroupMember,
  resolveImportLabels,
  revokeAllOAuthTokens,
  revokeExternalPermissions,
  sanitizeTransferCursor,
  transferDriveFoldersOwnership,
  withGoogleRetry,
} from "./admin-sdk";
import { googleErrorInfo, httpStatusOf, isPassingFailure, isQuotaRefusal, judgeFailure } from "./google-errors";
import { ValidationError } from "./validate";
import type { Tenant } from "./tenant-types";
import {
  ADMIN,
  googleError,
  installFakeGoogle,
  json,
  networkError,
  type Call,
  type Handler,
  quickWaits,
} from "./test-support/fake-google";

quickWaits();
const fake = installFakeGoogle();
const google = fake.google;
let tenant: Tenant;
before(() => {
  tenant = fake.tenant();
});

const DOMAINS = {
  domains: [
    {
      domainName: "example.com",
      isPrimary: true,
      verified: true,
      domainAliases: [{ domainAliasName: "example.net", verified: true }],
    },
    { domainName: "example.org", isPrimary: false, verified: true },
  ],
};

/** Accounts by every address that reaches them, with their ids. */
const USERS: Record<string, { id: string; primaryEmail: string }> = {
  [ADMIN]: { id: "1", primaryEmail: ADMIN },
  "boss@example.com": { id: "1", primaryEmail: ADMIN },
  "alice@example.com": { id: "2", primaryEmail: "alice@example.com" },
  "ali@example.com": { id: "2", primaryEmail: "alice@example.com" },
  "bob@example.com": { id: "3", primaryEmail: "bob@example.com" },
  "robert@example.com": { id: "3", primaryEmail: "bob@example.com" },
};
const USERS_PATH = "/admin/directory/v1/users";

/** Domains and user lookups, then whatever `rest` answers. */
const withDirectory =
  (rest: Handler | ((call: Call, path: string) => ReturnType<Handler>) = () => undefined) =>
  (call: Call) => {
    const path = decodeURIComponent(call.url.pathname);
    if (path.endsWith("/customer/my_customer/domains")) return json(DOMAINS);
    if (call.method === "GET" && /^\/admin\/directory\/v1\/users\/[^/]+$/.test(path)) {
      const found = USERS[path.slice(USERS_PATH.length + 1).toLowerCase()];
      return found
        ? json({ ...found, name: { fullName: "Someone" } })
        : googleError(404, "Resource Not Found: userKey", "notFound");
    }
    return rest(call, path);
  };

// A refusal the retry layer passes straight through, so a test needn't sit
// out a backoff.
const refused = () => googleError(403, "The user does not have sufficient permissions for this file.", "insufficientFilePermissions");

const perm = (email: string, extra: Record<string, unknown> = {}) => ({
  id: `p-${email}`,
  type: "user",
  role: "writer",
  emailAddress: email,
  ...extra,
});

describe("per-user sharing scan", () => {
  it("does not pass a heavily shared file as clean when its full list can't be read", async () => {
    // Drive cuts the inline list off at 100; the outside grant may be past it.
    const inline = Array.from({ length: 100 }, (_, i) => perm(`u${i}@example.com`));
    google.reset(
      withDirectory((call, path) => {
        if (path === "/drive/v3/files") {
          return json({ files: [{ id: "big", name: "Budget", permissions: inline }] });
        }
        if (path === "/drive/v3/files/big/permissions") return refused();
        return undefined;
      })
    );
    const result = await listExternallySharedFiles(tenant, "alice@example.com");
    assert.equal(result.files.length, 0);
    assert.equal(result.unreadableCount, 1);
    assert.equal(result.unreadable[0].id, "big");
    assert.equal(result.unreadable[0].name, "Budget");
    assert.match(result.unreadable[0].error, /sufficient permissions/);
  });

  it("counts a permission with no address instead of calling it internal", async () => {
    google.reset(
      withDirectory((call, path) => {
        if (path === "/drive/v3/files") {
          return json({
            files: [
              {
                id: "f1",
                name: "Notes",
                permissions: [perm("alice@example.com", { role: "owner" }), { id: "x", type: "user", role: "reader" }],
              },
            ],
          });
        }
        return undefined;
      })
    );
    const result = await listExternallySharedFiles(tenant, "alice@example.com");
    assert.equal(result.files.length, 0);
    assert.equal(result.unidentifiedPermissions, 1);
    assert.equal(result.unreadableCount, 0);
  });

  it("stops when the caller has gone", async () => {
    google.reset(withDirectory());
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      listExternallySharedFiles(tenant, "alice@example.com", undefined, { signal: ac.signal }),
      (e: Error) => /abort|cancel/i.test(e.message) || e.name === "AbortError"
    );
    assert.equal(google.callsTo("/drive/v3/files").length, 0, "no Drive call made");
  });
});

describe("shared drive scan", () => {
  it("reports a file whose sharing it could not read, instead of skipping it", async () => {
    google.reset(
      withDirectory((call, path) => {
        if (path === "/drive/v3/files") {
          return json({
            files: [
              { id: "ok", name: "Plan", hasAugmentedPermissions: true },
              { id: "locked", name: "Contract", hasAugmentedPermissions: true },
            ],
          });
        }
        if (path === "/drive/v3/files/ok/permissions") {
          return json({ permissions: [perm("partner@outside.org", { permissionDetails: [{ inherited: false }] })] });
        }
        if (path === "/drive/v3/files/locked/permissions") return refused();
        return undefined;
      })
    );
    const result = await listExternallySharedDriveFiles(tenant, {
      driveId: "0AbCdEfGh",
      asUsers: ["alice@example.com"],
    });
    assert.deepEqual(result.files.map((f) => f.id), ["ok"]);
    assert.equal(result.unreadableCount, 1);
    assert.equal(result.unreadable[0].id, "locked");
  });
});

describe("a share with one of the organisation's own target audiences", () => {
  const audience = { id: "aud", type: "domain", role: "reader", domain: "01x7abc.audience.googledomains.com" };
  const withFile = (extra: unknown[]) =>
    google.reset(
      withDirectory((call, path) => {
        const permissions = [perm("alice@example.com", { role: "owner" }), audience, ...extra];
        if (path === "/drive/v3/files") return json({ files: [{ id: "doc1", name: "Plan", permissions }] });
        if (path === "/drive/v3/files/doc1") return json({ id: "doc1", name: "Plan" });
        if (path === "/drive/v3/files/doc1/permissions") return json({ permissions });
        return call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined;
      })
    );
  const removed = () => google.calls.filter((c) => c.method === "DELETE").map((c) => decodeURIComponent(c.url.pathname.split("/").pop() ?? ""));

  it("is shown as that, not as a company's whole domain", async () => {
    withFile([]);
    const { files } = await listExternallySharedFiles(tenant, "alice@example.com");
    assert.deepEqual(files[0].external.map((p) => [p.type, p.target]), [["audience", "01x7abc"]]);
  });

  it("stays when outside sharing is removed, unless it is asked for", async () => {
    withFile([perm("partner@outside.org")]);
    await revokeExternalPermissions(tenant, "alice@example.com", ["doc1"]);
    assert.deepEqual(removed(), ["p-partner@outside.org"]);
    withFile([]);
    await revokeExternalPermissions(tenant, "alice@example.com", ["doc1"], { categories: ["audience"] });
    assert.deepEqual(removed(), ["aud"]);
  });
});

describe("removing outside sharing", () => {
  it("does not report files as shared that lost it with their folder", async () => {
    // The files' turn comes before the folder's, which holds the grant.
    let shared = true;
    const ids = ["doc1", "doc2", "doc3", "folder1"];
    google.reset(
      withDirectory(async (call, path) => {
        const id = path.split("/")[4];
        if (call.method === "DELETE") {
          if (id !== "folder1") return googleError(403, "The permission is inherited and cannot be deleted.", "cannotDeletePermission");
          await new Promise((r) => setTimeout(r, 50));
          shared = false;
          return new Response(null, { status: 204 });
        }
        if (path.endsWith("/permissions")) return json({ permissions: shared ? [perm("partner@outside.org")] : [] });
        return json({ id, name: id });
      })
    );
    const { results } = await revokeExternalPermissions(tenant, "alice@example.com", ids);
    assert.deepEqual(results.map((r) => [r.fileId, r.removed, r.errors.length]), [
      ["doc1", 0, 0],
      ["doc2", 0, 0],
      ["doc3", 0, 0],
      ["folder1", 1, 0],
    ]);
  });

  const FILE = "/drive/v3/files/doc1";
  const outside = perm("partner@outside.org");

  it("does not call an inherited permission gone when the admin can't reach the file", async () => {
    google.reset(
      withDirectory((call, path) => {
        if (path === FILE) return json({ id: "doc1", name: "Plan" });
        if (path === `${FILE}/permissions` && call.method === "GET") return json({ permissions: [outside] });
        if (call.method === "DELETE") {
          // The owner may not remove an inherited grant; the admin can't see
          // the file at all.
          return call.subject === "alice@example.com"
            ? googleError(403, "The permission is inherited and cannot be deleted.", "cannotDeletePermission")
            : googleError(404, "File not found: doc1.", "notFound");
        }
        return undefined;
      })
    );
    const result = await revokeExternalPermissions(tenant, "alice@example.com", ["doc1"]);
    const outcome = result.results[0];
    assert.equal(outcome.removed, 0);
    assert.equal(outcome.errors.length, 1, "reported as a failure, not as nothing to remove");
    assert.match(outcome.errors[0].message, /probably still shared/);
  });

  it("says a batch cut short in the middle of a file was cut short", async () => {
    const ac = new AbortController();
    google.reset(
      withDirectory((call, path) => {
        if (path === FILE) return json({ id: "doc1", name: "Plan" });
        if (path === `${FILE}/permissions` && call.method === "GET") {
          return json({ permissions: [perm("a@outside.org"), perm("b@outside.org")] });
        }
        if (call.method === "DELETE") {
          ac.abort(); // The operator leaves while the first delete is in flight.
          return new Response(null, { status: 204 });
        }
        return undefined;
      })
    );
    const result = await revokeExternalPermissions(tenant, "alice@example.com", ["doc1"], {
      signal: ac.signal,
    });
    assert.equal(result.aborted, true);
    assert.equal(result.results[0].removed, 1);
    assert.equal(result.results[0].stoppedEarly, true, "the second grant was never tried");
  });
});

describe("Drive folder transfer", () => {
  const FOLDER = "application/vnd.google-apps.folder";
  /** A selected folder holding one subfolder, which holds one file. */
  const tree = (call: Call, path: string, owners: Record<string, string>) => {
    if (path === "/drive/v3/files" && call.method === "GET") {
      const q = call.url.searchParams.get("q") ?? "";
      const kids: Record<string, unknown[]> = {
        folderTop001: [{ id: "folderSub001", name: "Sub", mimeType: FOLDER, ownedByMe: true, permissions: [perm("alice@example.com", { role: "owner" })] }],
        folderSub001: [{ id: "fileDoc00001", name: "Doc", mimeType: "text/plain", ownedByMe: true, permissions: [perm("alice@example.com", { role: "owner" })] }],
      };
      const parent = /'([^']+)' in parents/.exec(q)?.[1] ?? "";
      return json({ files: kids[parent] ?? [] });
    }
    const permList = /^\/drive\/v3\/files\/([^/]+)\/permissions$/.exec(path);
    if (permList && call.method === "GET") {
      const owner = owners[permList[1]] ?? "alice@example.com";
      return json({ permissions: [perm(owner, { role: "owner" })] });
    }
    if (permList && call.method === "POST") {
      owners[permList[1]] = "bob@example.com";
      return json({ id: "new", role: "owner" });
    }
    return undefined;
  };

  it("transfers a subfolder once, not once as a child and again as a folder", async () => {
    const owners: Record<string, string> = {};
    google.reset(withDirectory((call, path) => tree(call, path, owners)));
    let cursor = buildInitialTransferCursor(["folderTop001"]);
    const totals = { transferred: 0, alreadyOwned: 0, notOwned: 0, errors: 0 };
    for (let i = 0; i < 10; i++) {
      const out = await transferDriveFoldersOwnership(tenant, "alice@example.com", "bob@example.com", cursor);
      totals.transferred += out.transferred;
      totals.alreadyOwned += out.alreadyOwned;
      totals.notOwned += out.notOwned;
      totals.errors += out.errors.length;
      if (!out.nextCursor) break;
      cursor = out.nextCursor;
    }
    assert.deepEqual(totals, { transferred: 3, alreadyOwned: 0, notOwned: 0, errors: 0 });
    const creates = google.calls.filter((c) => c.method === "POST" && c.url.pathname.endsWith("/permissions"));
    assert.deepEqual(
      creates.map((c) => c.url.pathname.split("/")[4]).sort(),
      ["fileDoc00001", "folderSub001", "folderTop001"],
      "one ownership grant per item"
    );
    // Children came with their permissions: only the selected folder itself
    // needed its own permissions.list.
    const lists = google.calls.filter((c) => c.method === "GET" && c.url.pathname.endsWith("/permissions"));
    assert.deepEqual(lists.map((c) => c.url.pathname.split("/")[4]), ["folderTop001"]);
  });

  /** Run chunk after chunk, as the page does, and add up what they say. */
  const runAll = async (cursor: DriveTransferCursor | null, chunks = 10) => {
    const totals = { transferred: 0, alreadyOwned: 0, notOwned: 0, errors: 0, unopened: 0 };
    let stalled: DriveTransferProgress["stalled"];
    for (let i = 0; cursor && i < chunks && !stalled; i++) {
      const out: DriveTransferProgress = await transferDriveFoldersOwnership(tenant, "alice@example.com", "bob@example.com", sanitizeTransferCursor(JSON.parse(JSON.stringify(cursor))));
      totals.transferred += out.transferred;
      totals.alreadyOwned += out.alreadyOwned;
      totals.notOwned += out.notOwned;
      totals.errors += out.errors.filter((e) => !e.unopened).length;
      totals.unopened += out.errors.filter((e) => e.unopened).length;
      stalled = out.stalled;
      cursor = out.nextCursor;
    }
    return { totals, cursor, stalled };
  };

  it("hands over the selected folder last, so a stopped transfer can be found again", async () => {
    const owners: Record<string, string> = {};
    google.reset(withDirectory((call, path) => tree(call, path, owners)));
    await runAll(buildInitialTransferCursor(["folderTop001"]));
    const order = google.calls
      .filter((c) => c.method === "POST" && c.url.pathname.endsWith("/permissions"))
      .map((c) => c.url.pathname.split("/")[4]);
    assert.deepEqual(order, ["folderSub001", "fileDoc00001", "folderTop001"]);
  });

  it("carries on where it was when Google drops out, and counts nothing twice", async () => {
    const owners: Record<string, string> = {};
    const names = Array.from({ length: 40 }, (_, i) => `fileMany${String(i).padStart(4, "0")}`);
    let left = 15;
    google.reset(
      withDirectory((call, path) => {
        if (path === "/drive/v3/files" && call.url.searchParams.get("q")?.includes("folderSub001")) {
          return json({ files: names.map((id) => ({ id, name: id, mimeType: "text/plain", ownedByMe: owners[id] === undefined, owners: [{ emailAddress: owners[id] ?? "alice@example.com" }], permissions: [perm(owners[id] ?? "alice@example.com", { role: "owner" })] })) });
        }
        if (left <= 0 && path !== "/drive/v3/files") return networkError("ENOTFOUND");
        if (call.method === "POST" && path.includes("fileMany")) left--;
        return tree(call, path, owners);
      })
    );
    const first = await runAll(buildInitialTransferCursor(["folderTop001"]));
    assert.equal(first.stalled?.retry, true);
    assert.deepEqual([first.totals.errors, owners.folderTop001], [0, undefined], "no item is blamed, and the folder stays");
    left = Infinity;
    const rest = await runAll(first.cursor);
    assert.equal(rest.stalled, undefined);
    // 40 files, the subfolder and the selected folder.
    assert.equal(first.totals.transferred + rest.totals.transferred, 42);
    assert.deepEqual([first.totals.alreadyOwned + rest.totals.alreadyOwned, rest.totals.errors], [0, 0]);
  });

  it("asks again for a folder it could not list, and names one Drive won't open", async () => {
    const owners: Record<string, string> = {};
    let answer: (() => Response) | null = () => networkError("ECONNRESET");
    let reached = false;
    let onlyThere = false;
    google.reset(
      withDirectory((call, path) => {
        const asked = path === "/drive/v3/files" && Boolean(call.url.searchParams.get("q")?.includes("folderSub001"));
        reached ||= asked;
        return answer && (onlyThere ? asked : reached) ? answer() : tree(call, path, owners);
      })
    );
    const first = await runAll(buildInitialTransferCursor(["folderTop001"]));
    assert.equal(first.stalled?.retry, true);
    assert.equal(first.cursor?.current?.folderId, "folderSub001");
    answer = null;
    assert.equal((await runAll(first.cursor)).totals.transferred, 2, "the file in it, and the selected folder");

    onlyThere = true;
    answer = () => googleError(403, "The user does not have sufficient permissions for this file.", "insufficientFilePermissions");
    const refused = await runAll(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual([refused.totals.unopened, refused.totals.errors, refused.cursor], [1, 0, null]);
    // Drive has a fault with that one folder, every time, and with no other.
    answer = () => networkError("ECONNRESET");
    const faulty = await runAll(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual([faulty.totals.unopened, faulty.stalled, faulty.cursor], [1, undefined, null]);
    // A limit on how fast Drive may be asked is no fault of the folder: it is
    // still to be opened, once Drive lets it.
    answer = () => googleError(403, "User Rate Limit Exceeded.", "userRateLimitExceeded");
    const limited = await runAll(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual(
      [limited.totals.unopened, limited.stalled?.limited, limited.cursor?.current?.folderId],
      [0, true, "folderSub001"]
    );
    // The operator has waited, and carries on. Drive still says so of this
    // folder and lists the others: it is named, and the rest is not held up.
    const carriedOn = (cursor: DriveTransferCursor | null) =>
      transferDriveFoldersOwnership(
        tenant,
        "alice@example.com",
        "bob@example.com",
        sanitizeTransferCursor(JSON.parse(JSON.stringify(cursor))),
        { impatient: true }
      );
    const insisted = await carriedOn(limited.cursor);
    assert.deepEqual(
      [insisted.errors.map((e) => [e.id, e.unopened, e.message]), insisted.stalled],
      [[["folderSub001", true, "User Rate Limit Exceeded."]], undefined]
    );
    // Drive says so of everything: that is the limit still, and no folder's fault.
    onlyThere = false;
    const stillLimited = await carriedOn(limited.cursor);
    assert.deepEqual([stillLimited.errors, stillLimited.stalled?.limited], [[], true]);
    answer = null;
    assert.deepEqual((await runAll(limited.cursor)).cursor, null);
  });

  it("names no folder for a limit on everything that lets a call through now and then", async () => {
    const owners: Record<string, string> = {};
    const times = { folder: 0, other: 0 };
    const refusal = () => googleError(403, "User Rate Limit Exceeded.", "userRateLimitExceeded");
    // First the subfolder is not listed at all. Then Drive refuses most of
    // what it is asked: the subfolder is listed the thirteenth time it is
    // asked for, anything else the second time.
    let drive: "shut" | "leaky" = "shut";
    google.reset(
      withDirectory((call, path) => {
        const q = call.url.searchParams.get("q") ?? "";
        const what = path !== "/drive/v3/files" ? null : q.includes("folderSub001") ? "folder" : q.includes("'root'") ? "other" : null;
        if (!what) return tree(call, path, owners);
        if (drive === "shut") return what === "folder" ? refusal() : tree(call, path, owners);
        return ++times[what] < (what === "folder" ? 13 : 2) ? refusal() : tree(call, path, owners);
      })
    );
    const stopped = await runAll(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual([stopped.stalled?.limited, stopped.cursor?.current?.folderId], [true, "folderSub001"]);
    const carriedOn = () =>
      transferDriveFoldersOwnership(
        tenant,
        "alice@example.com",
        "bob@example.com",
        sanitizeTransferCursor(JSON.parse(JSON.stringify(stopped.cursor))),
        { impatient: true }
      );
    // The operator has waited and carries on. Another folder is asked about a
    // single time, and is not listed at once: this is the limit still.
    drive = "leaky";
    const waiting = await carriedOn();
    assert.deepEqual([waiting.errors, waiting.stalled?.limited, times], [[], true, { folder: 6, other: 1 }]);
    // The next time round both are listed, and nothing is left behind.
    const rest = await carriedOn();
    assert.deepEqual([rest.errors, rest.stalled, owners.fileDoc00001], [[], undefined, "bob@example.com"]);
  });

  /** As the page does: chunk after chunk, asking again after a stall, `patience` times without progress. */
  const runOn = async (cursor: DriveTransferCursor | null, patience = 8, carriedOn = false) => {
    const done = { moved: 0, errors: [] as DriveTransferProgress["errors"], waits: 0, stalled: undefined as DriveTransferProgress["stalled"] };
    // Carried on by hand: the first call says so, as the page's does.
    let impatient = carriedOn;
    for (let waits = 0; cursor; ) {
      const out: DriveTransferProgress = await transferDriveFoldersOwnership(tenant, "alice@example.com", "bob@example.com", sanitizeTransferCursor(JSON.parse(JSON.stringify(cursor))), { impatient });
      impatient = false;
      done.moved += out.transferred;
      done.errors.push(...out.errors);
      done.stalled = out.stalled;
      cursor = out.nextCursor;
      if (!out.stalled) continue;
      if (out.transferred + out.alreadyOwned + out.notOwned + out.errors.length > 0) waits = 0;
      if (waits++ >= patience) break;
      done.waits++;
    }
    return { ...done, cursor };
  };
  /** The subfolder holds 60 files; `fault` is what comes of moving one. */
  const manyFiles = (owners: Record<string, string>, fault: (id: string) => Response | null) => {
    const names = Array.from({ length: 60 }, (_, i) => `fileMany${String(i).padStart(4, "0")}`);
    return withDirectory((call, path) => {
      if (path === "/drive/v3/about") return json({ user: { emailAddress: "alice@example.com" } });
      if (path === "/drive/v3/files" && call.url.searchParams.get("q")?.includes("folderSub001")) {
        return json({ files: names.map((id) => ({ id, name: `${id}.txt`, mimeType: "text/plain", ownedByMe: owners[id] === undefined, owners: [{ emailAddress: owners[id] ?? "alice@example.com" }], permissions: [perm(owners[id] ?? "alice@example.com", { role: "owner" })] })) });
      }
      return (call.method === "POST" ? fault(path.split("/")[4]) : null) ?? tree(call, path, owners);
    });
  };
  const backendError = () => googleError(503, "Backend Error", "backendError");

  it("names no folder for a fault on everything that lets a listing through now and then", async () => {
    // Drive has a fault with most of what it is asked: the subfolder is
    // listed the thirteenth time it is asked for, anything else the second
    // time. Another folder used to be asked until it was listed, and twice
    // of that named the subfolder as one that Drive "would not open".
    const owners: Record<string, string> = {};
    const times = { folder: 0, other: 0 };
    google.reset(
      withDirectory((call, path) => {
        const q = call.url.searchParams.get("q") ?? "";
        const what = path !== "/drive/v3/files" ? null : q.includes("folderSub001") ? "folder" : q.includes("'root'") ? "other" : null;
        if (!what) return tree(call, path, owners);
        return ++times[what] < (what === "folder" ? 13 : 2) ? backendError() : tree(call, path, owners);
      })
    );
    // Another folder is asked about a single time, and is not listed at
    // once: Drive is not serving, and nothing is said about the subfolder.
    const first = await runAll(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual(
      [first.totals.unopened, first.stalled?.retry, first.cursor?.current?.folderId, times],
      [0, true, "folderSub001", { folder: 6, other: 1 }]
    );
    // The next time round both are listed, and nothing is left behind.
    const rest = await runAll(first.cursor);
    assert.deepEqual([rest.totals.unopened, rest.stalled, owners.fileDoc00001], [0, undefined, "bob@example.com"]);
  });

  it("compares a folder that fails with as much of another one", async () => {
    // A listing of one item may be answered where one of a hundred is not.
    const owners: Record<string, string> = {};
    google.reset(
      withDirectory((call, path) => {
        if (path !== "/drive/v3/files" || call.method !== "GET") return tree(call, path, owners);
        const q = call.url.searchParams.get("q") ?? "";
        return q.includes("folderSub001") ? backendError() : tree(call, path, owners);
      })
    );
    const out = await runAll(buildInitialTransferCursor(["folderTop001"]));
    assert.equal(out.totals.unopened, 1);
    const sizes = (which: string) =>
      google.calls
        .filter((c) => c.url.pathname === "/drive/v3/files" && c.url.searchParams.get("q")?.includes(which))
        .map((c) => c.url.searchParams.get("pageSize"));
    assert.ok(sizes("'root'").length === 4 && sizes("'root'").every((size) => size === sizes("folderSub001")[0]));
  });

  it("moves everything else when Drive always has a fault with one file, and names that one", async () => {
    const owners: Record<string, string> = {};
    google.reset(manyFiles(owners, (id) => (id === "fileMany0003" ? backendError() : null)));
    const run = await runOn(buildInitialTransferCursor(["folderTop001"]));
    assert.equal(run.moved, 61, "59 files, the subfolder and the selected folder");
    assert.deepEqual(run.errors, [{ id: "fileMany0003", name: "fileMany0003.txt", message: "Backend Error" }]);
    assert.deepEqual([run.cursor, run.stalled], [null, undefined]);
    assert.ok(run.waits <= 3, `the page waited ${run.waits} times`);
  });

  it("gets past any number of them in a row, and past a selected folder", async () => {
    const owners: Record<string, string> = {};
    const bad = (id: string) => id === "folderTop001" || (id.startsWith("fileMany") && Number(id.slice(-4)) < 25);
    google.reset(manyFiles(owners, (id) => (bad(id) ? backendError() : null)));
    const run = await runOn(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual([run.moved, run.errors.length, run.cursor], [36, 26, null]);
  });

  it("blames nothing for a fault that passes, however many items it met", async () => {
    const owners: Record<string, string> = {};
    let faults = 40;
    google.reset(manyFiles(owners, () => (faults-- > 0 ? backendError() : null)));
    const run = await runOn(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual([run.moved, run.errors, run.cursor], [62, [], null]);
    assert.equal(new Set(Object.values(owners)).size, 1);
  });

  it("names a long last stretch of files that can't be moved, once the folder could", async () => {
    const owners: Record<string, string> = {};
    google.reset(manyFiles(owners, (id) => (id.startsWith("fileMany") && Number(id.slice(-4)) >= 20 ? backendError() : null)));
    const run = await runOn(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual([run.moved, run.errors.length, run.cursor], [22, 40, null]);
  });

  it("stops with the reason, and not a list of every file, when none can be moved", async () => {
    const owners: Record<string, string> = {};
    google.reset(manyFiles(owners, () => backendError()));
    const run = await runOn(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual([run.moved, run.errors, run.stalled], [0, [], { reason: "Backend Error", retry: true }]);
    // Carried on with once it can be done.
    google.reset(manyFiles(owners, () => null));
    const rest = await runOn(run.cursor);
    assert.deepEqual([rest.moved, rest.errors, rest.cursor], [62, [], null]);
  });

  it("lists them when the operator carries on, with nothing else left that could be moved", async () => {
    // A second run for the same folder: it and 20 files are the receiver's
    // already, and Drive has a fault with each of the other 40.
    const owners: Record<string, string> = { folderTop001: "bob@example.com" };
    for (let i = 0; i < 20; i++) owners[`fileMany${String(i).padStart(4, "0")}`] = "bob@example.com";
    google.reset(manyFiles(owners, (id) => (id.startsWith("fileMany") ? backendError() : null)));
    const run = await runOn(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual([run.errors, run.stalled], [[], { reason: "Backend Error", retry: true }]);
    assert.equal(run.cursor?.aside?.length, 40);
    // Asking again as before ends the same way, however often.
    const again = await runOn(run.cursor, 2);
    assert.deepEqual([again.errors, again.cursor?.aside?.length], [[], 40]);
    const carriedOn = await runOn(again.cursor, 8, true);
    assert.deepEqual([carriedOn.errors.length, carriedOn.cursor, carriedOn.stalled], [40, null, undefined]);
    assert.equal(new Set(carriedOn.errors.map((e) => e.id)).size, 40, "each named once");
  });

  it("carrying on lists nothing while Drive does not answer at all", async () => {
    const owners: Record<string, string> = {};
    google.reset((call) => (call.url.pathname.startsWith("/drive/") ? backendError() : manyFiles(owners, () => null)(call)));
    const aside = Array.from({ length: 40 }, (_, i) => ({ id: `fileMany${String(i).padStart(4, "0")}`, name: null, tries: 9, othersMoved: false }));
    const cursor = sanitizeTransferCursor({ queue: [], current: null, selected: ["folderSub001"], rootsLeft: [], aside });
    const out = await transferDriveFoldersOwnership(tenant, "alice@example.com", "bob@example.com", cursor, { impatient: true });
    assert.deepEqual([out.errors, out.stalled?.retry, out.nextCursor?.aside?.length], [[], true, 40]);
  });

  it("stops at a limit on how much may change hands, and sets nothing aside for it", async () => {
    const owners: Record<string, string> = {};
    let allowed = 30;
    let refused = 0;
    const limit = () => {
      refused++;
      return googleError(403, "Rate limit exceeded. These item(s) could not be shared because a rate limit was exceeded", "sharingRateLimitExceeded");
    };
    google.reset(manyFiles(owners, () => (allowed-- > 0 ? null : limit())));
    const out = await transferDriveFoldersOwnership(tenant, "alice@example.com", "bob@example.com", buildInitialTransferCursor(["folderTop001"]));
    assert.equal(out.transferred, 30);
    assert.deepEqual([out.stalled?.retry, out.stalled?.limited, out.errors], [true, true, []]);
    assert.equal(out.nextCursor?.aside?.length ?? 0, 0);
    // Those in hand when it was met, each with its own tries: not the whole folder.
    assert.ok(refused <= 36, `${refused} changes were sent to be refused`);
    // Nor are the tries of what was set aside before counted against it.
    const aside = Array.from({ length: 30 }, (_, i) => ({ id: `fileMany${String(i + 30).padStart(4, "0")}`, name: null, tries: 3, othersMoved: true }));
    const held = await transferDriveFoldersOwnership(tenant, "alice@example.com", "bob@example.com", sanitizeTransferCursor({ queue: [], current: null, selected: ["folderSub001"], rootsLeft: [], aside }));
    assert.deepEqual([held.errors, held.stalled?.limited, held.nextCursor?.aside?.every((a) => a.tries === 3)], [[], true, true]);
    // Once it is lifted, the rest goes through.
    allowed = Infinity;
    const rest = await runOn(out.nextCursor);
    assert.deepEqual([out.transferred + rest.moved, rest.errors, rest.cursor], [62, [], null]);
  });

  it("is not held up by more files Drive has a fault with than it can set aside", async () => {
    // 700 of them, and as many that can be moved, page after page.
    const owners: Record<string, string> = {};
    const bad = (id: string) => /^fileMany/.test(id) && Number(id.slice(-4)) % 2 === 0;
    google.reset(
      withDirectory((call, path) => {
        if (path === "/drive/v3/about") return json({ user: { emailAddress: "alice@example.com" } });
        if (path === "/drive/v3/files" && call.url.searchParams.get("q")?.includes("folderSub001")) {
          const from = Number(call.url.searchParams.get("pageToken") ?? 0);
          const size = Number(call.url.searchParams.get("pageSize"));
          const files = Array.from({ length: Math.min(size, 1400 - from) }, (_, i) => `fileMany${String(from + i).padStart(4, "0")}`).map((id) => ({ id, name: id, mimeType: "text/plain", ownedByMe: owners[id] === undefined, owners: [{ emailAddress: owners[id] ?? "alice@example.com" }], permissions: [perm(owners[id] ?? "alice@example.com", { role: "owner" })] }));
          return json({ files, ...(from + size < 1400 ? { nextPageToken: String(from + size) } : {}) });
        }
        return call.method === "POST" && bad(path.split("/")[4]) ? backendError() : tree(call, path, owners);
      })
    );
    const run = await runOn(buildInitialTransferCursor(["folderTop001"]));
    assert.deepEqual([run.moved, run.errors.length, run.cursor], [702, 700, null]);
    assert.equal(new Set(run.errors.map((e) => e.id)).size, 700, "each named once");
  });

  it("waits, with everything still to do, while Drive does not answer at all", async () => {
    const owners: Record<string, string> = {};
    let away = false;
    const files = manyFiles(owners, () => null);
    google.reset((call) => (away && call.url.pathname.startsWith("/drive/") ? backendError() : files(call)));
    const first = await transferDriveFoldersOwnership(tenant, "alice@example.com", "bob@example.com", buildInitialTransferCursor(["folderSub001"]));
    assert.equal(first.nextCursor, null);
    for (const id of Object.keys(owners)) delete owners[id];
    // It goes while the last few are being tried again.
    away = true;
    const aside = Array.from({ length: 40 }, (_, i) => ({ id: `fileMany${String(i).padStart(4, "0")}`, name: null, tries: 3, othersMoved: true }));
    const cursor = sanitizeTransferCursor({ queue: [], current: null, selected: ["folderSub001"], rootsLeft: [], aside });
    const out = await transferDriveFoldersOwnership(tenant, "alice@example.com", "bob@example.com", cursor);
    assert.deepEqual([out.errors, out.stalled?.retry], [[], true]);
    assert.equal(out.nextCursor?.aside?.length, 40);
    assert.ok(out.nextCursor?.aside?.every((a) => a.tries === 3), "no try is counted against an item while Drive is away");
  });

  it("lists folders at the top whoever owns them", async () => {
    google.reset((call) =>
      call.url.pathname === "/drive/v3/files"
        ? json({ files: [{ id: "folderTop001", name: "Projects", ownedByMe: false }, { id: "folderTop002", name: "Notes", ownedByMe: true }] })
        : undefined
    );
    const { folders } = await listDriveFolders(tenant, "alice@example.com");
    assert.deepEqual(folders.map((f) => [f.name, f.ownedByUser]), [["Projects", false], ["Notes", true]]);
    assert.ok(!/in owners/.test(google.calls[0].url.searchParams.get("q") ?? ""));
  });

  it("recognises the receiver by account when an alias was typed", async () => {
    // Everything already belongs to bob; the operator typed his alias.
    const owners: Record<string, string> = { folderTop001: "bob@example.com" };
    google.reset(
      withDirectory((call, path) => {
        if (path === "/drive/v3/files" && call.method === "GET") return json({ files: [] });
        return tree(call, path, owners);
      })
    );
    const out = await transferDriveFoldersOwnership(
      tenant,
      "alice@example.com",
      "robert@example.com",
      buildInitialTransferCursor(["folderTop001"])
    );
    assert.equal(out.alreadyOwned, 1);
    assert.equal(out.transferred, 0);
    assert.equal(google.calls.filter((c) => c.method === "POST").length, 0, "no second transfer sent");
  });

  it("refuses an address that reaches no account", async () => {
    google.reset(withDirectory());
    await assert.rejects(
      transferDriveFoldersOwnership(tenant, "alice@example.com", "nobody@example.com", buildInitialTransferCursor(["folderTop001"])),
      NoSuchAccountError
    );
  });
});

describe("the admin account guard", () => {
  beforeEach(() => google.reset(withDirectory()));

  it("refuses the admin by primary address, by alias, and by another address on it", async () => {
    for (const address of [ADMIN, "Boss@Example.com"]) {
      await assert.rejects(assertNotImpersonatedAdmin(tenant, address, "offboard"), ValidationError, address);
    }
  });

  it("compares accounts when the tenant names its admin by an alias", async () => {
    // The tenant was set up with the admin's alias; the operator types the
    // admin's primary address. The addresses differ, the account doesn't.
    const aliased = { ...tenant, id: "t-aliased", adminEmail: "boss@example.com" };
    await assert.rejects(assertNotImpersonatedAdmin(aliased, ADMIN, "suspend"), ValidationError);
  });

  it("lets anyone else through, and says when an address reaches no account", async () => {
    await assertNotImpersonatedAdmin(tenant, "ali@example.com", "offboard");
    await assert.rejects(assertNotImpersonatedAdmin(tenant, "nobody@example.com", "offboard"), NoSuchAccountError);
  });
});

describe("Domain Change", () => {
  it("names the new address after the account, not after the alias typed", async () => {
    let renamedTo = "";
    let renamedKey = "";
    google.reset(
      withDirectory((call, path) => {
        if (call.method === "PUT" && path.startsWith(`${USERS_PATH}/`)) {
          renamedKey = path.slice(USERS_PATH.length + 1);
          renamedTo = (call.body as { primaryEmail: string }).primaryEmail;
          // Now the new address reaches the account, for the read-back.
          USERS[renamedTo] = { id: "2", primaryEmail: renamedTo };
          return json({ primaryEmail: renamedTo });
        }
        return undefined;
      })
    );
    try {
      // Typed by one of Alice's aliases. The username must come from
      // "alice", not "ali".
      const result = await changePrimaryDomain(tenant, "ali@example.com", "example.org");
      assert.equal(renamedTo, "alice@example.org");
      assert.equal(renamedKey, "alice@example.com", "renames the account by its own address");
      assert.equal(result.previousEmail, "alice@example.com");
      assert.equal(result.newEmail, "alice@example.org");
      assert.equal(result.verifiedNewPrimary, "alice@example.org");
    } finally {
      delete USERS["alice@example.org"];
    }
  });

  it("reports a rename that worked, while Google doesn't know the new address yet", async () => {
    google.reset(
      withDirectory((call: Call) => (call.method === "PUT" ? json({ primaryEmail: "alice@example.org" }) : undefined))
    );
    const result = await changePrimaryDomain(tenant, "alice@example.com", "example.org");
    assert.equal(result.verifiedNewPrimary, "alice@example.org");
  });

  it("looks for itself when Google's answer to the rename got lost", async () => {
    let went = true;
    google.reset(
      withDirectory((call: Call) => {
        if (call.method !== "PUT") return undefined;
        // The old address stays on the account as an alias.
        if (went) USERS["alice@example.com"] = { id: "2", primaryEmail: "alice@example.org" };
        return networkError("ECONNRESET");
      })
    );
    const before = USERS["alice@example.com"];
    try {
      const result = await changePrimaryDomain(tenant, "alice@example.com", "example.org");
      assert.equal(result.verifiedNewPrimary, "alice@example.org");
      USERS["alice@example.com"] = before;
      went = false;
      await assert.rejects(
        changePrimaryDomain(tenant, "alice@example.com", "example.org"),
        /did not confirm the change, and the address is still alice@example\.com/
      );
    } finally {
      USERS["alice@example.com"] = before;
    }
  });
});

describe("removing somebody from a group", () => {
  const MEMBER = "/admin/directory/v1/groups/team@example.com/members/alice@example.com";
  const gone = () => googleError(404, "Resource Not Found: memberKey", "notFound");
  const removal = (answers: Array<() => Response>) =>
    google.reset((call) => {
      const path = decodeURIComponent(call.url.pathname);
      if (call.method === "DELETE" && path === MEMBER) return (answers.shift() ?? gone)();
      return path === "/admin/directory/v1/groups/team@example.com" ? json({ id: "g" }) : undefined;
    });

  it("counts as done when the first request did it and only its answer got lost", async () => {
    removal([() => networkError("ECONNRESET"), gone]);
    assert.deepEqual(await removeGroupMember(tenant, "team@example.com", "alice@example.com"), { removed: true });
  });

  it("says so when they were not in it to begin with", async () => {
    removal([gone]);
    assert.deepEqual(await removeGroupMember(tenant, "team@example.com", "alice@example.com"), { removed: false });
    // Tries that surely did nothing change nothing about that.
    removal([() => googleError(429, "Quota exceeded", "rateLimitExceeded"), () => networkError("ENOTFOUND"), gone]);
    assert.deepEqual(await removeGroupMember(tenant, "team@example.com", "alice@example.com"), { removed: false });
    removal([() => googleError(429, "Quota exceeded", "rateLimitExceeded"), gone]);
    await assert.rejects(removeGroupMember(tenant, "tema@example.com", "alice@example.com"), /tema@example\.com" was not found/);
  });
});

describe("activity details", () => {
  it("says what it leaves out", async () => {
    const parameters = [
      { name: "long", value: "x".repeat(1_500) },
      ...Array.from({ length: 24 }, (_, i) => ({ name: `p${i}`, value: `${i}` })),
    ];
    google.reset(() =>
      json({ items: [{ id: { time: "2026-12-01T00:00:00Z" }, actor: { email: "a@x.com" }, events: [{ type: "t", name: "N", parameters }] }] })
    );
    const { events } = await listActivityEvents(tenant, { app: "admin", startTime: "2026-12-01T00:00:00Z" });
    const params = events[0].params ?? {};
    assert.equal(params.long, `${"x".repeat(1_000)}… (500 more characters)`);
    assert.equal(params["(not shown)"], "5 more details");
    assert.equal(params.p18, "18");
    assert.equal(params.p19, undefined);
  });
});

describe("token revoke", () => {
  it("counts a token that is already gone as revoked, not failed", async () => {
    google.reset(
      withDirectory((call, path) => {
        if (path === `${USERS_PATH}/alice@example.com/tokens` && call.method === "GET") {
          return json({ items: [{ clientId: "app-1", displayText: "One" }, { clientId: "app-2", displayText: "Two" }] });
        }
        if (call.method === "DELETE" && path.endsWith("/tokens/app-1")) return new Response(null, { status: 204 });
        if (call.method === "DELETE" && path.endsWith("/tokens/app-2")) {
          return googleError(404, "Resource Not Found: clientId", "notFound");
        }
        return undefined;
      })
    );
    const result = await revokeAllOAuthTokens(tenant, "alice@example.com");
    assert.deepEqual(result, { revoked: 2, failed: 0, errors: [] });
  });
});

/** Run with no `window`. (The HTTP client keeps the stand-in's fetch once it has used it.) */
async function withoutWindow<T>(work: () => Promise<T>): Promise<T> {
  const g = globalThis as { window?: unknown };
  const { window } = g;
  delete g.window;
  try {
    return await work();
  } finally {
    g.window = window;
  }
}


describe("mailbox export", () => {
  const LIST = "/gmail/v1/users/me/messages";
  const mailbox = (get: (id: string) => Response, isDown = () => false) =>
    google.reset((call) => {
      const path = call.url.pathname;
      if (path !== "/gmail/v1/users/me/labels" && isDown()) return networkError("ECONNRESET");
      if (path === LIST) return json({ messages: ["a", "b", "c", "d", "e", "f"].map((id) => ({ id })) });
      if (path === "/gmail/v1/users/me/labels") return json({ labels: [] });
      return path.startsWith(`${LIST}/`) ? get(path.split("/").pop()!) : undefined;
    });
  const mail = (id: string) => json({ id, raw: "UmF3" });
  /** How often a message is asked for before that is given up (withGoogleRetry). */
  const TRIES = 6;
  /** Times running a message has to fail by itself to be left out (readSurely). */
  const ROUNDS = 4;
  const gets = () =>
    google.calls.filter((c) => c.url.pathname.startsWith(`${LIST}/`)).map((c) => c.url.pathname.split("/").pop()!);
  const lists = () => google.calls.filter((c) => c.url.pathname === LIST).length;

  it("leaves out only a message Google refuses, by name", async () => {
    mailbox((id) => (id === "c" ? googleError(404, "Requested entity was not found.", "notFound") : mail(id)));
    const page = await exportMailboxPage(tenant, "alice@example.com");
    assert.deepEqual(page.messages.map((m) => m.id), ["a", "b", "d", "e", "f"]);
    assert.deepEqual(page.skipped.map((s) => s.id), ["c"]);
    assert.equal(page.pendingIds, null);
  });

  it("in a mailbox with nothing else to ask about, asks about the message without its content", async () => {
    const away = () => googleError(503, "Backend Error", "backendError");
    const few = (count: number, known: boolean) =>
      google.reset((call) => {
        const path = call.url.pathname;
        if (path === LIST) return json({ messages: Array.from({ length: count }, (_, i) => ({ id: `m${i}` })) });
        if (path === "/gmail/v1/users/me/labels") return json({ labels: [] });
        if (!path.startsWith(`${LIST}/`)) return undefined;
        return known && call.url.searchParams.get("format") === "minimal" ? json({ id: path.split("/").pop() }) : away();
      });
    // Gmail serves no message at all: nothing is said about any of them.
    for (const count of [1, 2, 3]) {
      few(count, false);
      await assert.rejects(exportMailboxPage(tenant, "alice@example.com"), isPassingFailure, `${count} in the mailbox`);
    }
    // It knows the message, and can't hand it over: that one is left out, by name.
    few(1, true);
    const page = await exportMailboxPage(tenant, "alice@example.com");
    assert.deepEqual([page.messages, page.skipped, page.pendingIds], [[], [{ id: "m0", error: "Backend Error" }], null]);
    // It does not know the message any more (deleted in the meantime, say):
    // that shows nothing about Gmail serving, and nothing is said about it yet.
    google.reset((call) => {
      const path = call.url.pathname;
      if (path === LIST) return json({ messages: [{ id: "m0" }] });
      if (path === "/gmail/v1/users/me/labels") return json({ labels: [] });
      if (!path.startsWith(`${LIST}/`)) return undefined;
      return call.url.searchParams.get("format") === "minimal" ? googleError(404, "Requested entity was not found.", "notFound") : away();
    });
    await assert.rejects(exportMailboxPage(tenant, "alice@example.com"), isPassingFailure);
    // For a pause that has been waited out it is asked that a single time,
    // like any other message would be: one that is told the second time is
    // under the limit as well.
    const limit = () => googleError(429, "Rate Limit Exceeded", "rateLimitExceeded");
    let known = 0;
    google.reset((call) => {
      const path = call.url.pathname;
      if (path === LIST) return json({ messages: [{ id: "m0" }] });
      if (path === "/gmail/v1/users/me/labels") return json({ labels: [] });
      if (!path.startsWith(`${LIST}/`)) return undefined;
      return call.url.searchParams.get("format") === "minimal" && ++known > 1 ? json({ id: "m0" }) : limit();
    });
    await assert.rejects(
      exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["m0"], impatient: true }),
      isPassingFailure
    );
    assert.equal(known, 1);
  });

  it("asks again for what a passing fault kept it from reading", async () => {
    let down = false;
    let sent = 0;
    mailbox(
      (id) => {
        down = ++sent >= 2;
        return mail(id);
      },
      () => down
    );
    const first = await exportMailboxPage(tenant, "alice@example.com");
    assert.deepEqual([first.skipped, first.pendingIds], [[], ["c", "d", "e", "f"]]);
    // Still down, and nothing to hand over: that is the answer then.
    await assert.rejects(exportMailboxPage(tenant, "alice@example.com", { pendingIds: first.pendingIds! }), isPassingFailure);
    mailbox(mail);
    const rest = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: first.pendingIds! });
    assert.deepEqual(rest.messages.map((m) => m.id), ["c", "d", "e", "f"]);
  });

  it("leaves out no message for a limit on how fast the mailbox may be read", async () => {
    // Another program is using up the mailbox's allowance: one message is
    // refused for it time after time, while the others are handed over.
    let limited = true;
    const limit = () => googleError(429, "Too many concurrent requests for user.", "rateLimitExceeded");
    mailbox((id) => (id === "c" && limited ? limit() : mail(id)));
    const first = await exportMailboxPage(tenant, "alice@example.com");
    assert.deepEqual([first.skipped, first.pendingIds?.includes("c")], [[], true]);
    // With nothing else to hand over, the limit is the answer, to be waited out.
    await assert.rejects(exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"] }), isPassingFailure);
    limited = false;
    const rest = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: first.pendingIds! });
    assert.deepEqual([rest.messages.some((m) => m.id === "c"), rest.skipped], [true, []]);
  });

  it("gets past a message that is refused for a limit every time, once the operator has waited and carries on", async () => {
    const limit = () => googleError(429, "Too many concurrent requests for user.", "rateLimitExceeded");
    mailbox((id) => (id === "c" ? limit() : mail(id)));
    // The others are served: this one is left out, with what Google said of it.
    const insisted = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true });
    assert.deepEqual(
      [insisted.messages, insisted.skipped, insisted.pendingIds],
      [[], [{ id: "c", error: "Too many concurrent requests for user." }], null]
    );
    // Not lightly: it was refused through all its tries four times running,
    // with another message served at the first asking each time. And each
    // try is one request: a mailbox that is told to slow down is not asked
    // twice as often for it.
    assert.deepEqual(
      [gets().filter((id) => id === "c").length, gets().filter((id) => id !== "c")],
      [ROUNDS * TRIES, ["a", "a", "a", "a"]]
    );
    // Nothing is served: that is the limit still, and nothing is left out for it.
    mailbox(() => limit());
    await assert.rejects(
      exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true }),
      isPassingFailure
    );
  });

  it("compares with a message that was served earlier in the export, when it is told of one", async () => {
    const limit = () => googleError(429, "Too many concurrent requests for user.", "rateLimitExceeded");
    // The newest in the mailbox, "a", is refused every time as well.
    mailbox((id) => (id === "c" || id === "a" ? limit() : mail(id)));
    const told = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true, served: "f" });
    assert.deepEqual([told.skipped.map((m) => m.id), told.pendingIds], [["c"], null]);
    // Which messages there are did not have to be asked.
    assert.deepEqual([gets().filter((id) => id !== "c"), lists()], [["f", "f", "f", "f"], 0]);

    // When that one is not served now, Gmail is not serving: nobody is left out.
    mailbox((id) => (id === "c" || id === "f" ? limit() : mail(id)));
    await assert.rejects(
      exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true, served: "f" }),
      isPassingFailure
    );
    assert.deepEqual(gets().filter((id) => id !== "c"), ["f"]);

    // It has been deleted since: that says nothing, and the newest are asked.
    mailbox((id) =>
      id === "c" ? limit() : id === "f" ? googleError(404, "Requested entity was not found.", "notFound") : mail(id)
    );
    const gone = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true, served: "f" });
    assert.deepEqual(gone.skipped.map((m) => m.id), ["c"]);
    // The message itself is no message to compare it with.
    mailbox((id) => (id === "c" ? limit() : mail(id)));
    const same = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true, served: "c" });
    assert.deepEqual([same.skipped.map((m) => m.id), gets().filter((id) => id !== "c")], [["c"], ["a", "a", "a", "a"]]);
  });

  it("gets past it when the newest message in the mailbox is refused every time as well", async () => {
    // With nothing known to have been served, more than one of the newest is
    // asked: the export used to end at this message every time it was carried on.
    const limit = () => googleError(429, "Too many concurrent requests for user.", "rateLimitExceeded");
    mailbox((id) => (id === "c" || id === "a" ? limit() : mail(id)));
    const page = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true });
    assert.deepEqual([page.skipped.map((m) => m.id), page.pendingIds], [["c"], null]);
    assert.deepEqual(gets().filter((id) => id !== "c"), ["a", "b", "a", "b", "a", "b", "a", "b"]);
    // And at the start of an export, where the three newest are all refused.
    mailbox((id) => (["a", "b", "c"].includes(id) ? limit() : mail(id)));
    const start = await exportMailboxPage(tenant, "alice@example.com", { impatient: true });
    assert.deepEqual(
      [start.messages.map((m) => m.id), start.skipped.map((m) => m.id).sort(), start.pendingIds],
      [["d", "e", "f"], ["a", "b", "c"], null]
    );
  });

  it("leaves out nothing for a limit on everything that lets a call through now and then", async () => {
    // Gmail refuses most of what it is asked: "c" through all the tries of
    // two requests for it, any other message through its first try.
    const limit = () => googleError(429, "Too many concurrent requests for user.", "rateLimitExceeded");
    let asked: Record<string, number> = {};
    const leaky = () =>
      mailbox((id) => {
        asked[id] = (asked[id] ?? 0) + 1;
        return asked[id] <= (id === "c" ? 2 * TRIES : 1) ? limit() : mail(id);
      });
    // The operator has waited and carries on. A message that was served
    // before is asked for a single time, and is not served now: this is the
    // limit still.
    leaky();
    await assert.rejects(
      exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true, served: "a" }),
      isPassingFailure
    );
    assert.deepEqual(asked, { c: TRIES, a: 1 });
    // The next time round both are served, and "c" is in the export.
    const rest = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true, served: "a" });
    assert.deepEqual([rest.messages.map((m) => m.id), rest.skipped, rest.pendingIds], [["c"], [], null]);

    // With none known to have been served, three of the newest are asked,
    // once each: none of them served is the limit, too.
    asked = {};
    leaky();
    await assert.rejects(
      exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true }),
      isPassingFailure
    );
    assert.deepEqual(asked, { c: TRIES, a: 1, b: 1, d: 1 });
  });

  it("leaves out nothing for a fault on everything that lets a call through now and then", async () => {
    // The same with faults, and with nobody carrying on by hand: another
    // message used to be asked until it was served, and twice of that left
    // "c" out of the backup.
    const fault = () => googleError(503, "Backend Error", "backendError");
    const asked: Record<string, number> = {};
    mailbox((id) => {
      asked[id] = (asked[id] ?? 0) + 1;
      return asked[id] <= (id === "c" ? 2 * TRIES : 1) ? fault() : mail(id);
    });
    await assert.rejects(exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], served: "a" }), isPassingFailure);
    assert.deepEqual(asked, { c: TRIES, a: 1 });
    const rest = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], served: "a" });
    assert.deepEqual([rest.messages.map((m) => m.id), rest.skipped, rest.pendingIds], [["c"], [], null]);
  });

  it("asks for another message whole, as it asks for the one that fails", async () => {
    // Something smaller may be answered where a message is not: under a
    // limit by how much is read, that left out messages with nothing wrong.
    const limit = () => googleError(429, "Too many concurrent requests for user.", "rateLimitExceeded");
    google.reset((call) => {
      const path = call.url.pathname;
      if (path === LIST) return json({ messages: ["a", "b", "c"].map((id) => ({ id })) });
      if (path === "/gmail/v1/users/me/labels") return json({ labels: [] });
      if (!path.startsWith(`${LIST}/`)) return undefined;
      const whole = call.url.searchParams.get("format") === "raw" && !call.url.searchParams.get("fields");
      return whole ? limit() : mail(path.split("/").pop()!);
    });
    await assert.rejects(
      exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true, served: "a" }),
      isPassingFailure
    );
    await assert.rejects(exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true }), isPassingFailure);
    const others = google.calls.filter((c) => c.url.pathname.startsWith(`${LIST}/`) && !c.url.pathname.endsWith("/c"));
    assert.ok(others.length > 0);
    assert.ok(others.every((c) => c.url.searchParams.get("format") === "raw" && !c.url.searchParams.get("fields")));
  });

  it("asks which messages there are as it asks for anything, also when the operator carries on", async () => {
    // The list fails once and is asked for again: a look at another message
    // is a single try, finding out what to look at is not.
    const limit = () => googleError(429, "Too many concurrent requests for user.", "rateLimitExceeded");
    let listed = 0;
    google.reset((call) => {
      const path = call.url.pathname;
      if (path === LIST) return ++listed % 2 === 1 ? limit() : json({ messages: ["a", "b", "c"].map((id) => ({ id })) });
      if (path === "/gmail/v1/users/me/labels") return json({ labels: [] });
      if (!path.startsWith(`${LIST}/`)) return undefined;
      return path.endsWith("/c") ? limit() : mail(path.split("/").pop()!);
    });
    const page = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"], impatient: true });
    assert.deepEqual([page.skipped.map((m) => m.id), listed], [["c"], 2 * ROUNDS]);
  });

  it("leaves out messages Gmail can't serve, however many are together, and gets the others", async () => {
    const lost = new Set(["c", "d", "e"]);
    mailbox((id) => (lost.has(id) ? networkError("ECONNRESET") : mail(id)));
    const page = await exportMailboxPage(tenant, "alice@example.com");
    assert.deepEqual(page.messages.map((m) => m.id), ["a", "b", "f"]);
    assert.deepEqual([page.skipped.map((s) => s.id).sort(), page.pendingIds], [["c", "d", "e"], null]);
    // Each was tried through all its tries, four times running, and a message
    // that was served in this request was asked for in between: none of the
    // lost ones, and without a look at which messages there are.
    const tries = 3;
    const count = (id: string) => gets().filter((got) => got === id).length;
    assert.deepEqual([count("c"), count("d"), count("e")], [ROUNDS * tries, ROUNDS * tries, ROUNDS * tries]);
    assert.deepEqual([count("a") + count("b") - 2, lists()], [3 * ROUNDS, 1]);
    // Also when nothing else is left to go by: other messages are asked for.
    mailbox((id) => (lost.has(id) ? networkError("ECONNRESET") : mail(id)));
    const alone = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"] });
    assert.deepEqual([alone.skipped.map((s) => s.id), alone.pendingIds], [["c"], null]);
    assert.deepEqual([gets().filter((id) => id !== "c"), lists()], [["a", "a", "a", "a"], ROUNDS]);
  });

  it("leaves a look at another message as soon as its answer has begun", async () => {
    // The other message is asked for whole, and may be tens of megabytes:
    // none of it is read once Gmail has begun to serve it.
    let left = 0;
    let read = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (c) => {
            read++;
            c.enqueue(new TextEncoder().encode('{"id":"a","raw":"'));
          },
          cancel: () => void left++,
        }, { highWaterMark: 0 }),
        { headers: { "content-type": "application/json" } }
      );
    mailbox((id) => (id === "c" ? networkError("ECONNRESET") : endless()));
    const page = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"] });
    assert.deepEqual([page.skipped.map((m) => m.id), left, read], [["c"], ROUNDS, 0]);
  });

  it("reads a refusal the same whether the answer is read as it comes or all at once", async () => {
    // A message is read as it comes in, the list of messages all at once.
    // The same answer to either has to come to the same thing: what Google
    // said, and what that means for the export.
    const html = () => new Response("<html><body>Bad gateway</body></html>", { status: 502, headers: { "content-type": "text/html" } });
    const answers: Array<[string, () => Response]> = [
      ["a limit, by status", () => googleError(429, "Rate Limit Exceeded", "rateLimitExceeded")],
      ["a limit, by reason", () => googleError(403, "User Rate Limit Exceeded.", "userRateLimitExceeded")],
      ["an allowance used up", () => googleError(403, "Daily Limit Exceeded", "dailyLimitExceeded")],
      ["no access", () => googleError(403, "Delegation denied for alice@example.com", "forbidden")],
      ["not signed in", () => googleError(401, "Invalid Credentials", "authError")],
      ["no mailbox", () => googleError(400, "Mail service not enabled", "failedPrecondition")],
      ["no such message", () => googleError(404, "Requested entity was not found.", "notFound")],
      ["a fault", () => googleError(503, "Backend Error", "backendError")],
      ["a fault with no words", () => new Response("", { status: 500 })],
      ["a proxy's page", html],
    ];
    const tell = (e: unknown) => ({
      status: httpStatusOf(e),
      message: e instanceof Error ? e.message : String(e),
      judged: judgeFailure(e),
      limit: isQuotaRefusal(e),
      info: googleErrorInfo(e),
    });
    for (const [name, answer] of answers) {
      // All at once: the list.
      google.reset((call) => (call.url.pathname === LIST ? answer() : undefined));
      const usual = tell(await exportMailboxPage(tenant, "alice@example.com").then(() => assert.fail(name), (e: unknown) => e));
      // As it comes: the message. A limit is waited out here, so that it is
      // judged; the other messages are served.
      mailbox((id) => (id === "c" ? answer() : mail(id)));
      const outcome = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"] }).then(
        (page) => ({ skipped: page.skipped }),
        (e: unknown) => ({ thrown: tell(e) })
      );
      if ("thrown" in outcome) assert.deepEqual(outcome.thrown, usual, name);
      else assert.deepEqual(outcome.skipped, [{ id: "c", error: usual.message }], name);
      // Which of the two it is: left out by name when it is the message's
      // own, and the export's answer when it is about more than that.
      const own = usual.judged.about === "item" || (usual.judged.about === "moment" && !usual.limit);
      assert.equal("skipped" in outcome, own, name);
    }
  });

  it("asks again for a message whose answer was cut short on the way", async () => {
    // Served, by its status, with half of what it should hold. That used to
    // count against the message at once: left out of the backup, by name.
    const half = () => new Response('{"id":"c","raw":"UmF3UmF3', { headers: { "content-type": "application/json" } });
    let cut = 1;
    mailbox((id) => (id === "c" && cut-- > 0 ? half() : mail(id)));
    const once = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"] });
    assert.deepEqual([once.messages.map((m) => m.id), once.skipped, gets()], [["c"], [], ["c", "c"]]);
    // Every time, while Gmail goes on serving other messages: then it is this
    // one, and it is named with what happened to it.
    mailbox((id) => (id === "c" ? half() : mail(id)));
    const always = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: ["c"] });
    assert.deepEqual(
      [always.messages, always.skipped, gets().filter((id) => id === "c").length],
      [[], [{ id: "c", error: "Google's answer was cut short on the way." }], ROUNDS * 3]
    );
  });

  it("names no message for a fault that lets a call through now and then", async () => {
    // Calls fail nine times in ten, whichever message they are for. Twice
    // running, with another message asked until it answered, left out about
    // one in twelve that had nothing wrong with them.
    let seed = 7;
    const roll = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const ids = Array.from({ length: 25 }, (_, i) => `m${i}`);
    google.reset((call) => {
      const path = call.url.pathname;
      if (path === "/gmail/v1/users/me/labels") return json({ labels: [] });
      if (path === LIST) return json({ messages: ids.map((id) => ({ id })) });
      if (!path.startsWith(`${LIST}/`)) return undefined;
      return roll() < 0.9 ? googleError(503, "Backend Error", "backendError") : mail(path.split("/").pop()!);
    });
    const got = new Set<string>();
    const named: string[] = [];
    let pending: string[] | undefined;
    let served: string | undefined;
    // As the page does it: what is pending is asked for until nothing is.
    for (let request = 0; request < 400 && (pending === undefined || pending.length > 0); request++) {
      const page = await exportMailboxPage(tenant, "alice@example.com", { pendingIds: pending ?? ids, served }).catch(
        (e: unknown) => {
          assert.ok(isPassingFailure(e));
          return null;
        }
      );
      if (!page) continue;
      for (const m of page.messages) got.add(m.id);
      named.push(...page.skipped.map((m) => m.id));
      served = page.messages.at(-1)?.id ?? served;
      pending = page.pendingIds ?? [];
    }
    assert.deepEqual([named, got.size], [[], ids.length]);
  });
});

describe("mailbox import", () => {
  const MESSAGES = "/gmail/v1/users/me/messages";

  it("reports a message that was stored without its labels", async () => {
    const bodies: unknown[] = [];
    google.reset((call) => {
      if (call.url.pathname !== MESSAGES || call.method !== "POST") return undefined;
      bodies.push(call.body);
      const labels = (call.body as { labelIds?: string[] }).labelIds;
      return labels ? googleError(400, "Invalid label: Label_9", "invalidArgument") : json({ id: "m1" });
    });
    const result = await importMessageBatch(tenant, "alice@example.com", [{ raw: "UmF3", labelIds: ["Label_9"] }]);
    assert.equal(result.inserted, 1);
    assert.deepEqual(result.insertedWithoutLabels, [0]);
    assert.equal(bodies.length, 2);
  });

  it("does not strip the labels to get past a rate limit", async () => {
    google.reset((call) => {
      if (call.url.pathname !== MESSAGES || call.method !== "POST") return undefined;
      return googleError(403, "Daily limit exceeded", "dailyLimitExceeded");
    });
    const result = await importMessageBatch(tenant, "alice@example.com", [{ raw: "UmF3", labelIds: ["INBOX"] }]);
    assert.equal(result.inserted, 0);
    assert.equal(result.failed, 0, "nothing is wrong with the message");
    assert.deepEqual(result.interrupted, { reason: "Daily limit exceeded", retry: false });
    assert.equal(result.insertedWithoutLabels, undefined);
    assert.equal(google.calls.filter((c) => c.method === "POST").length, 1, "no label-less second insert");
  });

  /** Ten messages, of which Google takes the first `accepted` and then does something else. */
  const importTen = async (accepted: number, then: (n: number) => Response) => {
    let n = 0;
    google.reset((call) => {
      if (call.url.pathname !== MESSAGES || call.method !== "POST") return undefined;
      return ++n <= accepted ? json({ id: `m${n}` }) : then(n);
    });
    const messages = Array.from({ length: 10 }, (_, i) => ({ raw: Buffer.from(`m${i}`).toString("base64url") }));
    return importMessageBatch(tenant, "alice@example.com", messages);
  };
  it("stops at a lost connection, and says which messages are settled", async () => {
    // Certainly never sent: everything after the first four goes again.
    const offline = await importTen(4, () => networkError("ENOTFOUND"));
    assert.deepEqual([offline.inserted, offline.failed, offline.interrupted?.retry], [4, 0, true]);
    assert.deepEqual(offline.insertedIndexes, [0, 1, 2, 3]);

    // Sent, and no answer: those few may be there, so they are not sent twice.
    const dropped = await importTen(4, () => networkError("ECONNRESET"));
    assert.equal(dropped.inserted, 4);
    assert.ok(dropped.failed >= 1 && dropped.failed <= 3, String(dropped.failed));
    assert.equal(dropped.failed, dropped.errors.length);
    assert.match(dropped.errors[0].message, /may have added it all the same/);
    assert.equal(dropped.interrupted?.retry, true);
  });

  it("risks one message, not three, on finding out whether Google is back", async () => {
    google.reset((call) => (call.url.pathname === MESSAGES ? networkError("ECONNRESET") : undefined));
    const messages = Array.from({ length: 10 }, () => ({ raw: "UmF3" }));
    const down = await importMessageBatch(tenant, "alice@example.com", messages, { probe: true });
    assert.deepEqual([down.inserted, down.failed, down.interrupted?.retry], [0, 1, true]);
    google.reset((call) => (call.url.pathname === MESSAGES ? json({ id: "m" }) : undefined));
    const back = await importMessageBatch(tenant, "alice@example.com", messages, { probe: true });
    assert.deepEqual([back.inserted, back.failed], [10, 0]);
  });

  it("knows a lost connection by its words when its code got lost too", async () => {
    google.reset((call) => {
      if (call.url.pathname !== MESSAGES) return undefined;
      throw new Error("request to https://gmail.googleapis.com/x failed, reason: read ECONNRESET");
    });
    const down = await importMessageBatch(tenant, "alice@example.com", [{ raw: "UmF3" }, { raw: "UmF3" }], { probe: true });
    assert.deepEqual([down.failed, down.interrupted?.retry], [1, true]);
  });

  it("stops when Google asks for a pause it does not take back, or has a fault", async () => {
    const faulty = await importTen(2, () => googleError(503, "Backend Error", "backendError"));
    assert.deepEqual([faulty.inserted, faulty.interrupted?.retry], [2, true]);
    assert.ok(faulty.failed <= 3);
  });

  it("does not come back for an account that is refused, whatever the message", async () => {
    const refused = await importTen(0, () => googleError(400, "Mail service not enabled", "failedPrecondition"));
    assert.deepEqual([refused.inserted, refused.failed, refused.interrupted], [0, 0, { reason: "Mail service not enabled", retry: false }]);
    google.reset(() => undefined);
    google.tokenFailure = () => json({ error: "invalid_grant", error_description: "Invalid email or User ID" }, 400);
    const noSuchUser = await importMessageBatch(tenant, "nobody@example.com", [{ raw: "UmF3" }, { raw: "UmF3" }]);
    assert.deepEqual([noSuchUser.failed, noSuchUser.interrupted?.retry], [0, false]);
  });

  it("carries on past a message Google won't have", async () => {
    let n = 0;
    google.reset((call) =>
      call.url.pathname !== MESSAGES ? undefined : ++n === 2 ? googleError(400, "Invalid raw", "invalidArgument") : json({ id: "m" })
    );
    const result = await importMessageBatch(tenant, "alice@example.com", [{ raw: "UmF3" }, { raw: "UmF3" }, { raw: "UmF3" }, { raw: "UmF3" }]);
    assert.deepEqual([result.inserted, result.failed, result.interrupted], [3, 1, undefined]);
  });

  it("uploads a large message as the mail itself, byte for byte", async () => {
    google.reset((call) => (call.url.pathname === `/upload${MESSAGES}` ? json({ id: "m1" }) : undefined));
    const mail = Buffer.alloc(5 * 1024 * 1024, "Subject: caf\u00e9\r\n\r\nbody \xff\x00 ", "latin1");
    // The stand-in is installed as `window`, and where there is one Google's
    // library builds uploads the way a browser would. The server has none.
    const result = await withoutWindow(() =>
      importMessageBatch(tenant, "alice@example.com", [{ raw: mail.toString("base64url"), labelIds: ["INBOX"] }])
    );
    assert.deepEqual([result.inserted, result.failed], [1, 0]);
    const [call] = google.calls;
    assert.equal(call.url.searchParams.get("uploadType"), "multipart");
    assert.equal(call.url.searchParams.get("internalDateSource"), "dateHeader");
    const sent = String(call.body);
    assert.match(sent.slice(0, 400), /"labelIds":\["INBOX"\]/);
    assert.match(sent.slice(0, 400), /content-type: message\/rfc822/i);
    assert.ok(Buffer.from(sent, "latin1").includes(mail), "the message arrives unchanged");
  });

  it("says which labels could not be created", async () => {
    google.reset((call) => {
      const path = call.url.pathname;
      if (path !== "/gmail/v1/users/me/labels") return undefined;
      if (call.method === "GET") return json({ labels: [{ id: "Label_1", name: "Projects", type: "user" }] });
      const name = (call.body as { name: string }).name;
      return name === "Broken"
        ? googleError(400, "Invalid label name", "invalidArgument")
        : json({ id: "Label_new", name });
    });
    const result = await resolveImportLabels(tenant, "alice@example.com", [
      { id: "Label_a", name: "projects", type: "user" },
      { id: "Label_b", name: "Fresh", type: "user" },
      { id: "Label_c", name: "Broken", type: "user" },
      { id: "Label_d", name: "", type: "user" },
      { id: "INBOX", name: "INBOX", type: "system" },
    ]);
    assert.deepEqual(result.map, { Label_a: "Label_1", Label_b: "Label_new", INBOX: "INBOX" });
    assert.equal(result.unmappedCount, 2);
    assert.deepEqual(result.unmapped.map((u) => u.id).sort(), ["Label_c", "Label_d"]);
  });
});

describe("a call that gets no answer", () => {
  // The shapes Node's fetch gives a failed connection: "fetch failed", with
  // the real reason a level down.
  const failed = (code: string, reason: string) =>
    Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error(reason), { code }),
    });
  const dnsBlip = () => failed("EAI_AGAIN", "getaddrinfo EAI_AGAIN admin.googleapis.com");
  const reset = () => failed("ECONNRESET", "read ECONNRESET");
  const aliceLookup = (call: Call) =>
    call.method === "GET" && decodeURIComponent(call.url.pathname) === `${USERS_PATH}/alice@example.com`;

  it("is tried again, through the real client, and succeeds once the blip has passed", async () => {
    let tries = 0;
    google.reset((call) => {
      if (!aliceLookup(call)) return undefined;
      if (++tries === 1) throw dnsBlip();
      return json({ id: "2", primaryEmail: "alice@example.com", name: { fullName: "Alice" } });
    });
    const user = await getUser(tenant, "alice@example.com");
    assert.equal(user.primaryEmail, "alice@example.com");
    assert.equal(tries, 2);
  });

  it("is given up on after three tries, so being offline is said quickly", async () => {
    let tries = 0;
    google.reset((call) => {
      if (!aliceLookup(call)) return undefined;
      tries++;
      throw dnsBlip();
    });
    const started = Date.now();
    await assert.rejects(getUser(tenant, "alice@example.com"), /fetch failed/);
    assert.equal(tries, 3);
    assert.ok(Date.now() - started < 4000, "not the long back-off kept for 'slow down'");
  });

  it("re-sends a write only when nothing can have been sent", async () => {
    const count = async (make: () => Error, retryServerErrors: boolean) => {
      let tries = 0;
      await assert.rejects(
        withGoogleRetry(
          async () => {
            tries++;
            throw make();
          },
          { retryServerErrors }
        )
      );
      return tries;
    };
    // A connection that dropped part-way may have delivered the request.
    assert.equal(await count(reset, false), 1, "a write is not repeated after a reset");
    assert.equal(await count(reset, true), 3, "a read is");
    // The name never resolved: nothing left this machine.
    assert.equal(await count(dnsBlip, false), 3, "safe to send again, even a write");
    // An error of our own making is not a connection problem.
    assert.equal(await count(() => new Error("userEmail must be a valid email address"), true), 1);
  });
});

describe("isAlreadyExistsError", () => {
  const err = (status: number, message: string) =>
    Object.assign(new Error(message), { response: { status, data: { error: { message } } } });

  it("trusts a 409, and a 400 that says duplicate", () => {
    assert.equal(isAlreadyExistsError(err(409, "Conflict")), true);
    assert.equal(isAlreadyExistsError(err(400, "Duplicate forwarding address")), true);
  });

  it("does not take a server error or a refusal that mentions it for success", () => {
    assert.equal(isAlreadyExistsError(err(500, "Backend error: entity already exists?")), false);
    assert.equal(isAlreadyExistsError(err(403, "Label already exists but you may not use it")), false);
    assert.equal(isAlreadyExistsError(new Error("already exists")), false);
  });
});
