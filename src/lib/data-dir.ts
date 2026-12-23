import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Base directory for everything Open Admin persists locally: tenants.json,
 * app-config.json, sso.json, delegation-sightings.json,
 * security-check-history.json, connection-health.json, signed-out.json,
 * audit.log, and
 * credential files relocated by a configuration import.
 *
 * Defaults to the process working directory, so `npm run dev` and
 * `npm start` keep writing next to the project exactly as before.
 *
 * The packaged desktop build (single .exe) sets OPEN_ADMIN_DATA_DIR to a
 * per-user application-data folder. It has to: the Next.js standalone server
 * chdir()s into the extracted application directory, which is versioned and
 * deleted on upgrade — state written there would silently disappear.
 *
 * The same server started by hand (`node .next/standalone/server.js`) moves
 * into the build output, which every build empties. There the project folder
 * is used instead, unless the output already holds the state of a server that
 * was run that way before: that one is found where it left it, and
 * `npm run build` stops rather than delete it (scripts/check-build-output.mjs).
 */
export function dataDir(): string {
  const configured = process.env.OPEN_ADMIN_DATA_DIR?.trim();
  if (configured) return path.resolve(configured);
  const cwd = process.cwd();
  if (!cwd.endsWith(path.join(path.sep, ".next", "standalone"))) return cwd;
  const inOutput = ["tenants.json", "session-secret"].some((f) => existsSync(path.join(cwd, f)));
  return inOutput ? cwd : path.dirname(path.dirname(cwd));
}

/** Join `segments` onto the data directory. */
export function dataPath(...segments: string[]): string {
  return path.join(dataDir(), ...segments);
}
