/**
 * Is this text a Google service account key, and if not, what is it?
 *
 * The browser runs this on a file the moment it is chosen, and the server
 * runs it again on whatever it is asked to store or point a tenant at, so a
 * wrong file is named where the mistake was made and not by a failed
 * operation later.
 *
 * The messages are fixed text. None of them quotes the file: this runs on
 * files that hold a private key, and on files that turn out to be something
 * else entirely.
 *
 * No imports: both server and browser code use it.
 */

/** Service account keys are about 2.5 KB; anything near this isn't one. */
export const MAX_KEY_FILE_BYTES = 64 * 1024;

/** What a key says about itself. None of it is secret. */
export interface KeyFacts {
  /** The service account's address: name@project.iam.gserviceaccount.com. */
  clientEmail: string;
  /** The numeric client ID domain-wide delegation is granted to. */
  clientId: string | null;
  /** The Google Cloud project the service account lives in. */
  projectId: string | null;
}

export type KeyInspection =
  | { ok: true; facts: KeyFacts }
  | { ok: false; problem: string };

const WHERE_TO_GET_ONE =
  "In the Google Cloud console, open the service account, then Keys, then Add key, and choose JSON.";

/** Said here, and by the server when it finds it can't sign with a key. */
export const DAMAGED_KEY =
  "That key file is damaged: it looks cut short or edited, and its private key can't be used. Create a new JSON key in the Google Cloud console and use the file just as it was downloaded.";

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Whether the text of a private key is all there: one PEM block, holding one
 * complete structure (the first few bytes say how long it has to be). That
 * finds a key cut short, one whose line breaks were mangled on the way
 * through another tool, and one somebody edited. Whether the numbers inside
 * belong together only the server can tell, by loading the key.
 */
function isWholePrivateKey(pem: string): boolean {
  const block =
    /-----BEGIN (RSA )?PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END \1PRIVATE KEY-----/.exec(pem);
  if (!block) return false;
  let der: string;
  try {
    der = atob(block[2].replace(/\s+/g, ""));
  } catch {
    return false;
  }
  if (der.charCodeAt(0) !== 0x30) return false;
  // A length under 128 is one byte; a longer one is how many bytes it takes,
  // then those bytes.
  let length = der.charCodeAt(1);
  let start = 2;
  if (length > 0x80) {
    const bytes = length & 0x7f;
    length = 0;
    for (let i = 0; i < bytes; i++) length = length * 256 + der.charCodeAt(start + i);
    start += bytes;
  }
  return der.length === start + length;
}

export function inspectServiceAccountKey(raw: string): KeyInspection {
  if (!raw.trim()) return { ok: false, problem: "That file is empty." };
  // Length in characters is at most the length in bytes, so nothing a
  // caller's own byte cap lets through is refused here.
  if (raw.length > MAX_KEY_FILE_BYTES) {
    return {
      ok: false,
      problem: "That file is too large to be a service account key, which is about 2 KB.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      problem: `That file is not JSON, so it is not a service account key. ${WHERE_TO_GET_ONE}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      problem: `That JSON file is not a service account key. ${WHERE_TO_GET_ONE}`,
    };
  }
  const key = parsed as Record<string, unknown>;

  // The two other files Google hands out as "credentials.json", which is
  // what people most often pick by mistake.
  if (key.installed || key.web) {
    return {
      ok: false,
      problem: `That is an OAuth client file, not a service account key. ${WHERE_TO_GET_ONE}`,
    };
  }
  if (key.type === "authorized_user") {
    return {
      ok: false,
      problem: `That file holds one person's sign-in, not a service account key. ${WHERE_TO_GET_ONE}`,
    };
  }
  if (typeof key.type === "string" && key.type !== "service_account") {
    return {
      ok: false,
      problem: `That is a Google credentials file of another kind, not a service account key. ${WHERE_TO_GET_ONE}`,
    };
  }

  const clientEmail = text(key.client_email);
  const privateKey = text(key.private_key);
  if (!clientEmail || !privateKey) {
    return {
      ok: false,
      problem: `That JSON file is not a service account key: it has no client_email or private_key. ${WHERE_TO_GET_ONE}`,
    };
  }
  if (!isWholePrivateKey(privateKey)) return { ok: false, problem: DAMAGED_KEY };

  const clientId = text(key.client_id);
  return {
    ok: true,
    facts: {
      clientEmail,
      // Only a number is any use: it goes into an Admin console address.
      clientId: clientId && /^\d{5,40}$/.test(clientId) ? clientId : null,
      projectId: projectIdOfKey(key),
    },
  };
}

/**
 * The Google Cloud project a key belongs to: what the key says, or failing
 * that the project in its service account's address. Null when neither says.
 */
export function projectIdOfKey(key: { project_id?: unknown; client_email?: unknown }): string | null {
  return text(key.project_id) ?? projectFromEmail(text(key.client_email) ?? "");
}

/** name@PROJECT.iam.gserviceaccount.com, for a key that doesn't name its project. */
function projectFromEmail(clientEmail: string): string | null {
  const match = /^[^@]+@([a-z][a-z0-9-]{4,28}[a-z0-9])\.iam\.gserviceaccount\.com$/i.exec(
    clientEmail
  );
  return match ? match[1].toLowerCase() : null;
}
