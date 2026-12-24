/**
 * What a route tells the page about a failure: whether to ask again, and
 * whether Google asked for a pause. A page with a long job goes by these two
 * (see job-request.ts), so each kind of failure is spelled out here.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { errorResponse } from "./api-errors";
import { GoogleTimeoutError, OwnFaultError } from "./google-errors";

/** A failure as the Google client throws it. */
const google = (status: number, message: string, reason?: string) => {
  const errors = reason ? [{ reason, message }] : [];
  return Object.assign(new Error(message), {
    response: { status, data: { error: { code: status, message, errors } } },
    status,
    code: status,
    errors,
  });
};

describe("errorResponse", () => {
  it("says which failures pass by themselves, and which of those are a pause Google asked for", async () => {
    const cases: Array<[string, unknown, { retry?: true; limited?: true }, number]> = [
      ["too many requests", google(429, "Too Many Requests", "rateLimitExceeded"), { retry: true, limited: true }, 502],
      ["a limit for one user", google(403, "User Rate Limit Exceeded", "userRateLimitExceeded"), { retry: true, limited: true }, 502],
      ["a limit on sharing", google(403, "Rate limit exceeded.", "sharingRateLimitExceeded"), { retry: true, limited: true }, 502],
      // Not over in a minute: asking again today is no use.
      ["the allowance for the day", google(403, "Daily Limit Exceeded", "dailyLimitExceeded"), {}, 502],
      ["a refusal", google(403, "Not Authorized to access this resource/api", "forbidden"), {}, 502],
      ["a fault at Google", google(503, "Backend Error", "backendError"), { retry: true }, 502],
      // Found to be about the one thing asked for: that does not pass.
      ["a fault of the thing itself", new OwnFaultError(google(429, "Too Many Requests", "rateLimitExceeded")), {}, 502],
      ["no answer in time", new GoogleTimeoutError(30_000, new Error("aborted")), { retry: true }, 504],
      ["not there", google(404, "Not Found", "notFound"), {}, 404],
    ];
    for (const [name, error, expected, status] of cases) {
      const res = errorResponse(error);
      const body = await res.json();
      assert.equal(body.success, false, name);
      assert.deepEqual({ retry: body.retry, limited: body.limited }, { retry: expected.retry, limited: expected.limited }, name);
      assert.equal(res.status, status, name);
    }
  });
});
