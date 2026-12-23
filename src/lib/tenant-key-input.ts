import { inspectKeyFileAt, storeUploadedKey } from "./credential-files";
import type { KeyFacts } from "./service-account-key";
import { validateCredentialsFilePath, ValidationError } from "./validate";

/**
 * The service account key a tenant request names, in either of the two ways
 * the forms offer:
 *
 *   keyFile: { content }      the key itself, chosen in the browser. It is
 *                             checked and written into the credentials
 *                             folder, and the tenant points at that copy.
 *   credentialsFile: "/path"  a file already on the server. It is checked
 *                             where it is and never copied.
 *
 * Either way the tenant is only saved against a file that exists and is a
 * service account key. A tenant used to be saved against any path that ended
 * in .json, and the mistake surfaced later as a failed operation.
 */

/** Room for a 64 KB key once it is a JSON string, plus the rest of the form. */
export const TENANT_BODY_MAX_BYTES = 160 * 1024;

export interface ResolvedKey {
  path: string;
  facts: KeyFacts;
  /** True when the key came from the browser and was written by this call. */
  uploaded: boolean;
}

function uploadedContent(body: Record<string, unknown>): string | null {
  const keyFile = body.keyFile;
  if (!keyFile || typeof keyFile !== "object" || Array.isArray(keyFile)) return null;
  const content = (keyFile as Record<string, unknown>).content;
  if (typeof content !== "string") {
    throw new ValidationError("The uploaded key file arrived empty. Choose the file again.");
  }
  return content;
}

/** True when the request names a key at all, by upload or by path. */
export function namesAKey(body: Record<string, unknown>): boolean {
  return (
    (body.keyFile !== undefined && body.keyFile !== null) ||
    (typeof body.credentialsFile === "string" && body.credentialsFile.trim() !== "")
  );
}

/**
 * Check the key the request names and, for an upload, store it. Throws a
 * ValidationError that says what is wrong with the file.
 *
 * Call it last, after every other field has been validated: an upload is
 * written to disk here, and a request that is then refused for a mistyped
 * address would leave a key behind that no tenant uses.
 */
export async function resolveKeyInput(body: Record<string, unknown>): Promise<ResolvedKey> {
  const content = uploadedContent(body);
  if (content !== null) {
    const stored = await storeUploadedKey(content);
    return { ...stored, uploaded: true };
  }
  const path = validateCredentialsFilePath(body.credentialsFile);
  const inspected = inspectKeyFileAt(path);
  if (!inspected.ok) throw new ValidationError(inspected.problem);
  return { path, facts: inspected.facts, uploaded: false };
}
