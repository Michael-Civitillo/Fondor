// Deep-import exactly the API versions this file uses. `import { google } from
// "googleapis"` drags all ~320 API definitions into the server bundle: an
// 11 MB chunk that costs ~40 MB of resident memory and most of a second on
// first use, for six modules totalling under half a megabyte.
import { admin_directory_v1 } from "googleapis/build/src/apis/admin/directory_v1";
import { admin_reports_v1 } from "googleapis/build/src/apis/admin/reports_v1";
import { admin_datatransfer_v1 } from "googleapis/build/src/apis/admin/datatransfer_v1";
import { gmail_v1 } from "googleapis/build/src/apis/gmail/v1";
import { drive_v3 } from "googleapis/build/src/apis/drive/v3";
import { calendar_v3 } from "googleapis/build/src/apis/calendar/v3";
import { licensing_v1 } from "googleapis/build/src/apis/licensing/v1";
import { JWT } from "google-auth-library";
import {
  googleErrorInfo,
  googleHttpStatus,
  GoogleTimeoutError,
  httpStatusOf,
  isAbortError,
  isConnectionFault,
  isAnswered,
  isPassingFailure,
  isQuotaRefusal,
  judgeFailure,
  noteEarlierTry,
  readSurely,
  LicenseChangedError,
  networkErrorCode,
  askAboutEach,
  NEVER_SENT_CODES,
  NoSuchAccountError,
  quotaState,
  RequestAbortedError,
  SecurityFixStaleError,
  TOKEN_ENDPOINT,
  UserAlreadyExistsError,
} from "./google-errors";

// Defined in google-errors.ts so they can be imported without this module
// (see the note there); re-exported so callers need not care.
export {
  googleHttpStatus,
  isAbortError,
  LicenseChangedError,
  NoSuchAccountError,
  RequestAbortedError,
  SecurityFixStaleError,
  UserAlreadyExistsError,
} from "./google-errors";
import { readFileSync, statSync, type Stats } from "fs";
import { Readable } from "stream";
import { scopeForSet } from "./required-scopes";
import { tokenAnswerOf } from "./connection-diagnosis";
import { withDeadline } from "./deadline";
import { createHash } from "crypto";
import type { Tenant } from "./tenant-types";
import {
  isValidEmail,
  isValidDomain,
  isValidUsername,
  emailDomain,
  ValidationError,
} from "./validate";
import {
  isKnownProduct,
  isValidSkuId,
  LICENSE_IDLE_DAYS,
  type LicenseAssignment,
} from "./licenses";
import {
  renderSignature,
  SIGNATURE_HTML_MAX,
  templateProblem,
  type RenderedSignature,
  type SignatureProfile,
} from "./signatures";
import {
  DELEGATION_WINDOW_DAYS,
  forwardingFindings,
  inactiveFinding,
  isActiveAccount,
  isAdminAccount,
  parseScopeList,
  twoStepFinding,
  type AppGrant,
  type DelegationEvent,
  type DirectoryAccount,
  type RawAutoForwarding,
  type RawFilter,
  type SecurityCheckPage,
} from "./security-check";

const ADMIN_API_TIMEOUT_MS = 30_000;

// Every client below is constructed with a default per-request timeout.
// gaxios ships with no default, so a stalled TLS connection to Google
// (mid-handshake blackhole, dropped keepalive) would otherwise hang a handler
// forever — the failure mode that lets an offboarding step spin indefinitely.
// Calls that need longer (mailbox raw fetches) pass an explicit per-call
// `timeout`, which overrides this floor. (This used to be a single
// `google.options(...)` on the catalogue object; with deep imports there is no
// catalogue, so each constructor carries it.)
//
// `retry: false` turns off the Google client library's own retries, which it
// applies by default to GET, PUT and DELETE (up to three times on 5xx, 408
// and 429, twice more on no response). withGoogleRetry is meant to be the
// only retry layer: with both, one failing call made 24 requests, a stalled
// connection took about nine minutes to report, and writes the code marks
// "never retry after a server error" (a primary-email rename, removing a
// calendar share) were re-sent anyway. What the client's retry did that ours
// didn't, trying again when a call got no answer at all, withGoogleRetry
// now does itself (see NO_RESPONSE_RETRIES).
const CLIENT_DEFAULTS = { timeout: ADMIN_API_TIMEOUT_MS, retry: false } as const;

export function buildGmailClient(tenant: Tenant | null, impersonateEmail: string, scopes: string[]) {
  const auth = buildAuth(tenant, impersonateEmail, scopes);
  return new gmail_v1.Gmail({ ...CLIENT_DEFAULTS, auth });
}

export function buildCalendarClient(tenant: Tenant | null, impersonateEmail: string) {
  const auth = buildAuth(tenant, impersonateEmail, [
    "https://www.googleapis.com/auth/calendar",
  ]);
  return new calendar_v3.Calendar({ ...CLIENT_DEFAULTS, auth });
}

const SCOPES = {
  USER: "https://www.googleapis.com/auth/admin.directory.user",
  USER_SECURITY:
    "https://www.googleapis.com/auth/admin.directory.user.security",
  DOMAIN_READONLY:
    "https://www.googleapis.com/auth/admin.directory.domain.readonly",
  GROUP: "https://www.googleapis.com/auth/admin.directory.group",
  REPORTS_AUDIT_READONLY:
    "https://www.googleapis.com/auth/admin.reports.audit.readonly",
  DATA_TRANSFER: "https://www.googleapis.com/auth/admin.datatransfer",
  DRIVE_METADATA_READONLY:
    "https://www.googleapis.com/auth/drive.metadata.readonly",
  // Required to delete permissions. Google Drive does not expose a narrower
  // scope for permission management — `drive.file` only covers files the app
  // itself created, which doesn't help an admin tool acting on existing files.
  DRIVE_FULL: "https://www.googleapis.com/auth/drive",
  LICENSING: "https://www.googleapis.com/auth/apps.licensing",
} as const;

interface ServiceAccountCreds {
  client_email?: string;
  private_key?: string;
  client_id?: string;
}

/**
 * Cache parsed service-account credentials keyed by file path. Every client
 * construction used to re-read and re-parse the key file synchronously — a
 * blocking disk read on the request path repeated for each paginated call. A
 * cheap stat avoids the full read+parse on every call.
 *
 * Invalidation triggers on any of: mtime change, size change, or the entry
 * aging past the TTL. mtime alone is too weak — a key rotation that preserves
 * the timestamp (cp -p, restore-from-backup, mtime-preserving deploy, or a
 * coarse-resolution filesystem) would otherwise serve a revoked key until the
 * process restarts. The size check catches the common rotation case at once,
 * and the TTL bounds worst-case staleness even if mtime and size both happen
 * to match. The TTL is long enough that a paginated walk still reuses the
 * cache rather than re-reading per page.
 */
const CREDS_CACHE_TTL_MS = 30_000;

interface CredsCacheEntry {
  mtimeMs: number;
  size: number;
  loadedAt: number;
  creds: ServiceAccountCreds;
}

const credsCache = new Map<string, CredsCacheEntry>();

// Fixed messages for key-file problems. The underlying error text names the
// path and, for a parse failure, quotes the file's first bytes — and route
// handlers return error messages to the browser verbatim. The operator knows
// which path the tenant points at; the file's contents are not theirs to see
// through an error string.
const CREDS_UNREADABLE = "Service account key file could not be read";
const CREDS_NOT_JSON = "Service account key file is not valid JSON";
const CREDS_NOT_A_KEY =
  "Service account key file is not a service-account key (missing client_email or private_key)";

function statCredentialsFile(credFile: string): Stats {
  try {
    return statSync(credFile);
  } catch {
    throw new Error(CREDS_UNREADABLE);
  }
}

function loadCredentials(credFile: string): ServiceAccountCreds {
  const stat = statCredentialsFile(credFile);
  const cached = credsCache.get(credFile);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    Date.now() - cached.loadedAt < CREDS_CACHE_TTL_MS
  ) {
    return cached.creds;
  }
  let raw: string;
  try {
    raw = readFileSync(credFile, "utf-8");
  } catch {
    throw new Error(CREDS_UNREADABLE);
  }
  let creds: ServiceAccountCreds;
  try {
    creds = JSON.parse(raw) as ServiceAccountCreds;
  } catch {
    throw new Error(CREDS_NOT_JSON);
  }
  if (
    !creds ||
    typeof creds !== "object" ||
    typeof creds.client_email !== "string" ||
    typeof creds.private_key !== "string"
  ) {
    throw new Error(CREDS_NOT_A_KEY);
  }
  credsCache.set(credFile, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    loadedAt: Date.now(),
    creds,
  });
  return creds;
}

/**
 * Build a JWT auth client for a tenant.
 *
 * `subject` is the principal we impersonate via domain-wide delegation:
 *   - For Admin SDK calls, this MUST be a super admin (defaults to the
 *     tenant's adminEmail).
 *   - For Drive calls run "as" a specific user, pass that user's email.
 *
 * The service account in your tenant must be authorised in the Admin Console
 * for every scope listed in `scopes`.
 */
/**
 * Cache built JWT clients. google-auth-library caches the fetched access token
 * per JWT instance, so reusing the instance avoids a fresh signed-JWT grant
 * against Google's OAuth endpoint on every call/page (~100-250ms each). Keyed by
 * credential file + impersonated subject + scope set, and — crucially — by the
 * key itself, so a rotated key produces a new instance rather than serving a
 * stale (possibly revoked) token for the life of the process. Not by the
 * file's timestamp and size: a replacement can match both (a copy that keeps
 * its timestamp, a key of the same length), and the key file is re-read at
 * least every CREDS_CACHE_TTL_MS anyway.
 */
const JWT_CACHE_MAX = 100;
const jwtCache = new Map<string, JWT>();
const keyFingerprints = new WeakMap<ServiceAccountCreds, string>();

function keyFingerprint(creds: ServiceAccountCreds): string {
  let fp = keyFingerprints.get(creds);
  if (!fp) {
    fp = createHash("sha256")
      .update(creds.client_email ?? "")
      .update("\0")
      .update(creds.private_key ?? "")
      .digest("hex")
      .slice(0, 32);
    keyFingerprints.set(creds, fp);
  }
  return fp;
}

/**
 * Make this client's per-call `timeout` a timer that is cleared the moment
 * the call ends, instead of the Google client library's own.
 *
 * The library turns `timeout` into `AbortSignal.timeout()` joined to the
 * caller's signal with `AbortSignal.any()`. Neither is ever cancelled: the
 * timer runs its full length (30 seconds, minutes for mail) after a call that
 * took a fraction of a second, and while it waits it keeps alive everything
 * the request that made it was holding: its response object, the compression
 * stream, the framework's per-request caches. A scan that makes a hundred
 * requests a second therefore carried the last three thousand of them in
 * memory at all times, well over 100 MB that grew with how fast the tenant
 * was being read.
 *
 * A timeout aborts the request and reaches withGoogleRetry as a call that got
 * no answer (GoogleTimeoutError); the caller's own signal still cancels it.
 *
 * The one request that gets a limit it did not ask for is the one for an
 * access token. The library sends it with none, and while it is waiting hands
 * the same waiting request to every other call made as that person: a single
 * stalled connection used to hold up the page it was for, and every later one
 * that needed the same token, for as long as it stalled.
 */
const TOKEN_TIMEOUT_MS = 15_000;

/**
 * For a call whose answer can be large: the limit is on how long nothing at all
 * arrives, not on the whole of it. A message with its attachments can be 70 MB,
 * which takes minutes on an office line with others being fetched beside it.
 */
const LIMIT_ON_SILENCE = { limitOnSilence: true } as const;
/**
 * The same call, made only to see whether Google serves it: once the answer
 * has begun, the rest is not read. It is the call itself, and costs Google
 * what the call costs, so one may be compared with the other (see readSurely).
 */
const BEGUN_IS_ENOUGH = { limitOnSilence: true, begunIsEnough: true } as const;

type GoogleRequest = NonNullable<Parameters<JWT["transporter"]["request"]>[0]>;

/**
 * The body of an answer. The client fetches with `window.fetch` where there
 * is a window and with the node-fetch it bundles where there is none, which
 * is every server: a web stream from the one, a Node stream from the other.
 */
type AnswerBody =
  | (AsyncIterable<Uint8Array> & { cancel?: () => Promise<void>; destroy?: () => void })
  | null;

/**
 * Send a request and read its answer as it comes in, calling `heard` at every
 * piece. With `begunIsEnough`, an answer that is not a refusal is left as soon
 * as it has begun.
 *
 * Through the client's own hook for sending, so that it is the client that
 * takes the answer apart afterwards, as it does for any call. Asked for a
 * stream itself, it does not: its error for a refusal then has the status and
 * none of what Google said. Every refused request used to be sent a second
 * time for that, the usual way. That one was not read as it came, so a large
 * message that Google served at the second sending had the time limit on the
 * whole of it, and a mailbox that was told to slow down was asked twice as
 * often as it was meant to be.
 */
function readAsItComes<R>(
  send: (opts: GoogleRequest) => Promise<R>,
  opts: GoogleRequest,
  heard: () => void,
  begunIsEnough: boolean
): Promise<R> {
  const adapter: NonNullable<GoogleRequest["adapter"]> = async (prepared, sendAsUsual) => {
    const res = await sendAsUsual({ ...prepared, responseType: "stream" });
    // What was asked for, by whoever asked: not a stream.
    res.config = prepared;
    heard();
    if (!res.ok) {
      // A refusal is short, and is read whole by the answer's own means. That
      // is what marks it as read, and the client keeps what Google said only
      // of an answer that is: node-fetch does not count a body that was read
      // piece by piece. On a server every refusal then came out with its
      // status and nothing else, so that a limit known by its reason was
      // taken for a mailbox that can't be read.
      const text = await res.text();
      let said: unknown = text;
      try {
        said = JSON.parse(text);
      } catch {
        // Not JSON (a proxy's page, or nothing): as it is.
      }
      res.data = said as typeof res.data;
      return res;
    }
    const body = res.data as unknown as AnswerBody;
    if (begunIsEnough) {
      // Given back unread, by whichever means the stream has. Left alone, a
      // Node stream kept its connection open, with Google still writing the
      // message into it.
      if (typeof body?.cancel === "function") await body.cancel().catch(() => {});
      else body?.destroy?.();
      res.data = {} as typeof res.data;
      return res;
    }
    let pieces: Uint8Array[] = [];
    for await (const piece of body ?? []) {
      heard();
      pieces.push(piece);
    }
    // Tens of megabytes for one message: each copy is let go before the next.
    const whole = Buffer.concat(pieces);
    pieces = [];
    try {
      res.data = JSON.parse(whole.toString("utf-8")) as typeof res.data;
    } catch {
      // What Google served has to be whole: one that is not was cut short on
      // the way, and is asked for again like any other answer that got lost.
      // (It used to count against the message, which was left out of the
      // export at the first such answer.)
      throw Object.assign(new Error("Google's answer was cut short on the way."), {
        code: "ERR_STREAM_PREMATURE_CLOSE",
      });
    }
    return res;
  };
  return send({ ...opts, adapter });
}

function withPromptTimeouts(auth: JWT): JWT {
  const transporter = auth.transporter;
  const send = transporter.request.bind(transporter);
  const request = async (opts: GoogleRequest = {} as GoogleRequest) => {
    const timeout =
      opts.timeout ?? (String(opts.url) === TOKEN_ENDPOINT ? TOKEN_TIMEOUT_MS : undefined);
    if (!timeout) return send(opts);
    const upstream = opts.signal ?? undefined;
    if (upstream?.aborted) return send({ ...opts, timeout: undefined });

    const controller = new AbortController();
    let timedOut = false;
    const giveUp = () => {
      timedOut = true;
      controller.abort(
        new DOMException("The operation was aborted due to timeout", "TimeoutError")
      );
    };
    let timer = setTimeout(giveUp, timeout);
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(giveUp, timeout);
    };
    const onUpstreamAbort = () => controller.abort(upstream?.reason);
    upstream?.addEventListener("abort", onUpstreamAbort, { once: true });
    try {
      const sent = { ...opts, timeout: undefined, signal: controller.signal };
      return await ("limitOnSilence" in opts
        ? readAsItComes(send, sent, heard, "begunIsEnough" in opts)
        : send(sent));
    } catch (e) {
      // The client's own error for this is the one it gives for a cancelled
      // call. Which of the two it was is only known here.
      if (timedOut && !upstream?.aborted) {
        const silence = new GoogleTimeoutError(timeout, e);
        // The request for a token says nothing of the call it was for, which
        // was never made: it is no silence of the message or the folder that
        // the call was about (see GoogleTimeoutError.times).
        if (String(opts.url) === TOKEN_ENDPOINT) silence.times = 0;
        throw silence;
      }
      throw e;
    } finally {
      clearTimeout(timer);
      upstream?.removeEventListener("abort", onUpstreamAbort);
    }
  };
  transporter.request = request as typeof transporter.request;
  return auth;
}

function buildAuth(tenant: Tenant | null, subject: string, named: string[]) {
  // What the code names and what a tenant is asked for differ in one case: a
  // tenant on the audits-only set has authorised the read-only directory
  // permission, not the read-and-write one. Everything below (the cache key
  // included) works with the scopes really requested.
  const scopes =
    tenant?.permissionSet === "audit"
      ? named.map((scope) => scopeForSet(scope, "audit"))
      : named;
  const credFile =
    tenant?.credentialsFile ||
    process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE;

  if (!credFile) {
    throw new Error(
      "Open Admin is not connected to Google Workspace yet. Open Setup in the " +
        "sidebar to connect it. (No tenant, and no " +
        "GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE on the server.)"
    );
  }

  const creds = loadCredentials(credFile);
  const cacheKey = `${credFile}|${subject.toLowerCase()}|${[...scopes]
    .sort()
    .join(",")}|${keyFingerprint(creds)}`;
  const cached = jwtCache.get(cacheKey);
  if (cached) {
    // Touch for recency: Map iterates in insertion order, so re-inserting on
    // every hit makes the size-cap eviction below LRU instead of FIFO. Without
    // this, a long per-user impersonation sweep (sharing audit) evicts the hot
    // admin JWT and every Admin SDK call pays a fresh token grant.
    jwtCache.delete(cacheKey);
    jwtCache.set(cacheKey, cached);
    return cached;
  }

  const jwt = withPromptTimeouts(
    new JWT({
      email: creds.client_email,
      key: creds.private_key,
      scopes,
      subject,
    })
  );
  // Bound the cache. A rotation or new subject/scope set adds keys; evict the
  // oldest insertion when we exceed the cap so it can't grow without limit.
  if (jwtCache.size >= JWT_CACHE_MAX) {
    const oldest = jwtCache.keys().next().value;
    if (oldest !== undefined) jwtCache.delete(oldest);
  }
  jwtCache.set(cacheKey, jwt);
  return jwt;
}

function impersonatedAdminFor(tenant: Tenant | null, override?: string): string {
  const subject =
    override || tenant?.adminEmail || process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL;
  if (!subject) {
    throw new Error(
      "Open Admin is not connected to Google Workspace yet. Open Setup in the " +
        "sidebar to connect it. (No tenant, and no GOOGLE_WORKSPACE_ADMIN_EMAIL " +
        "on the server.)"
    );
  }
  return subject;
}

/**
 * Admin SDK Directory client (impersonating the tenant admin).
 * Includes user.security scope so we can manage OAuth tokens and sign-out.
 */
function getAdminClient(
  tenant: Tenant | null,
  adminEmail?: string
): { client: admin_directory_v1.Admin; impersonatedAdmin: string } {
  const subject = impersonatedAdminFor(tenant, adminEmail);
  const auth = buildAuth(tenant, subject, [
    SCOPES.USER,
    SCOPES.USER_SECURITY,
    SCOPES.DOMAIN_READONLY,
  ]);
  return {
    client: new admin_directory_v1.Admin({ ...CLIENT_DEFAULTS, auth }),
    impersonatedAdmin: subject.toLowerCase(),
  };
}

/**
 * Admin SDK Directory client scoped to groups only (impersonating the tenant
 * admin). Kept separate from getAdminClient on purpose: a JWT requests its
 * whole scope set in every token grant and domain-wide delegation evaluates
 * that set as a unit, so folding the groups scope into the shared client
 * would break every existing directory call for tenants that haven't
 * authorised the new scope yet.
 */
function getGroupsClient(
  tenant: Tenant | null,
  adminEmail?: string
): { client: admin_directory_v1.Admin; impersonatedAdmin: string } {
  const subject = impersonatedAdminFor(tenant, adminEmail);
  const auth = buildAuth(tenant, subject, [SCOPES.GROUP]);
  return {
    client: new admin_directory_v1.Admin({ ...CLIENT_DEFAULTS, auth }),
    impersonatedAdmin: subject.toLowerCase(),
  };
}

/**
 * Admin SDK Reports client (impersonating the tenant admin). Scope-isolated
 * for the same domain-wide-delegation reason as getGroupsClient: tenants that
 * haven't authorised the reports scope must keep every existing feature
 * working.
 */
function getReportsClient(
  tenant: Tenant | null,
  adminEmail?: string
): { client: admin_reports_v1.Admin; impersonatedAdmin: string } {
  const subject = impersonatedAdminFor(tenant, adminEmail);
  const auth = buildAuth(tenant, subject, [SCOPES.REPORTS_AUDIT_READONLY]);
  return {
    client: new admin_reports_v1.Admin({ ...CLIENT_DEFAULTS, auth }),
    impersonatedAdmin: subject.toLowerCase(),
  };
}

/**
 * Enterprise License Manager client (impersonating the tenant admin). Its own
 * client for the same reason the groups one is: the scope was added later,
 * and a tenant that hasn't authorised it yet must keep everything else.
 */
function getLicensingClient(tenant: Tenant | null): {
  client: licensing_v1.Licensing;
  impersonatedAdmin: string;
} {
  const subject = impersonatedAdminFor(tenant);
  const auth = buildAuth(tenant, subject, [SCOPES.LICENSING]);
  return {
    client: new licensing_v1.Licensing({ ...CLIENT_DEFAULTS, auth }),
    impersonatedAdmin: subject.toLowerCase(),
  };
}

/** Admin SDK Data Transfer client (impersonating the tenant admin). */
function getDataTransferClient(
  tenant: Tenant | null
): admin_datatransfer_v1.Admin {
  const subject = impersonatedAdminFor(tenant);
  const auth = buildAuth(tenant, subject, [SCOPES.DATA_TRANSFER]);
  return new admin_datatransfer_v1.Admin({ ...CLIENT_DEFAULTS, auth });
}

/**
 * Drive client run AS a specific user (not as the admin).
 *
 * For sharing audits we impersonate the user whose Drive we're listing —
 * domain-wide delegation lets a service account act as any user provided the
 * scope is authorised. We use the metadata-readonly scope so a compromised
 * audit can't be used to read file contents.
 */
function getDriveClient(tenant: Tenant | null, asUser: string): drive_v3.Drive {
  if (!isValidEmail(asUser)) {
    throw new ValidationError("asUser must be a valid email address");
  }
  const auth = buildAuth(tenant, asUser, [SCOPES.DRIVE_METADATA_READONLY]);
  return new drive_v3.Drive({ ...CLIENT_DEFAULTS, auth });
}

/**
 * Drive client run AS a specific user with write access. Used by the external
 * sharing remediation flow to call permissions.delete — there is no
 * narrower scope for that operation.
 */
function getDriveClientWritable(
  tenant: Tenant | null,
  asUser: string
): drive_v3.Drive {
  if (!isValidEmail(asUser)) {
    throw new ValidationError("asUser must be a valid email address");
  }
  const auth = buildAuth(tenant, asUser, [SCOPES.DRIVE_FULL]);
  return new drive_v3.Drive({ ...CLIENT_DEFAULTS, auth });
}

/**
 * Drive client run AS the tenant admin with the full Drive scope. Used as a
 * second-attempt fallback when a user-scoped permission delete is rejected
 * because the permission is inherited from a Shared Drive — domain admins
 * with the `useDomainAdminAccess: true` parameter can override the
 * inheritance restriction. See:
 * https://developers.google.com/workspace/drive/api/guides/limited-expansive-access
 */
function getDriveClientAsAdmin(tenant: Tenant | null): drive_v3.Drive {
  const subject = impersonatedAdminFor(tenant);
  const auth = buildAuth(tenant, subject, [SCOPES.DRIVE_FULL]);
  return new drive_v3.Drive({ ...CLIENT_DEFAULTS, auth });
}

export interface UserInfo {
  primaryEmail: string;
  name: {
    fullName: string;
    givenName: string;
    familyName: string;
  };
  emails: Array<{
    address: string;
    primary?: boolean;
    type?: string;
  }>;
  orgUnitPath: string;
  isAdmin: boolean;
  suspended: boolean;
}

export interface DomainInfo {
  domainName: string;
  isPrimary: boolean;
  verified: boolean;
  /**
   * A domain alias: every user automatically has an address at it, but no
   * account's primary address can live there. It is part of the organisation
   * for "is this address ours?", and not a domain a user can be moved to.
   */
  isAlias: boolean;
}

/** Look up a user by their email address. */
export async function getUser(
  tenant: Tenant | null,
  userEmail: string
): Promise<UserInfo> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  const { client } = getAdminClient(tenant);
  const res = await withGoogleRetry(
    () =>
      client.users.get(
        { userKey: userEmail, projection: "full" },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );

  const user = res.data;
  return {
    primaryEmail: user.primaryEmail || "",
    name: {
      fullName: user.name?.fullName || "",
      givenName: user.name?.givenName || "",
      familyName: user.name?.familyName || "",
    },
    emails: (user.emails as UserInfo["emails"]) || [],
    orgUnitPath: user.orgUnitPath || "/",
    isAdmin: user.isAdmin || false,
    suspended: user.suspended || false,
  };
}

/**
 * Check whether an email address already belongs to a user in the tenant.
 * Returns true if the lookup succeeds, false if Google returns 404, throws
 * for any other error so we never silently treat "we don't know" as "free".
 */
export async function userExists(
  tenant: Tenant | null,
  email: string
): Promise<boolean> {
  if (!isValidEmail(email)) {
    throw new ValidationError("email must be a valid email address");
  }
  const { client } = getAdminClient(tenant);
  try {
    await withGoogleRetry(
      () =>
        client.users.get(
          { userKey: email, projection: "basic", fields: "primaryEmail" },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
    return true;
  } catch (e: unknown) {
    if (isNotFoundError(e)) return false;
    throw e;
  }
}

/**
 * Short-TTL cache for the tenant's domain list. Chunked flows (drive-transfer
 * continuations, revoke batches, tenant-wide audits) re-derive the verified
 * set on every request, gating each chunk behind an extra serial round trip to
 * Google. Domain verification changes on the order of days, so a 60s window is
 * safe; only successful fetches are cached, and the key includes the
 * credentials + admin identity so editing a tenant can't serve another
 * tenant's domains.
 */
const DOMAINS_CACHE_TTL_MS = 60_000;
const DOMAINS_CACHE_MAX = 100;
const domainsCache = new Map<string, { at: number; domains: DomainInfo[] }>();

/** List all domains in the Google Workspace tenant. */
export async function listDomains(
  tenant: Tenant | null
): Promise<DomainInfo[]> {
  const cacheKey = `${tenant?.id ?? "env"}|${tenant?.credentialsFile ?? ""}|${
    tenant?.adminEmail ?? ""
  }`;
  const cached = domainsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < DOMAINS_CACHE_TTL_MS) {
    return cached.domains;
  }

  const { client } = getAdminClient(tenant);
  const res = await withGoogleRetry(
    () =>
      client.domains.list(
        { customer: "my_customer" },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );

  // Domain aliases come nested under the domain they mirror. They are listed
  // alongside it: mail to someone@alias.example reaches the same mailbox as
  // mail to their primary address, so treating an alias as outside the
  // organisation flagged internal forwards, shares and transfers as external.
  const domains: DomainInfo[] = [];
  const seen = new Set<string>();
  const add = (info: DomainInfo) => {
    if (!info.domainName || seen.has(info.domainName)) return;
    seen.add(info.domainName);
    domains.push(info);
  };
  for (const d of res.data.domains || []) {
    add({
      domainName: (d.domainName || "").toLowerCase(),
      isPrimary: d.isPrimary || false,
      verified: d.verified || false,
      isAlias: false,
    });
  }
  for (const d of res.data.domains || []) {
    for (const alias of d.domainAliases || []) {
      add({
        domainName: (alias.domainAliasName || "").toLowerCase(),
        isPrimary: false,
        verified: alias.verified || false,
        isAlias: true,
      });
    }
  }
  if (domainsCache.size >= DOMAINS_CACHE_MAX) {
    const oldest = domainsCache.keys().next().value;
    if (oldest !== undefined) domainsCache.delete(oldest);
  }
  domainsCache.set(cacheKey, { at: Date.now(), domains });
  return domains;
}

/**
 * Whether `email`'s domain is NOT one of the tenant's verified domains — i.e.
 * granting access/forwarding to it sends data outside the org. Fails CLOSED
 * (treats the target as external) when domains can't be enumerated, so a
 * transient error can't silently downgrade an external target to "internal" and
 * skip the confirmation gate. Shared by every flow that hands data to a target
 * user (email forwarding, calendar ownership, offboarding successor) so the
 * external-target rule can't drift between them.
 */
export async function isExternalTarget(
  tenant: Tenant | null,
  email: string
): Promise<boolean> {
  try {
    const verified = new Set(
      (await listDomains(tenant))
        .filter((d) => d.verified)
        .map((d) => d.domainName)
    );
    return !verified.has(emailDomain(email));
  } catch {
    return true;
  }
}

export interface ListedUser {
  primaryEmail: string;
  fullName: string;
  isAdmin: boolean;
  suspended: boolean;
  orgUnitPath: string;
}

/**
 * Page through all users in the tenant. Caller passes a pageToken from a
 * previous call to advance. Caps page size at 500 (Google's max for this
 * call) and asks only for the fields we need so even very small tenants get
 * snappy responses.
 *
 * The tenant-wide sharing audit walks every page; for very large tenants
 * the caller should reuse pagination or chunk by orgUnit.
 */
export async function listUsers(
  tenant: Tenant | null,
  opts: { pageToken?: string; pageSize?: number } = {}
): Promise<{ users: ListedUser[]; nextPageToken: string | null }> {
  const { client } = getAdminClient(tenant);
  const res = await withGoogleRetry(
    () =>
      client.users.list(
        {
          customer: "my_customer",
          maxResults: Math.min(500, Math.max(1, opts.pageSize ?? 500)),
          pageToken: opts.pageToken,
          orderBy: "email",
          projection: "basic",
          // Trim payload — we only care about who exists and basic status.
          fields:
            "nextPageToken, users(primaryEmail, name/fullName, isAdmin, suspended, orgUnitPath)",
        },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );

  const users: ListedUser[] = (res.data.users || []).map((u) => ({
    primaryEmail: (u.primaryEmail || "").toLowerCase(),
    fullName: u.name?.fullName || "",
    isAdmin: u.isAdmin || false,
    suspended: u.suspended || false,
    orgUnitPath: u.orgUnitPath || "/",
  }));

  return { users, nextPageToken: res.data.nextPageToken || null };
}

/**
 * Scopes the Gmail delegates API accepts. Shared by the per-mailbox delegate
 * routes and the tenant-wide reverse lookup so a scope change lands in one
 * place (and in REQUIRED_SCOPES in preflight.ts).
 */
export const GMAIL_DELEGATION_SCOPES = [
  "https://www.googleapis.com/auth/gmail.settings.sharing",
  "https://www.googleapis.com/auth/gmail.settings.basic",
] as const;

export interface DelegatedMailboxMatch {
  /** Primary email of the mailbox the delegate can access. */
  owner: string;
  ownerName: string;
  ownerSuspended: boolean;
  orgUnitPath: string;
  /** Gmail's "accepted" / "pending" for the delegate's invitation. */
  verificationStatus: string;
  /**
   * The delegate address exactly as the mailbox stores it (primary or an
   * alias) — what a `delegates.delete` for this grant has to name.
   */
  delegateAddress: string;
}

/** One (owner, delegate) pair observed while scanning, match or not. */
export interface DelegationSighting {
  owner: string;
  delegate: string;
  verificationStatus: string;
}

export interface DelegationLookupPage {
  matches: DelegatedMailboxMatch[];
  /**
   * Every delegation seen on this page of mailboxes, not just the ones for
   * the looked-up delegate. The route records these as first-seen sightings
   * so later lookups for anyone can say how long a delegation has existed.
   */
  sightings: DelegationSighting[];
  /** Mailboxes whose delegate list was read successfully. */
  scannedUsers: number;
  /**
   * Suspended accounts on this page. Google will not mint an impersonation
   * token for a suspended account, so their delegate lists cannot be read
   * and they are skipped rather than reported as errors.
   */
  skippedSuspended: number;
  /** Mailboxes Google refused to list (no Gmail licence, etc.). */
  unscanned: Array<{ owner: string; error: string }>;
  nextPageToken: string | null;
}

const DELEGATION_LOOKUP_DEFAULT_PAGE = 100;
const DELEGATION_LOOKUP_MAX_PAGE = 200;
// Each mailbox costs a token exchange plus one settings call against a
// different impersonated user, so Gmail's per-user quotas don't compete;
// the bound is on our own outbound connections and the admin token endpoint.
const DELEGATION_LOOKUP_CONCURRENCY = 6;
const DELEGATION_LOOKUP_ERROR_CHARS = 200;

/**
 * Reverse delegation lookup: which mailboxes list any of `delegateEmails` as
 * a delegate?
 *
 * Gmail only exposes delegation from the owner's side (`delegates.list` on
 * the mailbox), so the only way to answer "what can this person read?" is to
 * walk the tenant's users and ask each mailbox. One call scans one page of
 * users (`pageSize`, default 100) with a small worker pool and hands back a
 * `nextPageToken` for the caller to continue — the same stateless, resumable
 * shape as the sharing audit, so the browser can show progress and cancel.
 *
 * `delegateEmails` should hold the delegate's primary address and aliases,
 * lower-cased: Gmail stores whichever address the grant named.
 *
 * Suspended accounts are always skipped: Google refuses to impersonate one,
 * so asking would only turn every suspended user into an error row. The
 * count comes back as `skippedSuspended` so the operator knows.
 *
 * Per-mailbox failures never fail the page. A user without a Gmail licence
 * (or whose mailbox is otherwise unreadable) lands in `unscanned` with
 * Google's message so the operator knows the answer is incomplete for them.
 */
export async function findMailboxesDelegatedTo(
  tenant: Tenant | null,
  opts: {
    delegateEmails: ReadonlySet<string>;
    pageToken?: string;
    pageSize?: number;
    signal?: AbortSignal;
  }
): Promise<DelegationLookupPage> {
  if (opts.delegateEmails.size === 0) {
    throw new ValidationError("delegateEmails must name at least one address");
  }
  for (const d of opts.delegateEmails) {
    if (!isValidEmail(d)) {
      throw new ValidationError("delegateEmails must be valid email addresses");
    }
  }
  const pageSize = Math.min(
    DELEGATION_LOOKUP_MAX_PAGE,
    Math.max(1, opts.pageSize ?? DELEGATION_LOOKUP_DEFAULT_PAGE)
  );

  const page = await listUsers(tenant, {
    pageToken: opts.pageToken,
    pageSize,
  });

  const targets = page.users.filter((u) => !u.suspended);
  const skippedSuspended = page.users.length - targets.length;

  const matches: DelegatedMailboxMatch[] = [];
  const sightings: DelegationSighting[] = [];
  let scannedUsers = 0;

  const delegatesOf = async (mailbox: string) => {
    const gmail = buildGmailClient(tenant, mailbox, [...GMAIL_DELEGATION_SCOPES]);
    const res = await withGoogleRetry(
      () =>
        gmail.users.settings.delegates.list(
          { userId: "me" },
          { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
        ),
      { retryServerErrors: true, signal: opts.signal }
    );
    return res.data.delegates || [];
  };
  const unread = await askAboutEach(
    targets,
    (u) => delegatesOf(u.primaryEmail),
    (u, delegates) => {
      scannedUsers++;
      for (const d of delegates) {
        const delegate = (d.delegateEmail || "").toLowerCase();
        if (!delegate) continue;
        const verificationStatus = d.verificationStatus || "unknown";
        sightings.push({ owner: u.primaryEmail, delegate, verificationStatus });
        if (opts.delegateEmails.has(delegate)) {
          matches.push({
            owner: u.primaryEmail,
            ownerName: u.fullName,
            ownerSuspended: u.suspended,
            orgUnitPath: u.orgUnitPath,
            verificationStatus,
            delegateAddress: delegate,
          });
        }
      }
    },
    {
      concurrency: DELEGATION_LOOKUP_CONCURRENCY,
      signal: opts.signal,
      other: () => delegatesOf(getAdminClient(tenant).impersonatedAdmin),
    }
  );
  const unscanned = unread.map(({ item, error }) => ({
    owner: item.primaryEmail,
    error: errorText(error).slice(0, DELEGATION_LOOKUP_ERROR_CHARS),
  }));

  // Workers finish in whatever order Google answers; present a stable list.
  matches.sort((a, b) => a.owner.localeCompare(b.owner));
  unscanned.sort((a, b) => a.owner.localeCompare(b.owner));

  return {
    matches,
    sightings,
    scannedUsers,
    skippedSuspended,
    unscanned,
    nextPageToken: page.nextPageToken,
  };
}

/**
 * Reading Gmail's forwarding setting and filter list needs only the basic
 * settings scope. Asked for on its own, not alongside the sharing scope the
 * delegate routes use: domain-wide delegation authorises a requested set as a
 * unit, and a read-only report should not fail for want of a scope it never
 * exercises.
 */
const GMAIL_SETTINGS_READ_SCOPES = [
  "https://www.googleapis.com/auth/gmail.settings.basic",
] as const;

export const SECURITY_CHECK_DEFAULT_PAGE = 50;
export const SECURITY_CHECK_MAX_PAGE = 100;
// Accounts in flight at once. Each one costs two Gmail calls as that user (a
// separate quota per user) and one Directory call as the admin (one quota for
// the whole project), so the Directory side is what this number is sized for.
const SECURITY_CHECK_CONCURRENCY = 6;
const SECURITY_CHECK_ERROR_CHARS = 200;

function errorText(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  return message.slice(0, SECURITY_CHECK_ERROR_CHARS);
}

// -------------------------------------------------------------- Signatures

/** Reading and setting a signature needs only the basic Gmail settings scope. */
const GMAIL_SIGNATURE_SCOPES = ["https://www.googleapis.com/auth/gmail.settings.basic"];

/** The person's primary organisation entry, or the first when none is marked. */
function primaryOf<T extends { primary?: boolean | null }>(list: unknown): T | undefined {
  if (!Array.isArray(list)) return undefined;
  return (list as T[]).find((x) => x?.primary) ?? (list as T[])[0];
}

/** The directory's kinds of phone number that belong to the job, best first. */
const WORK_PHONE_TYPES = ["work", "work_mobile", "company_main", "main"];

/**
 * What the directory says about one person, for filling a signature
 * template: their name, job title, department and work phone.
 */
export async function getSignatureProfile(
  tenant: Tenant | null,
  userEmail: string
): Promise<{ profile: SignatureProfile; suspended: boolean; mailboxSetup: boolean }> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("user must be a valid email address");
  }
  const { client } = getAdminClient(tenant);
  const res = await withGoogleRetry(
    () =>
      client.users.get(
        {
          userKey: userEmail,
          projection: "basic",
          fields: "primaryEmail,name,organizations,phones,suspended,isMailboxSetup",
        },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  ).catch((e) => {
    throw isNotFoundError(e) ? new NoSuchAccountError(userEmail.toLowerCase()) : e;
  });
  const u = res.data;
  const org = primaryOf<{ primary?: boolean; title?: string; department?: string }>(u.organizations);
  const phones = Array.isArray(u.phones)
    ? (u.phones as Array<{ type?: string; primary?: boolean; value?: string }>)
    : [];
  // Work numbers only. A profile can hold a home number, or a mobile that is
  // the person's own, and a signature goes out with every message they send.
  const phone = WORK_PHONE_TYPES.map((type) =>
    phones.find((p) => p?.type === type && p.value)
  ).find(Boolean);
  return {
    profile: {
      name: u.name?.fullName || "",
      firstName: u.name?.givenName || "",
      lastName: u.name?.familyName || "",
      email: (u.primaryEmail || userEmail).toLowerCase(),
      title: org?.title || "",
      department: org?.department || "",
      phone: phone?.value || "",
    },
    suspended: u.suspended || false,
    mailboxSetup: u.isMailboxSetup !== false,
  };
}

/**
 * The address a mailbox sends from unless told otherwise, and the signature on
 * it. Usually the person's own; somebody who answers as sales@ may have set
 * that instead, and it is then the one whose signature goes out.
 */
async function defaultSendAs(
  gmail: gmail_v1.Gmail,
  userEmail: string
): Promise<{ sendAsEmail: string; signature: string }> {
  const res = await withGoogleRetry(
    () => gmail.users.settings.sendAs.list({ userId: "me" }, { timeout: ADMIN_API_TIMEOUT_MS }),
    { retryServerErrors: true }
  );
  const all = res.data.sendAs || [];
  const found =
    all.find((s) => s.isDefault) ??
    all.find((s) => s.isPrimary) ??
    all.find((s) => (s.sendAsEmail || "").toLowerCase() === userEmail.toLowerCase());
  if (!found?.sendAsEmail) {
    throw new Error(`Gmail did not list an address that ${userEmail} sends from`);
  }
  return { sendAsEmail: found.sendAsEmail, signature: found.signature || "" };
}

export interface SignaturePreview {
  profile: SignatureProfile;
  rendered: RenderedSignature;
  /** The signature the mailbox has now, as HTML. */
  current: string;
  /** The address it is on. */
  address: string;
}

function assertCanHaveSignature(
  user: string,
  account: { suspended: boolean; mailboxSetup: boolean }
) {
  if (account.suspended) {
    throw new ValidationError(
      `${user} is suspended, and Google won't open a suspended account's mail settings.`
    );
  }
  if (!account.mailboxSetup) {
    throw new ValidationError(`${user} has no Gmail mailbox, so there is no signature to set.`);
  }
}

function renderFor(template: string, profile: SignatureProfile): RenderedSignature {
  const problem = templateProblem(template);
  if (problem) throw new ValidationError(problem);
  const rendered = renderSignature(template, profile);
  if (rendered.html.length > SIGNATURE_HTML_MAX) {
    throw new ValidationError(
      `The signature for ${profile.email} comes to ${rendered.html.length} characters; Gmail's limit is ${SIGNATURE_HTML_MAX}.`
    );
  }
  return rendered;
}

/** What a template would give one person, next to what they have now. Read-only. */
export async function previewSignature(
  tenant: Tenant | null,
  userEmail: string,
  template: string
): Promise<SignaturePreview> {
  const problem = templateProblem(template);
  if (problem) throw new ValidationError(problem);
  const account = await getSignatureProfile(tenant, userEmail);
  assertCanHaveSignature(account.profile.email, account);
  const rendered = renderFor(template, account.profile);
  const gmail = buildGmailClient(tenant, account.profile.email, GMAIL_SIGNATURE_SCOPES);
  const { sendAsEmail, signature } = await defaultSendAs(gmail, account.profile.email);
  return {
    profile: account.profile,
    rendered,
    current: signature,
    address: sendAsEmail.toLowerCase(),
  };
}

/**
 * What each mailbox had before a run replaced it, for as long as the page may
 * still ask again. When the answer to a change gets lost, the page can only
 * repeat the request, and by then the mailbox has the new signature: without
 * this, the one it replaced would be gone for good.
 */
const replacedSignatures = new Map<string, { previous: string; at: number }>();
const REPLACED_KEPT_MS = 30 * 60_000;
const REPLACED_KEPT_MAX = 5_000;

function rememberReplaced(key: string, previous: string) {
  const now = Date.now();
  replacedSignatures.delete(key);
  replacedSignatures.set(key, { previous, at: now });
  // Oldest first, which is the order a Map keeps.
  for (const [k, { at }] of replacedSignatures) {
    if (replacedSignatures.size <= REPLACED_KEPT_MAX && now - at < REPLACED_KEPT_MS) break;
    replacedSignatures.delete(k);
  }
}

/**
 * Set one person's signature from a template.
 *
 * Returns what was there before, so a run can be exported and undone by hand.
 * A mailbox that already has exactly this signature is left untouched. A
 * template that leaves this person with nothing at all (every line dropped
 * out) is refused: that would silently delete the signature they have.
 *
 * `run` names the run this belongs to. Asking twice for the same person in the
 * same run gives the first request's answer.
 *
 * `earlier` names the runs before this one whose answer for this person never
 * came, oldest first. One of them may have changed the signature, and what
 * was there before it is the one to keep: that comes back as `original`,
 * beside what this run found.
 */
export async function applySignature(
  tenant: Tenant | null,
  userEmail: string,
  template: string,
  run?: string,
  earlier: readonly string[] = []
): Promise<{
  user: string;
  /** The address the signature is on. */
  address: string;
  changed: boolean;
  /** What was there before this run. */
  previous: string;
  /** What the first of the `earlier` runs to change it found there, if that is still known. */
  original?: string;
  html: string;
}> {
  const problem = templateProblem(template);
  if (problem) throw new ValidationError(problem);
  const account = await getSignatureProfile(tenant, userEmail);
  const user = account.profile.email;
  assertCanHaveSignature(user, account);
  const rendered = renderFor(template, account.profile);
  if (!rendered.html) {
    throw new ValidationError(
      `Nothing in the template applies to ${user} (their directory profile has none of its fields), so their signature was left as it is.`
    );
  }
  const gmail = buildGmailClient(tenant, user, GMAIL_SIGNATURE_SCOPES);
  const { sendAsEmail, signature: previous } = await defaultSendAs(gmail, user);
  const address = sendAsEmail.toLowerCase();
  const keyOf = (name: string) => `${tenant?.id ?? ""}|${user}|${name}`;
  const key = run ? keyOf(run) : null;
  const found = earlier.map((name) => replacedSignatures.get(keyOf(name))).find(Boolean);
  const original = found ? { original: found.previous } : {};
  if (previous === rendered.html) {
    const replaced = key ? replacedSignatures.get(key) : undefined;
    return {
      user,
      address,
      changed: replaced !== undefined,
      previous: replaced?.previous ?? previous,
      ...original,
      html: rendered.html,
    };
  }
  // Before the change, not after: it is when the change goes unanswered that
  // this is needed. What a run found first stays: Gmail may keep the signature
  // in other words than it was sent in, and the one there when the request is
  // repeated is then this run's own.
  const first = key ? replacedSignatures.get(key) : undefined;
  if (key && !first) rememberReplaced(key, previous);
  // Setting the same signature twice changes nothing, so a server error can retry.
  await withGoogleRetry(
    () =>
      gmail.users.settings.sendAs.patch(
        { userId: "me", sendAsEmail, requestBody: { signature: rendered.html } },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );
  return {
    user,
    address,
    changed: true,
    previous: first?.previous ?? previous,
    ...original,
    html: rendered.html,
  };
}

// ---------------------------------------------------------------- Licences

/** The scope the licence calls need, for messages that name it. */
export const LICENSING_SCOPE = SCOPES.LICENSING;

/** The most licence assignments asked for per request. */
const LICENSE_PAGE_SIZE = 500;

/**
 * Why licences could not be read or changed, when the reason is setup and not
 * a fault: the tenant hasn't authorised the licensing scope for the key, or
 * the licensing API is switched off in the key's Google Cloud project. Both
 * have a fix the operator can make, so the route names it instead of passing
 * on Google's wording.
 */
export type LicensingSetupProblem = "scope_missing" | "api_disabled";

export function licensingSetupProblem(e: unknown): LicensingSetupProblem | null {
  const message = e instanceof Error ? e.message : String(e ?? "");
  if (tokenAnswerOf(e) === "refused") return "scope_missing";
  const { reasons } = googleErrorInfo(e);
  if (
    reasons.includes("accessnotconfigured") ||
    reasons.includes("service_disabled") ||
    /has not been used in project|it is disabled/i.test(message)
  ) {
    return "api_disabled";
  }
  return null;
}

// The customer id never changes for a tenant, so it is looked up once.
const customerIdCache = new Map<string, string>();

/**
 * The organisation's customer id ("C01abc234"), which the licensing API wants
 * in place of the "my_customer" shorthand the Directory API accepts. Read off
 * the admin's own account, which needs no permission beyond the ones already
 * in use.
 */
async function customerIdFor(tenant: Tenant | null, signal?: AbortSignal): Promise<string> {
  const { client, impersonatedAdmin } = getAdminClient(tenant);
  const cacheKey = `${tenant?.id ?? "env"}|${tenant?.credentialsFile ?? ""}|${impersonatedAdmin}`;
  const cached = customerIdCache.get(cacheKey);
  if (cached) return cached;
  const res = await withGoogleRetry(
    () =>
      client.users.get(
        { userKey: impersonatedAdmin, projection: "basic", fields: "customerId" },
        { timeout: ADMIN_API_TIMEOUT_MS, signal }
      ),
    { retryServerErrors: true, signal }
  );
  const id = res.data.customerId;
  if (!id) {
    throw new Error(
      `Google did not return a customer id for ${impersonatedAdmin}, so licences can't be looked up.`
    );
  }
  customerIdCache.set(cacheKey, id);
  return id;
}

function toAssignment(a: licensing_v1.Schema$LicenseAssignment): LicenseAssignment {
  return {
    user: (a.userId || "").toLowerCase(),
    productId: a.productId || "",
    productName: a.productName || a.productId || "",
    skuId: a.skuId || "",
    skuName: a.skuName || a.skuId || "",
  };
}

/**
 * One page of the accounts holding a licence of one product.
 *
 * `unavailable` is true when Google doesn't recognise the product for this
 * organisation (400 or 404). The list of products asked about is fixed and
 * most organisations have only one or two of them, so that is an ordinary
 * answer, not an error.
 */
export async function listLicenseAssignments(
  tenant: Tenant | null,
  opts: { productId: string; pageToken?: string; signal?: AbortSignal }
): Promise<{
  assignments: LicenseAssignment[];
  nextPageToken: string | null;
  unavailable: boolean;
}> {
  if (!isKnownProduct(opts.productId)) {
    throw new ValidationError("product is not one Open Admin asks about");
  }
  const customerId = await customerIdFor(tenant, opts.signal);
  const { client } = getLicensingClient(tenant);
  try {
    const res = await withGoogleRetry(
      () =>
        client.licenseAssignments.listForProduct(
          {
            productId: opts.productId,
            customerId,
            maxResults: LICENSE_PAGE_SIZE,
            pageToken: opts.pageToken,
          },
          { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
        ),
      { retryServerErrors: true, signal: opts.signal }
    );
    return {
      assignments: (res.data.items || []).map(toAssignment).filter((a) => a.user && a.skuId),
      nextPageToken: res.data.nextPageToken || null,
      unavailable: false,
    };
  } catch (e) {
    const status = googleHttpStatus(e);
    // Only on the first page: a 400 further in is a bad page token, a fault.
    if (!opts.pageToken && (status === 400 || status === 404) && !licensingSetupProblem(e)) {
      return { assignments: [], nextPageToken: null, unavailable: true };
    }
    throw e;
  }
}

function requireLicenseTarget(input: { user: string; productId: string; skuId: string }) {
  const user = String(input.user ?? "").trim().toLowerCase();
  if (!isValidEmail(user)) throw new ValidationError("user must be a valid email address");
  if (!isKnownProduct(input.productId)) {
    throw new ValidationError("productId is not one Open Admin asks about");
  }
  if (!isValidSkuId(input.skuId)) throw new ValidationError("skuId is not a licence id");
  return { user, productId: input.productId, skuId: input.skuId };
}

/**
 * Give an account a licence. Never retried on a server error: the first
 * attempt may have gone through, and a licence is something that is paid for.
 */
export async function assignLicense(
  tenant: Tenant | null,
  input: { user: string; productId: string; skuId: string }
): Promise<LicenseAssignment> {
  const { user, productId, skuId } = requireLicenseTarget(input);
  const { client } = getLicensingClient(tenant);
  const res = await withGoogleRetry(
    () =>
      client.licenseAssignments.insert(
        { productId, skuId, requestBody: { userId: user } },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: false }
  );
  const assigned = toAssignment(res.data);
  return {
    user: assigned.user || user,
    productId: assigned.productId || productId,
    productName: assigned.productName || productId,
    skuId: assigned.skuId || skuId,
    skuName: assigned.skuName || skuId,
  };
}

/**
 * Take a licence away from an account.
 *
 * The account Open Admin acts as is refused: without its licence it loses the
 * services this tool reaches through it. The licence is read first, and if
 * the account no longer holds exactly this one the request is refused rather
 * than removing something nobody confirmed. With `becauseIdle`, so is an
 * account that turns out to have been signed in to lately.
 */
export async function removeLicense(
  tenant: Tenant | null,
  input: { user: string; productId: string; skuId: string; becauseIdle?: boolean }
): Promise<{ user: string; skuName: string }> {
  const { user, productId, skuId } = requireLicenseTarget(input);
  const { client, impersonatedAdmin } = getLicensingClient(tenant);
  if (user === impersonatedAdmin) {
    throw new ValidationError(
      `${user} is the admin account Open Admin acts as. Removing its licence would cut off the services this tool works through.`
    );
  }
  if (input.becauseIdle) {
    const account = await getDirectoryAccount(getAdminClient(tenant).client, user);
    const idleDays = inactiveFinding(account, Date.now())?.idleDays ?? 0;
    if (!account.suspended && !account.archived && idleDays < LICENSE_IDLE_DAYS) {
      throw new LicenseChangedError(
        `${user} last signed in on ${(account.lastLoginTime ?? "").slice(0, 10) || "an unknown date"}, which is more recent than Google's list of accounts said, so the licence was left alone.`
      );
    }
  }
  let held: LicenseAssignment;
  try {
    const res = await withGoogleRetry(
      () =>
        client.licenseAssignments.get(
          { productId, skuId, userId: user },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
    held = toAssignment(res.data);
  } catch (e) {
    if (isNotFoundError(e)) {
      throw new LicenseChangedError(
        `${user} doesn't hold that licence any more. Check licences again to see the current state.`
      );
    }
    throw e;
  }
  // Deleting what is already gone changes nothing, so a server error can retry.
  // When it had gone through all the same, the retry finds nothing left.
  try {
    await withGoogleRetry(
      () =>
        client.licenseAssignments.delete(
          { productId, skuId, userId: user },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
  } catch (e) {
    if (!isNotFoundError(e)) throw e;
  }
  return { user, skuName: held.skuName || skuId };
}

/** The facts about an account that the audits reason from. */
const DIRECTORY_ACCOUNT_FIELDS =
  "primaryEmail, name/fullName, orgUnitPath, isAdmin, isDelegatedAdmin, suspended, " +
  "archived, isEnrolledIn2Sv, isEnforcedIn2Sv, lastLoginTime, creationTime, isMailboxSetup";

function toDirectoryAccount(u: admin_directory_v1.Schema$User): DirectoryAccount {
  return {
    primaryEmail: (u.primaryEmail || "").toLowerCase(),
    fullName: u.name?.fullName || "",
    orgUnitPath: u.orgUnitPath || "/",
    isAdmin: u.isAdmin || false,
    isDelegatedAdmin: u.isDelegatedAdmin || false,
    suspended: u.suspended || false,
    archived: u.archived || false,
    enrolledIn2Sv: u.isEnrolledIn2Sv || false,
    enforcedIn2Sv: u.isEnforcedIn2Sv || false,
    lastLoginTime: u.lastLoginTime || null,
    creationTime: u.creationTime || null,
    // Absent means Google did not say; only an explicit false skips the mailbox.
    mailboxSetup: u.isMailboxSetup !== false,
  };
}

/**
 * One account, asked for by itself. The last sign-in in a listing of the
 * directory can be out of date, by Google's own account; this one isn't. Worth
 * a request before calling somebody idle, or acting on it.
 */
async function getDirectoryAccount(
  client: admin_directory_v1.Admin,
  email: string,
  signal?: AbortSignal
): Promise<DirectoryAccount> {
  const res = await withGoogleRetry(
    () =>
      client.users.get(
        { userKey: email, projection: "basic", fields: DIRECTORY_ACCOUNT_FIELDS },
        { timeout: ADMIN_API_TIMEOUT_MS, signal }
      ),
    { retryServerErrors: true, signal }
  );
  return toDirectoryAccount(res.data);
}

/** The most accounts one directory page may hold (Google's own limit). */
export const DIRECTORY_MAX_PAGE = 500;

/**
 * One page of the directory, with the facts about each account that the
 * audits reason from: whether it is suspended or archived, its admin roles,
 * its 2-Step Verification state and when it was last signed in to.
 *
 * Read-only. Suspended and archived accounts are included; callers decide
 * what to make of them.
 */
export async function listDirectoryAccounts(
  tenant: Tenant | null,
  opts: { pageToken?: string; pageSize?: number; signal?: AbortSignal } = {}
): Promise<{ accounts: DirectoryAccount[]; nextPageToken: string | null }> {
  const { client } = getAdminClient(tenant);
  const pageSize = Math.min(DIRECTORY_MAX_PAGE, Math.max(1, opts.pageSize ?? DIRECTORY_MAX_PAGE));
  const listed = await withGoogleRetry(
    () =>
      client.users.list(
        {
          customer: "my_customer",
          maxResults: pageSize,
          pageToken: opts.pageToken,
          orderBy: "email",
          projection: "basic",
          fields: `nextPageToken, users(${DIRECTORY_ACCOUNT_FIELDS})`,
        },
        { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
      ),
    { retryServerErrors: true, signal: opts.signal }
  );

  const accounts = (listed.data.users || []).map(toDirectoryAccount);
  return { accounts, nextPageToken: listed.data.nextPageToken || null };
}

/**
 * One page of the tenant-wide Security Check.
 *
 * Lists a page of accounts with the sign-in facts the Directory API already
 * holds, then, for every account someone can still sign in to, reads the two
 * places a mailbox can send mail elsewhere (the auto-forwarding setting and
 * any filter with a forward action) and the apps the account has granted
 * access to. The rules that turn those facts into findings live in
 * security-check.ts.
 *
 * Read-only against Google. Stateless and resumable like the delegate lookup:
 * the caller chains on `nextPageToken`, which gives the browser progress and a
 * way to stop.
 *
 * A failure on one account never fails the page. It is reported against that
 * account (`mailboxErrors`, `appErrors`) so the operator knows where the answer
 * is incomplete; a report that quietly skipped the accounts it could not read
 * would say "nothing found" about exactly the ones worth a second look. A
 * mailbox that answers one of its two questions still contributes what it
 * answered.
 *
 * `verifiedDomains` decides what counts as outside the organisation, and `now`
 * is passed in so the inactivity arithmetic can be tested.
 */
export async function scanSecurityPage(
  tenant: Tenant | null,
  opts: {
    verifiedDomains: ReadonlySet<string>;
    pageToken?: string;
    pageSize?: number;
    now?: number;
    signal?: AbortSignal;
  }
): Promise<SecurityCheckPage> {
  const pageSize = Math.min(
    SECURITY_CHECK_MAX_PAGE,
    Math.max(1, opts.pageSize ?? SECURITY_CHECK_DEFAULT_PAGE)
  );
  const now = opts.now ?? Date.now();
  const { client, impersonatedAdmin } = getAdminClient(tenant);

  const { accounts, nextPageToken } = await listDirectoryAccounts(tenant, {
    pageToken: opts.pageToken,
    pageSize,
    signal: opts.signal,
  });
  const active = accounts.filter(
    (a) => a.primaryEmail && isActiveAccount(a)
  );

  const page: SecurityCheckPage = {
    accounts: accounts.length,
    skippedSuspended: accounts.length - active.length,
    activeAccounts: active.length,
    admins: active.filter(isAdminAccount).length,
    withoutTwoStep: [],
    inactive: [],
    mailboxesChecked: 0,
    withoutMailbox: 0,
    externalForwarding: [],
    internalForwards: 0,
    mailboxErrors: [],
    appsChecked: 0,
    apps: [],
    appErrors: [],
    nextPageToken,
  };

  for (const account of active) {
    const twoStep = twoStepFinding(account);
    if (twoStep) page.withoutTwoStep.push(twoStep);
  }

  /** Only who looks idle in the listing is asked for by itself. */
  const checkSignIn = async (account: DirectoryAccount) => {
    const listed = inactiveFinding(account, now);
    if (!listed) return;
    try {
      const own = await getDirectoryAccount(client, account.primaryEmail, opts.signal);
      const sure = inactiveFinding(
        { ...account, lastLoginTime: own.lastLoginTime, creationTime: own.creationTime ?? account.creationTime },
        now
      );
      if (sure) page.inactive.push(sure);
    } catch (e) {
      if (isAbortError(e)) throw e;
      page.inactive.push(listed);
    }
  };

  const apps = new Map<string, AppGrant>();

  const call = { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal };
  const retry = { retryServerErrors: true, signal: opts.signal };

  type MailboxAnswer = {
    forwarding: PromiseSettledResult<{ data: gmail_v1.Schema$AutoForwarding }>;
    filters: PromiseSettledResult<{ data: gmail_v1.Schema$ListFiltersResponse }>;
  };
  // What was read of a mailbox counts even when the other half could not be.
  const lastRead = new Map<string, MailboxAnswer>();
  const askMailbox = async (email: string): Promise<MailboxAnswer> => {
    const gmail = buildGmailClient(tenant, email, [...GMAIL_SETTINGS_READ_SCOPES]);
    const [forwarding, filters] = await Promise.allSettled([
      withGoogleRetry(
        () => gmail.users.settings.getAutoForwarding({ userId: "me" }, call),
        retry
      ),
      withGoogleRetry(
        () => gmail.users.settings.filters.list({ userId: "me" }, call),
        retry
      ),
    ]);
    const reasons = [forwarding, filters].flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    // A cancelled request is the caller's doing, not a mailbox problem.
    const cancelled = reasons.find(isAbortError);
    if (cancelled) throw cancelled;
    const answer = { forwarding, filters };
    lastRead.set(email, answer);
    if (reasons.length > 0) throw reasons.find(isPassingFailure) ?? reasons[0];
    return answer;
  };
  const takeMailbox = (account: DirectoryAccount, { forwarding, filters }: MailboxAnswer) => {
    const found = forwardingFindings(
      account,
      forwarding.status === "fulfilled" ? (forwarding.value.data as RawAutoForwarding) : null,
      filters.status === "fulfilled" ? ((filters.value.data.filter || []) as RawFilter[]) : [],
      opts.verifiedDomains
    );
    page.externalForwarding.push(...found.external);
    page.internalForwards += found.internal;

    const failed: string[] = [];
    if (forwarding.status === "rejected") {
      failed.push(`forwarding setting: ${errorText(forwarding.reason)}`);
    }
    if (filters.status === "rejected") {
      failed.push(`filters: ${errorText(filters.reason)}`);
    }
    if (failed.length > 0) {
      page.mailboxErrors.push({
        user: account.primaryEmail,
        error: failed.join("; ").slice(0, SECURITY_CHECK_ERROR_CHARS * 2),
      });
    }
    if (failed.length < 2) page.mailboxesChecked++;
  };

  const askApps = async (email: string): Promise<admin_directory_v1.Schema$Token[]> => {
    const res = await withGoogleRetry(
      () =>
        client.tokens.list(
          {
            userKey: email,
            fields: "items(clientId, displayText, scopes, anonymous, nativeApp)",
          },
          call
        ),
      retry
    );
    return res.data.items || [];
  };
  const takeApps = (account: DirectoryAccount, tokens: admin_directory_v1.Schema$Token[]) => {
    page.appsChecked++;
    for (const token of tokens) {
      const clientId = token.clientId || "";
      if (!clientId) continue;
      const grant = apps.get(clientId) ?? {
        clientId,
        name: token.displayText || "",
        scopes: [],
        anonymous: false,
        nativeApp: false,
        users: [],
      };
      grant.scopes = [...new Set([...grant.scopes, ...(token.scopes || [])])];
      grant.anonymous = grant.anonymous || token.anonymous === true;
      grant.nativeApp = grant.nativeApp || token.nativeApp === true;
      if (!grant.name && token.displayText) grant.name = token.displayText;
      grant.users.push(account.primaryEmail);
      apps.set(clientId, grant);
    }
  };

  const withMailbox = active.filter((account) => account.mailboxSetup);
  page.withoutMailbox += active.length - withMailbox.length;
  const each = { concurrency: SECURITY_CHECK_CONCURRENCY, signal: opts.signal };
  const [mailboxes, appLists] = await Promise.all([
    askAboutEach(withMailbox, (a) => askMailbox(a.primaryEmail), takeMailbox, {
      ...each,
      other: () => askMailbox(impersonatedAdmin),
    }),
    askAboutEach(active, (a) => askApps(a.primaryEmail), takeApps, {
      ...each,
      other: () => askApps(impersonatedAdmin),
    }),
    askAboutEach(active, checkSignIn, () => {}, {
      ...each,
      other: () => getDirectoryAccount(client, impersonatedAdmin, opts.signal),
    }),
  ]);
  for (const { item, error } of mailboxes) {
    const answer = lastRead.get(item.primaryEmail);
    if (answer) takeMailbox(item, answer);
    else page.mailboxErrors.push({ user: item.primaryEmail, error: errorText(error) });
  }
  for (const { item, error } of appLists) {
    page.appErrors.push({ user: item.primaryEmail, error: errorText(error) });
  }

  // Workers finish in whatever order Google answers; present stable lists.
  const byUser = <T extends { user: string }>(a: T, b: T) =>
    a.user.localeCompare(b.user);
  page.inactive.sort(byUser);
  page.externalForwarding.sort(
    (a, b) => byUser(a, b) || a.target.localeCompare(b.target)
  );
  page.mailboxErrors.sort(byUser);
  page.appErrors.sort(byUser);
  page.apps = [...apps.values()]
    .map((g) => ({ ...g, scopes: [...g.scopes].sort(), users: [...g.users].sort() }))
    .sort((a, b) => a.clientId.localeCompare(b.clientId));

  return page;
}

/**
 * Turn off a mailbox's auto-forwarding.
 *
 * Reads the setting first and does nothing if forwarding is already off, or if
 * it now points somewhere other than `expectedTarget`: the operator confirmed
 * a specific forward they saw in a scan, and a mailbox that has changed since
 * deserves a fresh look rather than a blind write.
 *
 * Writing the forwarding setting needs the sharing scope; the basic scope the
 * scan reads with can't.
 */
export async function disableAutoForwarding(
  tenant: Tenant | null,
  userEmail: string,
  expectedTarget: string
): Promise<{ changed: boolean; previousTarget: string | null }> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  // Reading the setting needs gmail.settings.basic (Google does not accept
  // gmail.settings.sharing for the read); changing it needs .sharing.
  const gmail = buildGmailClient(tenant, userEmail, [
    ...GMAIL_SETTINGS_READ_SCOPES,
    "https://www.googleapis.com/auth/gmail.settings.sharing",
  ]);
  const current = await withGoogleRetry(
    () =>
      gmail.users.settings.getAutoForwarding(
        { userId: "me" },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );
  const target = (current.data.emailAddress || "").trim().toLowerCase();
  if (!current.data.enabled) return { changed: false, previousTarget: null };
  if (target !== expectedTarget.trim().toLowerCase()) {
    throw new SecurityFixStaleError(
      `This mailbox now forwards to ${target || "a different address"}, not ` +
        `${expectedTarget}. Run the check again before changing it.`
    );
  }
  // Setting the forwarding state is idempotent, so a 5xx blip can retry.
  await withGoogleRetry(
    () =>
      gmail.users.settings.updateAutoForwarding(
        { userId: "me", requestBody: { enabled: false } },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );
  return { changed: true, previousTarget: target };
}

/**
 * Delete one Gmail filter that forwards mail to `expectedTarget`.
 *
 * The filter is fetched first and deleted only if it still forwards there. A
 * filter id names exactly one filter (editing one replaces it under a new id),
 * so this is a guard against acting on a stale or mistaken id, never a way to
 * delete some other filter. One that is already gone counts as done.
 */
export async function deleteForwardingFilter(
  tenant: Tenant | null,
  userEmail: string,
  filterId: string,
  expectedTarget: string
): Promise<{ changed: boolean }> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(filterId)) {
    throw new ValidationError("filterId is malformed");
  }
  const gmail = buildGmailClient(tenant, userEmail, [
    ...GMAIL_SETTINGS_READ_SCOPES,
  ]);
  let forward: string;
  try {
    const found = await withGoogleRetry(
      () =>
        gmail.users.settings.filters.get(
          { userId: "me", id: filterId },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
    forward = (found.data.action?.forward || "").trim().toLowerCase();
  } catch (e) {
    if (isNotFoundError(e)) return { changed: false };
    throw e;
  }
  if (forward !== expectedTarget.trim().toLowerCase()) {
    throw new SecurityFixStaleError(
      "That filter no longer forwards to " +
        `${expectedTarget}. Run the check again before changing it.`
    );
  }
  try {
    await withGoogleRetry(
      () =>
        gmail.users.settings.filters.delete(
          { userId: "me", id: filterId },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
  } catch (e) {
    if (isNotFoundError(e)) return { changed: false };
    throw e;
  }
  return { changed: true };
}

/**
 * Revoke one app's access for one account. An app the account no longer has
 * connected counts as done. The person can connect the app again unless it is
 * blocked in the Admin console; this removes the access it holds today.
 */
export async function revokeAppForUser(
  tenant: Tenant | null,
  userEmail: string,
  clientId: string
): Promise<{ changed: boolean }> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  if (!clientId || clientId.length > 300 || /[\s/?#]/.test(clientId)) {
    throw new ValidationError("clientId is malformed");
  }
  const { client } = getAdminClient(tenant);
  try {
    await withGoogleRetry(
      () =>
        client.tokens.delete(
          { userKey: userEmail, clientId },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
  } catch (e) {
    if (isNotFoundError(e)) return { changed: false };
    throw e;
  }
  return { changed: true };
}

/**
 * The admin log's names for a domain-wide delegation grant and its removal
 * (Admin console: Security, API controls, Manage Domain Wide Delegation).
 */
const DELEGATION_EVENTS = [
  ["AUTHORIZE_API_CLIENT_ACCESS", "authorize"],
  ["REMOVE_API_CLIENT_ACCESS", "remove"],
] as const;

// Far more than any tenant changes delegation in six months. Past this the
// caller is told the list is cut short rather than waiting on an endless log.
const DELEGATION_MAX_PAGES = 5;
const DELEGATION_PAGE_SIZE = 1000;

/**
 * The client id of the service account this tenant runs as, or null when the
 * key file doesn't carry one. It is the id a domain-wide delegation entry is
 * filed under, which is how the Security Check recognises its own entry.
 */
export function serviceAccountClientId(tenant: Tenant | null): string | null {
  const credFile =
    tenant?.credentialsFile ||
    process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE;
  if (!credFile) return null;
  try {
    const id = loadCredentials(credFile).client_id;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------- Connection check reads

/** One Google API, and whether a read through it worked. */
export interface ApiProbe {
  /** The API's service name, as in REQUIRED_APIS. */
  id: string;
  /**
   * "ok": the read worked. "disabled": Google said the API is switched off
   * in the key's project. "unknown": the read failed some other way, which
   * says nothing about the API.
   */
  state: "ok" | "disabled" | "unknown";
}

/**
 * What Google says the address Open Admin acts as is. "none" is an address it
 * does not accept as an administrator: an ordinary user, or an admin whose
 * role can't read users. Google refuses both in the same words, so what is
 * said about it has to be true of both.
 */
export type AdminRole = "super" | "delegated" | "none";

/**
 * The licence the connection check asks about: Business Starter, the most
 * common one. Which it is hardly matters, since "not held" answers the
 * question just as well.
 */
const LICENSING_PROBE = { productId: "Google-Apps", skuId: "1010020027" } as const;

const PROBE_TIMEOUT_MS = 10_000;
/** For a whole probe, token included. */
const PROBE_DEADLINE_MS = 15_000;

function apiIsDisabled(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e ?? "");
  const { reasons } = googleErrorInfo(e);
  return (
    reasons.includes("accessnotconfigured") ||
    reasons.includes("service_disabled") ||
    /has not been used in project|it is disabled/i.test(message)
  );
}

/**
 * Google refusing an admin request because of who is asking. Not every 403 is
 * that: the same status carries "slow down" and "out of quota", which say
 * nothing about the account, and reading one of those as "not an
 * administrator" sent people to change an address that was right.
 */
function isNotAnAdmin(e: unknown): boolean {
  if (googleHttpStatus(e) !== 403 || isQuotaRefusal(e) || apiIsDisabled(e)) return false;
  return /not authorized to access this resource/i.test(e instanceof Error ? e.message : "");
}

/**
 * One small read through each Google API the granted permissions reach, as
 * the tenant's admin, to find an API that is switched off in the key's
 * project and to learn whether the admin address is an administrator.
 *
 * `granted` is the set of scopes the token check found authorised, as
 * requested (so the read-only directory scope for an audits-only tenant). An
 * API whose scopes were not all granted is not read at all: its token would
 * be refused, and the token check has already said so.
 *
 * Each read uses a scope set a real page already uses, so the tokens are
 * shared with them and nothing new is asked of Google. Nothing is changed.
 *
 * Always finishes: a read that has not ended after 15 seconds counts as one
 * that said nothing.
 */
export async function probeEnabledApis(
  tenant: Tenant,
  granted: ReadonlySet<string>
): Promise<{ apis: ApiProbe[]; adminRole: AdminRole | null }> {
  const set = tenant.permissionSet;
  const has = (...scopes: string[]) => scopes.every((s) => granted.has(scopeForSet(s, set)));
  const call = { timeout: PROBE_TIMEOUT_MS };
  let adminRole: AdminRole | null = null;

  const probes: Array<{ id: string; run: () => Promise<unknown> }> = [];
  if (has(SCOPES.USER, SCOPES.USER_SECURITY, SCOPES.DOMAIN_READONLY)) {
    probes.push({
      id: "admin.googleapis.com",
      run: async () => {
        const { client, impersonatedAdmin } = getAdminClient(tenant);
        try {
          const res = await client.users.get(
            { userKey: impersonatedAdmin, fields: "isAdmin,isDelegatedAdmin" },
            call
          );
          adminRole = res.data.isAdmin
            ? "super"
            : res.data.isDelegatedAdmin
              ? "delegated"
              : "none";
        } catch (e) {
          // Reading your own account through the admin view is refused to
          // anyone who is not an administrator, and that is the answer.
          if (isNotAnAdmin(e)) {
            adminRole = "none";
            return;
          }
          throw e;
        }
      },
    });
  }
  if (has("https://www.googleapis.com/auth/gmail.settings.basic")) {
    probes.push({
      id: "gmail.googleapis.com",
      run: () =>
        buildGmailClient(tenant, tenant.adminEmail, [
          ...GMAIL_SETTINGS_READ_SCOPES,
        ]).users.settings.getAutoForwarding({ userId: "me" }, call),
    });
  }
  if (has(SCOPES.DRIVE_METADATA_READONLY)) {
    probes.push({
      id: "drive.googleapis.com",
      run: () =>
        getDriveClient(tenant, tenant.adminEmail).about.get(
          { fields: "user(emailAddress)" },
          call
        ),
    });
  }
  if (has("https://www.googleapis.com/auth/calendar")) {
    probes.push({
      id: "calendar-json.googleapis.com",
      run: () =>
        buildCalendarClient(tenant, tenant.adminEmail).calendarList.list(
          { maxResults: 1, fields: "items(id)" },
          call
        ),
    });
  }
  if (has(SCOPES.LICENSING)) {
    probes.push({
      id: "licensing.googleapis.com",
      run: async () => {
        const { client, impersonatedAdmin } = getLicensingClient(tenant);
        try {
          await client.licenseAssignments.get(
            { ...LICENSING_PROBE, userId: impersonatedAdmin, fields: "skuId" },
            call
          );
        } catch (e) {
          // "This account doesn't hold that licence" is an answer from an API
          // that is switched on, which is all this asks.
          const status = googleHttpStatus(e);
          if (status !== 400 && status !== 404 && status !== 412) throw e;
        }
      },
    });
  }

  const apis = await Promise.all(
    probes.map(async ({ id, run }): Promise<ApiProbe> => {
      try {
        await withDeadline(run(), PROBE_DEADLINE_MS, "The read was not answered in time");
        return { id, state: "ok" };
      } catch (e) {
        return { id, state: apiIsDisabled(e) ? "disabled" : "unknown" };
      }
    })
  );
  return { apis, adminRole };
}

/**
 * Every change to domain-wide delegation the admin log still holds: each time
 * a client was authorised (with which scopes, by whom) and each removal.
 *
 * Google gives an app no way to read the delegation list itself; that lives
 * only in the Admin console. The log is the nearest thing, and it is a history,
 * not a snapshot: a client authorised before the log's reach (about six
 * months) and never touched since is simply absent. Callers must say so
 * rather than present the result as the full list.
 *
 * Read-only, as the admin, with the reports scope alone.
 */
export async function listDelegationChanges(
  tenant: Tenant | null,
  opts: { now?: number; signal?: AbortSignal } = {}
): Promise<{ events: DelegationEvent[]; truncated: boolean }> {
  const { client } = getReportsClient(tenant);
  const startTime = new Date(
    (opts.now ?? Date.now()) - DELEGATION_WINDOW_DAYS * 86_400_000
  ).toISOString();

  const events: DelegationEvent[] = [];
  let truncated = false;

  for (const [eventName, kind] of DELEGATION_EVENTS) {
    let pageToken: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= DELEGATION_MAX_PAGES) {
        truncated = true;
        break;
      }
      const res = await withGoogleRetry(
        () =>
          client.activities.list(
            {
              userKey: "all",
              applicationName: "admin",
              eventName,
              startTime,
              maxResults: DELEGATION_PAGE_SIZE,
              pageToken,
            },
            { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
          ),
        { retryServerErrors: true, signal: opts.signal }
      );

      for (const item of res.data.items || []) {
        const time = item.id?.time || "";
        const actor = item.actor?.email || item.actor?.callerType || "(unknown)";
        for (const ev of item.events || []) {
          // The filter is Google's; this is ours, in case an item carries
          // other events alongside the one that matched.
          if (ev.name !== eventName) continue;
          let clientId = "";
          let scopes: string[] = [];
          for (const p of ev.parameters || []) {
            if (p.name === "API_CLIENT_NAME") clientId = (p.value || "").trim();
            if (p.name === "API_SCOPES") {
              scopes = parseScopeList(p.multiValue ?? p.value);
            }
          }
          if (!clientId || !time) continue;
          events.push({
            time,
            actor,
            kind,
            clientId,
            scopes: kind === "authorize" ? scopes : [],
          });
        }
      }

      pageToken = res.data.nextPageToken || undefined;
      if (!pageToken) break;
    }
  }

  return { events, truncated };
}

/**
 * Change a user's primary domain. (Checked beforehand, and the new address
 * reported is the one Google gives back — see the domain-change route handler
 * for the full safety story.)
 */
export async function changePrimaryDomain(
  tenant: Tenant | null,
  currentEmail: string,
  newDomain: string,
  newUsername?: string
): Promise<{
  previousEmail: string;
  newEmail: string;
  verifiedNewPrimary: string;
}> {
  if (!isValidEmail(currentEmail)) {
    throw new ValidationError("currentEmail must be a valid email address");
  }
  if (!isValidDomain(newDomain)) {
    throw new ValidationError("newDomain must be a valid domain");
  }
  if (newUsername !== undefined && newUsername !== "" && !isValidUsername(newUsername)) {
    throw new ValidationError("newUsername contains invalid characters");
  }

  const { client, impersonatedAdmin } = getAdminClient(tenant);

  const currentLower = currentEmail.toLowerCase();
  if (currentLower === impersonatedAdmin) {
    throw new ValidationError(
      "Refusing to change the primary email of the admin account this tool is impersonating — that would break subsequent admin operations. Use the Google Admin Console for this change."
    );
  }

  const domains = await listDomains(tenant);
  const targetDomain = domains.find(
    (d) => d.domainName === newDomain.toLowerCase()
  );
  if (!targetDomain) {
    throw new ValidationError(`Domain "${newDomain}" is not configured in this tenant`);
  }
  if (!targetDomain.verified) {
    throw new ValidationError(`Domain "${newDomain}" is not verified — refusing to change primary email to an unverified domain`);
  }
  if (targetDomain.isAlias) {
    throw new ValidationError(
      `Domain "${newDomain}" is a domain alias. Every user already has an address there, but a primary email can only be on a full domain of the tenant.`
    );
  }

  // `userKey` resolves aliases to the same account, so the string compare above
  // can miss an alias of the admin. Resolve the canonical record: it doubles as
  // the existence check and lets us re-check the real primary email.
  let targetInfo: UserInfo;
  try {
    targetInfo = await getUser(tenant, currentEmail);
  } catch (e) {
    if (isNotFoundError(e)) throw new NoSuchAccountError(currentLower);
    throw e;
  }
  const primaryLower = targetInfo.primaryEmail.toLowerCase();
  if (primaryLower === impersonatedAdmin) {
    throw new ValidationError(
      "Refusing to change the primary email of the admin account this tool is impersonating — that would break subsequent admin operations. Use the Google Admin Console for this change."
    );
  }

  // Built from the account's own address, not from what was typed: typing one
  // of the person's aliases must not rename them to the alias's name.
  const username = newUsername || primaryLower.split("@")[0];
  const newEmail = `${username}@${newDomain}`.toLowerCase();
  if (newEmail === primaryLower) {
    throw new ValidationError("New email is the same as the current email");
  }

  // `userKey` resolves aliases, so a plain existence check would also match
  // the target user's OWN alias on the new domain — a case Google happily
  // accepts for a primary-email change (the alias is promoted). Only treat
  // the address as taken when it resolves to a DIFFERENT account.
  let conflictOwner: string | null = null;
  try {
    const res = await withGoogleRetry(
      () =>
        client.users.get(
          { userKey: newEmail, projection: "basic", fields: "primaryEmail" },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
    conflictOwner = (res.data.primaryEmail || "").toLowerCase();
  } catch (e) {
    if (!isNotFoundError(e)) throw e;
  }
  if (conflictOwner !== null && conflictOwner !== primaryLower) {
    throw new UserAlreadyExistsError(
      `"${newEmail}" is already in use by another user. Pick a different username or domain.`
    );
  }

  // 429-only retry: a rate-limited rename never reached Google's store, so
  // backing off is safe, while a 5xx might have committed the rename and a
  // blind retry would then fail confusingly on the old userKey.
  let changed: admin_directory_v1.Schema$User | null = null;
  try {
    changed = (
      await withGoogleRetry(
        () =>
          client.users.update(
            {
              userKey: primaryLower,
              requestBody: { primaryEmail: newEmail },
            },
            { timeout: ADMIN_API_TIMEOUT_MS }
          ),
        { retryServerErrors: false }
      )
    ).data;
  } catch (e) {
    if (judgeFailure(e).applied === "no") throw e;
    // No proper answer: see for ourselves, below.
  }
  // Google's answer to the change is the account as it is now. Asked for by
  // its new address instead, the account may not be found for some minutes,
  // and a rename that had worked was then reported as failed. Without an
  // answer it is asked for by the old one, which it keeps as an alias.
  if (!changed?.primaryEmail) {
    changed = (
      await withGoogleRetry(
        () =>
          client.users.get(
            { userKey: primaryLower, projection: "basic", fields: "primaryEmail" },
            { timeout: ADMIN_API_TIMEOUT_MS }
          ),
        { retryServerErrors: true }
      )
    ).data;
    if ((changed.primaryEmail || "").toLowerCase() === primaryLower) {
      throw new Error(
        `Google did not confirm the change, and the address is still ${primaryLower}. Look the person up again in a few minutes before trying once more.`
      );
    }
  }

  return {
    previousEmail: primaryLower,
    newEmail,
    verifiedNewPrimary: (changed.primaryEmail || "").toLowerCase(),
  };
}

// ---------------------------------------------------------------------------
// Offboarding primitives
// ---------------------------------------------------------------------------

// The characters a temporary password is drawn from. Look-alikes (0/O, 1/l/I)
// are left out because a temporary password is read off a screen and typed,
// or read out over the phone.
const TEMP_PASSWORD_ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const TEMP_PASSWORD_SYMBOLS = "-_.!?";
export const TEMP_PASSWORD_LENGTH = 16;

/**
 * A temporary password: long, random, and typeable. Always contains an upper
 * and a lower case letter, a digit and a symbol, so it passes any complexity
 * rule a tenant has set. It is meant to be used once: every account given one
 * is also made to choose its own at the next sign-in.
 */
export function generateTemporaryPassword(
  randomInt: (max: number) => number = (max) => randomIntBelow(max)
): string {
  const pick = (chars: string) => chars[randomInt(chars.length)];
  const upper = TEMP_PASSWORD_ALPHABET.slice(0, 24);
  const lower = TEMP_PASSWORD_ALPHABET.slice(24, 49);
  const digits = TEMP_PASSWORD_ALPHABET.slice(49);
  const chars = [pick(upper), pick(lower), pick(digits), pick(TEMP_PASSWORD_SYMBOLS)];
  while (chars.length < TEMP_PASSWORD_LENGTH) chars.push(pick(TEMP_PASSWORD_ALPHABET));
  // Shuffle, so the guaranteed characters aren't always in the same places.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

/** A uniform random integer in [0, max), from the system's secure source. */
function randomIntBelow(max: number): number {
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % max;
  }
}

export interface NewUserInput {
  givenName: string;
  familyName: string;
  primaryEmail: string;
  /** Organisational unit path. Defaults to the root, "/". */
  orgUnitPath?: string;
}

const NAME_MAX_CHARS = 60;

function cleanName(value: string, field: string): string {
  const name = String(value ?? "").trim();
  // Control characters have no business in a name and can hide text.
  if (!name || name.length > NAME_MAX_CHARS || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new ValidationError(`${field} must be between 1 and ${NAME_MAX_CHARS} characters`);
  }
  return name;
}

function cleanOrgUnitPath(value: string | undefined): string {
  const path = String(value ?? "/").trim() || "/";
  if (!path.startsWith("/") || path.length > 300 || /[\u0000-\u001f\u007f]/.test(path)) {
    throw new ValidationError('The organisational unit must start with "/", like /Sales or /Sales/EMEA');
  }
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** What went wrong, as a sentence others can follow. */
const sentenceOf = (e: unknown) =>
  `${(e instanceof Error ? e.message : String(e)).replace(/[.\s]+$/, "")}.`;

/**
 * Create a user account with a temporary password that must be changed at the
 * first sign-in.
 *
 * Checked before anything is created: the address must be on one of the
 * tenant's own verified domains (and not a domain alias, where primary
 * addresses can't live), and must not already belong to someone. Creation is
 * never retried on a server error: Google may have created the account before
 * the error, and a second attempt would fail confusingly or, worse, be
 * mistaken for the first.
 *
 * The password is returned to the caller and nowhere else. It is not logged
 * and not stored.
 */
export async function createUser(
  tenant: Tenant | null,
  input: NewUserInput
): Promise<{ primaryEmail: string; orgUnitPath: string; temporaryPassword: string }> {
  const primaryEmail = String(input.primaryEmail ?? "").trim().toLowerCase();
  if (!isValidEmail(primaryEmail)) {
    throw new ValidationError("primaryEmail must be a valid email address");
  }
  const givenName = cleanName(input.givenName, "First name");
  const familyName = cleanName(input.familyName, "Last name");
  const orgUnitPath = cleanOrgUnitPath(input.orgUnitPath);

  const domain = (await listDomains(tenant)).find(
    (d) => d.domainName === emailDomain(primaryEmail)
  );
  if (!domain || !domain.verified) {
    throw new ValidationError(
      `${emailDomain(primaryEmail)} is not a verified domain of this tenant`
    );
  }
  if (domain.isAlias) {
    throw new ValidationError(
      `${domain.domainName} is a domain alias. Create the account on the domain it mirrors; the alias address comes with it.`
    );
  }
  if (await userExists(tenant, primaryEmail)) {
    throw new UserAlreadyExistsError(`${primaryEmail} already belongs to an account`);
  }

  const temporaryPassword = generateTemporaryPassword();
  const { client } = getAdminClient(tenant);
  try {
    await withGoogleRetry(
      () =>
        client.users.insert(
          {
            requestBody: {
              primaryEmail,
              name: { givenName, familyName },
              password: temporaryPassword,
              changePasswordAtNextLogin: true,
              orgUnitPath,
            },
          },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: false }
    );
  } catch (e) {
    if (judgeFailure(e).applied === "no") throw e;
    // It may have been created all the same, with a password that would go no
    // further than this function. The address was free a moment ago, so an
    // account that has it now is this one.
    const there = await userExists(tenant, primaryEmail).catch(() => false);
    if (!there) {
      throw new Error(
        `${sentenceOf(e)} The account does not exist yet, but may still appear. If creating it again says the address is taken, reset its password to get one that works.`
      );
    }
  }
  return { primaryEmail, orgUnitPath, temporaryPassword };
}

/**
 * Give an account a new temporary password that must be changed at the next
 * sign-in. Sessions that are already signed in stay signed in: a new password
 * alone does not end them (signOutAllSessions does).
 *
 * The password is returned to the caller and nowhere else.
 */
export async function resetUserPassword(
  tenant: Tenant | null,
  userEmail: string
): Promise<{ primaryEmail: string; temporaryPassword: string }> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  // Resolve first: the key may be an alias, and the caller should be told
  // which account was actually changed.
  const target = await getUser(tenant, userEmail).catch((e) => {
    throw isNotFoundError(e) ? new NoSuchAccountError(userEmail.toLowerCase()) : e;
  });
  const primaryEmail = target.primaryEmail.toLowerCase();
  // The account Open Admin acts as. If its temporary password were lost (a
  // closed tab is enough) and it is the only super admin, nobody could get
  // back into the Admin console. That one is changed by its owner, at Google.
  const { client, impersonatedAdmin } = getAdminClient(tenant);
  if (primaryEmail === impersonatedAdmin || userEmail.toLowerCase() === impersonatedAdmin) {
    throw new ValidationError(
      `${primaryEmail} is the admin account Open Admin acts as. Change its password from that account's own Google settings.`
    );
  }
  if (target.suspended) {
    throw new ValidationError(
      `${primaryEmail} is suspended. A new password would not let them sign in; re-enable the account first.`
    );
  }
  const temporaryPassword = generateTemporaryPassword();
  // Setting the same password again changes nothing, so a server error can retry.
  try {
    await withGoogleRetry(
      () =>
        client.users.update(
          {
            userKey: primaryEmail,
            requestBody: { password: temporaryPassword, changePasswordAtNextLogin: true },
          },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
  } catch (e) {
    if (judgeFailure(e).applied === "no") throw e;
    throw new Error(
      `${sentenceOf(e)} The password may have been changed all the same, to one nobody has. Reset it again to be sure.`
    );
  }
  return { primaryEmail, temporaryPassword };
}

/**
 * Give an account a password nobody knows, so that whoever had the old one
 * can't sign in with it. Unlike suspension this leaves the mailbox working:
 * mail keeps arriving, and with it forwarding and the vacation responder. An
 * administrator lets somebody back in with resetUserPassword.
 *
 * Sessions that are open stay open (signOutAllSessions ends them).
 */
export async function lockPassword(tenant: Tenant | null, userEmail: string): Promise<void> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  const { client } = getAdminClient(tenant);
  await assertNotImpersonatedAdmin(tenant, userEmail, "change the password of");
  const password = generateTemporaryPassword() + generateTemporaryPassword();
  await withGoogleRetry(
    () =>
      client.users.update(
        { userKey: userEmail, requestBody: { password, changePasswordAtNextLogin: false } },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );
}

/** Suspend a user. Refuses to suspend the impersonated admin themselves. */
// The account id of each tenant's impersonated admin, so the guard below can
// compare accounts rather than addresses without looking the admin up on every
// call. An account's id never changes; the entry ages out in case the tenant
// is pointed at another admin under the same address.
const ADMIN_ID_TTL_MS = 10 * 60_000;
const ADMIN_ID_CACHE_MAX = 100;
const adminIdCache = new Map<string, { at: number; id: string }>();

/**
 * Refuse to act on the account this tool signs in as. Compared by account, not
 * by text: one of the admin's aliases, or a second address on it, reaches the
 * same account, and suspending, forwarding or emptying it would lock Open
 * Admin out of the tenant just the same.
 *
 * Also the existence check: an address that reaches no account is refused
 * with NoSuchAccountError.
 */
export async function assertNotImpersonatedAdmin(
  tenant: Tenant | null,
  userEmail: string,
  doing: string
): Promise<void> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  const { client, impersonatedAdmin } = getAdminClient(tenant);
  const refusal = () =>
    new ValidationError(
      `Refusing to ${doing} ${userEmail.toLowerCase()}: it is the admin account Open Admin signs in as (${impersonatedAdmin}), and that would lock Open Admin out of the tenant. Move domain-wide delegation to another admin first.`
    );
  if (userEmail.toLowerCase() === impersonatedAdmin) throw refusal();

  const lookup = (userKey: string) =>
    withGoogleRetry(
      () =>
        client.users.get(
          { userKey, projection: "basic", fields: "id,primaryEmail" },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
  let target: admin_directory_v1.Schema$User;
  try {
    target = (await lookup(userEmail)).data;
  } catch (e) {
    if (isNotFoundError(e)) throw new NoSuchAccountError(userEmail.toLowerCase());
    throw e;
  }
  if ((target.primaryEmail || "").toLowerCase() === impersonatedAdmin) throw refusal();

  // The admin may itself be configured by an alias, so the primary compare
  // above is not the whole answer: compare the accounts' ids.
  const key = `${tenant?.id ?? "(environment)"}|${impersonatedAdmin}`;
  let admin = adminIdCache.get(key);
  if (!admin || Date.now() - admin.at > ADMIN_ID_TTL_MS) {
    const id = (await lookup(impersonatedAdmin)).data.id || "";
    admin = { at: Date.now(), id };
    if (id) {
      if (adminIdCache.size >= ADMIN_ID_CACHE_MAX) {
        const oldest = adminIdCache.keys().next().value;
        if (oldest !== undefined) adminIdCache.delete(oldest);
      }
      adminIdCache.set(key, admin);
    }
  }
  if (admin.id && target.id === admin.id) throw refusal();
}

export async function suspendUser(
  tenant: Tenant | null,
  userEmail: string
): Promise<void> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  const { client } = getAdminClient(tenant);
  // `userKey` accepts aliases and resolves them to the same account, so this
  // compares accounts, not the address as typed.
  await assertNotImpersonatedAdmin(tenant, userEmail, "suspend");
  await withGoogleRetry(
    () =>
      client.users.update(
        {
          userKey: userEmail,
          requestBody: { suspended: true },
        },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );
}

/**
 * Re-enable a suspended user. The mirror of suspendUser, used when an
 * operator needs to act on a mailbox Google refuses to impersonate (add or
 * remove a delegate, say) and chooses to bring the account back to do it.
 * Reads the account back from the update response so a silent no-op surfaces.
 */
export async function unsuspendUser(
  tenant: Tenant | null,
  userEmail: string
): Promise<{ primaryEmail: string; suspended: boolean }> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  const { client } = getAdminClient(tenant);
  const res = await withGoogleRetry(
    () =>
      client.users.update(
        {
          userKey: userEmail,
          requestBody: { suspended: false },
          fields: "primaryEmail, suspended",
        },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );
  const suspended = res.data.suspended ?? false;
  if (suspended) {
    throw new Error(
      `Google accepted the update but still reports ${userEmail} as suspended`
    );
  }
  return {
    primaryEmail: (res.data.primaryEmail || userEmail).toLowerCase(),
    suspended,
  };
}

/**
 * Sign the user out of all sessions. Per the Admin SDK this also invalidates
 * their session cookies; OAuth tokens are revoked separately.
 */
export async function signOutAllSessions(
  tenant: Tenant | null,
  userEmail: string
): Promise<void> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  const { client } = getAdminClient(tenant);
  await withGoogleRetry(
    () =>
      client.users.signOut(
        { userKey: userEmail },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );
}

/**
 * List the OAuth tokens a user has issued to third-party apps.
 * Useful for both the offboarding preview ("we'll revoke 7 tokens") and the
 * audit page.
 */
export async function listOAuthTokens(
  tenant: Tenant | null,
  userEmail: string
): Promise<Array<{ clientId: string; displayText: string; scopes: string[] }>> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  const { client } = getAdminClient(tenant);
  const res = await withGoogleRetry(
    () =>
      client.tokens.list(
        { userKey: userEmail },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );
  return (res.data.items || []).map((t) => ({
    clientId: t.clientId || "",
    displayText: t.displayText || t.clientId || "(unknown)",
    scopes: t.scopes || [],
  }));
}

/** Revoke every OAuth token the user has granted to third-party apps. */
export async function revokeAllOAuthTokens(
  tenant: Tenant | null,
  userEmail: string
): Promise<{
  revoked: number;
  failed: number;
  errors: Array<{ clientId: string; message: string }>;
}> {
  const tokens = await listOAuthTokens(tenant, userEmail);
  if (tokens.length === 0) return { revoked: 0, failed: 0, errors: [] };
  const { client } = getAdminClient(tenant);
  let revoked = 0;
  let failed = 0;
  const errors: Array<{ clientId: string; message: string }> = [];
  // Delete with bounded concurrency: each revoke is an independent, idempotent
  // delete, so a serial walk just multiplies the offboarding step's latency by
  // the token count. 5 in flight stays far under Admin SDK quotas while the
  // retry layer absorbs the occasional 429.
  const REVOKE_TOKEN_CONCURRENCY = 5;
  let cursor = 0;
  const worker = async () => {
    while (cursor < tokens.length) {
      const t = tokens[cursor++];
      try {
        await withGoogleRetry(
          () =>
            client.tokens.delete(
              { userKey: userEmail, clientId: t.clientId },
              { timeout: ADMIN_API_TIMEOUT_MS }
            ),
          { retryServerErrors: true }
        );
        revoked++;
      } catch (e) {
        // Gone already (the person removed the app, or a previous run got
        // there first): that is what this step is for.
        if (isNotFoundError(e)) {
          revoked++;
          continue;
        }
        failed++;
        // Keep the reason: "3 tokens failed to revoke" is undiagnosable without it.
        errors.push({
          clientId: t.clientId,
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(REVOKE_TOKEN_CONCURRENCY, tokens.length) },
      worker
    )
  );
  return { revoked, failed, errors };
}

export interface GroupSummary {
  id: string;
  email: string;
  name: string;
  description: string;
  directMembersCount: string;
}

export interface GroupMember {
  id: string;
  email: string;
  role: string;
  type: string;
  status: string;
}

export const GROUP_MEMBER_ROLES = ["MEMBER", "MANAGER", "OWNER"] as const;
export type GroupMemberRole = (typeof GROUP_MEMBER_ROLES)[number];

// groups.list and members.list cap maxResults at 200 (lower than the 500 the
// users call allows).
const GROUPS_MAX_PAGE_SIZE = 200;

/**
 * Page through groups. Two modes:
 *   - customer mode (default): every group in the tenant, optionally narrowed
 *     by a Directory API `query` (e.g. `email:eng-*`).
 *   - userKey mode: only the groups that user/group is a direct member of.
 * The API rejects `query` alongside `userKey`, so we do too, up front.
 */
export async function listGroups(
  tenant: Tenant | null,
  opts: {
    pageToken?: string;
    pageSize?: number;
    query?: string;
    userKey?: string;
  } = {}
): Promise<{ groups: GroupSummary[]; nextPageToken: string | null }> {
  if (opts.userKey && opts.query) {
    throw new ValidationError("query cannot be combined with userKey");
  }
  if (opts.userKey && !isValidEmail(opts.userKey)) {
    throw new ValidationError("userKey must be a valid email address");
  }
  const { client } = getGroupsClient(tenant);
  const maxResults = Math.min(
    GROUPS_MAX_PAGE_SIZE,
    Math.max(1, opts.pageSize ?? GROUPS_MAX_PAGE_SIZE)
  );
  const res = await withGoogleRetry(
    () =>
      client.groups.list(
        {
          ...(opts.userKey
            ? { userKey: opts.userKey }
            : { customer: "my_customer", query: opts.query || undefined }),
          maxResults,
          pageToken: opts.pageToken,
          fields:
            "nextPageToken, groups(id, email, name, description, directMembersCount)",
        },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );

  const groups: GroupSummary[] = (res.data.groups || []).map((g) => ({
    id: g.id || "",
    email: (g.email || "").toLowerCase(),
    name: g.name || "",
    description: g.description || "",
    directMembersCount: String(g.directMembersCount ?? ""),
  }));
  return { groups, nextPageToken: res.data.nextPageToken || null };
}

/** Page through the direct members of a group. */
export async function listGroupMembers(
  tenant: Tenant | null,
  groupKey: string,
  opts: { pageToken?: string; pageSize?: number } = {}
): Promise<{ members: GroupMember[]; nextPageToken: string | null }> {
  if (!isValidEmail(groupKey)) {
    throw new ValidationError("groupKey must be a valid email address");
  }
  const { client } = getGroupsClient(tenant);
  const res = await withGoogleRetry(
    () =>
      client.members.list(
        {
          groupKey,
          maxResults: Math.min(
            GROUPS_MAX_PAGE_SIZE,
            Math.max(1, opts.pageSize ?? GROUPS_MAX_PAGE_SIZE)
          ),
          pageToken: opts.pageToken,
        },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );

  const members: GroupMember[] = (res.data.members || []).map((m) => ({
    id: m.id || "",
    email: (m.email || "").toLowerCase(),
    role: m.role || "MEMBER",
    type: m.type || "",
    status: m.status || "",
  }));
  return { members, nextPageToken: res.data.nextPageToken || null };
}

/**
 * Add a member to a group. An existing membership is treated as success
 * (retry-safe, like forwarding-address creation) — the caller learns which
 * via `alreadyMember`. No retryServerErrors: the insert is not idempotent
 * from the API's point of view, and the ambiguity of a timed-out insert is
 * exactly what the alreadyMember tolerance absorbs on re-run.
 *
 * When the member already exists, Google rejects the insert and leaves their
 * CURRENT role untouched — so "add X as MANAGER" would silently no-op on an
 * existing MEMBER. Pass `enforceRole: true` (callers set it when the role was
 * explicitly chosen) to converge on the requested role via members.update.
 * It stays off for defaulted roles so a bare re-add can never silently demote
 * an existing OWNER to MEMBER.
 */
export async function addGroupMember(
  tenant: Tenant | null,
  groupKey: string,
  memberEmail: string,
  role: GroupMemberRole,
  opts: { enforceRole?: boolean } = {}
): Promise<{ alreadyMember: boolean; previousRole?: string; roleChanged?: boolean }> {
  if (!isValidEmail(groupKey)) {
    throw new ValidationError("groupKey must be a valid email address");
  }
  if (!isValidEmail(memberEmail)) {
    throw new ValidationError("memberEmail must be a valid email address");
  }
  const { client } = getGroupsClient(tenant);
  try {
    await withGoogleRetry(
      () =>
        client.members.insert(
          {
            groupKey,
            requestBody: { email: memberEmail, role },
          },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: false }
    );
    return { alreadyMember: false };
  } catch (e) {
    if (!isAlreadyExistsError(e)) throw e;
    if (!opts.enforceRole) return { alreadyMember: true };
    const existing = await withGoogleRetry(
      () =>
        client.members.get(
          { groupKey, memberKey: memberEmail },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
    const currentRole = (existing.data.role || "MEMBER").toUpperCase();
    if (currentRole === role) {
      return { alreadyMember: true, previousRole: currentRole, roleChanged: false };
    }
    // Role update is idempotent, so 5xx retries are safe here.
    await withGoogleRetry(
      () =>
        client.members.update(
          {
            groupKey,
            memberKey: memberEmail,
            requestBody: { role },
          },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
    return { alreadyMember: true, previousRole: currentRole, roleChanged: true };
  }
}

/**
 * Remove a member from a group. A missing membership is not an error —
 * `removed: false` tells the caller it was already gone (idempotent re-runs).
 * A 404 for the GROUP itself (typo'd address) is disambiguated from a missing
 * membership and surfaced as an error — "already removed" for a group that
 * never existed would mislead the operator into thinking the removal took.
 */
export async function removeGroupMember(
  tenant: Tenant | null,
  groupKey: string,
  memberEmail: string
): Promise<{ removed: boolean }> {
  if (!isValidEmail(groupKey)) {
    throw new ValidationError("groupKey must be a valid email address");
  }
  if (!isValidEmail(memberEmail)) {
    throw new ValidationError("memberEmail must be a valid email address");
  }
  const { client } = getGroupsClient(tenant);
  try {
    await withGoogleRetry(
      () =>
        client.members.delete(
          { groupKey, memberKey: memberEmail },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
    return { removed: true };
  } catch (e) {
    if (!isNotFoundError(e)) throw e;
    // An earlier try got no proper answer, and by this one there was nobody
    // left to remove: it was the earlier one that did it.
    if (judgeFailure(e).applied === "unknown") return { removed: true };
    // The delete's 404 doesn't say WHICH resource was missing. Check the
    // group: if it's gone too, this was a bad group address, not an
    // already-removed membership. Any error in the check itself degrades to
    // the historical "already gone" answer rather than failing the call.
    try {
      await withGoogleRetry(
        () =>
          client.groups.get(
            { groupKey, fields: "id" },
            { timeout: ADMIN_API_TIMEOUT_MS }
          ),
        { retryServerErrors: true }
      );
    } catch (ge) {
      if (isNotFoundError(ge)) {
        throw new Error(`Group "${groupKey}" was not found`);
      }
      return { removed: false };
    }
    return { removed: false };
  }
}

/**
 * Remove a user from every group they are a direct member of. Used by the
 * offboarding "groups" step. Enumerates memberships first, then deletes with
 * bounded concurrency (same shape as revokeAllOAuthTokens). A 404 during
 * removal counts as removed so a re-run after partial failure converges.
 */
export async function removeUserFromAllGroups(
  tenant: Tenant | null,
  userEmail: string
): Promise<{
  removed: number;
  failed: number;
  errors: Array<{ group: string; message: string }>;
  /**
   * True when the user belonged to more groups than the per-run cap — some
   * memberships remain and the caller must re-run (or report a partial
   * result) instead of treating the step as complete.
   */
  truncated: boolean;
}> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }

  // Enumerate every membership up front. Bounded so a pathological tenant
  // (or a groups-of-groups explosion) can't spin this step forever.
  const MAX_GROUPS = 2000;
  const memberships: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = await listGroups(tenant, { userKey: userEmail, pageToken });
    for (const g of page.groups) {
      if (g.email) memberships.push(g.email);
    }
    pageToken = page.nextPageToken ?? undefined;
  } while (pageToken && memberships.length < MAX_GROUPS);
  const truncated = pageToken !== undefined || memberships.length > MAX_GROUPS;
  if (memberships.length > MAX_GROUPS) memberships.length = MAX_GROUPS;

  if (memberships.length === 0) {
    return { removed: 0, failed: 0, errors: [], truncated };
  }

  const { client } = getGroupsClient(tenant);
  let removed = 0;
  let failed = 0;
  const errors: Array<{ group: string; message: string }> = [];
  const REMOVE_CONCURRENCY = 5;
  let cursor = 0;
  const worker = async () => {
    while (cursor < memberships.length) {
      const group = memberships[cursor++];
      try {
        await withGoogleRetry(
          () =>
            client.members.delete(
              { groupKey: group, memberKey: userEmail },
              { timeout: ADMIN_API_TIMEOUT_MS }
            ),
          { retryServerErrors: true }
        );
        removed++;
      } catch (e) {
        if (isNotFoundError(e)) {
          // Already gone (racing admin, previous partial run) — that's the goal.
          removed++;
          continue;
        }
        failed++;
        errors.push({
          group,
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(REMOVE_CONCURRENCY, memberships.length) },
      worker
    )
  );
  return { removed, failed, errors, truncated };
}

export interface ActivityEvent {
  /** RFC3339 timestamp of the activity. */
  time: string;
  actor: string;
  ip: string | null;
  eventType: string;
  eventName: string;
  params?: Record<string, string>;
}

const ACTIVITY_MAX_RESULTS = 1000;
// Bound the flattened parameter payload per event: values feed AI prompts and
// JSON responses, and a single admin event can carry arbitrarily long strings.
const ACTIVITY_MAX_PARAMS = 20;
const ACTIVITY_PARAM_VALUE_MAX = 1000;

/**
 * Page through Reports API audit activities for one application. Returns one
 * flattened event per (activity item × nested event) — a single sign-in item
 * can carry several events (e.g. login_success + login_challenge) and
 * flattening keeps rows independently filterable and exportable.
 *
 * Note Google's Reports data is not real-time: login events can lag from a
 * few minutes to hours.
 */
export async function listActivityEvents(
  tenant: Tenant | null,
  opts: {
    app: "login" | "admin";
    /** Restrict to one user's activity; omit for everyone. */
    userKey?: string;
    /** RFC3339 lower bound. */
    startTime: string;
    /**
     * RFC3339 upper bound. Pin it across pages: without one, each later page
     * is asked of a window that keeps growing as time passes.
     */
    endTime?: string;
    pageToken?: string;
    maxResults?: number;
    /** The route's `request.signal`: stop once the caller is gone. */
    signal?: AbortSignal;
  }
): Promise<{ events: ActivityEvent[]; nextPageToken: string | null }> {
  if (opts.userKey && !isValidEmail(opts.userKey)) {
    throw new ValidationError("userKey must be a valid email address");
  }
  const { client } = getReportsClient(tenant);
  const res = await withGoogleRetry(
    () =>
      client.activities.list(
        {
          userKey: opts.userKey ?? "all",
          applicationName: opts.app,
          startTime: opts.startTime,
          ...(opts.endTime ? { endTime: opts.endTime } : {}),
          maxResults: Math.min(
            ACTIVITY_MAX_RESULTS,
            Math.max(1, opts.maxResults ?? ACTIVITY_MAX_RESULTS)
          ),
          pageToken: opts.pageToken,
          // Only what is read below: a full activity record carries etags,
          // kinds, unique qualifiers and owner details for every item, which
          // on a 1,000-item page is most of the response.
          fields:
            "nextPageToken, items(id(time), actor(email, callerType), ipAddress, events(type, name, parameters(name, value, boolValue, intValue, multiValue)))",
        },
        { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
      ),
    { retryServerErrors: true, signal: opts.signal }
  );

  const events: ActivityEvent[] = [];
  for (const item of res.data.items || []) {
    const time = item.id?.time || "";
    const actor = item.actor?.email || item.actor?.callerType || "(unknown)";
    const ip = item.ipAddress ?? null;
    for (const ev of item.events || []) {
      let params: Record<string, string> | undefined;
      if (ev.parameters && ev.parameters.length > 0) {
        params = {};
        const more = ev.parameters.length - ACTIVITY_MAX_PARAMS;
        // Said, not just left out: this ends up in reports and exports.
        if (more > 0) params["(not shown)"] = `${more} more details`;
        for (const p of ev.parameters.slice(0, ACTIVITY_MAX_PARAMS)) {
          if (!p.name) continue;
          const value =
            p.value ??
            (p.boolValue !== undefined && p.boolValue !== null
              ? String(p.boolValue)
              : p.intValue !== undefined && p.intValue !== null
                ? String(p.intValue)
                : p.multiValue
                  ? p.multiValue.join(", ")
                  : "");
          const text = String(value);
          params[p.name] =
            text.length > ACTIVITY_PARAM_VALUE_MAX
              ? `${text.slice(0, ACTIVITY_PARAM_VALUE_MAX)}… (${text.length - ACTIVITY_PARAM_VALUE_MAX} more characters)`
              : text;
        }
      }
      events.push({
        time,
        actor,
        ip,
        eventType: ev.type || "",
        eventName: ev.name || "",
        ...(params && Object.keys(params).length > 0 ? { params } : {}),
      });
    }
  }
  return { events, nextPageToken: res.data.nextPageToken || null };
}

/**
 * Resolve the numeric application ID for "Drive and Docs" in the Data Transfer
 * API.
 *
 * Google does not publish a value that's safe to hardcode — the documented way
 * to obtain it is `applications.list`, and a stale/guessed id surfaces only at
 * transfer time as the opaque "Application Id not found" error. The id is a
 * Google-global constant (identical across customers), so we memoise it after
 * the first successful lookup.
 *
 * https://developers.google.com/admin-sdk/data-transfer/v1/transfer-data
 */
let cachedDriveAppId: string | null = null;

async function resolveDriveAppId(
  transfer: admin_datatransfer_v1.Admin
): Promise<string> {
  if (cachedDriveAppId) return cachedDriveAppId;

  const res = await withGoogleRetry(
    () =>
      transfer.applications.list(
        { customerId: "my_customer" },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );
  const apps = res.data.applications || [];
  // Match by name, preferring an exact "Drive and Docs" but tolerating a minor
  // relabel (case/wording) so the transfer doesn't break on a cosmetic change.
  const drive =
    apps.find((a) => (a.name || "").trim().toLowerCase() === "drive and docs") ||
    apps.find((a) => (a.name || "").toLowerCase().includes("drive"));
  if (!drive?.id) {
    throw new Error(
      "Could not find the Drive and Docs application via the Data Transfer API. " +
        "Confirm the service account is authorised for the admin.datatransfer scope."
    );
  }
  cachedDriveAppId = drive.id;
  return drive.id;
}

/**
 * Transfer all Drive items owned by `fromUser` to `toUser` using the official
 * Admin SDK Data Transfer API.
 *
 * Returns the transfer id so callers can poll status if needed. Google
 * processes these asynchronously — completion isn't guaranteed when this
 * function returns; the transfer state moves to "completed" at Google's pace.
 */
export async function transferDrive(
  tenant: Tenant | null,
  fromUser: string,
  toUser: string
): Promise<{ transferId: string }> {
  if (!isValidEmail(fromUser) || !isValidEmail(toUser)) {
    throw new ValidationError("fromUser and toUser must be valid email addresses");
  }
  if (fromUser.toLowerCase() === toUser.toLowerCase()) {
    throw new ValidationError("fromUser and toUser must be different");
  }

  // Look up the user IDs Google requires for the transfer call.
  const { client } = getAdminClient(tenant);
  const [fromU, toU] = await Promise.all([
    withGoogleRetry(
      () =>
        client.users.get(
          { userKey: fromUser, projection: "basic", fields: "id" },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    ),
    withGoogleRetry(
      () =>
        client.users.get(
          { userKey: toUser, projection: "basic", fields: "id" },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    ),
  ]);
  const fromId = fromU.data.id;
  const toId = toU.data.id;
  if (!fromId || !toId) {
    throw new Error("Could not resolve user IDs for Drive transfer");
  }
  // Two addresses of one account (an alias and its primary) pass the text
  // compare above.
  if (fromId === toId) {
    throw new ValidationError(
      `${fromUser} and ${toUser} are the same account — pick someone else to receive the files`
    );
  }

  const transfer = getDataTransferClient(tenant);
  const applicationId = await resolveDriveAppId(transfer);
  // 429-only retry: a rate-limited insert never reached Google's store, so
  // backing off is safe, while a 5xx might have registered the transfer and a
  // blind retry could duplicate it.
  const res = await withGoogleRetry(
    () =>
      transfer.transfers.insert(
        {
          requestBody: {
            oldOwnerUserId: fromId,
            newOwnerUserId: toId,
            applicationDataTransfers: [
              {
                applicationId,
                applicationTransferParams: [
                  // Transfer both private and shared items; do not release source
                  // ownership of items still required (RELEASE_RESOURCES=FALSE
                  // would leave reshare permissions; default behaviour is fine).
                  { key: "PRIVACY_LEVEL", value: ["PRIVATE", "SHARED"] },
                ],
              },
            ],
          },
        },
        { timeout: ADMIN_API_TIMEOUT_MS }
      ),
    { retryServerErrors: false }
  );

  const id = res.data.id;
  if (!id) {
    throw new Error("Drive transfer accepted but Google did not return an id");
  }
  return { transferId: id };
}

// ---------------------------------------------------------------------------
// External sharing audit
// ---------------------------------------------------------------------------

export interface ExternalSharedFile {
  id: string;
  name: string;
  webViewLink: string | null;
  mimeType: string;
  ownedByMe: boolean;
  /** Number of permissions on this file flagged as external. */
  externalCount: number;
  external: Array<{
    type: "anyone" | "domain" | "audience" | "user" | "group";
    role: string;
    /**
     * For type=user/group, the email address. For domain, the domain. For a
     * target audience, its id. For anyone, "*".
     */
    target: string;
    /** Whether the link is discoverable by anyone with the link. */
    allowFileDiscovery?: boolean | null;
  }>;
}

export interface SharingAuditResult {
  user: string;
  scannedFiles: number;
  /**
   * True when more files exist beyond what this call scanned. Mirror of
   * `nextPageToken !== null`; kept for clarity in UI code that just wants
   * "did we hit the cap?".
   */
  truncated: boolean;
  /**
   * Resume token. Pass back as `pageToken` to continue from where this call
   * stopped. Null when the entire Drive has been walked.
   */
  nextPageToken: string | null;
  files: ExternalSharedFile[];
  /**
   * Files whose sharing could not be read in full (the permission list
   * failed after retries). They are not reported as clean: the caller shows
   * them as not checked. At most UNREADABLE_LIST_CAP are listed; the count is
   * exact.
   */
  unreadable: UnreadableFile[];
  unreadableCount: number;
  /**
   * Permissions with no address or domain to judge by (Drive sometimes omits
   * them, for example for a deleted account). Not reported as outside, but
   * counted so the result doesn't claim they were checked.
   */
  unidentifiedPermissions: number;
}

export interface UnreadableFile {
  id: string;
  name: string;
  error: string;
}

const UNREADABLE_LIST_CAP = 50;

/** Collects the files a scan couldn't read, keeping a bounded list. */
function unreadableTracker() {
  const list: UnreadableFile[] = [];
  let count = 0;
  return {
    add(id: string | null | undefined, name: string | null | undefined, e: unknown) {
      count++;
      if (list.length < UNREADABLE_LIST_CAP) {
        list.push({
          id: id || "",
          name: name || "(untitled)",
          error: (e instanceof Error ? e.message : String(e)).slice(0, 200),
        });
      }
    },
    get list() {
      return list;
    },
    get count() {
      return count;
    },
  };
}

/** A user, group or domain permission with nothing to classify it by. */
function isUnidentifiedPermission(p: drive_v3.Schema$Permission): boolean {
  if (p.type === "user" || p.type === "group") return !p.emailAddress;
  if (p.type === "domain") return !p.domain;
  return false;
}

const SHARING_AUDIT_FILE_CAP = 1000;

/**
 * Walk a user's Drive and return every file with a permission outside the
 * tenant's verified domains.
 *
 * "External" means any of:
 *   - permission.type === "anyone" (link-shared / public)
 *   - permission.type === "domain" with a domain not in tenant's verified set
 *   - permission.type === "user" or "group" with an email outside those domains
 *
 * and a share with one of the organisation's target audiences, which is
 * neither: see TARGET_AUDIENCE_SUFFIX.
 *
 * Caps at SHARING_AUDIT_FILE_CAP files scanned per call. Callers walking a
 * Drive larger than the cap should chain calls using the returned
 * `nextPageToken`.
 *
 * Drive metadata only — we never read file contents.
 */
export async function listExternallySharedFiles(
  tenant: Tenant | null,
  userEmail: string,
  startPageToken?: string,
  opts: {
    /** The route's `request.signal`: stop scanning once the caller is gone. */
    signal?: AbortSignal;
  } = {}
): Promise<SharingAuditResult> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }

  const verifiedDomains = new Set(
    (await listDomains(tenant))
      .filter((d) => d.verified)
      .map((d) => d.domainName.toLowerCase())
  );
  // Fail closed, mirroring the revoke path: with an empty verified set every
  // internal collaborator classifies as external, so the audit would flag the
  // entire Drive and invite a mass (refused, but alarming) remediation.
  if (verifiedDomains.size === 0) {
    throw new Error(
      "No verified domains resolved for this tenant — refusing to run the sharing audit, as every collaborator would be misclassified as external. Check the tenant's domain configuration and try again."
    );
  }

  const drive = getDriveClient(tenant, userEmail);

  const matches: ExternalSharedFile[] = [];
  let scanned = 0;
  let pageToken: string | undefined = startPageToken || undefined;

  // Drive truncates the inline `permissions` field on a files.list row at
  // ~100 entries with no way to paginate it. A file at that cap may hold its
  // only external grants past the cut — inline classification alone would
  // pass the file as clean. Any file at the cap gets a full permissions.list
  // walk instead; that costs extra calls only for pathologically over-shared
  // files, so the common case stays one list call per 100 files.
  const INLINE_PERMISSIONS_CAP = 100;
  const listAllPermissions = async (
    fileId: string
  ): Promise<drive_v3.Schema$Permission[]> => {
    const all: drive_v3.Schema$Permission[] = [];
    let permPageToken: string | undefined;
    do {
      const r = await withGoogleRetry(
        () =>
          drive.permissions.list(
            {
              fileId,
              fields:
                "nextPageToken, permissions(type, role, emailAddress, domain, allowFileDiscovery)",
              pageSize: 100,
              pageToken: permPageToken,
              supportsAllDrives: true,
            },
            { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
          ),
        { retryServerErrors: true, signal: opts.signal }
      );
      all.push(...(r.data.permissions || []));
      permPageToken = r.data.nextPageToken ?? undefined;
    } while (permPageToken);
    return all;
  };

  // Belt alongside the file cap: Drive can return sparse (even empty) pages
  // while still supplying a nextPageToken, so a call bounded only by files
  // scanned could chain an unbounded number of list requests. The page bound
  // keeps one route invocation's latency predictable; anything left resumes
  // via the returned nextPageToken as usual.
  const SHARING_AUDIT_MAX_PAGES = 50;
  let pagesFetched = 0;

  const unreadable = unreadableTracker();
  let unidentified = 0;
  while (scanned < SHARING_AUDIT_FILE_CAP && pagesFetched < SHARING_AUDIT_MAX_PAGES) {
    pagesFetched++;
    const remaining = SHARING_AUDIT_FILE_CAP - scanned;
    const res: { data: drive_v3.Schema$FileList } = await withGoogleRetry(
      () =>
        drive.files.list(
          {
            // Files the user can see — focus on shared items only to keep the
            // audit cheap. `q="visibility != 'limited'"` would miss link-shared
            // items, so we use the broader filter and check permissions client-side.
            // Files whose inline permissions hit Drive's ~100-entry cap are
            // re-listed with full pagination below so none are missed.
            q: "trashed = false and 'me' in owners",
            fields:
              "nextPageToken, files(id, name, mimeType, webViewLink, ownedByMe, permissions(type, role, emailAddress, domain, allowFileDiscovery))",
            pageSize: Math.min(100, remaining),
            pageToken,
            // Includes shared drive support so company-shared content isn't missed.
            supportsAllDrives: true,
            includeItemsFromAllDrives: true,
            corpora: "user",
          },
          { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
        ),
      { retryServerErrors: true, signal: opts.signal }
    );

    const files = res.data.files || [];
    for (const f of files) {
      scanned++;
      let perms = f.permissions || [];
      if (perms.length >= INLINE_PERMISSIONS_CAP && f.id) {
        if (opts.signal?.aborted) throw new RequestAbortedError();
        try {
          perms = await listAllPermissions(f.id);
        } catch (e) {
          if (isAbortError(e)) throw e;
          // Keep what the inline list shows, but don't let the file pass as
          // checked: its list was cut off at Drive's inline cap, and the
          // outside grants may be past it.
          unreadable.add(f.id, f.name, e);
        }
      }
      const externals: ExternalSharedFile["external"] = [];
      for (const p of perms) {
        if (isUnidentifiedPermission(p)) unidentified++;
        const flag = classifyPermission(p, verifiedDomains);
        if (flag) externals.push(flag);
      }
      if (externals.length > 0) {
        matches.push({
          id: f.id || "",
          name: f.name || "(untitled)",
          webViewLink: f.webViewLink || null,
          mimeType: f.mimeType || "",
          ownedByMe: f.ownedByMe ?? false,
          externalCount: externals.length,
          external: externals,
        });
      }
    }

    pageToken = res.data.nextPageToken ?? undefined;
    if (!pageToken) break;
  }

  return {
    user: userEmail.toLowerCase(),
    scannedFiles: scanned,
    truncated: !!pageToken,
    nextPageToken: pageToken ?? null,
    files: matches,
    unreadable: unreadable.list,
    unreadableCount: unreadable.count,
    unidentifiedPermissions: unidentified,
  };
}

// ---------------------------------------------------------------------------
// Shared drives
// ---------------------------------------------------------------------------

/**
 * A shared drive, and what the audit could learn about it without opening it.
 *
 * Files in a shared drive belong to the drive, not to a person, so the
 * per-user scan above ('me' in owners) never sees them. They are also where an
 * organisation keeps what it shares most widely.
 */
export interface SharedDriveSummary {
  id: string;
  name: string;
  /** People, groups and domains outside the organisation that are members. */
  externalMembers: ExternalSharedFile["external"];
  memberCount: number;
  /**
   * Internal people who are members, best-placed first. The drive's files can
   * only be listed by a member, so the file scan runs as one of these; empty
   * when the drive has none (its members are all groups, or all external).
   */
  scanCandidates: string[];
  /** Set when the drive's members could not be read. */
  error: string | null;
}

export const SHARED_DRIVES_DEFAULT_PAGE = 20;
export const SHARED_DRIVES_MAX_PAGE = 50;
const SHARED_DRIVE_CONCURRENCY = 4;
const SHARED_DRIVE_MAX_CANDIDATES = 3;
const SHARED_DRIVE_ID_RE = /^[A-Za-z0-9_-]{5,100}$/;

// Which member the file listing should run as: someone who can see the whole
// drive, with the most senior first because they are the least likely to have
// had individual folders hidden from them.
const MEMBER_ROLE_RANK: Record<string, number> = {
  organizer: 5,
  fileOrganizer: 4,
  writer: 3,
  commenter: 2,
  reader: 1,
};

/**
 * One page of the tenant's shared drives, each with its external members.
 *
 * Runs as the admin with domain admin access, which is what lets it see every
 * drive and its membership without being a member. That takes the full Drive
 * scope (the narrower metadata scope does not cover the drives collection);
 * nothing here writes.
 *
 * A drive whose members can't be read is returned with `error` set rather
 * than failing the page.
 */
export async function listSharedDrives(
  tenant: Tenant | null,
  opts: { pageToken?: string; pageSize?: number; signal?: AbortSignal } = {}
): Promise<{ drives: SharedDriveSummary[]; nextPageToken: string | null }> {
  const verifiedDomains = await internalDomainsOrThrow(tenant, "list shared drives");
  const drive = getDriveClientAsAdmin(tenant);
  const pageSize = Math.min(
    SHARED_DRIVES_MAX_PAGE,
    Math.max(1, opts.pageSize ?? SHARED_DRIVES_DEFAULT_PAGE)
  );
  const call = { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal };
  const retry = { retryServerErrors: true, signal: opts.signal };

  const listed = await withGoogleRetry(
    () =>
      drive.drives.list(
        {
          useDomainAdminAccess: true,
          pageSize,
          pageToken: opts.pageToken,
          fields: "nextPageToken, drives(id, name)",
        },
        call
      ),
    retry
  );
  const found = (listed.data.drives || []).filter((d) => d.id);

  const summarise = async (d: drive_v3.Schema$Drive): Promise<SharedDriveSummary> => {
    const summary: SharedDriveSummary = {
      id: d.id || "",
      name: d.name || "(unnamed drive)",
      externalMembers: [],
      memberCount: 0,
      scanCandidates: [],
      error: null,
    };
    try {
      const members: drive_v3.Schema$Permission[] = [];
      let pageToken: string | undefined;
      do {
        const r = await withGoogleRetry(
          () =>
            drive.permissions.list(
              {
                fileId: summary.id,
                supportsAllDrives: true,
                useDomainAdminAccess: true,
                pageSize: 100,
                pageToken,
                fields:
                  "nextPageToken, permissions(type, role, emailAddress, domain, deleted, allowFileDiscovery)",
              },
              call
            ),
          retry
        );
        members.push(...(r.data.permissions || []));
        pageToken = r.data.nextPageToken ?? undefined;
      } while (pageToken);

      summary.memberCount = members.length;
      const candidates: Array<{ email: string; rank: number }> = [];
      for (const m of members) {
        const external = classifyPermission(m, verifiedDomains);
        if (external) {
          summary.externalMembers.push(external);
        } else if (m.type === "user" && m.emailAddress && !m.deleted) {
          candidates.push({
            email: m.emailAddress.toLowerCase(),
            rank: MEMBER_ROLE_RANK[m.role || ""] ?? 0,
          });
        }
      }
      summary.scanCandidates = candidates
        .sort((a, b) => b.rank - a.rank || a.email.localeCompare(b.email))
        .slice(0, SHARED_DRIVE_MAX_CANDIDATES)
        .map((c) => c.email);
    } catch (e) {
      if (isAbortError(e)) throw e;
      summary.error = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    }
    return summary;
  };

  const drives: SharedDriveSummary[] = new Array(found.length);
  let next = 0;
  const worker = async () => {
    while (next < found.length) {
      if (opts.signal?.aborted) throw new RequestAbortedError();
      const i = next++;
      drives[i] = await summarise(found[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SHARED_DRIVE_CONCURRENCY, found.length) }, worker)
  );

  return { drives, nextPageToken: listed.data.nextPageToken || null };
}

/** A file-scan result that also says which member it was read as. */
export interface SharedDriveFilesResult extends SharingAuditResult {
  driveId: string;
}

/**
 * Scan one shared drive for files shared outside the organisation on top of
 * the drive's own membership.
 *
 * Only a member can list a shared drive's files, so this runs as one of
 * `asUsers` (the candidates from listSharedDrives), trying each in turn when
 * starting and failing only if none can read it. A continuation must name the
 * single user the first call reported in `user`: Drive's page tokens belong to
 * whoever was issued them.
 *
 * Drive does not return permissions inline for shared-drive items. It does
 * say which files have permissions of their own (`hasAugmentedPermissions`),
 * so only those are looked up, and of their permissions only the ones set on
 * the file itself count: what a file inherits from the drive is the drive's
 * membership, already reported once for the drive.
 *
 * Same caps and resume contract as the per-user scan. Metadata only.
 */
export async function listExternallySharedDriveFiles(
  tenant: Tenant | null,
  opts: {
    driveId: string;
    asUsers: string[];
    pageToken?: string;
    signal?: AbortSignal;
  }
): Promise<SharedDriveFilesResult> {
  if (!SHARED_DRIVE_ID_RE.test(opts.driveId)) {
    throw new ValidationError("driveId is malformed");
  }
  const verifiedDomains = await internalDomainsOrThrow(tenant, "scan a shared drive");
  const asUsers = [...new Set(opts.asUsers.map((u) => u.trim().toLowerCase()))].filter(Boolean);
  if (asUsers.length === 0) {
    throw new ValidationError("No internal member to read this shared drive as");
  }
  for (const user of asUsers) {
    if (!isValidEmail(user)) throw new ValidationError("asUsers must be valid email addresses");
    // Never impersonate someone outside the organisation, whatever a caller sends.
    if (!verifiedDomains.has(emailDomain(user))) {
      throw new ValidationError(`${user} is not in one of this tenant's domains`);
    }
  }
  if (opts.pageToken && asUsers.length !== 1) {
    throw new ValidationError("A continued scan must name the one user it started as");
  }

  const call = { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal };
  const retry = { retryServerErrors: true, signal: opts.signal };
  const listPage = (drive: drive_v3.Drive, pageToken: string | undefined, pageSize: number) =>
    withGoogleRetry(
      () =>
        drive.files.list(
          {
            corpora: "drive",
            driveId: opts.driveId,
            includeItemsFromAllDrives: true,
            supportsAllDrives: true,
            q: "trashed = false",
            pageSize,
            pageToken,
            fields:
              "nextPageToken, files(id, name, mimeType, webViewLink, hasAugmentedPermissions)",
          },
          call
        ),
      retry
    );

  // Find a member who can actually read the drive. A suspended account, or one
  // removed since the members were listed, fails here and the next is tried.
  let drive: drive_v3.Drive | null = null;
  let scannedAs = "";
  let firstPage: { data: drive_v3.Schema$FileList } | null = null;
  let lastError: unknown = null;
  for (const user of asUsers) {
    try {
      const candidate = getDriveClient(tenant, user);
      firstPage = await listPage(candidate, opts.pageToken, 100);
      drive = candidate;
      scannedAs = user;
      break;
    } catch (e) {
      // A lost connection or a pause Google asked for says nothing about this
      // member, and the next one would run into it too.
      if (isAbortError(e) || isPassingFailure(e)) throw e;
      lastError = e;
    }
  }
  if (!drive || !firstPage) {
    throw lastError instanceof Error
      ? lastError
      : new Error("No member could read this shared drive");
  }

  const matches: ExternalSharedFile[] = [];
  const unreadable = unreadableTracker();
  let unidentified = 0;
  let scanned = 0;
  let pagesFetched = 1;
  let page: { data: drive_v3.Schema$FileList } = firstPage;
  let pageToken: string | undefined;
  const SHARED_DRIVE_MAX_PAGES = 50;

  const ownExternalPermissions = async (
    fileId: string
  ): Promise<ExternalSharedFile["external"]> => {
    const out: ExternalSharedFile["external"] = [];
    let permPageToken: string | undefined;
    do {
      const r = await withGoogleRetry(
        () =>
          drive.permissions.list(
            {
              fileId,
              supportsAllDrives: true,
              pageSize: 100,
              pageToken: permPageToken,
              fields:
                "nextPageToken, permissions(type, role, emailAddress, domain, allowFileDiscovery, permissionDetails(inherited))",
            },
            call
          ),
        retry
      );
      for (const p of r.data.permissions || []) {
        // Set on this file (or a folder below the drive), not handed down
        // from the drive's membership. No details at all means Drive did not
        // say, and an unexplained external permission is reported.
        const details = p.permissionDetails || [];
        const ownGrant = details.length === 0 || details.some((d) => d.inherited !== true);
        if (!ownGrant) continue;
        if (isUnidentifiedPermission(p)) unidentified++;
        const external = classifyPermission(p, verifiedDomains);
        if (external) out.push(external);
      }
      permPageToken = r.data.nextPageToken ?? undefined;
    } while (permPageToken);
    return out;
  };

  for (;;) {
    const files = page.data.files || [];
    scanned += files.length;
    const augmented = files.filter((f) => f.id && f.hasAugmentedPermissions);
    let next = 0;
    const worker = async () => {
      while (next < augmented.length) {
        if (opts.signal?.aborted) throw new RequestAbortedError();
        const f = augmented[next++];
        let externals: ExternalSharedFile["external"];
        try {
          externals = await ownExternalPermissions(f.id as string);
        } catch (e) {
          if (isAbortError(e)) throw e;
          // One unreadable file must not hide the rest of the drive, and must
          // not count as checked either: it is reported as not read.
          unreadable.add(f.id, f.name, e);
          continue;
        }
        if (externals.length > 0) {
          matches.push({
            id: f.id || "",
            name: f.name || "(untitled)",
            webViewLink: f.webViewLink || null,
            mimeType: f.mimeType || "",
            ownedByMe: false,
            externalCount: externals.length,
            external: externals,
          });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(SHARED_DRIVE_CONCURRENCY, augmented.length) }, worker)
    );

    pageToken = page.data.nextPageToken ?? undefined;
    if (!pageToken) break;
    if (scanned >= SHARING_AUDIT_FILE_CAP || pagesFetched >= SHARED_DRIVE_MAX_PAGES) break;
    pagesFetched++;
    page = await listPage(drive, pageToken, Math.min(100, SHARING_AUDIT_FILE_CAP - scanned));
  }

  matches.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return {
    driveId: opts.driveId,
    user: scannedAs,
    scannedFiles: scanned,
    truncated: !!pageToken,
    nextPageToken: pageToken ?? null,
    files: matches,
    unreadable: unreadable.list,
    unreadableCount: unreadable.count,
    unidentifiedPermissions: unidentified,
  };
}

/**
 * The tenant's verified domains (aliases included), or an error rather than
 * an empty set: with nothing to compare against, every collaborator would be
 * classified as external.
 */
async function internalDomainsOrThrow(
  tenant: Tenant | null,
  doing: string
): Promise<Set<string>> {
  const verified = new Set(
    (await listDomains(tenant))
      .filter((d) => d.verified)
      .map((d) => d.domainName.toLowerCase())
  );
  if (verified.size === 0) {
    throw new Error(
      `No verified domains resolved for this tenant — refusing to ${doing}, as every collaborator would be misclassified as external. Check the tenant's domain configuration and try again.`
    );
  }
  return verified;
}

/**
 * Per-batch cap for path resolution. Each file might trigger N
 * `files.get` calls for ancestor folders, but the per-tenant folder cache
 * amortises across the whole batch — most files share parents.
 */
export const PATH_RESOLVE_FILE_CAP = 1000;

/** Defensive limit on how far we'll walk up a parent chain. */
const PATH_RESOLVE_MAX_DEPTH = 50;

/**
 * How many files to resolve in parallel. Each file's ancestor climb is
 * inherently sequential, but independent files can run concurrently — and the
 * shared folder cache means overlapping ancestors are only fetched once. Keeps
 * a 1,000-file export from becoming 1,000 serial round trips.
 */
const PATH_RESOLVE_CONCURRENCY = 8;

interface FolderNode {
  name: string;
  parents: string[];
  driveId?: string;
}

/**
 * Resolve each file ID to its full Drive folder path. Climbs the parent
 * chain via `files.get`, caching folder metadata so a Drive with one file
 * per folder costs N calls but a Drive with a thousand files in one folder
 * costs ~2 calls (file + folder).
 *
 * The leaf file's own name is NOT included in the returned path — the CSV
 * already has a file_name column, so the path field describes "where the
 * file lives" rather than the file itself.
 *
 * Files at My Drive root resolve to "My Drive". Files in a Shared Drive
 * resolve to "Shared Drive: <name> / ...". Anything we can't resolve
 * (deleted folders, permission lost, weird metadata) gets a sentinel
 * "(path unavailable)" so the CSV row stays parseable.
 */
export async function resolveFilePaths(
  tenant: Tenant | null,
  userEmail: string,
  fileIds: string[],
  opts: {
    /** The route's `request.signal`: stop climbing once the caller is gone. */
    signal?: AbortSignal;
  } = {}
): Promise<Record<string, string>> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  if (!Array.isArray(fileIds) || fileIds.length === 0) {
    return {};
  }
  if (fileIds.length > PATH_RESOLVE_FILE_CAP) {
    throw new ValidationError(
      `Too many files in one resolve batch — cap is ${PATH_RESOLVE_FILE_CAP}`
    );
  }

  const drive = getDriveClient(tenant, userEmail);
  // Cache in-flight promises (not just resolved values) so two files climbing
  // through the same ancestor concurrently share a single API call.
  const folderCache = new Map<string, Promise<FolderNode | null>>();
  const driveNameCache = new Map<string, Promise<string>>();
  const out: Record<string, string> = {};

  const fetchNode = (id: string): Promise<FolderNode | null> => {
    const cached = folderCache.get(id);
    if (cached !== undefined) return cached;
    const p = (async (): Promise<FolderNode | null> => {
      if (opts.signal?.aborted) throw new RequestAbortedError();
      try {
        const meta = await withGoogleRetry(
          () =>
            drive.files.get(
              {
                fileId: id,
                fields: "id, name, parents, driveId",
                supportsAllDrives: true,
              },
              { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
            ),
          { retryServerErrors: true, signal: opts.signal }
        );
        return {
          name: meta.data.name || "(untitled)",
          parents: meta.data.parents || [],
          driveId: meta.data.driveId ?? undefined,
        };
      } catch (e) {
        if (isAbortError(e)) throw e;
        return null;
      }
    })();
    folderCache.set(id, p);
    return p;
  };

  const resolveDriveName = (driveId: string): Promise<string> => {
    const cached = driveNameCache.get(driveId);
    if (cached !== undefined) return cached;
    const p = (async (): Promise<string> => {
      try {
        const d = await withGoogleRetry(
          () =>
            drive.drives.get(
              { driveId },
              { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
            ),
          { retryServerErrors: true, signal: opts.signal }
        );
        return `Shared Drive: ${d.data.name || driveId}`;
      } catch (e) {
        if (isAbortError(e)) throw e;
        return `Shared Drive: ${driveId}`;
      }
    })();
    driveNameCache.set(driveId, p);
    return p;
  };

  const resolveOne = async (rawId: string): Promise<void> => {
    const fileId = String(rawId || "").trim();
    if (!fileId) return;
    const fileNode = await fetchNode(fileId);
    if (!fileNode) {
      out[fileId] = "(path unavailable)";
      return;
    }
    if (fileNode.parents.length === 0) {
      out[fileId] = fileNode.driveId
        ? await resolveDriveName(fileNode.driveId)
        : "My Drive";
      return;
    }

    const segments: string[] = [];
    let currentId: string | undefined = fileNode.parents[0];
    let depthExceeded = false;
    for (let i = 0; i < PATH_RESOLVE_MAX_DEPTH; i++) {
      if (!currentId) break;
      const folder = await fetchNode(currentId);
      if (!folder) {
        segments.unshift("(unknown folder)");
        break;
      }
      if (folder.parents.length === 0) {
        // A parentless node is normally the root container itself — My Drive's
        // root folder (named "My Drive") or a Shared Drive's root folder (named
        // after the drive) — so including its own name would duplicate the root
        // label: "My Drive / My Drive / …". Keep the name only when it differs,
        // which means we hit an orphaned folder rather than the real root.
        if (folder.driveId) {
          const label = await resolveDriveName(folder.driveId);
          if (folder.name && label !== `Shared Drive: ${folder.name}`) {
            segments.unshift(folder.name);
          }
          segments.unshift(label);
        } else {
          if (folder.name && folder.name !== "My Drive") {
            segments.unshift(folder.name);
          }
          segments.unshift("My Drive");
        }
        break;
      }
      segments.unshift(folder.name);
      currentId = folder.parents[0];
      if (i === PATH_RESOLVE_MAX_DEPTH - 1) depthExceeded = true;
    }
    if (depthExceeded) segments.unshift("…");

    out[fileId] = segments.join(" / ");
  };

  // Resolve files with bounded concurrency: a shared cursor hands each worker
  // the next file, so at most PATH_RESOLVE_CONCURRENCY climbs run at once.
  let cursor = 0;
  const worker = async () => {
    while (cursor < fileIds.length) {
      if (opts.signal?.aborted) throw new RequestAbortedError();
      const idx = cursor++;
      await resolveOne(fileIds[idx]);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(PATH_RESOLVE_CONCURRENCY, fileIds.length) },
      worker
    )
  );

  return out;
}

/**
 * How Drive writes a share with a target audience, a named group of people an
 * organisation offers its users when they share something: as a "domain" of
 * Google's own. It is not everybody at some outside company, which is what it
 * was reported as. Nor is it certain to be inside: an audience can have
 * outside groups among its members. So it is shown as what it is, and a
 * removal leaves it alone unless it is asked for by name. Cutting it off
 * would take a file away from colleagues, and can't be undone from here.
 */
const TARGET_AUDIENCE_SUFFIX = ".audience.googledomains.com";

function classifyPermission(
  p: drive_v3.Schema$Permission,
  verifiedDomains: Set<string>
): ExternalSharedFile["external"][number] | null {
  const role = p.role || "reader";
  if (p.type === "anyone") {
    return {
      type: "anyone",
      role,
      target: "*",
      allowFileDiscovery: p.allowFileDiscovery ?? null,
    };
  }
  if (p.type === "domain") {
    const domain = (p.domain || "").toLowerCase();
    if (!domain || verifiedDomains.has(domain)) return null;
    if (domain.endsWith(TARGET_AUDIENCE_SUFFIX)) {
      return { type: "audience", role, target: domain.slice(0, -TARGET_AUDIENCE_SUFFIX.length) };
    }
    return {
      type: "domain",
      role,
      target: domain,
      allowFileDiscovery: p.allowFileDiscovery ?? null,
    };
  }
  if (p.type === "user" || p.type === "group") {
    const addr = (p.emailAddress || "").toLowerCase();
    if (!addr) return null;
    const dom = emailDomain(addr);
    if (verifiedDomains.has(dom)) return null;
    return {
      type: p.type,
      role,
      target: addr,
    };
  }
  return null;
}

export function isNotFoundError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const err = e as { code?: number; status?: number; response?: { status?: number } };
  return (
    err.code === 404 ||
    err.status === 404 ||
    err.response?.status === 404
  );
}

/**
 * Detect the "this resource already exists" rejection from Google APIs —
 * e.g. re-creating a Gmail forwarding address that's already registered.
 * Lets idempotent steps treat a duplicate as success and continue, so a
 * partially-failed flow can be safely retried. Matches the 409 status or
 * the stable phrasing, since wording shifts between APIs.
 */
export function isAlreadyExistsError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const err = e as {
    code?: number;
    status?: number;
    response?: { status?: number; data?: { error?: { message?: string } } };
    message?: string;
  };
  const status = err.code ?? err.status ?? err.response?.status;
  if (status === 409) return true;
  // Some Google APIs report a duplicate as a plain 400. Only there is the
  // wording trusted: a server error or a refusal that happens to mention
  // "already exists" must not be taken for "it's done".
  if (status !== 400) return false;
  const msg = (
    err.response?.data?.error?.message ??
    err.message ??
    ""
  ).toLowerCase();
  return msg.includes("already exists") || msg.includes("duplicate");
}

/**
 * Detect Drive's "this permission is inherited, you can't delete it as the
 * file owner" rejection. Match phrasing rather than a single error code so
 * minor wording changes in the API don't bypass the admin-mode fallback.
 */
function isInheritedPermissionError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const err = e as {
    code?: number;
    status?: number;
    response?: { status?: number; data?: { error?: { message?: string } } };
    message?: string;
  };
  const status = err.code ?? err.status ?? err.response?.status;
  if (status !== 403) return false;
  const msg = (
    err.response?.data?.error?.message ??
    err.message ??
    ""
  ).toLowerCase();
  return (
    msg.includes("inherited") ||
    msg.includes("limited expansive access") ||
    msg.includes("cannot delete the permission")
  );
}

// ---------------------------------------------------------------------------
// External sharing remediation
// ---------------------------------------------------------------------------

export interface RevokeFileOutcome {
  fileId: string;
  /** Number of permissions actually deleted. */
  removed: number;
  /**
   * Of those removals, how many required falling back to domain-admin mode
   * because the user-scoped delete was rejected (typically Shared Drive
   * inherited permissions).
   */
  removedAsAdmin?: number;
  /** External permissions we tried to delete but couldn't, with the reason. */
  errors: Array<{
    permissionId: string;
    target: string;
    message: string;
    /** The sharing comes from a folder or shared drive above, where it has to be removed. */
    inherited?: true;
  }>;
  /** True if the file was missing or no longer accessible. */
  notFound?: boolean;
  /** The user-facing display name we observed. */
  fileName?: string;
  /**
   * Diagnostic counts captured at revoke time. Useful for explaining
   * `removed: 0, errors: []` outcomes — most often the file's permissions
   * were already cleaned between audit and revoke, so the audit snapshot is
   * stale.
   */
  permissionsSeen?: number;
  /** Of permissionsSeen, how many were classified as external and matched the category filter. */
  permissionsTargeted?: number;
  /**
   * Cancelled part-way through this file: some of its outside permissions
   * were never tried, so it may still be shared.
   */
  stoppedEarly?: true;
}

export interface RevokeBatchResult {
  user: string;
  results: RevokeFileOutcome[];
  /**
   * The caller went away mid-batch (operator cancelled, or a proxy hung up) and
   * the remaining files were never touched. `results` holds only the files we
   * actually processed, so a re-run can safely repeat the whole batch.
   */
  aborted?: true;
}

export type RevokeCategory = "anyone" | "domain" | "audience" | "user" | "group";

export interface RevokeOptions {
  /**
   * Restrict revocation to permissions of these categories. If omitted,
   * everything that goes outside is stripped (historical default): all but
   * the organisation's own target audiences, which have to be asked for.
   */
  categories?: RevokeCategory[];
  /** The route's `request.signal`: stop revoking once the caller is gone. */
  signal?: AbortSignal;
}

/** Per-batch cap — protects the request handler from a runaway client. */
const REVOKE_FILE_CAP = 200;
// Revoke files with bounded concurrency. Each file needs files.get +
// permissions.list + N deletes; 8 in flight keeps a 200-file batch well within
// Drive's ~12k queries/min per-user budget while the retry layer absorbs the
// occasional 429.
const REVOKE_CONCURRENCY = 8;

/**
 * Strip every external permission from each requested file owned (or
 * editable) by `userEmail`.
 *
 * "External" is re-classified server-side against the live verified-domain
 * set so that a stale client snapshot can never cause us to delete an
 * internal collaborator.
 *
 * Per-permission errors are collected and returned, never thrown — one bad
 * permission shouldn't abort the rest of the batch.
 */
export async function revokeExternalPermissions(
  tenant: Tenant | null,
  userEmail: string,
  fileIds: string[],
  options: RevokeOptions = {}
): Promise<RevokeBatchResult> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  if (!Array.isArray(fileIds) || fileIds.length === 0) {
    throw new ValidationError("fileIds must be a non-empty array");
  }
  if (fileIds.length > REVOKE_FILE_CAP) {
    throw new ValidationError(
      `Too many files in one revoke batch — cap is ${REVOKE_FILE_CAP}`
    );
  }
  if (options.categories !== undefined && options.categories.length === 0) {
    // Refuse silent no-op: an empty allowlist would filter every external
    // permission to "skip" and audit as success. Callers that want the
    // historical strip-all behavior should omit `categories` entirely.
    throw new ValidationError("categories must be a non-empty array of permission types");
  }

  const allowedCategories = new Set<RevokeCategory>(
    options.categories ?? ["anyone", "domain", "user", "group"]
  );

  const verifiedDomains = new Set(
    (await listDomains(tenant))
      .filter((d) => d.verified)
      .map((d) => d.domainName.toLowerCase())
  );
  // Fail closed. classifyPermission treats any collaborator outside
  // verifiedDomains as "external", so an empty set (domain re-verification
  // regression, an omitted `verified` field, or a failed domains fetch) would
  // reclassify EVERY internal collaborator as external and delete them. The
  // ownership-transfer path guards the same way — this destructive path must
  // too, rather than fail open.
  if (verifiedDomains.size === 0) {
    throw new Error(
      "No verified domains resolved for this tenant — refusing to revoke sharing, as every collaborator would be misclassified as external. Check the tenant's domain configuration and try again."
    );
  }
  if (!verifiedDomains.has(emailDomain(userEmail))) {
    throw new ValidationError(
      `Owner's domain (${emailDomain(
        userEmail
      )}) is not a verified domain of this tenant — refusing to revoke sharing to avoid misclassifying internal collaborators.`
    );
  }

  const drive = getDriveClientWritable(tenant, userEmail);
  // Built lazily only if we actually need it — keeps the common all-clean batch
  // from doing an extra JWT exchange against Google's auth servers. Shared
  // across workers; the lazy init races benignly (both would build an
  // equivalent client), so no lock is needed.
  let adminDrive: drive_v3.Drive | null = null;
  const getAdminDrive = () => {
    if (!adminDrive) adminDrive = getDriveClientAsAdmin(tenant);
    return adminDrive;
  };

  // Process files with bounded concurrency. Each file's permission ops are
  // independent and idempotent (notFound deletes count as success), so a worker
  // pool is safe and cuts a 200-file batch from minutes to tens of seconds,
  // keeping the response inside typical reverse-proxy timeouts. Results are
  // written by original index so per-file outcomes stay in request order.
  const trimmed = fileIds.map((f) => String(f || "").trim());
  const results: RevokeFileOutcome[] = new Array(trimmed.length);
  let cursor = 0;
  let aborted = false;
  const worker = async () => {
    while (cursor < trimmed.length) {
      // Between files only: a cancelled operator (or a proxy timeout) shouldn't
      // have the rest of the batch un-shared on their tenant's Drive quota for
      // a response nobody is reading. The file in flight finishes so its
      // outcome is reported rather than left unknown.
      if (options.signal?.aborted) {
        aborted = true;
        return;
      }
      const idx = cursor++;
      const fileId = trimmed[idx];
      if (!fileId) continue;
      results[idx] = await revokeForOneFile(
        drive,
        getAdminDrive,
        fileId,
        verifiedDomains,
        allowedCategories,
        options.signal
      );
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(REVOKE_CONCURRENCY, trimmed.length || 1) },
      worker
    )
  );

  // Drive passes a folder's sharing down to everything in it, and takes it off
  // the folder only: asked to take it off a file inside, it refuses. When both
  // were picked, the file may have had its turn first. It was then reported as
  // still shared although the folder's own removal had just un-shared it. Look
  // again at the files that failed for nothing but that.
  const inheritedOnly = trimmed
    .map((_, i) => i)
    .filter((i) => results[i]?.errors.length > 0 && results[i].errors.every((e) => e.inherited));
  if (!aborted && inheritedOnly.length > 0 && results.some((r) => r?.removed > 0)) {
    let next = 0;
    const lookAgain = async () => {
      while (next < inheritedOnly.length && !options.signal?.aborted) {
        const i = inheritedOnly[next++];
        const first = results[i];
        const second = await revokeForOneFile(
          drive,
          getAdminDrive,
          trimmed[i],
          verifiedDomains,
          allowedCategories,
          options.signal
        );
        results[i] = {
          ...second,
          removed: first.removed + second.removed,
          ...(first.removedAsAdmin || second.removedAsAdmin
            ? { removedAsAdmin: (first.removedAsAdmin ?? 0) + (second.removedAsAdmin ?? 0) }
            : {}),
          permissionsSeen: first.permissionsSeen,
          permissionsTargeted: first.permissionsTargeted,
        };
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(REVOKE_CONCURRENCY, inheritedOnly.length) }, lookAgain)
    );
  }

  const done = results.filter((r): r is RevokeFileOutcome => r !== undefined);
  // A cancellation that landed inside a file, after the last one was picked
  // up, still left work undone.
  if (done.some((r) => r.stoppedEarly)) aborted = true;
  return {
    user: userEmail.toLowerCase(),
    // Drop holes left by blank ids (skipped above), and by files a cancellation
    // never reached, so the shape is unchanged.
    results: done,
    ...(aborted ? { aborted: true as const } : {}),
  };
}

async function revokeForOneFile(
  drive: drive_v3.Drive,
  getAdminDrive: () => drive_v3.Drive,
  fileId: string,
  verifiedDomains: Set<string>,
  allowedCategories: ReadonlySet<RevokeCategory>,
  signal?: AbortSignal
): Promise<RevokeFileOutcome> {
  const outcome: RevokeFileOutcome = {
    fileId,
    removed: 0,
    errors: [],
  };

  // Re-fetch live permissions so we never act on a stale client snapshot.
  const perms: drive_v3.Schema$Permission[] = [];
  let fileName: string | undefined;
  try {
    const meta = await withGoogleRetry(
      () =>
        drive.files.get(
          {
            fileId,
            fields: "id, name",
            supportsAllDrives: true,
          },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    );
    fileName = meta.data.name ?? undefined;
    let pageToken: string | undefined;
    do {
      const r = await withGoogleRetry(
        () =>
          drive.permissions.list(
            {
              fileId,
              fields:
                "nextPageToken, permissions(id, type, role, emailAddress, domain, allowFileDiscovery)",
              pageSize: 100,
              pageToken,
              supportsAllDrives: true,
            },
            { timeout: ADMIN_API_TIMEOUT_MS }
          ),
        { retryServerErrors: true }
      );
      perms.push(...(r.data.permissions || []));
      pageToken = r.data.nextPageToken ?? undefined;
    } while (pageToken);
  } catch (e) {
    if (isNotFoundError(e)) {
      outcome.notFound = true;
      return outcome;
    }
    outcome.errors.push({
      permissionId: "*",
      target: "(file)",
      message: e instanceof Error ? e.message : "Failed to list permissions",
    });
    return outcome;
  }
  outcome.fileName = fileName;
  outcome.permissionsSeen = perms.length;

  const externalPerms = perms.filter((p) => {
    const flag = classifyPermission(p, verifiedDomains);
    return flag !== null && allowedCategories.has(flag.type);
  });
  outcome.permissionsTargeted = externalPerms.length;

  for (const p of externalPerms) {
    // Between deletes only: what we already removed is reported, and a
    // cancelled operator's request stops rather than spending more Drive quota.
    // The delete in flight is left alone — it is a write, so dropping it would
    // leave the permission's fate unknown.
    if (signal?.aborted) {
      outcome.stoppedEarly = true;
      break;
    }
    const target =
      p.type === "anyone"
        ? "anyone"
        : p.type === "domain"
        ? p.domain ?? "(domain)"
        : p.emailAddress ?? "(user)";
    if (!p.id) {
      outcome.errors.push({
        permissionId: "(missing)",
        target,
        message: "Permission has no id — cannot delete",
      });
      continue;
    }
    // Capture in a local so the narrowing survives inside the retry closures
    // below (TS drops property narrowing across a function boundary).
    const permissionId = p.id;

    try {
      await withGoogleRetry(
        () =>
          drive.permissions.delete(
            {
              fileId,
              permissionId,
              supportsAllDrives: true,
            },
            { timeout: ADMIN_API_TIMEOUT_MS }
          ),
        { retryServerErrors: true }
      );
      outcome.removed++;
    } catch (e) {
      if (isNotFoundError(e)) {
        // Already gone — count as success, no error needed.
        continue;
      }
      if (isInheritedPermissionError(e)) {
        // Retry as a domain admin with useDomainAdminAccess. This is the
        // only path Drive permits for inherited Shared Drive permissions.
        try {
          await withGoogleRetry(
            () =>
              getAdminDrive().permissions.delete(
                {
                  fileId,
                  permissionId,
                  supportsAllDrives: true,
                  useDomainAdminAccess: true,
                },
                { timeout: ADMIN_API_TIMEOUT_MS }
              ),
            { retryServerErrors: true }
          );
          outcome.removed++;
          outcome.removedAsAdmin = (outcome.removedAsAdmin ?? 0) + 1;
          continue;
        } catch (e2) {
          // Not "already gone": the first attempt has just seen it. A "not
          // found" here most often means the admin account can't see the
          // file at all, so the sharing is still in place.
          outcome.errors.push({
            permissionId: p.id,
            target,
            inherited: true,
            message: isNotFoundError(e2)
              ? "Inherited permission: the admin account could not reach this file to remove it, so it is probably still shared. Remove the sharing from the folder or shared drive it comes from."
              : `Inherited permission — domain-admin retry also failed: ${
                  e2 instanceof Error ? e2.message : String(e2)
                }`,
          });
          continue;
        }
      }
      outcome.errors.push({
        permissionId: p.id,
        target,
        message:
          e instanceof Error ? e.message : "Failed to delete permission",
      });
    }
  }

  return outcome;
}

// ---------------------------------------------------------------------------
// Drive folder ownership transfer
// ---------------------------------------------------------------------------

const DRIVE_ID_RE = /^[A-Za-z0-9_-]{8,256}$/;

/**
 * Drive accepts "root" as a magic value meaning "My Drive root folder".
 * Treated as a valid folder ID anywhere a folder reference is expected.
 */
function assertDriveFolderId(id: string): void {
  if (id === "root") return;
  if (!DRIVE_ID_RE.test(id)) {
    throw new ValidationError(`Folder id ${JSON.stringify(id)} looks invalid`);
  }
}

export interface DriveFolderEntry {
  id: string;
  name: string;
  /** Whether it belongs to this user, and so changes hands itself. */
  ownedByUser: boolean;
}

export interface DriveFolderListing {
  /** Parent folder we're listing inside. Null for the My Drive root. */
  parent: { id: string; name: string } | null;
  folders: DriveFolderEntry[];
  nextPageToken: string | null;
}

const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";

/**
 * List a user's folders, optionally under `parentId`. When `parentId` is
 * omitted the listing returns My Drive root folders.
 *
 * Whoever owns them: a folder that belongs to somebody else can still hold
 * files of this user's, and the transfer looks inside it for those. It may
 * also be one a transfer that did not finish has already handed over. The
 * page used to leave these out, and a Drive with a thousand files still to
 * transfer looked empty. Shared-drive contents and "shared with me" items are
 * excluded by construction.
 *
 * Impersonates the user via DWD so we see exactly what they see in Drive.
 */
export async function listDriveFolders(
  tenant: Tenant | null,
  userEmail: string,
  parentId?: string,
  pageToken?: string
): Promise<DriveFolderListing> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  const effectiveParent = parentId ?? "root";
  assertDriveFolderId(effectiveParent);

  const drive = getDriveClient(tenant, userEmail);

  // Drive's `q` string is a SQL-ish DSL — single-quote the parent id and
  // escape any internal quotes. Drive ids are alphanumeric+_- by construction
  // (already validated above) so this is belt-and-braces.
  const escapedParent = effectiveParent.replace(/'/g, "\\'");
  const q = `'${escapedParent}' in parents and mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false`;

  // The children listing and the parent-name lookup are independent — run them
  // concurrently (and with the standard retry) so every folder-picker
  // navigation costs one round trip instead of two.
  const [res, parent] = await Promise.all([
    withGoogleRetry(
      () =>
        drive.files.list(
          {
            q,
            fields: "nextPageToken, files(id, name, ownedByMe)",
            pageSize: 200,
            pageToken,
            orderBy: "name",
            // Restrict to the user's corpus — keeps shared-drive items out.
            corpora: "user",
          },
          { timeout: ADMIN_API_TIMEOUT_MS }
        ),
      { retryServerErrors: true }
    ),
    (async (): Promise<{ id: string; name: string } | null> => {
      if (!parentId) return null;
      try {
        const meta = await withGoogleRetry(
          () =>
            drive.files.get(
              { fileId: parentId, fields: "id, name" },
              { timeout: ADMIN_API_TIMEOUT_MS }
            ),
          { retryServerErrors: true }
        );
        return {
          id: meta.data.id || parentId,
          name: meta.data.name || "(folder)",
        };
      } catch {
        return { id: parentId, name: "(folder)" };
      }
    })(),
  ]);

  const folders: DriveFolderEntry[] = (res.data.files || []).map((f) => ({
    id: f.id || "",
    name: f.name || "(untitled)",
    ownedByUser: f.ownedByMe ?? true,
  }));

  return {
    parent,
    folders,
    nextPageToken: res.data.nextPageToken || null,
  };
}

/**
 * Cursor describing where a transfer left off. The client passes this back to
 * resume a long-running transfer in chunked requests.
 *
 * - `queue` holds folders we still need to descend into.
 * - `current` is the folder we're partway through paginating.
 */
export interface DriveTransferCursor {
  queue: string[];
  current: {
    folderId: string;
    pageToken: string | null;
    selfTransferred: boolean;
    /** Items of the page being worked on that are done with, when it was cut short. */
    settled?: string[];
  } | null;
  /**
   * Selected folders that have not changed hands yet. They go last, once
   * everything in them is done: a transfer that stops part-way then leaves
   * the folder with the user it was to be taken from, where the next person
   * to look finds it. Absent in a cursor from before this was so.
   */
  rootsLeft?: string[];
  /**
   * The folders the operator originally selected. A folder reached by walking
   * is listed by its single parent exactly once, so only a SELECTED folder can
   * be rediscovered (as a child of another selected folder) in a later chunk
   * after its own walk finished. Carrying the selection lets every chunk skip
   * such a subtree instead of walking — and counting — it twice. Bounded by
   * TRANSFER_FOLDER_SELECTION_CAP.
   */
  selected?: string[];
  /**
   * Items Drive had a fault with. It may have been Drive's, for a moment, or
   * the item's, for good: they are tried again when everything else is done,
   * and until then nothing waits for them.
   */
  aside?: AsideItem[];
}

interface AsideItem {
  id: string;
  name: string | null;
  tries: number;
  /** Another item has gone through since this one was first tried. */
  othersMoved: boolean;
}

export interface DriveTransferErrorEntry {
  id: string;
  name: string | null;
  message: string;
  /** A folder Drive would not open: nothing inside it has been looked at. */
  unopened?: true;
}

export interface DriveTransferProgress {
  transferred: number;
  alreadyOwned: number;
  notOwned: number;
  errors: DriveTransferErrorEntry[];
  /**
   * Google could not be used for the rest of the chunk: why, and whether to
   * try again shortly. `nextCursor` carries on from there.
   */
  stalled?: {
    reason: string;
    retry: boolean;
    /** Google asked for a pause: that is about nothing in particular. */
    limited?: true;
  };
  /** Cursor to pass into the next call. Null when the entire selection is done. */
  nextCursor: DriveTransferCursor | null;
  /**
   * The caller went away mid-chunk (operator cancelled, or a proxy hung up) and
   * we stopped early. The counters describe what really moved and `nextCursor`
   * still carries the remaining queue, so a re-run resumes rather than
   * restarting the walk.
   */
  aborted?: true;
}

/** Per-request work budget. Bounded so each call stays well under request timeouts. */
const TRANSFER_BATCH_BUDGET = 500;
/** Items asked for in one listing. */
const TRANSFER_LIST_PAGE = 100;
// Transfer a page's children with bounded concurrency. Each item costs
// permissions.list + an update/create; 6 in flight keeps a 500-item chunk to
// tens of seconds (inside typical proxy timeouts) while staying well under
// Drive's per-user quota, with the retry layer absorbing the occasional 429.
const TRANSFER_CHILD_CONCURRENCY = 6;

/** Hard cap on initial folder selections to keep cursors small. */
const TRANSFER_FOLDER_SELECTION_CAP = 100;

/** Hard cap on cursor queue depth to keep payloads bounded. */
const TRANSFER_QUEUE_HARD_CAP = 20000;

/** Items that may be set aside before the transfer waits for Drive instead. */
const TRANSFER_ASIDE_CAP = 500;
/**
 * Tries before an item set aside is reported as failed: the first, and three
 * at the end, with the page's own waits between them.
 */
const TRANSFER_ASIDE_TRIES = 4;
/**
 * More than this many, with nothing going through after any of them: that is
 * no longer about the items, and they are not reported one by one. The
 * transfer stops with the reason instead, and it is the operator who decides,
 * by carrying on, that they are to be reported after all: with nothing else
 * left to transfer, nothing else could ever show it.
 */
const TRANSFER_ASIDE_ALONE = 25;

export function buildInitialTransferCursor(
  folderIds: string[]
): DriveTransferCursor {
  if (folderIds.length === 0) {
    throw new ValidationError("folderIds must be a non-empty array");
  }
  if (folderIds.length > TRANSFER_FOLDER_SELECTION_CAP) {
    throw new ValidationError(
      `Too many folders selected — cap is ${TRANSFER_FOLDER_SELECTION_CAP}`
    );
  }
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const raw of folderIds) {
    const id = String(raw || "").trim();
    assertDriveFolderId(id);
    if (id === "root") {
      throw new ValidationError(
        "Cannot transfer ownership of My Drive root — pick specific folders inside it"
      );
    }
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(id);
  }
  return { queue, current: null, selected: [...queue], rootsLeft: [...queue] };
}

/**
 * Validate a cursor that came back from the client. Defensive: even though
 * the client only echoes what we sent, we never trust round-tripped state.
 */
function sanitizeCursor(cursor: unknown): DriveTransferCursor {
  if (typeof cursor !== "object" || cursor === null) {
    throw new ValidationError("cursor must be an object");
  }
  /** One item or folder id. */
  const id = (value: unknown, where: string): string => {
    if (typeof value !== "string") throw new ValidationError(`${where} must be a string`);
    assertDriveFolderId(value);
    // buildInitialTransferCursor refuses "root"; the continuation path must too,
    // or a crafted cursor could walk and transfer the entire My Drive.
    if (value === "root") throw new ValidationError("cursor may not reference My Drive root");
    return value;
  };
  /** A list of them, or undefined when there is none. */
  const ids = (value: unknown, name: string, cap: number): string[] | undefined => {
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value)) throw new ValidationError(`cursor.${name} must be an array`);
    if (value.length > cap) {
      throw new ValidationError(`cursor.${name} exceeds the cap of ${cap} entries`);
    }
    return value.map((v) => id(v, `cursor.${name} entries`));
  };

  const c = cursor as Record<"queue" | "current" | "selected" | "rootsLeft" | "aside", unknown>;
  const queue = ids(c.queue, "queue", TRANSFER_QUEUE_HARD_CAP);
  if (!queue) throw new ValidationError("cursor.queue must be an array");

  let current: DriveTransferCursor["current"] = null;
  if (c.current !== undefined && c.current !== null) {
    const cur = c.current as Record<"folderId" | "pageToken" | "selfTransferred" | "settled", unknown>;
    const pageToken = cur.pageToken ?? null;
    if (pageToken !== null && (typeof pageToken !== "string" || pageToken.length > 4096)) {
      throw new ValidationError("cursor.current.pageToken is malformed");
    }
    const settled = ids(cur.settled, "current.settled", TRANSFER_LIST_PAGE);
    current = {
      folderId: id(cur.folderId, "cursor.current.folderId"),
      pageToken,
      selfTransferred: cur.selfTransferred === true,
      ...(settled ? { settled } : {}),
    };
  }
  const selected = ids(c.selected, "selected", TRANSFER_FOLDER_SELECTION_CAP);
  const rootsLeft = ids(c.rootsLeft, "rootsLeft", TRANSFER_FOLDER_SELECTION_CAP);
  let aside: DriveTransferCursor["aside"];
  if (c.aside !== undefined && c.aside !== null) {
    if (!Array.isArray(c.aside)) throw new ValidationError("cursor.aside must be an array");
    // A chunk's own can come on top of a full list.
    const cap = TRANSFER_ASIDE_CAP + TRANSFER_CHILD_CONCURRENCY + TRANSFER_FOLDER_SELECTION_CAP;
    if (c.aside.length > cap) {
      throw new ValidationError(`cursor.aside exceeds the cap of ${cap} entries`);
    }
    aside = (c.aside as Array<Record<keyof AsideItem, unknown> | null>).map((entry) => ({
      id: id(entry?.id, "cursor.aside entries"),
      name: typeof entry?.name === "string" ? entry.name.slice(0, 1_000) : null,
      tries: Number.isInteger(entry?.tries) ? Math.max(1, Number(entry?.tries)) : 1,
      othersMoved: entry?.othersMoved === true,
    }));
  }
  return {
    queue,
    current,
    ...(selected ? { selected } : {}),
    ...(rootsLeft ? { rootsLeft } : {}),
    ...(aside ? { aside } : {}),
  };
}

export function sanitizeTransferCursor(cursor: unknown): DriveTransferCursor {
  return sanitizeCursor(cursor);
}

/**
 * Transfer ownership of the selected folders and every owned item beneath
 * them from `fromUser` to `toUser`. Processes a bounded chunk per call —
 * `nextCursor` in the response is non-null when more work remains.
 *
 * Drive does not inherit owner permissions down a tree: every file and
 * subfolder has its own owner record. This walks the tree breadth-first,
 * transferring each owned item individually.
 *
 * Items the source user does not own are silently skipped (counted under
 * `notOwned`) — we can't transfer what we don't own. Per-item failures are
 * collected, never thrown, so one bad item doesn't abort the batch.
 */
export async function transferDriveFoldersOwnership(
  tenant: Tenant | null,
  fromUser: string,
  toUser: string,
  cursor: DriveTransferCursor,
  opts: {
    /** The route's `request.signal`: stop walking once the caller is gone. */
    signal?: AbortSignal;
    /**
     * The operator has seen the transfer stop, and carries on: what is still
     * set aside is tried once more, and what has had its tries is reported,
     * however many there are. See TRANSFER_ASIDE_ALONE. A folder whose
     * listing is still refused for a limit, while another is listed each
     * time, is reported as one Drive won't open: see readSurely.
     */
    impatient?: boolean;
  } = {}
): Promise<DriveTransferProgress> {
  if (!isValidEmail(fromUser) || !isValidEmail(toUser)) {
    throw new ValidationError("fromUser and toUser must be valid email addresses");
  }
  if (fromUser.toLowerCase() === toUser.toLowerCase()) {
    throw new ValidationError("fromUser and toUser must be different");
  }

  const verified = new Set(
    (await listDomains(tenant))
      .filter((d) => d.verified)
      .map((d) => d.domainName.toLowerCase())
  );
  const fromDom = emailDomain(fromUser);
  const toDom = emailDomain(toUser);
  if (!verified.has(fromDom)) {
    throw new ValidationError(
      `Source user's domain (${fromDom}) is not a verified domain of this tenant — Drive ownership transfers must stay inside the tenant`
    );
  }
  if (!verified.has(toDom)) {
    throw new ValidationError(
      `Target user's domain (${toDom}) is not a verified domain of this tenant — Drive ownership transfers must stay inside the tenant`
    );
  }

  // Compare owners against the target's real primary address: Drive reports
  // owners by primary, so an alias typed into the form would never match and
  // every file the target already owns would be sent another transfer.
  let toPrimary: string;
  try {
    toPrimary = (await getUser(tenant, toUser)).primaryEmail.toLowerCase();
  } catch (e) {
    if (isNotFoundError(e)) throw new NoSuchAccountError(toUser.toLowerCase());
    throw e;
  }
  if (!toPrimary || !verified.has(emailDomain(toPrimary))) {
    throw new ValidationError(
      `Target user's primary address (${toPrimary || "none"}) is not in a verified domain of this tenant — Drive ownership transfers must stay inside the tenant`
    );
  }

  const drive = getDriveClientWritable(tenant, fromUser);

  const local: DriveTransferCursor = {
    queue: [...cursor.queue],
    current: cursor.current ? { ...cursor.current } : null,
    ...(cursor.selected ? { selected: [...cursor.selected] } : {}),
    ...(cursor.rootsLeft ? { rootsLeft: [...cursor.rootsLeft] } : {}),
  };
  const aside = (cursor.aside ?? []).map((item) => ({ ...item }));
  // Every folder known to this call — queued, in progress, dequeued during
  // the loop below, or part of the original selection (which earlier chunks
  // may already have walked to completion). Discovered subfolders already in
  // here are NOT re-enqueued: a selection of a parent plus its subfolder would
  // otherwise walk that subtree twice.
  const enqueuedFolders = new Set<string>([
    ...local.queue,
    ...(local.selected ?? []),
  ]);
  if (local.current) enqueuedFolders.add(local.current.folderId);

  const out: DriveTransferProgress = {
    transferred: 0,
    alreadyOwned: 0,
    notOwned: 0,
    errors: [],
    nextCursor: null,
  };

  let budget = TRANSFER_BATCH_BUDGET;
  const toUserLower = toPrimary;

  /** Whether Drive answers this person at all. Nobody is asking any more: no. */
  const isDriveThere = () =>
    isAnswered(() =>
      withGoogleRetry(
        () =>
          drive.about.get(
            { fields: "user(emailAddress)" },
            { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
          ),
        { retryServerErrors: true, signal: opts.signal }
      )
    ).catch(() => false);
  // Faults in a row, of the kind that passes by itself. Once every worker has
  // met one and nothing has gone through since, find out whether it is Drive
  // that is away: then going on would only put everything else aside too.
  let faultsInARow = 0;
  const isAway = async () => {
    if (++faultsInARow < TRANSFER_CHILD_CONCURRENCY) return false;
    if (!(await isDriveThere())) return true;
    faultsInARow = 0;
    return false;
  };
  /** Count what became of an item: Drive did, or refused, what it was asked. */
  const count = (id: string, name: string | null, result: TransferOneOutcome) => {
    faultsInARow = 0;
    applyTransferResult(out, id, name, result);
    if (result.kind === "transferred") for (const item of aside) item.othersMoved = true;
  };
  /**
   * Count what became of an item, or set it aside. False when Drive can't be
   * used for now, and the item is still to be done.
   */
  const settle = async (
    id: string,
    name: string | null,
    result: TransferOneOutcome
  ): Promise<boolean> => {
    if (result.kind !== "error" || !result.stalled) {
      count(id, name, result);
      return true;
    }
    // A limit is not set aside either: the next item would only meet it too,
    // and each of them after a round of tries that Google has to refuse.
    const { retry, limited } = result.stalled;
    if (!retry || limited || aside.length >= TRANSFER_ASIDE_CAP || (await isAway())) {
      out.stalled = result.stalled;
      return false;
    }
    aside.push({ id, name, tries: 1, othersMoved: false });
    return true;
  };
  /**
   * Try what was set aside once more, each item once. One that has had its
   * tries while Drive was there is reported. The others stay for the next
   * call, which the page makes after a pause.
   */
  const tryAside = async () => {
    // By what it looks like now, before any of them is taken off the list.
    const few = opts.impatient || aside.length <= TRANSFER_ASIDE_ALONE;
    const batch = aside.splice(0, budget);
    let next = 0;
    let fault: DriveTransferProgress["stalled"];
    let away = false;
    const worker = async () => {
      while (next < batch.length && !away) {
        if (opts.signal?.aborted) {
          out.aborted = true;
          return;
        }
        const item = batch[next++];
        budget--;
        const result = await transferOneItem(drive, item.id, toUserLower);
        if (result.kind !== "error" || !result.stalled) {
          count(item.id, item.name, result);
          if (result.kind === "transferred") for (const other of batch) other.othersMoved = true;
          continue;
        }
        fault = result.stalled;
        const tries = item.tries + 1;
        const isLastTry = tries >= TRANSFER_ASIDE_TRIES;
        if (!fault.retry || fault.limited || (await isAway()) || (isLastTry && !(await isDriveThere()))) {
          away = true;
          aside.push(item);
        } else if (isLastTry && (few || item.othersMoved)) {
          out.errors.push({ id: item.id, name: item.name, message: result.message });
        } else {
          aside.push({ ...item, tries });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(TRANSFER_CHILD_CONCURRENCY, batch.length) }, worker)
    );
    aside.push(...batch.slice(next));
    if (aside.length > 0 && fault) out.stalled = fault;
  };
  // The operator's own selection. Every other folder this walk reaches was
  // first met as a child of one of these, and was transferred then; only a
  // selected folder still needs its own transfer when its walk begins. A
  // cursor from before `selected` existed transfers every folder it walks,
  // as it always did.
  const selectedSet = local.selected ? new Set(local.selected) : null;

  // The item budget alone can't bound this loop: Drive may return sparse or
  // empty list pages while still supplying a nextPageToken, and an empty page
  // consumes no budget — so one route call could chain list requests without
  // limit. The page bound keeps a single chunk's latency predictable; work
  // left over resumes via nextCursor exactly like a spent item budget.
  const TRANSFER_MAX_LIST_PAGES = 50;
  let listPagesFetched = 0;

  while (budget > 0 && listPagesFetched < TRANSFER_MAX_LIST_PAGES) {
    // A cancelled operator (or a proxy that timed out) must not keep moving
    // files: stop between items and hand the untouched remainder back as
    // nextCursor, so a re-run resumes here instead of re-walking from the top.
    if (opts.signal?.aborted) {
      out.aborted = true;
      break;
    }
    // No room for more: those come first, so that the walk can go on.
    if (aside.length >= TRANSFER_ASIDE_CAP) {
      await tryAside();
      if (out.stalled || out.aborted) break;
      continue;
    }
    if (!local.current) {
      const next = local.queue.shift();
      if (!next) {
        // Everything else is done: now what was set aside on the way, and
        // then the selected folders themselves. Drive treats a folder as just
        // another file.
        const root = local.rootsLeft?.[0];
        if (aside.length > 0) {
          await tryAside();
          if (out.aborted) break;
          // Many have had all their tries, and nothing has gone through since:
          // whether anything still does, the next selected folder tells.
          const isOpen =
            aside.length > 0 &&
            aside.every((item) => item.tries >= TRANSFER_ASIDE_TRIES && !item.othersMoved);
          if (out.stalled && !(isOpen && root && out.stalled.retry)) break;
          delete out.stalled;
          if (!isOpen) continue;
        }
        if (!root) break;
        const result = await transferOneItem(drive, root, toUserLower);
        if (!(await settle(root, null, result))) break;
        local.rootsLeft!.shift();
        budget--;
        continue;
      }
      local.current = {
        folderId: next,
        pageToken: null,
        // A folder found while walking was handled as a child of its parent,
        // and a selected one has its turn at the end.
        selfTransferred: local.rootsLeft !== undefined || (selectedSet ? !selectedSet.has(next) : false),
      };
    }

    // A cursor from before `rootsLeft`: the folder itself first, once.
    if (!local.current.selfTransferred) {
      const result = await transferOneItem(drive, local.current.folderId, toUserLower);
      if (!(await settle(local.current.folderId, null, result))) break;
      local.current.selfTransferred = true;
      budget--;
      if (budget === 0) break;
    }

    const folderId = local.current.folderId;
    listPagesFetched++;
    const escapedParent = folderId.replace(/'/g, "\\'");
    // List EVERY child, not just those owned by the source. A subfolder owned
    // by someone else can still contain files the departing user owns; if we
    // pruned it here we'd never descend into it and would silently leave those
    // files behind (they'd be deleted with the account). transferOneItem
    // classifies each item — owned items transfer, others are counted under
    // notOwned — so the counters stay honest and match the documented contract.
    const q = `'${escapedParent}' in parents and trashed = false`;
    const pageSize = Math.min(TRANSFER_LIST_PAGE, Math.max(1, budget));

    const listPage = (query: string, size: number, pageToken?: string, atOnce = false) =>
      withGoogleRetry(
        () =>
          drive.files.list(
            {
              q: query,
              // ownedByMe + owners let us classify non-owned children straight
              // from the listing instead of spending a permissions.list plus a
              // guaranteed-failing ownership write on every item the source
              // user doesn't own.
              // permissions come with the listing so most items need no
              // separate permissions.list before their transfer.
              fields:
                "nextPageToken, files(id, name, mimeType, ownedByMe, owners(emailAddress), permissions(id, type, role, emailAddress))",
              pageSize: size,
              pageToken,
              corpora: "user",
            },
            { timeout: ADMIN_API_TIMEOUT_MS, signal: opts.signal }
          ),
        // `atOnce`: a single time, with nothing tried again (see readSurely).
        { retryServerErrors: true, signal: opts.signal, ...(atOnce ? { retries: 0 } : {}) }
      );
    let listRes;
    try {
      listRes = await readSurely(
        () => listPage(q, pageSize, local.current!.pageToken ?? undefined),
        // As much of another folder, asked a single time: what costs less
        // may be answered where this is not.
        () => listPage("'root' in parents and trashed = false", pageSize, undefined, true),
        { impatient: opts.impatient }
      );
    } catch (e) {
      // A listing dropped by the cancellation is not a bad branch: leave
      // `current` (folder + page token) untouched so the cursor resumes here,
      // and never record it as a per-item failure.
      if (isAbortError(e)) {
        out.aborted = true;
        break;
      }
      // Google is out of reach: nothing is wrong with this folder. Leave
      // `current` as it is, so that the next call asks for it again. Moving
      // on would leave everything in it behind for the sake of a bad moment.
      const stalled = driveStall(e);
      if (stalled) {
        out.stalled = stalled;
        break;
      }
      // Drive won't open it. Say so and move on, so the rest of the selection
      // isn't held up by one bad branch.
      out.errors.push({
        id: folderId,
        name: null,
        message: e instanceof Error ? e.message : String(e),
        unopened: true,
      });
      local.current = null;
      continue;
    }

    // Transfer this page's children with bounded concurrency. Each item is
    // independent and transferOneItem is idempotent, so ordering doesn't affect
    // the counters or the queue. pageSize <= budget, so processing the whole
    // page never overruns the chunk budget. JS is single-threaded, so the
    // synchronous counter/queue mutations below can't interleave mid-statement.
    const children = listRes.data.files || [];
    // Subfolders discovered this page, collected during the parallel pass and
    // enqueued serially afterwards so the queue hard-cap check can't race.
    const discoveredFolders: Array<{ id: string; name: string | null }> = [];
    let childCursor = 0;
    let childAborted = false;
    // What an earlier call did with this page before it was cut short: not
    // looked at again, or it would be counted twice.
    const settled = new Set(local.current.settled ?? []);
    const childWorker = async () => {
      while (childCursor < children.length && !out.stalled) {
        // Between items only: the transfer already in flight finishes so its
        // outcome is counted honestly, but a cancelled operator's chunk stops
        // instead of moving up to 500 more files on their tenant's quota.
        if (opts.signal?.aborted) {
          childAborted = true;
          return;
        }
        const child = children[childCursor++];
        const childId = child.id;
        if (!childId || settled.has(childId)) continue;
        // A selected folder inside another selected folder gets its own walk,
        // which transfers it: handling it here as well would count it twice.
        if (selectedSet?.has(childId)) continue;
        let result: TransferOneOutcome;
        if (child.ownedByMe === false) {
          // Not the source user's item — no transfer is possible, so classify
          // from the listing metadata without any per-item API calls. Folders
          // still get enqueued below: a non-owned subfolder can contain files
          // the departing user DOES own.
          const ownerEmails = (child.owners || []).map((o) =>
            (o.emailAddress || "").toLowerCase()
          );
          result = ownerEmails.includes(toUserLower)
            ? { kind: "alreadyOwned" }
            : { kind: "notOwned", reason: "Not owned by the source user" };
        } else {
          result = await transferOneItem(drive, childId, toUserLower, child.permissions);
        }
        if (!(await settle(childId, child.name ?? null, result))) return;
        settled.add(childId);
        if (child.mimeType === DRIVE_FOLDER_MIME) {
          discoveredFolders.push({ id: childId, name: child.name ?? null });
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(TRANSFER_CHILD_CONCURRENCY, children.length || 1) },
        childWorker
      )
    );
    for (const f of discoveredFolders) {
      // Skip folders already awaiting (or having had) a walk this call — a
      // selection containing both a parent and its subfolder would otherwise
      // walk that subtree twice, doubling the API spend and inflating counters.
      if (enqueuedFolders.has(f.id)) continue;
      if (local.queue.length >= TRANSFER_QUEUE_HARD_CAP) {
        out.errors.push({
          id: f.id,
          name: f.name,
          message:
            "Skipped: cursor queue hard cap reached — re-run after this chunk completes",
        });
      } else {
        enqueuedFolders.add(f.id);
        local.queue.push(f.id);
      }
    }
    if (childAborted || out.stalled) {
      // Deliberately leave `current.pageToken` pointing at THIS page, with
      // the items that are done, so that the next call takes the others.
      local.current.settled = [...settled];
      if (childAborted) out.aborted = true;
      break;
    }
    delete local.current.settled;
    budget -= children.length;

    // Save resume state; the `while (budget > 0)` guard breaks the loop when the
    // chunk budget is spent, and nextCursor below carries `local` to the client.
    if (listRes.data.nextPageToken) {
      local.current.pageToken = listRes.data.nextPageToken;
    } else {
      local.current = null;
    }
  }

  if (
    local.current ||
    local.queue.length > 0 ||
    aside.length > 0 ||
    (local.rootsLeft?.length ?? 0) > 0
  ) {
    out.nextCursor = { ...local, ...(aside.length > 0 ? { aside } : {}) };
    if (opts.signal?.aborted) out.aborted = true;
  }
  return out;
}

type TransferOneOutcome =
  | { kind: "transferred" }
  | { kind: "alreadyOwned" }
  | { kind: "notOwned"; reason: string }
  | { kind: "error"; message: string; stalled?: DriveTransferProgress["stalled"] };

/**
 * What a failed Drive call says about the rest of the transfer, or undefined
 * when it was about the one item. Drive answers 403 for a file somebody may
 * not touch, so here that is no refusal of everything else.
 */
function driveStall(e: unknown): DriveTransferProgress["stalled"] {
  const { about } = judgeFailure(e);
  if (about === "item") return undefined;
  if (about === "access" && httpStatusOf(e) === 403 && !isQuotaRefusal(e)) return undefined;
  return {
    reason: e instanceof Error ? e.message : String(e),
    retry: about === "moment",
    ...(isQuotaRefusal(e) ? { limited: true as const } : {}),
  };
}

/**
 * Match the various error strings Drive returns when ownership cannot be
 * transferred because the impersonated user isn't the current owner. Drive's
 * exact wording shifts over time so we match on stable substrings.
 */
function isNotOwnerError(message: string): boolean {
  const m = message.toLowerCase();
  // Not "different domain": that is Drive refusing the transfer itself, which
  // the operator needs to see as a failure, not a harmless skip.
  return (
    m.includes("only the current owner") ||
    m.includes("not the current owner") ||
    m.includes("owner only") ||
    m.includes("consumer accounts")
  );
}

/** Drive cuts the permissions it returns with a file listing off at about this many. */
const LISTED_PERMISSIONS_CAP = 100;

async function transferOneItem(
  drive: drive_v3.Drive,
  fileId: string,
  toUserLower: string,
  /** The permissions that came with the file listing, if any. */
  listed?: drive_v3.Schema$Permission[]
): Promise<TransferOneOutcome> {
  const perms: drive_v3.Schema$Permission[] = [];
  // A short list from the listing is complete; a full one may be cut off and
  // hide the target's existing grant, so it is read again in full.
  if (
    listed &&
    listed.length > 0 &&
    listed.length < LISTED_PERMISSIONS_CAP &&
    listed.every((p) => p.id)
  ) {
    perms.push(...listed);
  } else {
    try {
      // Paginate: a file with >100 permissions could hide the target user's
      // existing grant on a later page, which would make us take the create path
      // for an already-owned file and misreport it. Include nextPageToken in the
      // field mask (a single-page fetch can't paginate without it).
      let pageToken: string | undefined;
      do {
        const res = await withGoogleRetry(
          () =>
            drive.permissions.list(
              {
                fileId,
                fields:
                  "nextPageToken, permissions(id, type, role, emailAddress)",
                pageSize: 100,
                pageToken,
                supportsAllDrives: true,
              },
              { timeout: ADMIN_API_TIMEOUT_MS }
            ),
          { retryServerErrors: true }
        );
        perms.push(...(res.data.permissions || []));
        pageToken = res.data.nextPageToken ?? undefined;
      } while (pageToken);
    } catch (e) {
      if (isNotFoundError(e)) {
        return { kind: "notOwned", reason: "File no longer accessible" };
      }
      return {
        kind: "error",
        message: e instanceof Error ? e.message : "Failed to list permissions",
        stalled: driveStall(e),
      };
    }
  }

  const targetPerm = perms.find(
    (p) =>
      p.type === "user" &&
      (p.emailAddress || "").toLowerCase() === toUserLower
  );
  if (targetPerm?.role === "owner") {
    return { kind: "alreadyOwned" };
  }

  try {
    if (targetPerm?.id) {
      // Promoting an existing grant to owner is idempotent, so a 5xx retry is
      // safe here.
      await withGoogleRetry(
        () =>
          drive.permissions.update(
            {
              fileId,
              permissionId: targetPerm.id!,
              requestBody: { role: "owner" },
              transferOwnership: true,
              supportsAllDrives: true,
            },
            { timeout: ADMIN_API_TIMEOUT_MS }
          ),
        { retryServerErrors: true }
      );
    } else {
      // Only retry rate-limit rejections for create: a 5xx might have committed
      // the ownership grant, and a blind retry could surface a confusing
      // "already owner" error, so leave server-error retries off.
      await withGoogleRetry(
        () =>
          drive.permissions.create(
            {
              fileId,
              requestBody: {
                type: "user",
                role: "owner",
                emailAddress: toUserLower,
              },
              transferOwnership: true,
              // Drive ignores sendNotificationEmail=false for ownership transfers
              // and always sends a notification; leaving the field off avoids API
              // warnings while documenting the behaviour for future readers.
              supportsAllDrives: true,
            },
            { timeout: ADMIN_API_TIMEOUT_MS }
          ),
        { retryServerErrors: false }
      );
    }
    return { kind: "transferred" };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (isNotOwnerError(msg)) {
      // "Not the current owner" can also mean the ownership ALREADY moved: a
      // 5xx-committed first attempt whose retry now fails, or a concurrent
      // chunk that beat us to the same item. Verify before misreporting a
      // completed transfer as notOwned — this path is rare (owned items only
      // reach here through those races), so the extra read is cheap.
      try {
        let pageToken: string | undefined;
        do {
          const check = await withGoogleRetry(
            () =>
              drive.permissions.list(
                {
                  fileId,
                  fields: "nextPageToken, permissions(type, role, emailAddress)",
                  pageSize: 100,
                  pageToken,
                  supportsAllDrives: true,
                },
                { timeout: ADMIN_API_TIMEOUT_MS }
              ),
            { retryServerErrors: true }
          );
          const nowOwner = (check.data.permissions || []).some(
            (p) =>
              p.type === "user" &&
              (p.emailAddress || "").toLowerCase() === toUserLower &&
              p.role === "owner"
          );
          if (nowOwner) return { kind: "transferred" };
          pageToken = check.data.nextPageToken ?? undefined;
        } while (pageToken);
      } catch {
        // Verification unavailable — fall through to the original outcome.
      }
      return { kind: "notOwned", reason: msg };
    }
    return { kind: "error", message: msg, stalled: driveStall(e) };
  }
}

function applyTransferResult(
  out: DriveTransferProgress,
  id: string,
  name: string | null,
  result: TransferOneOutcome
): void {
  switch (result.kind) {
    case "transferred":
      out.transferred++;
      return;
    case "alreadyOwned":
      out.alreadyOwned++;
      return;
    case "notOwned":
      out.notOwned++;
      return;
    case "error":
      out.errors.push({ id, name, message: result.message });
      return;
  }
}

// ---------------------------------------------------------------------------
// Mailbox export / import
//
// Export walks a user's Gmail and returns every message as its raw RFC 822
// MIME blob (base64url), one page at a time, so the client can stream a whole
// mailbox to disk without holding it server-side. Import inserts those raw
// messages into another mailbox via messages.insert (IMAP-APPEND semantics —
// no re-delivery, no spam reclassification), recreating the source's user
// labels by name first so restored mail keeps its organisation.
// ---------------------------------------------------------------------------

// Minimal scopes per operation. Export only reads; import only inserts and
// manages labels — keeping them separate means a compromised export token
// can never write to a mailbox.
const GMAIL_READONLY_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
];
const GMAIL_INSERT_SCOPES = ["https://www.googleapis.com/auth/gmail.insert"];
const GMAIL_LABELS_SCOPES = ["https://www.googleapis.com/auth/gmail.labels"];

// Raw messages (with attachments) can be large and slow to transfer, so the
// per-call Gmail timeout is more generous than the Admin SDK default.
const MAILBOX_API_TIMEOUT_MS = 60_000;
/** How long nothing may arrive while a message is fetched. */
const MAILBOX_SILENCE_MS = 45_000;
/** Longer for one large message: up to 50 MB has to leave this server first. */
const MAILBOX_UPLOAD_TIMEOUT_MS = 5 * 60_000;
/** Above this much base64, a message is uploaded as a file and not as JSON. */
const INSERT_AS_JSON_MAX_CHARS = 5 * 1024 * 1024;

const MAILBOX_EXPORT_DEFAULT_PAGE = 25;
const MAILBOX_EXPORT_MAX_PAGE = 50;
// Fetch raw messages in parallel per page. messages.get costs 5 quota units,
// so 3 in flight peaks at ~15 units/sec — faster than a serial walk while
// staying well under Gmail's 250 units/user/sec budget, with the retry layer
// absorbing the occasional 429. The count also bounds the byte budget's
// overshoot (see below), so it cannot be raised independently.
const MAILBOX_EXPORT_FETCH_CONCURRENCY = 3;
// Cumulative raw-byte budget per returned page. A single Gmail message can be
// ~67 MB base64url, so a page capped only by message count (up to 50) could
// hold multiple GB and throw `RangeError: Invalid string length` when
// NextResponse.json stringifies it — leaving that pageToken permanently
// unfinishable. Once a page's fetched bytes reach this budget we stop and
// return the remaining ids as `pendingIds` for the next call.
//
// The budget check happens when a worker CLAIMS the next id, so in-flight
// fetches can overshoot it by up to (concurrency - 1) × max-message: with
// 3 workers that's 16 MB + 2 × 67 MB ≈ 150 MB of base64 strings, and the
// response serialisation roughly triples that transiently. V8's real string
// cap is 2^29 - 24 chars (~512 MiB), so the worst case clears it with wide
// margin — raising either the budget or the concurrency erodes that margin
// and the RAM a small host needs. Always fetch at least one id so a lone
// oversized message still progresses.
const MAILBOX_EXPORT_PAGE_BYTE_BUDGET = 16 * 1024 * 1024;
/** No new message is started after this long, once there is something to return. */
const MAILBOX_EXPORT_PAGE_TIME_MS = 40_000;

/** Hard cap on messages accepted in a single import batch. */
export const MAILBOX_IMPORT_BATCH_CAP = 25;
// Insert messages with bounded concurrency. Gmail's insert quota (~10/user/sec)
// comfortably allows a few in flight; 3 keeps throughput up without tripping
// sustained rate limits.
const MAILBOX_IMPORT_INSERT_CONCURRENCY = 3;
// Gmail accepts messages up to ~50 MB of decoded RFC 822 bytes. `format=raw`
// returns those bytes base64url-encoded, which inflates them by ~4/3 — so a
// max-size message is ~67 MB of characters. The cap is set above that (with
// margin) so a large-but-legal message isn't rejected before it reaches Gmail,
// while still rejecting obviously bogus input early. Keep this comfortably
// below the import route's body cap (see MAX_BODY_BYTES there).
export const MAILBOX_MAX_RAW_CHARS = 72 * 1024 * 1024;

// Gmail label IDs are short opaque tokens (e.g. "INBOX", "Label_42",
// "CATEGORY_PERSONAL"). Reject anything that doesn't look like one before it
// reaches the API.
const GMAIL_LABEL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The complete, fixed set of Gmail system-label IDs. These IDs are identical
 * across every mailbox, so a message tagged with one can be imported as-is.
 * We key "is this a system label?" off this set rather than the `type` field
 * in the export header — that field is supplied by the (operator-uploaded)
 * file and must not be trusted to decide whether to map an ID straight through
 * or to match a user label by name.
 */
const SYSTEM_LABEL_IDS = new Set([
  "INBOX",
  "SENT",
  "DRAFT",
  "TRASH",
  "SPAM",
  "STARRED",
  "UNREAD",
  "IMPORTANT",
  "CHAT",
  "CATEGORY_PERSONAL",
  "CATEGORY_SOCIAL",
  "CATEGORY_PROMOTIONS",
  "CATEGORY_UPDATES",
  "CATEGORY_FORUMS",
]);

/**
 * System labels that must never be applied via messages.insert. CHAT is
 * reserved for Hangouts/Chat history and DRAFT belongs to the drafts API —
 * inserting a message tagged with either is rejected by Gmail.
 */
const NON_IMPORTABLE_LABELS = new Set(["CHAT", "DRAFT"]);

export interface GmailLabelInfo {
  id: string;
  name: string;
  /** "system" (INBOX, SENT, …) or "user" (custom labels). */
  type: string;
}

export interface ExportedMessage {
  id: string;
  threadId: string;
  /** Epoch-ms string as Gmail returns it, or null if absent. */
  internalDate: string | null;
  labelIds: string[];
  sizeEstimate: number;
  /** Full RFC 822 message, base64url-encoded (Gmail `format=raw`). */
  raw: string;
}

export interface MailboxExportPage {
  user: string;
  messages: ExportedMessage[];
  /** Pass back as `pageToken` to fetch the next page. Null when done. */
  nextPageToken: string | null;
  /** Gmail's rough total-message estimate, for progress display. */
  resultSizeEstimate: number | null;
  /**
   * Messages on this page that couldn't be fetched even after retries (e.g.
   * deleted mid-walk, or a persistent backend error). They're reported rather
   * than aborting the whole export — a backup with a known, listed gap beats a
   * backup that dies on message 9,001 of 50,000.
   */
  skipped: Array<{ id: string; error: string }>;
  /**
   * Message ids from the CURRENT list page that weren't fetched because the
   * page's cumulative byte budget was reached. Non-null means "call again with
   * these `pendingIds` (and the same `nextPageToken`) before advancing to the
   * next list page." Null/empty when the whole list page was fetched.
   */
  pendingIds: string[] | null;
  /**
   * The mailbox's labels. Returned only on the very first call (no `pageToken`
   * and no `pendingIds`), so the client can write them once into the export
   * header.
   */
  labels?: GmailLabelInfo[];
  /**
   * The caller went away mid-page (operator cancelled, or a proxy hung up) and
   * we stopped early. Whatever was fetched is still returned; `pendingIds`
   * carries the ids we abandoned so a re-run resumes instead of losing them.
   */
  aborted?: true;
}

/**
 * How many times a call that got no answer is tried again. Few and soon, as
 * the Google client's own (now switched off) retry did: a blip in name
 * resolution or a reset connection clears at once or not at all, and a
 * machine that is offline should say so in a second, not sit out the long
 * back-off meant for "Google asked us to slow down".
 */
const NO_RESPONSE_RETRIES = 2;
/** Once only for a call that sat out its whole time limit: each try costs that again. */
const TIMED_OUT_RETRIES = 1;

type RetryKind = "no" | "backoff" | "no-response";

/**
 * Decide whether a failed Google API call (Gmail, Drive, or Admin SDK) is worth
 * retrying, and on which schedule.
 *
 * 429 (rate limit) is safe — the request was rejected before any work.
 * Google also signals per-user rate limits as 403 with a rate/quota reason
 * (Drive's `userRateLimitExceeded`, Gmail's `rateLimitExceeded`, the Admin
 * SDK's per-minute quotas), so we honour those. Daily-quota and storage-quota
 * exhaustion look similar but cannot clear within a backoff window, so they are
 * never retried. 5xx backend blips and dropped connections are retriable only
 * for idempotent operations (`retryServerErrors`), never for non-idempotent
 * writes like message inserts, where the request might have committed and a
 * blind retry would duplicate. A call that provably never left this machine
 * (the name didn't resolve, the connection was refused) is safe to send again
 * whatever it was.
 */
function retryKindOf(e: unknown, opts: { retryServerErrors: boolean }): RetryKind {
  const status = httpStatusOf(e);
  const { rateLimited, exhausted } = quotaState(e);
  if (exhausted) return "no";
  if (status === 429) return "backoff";
  if (status === 403 && rateLimited) return "backoff";
  if (status !== null) {
    return opts.retryServerErrors && status >= 500 && status <= 599 ? "backoff" : "no";
  }
  // No HTTP answer at all.
  const code = networkErrorCode(e);
  if (code && NEVER_SENT_CODES.has(code)) return "no-response";
  return opts.retryServerErrors && isConnectionFault(e) ? "no-response" : "no";
}

/**
 * Retry a Google API call with exponential backoff + jitter on transient errors.
 *
 * Exported so API routes that talk to Gmail / Calendar directly get the same
 * rate-limit handling as the Admin SDK helpers here: use
 * `retryServerErrors: false` for non-idempotent writes (create, insert) and
 * `true` for reads and idempotent settings updates. Pass `signal` (a route's
 * `request.signal`) to stop as soon as the caller goes away; forward the same
 * signal in the per-call options to drop an in-flight request too, but only
 * where a dropped call can't leave a half-done write behind.
 */
export async function withGoogleRetry<T>(
  fn: () => Promise<T>,
  opts: { retries?: number; retryServerErrors: boolean; signal?: AbortSignal }
): Promise<T> {
  const retries = opts.retries ?? 5;
  let attempt = 0;
  let unanswered = 0;
  // Of those, the tries that sat out their whole time limit.
  let satOut = 0;
  // A try before the last one may have been carried out (see noteEarlierTry).
  let maybeDone = false;
  while (true) {
    // Before every attempt, not just the first: once the operator has cancelled
    // (or a proxy has timed out) another call only spends the tenant's API quota
    // on a response nobody will read.
    if (opts.signal?.aborted) throw new RequestAbortedError();
    try {
      return await fn();
    } catch (thrown) {
      // A cancellation is not a transient Google failure: never retry it, and
      // never sleep out a backoff for a caller that is already gone.
      if (opts.signal?.aborted) throw new RequestAbortedError();
      if (isAbortError(thrown)) throw thrown;
      attempt++;
      // Said with the error, for whoever weighs one silence against two (see
      // readSurely): this may be thrown after a single one. Added up, as what
      // was called may have counted its own.
      if (thrown instanceof GoogleTimeoutError) satOut += thrown.times;
      const e = thrown instanceof GoogleTimeoutError ? thrown.counted(satOut) : thrown;
      if (maybeDone) noteEarlierTry(e);
      maybeDone ||= judgeFailure(e).applied === "unknown";
      const kind = retryKindOf(e, opts);
      if (attempt > retries || kind === "no") throw e;
      const allowed = e instanceof GoogleTimeoutError ? TIMED_OUT_RETRIES : NO_RESPONSE_RETRIES;
      if (kind === "no-response" && ++unanswered > allowed) throw e;
      const backoff = Math.min(8000, 300 * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * 300);
      await new Promise((r) => setTimeout(r, backoff + jitter));
    }
  }
}

/** List a mailbox's labels (system + user). Read-only. */
export async function listGmailLabels(
  tenant: Tenant | null,
  userEmail: string
): Promise<GmailLabelInfo[]> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  const gmail = buildGmailClient(tenant, userEmail, GMAIL_READONLY_SCOPES);
  const res = await withGoogleRetry(
    () =>
      gmail.users.labels.list(
        { userId: "me" },
        { timeout: MAILBOX_API_TIMEOUT_MS }
      ),
    { retryServerErrors: true }
  );
  return (res.data.labels || []).map((l) => ({
    id: l.id || "",
    name: l.name || "",
    type: l.type || "user",
  }));
}

/**
 * Export one page of a user's mailbox.
 *
 * Lists up to `pageSize` message IDs (default 25, capped at 50), then fetches
 * each as its raw MIME blob with bounded concurrency, stopping once the page's
 * cumulative byte budget is reached and returning any unfetched ids as
 * `pendingIds`. The client re-calls with those `pendingIds` (carrying the same
 * `nextPageToken`) before advancing to the next list page. The very first call
 * (no `pageToken` and no `pendingIds`) also carries the label set so the client
 * can record it once in the export header. Read-only.
 */
export async function exportMailboxPage(
  tenant: Tenant | null,
  userEmail: string,
  opts: {
    pageToken?: string;
    pageSize?: number;
    includeSpamTrash?: boolean;
    /** Unfetched ids from a prior page whose byte budget was reached. */
    pendingIds?: string[];
    /** The route's `request.signal`: stop fetching once the caller is gone. */
    signal?: AbortSignal;
    /**
     * The export stopped for a limit, after waiting for as long as it waits,
     * and the operator carries on: said with every request from then until
     * one is answered. A message that is still refused for the limit, while
     * another is served, is left out and named: see readSurely.
     */
    impatient?: boolean;
    /**
     * A message that Gmail served earlier in this export, to compare one that
     * fails with. Which messages there are to ask about is otherwise only
     * known from this request, and one that asks for a single message knows
     * of none.
     */
    served?: string;
  } = {}
): Promise<MailboxExportPage> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  const pageSize = Math.min(
    MAILBOX_EXPORT_MAX_PAGE,
    Math.max(1, opts.pageSize ?? MAILBOX_EXPORT_DEFAULT_PAGE)
  );

  const gmail = buildGmailClient(tenant, userEmail, GMAIL_READONLY_SCOPES);

  // Two continuation modes:
  //  - pendingIds present → keep draining the current list page's ids; carry
  //    its nextPageToken (opts.pageToken) through unchanged.
  //  - otherwise → list the next page of ids as usual.
  let ids: string[];
  let listNextPageToken: string | null;
  let resultSizeEstimate: number | null;
  const continuing = !!(opts.pendingIds && opts.pendingIds.length > 0);
  if (continuing) {
    ids = opts.pendingIds!;
    listNextPageToken = opts.pageToken ?? null;
    resultSizeEstimate = null;
  } else {
    const listRes = await withGoogleRetry(
      () =>
        gmail.users.messages.list(
          {
            userId: "me",
            maxResults: pageSize,
            pageToken: opts.pageToken,
            includeSpamTrash: opts.includeSpamTrash ?? false,
          },
          { timeout: MAILBOX_API_TIMEOUT_MS, signal: opts.signal }
        ),
      { retryServerErrors: true, signal: opts.signal }
    );
    ids = (listRes.data.messages || [])
      .map((m) => m.id)
      .filter((id): id is string => !!id);
    listNextPageToken = listRes.data.nextPageToken || null;
    resultSizeEstimate = listRes.data.resultSizeEstimate ?? null;
  }

  // Preserve list order in the output so the export reads in the same order
  // Gmail returned it (newest first), even though fetches complete out of order.
  const messages: (ExportedMessage | undefined)[] = new Array(ids.length);
  const skipped: Array<{ id: string; error: string }> = [];
  // Cumulative raw bytes fetched this page. Once it reaches the budget we stop
  // claiming new ids; workers claim sequentially, so the fetched set is always a
  // prefix [0, cursor) and the unclaimed tail rolls over as pendingIds. The `?? 0` and
  // `budgetReached` flag guarantee at least one message is fetched.
  let accumulatedBytes = 0;
  let budgetReached = false;
  let cursor = 0;
  // Ids that reached a final state this call (fetched, or recorded as skipped).
  // Everything else rolls over to `pendingIds` — including a fetch a
  // cancellation abandoned, so a resumed export can never silently drop a
  // message it claimed but never wrote.
  const settled = new Array<boolean>(ids.length).fill(false);
  let aborted = false;
  let failure: unknown = null;

  const retry = { retryServerErrors: true, signal: opts.signal };
  const fetchRaw = (id: string) =>
    withGoogleRetry(
      () =>
        gmail.users.messages.get(
          { userId: "me", id, format: "raw" },
          { timeout: MAILBOX_SILENCE_MS, signal: opts.signal, ...LIMIT_ON_SILENCE }
        ),
      retry
    );
  /** Messages whose fetch has failed in this request: nothing to compare another with. */
  const inTrouble = new Set<string>();
  /**
   * Whether Gmail serves another message of this mailbox right now. Asked a
   * single time, and for the whole message, as `id` was: what costs less may
   * be answered where that is not. It is left once the answer has begun.
   *
   * Of a message that was served before, in this request or earlier in the
   * export, one such look decides: if that is not served now, Gmail is not
   * serving. Failing that, up to three of the newest in the mailbox are
   * looked at, since nothing is known about them. One that is refused (it is
   * gone, say) shows nothing either way, and the next is asked. In a mailbox
   * with no other message, `id` itself is asked about, without what is in it.
   */
  const askForAnother = async (id: string): Promise<void> => {
    inTrouble.add(id);
    /** The first refusal met: what is thrown when nothing at all is served. */
    let refusal: unknown = null;
    /** Served, refused, or (thrown as it is, at the end) not answered at all. */
    const look = async (
      ask: () => Promise<unknown>
    ): Promise<"served" | "refused" | { unanswered: unknown }> => {
      try {
        await withGoogleRetry(ask, { ...retry, retries: 0 });
        return "served";
      } catch (e) {
        if (isAbortError(e)) throw e;
        if (isPassingFailure(e)) return { unanswered: e };
        refusal ??= e;
        return "refused";
      }
    };
    const begun = (other: string) => () =>
      gmail.users.messages.get(
        { userId: "me", id: other, format: "raw" },
        { timeout: MAILBOX_SILENCE_MS, signal: opts.signal, ...BEGUN_IS_ENOUGH }
      );

    const known = ids.filter((_, i) => messages[i]).slice(0, 2);
    if (opts.served) known.push(opts.served);
    for (const other of known) {
      if (inTrouble.has(other)) continue;
      const found = await look(begun(other));
      if (found === "served") return;
      if (found !== "refused") throw found.unanswered;
    }

    // Which messages there are is not the question, and is asked as usual.
    const list = await withGoogleRetry(
      () =>
        gmail.users.messages.list(
          { userId: "me", maxResults: 10, includeSpamTrash: opts.includeSpamTrash ?? false },
          { timeout: MAILBOX_API_TIMEOUT_MS, signal: opts.signal }
        ),
      retry
    );
    const newest = (list.data.messages || []).flatMap((m) =>
      m.id && !inTrouble.has(m.id) ? [m.id] : []
    );
    let unanswered: unknown = null;
    for (const other of newest.slice(0, 3)) {
      const found = await look(begun(other));
      if (found === "served") return;
      if (found !== "refused") unanswered ??= found.unanswered;
    }
    if (unanswered !== null) throw unanswered;

    const itself = await look(() =>
      gmail.users.messages.get(
        { userId: "me", id, format: "minimal", fields: "id" },
        { timeout: MAILBOX_API_TIMEOUT_MS, signal: opts.signal }
      )
    );
    if (itself === "served") return;
    throw itself === "refused" ? refusal : itself.unanswered;
  };

  const startedAt = Date.now();
  const worker = async () => {
    while (cursor < ids.length && !budgetReached && failure === null) {
      // A cancelled operator (or a proxy that gave up) must not keep pulling
      // raw messages for a socket nobody is reading — each one costs Gmail
      // quota and up to tens of MB of heap.
      if (opts.signal?.aborted) {
        aborted = true;
        break;
      }
      // On a slow line, or with messages that keep failing: hand over what
      // there is while whoever asked is still waiting for it.
      if (Date.now() - startedAt > MAILBOX_EXPORT_PAGE_TIME_MS && settled.some(Boolean)) {
        budgetReached = true;
        break;
      }
      const idx = cursor++;
      const id = ids[idx];
      try {
        const r = await readSurely(
          () => fetchRaw(id),
          () => askForAnother(id),
          { impatient: opts.impatient }
        );
        // A message with no raw body (e.g. a Chat / structured item) can't be
        // re-imported, so record it as skipped rather than writing an empty,
        // unimportable line that the importer would later count as a failure.
        if (!r.data.raw) {
          skipped.push({ id, error: "Message has no exportable raw content" });
          settled[idx] = true;
          continue;
        }
        messages[idx] = {
          id: r.data.id || id,
          threadId: r.data.threadId || "",
          internalDate: r.data.internalDate ?? null,
          labelIds: r.data.labelIds || [],
          sizeEstimate: r.data.sizeEstimate ?? 0,
          raw: r.data.raw,
        };
        settled[idx] = true;
        accumulatedBytes += r.data.raw.length;
        if (accumulatedBytes >= MAILBOX_EXPORT_PAGE_BYTE_BUDGET) {
          // Stop starting new fetches; in-flight ones finish and fill their
          // (contiguous, lower) indices before the pool drains.
          budgetReached = true;
        }
      } catch (e) {
        // A fetch dropped by the cancellation is not an unfetchable message:
        // leave the id unsettled so it rolls over to pendingIds instead of
        // being reported as a permanent gap in the backup.
        if (isAbortError(e)) {
          aborted = true;
          break;
        }
        // Google is out of reach, or refuses this mailbox: that is no fault
        // of the message (readSurely tells the two apart). The page is asked
        // for again as a whole, since a message left out of a backup for a
        // passing fault is a gap nobody would find before they needed it.
        if (judgeFailure(e).about !== "item") {
          failure ??= e;
          break;
        }
        // Don't let one unfetchable message abort the whole mailbox export —
        // record it and move on.
        skipped.push({ id, error: e instanceof Error ? e.message : String(e) });
        settled[idx] = true;
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(MAILBOX_EXPORT_FETCH_CONCURRENCY, ids.length || 1) },
      worker
    )
  );

  if (failure !== null && !aborted && !opts.signal?.aborted) {
    // With something to hand over, hand it over: the rest rolls over below,
    // and the next call meets the same fault if it is still there.
    if (!settled.some(Boolean)) throw failure;
  }

  // Ids that never reached a final state roll over to the next call: the tail
  // the byte budget stopped us claiming plus, after a cancellation, the fetch
  // we abandoned. With no cancellation this is exactly `ids.slice(cursor)`,
  // since claims are sequential and every claimed id settles.
  const unsettled = ids.filter((_, i) => !settled[i]);
  const pendingIds = unsettled.length > 0 ? unsettled : null;
  const wasAborted = aborted || opts.signal?.aborted === true;

  const page: MailboxExportPage = {
    user: userEmail.toLowerCase(),
    messages: messages.filter((m): m is ExportedMessage => !!m),
    skipped,
    nextPageToken: listNextPageToken,
    resultSizeEstimate,
    pendingIds,
  };
  if (wasAborted) page.aborted = true;
  // Labels belong on the first call only (no pageToken and not a continuation),
  // and are pointless once the caller has gone — one more Gmail call for an
  // export header nobody will write.
  if (!opts.pageToken && !continuing && !wasAborted) {
    page.labels = await listGmailLabels(tenant, userEmail);
  }
  return page;
}

export interface ImportLabelResolution {
  /** `{ sourceLabelId: targetLabelId }`, applied to each message before insert. */
  map: Record<string, string>;
  /**
   * Labels that could not be matched or created. Messages that carry them
   * import without them; the caller says which. At most 200 are listed; the
   * count is exact.
   */
  unmapped: Array<{ id: string; name: string; reason: string }>;
  unmappedCount: number;
}

function unmappedLabelTracker() {
  const list: ImportLabelResolution["unmapped"] = [];
  let count = 0;
  return {
    add(id: string, name: string, reason: string) {
      count++;
      if (list.length < 200) {
        list.push({ id, name: name.slice(0, 225), reason: reason.slice(0, 300) });
      }
    },
    get list() {
      return list;
    },
    get count() {
      return count;
    },
  };
}

/**
 * Resolve the source mailbox's labels to label IDs in the target mailbox,
 * creating any missing user labels by name.
 *
 * System labels (INBOX, SENT, IMPORTANT, CATEGORY_*, …) use IDs that are
 * identical across every mailbox, so they map to themselves. User labels have
 * arbitrary per-mailbox IDs, so we match on (case-insensitive) name and create
 * the label when the target doesn't have it yet. Returns a `{ sourceId:
 * targetId }` map the caller applies to each message's labelIds before import.
 */
export async function resolveImportLabels(
  tenant: Tenant | null,
  userEmail: string,
  sourceLabels: GmailLabelInfo[],
  opts: {
    /** The route's `request.signal`: stop creating labels once the caller is gone. */
    signal?: AbortSignal;
  } = {}
): Promise<ImportLabelResolution> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  if (!Array.isArray(sourceLabels)) {
    throw new ValidationError("sourceLabels must be an array");
  }

  const gmail = buildGmailClient(tenant, userEmail, GMAIL_LABELS_SCOPES);

  // Only USER labels are matched/created by name. System labels are excluded
  // from this map so a source user-label literally named "Important" (or
  // "Inbox", "Sent", …) can never be remapped onto the target's IMPORTANT/
  // INBOX/SENT system label — which would silently force-mark or un-archive
  // every message that carried it.
  const byNameLower = new Map<string, string>();
  const refreshExisting = async () => {
    const res = await withGoogleRetry(
      () =>
        gmail.users.labels.list(
          { userId: "me" },
          { timeout: MAILBOX_API_TIMEOUT_MS, signal: opts.signal }
        ),
      { retryServerErrors: true, signal: opts.signal }
    );
    byNameLower.clear();
    for (const l of res.data.labels || []) {
      if (l.id && l.name && (l.type || "") !== "system") {
        byNameLower.set(l.name.toLowerCase(), l.id);
      }
    }
  };
  await refreshExisting();

  const map: Record<string, string> = {};
  const unmapped = unmappedLabelTracker();
  // Labels that need an API round trip (create, or conflict-resolve). Mapped
  // sequentially below only in the cheap in-memory cases.
  const pending: Array<{ sourceId: string; name: string; nameLower: string }> =
    [];
  for (const sl of sourceLabels) {
    const sourceId = sl?.id;
    if (!sourceId || !GMAIL_LABEL_ID_RE.test(sourceId)) continue;

    // System labels share IDs across mailboxes — map straight through. Decide
    // this from the known ID set, not the file-supplied `type`.
    if (SYSTEM_LABEL_IDS.has(sourceId)) {
      map[sourceId] = sourceId;
      continue;
    }

    // Reject empty or implausibly long names before calling create — Gmail
    // caps label names at 225 chars, so anything longer is junk from a
    // malformed/crafted export and would only waste a failing API round trip.
    const name = (sl.name || "").trim();
    if (!name || name.length > 225) {
      unmapped.add(sourceId, sl.name || "", name ? "The name is longer than Gmail allows" : "The label has no name");
      continue;
    }
    const nameLower = name.toLowerCase();

    const existing = byNameLower.get(nameLower);
    if (existing) {
      map[sourceId] = existing;
      continue;
    }
    pending.push({ sourceId, name, nameLower });
  }

  // Share one in-flight re-list between concurrently conflicting workers.
  let refreshing: Promise<void> | null = null;
  const refreshOnce = () => {
    if (!refreshing) {
      refreshing = refreshExisting().finally(() => {
        refreshing = null;
      });
    }
    return refreshing;
  };

  // Create missing labels with bounded concurrency: creates are independent,
  // and a serial walk turns a label-heavy mailbox (Gmail allows up to 10,000)
  // into a minutes-long stall of the labels route. Conflicts from duplicate
  // names in flight resolve through the shared re-list below, exactly like the
  // serial version did.
  const LABEL_CREATE_CONCURRENCY = 5;
  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      // Between creates: what exists already stays, and a re-run maps it by
      // name instead of creating it again.
      if (opts.signal?.aborted) throw new RequestAbortedError();
      const item = pending[cursor++];
      // An earlier worker may have created this name (case-variant duplicates
      // in the export) — map without another round trip.
      const existing = byNameLower.get(item.nameLower);
      if (existing) {
        map[item.sourceId] = existing;
        continue;
      }
      try {
        // Safe to retry server errors: a 5xx that actually created the label
        // surfaces as a 409 on the retry, which the catch below turns into a
        // re-list + map rather than a duplicate.
        const created = await withGoogleRetry(
          () =>
            gmail.users.labels.create(
              {
                userId: "me",
                requestBody: {
                  name: item.name,
                  labelListVisibility: "labelShow",
                  messageListVisibility: "show",
                },
              },
              { timeout: MAILBOX_API_TIMEOUT_MS }
            ),
          { retryServerErrors: true }
        );
        if (created.data.id) {
          map[item.sourceId] = created.data.id;
          byNameLower.set(item.nameLower, created.data.id);
        } else {
          unmapped.add(item.sourceId, item.name, "Gmail did not return the new label");
        }
      } catch (e) {
        if (isAbortError(e)) throw e;
        // A racing create (or a name that already exists under a different case)
        // surfaces as a conflict — re-list and map to whatever now exists.
        if (isAlreadyExistsError(e)) {
          await refreshOnce();
          const now = byNameLower.get(item.nameLower);
          if (now) {
            map[item.sourceId] = now;
            continue;
          }
          // Gmail's own names (Inbox, Sent…) and nested names whose parent
          // clashes land here: taken, but not by a label we can use.
          unmapped.add(item.sourceId, item.name, "Gmail says the name is taken, but not by a label this import can use");
          continue;
        }
        // Any other failure: the messages still import, without this label,
        // and the caller is told which labels those are.
        unmapped.add(item.sourceId, item.name, e instanceof Error ? e.message : String(e));
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(LABEL_CREATE_CONCURRENCY, pending.length || 1) },
      worker
    )
  );
  return { map, unmapped: unmapped.list, unmappedCount: unmapped.count };
}

export interface ImportMessageInput {
  raw: string;
  labelIds?: string[];
}

export interface ImportBatchResult {
  inserted: number;
  failed: number;
  errors: Array<{ index: number; message: string }>;
  /**
   * The caller went away mid-batch (operator cancelled, or a proxy hung up) and
   * the remaining messages were never attempted.
   */
  aborted?: true;
  /**
   * Indexes into the request's `messages` array that were actually inserted.
   * Reported on a cancelled or interrupted batch only: messages.insert has no
   * dedup key, so a re-run that re-sends one of these stores a duplicate copy.
   */
  insertedIndexes?: number[];
  /**
   * Indexes of messages Gmail refused with their labels and accepted without
   * them. They are in the mailbox, counted under `inserted`, but carry none of
   * their labels (not even Inbox or Unread), so the caller says so.
   */
  insertedWithoutLabels?: number[];
  /**
   * Set when Google could not be used for the rest of the batch: why, and
   * whether it is worth trying again shortly. What is in neither
   * `insertedIndexes` nor `errors` was not stored, and is to be sent again.
   */
  interrupted?: { reason: string; retry: boolean };
}

// A real message carries a handful of labels; cap the array so a crafted
// export can't attach a huge label list to inflate the insert payload.
const MAX_LABELS_PER_MESSAGE = 100;

/** Drop label IDs that are malformed or can't be applied on insert. */
function sanitizeImportLabelIds(labelIds: unknown): string[] {
  if (!Array.isArray(labelIds)) return [];
  const out: string[] = [];
  for (const l of labelIds) {
    if (out.length >= MAX_LABELS_PER_MESSAGE) break;
    if (typeof l !== "string") continue;
    if (!GMAIL_LABEL_ID_RE.test(l)) continue;
    if (NON_IMPORTABLE_LABELS.has(l)) continue;
    out.push(l);
  }
  return out;
}

/**
 * Insert a batch of raw messages into `userEmail`'s mailbox.
 *
 * Uses messages.insert (IMAP-APPEND semantics): the message is added directly
 * without re-delivery or spam reclassification, and `internalDateSource:
 * "dateHeader"` keeps each message ordered by its original Date header rather
 * than "now". Per-message failures are collected, never thrown, so one bad
 * message doesn't abort the batch. A message that fails because of a label is
 * retried once with no labels, so a stale/unknown label can't lose the mail.
 */
export async function importMessageBatch(
  tenant: Tenant | null,
  userEmail: string,
  messages: ImportMessageInput[],
  opts: {
    /** The route's `request.signal`: stop inserting once the caller is gone. */
    signal?: AbortSignal;
    /**
     * The last attempt was interrupted. Send one message by itself first: if
     * Google is still out of reach, one is left in doubt and not a handful.
     */
    probe?: boolean;
  } = {}
): Promise<ImportBatchResult> {
  if (!isValidEmail(userEmail)) {
    throw new ValidationError("userEmail must be a valid email address");
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ValidationError("messages must be a non-empty array");
  }
  if (messages.length > MAILBOX_IMPORT_BATCH_CAP) {
    throw new ValidationError(
      `Too many messages in one import batch — cap is ${MAILBOX_IMPORT_BATCH_CAP}`
    );
  }

  const gmail = buildGmailClient(tenant, userEmail, GMAIL_INSERT_SCOPES);
  const out: ImportBatchResult = { inserted: 0, failed: 0, errors: [] };
  // Tracked for the cancelled case: the operator's re-run has to know exactly
  // which messages already landed, because insert cannot dedup them.
  const insertedIndexes: number[] = [];
  const withoutLabels: number[] = [];

  // Google is out of reach, or won't have any of it: stop claiming messages.
  let interrupted: ImportBatchResult["interrupted"];

  const giveUpOn = (index: number, message: string) => {
    out.failed++;
    out.errors.push({ index, message });
  };
  const settleFailure = (index: number, e: unknown) => {
    const { about, applied } = judgeFailure(e);
    const message = e instanceof Error ? e.message : String(e);
    if (about !== "item") {
      // One lasting refusal outweighs any number of passing faults.
      if (!interrupted || (interrupted.retry && about === "access")) {
        interrupted = { reason: message, retry: about === "moment" };
      }
    } else if (applied === "no") {
      return giveUpOn(index, message);
    }
    if (applied === "unknown") {
      giveUpOn(
        index,
        `${message.replace(/[.\s]+$/, "")}. Google may have added it all the same: look for it in the mailbox before sending it again`
      );
    }
    // Otherwise it was certainly not stored, and goes again with the rest.
  };

  /**
   * One insert. A large message goes to Gmail's upload address as the mail
   * itself; Google documents that for files, and is known to turn away a JSON
   * request of more than a few megabytes.
   */
  const insert = (raw: string, labelIds: string[]) => {
    const params = { userId: "me", internalDateSource: "dateHeader" } as const;
    const labels = labelIds.length ? { labelIds } : {};
    // 429-only retry: insert is NOT idempotent, so a 5xx (which might have
    // committed the message) must surface as a failure rather than risk a
    // duplicate on a blind retry. Rate-limit rejections never reach Gmail's
    // store, so backing off and retrying those is safe.
    return withGoogleRetry(
      () =>
        raw.length <= INSERT_AS_JSON_MAX_CHARS
          ? gmail.users.messages.insert(
              { ...params, requestBody: { raw, ...labels } },
              { timeout: MAILBOX_API_TIMEOUT_MS }
            )
          : gmail.users.messages.insert(
              {
                ...params,
                requestBody: labels,
                media: {
                  mimeType: "message/rfc822",
                  body: Readable.from(Buffer.from(raw, "base64url")),
                },
              },
              { timeout: MAILBOX_UPLOAD_TIMEOUT_MS }
            ),
      { retryServerErrors: false }
    );
  };

  const insertOne = async (i: number): Promise<void> => {
    const raw = typeof messages[i]?.raw === "string" ? messages[i].raw : "";
    if (!raw) return giveUpOn(i, "Message has no raw content");
    if (raw.length > MAILBOX_MAX_RAW_CHARS) return giveUpOn(i, "Message exceeds the size limit");
    const labelIds = sanitizeImportLabelIds(messages[i].labelIds);

    try {
      await insert(raw, labelIds);
      out.inserted++;
      insertedIndexes.push(i);
    } catch (e) {
      // Retry once with no labels — the most common insert rejection is an
      // unapplicable label. But ONLY when the first attempt definitely did not
      // commit: a 4xx (other than 429) is a clean rejection by Gmail, so the
      // message was never stored and re-inserting can't duplicate it. A 5xx,
      // timeout, or network error is ambiguous — the message may have
      // committed before the response was lost — so we must NOT re-insert, or
      // we'd silently store a duplicate (messages.insert has no dedup key).
      // A refusal of the account or of the pace is not about the labels:
      // retrying without them would store the message stripped for no reason.
      if (labelIds.length === 0 || judgeFailure(e).about !== "item") return settleFailure(i, e);
      try {
        await insert(raw, []);
        out.inserted++;
        insertedIndexes.push(i);
        withoutLabels.push(i);
      } catch (e2) {
        settleFailure(i, e2);
      }
    }
  };

  // Insert with bounded concurrency. Each message is independent and insert
  // order doesn't matter (dates come from each message's own header), so a small
  // worker pool roughly triples throughput over a serial loop while staying well
  // under Gmail's insert quota (~10 inserts/user/sec). The per-message failure
  // isolation and no-blind-retry duplicate protection above are unchanged, and
  // the synchronous counter/array mutations can't interleave mid-statement.
  let cursor = 0;
  let aborted = false;
  const worker = async () => {
    while (cursor < messages.length) {
      // Between messages only: a cancelled operator re-runs this batch, and
      // every further insert here becomes a duplicate they have to hunt down.
      // The insert already in flight is deliberately left to finish — dropping
      // it mid-write would leave us unable to say whether Gmail stored it.
      if (opts.signal?.aborted) {
        aborted = true;
        break;
      }
      if (interrupted) break;
      await insertOne(cursor++);
    }
  };
  if (opts.probe && !opts.signal?.aborted) await insertOne(cursor++);
  await Promise.all(
    Array.from(
      { length: Math.min(MAILBOX_IMPORT_INSERT_CONCURRENCY, messages.length) },
      worker
    )
  );

  if (aborted) out.aborted = true;
  if (interrupted) out.interrupted = interrupted;
  if (aborted || interrupted) {
    // Sorted so the log and a resumed run read in message order (inserts
    // complete out of order under the worker pool).
    out.insertedIndexes = insertedIndexes.sort((a, b) => a - b);
  }
  if (withoutLabels.length > 0) {
    out.insertedWithoutLabels = withoutLabels.sort((a, b) => a - b);
  }

  return out;
}
