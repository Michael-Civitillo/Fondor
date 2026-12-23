import { NextRequest, NextResponse } from "next/server";
import { sessionRefusal } from "@/lib/route-guard";
import { tenantFromRequest } from "@/lib/gws";
import {
  findMailboxesDelegatedTo,
  getUser,
  isNotFoundError,
} from "@/lib/admin-sdk";
import { recordDelegationSightings } from "@/lib/delegation-sightings";
import { isValidEmail, requireEmail, ValidationError } from "@/lib/validate";
import { errorResponse } from "@/lib/api-errors";
import { readCappedJson, BODY_TOO_LARGE } from "@/lib/request-body";
import type { Tenant } from "@/lib/tenant-types";
import { answersInTime } from "@/lib/slow-answer";

/**
 * Reverse delegation lookup: every mailbox a user has delegate access to.
 *
 * GET  /api/admin/delegation-lookup?delegate=sam@yourdomain.com[&pageSize=100]
 *        Starts a scan: looks the delegate up and reads the first page.
 * POST /api/admin/delegation-lookup  { delegate, pageToken, addresses, pageSize? }
 *        Goes on with it.
 *
 * Read-only against Google. Gmail only lists delegates per mailbox, so this
 * walks one page of the tenant's users per call and reports which of them
 * name the delegate; the client chains calls on `nextPageToken` until it is
 * null, showing progress and allowing cancellation in between. Suspended
 * accounts are counted and skipped — Google will not impersonate them, so
 * their delegate lists cannot be read.
 *
 * The first call looks the delegate up and answers with `delegate` (who it
 * is) and `addresses` (every address a grant to them can name). The client
 * sends `addresses` back on each continuation, so the lookup happens once
 * per scan rather than once per page; continuations answer `delegate: null`.
 * They are a POST, which changes nothing at Google either, because a person
 * can have hundreds of addresses and a web address has no room for them.
 *
 * Side effect, local only: every delegation observed on the page is recorded
 * as a first-seen sighting (see delegation-sightings.ts) so the history
 * endpoint can later say how long a delegation has at least existed.
 */

// Google allows a person 30 aliases, and every alias counts for each of the
// tenant's up to 20 domain aliases as well.
const MAX_ADDRESSES = 1000;
const MAX_BODY_BYTES = 256 * 1024;

function pageSizeFrom(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new ValidationError("pageSize must be an integer");
  return Math.min(200, Math.max(1, n));
}

interface Delegate {
  primaryEmail: string;
  fullName: string;
  suspended: boolean;
  aliases: string[];
}

/** Read one page of the tenant's mailboxes, note what was seen, and answer. */
async function answerPage(
  request: NextRequest,
  tenant: Tenant | null,
  scan: {
    delegate: Delegate | null;
    delegateEmails: Set<string>;
    pageToken?: string;
    pageSize?: number;
  }
) {
  const { delegate, delegateEmails, pageToken, pageSize } = scan;
  const page = await findMailboxesDelegatedTo(tenant, {
    delegateEmails,
    pageToken,
    pageSize,
    signal: request.signal,
  });

  // Record before answering so the client's follow-up history call sees
  // this page's sightings. Never throws.
  await recordDelegationSightings(tenant?.id ?? null, page.sightings);

  return NextResponse.json({
    success: true,
    data: {
      delegate,
      addresses: [...delegateEmails],
      matches: page.matches,
      scannedUsers: page.scannedUsers,
      skippedSuspended: page.skippedSuspended,
      unscanned: page.unscanned,
      nextPageToken: page.nextPageToken,
    },
  });
}

export async function GET(request: NextRequest) {
  const noSession = await sessionRefusal(request);
  if (noSession) return noSession;
  try {
    const tenant = tenantFromRequest(request);
    const params = request.nextUrl.searchParams;
    // How a page from before an update goes on. Answering it with the first
    // page again would have it go round for ever.
    if (params.has("pageToken")) {
      throw new ValidationError("Open Admin has been updated. Reload this page and search again.");
    }
    const delegateInput = requireEmail(params.get("delegate"), "delegate");
    const pageSize = pageSizeFrom(params.get("pageSize"));

    // Resolve the delegate first: a typo should come back as "no such user",
    // not as a full tenant scan that finds nothing. The alias set matters
    // because Gmail stores whichever address the grant named.
    let delegateUser;
    try {
      delegateUser = await getUser(tenant, delegateInput);
    } catch (e) {
      if (isNotFoundError(e)) {
        return NextResponse.json(
          { success: false, error: `No user ${delegateInput} in this tenant` },
          { status: 404 }
        );
      }
      throw e;
    }
    const primary = (delegateUser.primaryEmail || "").toLowerCase();
    const delegateEmails = new Set([delegateInput]);
    if (primary) delegateEmails.add(primary);
    for (const e of delegateUser.emails || []) {
      const address = (e?.address ?? "").trim().toLowerCase();
      // A profile also holds contact addresses somebody typed in, which can
      // be anything. What is no address can't have been given access.
      if (isValidEmail(address)) delegateEmails.add(address);
    }
    return await answerPage(request, tenant, {
      delegate: {
        primaryEmail: primary,
        fullName: delegateUser.name.fullName,
        suspended: delegateUser.suspended,
        aliases: [...delegateEmails].filter((a) => a !== primary),
      },
      delegateEmails,
      pageSize,
    });
  } catch (e) {
    return errorResponse(e, "Delegation lookup failed");
  }
}

async function lookUpPage(request: NextRequest) {
  const noSession = await sessionRefusal(request);
  if (noSession) return noSession;
  const body = await readCappedJson(request, MAX_BODY_BYTES);
  if (body === BODY_TOO_LARGE) {
    return NextResponse.json({ success: false, error: "Body too large" }, { status: 413 });
  }
  try {
    const tenant = tenantFromRequest(request, body);
    const delegateInput = requireEmail(body.delegate, "delegate");
    const { pageToken, addresses } = body;
    // Always a continuation, so a scan starts with the real lookup.
    if (typeof pageToken !== "string" || pageToken.length === 0 || pageToken.length > 4096) {
      throw new ValidationError("pageToken is malformed");
    }
    if (!Array.isArray(addresses) || addresses.length === 0 || addresses.length > MAX_ADDRESSES) {
      throw new ValidationError(
        `addresses must list between 1 and ${MAX_ADDRESSES} addresses`
      );
    }
    const delegateEmails = new Set(
      addresses.map((a: unknown) => requireEmail(a, "addresses[]").toLowerCase())
    );
    if (!delegateEmails.has(delegateInput)) {
      throw new ValidationError("addresses must include the delegate");
    }
    return await answerPage(request, tenant, {
      delegate: null,
      delegateEmails,
      pageToken,
      pageSize: pageSizeFrom(body.pageSize),
    });
  } catch (e) {
    return errorResponse(e, "Delegation lookup failed");
  }
}

export const POST = answersInTime(lookUpPage);
