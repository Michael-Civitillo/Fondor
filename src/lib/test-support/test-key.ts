/**
 * A throwaway service account key for tests: made on the spot, never used
 * with Google, and real enough that the server can sign with it, which is
 * what it checks before it accepts one.
 *
 * Test-only: nothing in the app imports this file.
 */
import { generateKeyPairSync } from "node:crypto";

export const TEST_PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

/** The text of a key file, as Google writes one, with any field replaced. */
export const keyText = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: "service_account",
    project_id: "acme-admin-1234",
    private_key_id: "abc123",
    private_key: TEST_PEM,
    client_email: "open-admin@acme-admin-1234.iam.gserviceaccount.com",
    client_id: "100200300400500600700",
    ...over,
  });
