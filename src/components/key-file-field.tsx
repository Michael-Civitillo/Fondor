"use client";

import { useEffect, useId, useRef, useState } from "react";
import { CheckCircle2, FileJson, Loader2, Upload, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  inspectServiceAccountKey,
  MAX_KEY_FILE_BYTES,
  type KeyFacts,
} from "@/lib/service-account-key";

/**
 * The service account key for a tenant, given in one of two ways: the file
 * itself (dropped or chosen here, sent with the form and stored by the
 * server), or the path of a file already on the server.
 *
 * Handing over the file is the default because it is the thing the admin has
 * just downloaded and because a path means nothing when the server is a
 * container or another machine. The path stays for keys that are managed on
 * the server already.
 *
 * A chosen file is read and checked in the browser straight away, so "that
 * is not a service account key" is said here and now, and what the key says
 * about itself (its client ID, its project) can fill in the Google steps
 * that follow. The key's text is held in memory only, and only until the
 * form is saved.
 *
 * Reading a file and checking a path both take a moment, and the field can
 * change or go away meanwhile (another path typed, the form saved or
 * cancelled). An answer about something that is no longer there is dropped.
 */

export type KeyChoice =
  | { kind: "none" }
  | { kind: "upload"; fileName: string; content: string; facts: KeyFacts }
  /** `facts` is null until the server has looked at the path. */
  | { kind: "path"; path: string; facts: KeyFacts | null };

/** The fields a tenant request carries for this choice. */
export function keyRequestFields(choice: KeyChoice): Record<string, unknown> {
  if (choice.kind === "upload") {
    return { keyFile: { name: choice.fileName, content: choice.content } };
  }
  if (choice.kind === "path") return { credentialsFile: choice.path.trim() };
  return {};
}

export function keyFactsOf(choice: KeyChoice): KeyFacts | null {
  return choice.kind === "none" ? null : choice.facts;
}

export function KeyFileField({
  value,
  onChange,
  disabled = false,
  /** Start on the path field: editing a tenant that already points at one. */
  startWithPath = false,
  /**
   * The tenant's key now is a copy Open Admin made of an uploaded one, which
   * another key would replace for good.
   */
  replacesCopy = false,
}: {
  value: KeyChoice;
  onChange: (next: KeyChoice) => void;
  disabled?: boolean;
  startWithPath?: boolean;
  replacesCopy?: boolean;
}) {
  const id = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<"upload" | "path">(
    // What the field holds decides first: a form drawn again with a chosen
    // file in it must show that file, not an empty path.
    value.kind === "path" || (startWithPath && value.kind === "none") ? "path" : "upload"
  );
  const [problem, setProblem] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [checking, setChecking] = useState(false);
  // The path as it stood when the upload option was opened, so looking at
  // that option doesn't cost a tenant the path it is saved with.
  const [lastPath, setLastPath] = useState<KeyChoice>({ kind: "path", path: "", facts: null });

  // Counts what the field has been asked to hold. Work that takes a moment
  // notes the count when it starts, and its answer is used only if the count
  // is still the same when it ends.
  const asked = useRef(0);
  useEffect(
    () => () => {
      asked.current += 1;
    },
    []
  );

  /** The field holds something new: forget what was being found out. */
  function startOver(): number {
    asked.current += 1;
    setProblem(null);
    setChecking(false);
    return asked.current;
  }

  async function take(file: File | undefined) {
    if (!file) return;
    const mine = startOver();
    if (file.size > MAX_KEY_FILE_BYTES) {
      setProblem("That file is too large to be a service account key, which is about 2 KB.");
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (asked.current === mine) setProblem("The browser could not read that file.");
      return;
    }
    if (asked.current !== mine) return;
    const inspected = inspectServiceAccountKey(text);
    if (!inspected.ok) {
      setProblem(inspected.problem);
      return;
    }
    onChange({ kind: "upload", fileName: file.name, content: text, facts: inspected.facts });
  }

  async function checkPath() {
    const mine = startOver();
    if (value.kind !== "path" || !value.path.trim()) {
      setProblem("Enter the full path of the key file on the server.");
      return;
    }
    setChecking(true);
    try {
      const res = await fetch("/api/tenants/key-info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credentialsFile: value.path.trim() }),
      });
      const data = await res.json();
      if (asked.current !== mine) return;
      if (!res.ok) {
        setProblem(data?.error ?? "The server could not check that path.");
        return;
      }
      onChange({ kind: "path", path: data.path ?? value.path.trim(), facts: data.key as KeyFacts });
    } catch {
      if (asked.current === mine) setProblem("Could not reach the server to check that path.");
    } finally {
      if (asked.current === mine) setChecking(false);
    }
  }

  function switchMode(next: "upload" | "path") {
    startOver();
    setMode(next);
    if (next === "path") {
      onChange(lastPath);
    } else {
      if (value.kind === "path") setLastPath(value);
      onChange({ kind: "none" });
    }
  }

  const facts = keyFactsOf(value);

  return (
    <div className="space-y-2">
      {mode === "upload" ? (
        value.kind === "upload" ? (
          <KeySummary
            facts={value.facts}
            source={value.fileName}
            onRemove={disabled ? undefined : () => onChange({ kind: "none" })}
          />
        ) : (
          <div
            data-testid="key-dropzone"
            onDragOver={(e) => {
              e.preventDefault();
              if (!disabled) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              if (!disabled) void take(e.dataTransfer.files?.[0]);
            }}
            className={cn(
              "flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-6 text-center transition-colors",
              dragging ? "border-primary bg-primary/5" : "border-border bg-muted/30",
              disabled && "opacity-60"
            )}
          >
            <FileJson className="size-6 text-muted-foreground" aria-hidden />
            <p className="text-sm">
              Drop the key file here, or{" "}
              <button
                type="button"
                disabled={disabled}
                onClick={() => fileInput.current?.click()}
                className="rounded-sm font-medium text-primary underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
              >
                choose it
              </button>
            </p>
            <p className="text-xs text-muted-foreground">
              The .json file Google downloaded when you created the key.
            </p>
            <input
              ref={fileInput}
              id={`${id}-file`}
              data-testid="key-file-input"
              type="file"
              accept=".json,application/json"
              className="sr-only"
              tabIndex={-1}
              aria-label="Service account key file"
              disabled={disabled}
              onChange={(e) => {
                void take(e.target.files?.[0]);
                // The same file can be chosen again after a correction.
                e.target.value = "";
              }}
            />
          </div>
        )
      ) : (
        <div className="space-y-2">
          <div className="flex gap-2">
            <Input
              id={`${id}-path`}
              data-testid="key-path-input"
              value={value.kind === "path" ? value.path : ""}
              onChange={(e) => {
                startOver();
                onChange({ kind: "path", path: e.target.value, facts: null });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void checkPath();
                }
              }}
              placeholder="/srv/keys/service-account.json"
              className="font-mono"
              spellCheck={false}
              autoComplete="off"
              aria-label="Path of the key file on the server"
              disabled={disabled}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => void checkPath()}
              disabled={disabled || checking}
            >
              {checking ? <Loader2 className="animate-spin" /> : null}
              Check
            </Button>
          </div>
          {value.kind === "path" && value.facts && (
            <KeySummary facts={value.facts} source="on the server" />
          )}
        </div>
      )}

      {problem && (
        <p
          role="alert"
          data-testid="key-problem"
          className="flex items-start gap-1.5 text-sm text-danger-fg"
        >
          <XCircle className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden />
          <span>{problem}</span>
        </p>
      )}

      <p className="text-xs text-muted-foreground">
        {mode === "upload" ? (
          <>
            {facts
              ? "Open Admin keeps a copy on the server when you save, readable only by the account it runs as. "
              : "Open Admin keeps a copy on the server, readable only by the account it runs as. "}
            {replacesCopy &&
              "The copy it has now is then deleted, unless another tenant uses it. "}
            <button
              type="button"
              disabled={disabled}
              onClick={() => switchMode("path")}
              className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
            >
              The key is already on the server
            </button>
          </>
        ) : (
          <>
            The full path as the server sees it, ending in .json. The file is
            used where it is and not copied.{" "}
            <button
              type="button"
              disabled={disabled}
              onClick={() => switchMode("upload")}
              className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
            >
              Upload the file instead
            </button>
          </>
        )}
      </p>
    </div>
  );
}

/** What a key says about itself, once it has been read. */
export function KeySummary({
  facts,
  source,
  onRemove,
}: {
  facts: KeyFacts;
  source: string;
  onRemove?: () => void;
}) {
  return (
    <div
      data-testid="key-summary"
      className="flex items-start gap-3 rounded-lg border border-success/25 bg-success/8 px-3.5 py-3"
    >
      <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
      <div className="min-w-0 flex-1 space-y-0.5 text-sm">
        <p className="font-medium break-all">{facts.clientEmail}</p>
        <p className="text-xs text-muted-foreground">
          A service account key
          {facts.projectId && (
            <>
              {" "}
              for project <span className="font-mono">{facts.projectId}</span>
            </>
          )}
          {" · "}
          {source}
        </p>
      </div>
      {onRemove && (
        <Button type="button" variant="ghost" size="xs" onClick={onRemove}>
          <Upload />
          Replace
        </Button>
      )}
    </div>
  );
}
