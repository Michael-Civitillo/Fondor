import {
  openSync,
  readSync,
  closeSync,
  fstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from "fs";
import { createHash, createPrivateKey } from "crypto";
import path from "path";
import type { Tenant } from "./tenant-types";
import { withFileLock, writeTextFileAtomic } from "./json-store";
import { validateCredentialsFilePath, ValidationError } from "./validate";
import { dataPath } from "./data-dir";
import {
  DAMAGED_KEY,
  inspectServiceAccountKey,
  MAX_KEY_FILE_BYTES,
  type KeyFacts,
  type KeyInspection,
} from "./service-account-key";

/**
 * Bundling of service-account key FILES into configuration exports, and
 * putting them back on disk during import — so backup/restore is a single
 * file with no side-channel key copying.
 */

/** Service-account keys are ~2.5 KB; anything near this cap isn't one. */
export const MAX_CREDENTIAL_FILE_BYTES = MAX_KEY_FILE_BYTES;

/**
 * Read every tenant's key file for embedding in an export bundle, deduped by
 * path (tenants may share a key). Unreadable, oversized, or non-JSON files
 * are silently skipped — the bundle then carries only the path, and import
 * warns if the file is missing on the target, same as pre-embedding bundles.
 */
export function collectCredentialFiles(
  tenants: Tenant[]
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of tenants) {
    const p = t.credentialsFile;
    if (!p || out[p] !== undefined) continue;
    try {
      const raw = readFileSync(p, "utf-8");
      if (Buffer.byteLength(raw, "utf-8") > MAX_CREDENTIAL_FILE_BYTES) continue;
      // Only a service-account key is worth embedding. Anything else that
      // happens to be JSON at that path (a tenant pointed at the wrong file,
      // or at a file it should not be reading) stays out of the bundle.
      if (!looksLikeServiceAccountKey(raw)) continue;
      out[p] = raw;
    } catch {
      // Missing or unreadable — nothing to embed for this tenant.
    }
  }
  return out;
}

function looksLikeServiceAccountKey(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    return (
      !!parsed &&
      typeof parsed === "object" &&
      typeof parsed.client_email === "string" &&
      typeof parsed.private_key === "string"
    );
  } catch {
    return false;
  }
}

/**
 * The one directory a restore is allowed to write into: the operator's
 * allowlisted directory when one is configured, otherwise a `credentials/`
 * directory in the data directory (gitignored).
 */
export function credentialFallbackDir(): string {
  const allowed = process.env.GWS_CREDENTIALS_DIR;
  return allowed
    ? path.resolve(allowed)
    : dataPath("credentials");
}

/** True when `candidate` resolves to a path strictly inside `dir`. */
function isInside(dir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * A filesystem-safe basename derived from the bundle's original path, which
 * may come from a different OS entirely (e.g. `C:\keys\sa.json` restored
 * onto Linux).
 */
function safeBaseName(originalPath: string): string {
  const last = originalPath.split(/[\\/]/).filter(Boolean).pop() ?? "";
  let name = last.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "");
  if (!name || /^\.?json$/i.test(name)) name = "service-account.json";
  if (!name.toLowerCase().endsWith(".json")) name += ".json";
  return name;
}

function shortHash(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 8);
}

/**
 * Ensure `content` exists at `target`. An existing identical file is left
 * alone; an existing different file is moved aside to `<target>.bak-<ts>`
 * first, so a restore can never silently destroy a key.
 */
async function writeKeyFile(
  target: string,
  content: string
): Promise<"written" | "unchanged" | "replaced"> {
  let existing: string | null = null;
  try {
    existing = readFileSync(target, "utf-8");
  } catch {
    // Missing or unreadable — treat as absent and write fresh.
  }
  if (existing !== null && existing === content) return "unchanged";
  if (existing !== null) {
    try {
      renameSync(target, `${target}.bak-${Date.now()}`);
    } catch {
      // Couldn't move it aside; the atomic write below still replaces it.
    }
  }
  await writeTextFileAtomic(target, content);
  return existing !== null ? "replaced" : "written";
}

export interface CredentialPlacement {
  /** Validated path the importing tenant(s) should point at. */
  path: string;
  restored: boolean;
  note?: string;
  warning?: string;
}

/**
 * Put one embedded key file from a bundle onto this machine.
 *
 * A bundle's path is data, not an instruction: the only place a restore ever
 * writes is the credentials directory (see credentialFallbackDir). The
 * original path is honoured when it already points inside that directory,
 * so restoring onto the same layout is exact; anything else — a different
 * OS, a path elsewhere on the disk, a path that merely ends in `.json` — is
 * relocated into the directory and the tenant re-pointed automatically.
 * Name collisions with different content get a stable per-source-path
 * suffix, so re-importing the same bundle is idempotent.
 */
export async function placeCredentialFile(
  originalPath: string,
  validatedPath: string | null,
  content: string
): Promise<CredentialPlacement> {
  const dir = credentialFallbackDir();
  if (validatedPath && isInside(dir, validatedPath)) {
    try {
      const action = await writeKeyFile(validatedPath, content);
      return {
        path: validatedPath,
        restored: true,
        note:
          action === "replaced"
            ? `Key file ${validatedPath} differed — previous file kept as a .bak alongside it.`
            : undefined,
      };
    } catch {
      // Not writable here (missing mount, permissions) — relocate below.
    }
  }

  const base = safeBaseName(originalPath);
  let candidate = path.join(dir, base);
  try {
    if (readFileSync(candidate, "utf-8") !== content) {
      candidate = path.join(
        dir,
        `${base.replace(/\.json$/i, "")}-${shortHash(originalPath)}.json`
      );
    }
  } catch {
    // Nothing there yet — the plain basename is free.
  }

  let finalPath: string;
  try {
    finalPath = validateCredentialsFilePath(candidate);
  } catch (e) {
    return {
      path: candidate,
      restored: false,
      warning: `Could not restore the key file for ${originalPath}: ${
        e instanceof Error ? e.message : String(e)
      }`,
    };
  }

  try {
    await writeKeyFile(finalPath, content);
    return {
      path: finalPath,
      restored: true,
      note: `Key file from ${originalPath} restored to ${finalPath} (restores only write inside the credentials directory).`,
    };
  } catch (e) {
    return {
      path: finalPath,
      restored: false,
      warning: `Could not write the key file for ${originalPath} to ${finalPath} — copy it there manually (${
        e instanceof Error ? e.message : String(e)
      }).`,
    };
  }
}

// ---------------------------------------------------------------------------
// Keys a person hands over in the browser, and keys already on this server
// ---------------------------------------------------------------------------

/**
 * Is this a service account key this server can sign with? The shared check
 * names a wrong or incomplete file; loading the key is the last word on
 * whether what is inside it is still a key.
 */
function inspectKeyText(raw: string): KeyInspection {
  const inspected = inspectServiceAccountKey(raw);
  if (!inspected.ok) return inspected;
  try {
    const key = createPrivateKey((JSON.parse(raw) as { private_key: string }).private_key);
    // What Google issues, and the only kind its token requests are signed with.
    if (key.asymmetricKeyType === "rsa") return inspected;
  } catch {
    // Said below, in our own words: the library's would name file offsets.
  }
  return { ok: false, problem: DAMAGED_KEY };
}

/**
 * Look at the file a tenant is about to be pointed at, and say what is wrong
 * with it in words the person at the form can act on. `filePath` must already
 * have been through validateCredentialsFilePath.
 *
 * At most the first 64 KB is read, so naming a huge file costs nothing, and
 * the answer never quotes what the file holds.
 */
export function inspectKeyFileAt(filePath: string): KeyInspection {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      problem:
        code === "ENOENT" || code === "ENOTDIR"
          ? "There is no file at that path on the server. Check the path, or upload the key file instead."
          : code === "EACCES" || code === "EPERM"
            ? "The server is not allowed to read the file at that path. Check its permissions, or upload the key file instead."
            : "The server could not open the file at that path.",
    };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, problem: "That path is a folder, not a key file." };
    }
    if (stat.size > MAX_KEY_FILE_BYTES) {
      return {
        ok: false,
        problem: "That file is too large to be a service account key, which is about 2 KB.",
      };
    }
    const buffer = Buffer.alloc(MAX_KEY_FILE_BYTES);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n <= 0) break;
      length += n;
      if (length >= buffer.length) break;
    }
    return inspectKeyText(buffer.toString("utf-8", 0, length));
  } catch {
    return { ok: false, problem: "The server could not read the file at that path." };
  } finally {
    closeSync(fd);
  }
}

/** A short, filesystem-safe name taken from the service account's address. */
function keyFileStem(facts: KeyFacts): string {
  const stem = facts.clientEmail
    .split("@")[0]
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40);
  return stem || "service-account";
}

/**
 * The end of an uploaded key's file name. Sixteen hex characters: two
 * different keys must never share a name, since writing the second would move
 * the first aside from under its tenant.
 */
function contentMark(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

/**
 * Whether this path is a copy the server made of a key somebody uploaded, by
 * where it is and what it is called. Any other key file belongs to whoever
 * put it there, and is never touched.
 */
export function isUploadedKeyPath(filePath: string): boolean {
  const full = path.resolve(filePath);
  return (
    path.dirname(full) === path.resolve(credentialFallbackDir()) &&
    /^[a-z0-9._-]+-[0-9a-f]{16}\.json$/.test(path.basename(full))
  );
}

/**
 * Storing a key and saving the tenant that points at it are two steps, and so
 * are seeing that nothing uses a key and deleting it. This keeps one pair
 * from landing in the middle of the other, where it would delete a key that
 * is about to be used.
 */
export function withKeysLocked<T>(work: () => Promise<T>): Promise<T> {
  return withFileLock(`${path.resolve(credentialFallbackDir())}/*`, work);
}

/**
 * Delete an uploaded key that nothing uses any more: its tenant was given
 * another one, or is gone. A private key left lying in the data folder, and
 * in every backup of it, still opens the Workspace it was made for.
 *
 * Only ever the server's own copy: a file in the credentials folder whose
 * name carries the mark of what is in it. Returns whether it was deleted.
 * Never throws: failing to tidy up must not fail the change that was made.
 */
export function removeUnusedUploadedKey(filePath: string, tenants: readonly Tenant[]): boolean {
  if (!isUploadedKeyPath(filePath)) return false;
  const full = path.resolve(filePath);
  const inUse = [
    ...tenants.map((t) => t.credentialsFile),
    process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE?.trim() ?? "",
  ];
  if (inUse.some((used) => used !== "" && path.resolve(used) === full)) return false;
  try {
    if (!full.endsWith(`-${contentMark(readFileSync(full, "utf-8"))}.json`)) return false;
    unlinkSync(full);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(
        `[credentials] could not delete the unused key file ${full}: ${
          e instanceof Error ? e.message : String(e)
        }`
      );
    }
    return false;
  }
}

/**
 * Keep a key the browser sent: check it is one, write it into the
 * credentials folder (0600, the same folder a configuration restore uses),
 * and return the path a tenant should point at with what the key says about
 * itself.
 *
 * The name ends in a hash of the content, so sending the same key twice
 * lands on the same file, and a new key for the same service account gets a
 * file of its own without disturbing the tenant still using the old one.
 */
export async function storeUploadedKey(
  content: string
): Promise<{ path: string; facts: KeyFacts }> {
  if (Buffer.byteLength(content, "utf-8") > MAX_KEY_FILE_BYTES) {
    throw new ValidationError(
      "That file is too large to be a service account key, which is about 2 KB."
    );
  }
  const inspected = inspectKeyText(content);
  if (!inspected.ok) throw new ValidationError(inspected.problem);

  const name = `${keyFileStem(inspected.facts)}-${contentMark(content)}.json`;
  const target = validateCredentialsFilePath(path.join(credentialFallbackDir(), name));
  try {
    await writeKeyFile(target, content);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    throw new Error(
      `The server could not save the key file in ${credentialFallbackDir()}` +
        (code ? ` (${code})` : "") +
        ". Check that folder can be written to, or put the file on the server yourself and give its path."
    );
  }
  return { path: target, facts: inspected.facts };
}
