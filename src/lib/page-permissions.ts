import type { ConnectionHealth } from "./connection-health";
import {
  apiForScope,
  AUDIT_SCOPES,
  DIRECTORY_USER_SCOPE,
  REQUIRED_APIS,
  REQUIRED_SCOPES,
  scopeForSet,
  type PermissionSet,
} from "./required-scopes";

/**
 * Which Google permissions each page needs, so a page can say "this will not
 * work, and here is why" before the admin fills in a form, instead of
 * answering with Google's error after they press the button.
 *
 * The lists follow the code: each entry is the set of scopes the page's API
 * routes request (admin-sdk.ts and the routes under app/api). A token is
 * issued for a set of scopes as a unit, so a page needs every scope in a set
 * its routes ask for together, even one it never exercises.
 *
 * A page also uses permissions it can do without, and those must not be
 * listed as if the page needed them: "will not work" above a page that works
 * is worse than saying nothing. page-permissions-routes.test.ts holds this
 * map to that, by taking one permission away at a time, running what the page
 * runs, and comparing what happens with what this says.
 *
 * No imports that run beyond the scope list: both server and browser code
 * use it.
 */

const AUTH = "https://www.googleapis.com/auth/";
const S = {
  USER: DIRECTORY_USER_SCOPE,
  USER_SECURITY: `${AUTH}admin.directory.user.security`,
  DOMAINS: `${AUTH}admin.directory.domain.readonly`,
  GROUPS: `${AUTH}admin.directory.group`,
  LICENSING: `${AUTH}apps.licensing`,
  REPORTS: `${AUTH}admin.reports.audit.readonly`,
  TRANSFER: `${AUTH}admin.datatransfer`,
  DRIVE_READ: `${AUTH}drive.metadata.readonly`,
  DRIVE: `${AUTH}drive`,
  MAIL_SHARING: `${AUTH}gmail.settings.sharing`,
  MAIL_SETTINGS: `${AUTH}gmail.settings.basic`,
  MAIL_READ: `${AUTH}gmail.readonly`,
  MAIL_INSERT: `${AUTH}gmail.insert`,
  MAIL_LABELS: `${AUTH}gmail.labels`,
  CALENDAR: `${AUTH}calendar`,
} as const;

/** The three scopes every directory call asks for together. */
const DIRECTORY = [S.USER, S.USER_SECURITY, S.DOMAINS];
const MAIL_DELEGATION = [S.MAIL_SHARING, S.MAIL_SETTINGS];

export interface Need {
  /** Every one of these is needed, whether asked for together or in turn. */
  scopes: readonly string[];
  /**
   * The part of the page that needs these. Left out when the page is no use
   * at all without them.
   */
  part?: string;
  /**
   * True when the page changes users through the directory. A tenant on the
   * audits-only set has the read-only directory permission, which satisfies
   * a page that lists accounts and not one that edits them.
   */
  changesDirectory?: boolean;
}

export interface PageNeeds {
  title: string;
  needs: readonly Need[];
}

/**
 * Pages that hand something to another address look its domain up first.
 * When they can't, they carry on and treat every address as an outside one,
 * with the extra confirmation that takes. So the directory is a part here.
 */
const TELLING_INSIDE_FROM_OUTSIDE: Need = {
  scopes: DIRECTORY,
  part: "Telling your own addresses from outside ones (until then, every address counts as outside)",
};

export const PAGE_NEEDS: Readonly<Record<string, PageNeeds>> = {
  "/email-delegation": {
    title: "Email Delegation",
    needs: [
      { scopes: MAIL_DELEGATION },
      {
        scopes: DIRECTORY,
        changesDirectory: true,
        part: "Spotting and re-enabling a suspended account",
      },
    ],
  },
  "/delegation-lookup": {
    title: "Delegate Lookup",
    needs: [{ scopes: DIRECTORY }, { scopes: MAIL_DELEGATION }],
  },
  "/calendar-delegation": {
    title: "Calendar Delegation",
    needs: [{ scopes: [S.CALENDAR] }, TELLING_INSIDE_FROM_OUTSIDE],
  },
  "/groups": {
    title: "Groups",
    needs: [{ scopes: [S.GROUPS] }, TELLING_INSIDE_FROM_OUTSIDE],
  },
  "/signatures": {
    title: "Email Signatures",
    needs: [{ scopes: DIRECTORY }, { scopes: [S.MAIL_SETTINGS] }],
  },
  "/email-transfer": {
    title: "Email Transfer",
    needs: [{ scopes: MAIL_DELEGATION }, TELLING_INSIDE_FROM_OUTSIDE],
  },
  "/calendar-transfer": {
    title: "Calendar Transfer",
    needs: [{ scopes: [S.CALENDAR] }, TELLING_INSIDE_FROM_OUTSIDE],
  },
  "/drive-transfer": {
    title: "Drive Transfer",
    // Listing folders takes the first Drive permission, handing them over the
    // second, and the directory is what confirms both accounts are inside.
    needs: [{ scopes: [S.DRIVE_READ] }, { scopes: [S.DRIVE] }, { scopes: DIRECTORY }],
  },
  "/new-user": {
    title: "New User",
    needs: [
      { scopes: DIRECTORY, changesDirectory: true },
      { scopes: [S.GROUPS], part: "Adding the new account to groups" },
    ],
  },
  "/licenses": {
    title: "Licences",
    needs: [{ scopes: [S.LICENSING] }, { scopes: DIRECTORY }],
  },
  "/domain-change": {
    title: "Domain Change",
    needs: [{ scopes: DIRECTORY, changesDirectory: true }],
  },
  "/offboarding": {
    title: "Offboarding",
    needs: [
      { scopes: DIRECTORY, changesDirectory: true },
      { scopes: MAIL_DELEGATION, part: "Mail forwarding" },
      { scopes: [S.MAIL_SETTINGS], part: "The out-of-office reply" },
      { scopes: [S.CALENDAR], part: "Calendar hand-over" },
      { scopes: [S.GROUPS], part: "Removing group memberships" },
      { scopes: [S.TRANSFER], part: "Drive ownership transfer" },
    ],
  },
  "/bulk": {
    title: "Bulk Operations",
    // One part per kind of row. A run doesn't stop to ask about an outside
    // address, it refuses the row, so where that matters the directory is
    // needed outright: without it every address looks like an outside one.
    needs: [
      { scopes: DIRECTORY, changesDirectory: true, part: "Suspending and re-enabling accounts" },
      { scopes: MAIL_DELEGATION, part: "Adding and removing mail delegates" },
      { scopes: [...MAIL_DELEGATION, ...DIRECTORY], part: "Setting up mail forwarding" },
      { scopes: [S.CALENDAR], part: "Sharing calendars" },
      { scopes: [S.GROUPS, ...DIRECTORY], part: "Adding group members" },
      { scopes: [S.GROUPS], part: "Removing group members" },
    ],
  },
  "/mailbox-export": {
    title: "Mailbox Export",
    needs: [{ scopes: [S.MAIL_READ] }],
  },
  "/mailbox-import": {
    title: "Mailbox Import",
    needs: [{ scopes: [S.MAIL_INSERT] }, { scopes: [S.MAIL_LABELS] }],
  },
  "/security-check": {
    title: "Security Check",
    needs: [
      { scopes: DIRECTORY },
      { scopes: [S.MAIL_SETTINGS], part: "The mail forwarding checks" },
      { scopes: [S.REPORTS], part: "The domain-wide delegation check" },
      {
        scopes: [S.MAIL_SETTINGS, S.MAIL_SHARING],
        part: "Turning off forwarding from the results",
      },
    ],
  },
  "/sharing-audit": {
    title: "Sharing Audit",
    needs: [
      { scopes: DIRECTORY },
      { scopes: [S.DRIVE_READ] },
      { scopes: [S.DRIVE], part: "Shared drives, and removing sharing from the results" },
    ],
  },
  "/audit": {
    title: "User Audit",
    // Each section is read on its own, and one that can't be read is noted in
    // the report rather than stopping it.
    needs: [
      {
        scopes: [S.MAIL_SHARING, S.MAIL_SETTINGS, S.MAIL_LABELS],
        part: "Mail delegates, forwarding and labels",
      },
      { scopes: [S.CALENDAR], part: "Calendar sharing" },
      { scopes: [S.REPORTS], part: "Recent sign-ins" },
      { scopes: [S.GROUPS], part: "Group memberships" },
    ],
  },
  "/activity-reports": {
    title: "Activity Reports",
    needs: [{ scopes: [S.REPORTS] }],
  },
};

/** Pages that can't do anything without a Gemini key for the AI features. */
export const PAGES_NEEDING_AI: ReadonlySet<string> = new Set(["/audit"]);

/** Pages that work with no Google connection at all. */
export const PAGES_WITHOUT_GOOGLE: ReadonlySet<string> = new Set([
  "/",
  "/setup",
  "/onboarding",
  "/tenants",
  "/settings",
  "/sso",
  "/audit-log",
  "/login",
]);

const LABELS = new Map<string, string>(
  [...REQUIRED_SCOPES, ...AUDIT_SCOPES].map((s) => [s.scope, s.label])
);

/** A scope's short name, for a sentence. */
export function scopeLabel(scope: string): string {
  return LABELS.get(scope) ?? scope.replace(AUTH, "");
}

/**
 * What stands in the way of a need:
 *
 *   set      the tenant's permission set does not include it, so no check
 *            will ever find it
 *   missing  the set includes it, and the last check found Google has not
 *            authorised it
 *   api      it is authorised, and the API it goes through is switched off in
 *            the key's Google Cloud project
 *   admin    it is authorised, and Google does not accept the tenant's admin
 *            address, which this need is met as, as an administrator
 */
export type UnmetWhy = "set" | "missing" | "api" | "admin";

export interface UnmetNeed {
  /** The part of the page affected; absent when it is the whole page. */
  part?: string;
  why: UnmetWhy;
  /** Names of the permissions behind the need. */
  labels: string[];
  /** For "api": the service names of the APIs that are switched off. */
  apis?: string[];
}

export interface PageVerdict {
  title: string;
  /** Unmet needs without which the page is no use. */
  page: UnmetNeed[];
  /** Unmet needs that take away one part of it. */
  parts: UnmetNeed[];
}

/** What a connection check found, as far as single permissions go. */
export interface CheckFacts {
  /** Scopes Google said are not authorised. */
  missing: readonly string[];
  /** Service names of the APIs found switched off. */
  apisOff?: readonly string[];
  /** Google does not accept the tenant's admin address as an administrator. */
  adminRefused?: boolean;
}

/**
 * The part of a stored check that says something about single permissions, or
 * null when it says nothing: no check yet, or one in which the connection as
 * a whole failed (a rejected key, no network). Every permission fails then,
 * and none of them is the reason. Whatever shows that has to show the reason
 * instead, not a list of permissions to authorise.
 */
export function checkFacts(
  health: Pick<
    ConnectionHealth,
    "diagnosis" | "error" | "missing" | "apis" | "adminRole"
  > | null
): CheckFacts | null {
  if (!health || health.error) return null;
  if (!["ok", "missing", "incomplete"].includes(health.diagnosis)) return null;
  return {
    missing: health.missing,
    apisOff: health.apis.filter((a) => a.state === "disabled").map((a) => a.id),
    adminRefused: health.adminRole === "none",
  };
}

/**
 * Whether calls made with this permission run as the tenant's admin. The
 * directory, the logs, Drive ownership transfer and licences do. Mail,
 * calendars and files are read and changed as the person they belong to, so
 * a page that only does that works whoever the admin address is.
 */
function runsAsAdmin(scope: string): boolean {
  const name = scope.replace(AUTH, "");
  return name.startsWith("admin.") || name.startsWith("apps.licensing");
}

/**
 * What a page is missing for a tenant, from its permission set and the last
 * connection check. Null when nothing is known to be missing.
 *
 * `check` is what the last check found (see checkFacts); pass null for a
 * tenant that has never been checked, and only what the permission set rules
 * out is reported. A scope the check got no clear answer for is not guessed
 * at.
 */
export function pageVerdict(
  pathname: string,
  set: PermissionSet,
  check: CheckFacts | null
): PageVerdict | null {
  const entry = PAGE_NEEDS[pathname];
  if (!entry) return null;
  const inSet = new Set(
    (set === "audit" ? AUDIT_SCOPES : REQUIRED_SCOPES).map((s) => s.scope)
  );
  const missing = new Set(check?.missing ?? []);
  const apisOff = new Set(check?.apisOff ?? []);

  const page: UnmetNeed[] = [];
  const parts: UnmetNeed[] = [];
  for (const need of entry.needs) {
    // What the tenant is really asked for. A page that changes users needs
    // the read-and-write directory permission whatever the set.
    const wanted = need.scopes.map((s) => (need.changesDirectory ? s : scopeForSet(s, set)));
    const outside = wanted.filter((s) => !inSet.has(s));
    const refused = wanted.filter((s) => inSet.has(s) && missing.has(s));
    const off = [...new Set(wanted.map(apiForScope))].filter(
      (id): id is string => id !== null && apisOff.has(id)
    );
    // In this order: an API to switch on is no help to someone whose
    // permission set leaves the page out.
    const unmet: Omit<UnmetNeed, "part"> | null =
      outside.length > 0
        ? { why: "set", labels: outside.map(scopeLabel) }
        : refused.length > 0
          ? { why: "missing", labels: refused.map(scopeLabel) }
          : off.length > 0
            ? { why: "api", labels: wanted.map(scopeLabel), apis: off }
            : check?.adminRefused && wanted.some(runsAsAdmin)
              ? { why: "admin", labels: wanted.map(scopeLabel) }
              : null;
    if (!unmet) continue;
    if (need.part) parts.push({ part: need.part, ...unmet });
    else page.push(unmet);
  }
  if (page.length === 0 && parts.length === 0) return null;
  // A page made only of parts, with every one of them out of reach, is as
  // much use as a page missing its one permission. Say so, not "parts of".
  if (page.length === 0 && parts.length === entry.needs.length) {
    return { title: entry.title, page: parts, parts: [] };
  }
  return { title: entry.title, page, parts };
}

/** Every permission name in a list of unmet needs, once each. */
export function unmetLabels(needs: readonly UnmetNeed[]): string[] {
  return [...new Set(needs.flatMap((n) => n.labels))];
}

/** What people call an API, from its service name. */
export function apiName(id: string): string {
  return REQUIRED_APIS.find((a) => a.id === id)?.name ?? id;
}
