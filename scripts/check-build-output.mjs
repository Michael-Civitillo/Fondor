/**
 * Runs before every `npm run build`, which starts by emptying `.next`.
 *
 * A server started with `node .next/standalone/server.js` used to keep its
 * data in that folder unless OPEN_ADMIN_DATA_DIR said otherwise: the tenants,
 * their uploaded keys, single sign-on, the audit log. The documented upgrade
 * then deleted all of it. Stop instead, and say what to do.
 */
import path from "node:path";
import { onlyCopies } from "./local-state.mjs";

const output = path.resolve(".next", "standalone");
const kept = onlyCopies(output, process.cwd());

if (kept.length > 0) {
  console.error(
    `\nStopped before building: Open Admin's data is in the build output, and a build deletes it.\n\n` +
      `  In ${output}:\n` +
      kept.map((name) => `    ${name}\n`).join("") +
      `\nStop the server, move these to a folder outside .next (keep "credentials" as a folder),\n` +
      `and start the server with OPEN_ADMIN_DATA_DIR set to that folder. Then build again.\n`
  );
  process.exit(1);
}
