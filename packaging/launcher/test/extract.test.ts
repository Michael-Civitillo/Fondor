import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { zipSync } from "fflate";
import {
  classifyName,
  discardDir,
  ensureExtracted,
  isExtracted,
  markInUse,
  oldCopiesInUse,
  payloadHash,
  pruneOtherVersions,
  resetAppCache,
} from "../src/extract.ts";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-extract-test-"));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const encoder = new TextEncoder();

function samplePayload(marker = "hello"): Uint8Array {
  return zipSync({
    "server.js": encoder.encode(`// ${marker}\n`),
    "package.json": encoder.encode('{"name":"app"}'),
    ".next/server/app/page.js": encoder.encode("page"),
    "public/logo.svg": encoder.encode("<svg/>"),
  });
}

function freshDir(name: string): string {
  const dir = path.join(tmpRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  return dir;
}

/** An application folder holding complete copies of these versions; the last is current. */
function versions(name: string, all: string[]) {
  const appRoot = freshDir(name);
  const make = (version: string) => {
    const dir = path.join(appRoot, `${version}-${"a".repeat(12)}`);
    if (!isExtracted(dir)) ensureExtracted(samplePayload(version), dir);
    return dir;
  };
  all.forEach(make);
  return { appRoot, keep: make(all[all.length - 1]), make };
}

describe("payloadHash", () => {
  it("is stable for identical bytes and different otherwise", () => {
    const a = samplePayload("same");
    assert.equal(payloadHash(a), payloadHash(a.slice()));
    assert.notEqual(payloadHash(a), payloadHash(samplePayload("different")));
  });
});

describe("ensureExtracted", () => {
  it("writes every entry, preserving nested paths", () => {
    const appDir = freshDir("first");
    const result = ensureExtracted(samplePayload(), appDir);

    assert.equal(result.extracted, true);
    assert.equal(result.fileCount, 4);
    assert.equal(fs.readFileSync(path.join(appDir, "server.js"), "utf-8"), "// hello\n");
    assert.ok(fs.existsSync(path.join(appDir, ".next", "server", "app", "page.js")));
    assert.ok(fs.existsSync(path.join(appDir, "public", "logo.svg")));
  });

  it("marks the directory complete only after everything lands", () => {
    const appDir = freshDir("marker");
    ensureExtracted(samplePayload(), appDir);
    assert.equal(isExtracted(appDir), true);

    const markerMs = fs.statSync(path.join(appDir, ".complete")).mtimeMs;
    const serverMs = fs.statSync(path.join(appDir, "server.js")).mtimeMs;
    assert.ok(markerMs >= serverMs, "the completion marker must be written last");
  });

  it("skips the work when the same payload is already extracted", () => {
    const appDir = freshDir("idempotent");
    ensureExtracted(samplePayload(), appDir);
    const again = ensureExtracted(samplePayload(), appDir);
    assert.equal(again.extracted, false);
    assert.equal(again.fileCount, 0);
  });

  it("re-extracts over a directory that was never marked complete", () => {
    const appDir = freshDir("partial");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, "server.js"), "// truncated");

    const result = ensureExtracted(samplePayload(), appDir);
    assert.equal(result.extracted, true);
    assert.equal(fs.readFileSync(path.join(appDir, "server.js"), "utf-8"), "// hello\n");
  });

  it("refuses an archive entry that would escape the target directory", () => {
    const appDir = freshDir("zipslip");
    const hostile = zipSync({
      "server.js": encoder.encode("// ok\n"),
      "../escape.txt": encoder.encode("outside"),
    });
    assert.throws(
      () => ensureExtracted(hostile, appDir),
      /outside the target directory|unsafe archive entry/
    );
    assert.equal(fs.existsSync(path.join(tmpRoot, "escape.txt")), false);
    assert.equal(fs.existsSync(appDir), false);
  });

  it("keeps a complete copy that is already in place rather than replacing it", () => {
    const appDir = freshDir("already-complete");
    ensureExtracted(samplePayload("first"), appDir);
    const again = ensureExtracted(samplePayload("second"), appDir);
    assert.equal(again.extracted, false);
    assert.equal(fs.readFileSync(path.join(appDir, "server.js"), "utf-8"), "// first\n");
  });

  it("removes a leftover temporary folder of a process with its own id", () => {
    const appDir = freshDir("own-leftover");
    const leftover = `${appDir}.tmp-${process.pid}`;
    fs.mkdirSync(leftover, { recursive: true });
    fs.writeFileSync(path.join(leftover, "stale.js"), "old");
    ensureExtracted(samplePayload(), appDir);
    assert.equal(fs.existsSync(leftover), false);
    assert.equal(fs.existsSync(path.join(appDir, "stale.js")), false);
  });

  it("leaves nothing behind at the target path when extraction fails", () => {
    const appDir = freshDir("corrupt");
    const notAZip = encoder.encode("this is not a zip archive");
    assert.throws(() => ensureExtracted(notAZip, appDir));
    assert.equal(fs.existsSync(appDir), false);
    const strays = fs.readdirSync(tmpRoot).filter((n) => n.startsWith("corrupt.tmp-"));
    assert.deepEqual(strays, []);
  });

  it("refuses an archive with nothing in it", () => {
    const appDir = freshDir("empty");
    assert.throws(() => ensureExtracted(zipSync({}), appDir), /holds no files/);
    assert.equal(fs.existsSync(appDir), false);
  });

  it("gives every file its own contents, whatever sizes come before it", () => {
    // Every file is decompressed into one buffer, which grows for a file
    // larger than it. None may come out holding part of another, or cut short.
    const appDir = freshDir("sizes");
    const files: Record<string, Uint8Array> = {
      "a-small.txt": encoder.encode("first\n"),
      // Random, so it does not compress, and larger than the buffer starts.
      "b-large.bin": crypto.randomBytes(3 * 1024 * 1024 + 17),
      "c-small.txt": encoder.encode("after the large one\n"),
      // Compresses to almost nothing, and is exactly the buffer's first size.
      "d-repetitive.txt": new Uint8Array(1024 * 1024).fill(0x61),
      "e-empty.txt": new Uint8Array(0),
      "f-stored.bin": crypto.randomBytes(70_000),
      "nested/g-last.txt": encoder.encode("last\n"),
    };
    const zip = zipSync(
      Object.fromEntries(
        Object.entries(files).map(([name, bytes]) => [
          name,
          // One entry kept as it is, not compressed, as an archive may hold.
          name === "f-stored.bin" ? [bytes, { level: 0 as const }] : bytes,
        ])
      )
    );
    const result = ensureExtracted(zip, appDir);
    assert.equal(result.fileCount, Object.keys(files).length);
    for (const [name, bytes] of Object.entries(files)) {
      const written = fs.readFileSync(path.join(appDir, ...name.split("/")));
      assert.equal(written.length, bytes.length, `${name} has the wrong length`);
      assert.ok(written.equals(Buffer.from(bytes)), `${name} has the wrong contents`);
    }
  });

  for (const [what, claimed] of [
    ["longer", 5000],
    ["shorter", 100],
  ] as const) {
    it(`refuses a file the archive says is ${what} than it is`, () => {
      const appDir = freshDir(`size-${what}`);
      const zip = zipSync({ "server.js": encoder.encode("abcdefgh".repeat(250)) });
      // The first entry's header starts the archive; the size the file should
      // come out at is the four bytes at offset 22.
      assert.equal(new DataView(zip.buffer, zip.byteOffset).getUint32(22, true), 2000);
      new DataView(zip.buffer, zip.byteOffset).setUint32(22, claimed, true);
      assert.throws(() => ensureExtracted(zip, appDir), /not the size the archive gives/);
      assert.equal(fs.existsSync(appDir), false);
    });
  }
});

/** An unpacked version as the launcher leaves it: some files and the marker. */
function unpackedVersion(appRoot: string, name: string, marked = true): string {
  const dir = path.join(appRoot, name);
  fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
  fs.writeFileSync(path.join(dir, "nested", "file.js"), "x");
  if (marked) fs.writeFileSync(path.join(dir, ".complete"), "2026-01-01T00:00:00.000Z\n");
  return dir;
}

const DEAD = 999_999_999;
const nobodyAlive = { isAlive: () => false };

describe("classifyName", () => {
  it("recognises only the names this launcher creates", () => {
    assert.deepEqual(classifyName("0.3.0-0123456789ab"), { kind: "version" });
    assert.deepEqual(classifyName("1.0.0-rc.1-0123456789ab"), { kind: "version" });
    assert.deepEqual(classifyName("0.3.0-0123456789ab.tmp-4242"), { kind: "tmp", pid: 4242 });
    assert.deepEqual(classifyName("0.3.0-0123456789ab.del-4242-a1b2c3"), { kind: "del" });
    for (const name of [
      "app",
      "my-notes",
      "0.3.0",
      "0.3.0-0123456789AB",
      "0.3.0-0123456789a",
      "v0.3.0-0123456789ab",
      "0.3.0-0123456789ab.tmp-",
      "0.3.0-0123456789ab.tmp-12x",
      "0.3.0-0123456789ab.old",
      "notes.tmp-12",
    ]) {
      assert.equal(classifyName(name), null, name);
    }
  });
});

describe("pruneOtherVersions", () => {
  it("removes every extracted version except the one in use", () => {
    const appRoot = freshDir("versions");
    const keep = path.join(appRoot, "0.2.0-bbbbbbbbbbbb");
    for (const name of ["0.1.0-aaaaaaaaaaaa", "0.2.0-bbbbbbbbbbbb", "0.1.9-cccccccccccc"]) {
      unpackedVersion(appRoot, name);
    }

    const removed = pruneOtherVersions(appRoot, keep).sort();
    assert.deepEqual(removed, ["0.1.0-aaaaaaaaaaaa", "0.1.9-cccccccccccc"]);
    assert.deepEqual(fs.readdirSync(appRoot), ["0.2.0-bbbbbbbbbbbb"]);
  });

  it("leaves everything that is not one of its own folders alone", () => {
    // Portable mode puts the app folder beside the executable, where an "app"
    // folder of the person's own may already be.
    const appRoot = freshDir("someone-elses-app-folder");
    const keep = unpackedVersion(appRoot, "0.3.0-dddddddddddd");
    fs.mkdirSync(path.join(appRoot, "My Project", "src"), { recursive: true });
    fs.writeFileSync(path.join(appRoot, "My Project", "src", "index.js"), "mine");
    fs.mkdirSync(path.join(appRoot, "0.2.0-not-a-hash"));
    fs.writeFileSync(path.join(appRoot, "notes.txt"), "mine too");
    // Our name, but no marker: not provably ours, so not removed.
    unpackedVersion(appRoot, "0.1.0-eeeeeeeeeeee", false);

    assert.deepEqual(pruneOtherVersions(appRoot, keep, nobodyAlive), []);
    assert.deepEqual(fs.readdirSync(appRoot).sort(), [
      "0.1.0-eeeeeeeeeeee",
      "0.2.0-not-a-hash",
      "0.3.0-dddddddddddd",
      "My Project",
      "notes.txt",
    ]);
  });

  it("removes a temporary folder only once its process is gone", () => {
    const appRoot = freshDir("temporaries");
    const keep = unpackedVersion(appRoot, "0.3.0-dddddddddddd");
    const live = 4242;
    for (const name of [`0.3.0-dddddddddddd.tmp-${live}`, `0.3.0-dddddddddddd.tmp-${DEAD}`]) {
      unpackedVersion(appRoot, name, false);
    }
    const removed = pruneOtherVersions(appRoot, keep, { isAlive: (pid) => pid === live });
    assert.deepEqual(removed, [`0.3.0-dddddddddddd.tmp-${DEAD}`]);
    assert.ok(fs.existsSync(path.join(appRoot, `0.3.0-dddddddddddd.tmp-${live}`)));
  });

  it("finishes off folders left half-deleted", () => {
    const appRoot = freshDir("half-deleted");
    const keep = unpackedVersion(appRoot, "0.3.0-dddddddddddd");
    unpackedVersion(appRoot, "0.2.0-cccccccccccc.del-77-abcdef", false);
    assert.deepEqual(pruneOtherVersions(appRoot, keep, nobodyAlive), ["0.2.0-cccccccccccc.del-77-abcdef"]);
    assert.deepEqual(fs.readdirSync(appRoot), ["0.3.0-dddddddddddd"]);
  });

  it("never follows a link", { skip: process.platform === "win32" }, () => {
    const appRoot = freshDir("links");
    const keep = unpackedVersion(appRoot, "0.3.0-dddddddddddd");
    const elsewhere = unpackedVersion(freshDir("link-target"), "precious");
    fs.symlinkSync(elsewhere, path.join(appRoot, "0.1.0-ffffffffffff"));
    assert.deepEqual(pruneOtherVersions(appRoot, keep, nobodyAlive), []);
    assert.ok(fs.existsSync(path.join(elsewhere, "nested", "file.js")));
  });

  it("leaves a version another copy of the program runs from", () => {
    const { appRoot, keep, make } = versions("in-use", ["1.0.0", "1.1.0", "1.2.0"]);
    const [older, crashed] = [make("1.0.0"), make("1.1.0")];
    fs.writeFileSync(`${older}.run-4242`, "");
    fs.writeFileSync(`${crashed}.run-4343`, "");
    const removed = pruneOtherVersions(appRoot, keep, { isAlive: (pid) => pid === 4242 });
    assert.deepEqual(removed, [path.basename(crashed)]);
    assert.ok(isExtracted(older));
    assert.ok(!fs.existsSync(`${crashed}.run-4343`), "the note of a process that is gone stays behind");
    assert.deepEqual(resetAppCache(appRoot, { isAlive: (pid) => pid === 4242 }), [path.basename(keep)]);
    fs.rmSync(`${older}.run-4242`);
    assert.deepEqual(pruneOtherVersions(appRoot, keep, { isAlive: () => true }), [path.basename(older)]);
  });

  it("notes the version this process runs from, and takes the note back", () => {
    const { appRoot, keep } = versions("noted", ["1.2.0"]);
    const release = markInUse(keep);
    assert.ok(fs.existsSync(`${keep}.run-${process.pid}`));
    // Its own note is no reason to keep a copy it was told to replace.
    assert.deepEqual(resetAppCache(appRoot), [path.basename(keep)]);
    release();
    release();
    assert.deepEqual(fs.readdirSync(appRoot), []);
  });

  it("leaves what it is told to", () => {
    const { appRoot, keep, make } = versions("spared", ["1.0.0", "1.1.0", "1.2.0"]);
    const [spared, other] = [make("1.0.0"), make("1.1.0")].map((dir) => path.basename(dir));
    const spare = [spared];
    assert.deepEqual(pruneOtherVersions(appRoot, keep, { spare }), [other]);
    assert.deepEqual(resetAppCache(appRoot, { spare }), [path.basename(keep)]);
  });

  it("is a no-op when the app folder does not exist yet", () => {
    assert.deepEqual(pruneOtherVersions(path.join(tmpRoot, "never-created"), "irrelevant"), []);
  });
});

describe("oldCopiesInUse", () => {
  const names = ["1.0.0", "1.1.0", "1.1.0-rc.1"];

  it("goes by the folders processes work in", async () => {
    const { appRoot, make } = versions("worked-in", names);
    const [a, b, rc] = names.map((n) => fs.realpathSync(make(n)));
    const working = (...dirs: string[]) => oldCopiesInUse(appRoot, "darwin", async () => dirs);
    assert.deepEqual(await working("/", a, path.join(rc, "node_modules")), [a, rc].map((d) => path.basename(d)));
    assert.deepEqual(await working(`${b}x`, path.dirname(b)), []);
    // Nobody can say: then none is safe to delete.
    assert.equal((await oldCopiesInUse(appRoot, "darwin", async () => null)).length, 3);
    // Windows keeps such a folder from being deleted by itself.
    assert.deepEqual(await oldCopiesInUse(appRoot, "win32", async () => [a]), []);
    assert.deepEqual(await oldCopiesInUse(path.join(appRoot, "absent")), []);
  });

  it("finds a real process", { skip: process.platform === "win32" }, async () => {
    const { appRoot, make } = versions("really-in-use", names);
    const dir = make("1.0.0");
    make("1.1.0");
    // As the server does: it goes there itself.
    const script = `process.chdir(${JSON.stringify(dir)}); console.log("there"); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await once(child.stdout, "data");
      assert.deepEqual(await oldCopiesInUse(appRoot), [path.basename(dir)]);
    } finally {
      child.kill("SIGKILL");
    }
    await once(child, "close");
    assert.deepEqual(await oldCopiesInUse(appRoot), []);
  });
});

describe("resetAppCache", () => {
  it("removes every unpacked copy, the current one included, and nothing else", () => {
    const appRoot = freshDir("reset");
    unpackedVersion(appRoot, "0.3.0-dddddddddddd");
    unpackedVersion(appRoot, "0.2.0-cccccccccccc");
    fs.mkdirSync(path.join(appRoot, "My Project"));
    fs.writeFileSync(path.join(appRoot, "notes.txt"), "mine");
    assert.deepEqual(resetAppCache(appRoot, nobodyAlive), ["0.2.0-cccccccccccc", "0.3.0-dddddddddddd"]);
    assert.deepEqual(fs.readdirSync(appRoot).sort(), ["My Project", "notes.txt"]);
  });
});

describe("discardDir", () => {
  it("moves a folder aside under a name that says so, then deletes it", () => {
    const appRoot = freshDir("discard");
    const dir = unpackedVersion(appRoot, "0.3.0-dddddddddddd");
    assert.equal(discardDir(dir), true);
    assert.deepEqual(fs.readdirSync(appRoot), []);
  });

  it("counts a folder that is already gone as discarded", () => {
    assert.equal(discardDir(path.join(tmpRoot, "not-there")), true);
  });
});
