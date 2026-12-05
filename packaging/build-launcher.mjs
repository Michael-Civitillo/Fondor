#!/usr/bin/env node
/**
 * Bundle the launcher and turn it into a Node single-executable-application
 * blob, with the application archive attached as an SEA asset.
 *
 * Output (all under packaging/dist):
 *   launcher.cjs     the bundled launcher, runnable directly for debugging
 *   sea-config.json  input for `node --experimental-sea-config`
 *   sea-prep.blob    what build-exe.ps1 / build-bin.sh inject into node
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const packagingDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(packagingDir, "..");
const distDir = path.join(packagingDir, "dist");

function fail(message) {
  console.error(`build-launcher: ${message}`);
  process.exit(1);
}

const payloadJsonPath = path.join(distDir, "payload.json");
if (!fs.existsSync(payloadJsonPath)) {
  fail('no payload.json - run "npm run package:payload" first.');
}
const payload = JSON.parse(fs.readFileSync(payloadJsonPath, "utf-8"));
const version = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "package.json"), "utf-8")
).version;

// Every file's size and SHA-256, which the launcher checks the unpacked copy
// against before running it (launcher/src/verify.ts). Written by
// build-payload.mjs together with the archive it describes.
const manifestPath = path.join(distDir, "payload-manifest.json");
if (!fs.existsSync(manifestPath)) {
  fail('no payload-manifest.json - run "npm run package:payload" first.');
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
if (manifest.sha256 !== payload.sha256 || !Array.isArray(manifest.files)) {
  fail("payload-manifest.json does not describe payload.zip - run \"npm run package:payload\" again.");
}
if (manifest.files.length !== payload.fileCount) {
  fail(`payload-manifest.json lists ${manifest.files.length} files, payload.json says ${payload.fileCount}.`);
}

const outfile = path.join(distDir, "launcher.cjs");

console.log("build-launcher: bundling launcher ...");
await build({
  entryPoints: [path.join(packagingDir, "launcher", "src", "main.ts")],
  outfile,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  minify: false,
  sourcemap: false,
  legalComments: "none",
  define: {
    __APP_VERSION__: JSON.stringify(version),
    __PAYLOAD_SHA256__: JSON.stringify(payload.sha256),
    // A string, parsed only when a check runs: JSON.parse of one string is
    // much cheaper for V8 than an object literal of 2,000-odd entries.
    __PAYLOAD_MANIFEST__: JSON.stringify(JSON.stringify(manifest.files)),
  },
});
console.log(
  `build-launcher: launcher.cjs is ${(fs.statSync(outfile).size / 1024).toFixed(0)} KB`
);

// Memory settings built into the executable. Left to itself V8 sizes the heap
// from the machine's total memory, so on a desktop with 8 GB or more it lets
// the heap grow far past what is in use before collecting. Measured on this
// app under plain Node (sign in, open every page, run the scans): about 183 MB
// at the peak with the defaults, about 152 MB with these two, for roughly 15%
// more CPU time in garbage collection, which is no more than one run differs
// from the next, and no change in how long a scan takes.
//
//   --heap-growing-percent=20   collect once the heap is 20% over what was
//                               live after the last collection, rather than
//                               letting it double or more
//   --max-semi-space-size=4     a 4 MB nursery for new objects. Smaller than
//                               this was worse: short-lived objects get
//                               promoted too early and the main heap grows.
//
// There is no hard limit on the heap here on purpose: a mailbox export can
// need a few hundred MB for a moment, and a limit would turn that into a crash.
//
// Neither flag is allowed in NODE_OPTIONS, which is why they are set here.
const EXEC_ARGV = ["--heap-growing-percent=20", "--max-semi-space-size=4"];

// A flag this Node does not know stops the executable from starting at all
// ("bad option"), so find that out now, with the Node the blob is built by,
// rather than on someone's desktop.
try {
  execFileSync(process.execPath, [...EXEC_ARGV, "-e", "0"], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, NODE_OPTIONS: "" },
  });
} catch (err) {
  const detail = String(err?.stderr ?? err?.message ?? err).trim();
  fail(
    `this Node (${process.version}) does not accept ${EXEC_ARGV.join(" ")}:\n${detail}`
  );
}

// `assets` paths are resolved relative to the config file's directory, so the
// config lives beside the payload and is invoked with dist/ as the cwd.
const seaConfigPath = path.join(distDir, "sea-config.json");
fs.writeFileSync(
  seaConfigPath,
  `${JSON.stringify(
    {
      main: "launcher.cjs",
      output: "sea-prep.blob",
      disableExperimentalSEAWarning: true,
      // Code cache is tied to the exact Node build and restricts how the main
      // script may load other code; the launcher is small enough that the
      // startup saving isn't worth those constraints.
      useCodeCache: false,
      execArgv: EXEC_ARGV,
      assets: { "payload.zip": "payload.zip" },
    },
    null,
    2
  )}\n`
);

console.log("build-launcher: generating the single-executable blob ...");
execFileSync(process.execPath, ["--experimental-sea-config", "sea-config.json"], {
  cwd: distDir,
  stdio: "inherit",
});

const blobPath = path.join(distDir, "sea-prep.blob");
if (!fs.existsSync(blobPath)) fail("sea-prep.blob was not produced.");
console.log(
  `build-launcher: sea-prep.blob is ` +
    `${(fs.statSync(blobPath).size / 1024 / 1024).toFixed(1)} MB ` +
    `(app version ${version})`
);
console.log(
  "build-launcher: next run " +
    (process.platform === "win32" ? "npm run package:exe" : "npm run package:bin")
);
