/**
 * "Is there a newer version?"
 *
 * Off unless the operator turns it on in App Settings. When on, the server
 * asks GitHub's public API which release of Open Admin is the newest, at most
 * twice a day, and the sidebar says so if it is newer than the one running.
 *
 * What it deliberately is not: it downloads nothing, installs nothing and
 * runs nothing. It reads two fields of the answer (the version number and
 * the release page's address), checks both for shape, and shows a link. The
 * request carries nothing about the organisation, its tenants or the person
 * signed in: a fixed address and a generic User-Agent.
 */

/**
 * The project's repository is being renamed. REPOSITORY is the name it is
 * getting; LEGACY_REPOSITORY is the one it has had since 0.1.0.
 *
 * Before the rename GitHub's API knows only the old name and answers 404 for
 * the new one. After it, the API answers the new name and redirects the old
 * one, which this check refuses to follow. So the new name is asked first and
 * the old one only on a 404: that works on both sides of the rename, whenever
 * it happens.
 */
export const REPOSITORY = "Michael-Civitillo/fondor-open-admin";
export const LEGACY_REPOSITORY = "Michael-Civitillo/google-workspace-ai-toolbox";
const REPOSITORIES = [REPOSITORY, LEGACY_REPOSITORY];
/**
 * The link shown when the answer has no better one. The old name on purpose:
 * github.com forwards a browser from it after the rename, and the new name
 * leads nowhere before it.
 */
export const RELEASES_PAGE = `https://github.com/${LEGACY_REPOSITORY}/releases/latest`;
const latestReleaseApi = (repository: string) =>
  `https://api.github.com/repos/${repository}/releases/latest`;

/** How long an answer is reused before GitHub is asked again. */
export const UPDATE_CHECK_TTL_MS = 12 * 60 * 60 * 1000;
/** A failed check is retried sooner, but not on every page load. */
export const UPDATE_CHECK_RETRY_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 6000;
const MAX_RESPONSE_CHARS = 300_000;

export type Version = [number, number, number];

/** "v0.3.0" or "0.3.0" → [0, 3, 0]. Anything else, pre-releases included, is null. */
export function parseVersion(value: unknown): Version | null {
  if (typeof value !== "string") return null;
  const match = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(value.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isNewer(latest: Version, current: Version): boolean {
  for (let i = 0; i < 3; i++) {
    if (latest[i] !== current[i]) return latest[i] > current[i];
  }
  return false;
}

export interface UpdateCheckResult {
  /** The newest release, without a leading "v". Null when the check failed. */
  latest: string | null;
  updateAvailable: boolean;
  /** Where to get it. Always a page of this project's releases on github.com. */
  url: string;
  checkedAt: string;
  error: string | null;
}

/** The version this build was made from, set at build time. */
export function runningVersion(): string {
  return process.env.NEXT_PUBLIC_APP_VERSION || "0.0.0";
}

/**
 * Where to ask, in order: the next address is tried only when the one before
 * it answers 404. OPEN_ADMIN_UPDATE_URL replaces GitHub's addresses with one
 * of the operator's own, for an organisation that mirrors releases internally
 * (and for the tests). It must answer in the same shape:
 * { "tag_name": "v1.2.3", "html_url": "..." }.
 */
export function updateCheckUrls(
  env: Record<string, string | undefined> = process.env
): string[] {
  const override = env.OPEN_ADMIN_UPDATE_URL?.trim();
  if (override && /^https?:\/\//i.test(override)) return [override];
  return REPOSITORIES.map(latestReleaseApi);
}

/** Is `url` one of this project's own release pages, under either name? */
function isOwnReleasePage(url: unknown): url is string {
  return (
    typeof url === "string" &&
    REPOSITORIES.some((repository) =>
      url.startsWith(`https://github.com/${repository}/releases/`)
    ) &&
    !/[\s"'<>\\]/.test(url) &&
    url.length < 300
  );
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Ask once: the first address, and the next only if that one answers 404.
 * Never throws: a failure is a result with `error` set, because "could not
 * check" is something to show, not something to crash a page on.
 */
export async function fetchLatestRelease(opts: {
  currentVersion: string;
  url?: string;
  fetchImpl?: Fetch;
  now?: number;
}): Promise<UpdateCheckResult> {
  const checkedAt = new Date(opts.now ?? Date.now()).toISOString();
  const fail = (error: string): UpdateCheckResult => ({
    latest: null,
    updateAvailable: false,
    url: RELEASES_PAGE,
    checkedAt,
    error,
  });
  const current = parseVersion(opts.currentVersion);
  if (!current) return fail(`This build has no usable version number ("${opts.currentVersion}").`);

  /** Ask one address. Null means it answered 404: the next one may know. */
  const ask = async (url: string): Promise<UpdateCheckResult | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await (opts.fetchImpl ?? fetch)(url, {
        method: "GET",
        headers: {
          accept: "application/vnd.github+json",
          // GitHub requires one. Deliberately generic: it says nothing about
          // who is asking or which version they run.
          "user-agent": "open-admin-update-check",
        },
        redirect: "error",
        signal: controller.signal,
        cache: "no-store",
      });
      if (res.status === 404) return null;
      if (res.status === 403 || res.status === 429) {
        return fail("GitHub is limiting requests from this network. It will be tried again later.");
      }
      if (!res.ok) return fail(`The release server answered ${res.status}.`);
      const text = await res.text();
      if (text.length > MAX_RESPONSE_CHARS) return fail("The release server's answer was too large.");
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return fail("The release server's answer could not be read.");
      }
      const release = (body ?? {}) as { tag_name?: unknown; html_url?: unknown };
      const latest = parseVersion(release.tag_name);
      if (!latest) return fail("The newest release has no usable version number.");
      // The link is shown to an admin and clicked. Only ever this project's
      // release pages; anything else in the answer is replaced by the fixed one.
      const page = isOwnReleasePage(release.html_url) ? release.html_url : RELEASES_PAGE;
      return {
        latest: latest.join("."),
        updateAvailable: isNewer(latest, current),
        url: page,
        checkedAt,
        error: null,
      };
    } catch (e) {
      return fail(
        controller.signal.aborted
          ? "The release server did not answer in time."
          : `The release server could not be reached${e instanceof Error && e.message ? `: ${e.message.slice(0, 120)}` : "."}`
      );
    } finally {
      clearTimeout(timer);
    }
  };

  for (const url of opts.url ? [opts.url] : updateCheckUrls()) {
    const result = await ask(url);
    if (result) return result;
  }
  return fail("No published release was found.");
}

let cached: UpdateCheckResult | null = null;
let inFlight: Promise<UpdateCheckResult> | null = null;

/**
 * The latest answer, asking GitHub only when the one held is old. `force`
 * asks now regardless (the "Check now" button). Simultaneous callers share
 * one request.
 */
export async function latestRelease(
  opts: { force?: boolean; fetchImpl?: Fetch; now?: number; currentVersion?: string } = {}
): Promise<UpdateCheckResult> {
  const now = opts.now ?? Date.now();
  if (cached && !opts.force) {
    const age = now - Date.parse(cached.checkedAt);
    if (age >= 0 && age < (cached.error ? UPDATE_CHECK_RETRY_MS : UPDATE_CHECK_TTL_MS)) {
      return cached;
    }
  }
  if (!inFlight) {
    inFlight = fetchLatestRelease({
      currentVersion: opts.currentVersion ?? runningVersion(),
      fetchImpl: opts.fetchImpl,
      now,
    })
      .then((result) => {
        cached = result;
        return result;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

/** Forget the held answer. Called when the setting is switched off. */
export function clearUpdateCheck(): void {
  cached = null;
}
