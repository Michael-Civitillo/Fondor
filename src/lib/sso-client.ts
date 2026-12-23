"use client";

import {
  SSO_TEST_CHANNEL,
  type IssuerCheckResult,
  type PublicSsoConfig,
  type SsoTestResult,
} from "./sso-types";

/**
 * Browser-side helpers for the single sign-on settings page and wizard.
 */

export interface SsoConfigResponse {
  config: PublicSsoConfig | null;
  envDisabled: boolean;
  configPath: string;
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const data = await res.json();
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function errorFrom(data: Record<string, unknown>, fallback: string): Error {
  return new Error(typeof data.error === "string" ? data.error : fallback);
}

export async function loadSsoConfig(): Promise<SsoConfigResponse> {
  const res = await fetch("/api/auth/sso/config");
  const data = await readJson(res);
  if (!res.ok) throw errorFrom(data, `HTTP ${res.status}`);
  return {
    config: (data.config as PublicSsoConfig | null) ?? null,
    envDisabled: data.envDisabled === true,
    configPath: typeof data.configPath === "string" ? data.configPath : "",
  };
}

export async function saveSsoConfig(
  body: Record<string, unknown>
): Promise<PublicSsoConfig> {
  const res = await fetch("/api/auth/sso/config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await readJson(res);
  if (!res.ok) throw errorFrom(data, "Failed to save the configuration");
  return data.config as PublicSsoConfig;
}

export async function removeSsoConfig(): Promise<void> {
  const res = await fetch("/api/auth/sso/config", { method: "DELETE" });
  const data = await readJson(res);
  if (!res.ok) throw errorFrom(data, "Failed to remove the configuration");
}

export async function discoverIssuer(issuer: string): Promise<IssuerCheckResult> {
  const res = await fetch("/api/auth/sso/discover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ issuer }),
  });
  const data = await readJson(res);
  if (!res.ok || data.ok !== true) {
    throw errorFrom(data, "Could not load the provider's discovery document");
  }
  return data as unknown as IssuerCheckResult;
}

/** How long a test sign-in may take: what the server allows for one. */
const TEST_GIVE_UP_MS = 10 * 60_000;

/**
 * Open the test sign-in window and hand its result to `onResult`. Returns a
 * function that abandons the test (used on unmount).
 *
 * `onWindowGone` is called when the window can no longer be seen from here.
 * It may have been closed. It may also be showing the sign-in page of a
 * provider that isolates it from the page that opened it, in which case the
 * result still comes, so the test goes on until it is abandoned.
 */
export function runSsoTest(
  onResult: (result: SsoTestResult) => void,
  onWindowGone: () => void
): () => void {
  const failed = (code: string, message: string): SsoTestResult => ({
    type: "gws-sso-test",
    ok: false,
    code,
    message,
  });
  const width = 520;
  const height = 720;
  const left = window.screenX + Math.max(0, (window.outerWidth - width) / 2);
  const top = window.screenY + Math.max(0, (window.outerHeight - height) / 2);
  const popup = window.open(
    "/api/auth/oidc/start?mode=test",
    "gws-sso-test",
    `popup=yes,width=${width},height=${height},left=${Math.round(left)},top=${Math.round(top)}`
  );
  if (!popup) {
    onResult(
      failed(
        "popup_blocked",
        "The browser blocked the test window. Allow pop-ups for this site and try again."
      )
    );
    return () => {};
  }

  // Only pages of this site can send anything on it.
  const channel = new BroadcastChannel(SSO_TEST_CHANNEL);
  const stop = () => {
    channel.close();
    window.clearInterval(watch);
    window.clearTimeout(giveUp);
  };
  const finish = (result: SsoTestResult) => {
    stop();
    onResult(result);
  };
  channel.onmessage = (event: MessageEvent) => {
    const data = event.data as Partial<SsoTestResult> | null;
    if (data?.type === "gws-sso-test") finish(data as SsoTestResult);
  };
  const watch = window.setInterval(() => {
    if (!popup.closed) return;
    window.clearInterval(watch);
    onWindowGone();
  }, 500);
  const giveUp = window.setTimeout(
    () => finish(failed("timed_out", "The test sign-in was not finished in time. Run it again.")),
    TEST_GIVE_UP_MS
  );

  return () => {
    stop();
    try {
      popup.close();
    } catch {}
  };
}

export function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}
