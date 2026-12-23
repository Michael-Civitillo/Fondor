/**
 * Every Google permission (OAuth scope) Open Admin uses, the smaller set a
 * cautious admin can start with, and every Google Cloud API that has to be
 * switched on for them to work.
 *
 * The one list. The scope check and the Setup page both read it, so a
 * feature that needs a new permission adds it here once and both ask for
 * it. Before this file each place kept its own copy, and the
 * two pages had fallen two scopes behind the check.
 *
 * No imports: both server and browser code use it.
 */
export interface RequiredScope {
  scope: string;
  /** Short display name. */
  label: string;
  /** What this scope unlocks, so the operator knows what's at risk. */
  feature: string;
  /** True for a permission Google itself defines as read-only. */
  readOnly?: boolean;
}

export const REQUIRED_SCOPES: readonly RequiredScope[] = [
  {
    scope: "https://www.googleapis.com/auth/admin.directory.user",
    label: "Directory user",
    feature:
      "Every page that lists, looks up or changes accounts: New User, Domain Change, Offboarding, Licences, Email Signatures, Delegate Lookup, Drive Transfer, Security Check, Sharing Audit",
  },
  {
    scope: "https://www.googleapis.com/auth/admin.directory.user.security",
    label: "Directory user security",
    feature:
      "Offboarding (revoking apps, signing out), Security Check (connected apps), and every page that uses the directory",
  },
  {
    scope: "https://www.googleapis.com/auth/admin.directory.domain.readonly",
    label: "Directory domains (read)",
    feature:
      "Telling your own addresses and files shared outside apart, and every page that uses the directory",
    readOnly: true,
  },
  {
    scope: "https://www.googleapis.com/auth/admin.directory.group",
    label: "Directory groups",
    feature:
      "Groups, adding a new user to groups, Offboarding (leaving groups), User Audit",
  },
  {
    scope: "https://www.googleapis.com/auth/apps.licensing",
    label: "Licences",
    feature:
      "Licences: who holds which licence, assigning and removing them",
  },
  {
    scope: "https://www.googleapis.com/auth/admin.reports.audit.readonly",
    label: "Reports (audit, read)",
    feature:
      "Activity Reports and their digest, Security Check (domain-wide delegation), User Audit (recent sign-ins)",
    readOnly: true,
  },
  {
    scope: "https://www.googleapis.com/auth/admin.datatransfer",
    label: "Data transfer",
    feature:
      "Offboarding (handing over Drive)",
  },
  {
    scope: "https://www.googleapis.com/auth/drive.metadata.readonly",
    label: "Drive metadata (read)",
    feature:
      "Sharing Audit, and choosing folders in Drive Transfer",
    readOnly: true,
  },
  {
    scope: "https://www.googleapis.com/auth/drive",
    label: "Drive (full)",
    feature:
      "Drive Transfer, shared drives in the Sharing Audit, and removing external sharing",
  },
  {
    scope: "https://www.googleapis.com/auth/gmail.settings.sharing",
    label: "Gmail settings (sharing)",
    feature:
      "Email Delegation, Delegate Lookup, Email Transfer, forwarding in Offboarding and Bulk Operations, User Audit",
  },
  {
    scope: "https://www.googleapis.com/auth/gmail.settings.basic",
    label: "Gmail settings (basic)",
    feature:
      "Email Delegation, Delegate Lookup, Email Transfer, Email Signatures, out-of-office replies, Security Check (forwarding), User Audit",
  },
  {
    scope: "https://www.googleapis.com/auth/gmail.readonly",
    label: "Gmail (read)",
    feature:
      "Mailbox Export",
    readOnly: true,
  },
  {
    scope: "https://www.googleapis.com/auth/gmail.insert",
    label: "Gmail (insert)",
    feature:
      "Mailbox Import (messages)",
  },
  {
    scope: "https://www.googleapis.com/auth/gmail.labels",
    label: "Gmail (labels)",
    feature:
      "Mailbox Import (labels), User Audit",
  },
  {
    scope: "https://www.googleapis.com/auth/calendar",
    label: "Calendar",
    feature:
      "Calendar Delegation, Calendar Transfer, the calendar hand-over in Offboarding, User Audit",
  },
];

/**
 * A smaller set for an admin who wants to see what Open Admin finds before
 * authorising everything: enough for Security Check, Sharing Audit (My Drive)
 * and Activity Reports. It cannot read mail or the contents of files, and
 * cannot edit users, groups, files or calendars.
 *
 * Four of the six are Google's read-only permissions. The other two have no
 * read-only form, and each allows a little more than reading:
 *
 *   admin.directory.user.security  lists the apps connected to an account,
 *                                  and can revoke one or sign a user out
 *   gmail.settings.basic           reads forwarding settings and filters, and
 *                                  can change mail settings such as filters
 *                                  and signatures (never read mail)
 *
 * So a tenant on this set is not "read-only": the Security Check can still
 * revoke an app or delete a forwarding filter, and Email Signatures still
 * works. Whatever describes the set to a person has to say so.
 *
 * A tenant on this set asks Google for the read-only directory permission
 * where the full set asks for the read-and-write one (see scopeForSet), so
 * the two lists are authorised separately in the Admin console.
 */
export const DIRECTORY_USER_SCOPE = "https://www.googleapis.com/auth/admin.directory.user";
export const DIRECTORY_USER_READONLY_SCOPE =
  "https://www.googleapis.com/auth/admin.directory.user.readonly";

export const AUDIT_SCOPES: readonly RequiredScope[] = [
  {
    scope: DIRECTORY_USER_READONLY_SCOPE,
    label: "Directory user (read)",
    feature: "Listing accounts for Security Check and Sharing Audit",
    readOnly: true,
  },
  {
    scope: "https://www.googleapis.com/auth/admin.directory.user.security",
    label: "Directory user security",
    feature:
      "Security Check: the apps connected to each account. Also allows revoking an app's access and signing a user out",
  },
  {
    scope: "https://www.googleapis.com/auth/admin.directory.domain.readonly",
    label: "Directory domains (read)",
    feature: "Verified-domain listing (tells inside from outside)",
    readOnly: true,
  },
  {
    scope: "https://www.googleapis.com/auth/admin.reports.audit.readonly",
    label: "Reports (audit, read)",
    feature: "Activity Reports, Security Check (domain-wide delegation)",
    readOnly: true,
  },
  {
    scope: "https://www.googleapis.com/auth/drive.metadata.readonly",
    label: "Drive metadata (read)",
    feature: "Sharing Audit: who each file is shared with, never its contents",
    readOnly: true,
  },
  {
    scope: "https://www.googleapis.com/auth/gmail.settings.basic",
    label: "Gmail settings (basic)",
    feature:
      "Security Check: mail forwarding and forwarding filters. Also allows changing mail settings such as filters and signatures; cannot read mail",
  },
];

/** Which list of permissions a tenant is set up with. */
export type PermissionSet = "full" | "audit";

export const PERMISSION_SETS: ReadonlyArray<{
  id: PermissionSet;
  name: string;
  summary: string;
}> = [
  {
    id: "full",
    name: "Everything",
    summary: "Every page works.",
  },
  {
    id: "audit",
    name: "Audits only",
    summary:
      "Security Check, Sharing Audit and Activity Reports. Cannot read mail or file contents, or edit users, groups, files or calendars.",
  },
];

/** Anything but "audit" is the full set: an older tenant has no value at all. */
export function normalisePermissionSet(value: unknown): PermissionSet {
  return value === "audit" ? "audit" : "full";
}

export function scopesForSet(set: PermissionSet | undefined): readonly RequiredScope[] {
  return set === "audit" ? AUDIT_SCOPES : REQUIRED_SCOPES;
}

/**
 * The permission the app really asks Google for, given the one the code
 * names and the tenant's set. Only the directory permission differs: a
 * tenant on the audit set is asked for its read-only form.
 */
export function scopeForSet(scope: string, set: PermissionSet | undefined): string {
  return set === "audit" && scope === DIRECTORY_USER_SCOPE
    ? DIRECTORY_USER_READONLY_SCOPE
    : scope;
}

/**
 * The APIs to enable in the Google Cloud project the key belongs to. `id` is
 * the service name the Cloud console uses in its addresses.
 */
export const REQUIRED_APIS: ReadonlyArray<{ id: string; name: string; feature: string }> = [
  {
    id: "admin.googleapis.com",
    name: "Admin SDK API",
    feature: "Users, groups, domains, activity reports, Drive ownership transfer",
  },
  {
    id: "gmail.googleapis.com",
    name: "Gmail API",
    feature: "Delegation, forwarding, mailbox export and import",
  },
  {
    id: "drive.googleapis.com",
    name: "Google Drive API",
    feature: "Sharing Audit, Drive Transfer",
  },
  {
    id: "calendar-json.googleapis.com",
    name: "Google Calendar API",
    feature: "Calendar delegation and transfer",
  },
  {
    id: "licensing.googleapis.com",
    name: "Enterprise License Manager API",
    feature: "Licences",
  },
];

/** The API a permission goes through: the one that must be enabled for it. */
export function apiForScope(scope: string): string | null {
  const name = scope.replace("https://www.googleapis.com/auth/", "");
  if (name.startsWith("apps.licensing")) return "licensing.googleapis.com";
  if (name.startsWith("admin.")) return "admin.googleapis.com";
  if (name.startsWith("gmail.")) return "gmail.googleapis.com";
  if (name.startsWith("drive")) return "drive.googleapis.com";
  if (name.startsWith("calendar")) return "calendar-json.googleapis.com";
  return null;
}

/** The APIs a permission set needs enabled: fewer for the audits-only set. */
export function apisForSet(set: PermissionSet | undefined): typeof REQUIRED_APIS {
  const used = new Set(scopesForSet(set).map((s) => apiForScope(s.scope)));
  return REQUIRED_APIS.filter((api) => used.has(api.id));
}
