/**
 * An environment for starting Open Admin in a test: this one, without the
 * settings somebody running Open Admin for real may have in it. A test copy
 * that inherits them reads the real keys and writes to the real audit log.
 */
const OWN_SETTINGS = /^(APP|OPEN_ADMIN|GWS|SSO|AUDIT|GOOGLE|GEMINI)_|^TRUSTED_PROXY$/;

export function withoutOwnSettings(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !OWN_SETTINGS.test(name)));
}
