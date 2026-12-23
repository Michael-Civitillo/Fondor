import { NextRequest, NextResponse } from "next/server";
import { sessionRefusal } from "@/lib/route-guard";
import { inspectKeyFileAt } from "@/lib/credential-files";
import { validateCredentialsFilePath, ValidationError } from "@/lib/validate";
import { readCappedJson, BODY_TOO_LARGE } from "@/lib/request-body";

/**
 * POST /api/tenants/key-info  { credentialsFile: "/path/on/the/server.json" }
 *
 * For a key that is already on the server: is there a service account key at
 * that path, and which service account is it? The setup guide asks before it
 * shows the Google steps, so a wrong path is caught where it was typed and
 * the links into Google's consoles can carry the client ID and project.
 *
 * It answers with what a key says about itself (address, client ID, project)
 * and never with anything from the file otherwise: a path that holds
 * something else gets a fixed sentence. The path goes through the same rules
 * as a tenant's, GWS_CREDENTIALS_DIR included. A key chosen in the browser
 * never comes here; the browser reads those facts from the file itself.
 */
export async function POST(request: NextRequest) {
  const noSession = await sessionRefusal(request);
  if (noSession) return noSession;
  const body = await readCappedJson(request, 4 * 1024);
  if (body === BODY_TOO_LARGE) {
    return NextResponse.json({ error: "Body too large" }, { status: 413 });
  }
  try {
    const path = validateCredentialsFilePath(body.credentialsFile);
    const inspected = inspectKeyFileAt(path);
    if (!inspected.ok) {
      return NextResponse.json({ error: inspected.problem }, { status: 400 });
    }
    return NextResponse.json(
      { path, key: inspected.facts },
      { headers: { "cache-control": "no-store" } }
    );
  } catch (e) {
    const message =
      e instanceof ValidationError ? e.message : "The server could not check that path.";
    return NextResponse.json(
      { error: message },
      { status: e instanceof ValidationError ? 400 : 500 }
    );
  }
}
