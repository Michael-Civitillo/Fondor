import { NextRequest, NextResponse } from "next/server";
import { sessionRefusal } from "@/lib/route-guard";
import {
  buildInitialTransferCursor,
  sanitizeTransferCursor,
  transferDriveFoldersOwnership,
} from "@/lib/admin-sdk";
import { tenantFromRequest } from "@/lib/gws";
import { requireEmail, ValidationError } from "@/lib/validate";
import { audit, boundedParams } from "@/lib/audit";
import { readCappedJson, BODY_TOO_LARGE } from "@/lib/request-body";
import { actorFromRequest } from "@/lib/session";
import { errorResponse } from "@/lib/api-errors";
import { answersInTime } from "@/lib/slow-answer";

// The largest legitimate body is a continuation cursor: a queue capped at
// 20,000 ids (~90 chars each) ≈ 2 MB. 4 MB leaves headroom while still
// rejecting an unbounded payload before it's buffered and parsed.
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Transfer ownership of the selected folders and everything inside them from
 * `fromUser` to `toUser`. Runs a bounded chunk per call — re-invoke with the
 * returned `cursor` until `nextCursor` is null.
 *
 * POST /api/admin/drive-transfer/transfer
 * Initial body:    { fromUser, toUser, confirm, folderIds: [<driveId>, ...] }
 * Continuation:    { fromUser, toUser, confirm, cursor: { queue, current } }
 *
 * Per-item failures are collected, never thrown — one bad file doesn't abort
 * the batch. Items not owned by `fromUser` are silently counted as skipped.
 *
 * A cancelled request (the operator hit Cancel, or a reverse proxy timed out)
 * stops between items and still answers with the progress made plus the cursor
 * for the untouched remainder, so a re-run resumes instead of restarting.
 */
async function transferChunk(request: NextRequest) {
  const noSession = await sessionRefusal(request);
  if (noSession) return noSession;
  const actor = await actorFromRequest(request);
  const body = await readCappedJson(request, MAX_BODY_BYTES);
  if (body === BODY_TOO_LARGE) {
    return NextResponse.json(
      { success: false, error: "Body too large" },
      { status: 413 }
    );
  }

  let tenant = null;
  let fromUser: string | null = null;
  let toUser: string | null = null;
  try {
    tenant = tenantFromRequest(request, body);
    fromUser = requireEmail(body.fromUser, "fromUser");
    toUser = requireEmail(body.toUser, "toUser");
    if (fromUser === toUser) {
      throw new ValidationError("fromUser and toUser must be different");
    }

    // Handing over every file a user owns can't be undone by the source user,
    // and the API would otherwise fire on a two-field body from anything
    // holding a session cookie — so require the typed confirmation the browser
    // dialog already collects. Checked on continuations too: each chunk
    // transfers more files, so each one has to carry the confirmation.
    const confirm =
      typeof body.confirm === "string" ? body.confirm.trim().toLowerCase() : "";
    if (confirm !== toUser) {
      throw new ValidationError(
        "Type the destination user's email address into the confirm field to proceed."
      );
    }

    const hasFolderIds = Array.isArray(body.folderIds) && body.folderIds.length > 0;
    const hasCursor = body.cursor !== undefined && body.cursor !== null;

    if (hasFolderIds && hasCursor) {
      throw new ValidationError(
        "Send either folderIds (initial call) or cursor (continuation) — not both"
      );
    }
    if (!hasFolderIds && !hasCursor) {
      throw new ValidationError(
        "Either folderIds (initial call) or cursor (continuation) is required"
      );
    }

    let cursor;
    let initialFolderCount = 0;
    if (hasFolderIds) {
      const rawIds = body.folderIds as unknown[];
      const ids: string[] = [];
      for (const r of rawIds) {
        if (typeof r !== "string") {
          throw new ValidationError("Every folderId must be a string");
        }
        ids.push(r.trim());
      }
      // Cursor/folder-id shape problems are client errors — surface them as
      // 400s, not the generic 500 a plain Error would map to.
      try {
        cursor = buildInitialTransferCursor(ids);
      } catch (e) {
        throw new ValidationError(
          e instanceof Error ? e.message : "Invalid folderIds"
        );
      }
      initialFolderCount = ids.length;
    } else {
      try {
        cursor = sanitizeTransferCursor(body.cursor);
      } catch (e) {
        throw new ValidationError(
          e instanceof Error ? e.message : "Invalid cursor"
        );
      }
    }

    const progress = await transferDriveFoldersOwnership(
      tenant,
      fromUser,
      toUser,
      cursor,
      // Without this the chunk keeps moving files after the operator cancels
      // (or a proxy hangs up), burning the tenant's Drive quota and losing the
      // resume cursor with the response nobody reads.
      { signal: request.signal, impatient: hasCursor && body.impatient === true }
    );

    // Cap the error detail captured in the audit log so a pathological batch
    // can't blow up the line size. Full set is still in the JSON response.
    const FAILURE_DETAIL_CAP = 50;
    const unopened = progress.errors.filter((e) => e.unopened);
    const failed = progress.errors.filter((e) => !e.unopened);
    audit({
      action: "drive_transfer.chunk",
      tenantId: tenant?.id ?? null,
      tenantName: tenant?.name ?? null,
      params: {
        fromUser,
        toUser,
        initialFolderCount: hasFolderIds ? initialFolderCount : undefined,
        transferred: progress.transferred,
        alreadyOwned: progress.alreadyOwned,
        notOwned: progress.notOwned,
        errorCount: failed.length,
        unopenedCount: unopened.length,
        hasMore: progress.nextCursor !== null,
        // Google could not be used for the rest of the chunk, which is to be
        // taken up again from the same place.
        ...(progress.stalled ? { stalled: progress.stalled.reason } : {}),
        // Distinguishes "stopped early because the caller went away" from a
        // completed chunk — the counters and cursor above are still accurate.
        ...(progress.aborted ? { aborted: true } : {}),
        ...(failed.length > 0 ? { errors: failed.slice(0, FAILURE_DETAIL_CAP) } : {}),
        ...(unopened.length > 0 ? { unopened: unopened.slice(0, FAILURE_DETAIL_CAP) } : {}),
      },
      outcome: progress.errors.length > 0 || progress.stalled ? "error" : "success",
      error:
        [
          failed.length > 0 ? `${failed.length} items failed during this chunk` : "",
          unopened.length > 0 ? `${unopened.length} folders could not be opened` : "",
          progress.stalled ? `Interrupted: ${progress.stalled.reason}` : "",
        ]
          .filter(Boolean)
          .join("; ") || undefined,
      actor,
    });

    return NextResponse.json({ success: true, data: progress });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Transfer failed";
    audit({
      action: "drive_transfer.chunk",
      tenantId: tenant?.id ?? null,
      tenantName: tenant?.name ?? null,
      // Bound the rejected body: its key list and values are attacker-chosen,
      // so logging them verbatim lets a looping client bloat audit.log and push
      // real entries out of view.
      params: boundedParams(body),
      outcome: "error",
      error: message,
      actor,
    });
    return errorResponse(e, "Transfer failed");
  }
}

export const POST = answersInTime(transferChunk);
