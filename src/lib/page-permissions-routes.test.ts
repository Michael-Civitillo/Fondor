/**
 * The map of what each page needs (page-permissions.ts), held against what
 * the pages really do.
 *
 * The map is written by hand, and a wrong line in it shows in one of two
 * ways: a page that works says it won't, or one that won't says nothing. So
 * for every permission in turn this takes it away, does what each page does
 * by calling its own API routes, and compares what happened with what the
 * page would have said. The same for every Google API switched off in the
 * key's project, for an admin address that is not an administrator, and for a
 * tenant on the audits-only permissions.
 *
 * Google is the stand-in: the routes and everything under them are real.
 */
import "./test-support/isolated-env";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { GET as accounts } from "@/app/api/admin/accounts/route";
import { GET as activity } from "@/app/api/admin/activity/route";
import { POST as changeDomain } from "@/app/api/admin/change-domain/route";
import { GET as delegationLookup } from "@/app/api/admin/delegation-lookup/route";
import { GET as driveFolders } from "@/app/api/admin/drive-transfer/folders/route";
import { POST as driveTransfer } from "@/app/api/admin/drive-transfer/transfer/route";
import { GET as groups } from "@/app/api/admin/groups/route";
import { DELETE as removeMember, POST as addMember } from "@/app/api/admin/groups/members/route";
import { GET as licenses } from "@/app/api/admin/licenses/route";
import { GET as mailboxExport } from "@/app/api/admin/mailbox-export/route";
import { POST as mailboxImport } from "@/app/api/admin/mailbox-import/route";
import { POST as importLabels } from "@/app/api/admin/mailbox-import/labels/route";
import { GET as securityScan } from "@/app/api/admin/security-check/route";
import { GET as delegationChanges } from "@/app/api/admin/security-check/delegation/route";
import { POST as stopForwarding } from "@/app/api/admin/security-check/forwarding/route";
import { GET as sharingAudit } from "@/app/api/admin/sharing-audit/route";
import { GET as sharedDrives } from "@/app/api/admin/sharing-audit/shared-drives/route";
import { POST as applySignature } from "@/app/api/admin/signatures/route";
import { POST as previewSignature } from "@/app/api/admin/signatures/preview/route";
import { POST as createUser } from "@/app/api/admin/user/create/route";
import { POST as unsuspend } from "@/app/api/admin/user/unsuspend/route";
import { GET as users } from "@/app/api/admin/users/route";
import { POST as userAudit } from "@/app/api/ai/audit/route";
import { POST as shareCalendar } from "@/app/api/gws/calendar-delegation/route";
import { POST as transferCalendar } from "@/app/api/gws/calendar-transfer/route";
import { POST as addDelegate } from "@/app/api/gws/email-delegation/route";
import { POST as forwardMail } from "@/app/api/gws/email-transfer/route";
import { GET as offboardingPreflight } from "@/app/api/offboarding/preflight/route";
import { POST as offboardingStep } from "@/app/api/offboarding/step/route";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import { OPERATIONS } from "./bulk-operations";
import { PAGE_NEEDS, pageVerdict, type CheckFacts } from "./page-permissions";
import {
  AUDIT_SCOPES,
  DIRECTORY_USER_SCOPE,
  REQUIRED_APIS,
  REQUIRED_SCOPES,
  type PermissionSet,
} from "./required-scopes";
import type { Tenant } from "./tenant-types";
import { replaceTenantStore } from "./tenants-server";
import { ADMIN, googleError, installFakeGoogle, json, type Call } from "./test-support/fake-google";

const fake = installFakeGoogle();
const google = fake.google;
const BASE = "http://localhost:3000";
const ANN = "ann@example.com";
const BOB = "bob@example.com";
const TEAM = "team@example.com";

// ---------------------------------------------------------------------------
// A Google in which everything works, for whatever the pages below ask of it
// ---------------------------------------------------------------------------

const account = (email: string) => ({
  id: `id-${email}`,
  primaryEmail: email,
  name: { fullName: email, givenName: "A", familyName: "B" },
  emails: [{ address: email, primary: true }],
  isAdmin: email === ADMIN,
  isDelegatedAdmin: false,
  suspended: false,
  archived: false,
  isMailboxSetup: true,
  customerId: "C012345",
  orgUnitPath: "/",
});

/** The addresses that reach an account. A new account or a rename adds to them. */
let known = new Set<string>();

function working(call: Call): Response | undefined {
  const p = decodeURIComponent(call.url.pathname);
  const body = (call.body ?? {}) as Record<string, unknown>;
  const read = call.method === "GET";

  // Directory, data transfer, reports, licensing
  if (p.endsWith("/customer/my_customer/domains")) {
    return json({
      domains: ["example.com", "second.example"].map((domainName, i) => ({
        domainName, isPrimary: i === 0, verified: true,
      })),
    });
  }
  const user = /\/admin\/directory\/v1\/users(?:\/([^/]+))?(\/tokens|\/signOut)?/.exec(p);
  if (user) {
    if (user[2] === "/tokens") return json({ items: [] });
    if (user[2]) return new Response(null, { status: 204 });
    if (!user[1] && read) return json({ users: [ANN, BOB].map(account) });
    // The read-only directory permission does not stretch to changing anyone.
    if (!read && !call.scopes.includes(DIRECTORY_USER_SCOPE)) {
      return googleError(403, "Request had insufficient authentication scopes.", "insufficientPermissions");
    }
    if (typeof body.primaryEmail === "string") known.add(body.primaryEmail);
    if (!user[1]) return json({ ...account(ANN), ...body });
    if (!known.has(user[1])) return googleError(404, "Resource Not Found: userKey", "notFound");
    return json({ ...account(user[1]), ...(read ? {} : body) });
  }
  if (p.includes("/members")) return json(read ? { members: [] } : { email: ANN, role: "MEMBER" });
  if (p.endsWith("/admin/directory/v1/groups")) return json({ groups: [{ id: "g", email: TEAM, name: "Team" }] });
  if (p.endsWith("/datatransfer/v1/applications")) {
    return json({ applications: [{ id: "55656082996", name: "Drive and Docs" }] });
  }
  if (p.endsWith("/datatransfer/v1/transfers")) return json({ id: "transfer-1" });
  if (p.includes("/admin/reports/v1/activity/")) return json({ items: [] });
  if (p.startsWith("/apps/licensing/")) return json({ items: [] });

  // Mail
  if (p.endsWith("/settings/delegates")) return json(read ? { delegates: [] } : body);
  if (p.includes("/settings/forwardingAddresses")) {
    return json({ forwardingEmail: BOB, verificationStatus: "accepted" });
  }
  if (p.endsWith("/settings/autoForwarding")) {
    return json(read ? { enabled: true, emailAddress: BOB } : body);
  }
  if (p.endsWith("/settings/filters")) return json({ filter: [] });
  if (p.endsWith("/settings/vacation")) return json(body);
  if (p.includes("/settings/sendAs")) {
    const own = { sendAsEmail: ANN, isPrimary: true, isDefault: true, signature: "" };
    return json(/sendAs$/.test(p) ? { sendAs: [own] } : { ...own, ...body });
  }
  if (p.endsWith("/users/me/labels")) return json(read ? { labels: [] } : { id: "L1", ...body });
  if (p.endsWith("/users/me/messages")) return json(read ? { messages: [] } : { id: "m1" });
  if (p.endsWith("/users/me/profile")) return json({ emailAddress: ANN, messagesTotal: 0 });

  // Calendars and files
  if (p.includes("/calendar/v3/")) return json(read ? { items: [] } : { id: "rule", ...body });
  if (p.endsWith("/drive/v3/files")) return json({ files: [] });
  if (p.endsWith("/drive/v3/drives")) return json({ drives: [] });
  if (p.includes("/drive/v3/files/")) {
    return json({ id: "folder-1", name: "F", mimeType: "application/vnd.google-apps.folder", ownedByMe: true, owners: [{ emailAddress: ANN }], permissions: [] });
  }
  return undefined;
}

/** The API a request goes through, by its address. */
function apiOf(url: URL): string {
  if (url.pathname.startsWith("/apps/licensing/")) return "licensing.googleapis.com";
  if (url.pathname.startsWith("/calendar/")) return "calendar-json.googleapis.com";
  if (url.pathname.startsWith("/drive/")) return "drive.googleapis.com";
  if (url.pathname.includes("/gmail/")) return "gmail.googleapis.com";
  return "admin.googleapis.com";
}

// ---------------------------------------------------------------------------
// What each page does
// ---------------------------------------------------------------------------

let cookie = "";
let tenant: Tenant;
type Handler = (request: NextRequest) => Promise<Response>;

const send = (handler: Handler, method: string, where: string, body?: unknown) =>
  handler(
    new NextRequest(`${BASE}${where}`, {
      method,
      headers: { origin: BASE, cookie, "x-tenant-id": tenant.id, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  );
/** Whether the page gets what it asked for. */
const works = async (response: Promise<Response>) => (await response).status < 400;
const get = (handler: Handler, query = "") => works(send(handler, "GET", `/api/x${query}`));
const post = (handler: Handler, body: unknown) => works(send(handler, "POST", "/api/x", body));
const step = (name: string, extra = {}) =>
  post(offboardingStep, { step: name, user: ANN, confirm: ANN, successor: BOB, confirmExternal: BOB, ...extra });

interface Doing {
  /** What the page is no use without. */
  main?: Record<string, () => Promise<boolean>>;
  /** What it can do without, under the name the map has for that part. */
  parts?: Record<string, () => Promise<boolean>>;
}

/** Hand something to an inside address without the confirmation an outside one takes. */
const INSIDE = "Telling your own addresses from outside ones (until then, every address counts as outside)";

let auditReport: Promise<string[]> | null = null;
/** The sections User Audit could not read, from one report. */
const unreadSections = () =>
  (auditReport ??= send(userAudit, "POST", "/api/x", { user: ANN }).then(async (res) => {
    const data = await res.json();
    assert.equal(res.status, 200, `User Audit: ${JSON.stringify(data).slice(0, 300)}`);
    return data.data.unavailable.map((u: { section: string }) => u.section);
  }));
const reads = (...sections: string[]) => async () => {
  const unread = await unreadSections();
  return !sections.some((s) => unread.includes(s));
};

const PAGES: Record<string, Doing> = {
  "/email-delegation": {
    main: { "add a delegate": () => post(addDelegate, { user: ANN, delegate: BOB }) },
    parts: {
      "Spotting and re-enabling a suspended account": () => post(unsuspend, { user: ANN, confirm: ANN }),
    },
  },
  "/delegation-lookup": {
    main: {
      "find mailboxes": async () => {
        const res = await send(delegationLookup, "GET", `/api/x?delegate=${BOB}`);
        // A mailbox that couldn't be read is listed, not an error.
        return res.status < 400 && (await res.json()).data.unscanned.length === 0;
      },
    },
  },
  "/calendar-delegation": {
    main: { "share a calendar": () => post(shareCalendar, { calendarId: ANN, delegateEmail: BOB, role: "writer" }) },
    parts: { [INSIDE]: () => post(shareCalendar, { calendarId: ANN, delegateEmail: BOB, role: "owner", confirm: BOB }) },
  },
  "/groups": {
    main: {
      "list groups": () => get(groups),
      "add a member": () => post(addMember, { group: TEAM, member: BOB, confirmExternal: BOB }),
    },
    parts: { [INSIDE]: () => post(addMember, { group: TEAM, member: BOB }) },
  },
  "/signatures": {
    main: {
      "list accounts": () => get(accounts),
      "preview": () => post(previewSignature, { user: ANN, template: "<p>{{name}}</p>" }),
      "apply": () => post(applySignature, { user: ANN, confirm: ANN, template: "<p>{{name}}</p>" }),
    },
  },
  "/email-transfer": {
    main: { "forward mail": () => post(forwardMail, { sourceUser: ANN, targetUser: BOB, confirmExternal: BOB }) },
    parts: { [INSIDE]: () => post(forwardMail, { sourceUser: ANN, targetUser: BOB }) },
  },
  "/calendar-transfer": {
    main: {
      "hand a calendar over": () =>
        post(transferCalendar, { sourceUser: ANN, targetUser: BOB, calendarId: ANN, confirmExternal: BOB }),
    },
    parts: { [INSIDE]: () => post(transferCalendar, { sourceUser: ANN, targetUser: BOB, calendarId: ANN }) },
  },
  "/drive-transfer": {
    main: {
      "list folders": () => get(driveFolders, `?user=${ANN}`),
      "transfer": async () => {
        const res = await send(driveTransfer, "POST", "/api/x", { fromUser: ANN, toUser: BOB, confirm: BOB, folderIds: ["folder-1"] });
        // What could not be done is in the answer, not an error.
        if (res.status >= 400) return false;
        const { errors, unopened, stalled } = (await res.json()).data;
        return errors.length === 0 && unopened.length === 0 && !stalled;
      },
    },
  },
  "/new-user": {
    main: {
      "create": () =>
        post(createUser, { givenName: "A", familyName: "B", primaryEmail: "new@example.com", confirm: "new@example.com" }),
    },
    parts: {
      "Adding the new account to groups": () => post(addMember, { group: TEAM, member: BOB, confirmExternal: BOB }),
    },
  },
  "/licenses": {
    main: { "list accounts": () => get(accounts), "list licences": () => get(licenses, "?product=Google-Apps") },
  },
  "/domain-change": {
    main: { "change": () => post(changeDomain, { currentEmail: ANN, confirm: ANN, newDomain: "second.example" }) },
  },
  "/offboarding": {
    main: { "look the leaver up": () => get(offboardingPreflight, `?user=${ANN}`), "change the password": () => step("password"), "suspend": () => step("suspend") },
    parts: {
      "Mail forwarding": () => step("forward"),
      "The out-of-office reply": () => step("vacation", { vacationMessage: "Gone" }),
      "Calendar hand-over": () => step("calendar"),
      "Removing group memberships": () => step("groups"),
      "Drive ownership transfer": () => step("drive"),
    },
  },
  "/bulk": {
    parts: {
      // With the rows' own request bodies: a run asks nothing about an
      // address that looks like an outside one, it refuses the row.
      "Suspending and re-enabling accounts": async () =>
        (await post(offboardingStep, OPERATIONS.suspend.toBody([ANN]))) &&
        (await post(unsuspend, OPERATIONS.unsuspend.toBody([ANN]))),
      "Adding and removing mail delegates": () => post(addDelegate, OPERATIONS.delegation_add.toBody([ANN, BOB])),
      "Setting up mail forwarding": () => post(forwardMail, OPERATIONS.set_forwarding.toBody([ANN, BOB])),
      "Sharing calendars": () => post(shareCalendar, OPERATIONS.calendar_share.toBody([ANN, BOB, "reader"])),
      "Adding group members": () => post(addMember, OPERATIONS.group_add.toBody([TEAM, BOB, "MEMBER"])),
      "Removing group members": () =>
        works(send(removeMember, "DELETE", "/api/x", OPERATIONS.group_remove.toBody([TEAM, BOB]))),
    },
  },
  "/mailbox-export": { main: { "export": () => get(mailboxExport, `?user=${ANN}`) } },
  "/mailbox-import": {
    main: {
      "labels": () => post(importLabels, { user: ANN, confirm: ANN, labels: [{ id: "L9", name: "Work", type: "user" }] }),
      "messages": async () => {
        const raw = Buffer.from("Subject: x\r\n\r\nx").toString("base64url");
        const res = await send(mailboxImport, "POST", "/api/x", { user: ANN, confirm: ANN, messages: [{ raw }] });
        // A message that couldn't be stored is counted, not an error.
        return res.status < 400 && (await res.json()).data.inserted === 1;
      },
    },
  },
  "/security-check": {
    main: { "scan": () => get(securityScan) },
    parts: {
      "The mail forwarding checks": async () => {
        const res = await send(securityScan, "GET", "/api/x");
        // An account whose settings couldn't be read is listed, not an error.
        return res.status < 400 && (await res.json()).data.mailboxErrors.length === 0;
      },
      "The domain-wide delegation check": () => get(delegationChanges),
      "Turning off forwarding from the results": () =>
        post(stopForwarding, { user: ANN, confirm: ANN, kind: "auto-forward", target: BOB }),
    },
  },
  "/sharing-audit": {
    main: { "list accounts": () => get(users), "read files": () => get(sharingAudit, `?user=${ANN}`) },
    parts: { "Shared drives, and removing sharing from the results": () => get(sharedDrives) },
  },
  "/audit": {
    parts: {
      "Mail delegates, forwarding and labels": reads("Email delegates", "Email forwarding", "Mailbox labels"),
      "Calendar sharing": reads("Calendar sharing"),
      "Recent sign-ins": reads("Recent sign-ins"),
      "Group memberships": reads("Group memberships"),
    },
  },
  "/activity-reports": { main: { "list activity": () => get(activity, "?app=login") } },
};

// ---------------------------------------------------------------------------
// The comparison
// ---------------------------------------------------------------------------

let made = 0;
let realFetch: typeof fetch;

before(async () => {
  cookie = `${SESSION_COOKIE_NAME}=${await createSessionToken()}`;
  // User Audit has a model write its report. This stands in for the model.
  realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    json({
      candidates: [{ content: { role: "model", parts: [{ text: "Report." }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    })) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

/** A tenant with a key file of its own, so nothing learned under another one is at hand. */
async function freshTenant(permissionSet?: PermissionSet): Promise<void> {
  const base = fake.tenant();
  const credentialsFile = path.join(path.dirname(base.credentialsFile), `key-${++made}.json`);
  fs.copyFileSync(base.credentialsFile, credentialsFile);
  tenant = { ...base, id: `t-${made}`, credentialsFile, geminiApiKey: "test", ...(permissionSet ? { permissionSet } : {}) };
  auditReport = null;
  known = new Set([ADMIN, ANN, BOB]);
  await replaceTenantStore([tenant], tenant.id);
}

/** Every page whose own words don't match what it can do, one line each. */
async function disagreements(set: PermissionSet, facts: CheckFacts): Promise<string[]> {
  const wrong: string[] = [];
  for (const [page, does] of Object.entries(PAGES)) {
    const verdict = pageVerdict(page, set, facts);
    const saysAll = (verdict?.page ?? []).some((n) => !n.part);
    const failed: string[] = [];
    for (const [what, run] of Object.entries(does.main ?? {})) {
      if (!(await run())) failed.push(what);
    }
    if (saysAll && failed.length === 0) wrong.push(`${page} says it will not work, and it does`);
    if (!saysAll && failed.length > 0) wrong.push(`${page} says nothing, and can't ${failed.join(", ")}`);
    // With the page out altogether, its parts are beside the point.
    if (saysAll || failed.length > 0) continue;
    const saysPart = new Set([...(verdict?.page ?? []), ...(verdict?.parts ?? [])].map((n) => n.part));
    for (const [part, run] of Object.entries(does.parts ?? {})) {
      const ok = await run();
      if (ok && saysPart.has(part)) wrong.push(`${page}: says "${part}" will not work, and it does`);
      if (!ok && !saysPart.has(part)) wrong.push(`${page}: says nothing about "${part}", and it fails`);
    }
  }
  return wrong;
}

describe("the page map against the pages", () => {
  it("covers every page on the map, and every part of each by name", () => {
    assert.deepEqual(Object.keys(PAGES).sort(), Object.keys(PAGE_NEEDS).sort());
    for (const [page, { needs }] of Object.entries(PAGE_NEEDS)) {
      const named = [...new Set(needs.flatMap((n) => (n.part ? [n.part] : [])))].sort();
      assert.deepEqual(Object.keys(PAGES[page].parts ?? {}).sort(), named, page);
      assert.equal(needs.some((n) => !n.part), Object.keys(PAGES[page].main ?? {}).length > 0, page);
    }
  });

  it("agrees that everything works when nothing is taken away", async () => {
    google.reset(working);
    await freshTenant();
    assert.deepEqual(await disagreements("full", { missing: [] }), []);
  });

  for (const { scope, label } of REQUIRED_SCOPES) {
    it(`agrees without the permission "${label}"`, async () => {
      google.reset(working);
      google.unauthorizedScopes.add(scope);
      await freshTenant();
      assert.deepEqual(await disagreements("full", { missing: [scope] }), []);
    });
  }

  for (const { id, name } of REQUIRED_APIS) {
    it(`agrees with the ${name} switched off`, async () => {
      google.reset((call) =>
        apiOf(call.url) === id
          ? googleError(403, `${name} has not been used in project 1 before or it is disabled.`, "accessNotConfigured")
          : working(call)
      );
      await freshTenant();
      assert.deepEqual(await disagreements("full", { missing: [], apisOff: [id] }), []);
    });
  }

  it("agrees when the admin address is not an administrator", async () => {
    google.reset((call) =>
      ["admin.googleapis.com", "licensing.googleapis.com"].includes(apiOf(call.url))
        ? googleError(403, "Not Authorized to access this resource/api", "forbidden")
        : working(call)
    );
    await freshTenant();
    assert.deepEqual(await disagreements("full", { missing: [], adminRefused: true }), []);
  });

  it("agrees for a tenant on the audits-only permissions", async () => {
    google.reset(working);
    const allowed = new Set(AUDIT_SCOPES.map((s) => s.scope));
    google.unauthorizedScopes = new Proxy(new Set<string>(), {
      get: (target, prop) =>
        prop === "has" ? (scope: string) => !allowed.has(scope) : Reflect.get(target, prop),
    });
    await freshTenant("audit");
    assert.deepEqual(await disagreements("audit", { missing: [] }), []);
  });
});
