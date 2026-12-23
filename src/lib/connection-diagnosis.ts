/**
 * What a connection check found, in one line a person can act on.
 *
 * The check asks Google for a token per permission and gets back Google's
 * own error text for each refusal. That text is accurate and unhelpful: "the
 * admin address has a typo", "nothing is authorised yet" and "this key was
 * deleted" all read as a wall of red rows. Each of those has one cause and
 * one fix, and this names it.
 *
 * No imports that run: both server and browser code use it.
 */
import type { AdminRole, ApiProbe } from "./admin-sdk";

/**
 * How one request for a token ended. The difference that matters most is
 * between Google saying no and nobody saying anything: a dropped connection
 * says nothing about a permission, and must never be shown as a refusal.
 */
export type TokenAnswer =
  /** Google issued the token. */
  | "granted"
  /** Google answered: this permission is not authorised for this key. */
  | "refused"
  /** Google answered about something else: the key, the address, the clock. */
  | "rejected"
  /** No answer from Google: no connection, a timeout, something in between, a fault on its side. */
  | "none"
  /** The request could not even be signed: the private key in the file is damaged. */
  | "unsigned";

export interface ScopeOutcome {
  answer: TokenAnswer;
  /** Google's own words, or what went wrong. Null when granted. */
  error: string | null;
}

/**
 * The three answers that mean "this permission is not authorised", from the
 * "JWT error codes" table in Google's guide to service accounts. Every other
 * code there is about the key, the address, the clock or the request.
 */
const SCOPE_REFUSALS: ReadonlySet<string> = new Set([
  "unauthorized_client",
  "access_denied",
  "admin_policy_enforced",
]);

/** What a failed token request amounts to, from the error it threw. */
export function tokenAnswerOf(e: unknown): Exclude<TokenAnswer, "granted"> {
  const err = (typeof e === "object" && e !== null ? e : {}) as {
    message?: unknown;
    code?: unknown;
    response?: { status?: unknown; data?: unknown };
  };
  if (err.response) {
    const status = Number(err.response.status);
    const code = (err.response.data as { error?: unknown } | null | undefined)?.error;
    // A fault on Google's side or "slow down" is no answer to the question,
    // and neither is a page from something in between (a proxy, a hotel's
    // sign-in page), which is not in Google's format.
    if (typeof code !== "string" || status === 429 || status >= 500) return "none";
    return SCOPE_REFUSALS.has(code.toLowerCase()) ? "refused" : "rejected";
  }
  // Nothing came back. Either nothing was sent, because the key can't sign,
  // or it got lost on the way.
  const text = `${String(err.code ?? "")} ${String(err.message ?? "")}`;
  return /ERR_OSSL|ERR_CRYPTO|DECODER routines|PEM routines|asn1 encoding/i.test(text)
    ? "unsigned"
    : "none";
}

export type DiagnosisKind =
  /** Every permission is authorised. */
  | "ok"
  /** Some permissions are authorised and Google refused others. */
  | "missing"
  /** Nothing was refused, but some requests got no clear answer. */
  | "incomplete"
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

/**
 * Faults of the moment: how things were when the check ran, not how the
 * tenant is set up. They pass by themselves, so what is shown about them has
 * to pass too.
 */
const PASSING_FAULTS: ReadonlySet<DiagnosisKind> = new Set([
  "incomplete",
  "clock",
  "unreachable",
  "unknown",
]);

export function isPassingFault(kind: DiagnosisKind): boolean {
  return PASSING_FAULTS.has(kind);
}

/** One cause for the whole result, when there is one. */
export function diagnose(outcomes: readonly ScopeOutcome[]): DiagnosisKind {
  const having = (answer: TokenAnswer) => outcomes.filter((o) => o.answer === answer);
  const granted = having("granted").length;
  const refused = having("refused").length;
  if (granted === outcomes.length) return "ok";
  if (granted > 0) return refused > 0 ? "missing" : "incomplete";

  // Nothing was authorised. What Google said about the key, the address or
  // the clock comes first: it stands in the way of everything else, and a
  // request or two lost on the way does not make it less true.
  const rejected = having("rejected");
  if (rejected.length > 0) {
    const said = (pattern: RegExp) => rejected.every((o) => pattern.test(o.error ?? ""));
    // A wrong address and a deleted key are both "invalid_grant", told apart
    // only by the sentence after it.
    if (said(/invalid email or user id|not a valid email/i)) return "admin-email";
    if (
      said(
        /invalid jwt signature|account not found|invalid_client|deleted_client|disabled_client|account (has been )?(disabled|deleted)/i
      )
    ) {
      return "key-rejected";
    }
    if (said(/reasonable timeframe|\biat\b|token used too (early|late)/i)) return "clock";
    return "unknown";
  }
  if (refused > 0) return "not-delegated";
  if (having("unsigned").length > 0) return "key-file";
  return "unreachable";
}

/** A check that could not start at all: what was wrong with the key file. */
export function diagnoseCheckError(message: string): DiagnosisKind {
  return /key file|service account key|credentials/i.test(message) ? "key-file" : "unknown";
}

/**
 * Whether a result leaves nothing to fix. Everything that shows a result asks
 * this one question, so the dashboard can't say one thing and the setup guide
 * another.
 */
export function connectionIsHealthy(result: {
  diagnosis: DiagnosisKind;
  adminRole: AdminRole | null;
  apis: readonly ApiProbe[];
  error?: string | null;
}): boolean {
  return (
    result.diagnosis === "ok" &&
    !result.error &&
    result.adminRole !== "none" &&
    !result.apis.some((a) => a.state === "disabled")
  );
}

/**
 * What a result leaves to fix, in one line, or null when nothing is. For the
 * places that have room for one: the audit log.
 */
export function connectionProblem(
  result: Parameters<typeof connectionIsHealthy>[0] & {
    adminEmail: string;
    results: ReadonlyArray<{ answer: TokenAnswer }>;
  }
): string | null {
  if (connectionIsHealthy(result)) return null;
  if (result.diagnosis !== "ok") {
    const count = (answer: TokenAnswer) => result.results.filter((r) => r.answer === answer).length;
    return describeDiagnosis(result.diagnosis, {
      total: result.results.length,
      missing: count("refused"),
      unclear: result.results.length - count("granted") - count("refused"),
      adminEmail: result.adminEmail,
    }).title;
  }
  if (result.adminRole === "none") {
    return `Google does not accept ${result.adminEmail} as an administrator`;
  }
  const off = result.apis.filter((a) => a.state === "disabled").map((a) => a.id);
  return `Switched off in the key's Google Cloud project: ${off.join(", ")}`;
}

export interface DiagnosisText {
  title: string;
  /**
   * What to do about it. Empty for "ok". Read in several places (the setup
   * guide, the Tenants page, the notice above every other page), so it names
   * where to go and never points at something "here" or "below".
   */
  advice: string;
}

/**
 * The words for a diagnosis. `total` counts the permissions asked about,
 * `missing` the ones refused and `unclear` the ones with no clear answer;
 * `adminEmail` is the address the check signed in as.
 */
export function describeDiagnosis(
  kind: DiagnosisKind,
  detail: { total: number; missing: number; unclear?: number; adminEmail: string }
): DiagnosisText {
  const { total, missing, unclear = 0, adminEmail } = detail;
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
          "Add the missing ones to this service account's entry in the Admin console, under domain-wide delegation.",
      };
    case "incomplete":
      return {
        title: `No clear answer from Google for ${unclear} of ${total} permissions`,
        advice:
          "The others are authorised. A dropped connection is the usual reason, so check again.",
      };
    case "not-delegated":
      return {
        title: "Google has not authorised this service account for your domain",
        advice:
          "Add its client ID in the Admin console, under domain-wide delegation. A new entry usually works within a minute or two, and can take longer.",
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
          "The key may have been deleted, or its service account disabled. Create a new JSON key for the service account, then edit the tenant on the Tenants page and upload it there.",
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
          "Check that the machine running Open Admin can reach oauth2.googleapis.com: its internet connection, proxy or firewall. A firewall that inspects encrypted traffic causes this too.",
      };
    case "key-file":
      return {
        title: "The key file on the server can't be used",
        advice:
          "Edit the tenant on the Tenants page, and upload the service account key again or correct its path.",
      };
    default:
      return {
        title: "The connection check failed",
        advice: "Google's answer is not one Open Admin recognises.",
      };
  }
}
