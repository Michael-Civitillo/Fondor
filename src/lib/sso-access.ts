import { issuerFamily, type SsoConfig } from "./sso-types";

/**
 * Who may use Open Admin through single sign-on. Asked when somebody signs in
 * and again for every request of a session that was opened that way (see
 * auth.ts), so taking a person off the list ends what they have open. Kept
 * apart from oidc.ts, which loads the whole OpenID library.
 */

export interface SsoAccessDecision {
  allowed: boolean;
  /** Plain-language explanation shown in the test popup and the audit log. */
  reason: string;
}

/**
 * Who may sign in.
 *
 * An address on the explicit list always may. A domain match is enough for
 * most providers, but not for Google: anyone can create a personal Google
 * account on a company address (a group's address, an alias, a shared
 * mailbox), and Google will vouch for that email. Such an account carries no
 * `hd` claim; an account in a Google Workspace or Cloud Identity organisation
 * does. Since a domain can belong to only one such organisation, "has an hd
 * claim and an allowed email domain" means "is in the organisation that owns
 * the domain". Google's own guidance is to check hd for exactly this.
 */
export function evaluateSsoAccess(
  cfg: Pick<SsoConfig, "issuer" | "allowedDomains" | "allowedEmails" | "allowAnyIdpUser">,
  identity: { email: string; hostedDomain: string | null }
): SsoAccessDecision {
  const normalized = identity.email.toLowerCase();
  const domain = normalized.slice(normalized.indexOf("@") + 1);
  const google = issuerFamily(cfg.issuer) === "google";
  if (cfg.allowedEmails.includes(normalized)) {
    return { allowed: true, reason: `${normalized} is on the allowed email list` };
  }
  if (cfg.allowedDomains.includes(domain)) {
    if (google && !identity.hostedDomain) {
      return {
        allowed: false,
        reason: `${normalized} is a personal Google account, not one in your Google Workspace. Only accounts in the organisation that owns ${domain} may sign in by domain; add the address to the allowed email list to let this one in.`,
      };
    }
    return { allowed: true, reason: `the domain ${domain} is allowed` };
  }
  if (cfg.allowAnyIdpUser && !google) {
    return {
      allowed: true,
      reason: "any account the identity provider authenticates is allowed",
    };
  }
  return {
    allowed: false,
    reason: `${normalized} is not an allowed email and ${domain} is not an allowed domain`,
  };
}
