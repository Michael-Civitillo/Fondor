/**
 * The errors the Google helpers throw, and the questions asked of any error:
 * what HTTP status did Google answer with, was the request cancelled, and is
 * it worth asking again.
 *
 * They live apart from admin-sdk.ts so that code which only needs to
 * recognise an error does not load the Google client libraries with it.
 * src/lib/api-errors.ts is imported by every route, including the ones that
 * never call Google (the tenant list every page asks for, the configuration
 * routes): when these lived in admin-sdk.ts, the first page anyone opened
 * loaded seven Google API clients and the auth stack behind them.
 *
 * Imports nothing but one small module, on purpose. admin-sdk.ts re-exports
 * what routes use from here, so existing imports from it keep working.
 */
import { tokenAnswerOf } from "./connection-diagnosis";

/** What a licence change was about to act on is no longer what was confirmed. */
export class LicenseChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LicenseChangedError";
  }
}

/**
 * A Security Check fix was refused because what it was about to change is no
 * longer what the operator confirmed. Not a Google failure and not a bad
 * request: the answer is to scan again.
 */
export class SecurityFixStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecurityFixStaleError";
  }
}

/**
 * An address that reaches no account. Said in a sentence, because the people
 * using this are not going to know what "Resource Not Found: userKey" means.
 */
export class NoSuchAccountError extends Error {
  constructor(email: string) {
    super(`There is no account with the address ${email}.`);
    this.name = "NoSuchAccountError";
  }
}

/** The address a new account was to be created with is already taken. */
export class UserAlreadyExistsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserAlreadyExistsError";
  }
}

/** Best-effort extraction of an HTTP status from a googleapis error. */
export function httpStatusOf(e: unknown): number | null {
  if (typeof e !== "object" || e === null) return null;
  const err = e as {
    code?: unknown;
    status?: unknown;
    response?: { status?: unknown };
  };
  // Try each source in turn and return the first that yields a real number —
  // gaxios sometimes puts a non-numeric string (e.g. "ERR_BAD_REQUEST") in
  // `.code` while the actual HTTP status lives on `.response.status`.
  for (const raw of [err.status, err.response?.status, err.code]) {
    // `Number(null)` is 0, which would read as a real status and hide a
    // network error behind "status 0" — skip absent values explicitly.
    if (raw === null || raw === undefined) continue;
    const n = typeof raw === "number" ? raw : Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** The HTTP status a Google API rejection carried, for routes mapping errors. */
export function googleHttpStatus(e: unknown): number | null {
  return httpStatusOf(e);
}

/**
 * The caller's request went away — the operator clicked Cancel, or a reverse
 * proxy hung up — and a long-running helper stopped on purpose. Kept distinct
 * from a Google rejection so routes can answer with a cancellation instead of
 * reporting an upstream failure that never happened.
 */
export class RequestAbortedError extends Error {
  constructor(message = "Request cancelled by the client") {
    super(message);
    this.name = "RequestAbortedError";
  }
}

/**
 * Google did not answer within the time a call was given. The HTTP client
 * reports that in the same words as a cancellation ("The operation was
 * aborted."), which told the operator somebody had stopped it and kept a read
 * from being tried again. The code is the one a connection that timed out
 * lower down carries, so the retry rules treat the two alike.
 */
export class GoogleTimeoutError extends Error {
  readonly code = "ETIMEDOUT";
  /**
   * How many tries of the call sat out the limit at the call itself, this
   * one included. The retry layer says (withGoogleRetry): it gives up on a
   * call at its second silence, and also at its first when the tries before
   * that failed in another way. One, for a call made without it. None, for
   * the request for an access token: the call it was for was never made, and
   * its silence says nothing of the thing the call was about. (Counted, two
   * silences of that request left messages out of an export, as ones Gmail
   * would not serve, that Gmail had never been asked for.)
   */
  times = 1;
  constructor(ms: number, cause?: unknown) {
    super(`Google did not answer within ${Math.round(ms / 1000)} seconds.`, { cause });
    this.name = "GoogleTimeoutError";
  }

  /**
   * This error, for a call of which `times` tries sat out the limit. Another
   * object when that is not what this one says: one error can be in the hands
   * of several calls at once (they wait for the same access token), and what
   * is counted for one of them is not to be read by the others.
   */
  counted(times: number): GoogleTimeoutError {
    if (times === this.times) return this;
    const copy = new GoogleTimeoutError(0, this.cause);
    copy.message = this.message;
    copy.stack = this.stack;
    copy.times = times;
    return copy;
  }
}

/**
 * A call that keeps failing as if Google were away, while Google answers
 * others like it: the trouble is with this one message, file or account.
 */
export class OwnFaultError extends Error {
  /** Google's status, so that routes answer as they do for any refusal. */
  readonly status?: number;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "OwnFaultError";
    this.status = httpStatusOf(cause) ?? undefined;
  }
}

/**
 * True for our own cancellation and for the shapes an aborted fetch reaches us
 * as through gaxios (which copies the DOMException name into `code`).
 * Deliberately does NOT match GoogleTimeoutError: that is our own per-call
 * timeout firing, which is a real upstream failure and stays retriable.
 */
export function isAbortError(e: unknown): boolean {
  if (e instanceof RequestAbortedError) return true;
  if (typeof e !== "object" || e === null) return false;
  const err = e as { name?: unknown; code?: unknown };
  return (
    err.name === "AbortError" ||
    err.code === "AbortError" ||
    err.code === "ABORT_ERR" ||
    err.code === "ERR_CANCELED"
  );
}

// ---------------------------------------------------------------------------
// What a failure means
// ---------------------------------------------------------------------------

/** Where every access token comes from. */
export const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

/**
 * Collect the machine-readable `reason` codes (and any quota-limit names) a
 * Google API error carries, from every place the client libraries put them:
 * the legacy `errors[].reason` list (Drive, Gmail, Calendar) and the newer
 * ErrorInfo `details[]` entries (Admin SDK, Reports). Lower-cased.
 */
export function googleErrorInfo(e: unknown): { reasons: string[]; quotaLimits: string[] } {
  const reasons: string[] = [];
  const quotaLimits: string[] = [];
  if (typeof e !== "object" || e === null) return { reasons, quotaLimits };
  const err = e as {
    errors?: unknown;
    response?: { data?: { error?: { errors?: unknown; details?: unknown } } };
  };
  const collect = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const entry = item as
        | { reason?: unknown; metadata?: { quota_limit?: unknown } }
        | null;
      if (typeof entry?.reason === "string" && entry.reason) {
        reasons.push(entry.reason.toLowerCase());
      }
      const limit = entry?.metadata?.quota_limit;
      if (typeof limit === "string" && limit) quotaLimits.push(limit.toLowerCase());
    }
  };
  collect(err.errors);
  collect(err.response?.data?.error?.errors);
  collect(err.response?.data?.error?.details);
  return { reasons, quotaLimits };
}

// Per-user / per-minute throttles: the request was rejected before any work,
// so backing off and retrying is safe and usually succeeds.
const RATE_LIMIT_REASONS = new Set([
  "ratelimitexceeded",
  "userratelimitexceeded",
  "sharingratelimitexceeded",
  "rate_limit_exceeded",
  "resource_exhausted",
]);
// Budget exhaustion: a retry seconds later can never succeed and only burns
// the whole backoff schedule (~10 s) before surfacing the same error.
const EXHAUSTED_QUOTA_REASONS = new Set([
  "dailylimitexceeded",
  "storagequotaexceeded",
]);

/** Whether Google's refusal is about rate or quota, and which kind. */
export function quotaState(e: unknown): { rateLimited: boolean; exhausted: boolean; msg: string } {
  const msg =
    typeof e === "object" && e && "message" in e
      ? String((e as { message?: unknown }).message ?? "").toLowerCase()
      : "";
  const { reasons, quotaLimits } = googleErrorInfo(e);
  const exhausted =
    reasons.some((r) => EXHAUSTED_QUOTA_REASONS.has(r)) ||
    quotaLimits.some((q) => q.includes("perday")) ||
    /per day|daily limit|daily quota|storage quota/.test(msg);
  const rateLimited =
    reasons.some((r) => RATE_LIMIT_REASONS.has(r)) ||
    msg.includes("rate limit") ||
    msg.includes("ratelimit") ||
    msg.includes("user rate") ||
    msg.includes("quota");
  return { rateLimited, exhausted, msg };
}

/** Google said "slow down" or "out of quota", which says nothing about the request itself. */
export function isQuotaRefusal(e: unknown): boolean {
  const status = httpStatusOf(e);
  if (status === 429) return true;
  if (status !== 403) return false;
  const { rateLimited, exhausted } = quotaState(e);
  return rateLimited || exhausted;
}

/**
 * The system error code of a call that got no answer at all, from wherever
 * the HTTP client left it: on the error itself, or down its chain of causes
 * (Node's "fetch failed" carries the real reason one or two levels down).
 */
export function networkErrorCode(e: unknown): string | null {
  let cur: unknown = e;
  for (let depth = 0; depth < 5 && typeof cur === "object" && cur !== null; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code)) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

// Nothing left this machine: the name didn't resolve, or nothing accepted the
// connection. Sending again can't repeat anything, so even a write may retry.
export const NEVER_SENT_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
]);
// The connection failed somewhere along the way. The request may have
// arrived, so only a call that is safe to repeat retries these.
export const DROPPED_CONNECTION_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
  "ENETDOWN",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  // The answer stopped half-way.
  "ERR_STREAM_PREMATURE_CLOSE",
]);

/**
 * Whether a call got no answer because of the connection, as far as can be
 * told: by the code, or by what Node's fetch and the older node-fetch say for
 * any failed connection whose code got lost on the way.
 */
export function isConnectionFault(e: unknown): boolean {
  const code = networkErrorCode(e);
  if (code && (NEVER_SENT_CODES.has(code) || DROPPED_CONNECTION_CODES.has(code))) return true;
  const msg = quotaState(e).msg;
  return (
    /econnreset|etimedout|socket hang up|network|timeout|fetch failed/.test(msg) ||
    /^request to .* failed/.test(msg)
  );
}

/** The failed request was the one for an access token: the call itself was never made. */
function failedAtTokenRequest(e: unknown): boolean {
  let cur: unknown = e;
  for (let depth = 0; depth < 5 && typeof cur === "object" && cur !== null; depth++) {
    const { config, cause } = cur as { config?: { url?: unknown }; cause?: unknown };
    if (config?.url !== undefined) return String(config.url) === TOKEN_ENDPOINT;
    cur = cause;
  }
  return false;
}

/**
 * Failures of a call that had been sent before, and may have been carried out
 * then. The last try can fail in a way that surely did nothing (the name no
 * longer resolves), and by itself said that nothing had been changed.
 */
const sentBefore = new WeakSet<object>();

/** Note that an earlier try of the call that ended with `e` may have gone through. */
export function noteEarlierTry(e: unknown): void {
  if (typeof e === "object" && e !== null) sentBefore.add(e);
}

/** What a failed call says about the calls that were to come after it. */
export interface FailureVerdict {
  /**
   * "item": Google refused this one thing, and the next is another question.
   * "moment": Google could not be asked just now (no connection, "slow down",
   * a fault on its side), so the same call is worth making again soon.
   * "access": the next call would be refused too, and so would this one again:
   * the key, the permission, the account, or a limit that lasts for hours.
   */
  about: "item" | "moment" | "access";
  /** Whether a write may have been carried out all the same. */
  applied: "no" | "unknown";
}

/**
 * Tell a refusal of one item apart from Google being out of reach.
 *
 * Long jobs take one item after another, and used to put down every failure
 * to the item in hand. A connection lost for ten seconds then "failed" every
 * message it met on the way, at full speed, and the job reported itself
 * finished with most of a mailbox missing.
 */
export function judgeFailure(e: unknown): FailureVerdict {
  const verdict = judgeLastTry(e);
  if (typeof e === "object" && e !== null && sentBefore.has(e)) verdict.applied = "unknown";
  return verdict;
}

function judgeLastTry(e: unknown): FailureVerdict {
  if (e instanceof OwnFaultError) return { ...judgeFailure(e.cause), about: "item" };
  if (failedAtTokenRequest(e)) {
    const answer = tokenAnswerOf(e);
    return { about: answer === "none" ? "moment" : "access", applied: "no" };
  }
  const status = httpStatusOf(e);
  if (status === null) {
    const code = networkErrorCode(e);
    return {
      // Neither an answer nor a connection fault: nothing to wait out.
      about: isConnectionFault(e) ? "moment" : "item",
      applied: code && NEVER_SENT_CODES.has(code) ? "no" : "unknown",
    };
  }
  if (isQuotaRefusal(e)) {
    return { about: quotaState(e).exhausted ? "access" : "moment", applied: "no" };
  }
  if (status >= 500) return { about: "moment", applied: "unknown" };
  const { reasons } = googleErrorInfo(e);
  const access = status === 401 || status === 403 || reasons.includes("failedprecondition");
  return { about: access ? "access" : "item", applied: "no" };
}

/**
 * Whether the same request may well succeed in a moment: Google could not be
 * reached, asked for a pause, or had a fault of its own. Routes pass this on
 * so that a page with a long job waits and asks again, and gives up on
 * everything else at once.
 */
export function isPassingFailure(e: unknown): boolean {
  return judgeFailure(e).about === "moment";
}

/** Does Google answer this? A refusal is an answer too. */
export async function isAnswered(ask: () => Promise<unknown>): Promise<boolean> {
  return (await answerTo(ask)) !== "none";
}

/**
 * What came back for a question asked only to find out whether Google is
 * there. A refusal is an answer too, but one that may come from the door: an
 * administrator without a mailbox is turned away there while Gmail serves
 * nobody.
 */
async function answerTo(ask: () => Promise<unknown>): Promise<"answered" | "refused" | "none"> {
  try {
    await ask();
    return "answered";
  } catch (e) {
    if (isAbortError(e)) throw e;
    return isPassingFailure(e) ? "none" : "refused";
  }
}

/**
 * Accounts failing as if Google were away, with nothing to say otherwise but a
 * refusal: from this many on it is taken for an outage. One or two can have a
 * fault of their own.
 */
const OUTAGE_AT = 3;

/** Times running that one thing has to fail by itself before the fault is taken for its own: see readSurely. */
const OF_ITS_OWN = 4;
/** Silences that are enough for the same: each lasts a whole time limit. */
const SAT_OUT_ENOUGH = 2;

/**
 * Read one of many things, telling a fault of its own from Google being away.
 *
 * A server error, a timeout or "slow down" usually means that Google is out
 * of reach for a moment, and that the same request is worth making again. For
 * some messages, files and accounts it is all Google ever answers, and a job
 * that waited for a better answer never got past them. So `other`, the same
 * question about something else, is asked as well: a single time, with
 * nothing tried again, right after this failed through all its tries. When
 * that is served, and this fails again, OF_ITS_OWN times running, it is thrown
 * as an OwnFaultError.
 *
 * It takes that much because trouble at Google lets some calls through. With
 * `other` asked until it was answered, and twice being enough, a fault that
 * refused nine calls in ten left out one message in twelve that had nothing
 * wrong with it, and a transfer named folders that Drive "would not open".
 * Asked a single time, `other` is refused as often as everything else is, and
 * four such rounds in a row are not chance: once in a hundred thousand at the
 * worst rate of failure there is.
 *
 * `other` has to be served, too. A refusal shows that Google is there, and
 * not that it gives out what is asked for here.
 *
 * A limit on how fast Google may be asked is thrown as it is, for the caller
 * to wait out. Unless somebody has seen the job stop and carries on by hand
 * (`impatient`: an export says so after a limit outlasted its wait, a Drive
 * transfer at the first request after any stop). A job could otherwise never
 * get past the one thing that Google answers that way every time. The limit
 * is then judged as any other fault is.
 *
 * A call that has sat out its time limit twice would take as long each time
 * again: two silences are enough, of those that a call was given up at, in
 * whichever rounds they were. (A silence after which the call failed in
 * another way, and was given up for that, is not among them: such a thing
 * has its four rounds.) Not one: a read whose connection dropped twice and
 * that then met a single silence was named at once, though Gmail served it at
 * the next asking. And not those of the request for an access token, which
 * are no silences of the thing (see GoogleTimeoutError.times).
 */
export async function readSurely<T>(
  read: () => Promise<T>,
  other: () => Promise<unknown>,
  opts: { impatient?: boolean } = {}
): Promise<T> {
  // Tries that sat out their time limit, over all the rounds.
  let satOut = 0;
  for (let alone = 1; ; alone++) {
    try {
      return await read();
    } catch (e) {
      if (isAbortError(e) || !isPassingFailure(e)) throw e;
      if (isQuotaRefusal(e) && !opts.impatient) throw e;
      if ((await answerTo(other)) !== "answered") throw e;
      if (e instanceof GoogleTimeoutError) satOut += e.times;
      if (satOut >= SAT_OUT_ENOUGH || alone >= OF_ITS_OWN) throw new OwnFaultError(e);
    }
  }
}

/**
 * Ask about each of many accounts, side by side, and hand every answer to
 * `take`. Resolves with those that could not be read, each with its reason.
 *
 * One that fails as if Google were away is asked about again once the others
 * are through. If it fails again while a question that was answered before
 * still is, the trouble is with that account. If not, Google is away, and that
 * is thrown: nothing is said about any account, and the caller asks for all of
 * them again later.
 *
 * Until one of the accounts has been answered there is only `other` to go by.
 * When that is refused, and not answered, it is the number of accounts that
 * decides: see OUTAGE_AT.
 */
export async function askAboutEach<T, R>(
  items: readonly T[],
  ask: (item: T) => Promise<R>,
  take: (item: T, answer: R) => void,
  opts: {
    concurrency: number;
    signal?: AbortSignal;
    /** A question of the same kind, for when none of the items was answered. */
    other: () => Promise<unknown>;
  }
): Promise<Array<{ item: T; error: unknown }>> {
  const unread: Array<{ item: T; error: unknown }> = [];
  let known: { item: T } | null = null;
  /** Whether Google is there, with `failed` accounts failing as if it were not. */
  const isThere = async (failed: number) => {
    const answered = known;
    if (answered) return isAnswered(() => ask(answered.item));
    const answer = await answerTo(opts.other);
    return answer === "answered" || (answer === "refused" && failed < OUTAGE_AT);
  };

  /** Those of `list` that failed in a way that may pass. */
  const round = async (list: readonly T[]) => {
    const passing: Array<{ item: T; error: unknown }> = [];
    let next = 0;
    // Faults since the last answer. Once every worker has met one, find out
    // whether Google is there at all before going through the rest.
    let inARow = 0;
    let checking: Promise<boolean> | null = null;
    const worker = async () => {
      while (next < list.length) {
        if (opts.signal?.aborted) throw new RequestAbortedError();
        const item = list[next++];
        try {
          const answer = await ask(item);
          known ??= { item };
          inARow = 0;
          take(item, answer);
        } catch (error) {
          if (isAbortError(error)) throw error;
          if (!isPassingFailure(error)) {
            inARow = 0;
            unread.push({ item, error });
            continue;
          }
          passing.push({ item, error });
          if (++inARow < opts.concurrency) continue;
          checking ??= isThere(passing.length).finally(() => (checking = null));
          if (!(await checking)) {
            next = list.length;
            throw error;
          }
          inARow = 0;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(opts.concurrency, list.length) }, worker));
    return passing;
  };

  const once = await round(items);
  // One that sat out its time limit twice would take as long again. (After
  // a single silence it is asked a second time, like the others.)
  const satOut = once.filter(
    (f) => f.error instanceof GoogleTimeoutError && f.error.times >= SAT_OUT_ENOUGH
  );
  const others = once.filter((f) => !satOut.includes(f)).map((f) => f.item);
  const twice = [...satOut, ...(others.length > 0 ? await round(others) : [])];
  if (twice.length === 0) return unread;
  if (!(await isThere(twice.length))) throw twice[0].error;
  return [...unread, ...twice];
}
