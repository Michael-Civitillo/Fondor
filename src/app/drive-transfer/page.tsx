"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { PageBody, PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { MoreInfo } from "@/components/more-info";
import { FeedbackAlert } from "@/components/feedback-alert";
import {
  ArrowRight,
  ArrowRightLeft,
  AlertTriangle,
  Folder,
  FolderOpen,
  ChevronRight,
  Loader2,
  RefreshCw,
  StopCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { askForStep, PATIENCE_MS, sentence, wait } from "@/lib/job-request";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import {
  tfetch,
  useCurrentTenant,
  tenantPinProblem,
} from "@/lib/tenant-client";
import {
  ConfirmActionDialog,
  type DiffRow,
} from "@/components/confirm-action-dialog";

interface FolderNode {
  id: string;
  name: string;
  /** False for a folder that is somebody else's already. */
  ownedByUser: boolean;
  parentId: string | null;
  childrenIds: string[];
  childrenLoaded: boolean;
  loadingChildren: boolean;
  nextPageToken: string | null;
  expanded: boolean;
}

interface FolderListResponse {
  parent: { id: string; name: string } | null;
  folders: Array<{ id: string; name: string; ownedByUser: boolean }>;
  nextPageToken: string | null;
}

/** Where the server is in the walk. It is handed back as it came. */
type TransferCursor = { readonly __cursor: unique symbol };

interface FailedItem {
  id: string;
  name: string | null;
  message: string;
  /** A folder Drive would not open: nothing in it was looked at. */
  unopened?: true;
}

interface TransferProgress {
  transferred: number;
  alreadyOwned: number;
  notOwned: number;
  errors: FailedItem[];
  /** Google could not be used for the rest; `nextCursor` carries on from there. */
  stalled?: { reason: string; retry: boolean };
  nextCursor: TransferCursor | null;
}

interface ProgressTotals {
  transferred: number;
  alreadyOwned: number;
  notOwned: number;
  /** The first ERROR_LIST_CAP of them; the counts are of all. */
  errors: FailedItem[];
  errorCount: number;
  unopened: FailedItem[];
  unopenedCount: number;
  done: boolean;
}

const NOTHING_YET: ProgressTotals = {
  transferred: 0,
  alreadyOwned: 0,
  notOwned: 0,
  errors: [],
  errorCount: 0,
  unopened: [],
  unopenedCount: 0,
  done: false,
};

/** A transfer that stopped part-way, with everything needed to go on with it. */
interface StoppedRun {
  cursor: TransferCursor;
  from: string;
  to: string;
  tenantId: string | null;
  tenantName: string | null;
  totals: ProgressTotals;
}

/** One line of the folder tree as drawn: a folder, or a note under one. */
type TreeRow =
  | { kind: "folder"; key: string; node: FolderNode; depth: number }
  | { kind: "empty"; key: string; depth: number }
  | { kind: "more"; key: string; node: FolderNode; depth: number };

// Server hard-caps the initial folder selection (TRANSFER_FOLDER_SELECTION_CAP).
// Mirror it client-side so a too-large selection is caught before the confirm
// dialog instead of aborting the first chunk after it.
const FOLDER_SELECTION_CAP = 100;

// The most failed items the progress panel keeps and lists.
const ERROR_LIST_CAP = 200;

const newNode = (
  f: { id: string; name: string; ownedByUser: boolean },
  parentId: string | null
): FolderNode => ({
  id: f.id,
  name: f.name,
  ownedByUser: f.ownedByUser,
  parentId,
  childrenIds: [],
  childrenLoaded: false,
  loadingChildren: false,
  nextPageToken: null,
  expanded: false,
});

export default function DriveTransfer() {
  const { tenant, id: tenantId } = useCurrentTenant();

  const [fromUser, setFromUser] = useState("");
  const [toUser, setToUser] = useState("");

  const [nodes, setNodes] = useState<Record<string, FolderNode>>({});
  const [rootIds, setRootIds] = useState<string[] | null>(null);
  const [rootLoading, setRootLoading] = useState(false);
  const [rootNextToken, setRootNextToken] = useState<string | null>(null);
  // The user (and tenant) the tree was loaded for. Editing the "Current
  // owner" box no longer throws the tree away on every keystroke; instead a
  // tree for someone else is marked stale and can't be transferred from.
  const [treeUser, setTreeUser] = useState<string | null>(null);

  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  // The tenant and users a run is pinned to, for its panel.
  const [runInfo, setRunInfo] = useState<{
    from: string;
    to: string;
    tenantName: string | null;
  } | null>(null);
  const cancelRef = useRef(false);
  // Bumped on every tree reset (new root load or a tenant switch). Async
  // folder loads capture the value at dispatch and discard their results if
  // it changed meanwhile, so a slow load for the previous tree can't
  // repopulate the new one.
  const loadSeq = useRef(0);
  // Abort the in-flight transfer chunk on cancel or unmount: cancelRef only
  // stops the loop BETWEEN chunks, and one chunk (500 items, 6-way
  // concurrency) can run for tens of seconds — long after the operator has
  // clicked Cancel or navigated away.
  const transferAbortRef = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const stopForGood = () => {
    alive.current = false;
    cancelRef.current = true;
    transferAbortRef.current?.abort();
  };
  useEffect(() => {
    alive.current = true;
    return stopForGood;
  }, []);
  useLeaveGuard(
    busy ? "The transfer is still running. Leave this page and it stops part-way?" : null,
    stopForGood
  );
  // Why a running transfer is waiting before it asks again, if it is.
  const [note, setNote] = useState<string | null>(null);
  const [stopped, setStopped] = useState<StoppedRun | null>(null);
  const [progress, setProgress] = useState<ProgressTotals | null>(null);
  const [completion, setCompletion] = useState<
    | { tone: "success" | "error"; message: string }
    | null
  >(null);

  // Live values for callbacks that must keep a stable identity (so the
  // memoised rows below don't all re-render) and for staleness checks.
  const tenantIdRef = useRef(tenantId);
  tenantIdRef.current = tenantId;
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const treeUserRef = useRef(treeUser);
  treeUserRef.current = treeUser;

  const resetTree = useCallback(() => {
    // Invalidate any in-flight folder loads so their results are discarded.
    loadSeq.current++;
    // Those superseded loads no longer touch the spinner either (see loadRoot),
    // so clear it here — a new load sets it again right after.
    setRootLoading(false);
    setNodes({});
    setRootIds(null);
    setRootNextToken(null);
    setTreeUser(null);
    setSelected(new Set());
  }, []);

  // A tree loaded under tenant A must never be picked from under tenant B,
  // and a load still in flight for A must not land under B. A running
  // transfer keeps its panel: its chunks are pinned to its tenant, and the
  // panel says which one.
  useEffect(() => {
    resetTree();
    setConfirmOpen(false);
    setDialogError(null);
    setStopped(null);
    if (!busyRef.current) {
      setProgress(null);
      setCompletion(null);
      setRunInfo(null);
      setError(null);
    }
  }, [tenantId, resetTree]);

  async function loadRoot() {
    const user = fromUser.trim();
    if (!user) return;
    // resetTree() bumps the sequence (and clears any stale spinner); capture
    // the new value and bail if it changes (a new load / tenant switch) before
    // our results come back.
    resetTree();
    setProgress(null);
    setCompletion(null);
    setRunInfo(null);
    setStopped(null);
    const seq = loadSeq.current;
    const pinnedTenantId = tenantId;
    const isCurrent = () =>
      seq === loadSeq.current && tenantIdRef.current === pinnedTenantId;
    setError(null);
    setRootLoading(true);
    try {
      const res = await tfetch(
        `/api/admin/drive-transfer/folders?user=${encodeURIComponent(user)}`,
        {},
        pinnedTenantId
      );
      const data = await res.json();
      if (!isCurrent()) return;
      if (!data.success) {
        setError(data.error || "The Drive folders could not be loaded.");
        return;
      }
      const payload = data.data as FolderListResponse;
      const newNodes: Record<string, FolderNode> = {};
      const ids: string[] = [];
      for (const f of payload.folders) {
        newNodes[f.id] = newNode(f, null);
        ids.push(f.id);
      }
      setNodes(newNodes);
      setRootIds(ids);
      setRootNextToken(payload.nextPageToken);
      setTreeUser(user);
    } catch {
      if (!isCurrent()) return;
      setError("Could not reach the server.");
    } finally {
      // Only the latest load owns the spinner: a superseded load must not
      // clear it (or post an error) while the newer one is still in flight.
      if (seq === loadSeq.current) setRootLoading(false);
    }
  }

  async function loadMoreRoot() {
    const user = treeUser;
    if (!user || !rootNextToken) return;
    setError(null);
    setRootLoading(true);
    // Same staleness pin as loadRoot/loadChildren: if the tree was reset (new
    // root load / tenant switch) while this page was in flight, discard it —
    // otherwise the previous tree's folders repopulate the emptied one.
    const seq = loadSeq.current;
    const pinnedTenantId = tenantId;
    const isCurrent = () =>
      seq === loadSeq.current && tenantIdRef.current === pinnedTenantId;
    try {
      const res = await tfetch(
        `/api/admin/drive-transfer/folders?user=${encodeURIComponent(user)}&pageToken=${encodeURIComponent(rootNextToken)}`,
        {},
        pinnedTenantId
      );
      const data = await res.json();
      if (!isCurrent()) return;
      if (!data.success) {
        setError(data.error || "The Drive folders could not be loaded.");
        return;
      }
      const payload = data.data as FolderListResponse;
      setNodes((prev) => {
        const next = { ...prev };
        for (const f of payload.folders) {
          if (!next[f.id]) next[f.id] = newNode(f, null);
        }
        return next;
      });
      setRootIds((prev) => {
        const existing = new Set(prev ?? []);
        const merged = [...(prev ?? [])];
        for (const f of payload.folders) {
          if (!existing.has(f.id)) merged.push(f.id);
        }
        return merged;
      });
      setRootNextToken(payload.nextPageToken);
    } catch {
      if (!isCurrent()) return;
      setError("Could not reach the server.");
    } finally {
      if (seq === loadSeq.current) setRootLoading(false);
    }
  }

  // Stable across renders (reads live values through refs), so a row only
  // re-renders when its own props change.
  const loadChildren = useCallback(
    async (folderId: string, pageToken?: string) => {
      // Pin the tree this load belongs to; if the tree is reset (new root
      // load / tenant switch) before results arrive, discard them so we
      // don't graft the old tree's subfolders onto the new one.
      const seq = loadSeq.current;
      const pinnedTenantId = tenantIdRef.current;
      const user = treeUserRef.current;
      if (!user) return;
      const isCurrent = () =>
        seq === loadSeq.current && tenantIdRef.current === pinnedTenantId;
      setNodes((prev) =>
        prev[folderId]
          ? { ...prev, [folderId]: { ...prev[folderId], loadingChildren: true } }
          : prev
      );
      setError(null);
      const stopLoading = () =>
        setNodes((prev) =>
          prev[folderId]
            ? { ...prev, [folderId]: { ...prev[folderId], loadingChildren: false } }
            : prev
        );
      try {
        const url =
          `/api/admin/drive-transfer/folders?user=${encodeURIComponent(user)}&parent=${encodeURIComponent(folderId)}` +
          (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
        const res = await tfetch(url, {}, pinnedTenantId);
        const data = await res.json();
        if (!isCurrent()) return;
        if (!data.success) {
          setError(data.error || "The subfolders could not be loaded.");
          stopLoading();
          return;
        }
        const payload = data.data as FolderListResponse;
        setNodes((prev) => {
          if (!prev[folderId]) return prev;
          const next = { ...prev };
          const parent = { ...next[folderId] };
          const newChildIds: string[] = pageToken ? [...parent.childrenIds] : [];
          const existing = new Set(newChildIds);
          for (const f of payload.folders) {
            if (!existing.has(f.id)) newChildIds.push(f.id);
            if (!next[f.id]) next[f.id] = newNode(f, folderId);
          }
          parent.childrenIds = newChildIds;
          parent.childrenLoaded = true;
          parent.loadingChildren = false;
          parent.nextPageToken = payload.nextPageToken;
          next[folderId] = parent;
          return next;
        });
      } catch {
        if (!isCurrent()) return;
        setError("Could not reach the server.");
        stopLoading();
      }
    },
    []
  );

  const toggleExpand = useCallback(
    async (folderId: string) => {
      const node = nodesRef.current[folderId];
      if (!node) return;
      if (!node.expanded && !node.childrenLoaded) {
        await loadChildren(folderId);
      }
      // The tree may have been reset while the children were loading (tenant
      // switch mid-expand) — the guarded updater keeps this from dereferencing
      // a node that no longer exists and crashing the render.
      setNodes((prev) =>
        prev[folderId]
          ? {
              ...prev,
              [folderId]: { ...prev[folderId], expanded: !prev[folderId].expanded },
            }
          : prev
      );
    },
    [loadChildren]
  );

  const toggleSelected = useCallback((folderId: string) => {
    const all = nodesRef.current;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) {
        next.delete(folderId);
        return next;
      }
      // Selecting a folder covers its whole subtree, so drop any
      // already-selected descendants: as separate transfer roots the server
      // would walk their subtrees twice, and their checkboxes would be stuck
      // checked-but-disabled under the selected ancestor.
      for (const id of next) {
        let cur = all[id]?.parentId ?? null;
        while (cur) {
          if (cur === folderId) {
            next.delete(id);
            break;
          }
          cur = all[cur]?.parentId ?? null;
        }
      }
      next.add(folderId);
      return next;
    });
  }, []);

  // Everything under a selected folder, computed once per change instead of
  // every row walking its ancestors on every render.
  const covered = useMemo(() => {
    const out = new Set<string>();
    const stack: string[] = [];
    for (const id of selected) stack.push(...(nodes[id]?.childrenIds ?? []));
    while (stack.length > 0) {
      const id = stack.pop() as string;
      if (out.has(id)) continue;
      out.add(id);
      stack.push(...(nodes[id]?.childrenIds ?? []));
    }
    return out;
  }, [nodes, selected]);

  // The tree as the list of lines it draws. Keys are paths: Drive lets a
  // folder sit in more than one parent, so an id alone may repeat.
  const treeRows = useMemo(() => {
    const rows: TreeRow[] = [];
    const walk = (ids: string[], depth: number, path: string) => {
      for (const id of ids) {
        const node = nodes[id];
        if (!node) continue;
        const key = `${path}/${id}`;
        rows.push({ kind: "folder", key, node, depth });
        if (node.expanded && node.childrenLoaded) {
          if (node.childrenIds.length === 0) {
            rows.push({ kind: "empty", key: `${key}#empty`, depth: depth + 1 });
          }
          // A folder can't be its own ancestor; stop rather than loop forever
          // if Drive ever reports a cycle.
          if (!path.split("/").includes(id)) {
            walk(node.childrenIds, depth + 1, key);
          }
          if (node.nextPageToken) {
            rows.push({ kind: "more", key: `${key}#more`, node, depth: depth + 1 });
          }
        }
      }
    };
    walk(rootIds ?? [], 0, "");
    return rows;
  }, [nodes, rootIds]);

  const selectedNames = useMemo(() => {
    return Array.from(selected)
      .map((id) => nodes[id]?.name)
      .filter(Boolean) as string[];
  }, [selected, nodes]);

  // The tree on screen is someone else's Drive than the one in the box.
  const treeIsStale =
    treeUser !== null && treeUser.toLowerCase() !== fromUser.trim().toLowerCase();
  const overSelectionCap = selected.size > FOLDER_SELECTION_CAP;
  const canConfirm =
    !!treeUser &&
    !treeIsStale &&
    !!toUser.trim() &&
    treeUser.toLowerCase() !== toUser.trim().toLowerCase() &&
    selected.size > 0 &&
    !overSelectionCap &&
    !busy;

  /** Transfer what is ticked, or go on with a run that stopped part-way. */
  async function runTransfer(resume?: StoppedRun) {
    if (busyRef.current) return;
    if (!resume && (selected.size === 0 || !treeUser)) return;
    const pinnedTenantId = resume ? resume.tenantId : tenantId;
    if (!resume) {
      const problem = await tenantPinProblem(pinnedTenantId);
      if (problem) {
        setDialogError(problem);
        return;
      }
    }
    if (!alive.current) return;
    if (tenantIdRef.current !== pinnedTenantId) {
      setDialogError("The tenant changed. Load the Drive again.");
      return;
    }
    busyRef.current = true;
    setBusy(true);
    // Close the modal immediately: the transfer runs in chunks that can take
    // minutes, and while the dialog is up it covers the live progress card
    // and the Cancel button — the operator would be locked out of both for
    // the whole run.
    setConfirmOpen(false);
    setDialogError(null);
    cancelRef.current = false;
    const ac = new AbortController();
    transferAbortRef.current = ac;
    setError(null);
    setCompletion(null);
    setStopped(null);

    // Snapshot the selection so a click after we kick off can't change what
    // we're actually transferring mid-flight. The source is the user the tree
    // was loaded for, which Review only allows when it matches the box.
    // Trim the target once here — a pasted trailing space would otherwise
    // fail the server's strict email validation after the operator already
    // confirmed the dialog.
    const folderIds = Array.from(selected);
    const from = resume?.from ?? (treeUser as string);
    const to = resume?.to ?? toUser.trim();
    const pinnedTenantName = resume ? resume.tenantName : tenant?.name ?? null;
    setRunInfo({ from, to, tenantName: pinnedTenantName });

    let cursor: TransferCursor | null = resume?.cursor ?? null;
    let totals: ProgressTotals = resume?.totals ?? NOTHING_YET;
    setProgress(totals);
    let stoppedBy: string | null = null;
    // Waits in a row for the same place in the walk.
    let waits = 0;
    // Carrying on by hand, after whatever stopped the run: what Drive kept
    // failing on is tried once more, and listed if it fails again, where it
    // would otherwise stop here again. Said with the first request of such a
    // run, and with every try of that request.
    let impatient = Boolean(resume);

    try {
      while (true) {
        if (cancelRef.current) {
          stoppedBy = "cancelled";
          break;
        }
        // The server re-checks the typed confirmation on every chunk, not just
        // the first, so each continuation has to carry it too. Sending a chunk
        // again is safe: an item that has changed hands is left as it is.
        const body = {
          fromUser: from,
          toUser: to,
          confirm: to,
          ...(cursor ? { cursor } : { folderIds }),
          ...(impatient ? { impatient: true } : {}),
        };
        impatient = false;
        const reply = await askForStep<TransferProgress>(
          () =>
            tfetch(
              "/api/admin/drive-transfer/transfer",
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
                signal: ac.signal,
              },
              pinnedTenantId
            ),
          {
            signal: ac.signal,
            onWait: (text) => {
              if (alive.current) setNote(text);
            },
          }
        );
        if (!reply.ok) {
          stoppedBy = reply.error;
          break;
        }
        const p = reply.data;
        cursor = p.nextCursor;
        const unopened = p.errors.filter((e) => e.unopened);
        const failed = p.errors.filter((e) => !e.unopened);
        totals = {
          transferred: totals.transferred + p.transferred,
          alreadyOwned: totals.alreadyOwned + p.alreadyOwned,
          notOwned: totals.notOwned + p.notOwned,
          errors: [...totals.errors, ...failed].slice(0, ERROR_LIST_CAP),
          errorCount: totals.errorCount + failed.length,
          unopened: [...totals.unopened, ...unopened].slice(0, ERROR_LIST_CAP),
          unopenedCount: totals.unopenedCount + unopened.length,
          done: cursor === null,
        };
        if (!alive.current) break;
        setProgress(totals);
        if (cursor === null) break;
        if (!p.stalled) {
          waits = 0;
          continue;
        }
        // Google dropped out in the middle of a chunk. Nothing is wrong with
        // what was left: go on from there once it is back.
        if (p.transferred + p.alreadyOwned + p.notOwned + p.errors.length > 0) waits = 0;
        if (!p.stalled.retry || waits >= PATIENCE_MS.length) {
          stoppedBy = p.stalled.reason;
          break;
        }
        const ms = PATIENCE_MS[waits++];
        setNote(`${sentence(p.stalled.reason)} Trying again in ${Math.round(ms / 1000)} s…`);
        await wait(ms, ac.signal);
        setNote(null);
      }
    } catch {
      // An abort: the operator cancelled, or left the page. The
      // server stops between items, and what it was doing just then is
      // covered by "some items may already have been transferred".
      stoppedBy = ac.signal.aborted ? "cancelled" : "something went wrong in this page";
    } finally {
      busyRef.current = false;
      if (alive.current) {
        setBusy(false);
        setNote(null);
      }
    }
    if (!alive.current) return;

    const where = pinnedTenantName ? ` (in ${pinnedTenantName})` : "";
    if (stoppedBy) {
      const canCarryOn = cursor !== null && tenantIdRef.current === pinnedTenantId;
      if (cursor && canCarryOn) {
        setStopped({ cursor, from, to, tenantId: pinnedTenantId, tenantName: pinnedTenantName, totals });
      }
      setCompletion({
        tone: "error",
        message:
          `Transfer stopped${where}: ${sentence(stoppedBy)} Not everything was transferred: ${from} still owns the rest, ` +
          `and the folders you picked. ${canCarryOn ? "Carry on below, or" : "To go on,"} transfer the same folders again at any time.`,
      });
      return;
    }

    const plural = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;
    const left = [
      totals.unopenedCount > 0
        ? `${plural(totals.unopenedCount, "folder")} could not be opened, and everything in ${totals.unopenedCount === 1 ? "it" : "them"} still belongs to ${from}`
        : "",
      totals.errorCount > 0 ? `${plural(totals.errorCount, "item")} could not be transferred` : "",
    ].filter(Boolean);
    setCompletion({
      tone: left.length > 0 ? "error" : "success",
      message: left.length > 0 ? `Finished${where}, but ${left.join(", and ")}. ${totals.unopenedCount + totals.errorCount === 1 ? "It is" : "They are"} listed below.` : `Transfer complete${where}.`,
    });
  }

  const changes: DiffRow[] = [
    {
      label: "Current owner",
      before: `${treeUser ?? ""} owns the items`,
      after: `${treeUser ?? ""} keeps edit access`,
    },
    {
      label: "New owner",
      after: `${toUser.trim()} becomes the owner`,
      emphasis: true,
    },
    {
      label: "Folders selected",
      after:
        selectedNames.length <= 5
          ? selectedNames.join(", ") || "(none)"
          : `${selectedNames.slice(0, 5).join(", ")} … +${selectedNames.length - 5} more`,
    },
    {
      label: "What is transferred",
      after:
        "The selected folders, every subfolder and every file inside them, where the current owner owns the item. Drive does not pass ownership down from a folder, so each item is transferred one at a time.",
      emphasis: true,
    },
  ];

  const switchedAway =
    !!runInfo?.tenantName && !!tenant && tenant.name !== runInfo.tenantName;

  return (
    <>
      <PageHeader
        title="Drive Transfer"
        description="Transfer ownership of a user's Drive folders, and everything inside them, to another user in the same tenant."
      />

      <PageBody width="narrow">
        <FeedbackAlert message={error ? { type: "error", text: error } : null} />
        <FeedbackAlert
          message={
            completion
              ? {
                  type: completion.tone === "success" ? "success" : "warning",
                  text: completion.message,
                }
              : null
          }
        />

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ArrowRightLeft />
              Users
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-end gap-4">
              <div className="flex-1 space-y-2">
                <Label htmlFor="fromUser">Current owner</Label>
                <Input
                  id="fromUser"
                  placeholder="departing@yourdomain.com"
                  value={fromUser}
                  onChange={(e) => setFromUser(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && fromUser.trim() && !rootLoading && !busy) {
                      void loadRoot();
                    }
                  }}
                  disabled={busy}
                />
              </div>
              <div className="pb-2.5">
                <ArrowRight aria-hidden className="size-4 text-muted-foreground" />
              </div>
              <div className="flex-1 space-y-2">
                <Label htmlFor="toUser">New owner</Label>
                <Input
                  id="toUser"
                  placeholder="receiving@yourdomain.com"
                  value={toUser}
                  onChange={(e) => setToUser(e.target.value)}
                  disabled={busy}
                />
              </div>
            </div>

            <Button
              variant="secondary"
              onClick={() => void loadRoot()}
              disabled={!fromUser.trim() || rootLoading || busy}
            >
              {rootLoading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {rootIds === null || treeIsStale ? "Load Drive" : "Reload Drive"}
            </Button>
          </CardContent>
        </Card>

        {rootIds !== null && (
          <Card>
            <CardHeader>
              <CardTitle>Pick folders to transfer</CardTitle>
              <CardDescription>
                Ticking a folder includes everything inside it. Whatever{" "}
                {treeUser ?? "the current owner"} does not own is left as it is.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {treeIsStale && (
                <Alert variant="warning">
                  <AlertTriangle />
                  <AlertDescription>
                    This is {treeUser}&apos;s Drive. Load the Drive again to
                    pick folders from {fromUser.trim() || "someone else"}.
                  </AlertDescription>
                </Alert>
              )}
              {rootIds.length === 0 ? (
                <EmptyState>
                  {treeUser} has no folders in My Drive. Files that are in no
                  folder can&apos;t be transferred here.
                </EmptyState>
              ) : (
                <div className="rounded-lg border bg-muted/20">
                  <div className="flex items-center gap-2 border-b px-3 py-2 text-xs font-medium text-muted-foreground">
                    <FolderOpen aria-hidden className="size-3.5" />
                    My Drive
                  </div>
                  <div className="p-2">
                    {treeRows.map((row) =>
                      row.kind === "folder" ? (
                        <FolderRow
                          key={row.key}
                          node={row.node}
                          depth={row.depth}
                          isSelected={selected.has(row.node.id)}
                          covered={covered.has(row.node.id)}
                          onToggleExpand={toggleExpand}
                          onToggleSelected={toggleSelected}
                          disabled={busy || treeIsStale}
                        />
                      ) : row.kind === "empty" ? (
                        <div
                          key={row.key}
                          className="py-1 text-xs text-muted-foreground"
                          style={{ paddingLeft: `${row.depth * 14 + 38}px` }}
                        >
                          No subfolders
                        </div>
                      ) : (
                        <div
                          key={row.key}
                          className="py-1"
                          style={{ paddingLeft: `${row.depth * 14 + 38}px` }}
                        >
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy || treeIsStale || row.node.loadingChildren}
                            onClick={() =>
                              void loadChildren(
                                row.node.id,
                                row.node.nextPageToken ?? undefined
                              )
                            }
                          >
                            {row.node.loadingChildren ? (
                              <Loader2 className="animate-spin" />
                            ) : null}
                            Load more
                          </Button>
                        </div>
                      )
                    )}
                  </div>
                  {rootNextToken && (
                    <div className="border-t p-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void loadMoreRoot()}
                        disabled={rootLoading || busy || treeIsStale}
                      >
                        {rootLoading ? <Loader2 className="animate-spin" /> : null}
                        Load more
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {overSelectionCap && (
                <Alert variant="destructive">
                  <AlertTriangle />
                  <AlertDescription>
                    You have ticked {selected.size} folders, and one run takes
                    at most {FOLDER_SELECTION_CAP}. Untick{" "}
                    {selected.size - FOLDER_SELECTION_CAP} to continue. A
                    ticked folder already includes everything inside it.
                  </AlertDescription>
                </Alert>
              )}

              <div className="space-y-2">
                <p className="text-sm text-muted-foreground">
                  The current owner keeps edit access to everything that is
                  transferred.
                </p>
                <MoreInfo label="How the transfer works">
                  <p>
                    Drive does not pass ownership down from a folder, so each
                    subfolder and file is transferred one at a time. Anything
                    the current owner does not own is skipped.
                  </p>
                  <p>
                    Drive makes the current owner an editor of each item
                    instead of removing them.
                  </p>
                  <p>
                    The folders you tick change hands last. As long as one is
                    still {treeUser ?? "the current owner"}&apos;s, a transfer
                    of it is not finished.
                  </p>
                </MoreInfo>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <Button
                  onClick={() => {
                    setError(null);
                    setCompletion(null);
                    setDialogError(null);
                    setConfirmOpen(true);
                  }}
                  disabled={!canConfirm}
                >
                  <ArrowRightLeft />
                  Review &amp; transfer ownership
                </Button>
                {selected.size > 0 && (
                  <>
                    <Button
                      variant="outline"
                      onClick={() => setSelected(new Set())}
                      disabled={busy}
                    >
                      Clear selection
                    </Button>
                    <span className="text-sm text-muted-foreground">
                      {selected.size} folder{selected.size === 1 ? "" : "s"} selected
                    </span>
                  </>
                )}
              </div>
            </CardContent>
          </Card>
        )}

        {progress && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                {busy && <Loader2 className="animate-spin" />}
                Transfer progress
              </CardTitle>
              <CardDescription>
                {runInfo && (
                  <>
                    {runInfo.from} → {runInfo.to}
                    {runInfo.tenantName ? ` in ${runInfo.tenantName}` : ""} ·{" "}
                  </>
                )}
                {progress.done ? "Done" : busy ? "Running…" : "Stopped"}
                {switchedAway &&
                  `. You have since switched to ${tenant?.name}: this transfer ${busy ? "is still running in" : "ran in"} ${runInfo?.tenantName}.`}
              </CardDescription>
              {!busy && stopped && (
                <CardAction>
                  <Button size="sm" onClick={() => void runTransfer(stopped)} data-testid="transfer-carry-on">
                    <ArrowRightLeft />
                    Carry on
                  </Button>
                </CardAction>
              )}
              {busy && (
                <CardAction>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      cancelRef.current = true;
                      transferAbortRef.current?.abort();
                    }}
                  >
                    <StopCircle />
                    Cancel
                  </Button>
                </CardAction>
              )}
            </CardHeader>
            <CardContent className="space-y-4">
              <p role="status" className="text-sm text-muted-foreground">
                <span className="font-medium text-foreground">
                  {progress.transferred.toLocaleString()} transferred
                </span>
                {" · "}
                {progress.alreadyOwned.toLocaleString()} already owned by the
                new owner · {progress.notOwned.toLocaleString()} skipped
                (owned by someone else) ·{" "}
                <span className={progress.errorCount > 0 ? "font-medium text-danger-fg" : undefined}>
                  {progress.errorCount.toLocaleString()} failed
                </span>
                {progress.unopenedCount > 0 && (
                  <>
                    {" · "}
                    <span className="font-medium text-danger-fg">
                      {progress.unopenedCount.toLocaleString()} folder
                      {progress.unopenedCount === 1 ? "" : "s"} not opened
                    </span>
                  </>
                )}
              </p>
              {busy && note && <p className="text-sm text-muted-foreground">{note}</p>}
              {progress.unopened.length > 0 && (
                <div className="space-y-1.5" data-testid="transfer-unopened">
                  <p className="text-xs font-medium text-muted-foreground">
                    Folders that could not be opened: everything in them still belongs to{" "}
                    {runInfo?.from ?? "the current owner"}
                  </p>
                  <ul className="max-h-40 list-disc space-y-0.5 overflow-auto pl-4 text-xs">
                    {progress.unopened.map((f) => (
                      <li key={f.id} className="break-words">
                        <a
                          href={`https://drive.google.com/drive/folders/${encodeURIComponent(f.id)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono underline underline-offset-2"
                        >
                          {f.id}
                        </a>
                        : <span className="text-danger-fg">{f.message}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {progress.errors.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-muted-foreground">
                    Items that could not be transferred
                    {progress.errorCount > progress.errors.length ? ` (the first ${progress.errors.length})` : ""}
                  </p>
                  <div className="max-h-72 overflow-auto rounded-lg border bg-muted/20">
                    {progress.errors.slice(0, ERROR_LIST_CAP).map((err, i) => (
                      <div
                        key={`${err.id}-${i}`}
                        className="border-b px-3 py-2 text-xs last:border-b-0"
                      >
                        <p
                          className="truncate font-medium"
                          title={err.name || undefined}
                        >
                          {err.name || "(unnamed item)"}
                        </p>
                        <p
                          className="truncate font-mono text-[10px] text-muted-foreground"
                          title={err.id}
                        >
                          {err.id}
                        </p>
                        <p className="mt-0.5 text-danger-fg">{err.message}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}
      </PageBody>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={(o) => {
          if (busy) return;
          if (!o) setDialogError(null);
          setConfirmOpen(o);
        }}
        title="Transfer Drive folder ownership"
        summary={`Transfer ownership of ${selected.size} folder${selected.size === 1 ? "" : "s"}, and everything inside, from ${treeUser ?? ""} to ${toUser.trim()}.`}
        tenant={tenant ? { name: tenant.name, adminEmail: tenant.adminEmail } : null}
        severity="high"
        confirmPhrase={toUser.trim()}
        confirmLabel={dialogError ? "Try again" : "Transfer ownership"}
        busy={busy}
        changes={changes}
        warnings={
          <span>
            There is no undo: to reverse this, the new owner has to transfer
            the items back. Google emails the new owner about each item, and
            Drive does not let that be switched off.
          </span>
        }
        error={dialogError}
        onConfirm={() => void runTransfer()}
      />
    </>
  );
}

/**
 * One folder line. Memoised on its own props — the node object (replaced
 * only when that folder changes), whether it is selected or covered by a
 * selected parent, and stable callbacks — so ticking one box re-renders the
 * lines whose state changed, not the whole tree.
 */
const FolderRow = memo(function FolderRow({
  node,
  depth,
  isSelected,
  covered,
  onToggleExpand,
  onToggleSelected,
  disabled,
}: {
  node: FolderNode;
  depth: number;
  isSelected: boolean;
  /** An ancestor is selected: this folder is already included. */
  covered: boolean;
  onToggleExpand: (id: string) => void;
  onToggleSelected: (id: string) => void;
  disabled: boolean;
}) {
  return (
    <div
      className="flex items-center gap-1.5 rounded-md hover:bg-muted/40"
      style={{ paddingLeft: `${depth * 14}px` }}
    >
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={() => onToggleExpand(node.id)}
        aria-label={node.expanded ? "Collapse" : "Expand"}
        disabled={disabled}
      >
        {node.loadingChildren ? (
          <Loader2 className="animate-spin" />
        ) : (
          <ChevronRight
            className={cn("transition-transform", node.expanded && "rotate-90")}
          />
        )}
      </Button>
      <Checkbox
        checked={isSelected}
        onChange={() => onToggleSelected(node.id)}
        disabled={disabled || covered}
        aria-label={`Select ${node.name}`}
      />
      <Folder aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span
        className={cn("truncate text-sm", covered && "text-muted-foreground italic")}
        title={covered ? "Already covered by a selected parent" : node.name}
      >
        {node.name}
      </span>
      {!node.ownedByUser && (
        <span className="shrink-0 text-xs text-muted-foreground">
          (owned by someone else, checked for files inside)
        </span>
      )}
    </div>
  );
});
