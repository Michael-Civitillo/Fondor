import { NextResponse } from "next/server";
import { getSsoLoginStatus } from "@/lib/sso-server";
import { authConfigured } from "@/lib/auth";

/**
 * Public (pre-login) view of the sign-in options: whether to show the
 * "Continue with …" button and whether the password form is still offered.
 * Deliberately exposes nothing else about the configuration.
 *
 * `passwordConfigured` says whether APP_PASSWORD is set at all, so the page
 * can tell the operator to set it only when it is missing. It gives nothing
 * away: the sign-in route already answers any attempt with "APP_PASSWORD is
 * not set on the server" when it isn't.
 */
export async function GET() {
  return NextResponse.json(
    { ...getSsoLoginStatus(), passwordConfigured: authConfigured() },
    { headers: { "cache-control": "no-store" } }
  );
}
