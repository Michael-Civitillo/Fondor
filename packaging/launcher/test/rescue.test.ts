import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { MARKER } from "../src/extract.ts";
import { rescueFromOldCopies } from "../src/rescue.ts";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-rescue-test-"));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (file: string) => fs.readFileSync(file, "utf-8");

/** An application folder with two old copies, and a data folder. */
function setUp(name: string) {
  const root = path.join(tmpRoot, name);
  const copy = (version: string, ageDays: number) => {
    const dir = path.join(root, "app", `${version}-${"b".repeat(12)}`);
    write(path.join(dir, MARKER), "");
    const when = new Date(Date.now() - ageDays * 86_400_000);
    fs.utimesSync(path.join(dir, MARKER), when, when);
    return dir;
  };
  const data = path.join(root, "data");
  const setting = (relative: string) => ({ name: relative, relative, target: path.resolve(data, relative) });
  return { appRoot: path.join(root, "app"), data, older: copy("1.0.0", 90), newer: copy("1.1.0", 3), setting };
}

describe("rescueFromOldCopies", () => {
  it("brings the log, its older parts and the keys from the last version", () => {
    const { appRoot, data, older, newer, setting } = setUp("brings");
    write(path.join(older, "audit.log"), "long ago\n");
    write(path.join(newer, "audit.log"), "lately\n");
    write(path.join(newer, "audit.log.1"), "before\n");
    write(path.join(newer, "credentials", "acme.json"), "key");
    const brought = rescueFromOldCopies(appRoot, [setting("./audit.log"), setting("credentials"), setting("sso.json")]);
    assert.deepEqual(brought.map((b) => b.name), ["./audit.log", "credentials"]);
    assert.equal(read(path.join(data, "audit.log")), "lately\n");
    assert.equal(read(path.join(data, "audit.log.1")), "before\n");
    assert.equal(read(path.join(data, "credentials", "acme.json")), "key");
    assert.equal(read(path.join(newer, "audit.log")), "lately\n", "copied, not moved");
  });

  it("never writes over what is there already", () => {
    const { appRoot, data, newer, setting } = setUp("keeps");
    write(path.join(newer, "audit.log"), "old\n");
    write(path.join(newer, "credentials", "acme.json"), "old key");
    write(path.join(newer, "credentials", "other.json"), "other key");
    write(path.join(data, "audit.log"), "in use\n");
    write(path.join(data, "credentials", "acme.json"), "replaced key");
    rescueFromOldCopies(appRoot, [setting("audit.log"), setting("credentials")]);
    assert.equal(read(path.join(data, "audit.log")), "in use\n");
    assert.equal(read(path.join(data, "credentials", "acme.json")), "replaced key");
    assert.equal(read(path.join(data, "credentials", "other.json")), "other key");
  });

  it("takes nothing from outside a copy, and does nothing on a first run", () => {
    const { appRoot, data, setting } = setUp("outside");
    write(path.join(appRoot, "audit.log"), "not in a copy\n");
    assert.deepEqual(rescueFromOldCopies(appRoot, [setting("../audit.log")]), []);
    assert.deepEqual(rescueFromOldCopies(path.join(data, "absent"), [setting("audit.log")]), []);
    assert.equal(fs.existsSync(path.join(data, "audit.log")), false);
  });
});
