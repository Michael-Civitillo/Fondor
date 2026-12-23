import {
  AUDIT_SCOPES,
  DIRECTORY_USER_SCOPE,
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
 * No imports beyond the scope list: both server and browser code use it.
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

export const PAGE_NEEDS: Readonly<Record<string, PageNeeds>> = {
  "/email-delegation": {
    title: "Email Delegation",
    needs: [{ scopes: MAIL_DELEGATION }, { scopes: DIRECTORY }],
  },
  "/delegation-lookup": {
    title: "Delegate Lookup",
    needs: [{ scopes: DIRECTORY }, { scopes: MAIL_DELEGATION }],
  },
  "/calendar-delegation": {
    title: "Calendar Delegation",
    needs: [{ scopes: [S.CALENDAR] }, { scopes: DIRECTORY }],
  },
  "/groups": {
    title: "Groups",
    needs: [{ scopes: [S.GROUPS] }, { scopes: DIRECTORY, part: "Adding a member" }],
  },
  "/signatures": {
    title: "Email Signatures",
    needs: [{ scopes: DIRECTORY }, { scopes: [S.MAIL_SETTINGS] }],
  },
  "/email-transfer": {
    title: "Email Transfer",
    needs: [{ scopes: MAIL_DELEGATION }, { scopes: DIRECTORY }],
  },
  "/calendar-transfer": {
    title: "Calendar Transfer",
    needs: [{ scopes: [S.CALENDAR] }, { scopes: DIRECTORY }],
  },
  "/drive-transfer": {
    title: "Drive Transfer",
    needs: [{ scopes: [S.DRIVE_READ] }, { scopes: [S.DRIVE] }],
  },
  "/new-user": {
    title: "New User",
    needs: [{ scopes: DIRECTORY, changesDirectory: true }],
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
    needs: [
      { scopes: DIRECTORY, changesDirectory: true, part: "Operations on user accounts" },
      { scopes: MAIL_DELEGATION, part: "Mail delegation and forwarding" },
      { scopes: [S.CALENDAR], part: "Calendar operations" },
      { scopes: [S.GROUPS], part: "Group membership" },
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
    needs: [
      { scopes: [S.MAIL_SHARING, S.MAIL_SETTINGS, S.MAIL_LABELS] },
      { scopes: [S.CALENDAR] },
      { scopes: [S.REPORTS] },
      { scopes: [S.GROUPS] },
    ],
  },
  "/activity-reports": {
    title: "Activity Reports",
    needs: [{ scopes: [S.REPORTS] }],
  },
};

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

export interface UnmetNeed {
  /** The part of the page affected; absent when it is the whole page. */
  part?: string;
  /** Names of the permissions that are not there. */
  labels: string[];
  /**
   * "set": the tenant's permission set does not include them, so no check
   * will ever find them. "missing": the set includes them and the last check
   * found Google has not authorised them.
   */
  why: "set" | "missing";
}

export interface PageVerdict {
  title: string;
  /** Unmet needs without which the page is no use. */
  page: UnmetNeed[];
  /** Unmet needs that take away one part of it. */
  parts: UnmetNeed[];
}

/**
 * What a page is missing for a tenant, from its permission set and the last
 * connection check. Null when nothing is known to be missing.
 *
 * `checked` is every scope the last check asked about and `missing` the ones
 * Google refused; pass null for a tenant that has never been checked, and
 * only what the permission set rules out is reported. A scope the check did
 * not ask about is not guessed at.
 */
export function pageVerdict(
  pathname: string,
  set: PermissionSet,
  check: { granted: readonly string[]; missing: readonly string[] } | null
): PageVerdict | null {
  const entry = PAGE_NEEDS[pathname];
  if (!entry) return null;
  const inSet = new Set(
    (set === "audit" ? AUDIT_SCOPES : REQUIRED_SCOPES).map((s) => s.scope)
  );
  const missing = new Set(check?.missing ?? []);

  const page: UnmetNeed[] = [];
  const parts: UnmetNeed[] = [];
  for (const need of entry.needs) {
    // What the tenant is really asked for. A page that changes users needs
    // the read-and-write directory permission whatever the set.
    const wanted = need.scopes.map((s) => (need.changesDirectory ? s : scopeForSet(s, set)));
    const outside = wanted.filter((s) => !inSet.has(s));
    const refused = wanted.filter((s) => inSet.has(s) && missing.has(s));
    const unmet: UnmetNeed | null =
      outside.length > 0
        ? { part: need.part, labels: outside.map(scopeLabel), why: "set" }
        : refused.length > 0
          ? { part: need.part, labels: refused.map(scopeLabel), why: "missing" }
          : null;
    if (!unmet) continue;
    (need.part ? parts : page).push(unmet);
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
