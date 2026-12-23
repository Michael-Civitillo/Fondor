/**
 * The errors the Google helpers throw, and the two questions routes ask of
 * any error: what HTTP status did Google answer with, and was the request
 * cancelled.
 *
 * They live apart from admin-sdk.ts so that code which only needs to
 * recognise an error does not load the Google client libraries with it.
 * src/lib/api-errors.ts is imported by every route, including the ones that
 * never call Google (the tenant list every page asks for, the configuration
 * routes): when these lived in admin-sdk.ts, the first page anyone opened
 * loaded seven Google API clients and the auth stack behind them.
 *
 * No imports, on purpose. admin-sdk.ts re-exports everything here, so
 * existing imports from it keep working.
 */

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
  constructor(ms: number, cause?: unknown) {
    super(`Google did not answer within ${Math.round(ms / 1000)} seconds.`, { cause });
    this.name = "GoogleTimeoutError";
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
