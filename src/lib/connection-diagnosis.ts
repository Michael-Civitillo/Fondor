/**
 * What a connection check found, in one line a person can act on.
 *
 * The check asks Google for a token per permission and gets back Google's
 * own error text for each refusal. That text is accurate and unhelpful: "the
 * admin address has a typo", "nothing is authorised yet" and "this key was
 * deleted" all read as a wall of red rows. Each of those has one cause and
 * one fix, and this names it.
 *
 * No imports: both server and browser code use it.
 */

export type DiagnosisKind =
  /** Every permission is authorised. */
  | "ok"
  /** Some permissions are authorised and some are not. */
  | "missing"
  /** Google refused every permission: the client ID has no delegation entry (yet). */
  | "not-delegated"
  /** Google does not know the admin address. */
  | "admin-email"
  /** Google rejected the key itself: deleted, or its service account disabled or gone. */
  | "key-rejected"
  /** The server's clock is too far out for Google to accept what it signs. */
  | "clock"
  /** Google could not be reached at all. */
  | "unreachable"
  /** The key file on the server can't be used. */
  | "key-file"
  /** Everything failed, for a reason this doesn't recognise. */
  | "unknown";

export interface ScopeOutcome {
  authorized: boolean;
  error: string | null;
}

function all(outcomes: ScopeOutcome[], pattern: RegExp): boolean {
  return outcomes.length > 0 && outcomes.every((o) => pattern.test(o.error ?? ""));
}

/** One cause for the whole result, when there is one. */
export function diagnose(outcomes: ScopeOutcome[]): DiagnosisKind {
  const failed = outcomes.filter((o) => !o.authorized);
  if (failed.length === 0) return "ok";
  if (failed.length < outcomes.length) return "missing";

  // Everything failed. Order matters: a wrong address and a deleted key are
  // both "invalid_grant", told apart only by the sentence after it.
  if (all(failed, /invalid email or user id/i)) return "admin-email";
  if (all(failed, /invalid jwt signature|account not found|invalid_client|account (has been )?(disabled|deleted)/i)) {
    return "key-rejected";
  }
  if (all(failed, /reasonable timeframe|\biat\b|token used too (early|late)/i)) return "clock";
  if (all(failed, /unauthorized_client/i)) return "not-delegated";
  if (all(failed, /timed out|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|network|socket hang up|fetch failed/i)) {
    return "unreachable";
  }
  return "unknown";
}

/** A check that could not start at all: what was wrong with the key file. */
export function diagnoseCheckError(message: string): DiagnosisKind {
  return /key file|service account key|credentials/i.test(message) ? "key-file" : "unknown";
}

export interface DiagnosisText {
  title: string;
  /** What to do about it. Empty for "ok". */
  advice: string;
}

/**
 * The words for a diagnosis. `total` and `missing` are permission counts;
 * `adminEmail` is the address the check signed in as.
 */
export function describeDiagnosis(
  kind: DiagnosisKind,
  detail: { total: number; missing: number; adminEmail: string }
): DiagnosisText {
  const { total, missing, adminEmail } = detail;
  switch (kind) {
    case "ok":
      return {
        title: `All ${total} permissions are authorised`,
        advice: "",
      };
    case "missing":
      return {
        title: `${missing} of ${total} permissions ${missing === 1 ? "is" : "are"} not authorised`,
        advice:
          "Add the missing ones to this service account's entry in the Admin console. The button below opens it with the whole list filled in.",
      };
    case "not-delegated":
      return {
        title: "Google has not authorised this service account for your domain",
        advice:
          "Add its client ID in the Admin console, under domain-wide delegation. The button below opens that form filled in. A new entry usually works within a minute or two, and can take longer.",
      };
    case "admin-email":
      return {
        title: `Google does not recognise ${adminEmail || "the admin address"}`,
        advice:
          "Check the address for a typo. It has to be a real user in the Workspace you authorised the service account for.",
      };
    case "key-rejected":
      return {
        title: "Google rejected this key",
        advice:
          "The key may have been deleted, or its service account disabled. Create a new JSON key for the service account and upload it here.",
      };
    case "clock":
      return {
        title: "The server's clock is wrong",
        advice:
          "Google refuses sign-ins stamped with the wrong time. Set the clock on the machine running Open Admin (turn on automatic time), then check again.",
      };
    case "unreachable":
      return {
        title: "The server could not reach Google",
        advice:
          "Check that the machine running Open Admin can reach oauth2.googleapis.com: its internet connection, firewall or proxy.",
      };
    case "key-file":
      return {
        title: "The key file on the server can't be used",
        advice: "Upload the service account key again, or correct its path.",
      };
    default:
      return {
        title: "The connection check failed",
        advice: "Google's answer for each permission is listed below.",
      };
  }
}
