/**
 * A link that came back from Google (a file's "open in Drive" address), kept
 * only when it really points at Google over HTTPS. Anything else is shown as
 * text or not at all, never as something to click: the value reaches the
 * page from an API response, and a page should not trust it blindly.
 */
export function googleLink(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase();
    return host === "google.com" || host.endsWith(".google.com") ? u.toString() : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Links INTO Google's consoles, with what Open Admin already knows filled in
// ---------------------------------------------------------------------------

const DELEGATION_PAGE = "https://admin.google.com/ac/owl/domainwidedelegation";
const CLOUD_CONSOLE = "https://console.cloud.google.com";

/** A service account's client ID is a long number and nothing else. */
function isClientId(value: string | null | undefined): value is string {
  return typeof value === "string" && /^\d{5,40}$/.test(value);
}

/**
 * A project ID as it may appear in a key file. Anything else is left out of
 * the address: the console then asks which project, which is slower but
 * never wrong.
 */
function projectParam(projectId: string | null | undefined): string | null {
  return typeof projectId === "string" && /^[a-z0-9][a-z0-9.:-]{2,62}$/i.test(projectId)
    ? encodeURIComponent(projectId)
    : null;
}

/**
 * The Admin console's domain-wide delegation page, opened on its "add a
 * client" form with the client ID and the scope list already filled in and
 * "overwrite" ticked, so the admin only has to press Authorise.
 *
 * The page is not a documented API. These are the parameters GAM and
 * Google's own setup scripts have printed for years, written the way they
 * write them (scopes and commas as they are, not percent-encoded). If Google
 * ever drops them the link still opens the right page, and the page it was
 * linked from shows the client ID and scopes to paste by hand.
 */
export function delegationLink(
  clientId: string | null | undefined,
  scopes: readonly string[]
): string {
  const safeScopes = scopes.filter((s) => /^https:\/\/[A-Za-z0-9._/-]+$/.test(s));
  if (!isClientId(clientId) || safeScopes.length === 0) return DELEGATION_PAGE;
  return (
    `${DELEGATION_PAGE}?clientScopeToAdd=${safeScopes.join(",")}` +
    `&clientIdToAdd=${clientId}&overwriteClientId=true`
  );
}

/**
 * The Cloud console's "enable these APIs" flow for several APIs at once, the
 * address Google's own quickstarts link to.
 */
export function enableApisLink(
  apiIds: readonly string[],
  projectId: string | null | undefined
): string {
  const ids = apiIds.filter((id) => /^[a-z0-9.-]+\.googleapis\.com$/.test(id));
  const project = projectParam(projectId);
  return (
    `${CLOUD_CONSOLE}/flows/enableapi?apiid=${ids.join(",")}` +
    (project ? `&project=${project}` : "")
  );
}

/** One API's page in the Cloud console library. */
export function apiLibraryLink(apiId: string, projectId: string | null | undefined): string {
  const project = projectParam(projectId);
  return (
    `${CLOUD_CONSOLE}/apis/library/${encodeURIComponent(apiId)}` +
    (project ? `?project=${project}` : "")
  );
}

/** The service accounts list, in the key's project when it is known. */
export function serviceAccountsLink(projectId?: string | null): string {
  const project = projectParam(projectId);
  return `${CLOUD_CONSOLE}/iam-admin/serviceaccounts` + (project ? `?project=${project}` : "");
}
