import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it, mock } from "node:test";
import { MARKER } from "../src/extract.ts";
import type { PATH_SETTINGS } from "../src/paths.ts";
import { rescueFromOldCopies } from "../src/rescue.ts";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-rescue-test-"));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
const write = (file: string, text: string, ageDays = 0) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.utimesSync(file, daysAgo(ageDays), daysAgo(ageDays));
};
const read = (file: string) => fs.readFileSync(file, "utf-8");

/** An application folder with two old copies, and a data folder. */
function setUp(name: string) {
  const root = path.join(tmpRoot, name);
  const appRoot = path.join(root, "app");
  const data = path.join(root, "data");
  fs.mkdirSync(data, { recursive: true });
  const copy = (version: string, ageDays: number) => {
    const dir = path.join(appRoot, `${version}-${"b".repeat(12)}`);
    write(path.join(dir, MARKER), `${daysAgo(ageDays).toISOString()}\n`, ageDays);
    return dir;
  };
  const setting = (name: (typeof PATH_SETTINGS)[number], relative: string) => ({
    name,
    relative,
    target: path.resolve(data, relative),
  });
  const log = setting("AUDIT_LOG_PATH", "./audit.log");
  const sso = setting("SSO_CONFIG_PATH", "./sso.json");
  const keys = setting("GWS_CREDENTIALS_DIR", "credentials");
  const rescue = (...settings: Array<typeof log>) => rescueFromOldCopies(appRoot, settings, data);
  return { appRoot, data, older: copy("1.0.0", 90), newer: copy("1.1.0", 30), log, sso, keys, setting, rescue };
}
const inData = (data: string) => fs.readdirSync(data).filter((n) => n !== "brought.json").sort();

describe("rescueFromOldCopies", () => {
  it("brings the log, its older parts, the sign-on settings and the keys", () => {
    const { data, newer, log, sso, keys, rescue } = setUp("brings");
    write(path.join(newer, "audit.log"), "lately\n", 1);
    write(path.join(newer, "audit.log.1"), "before\n", 5);
    write(path.join(newer, "sso.json"), "{}");
    write(path.join(newer, "credentials", "acme.json"), "key");
    fs.chmodSync(path.join(newer, "sso.json"), 0o600);
    const { notes, problems, keep } = rescue(log, sso, keys);
    assert.deepEqual(notes.map((n) => n.split(":")[0]), ["AUDIT_LOG_PATH", "SSO_CONFIG_PATH", "GWS_CREDENTIALS_DIR"]);
    assert.deepEqual([problems, keep], [[], []]);
    assert.equal(read(path.join(data, "audit.log")), "lately\n");
    assert.equal(read(path.join(data, "audit.log.1")), "before\n");
    assert.equal(read(path.join(data, "credentials", "acme.json")), "key");
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(data, "sso.json")).mode & 0o777, 0o600);
    assert.equal(read(path.join(newer, "audit.log")), "lately\n", "copied, not moved");
    assert.deepEqual(inData(data), ["audit.log", "audit.log.1", "credentials", "sso.json"]);
  });

  it("adds a log to the one there is, the more recent first", () => {
    const { data, older, newer, log, rescue } = setUp("logs");
    write(path.join(data, "audit.log"), "first client\n", 60);
    write(path.join(data, "audit.log.1"), "long before\n", 80);
    write(path.join(data, "audit.log.3"), "in the beginning\n", 90);
    write(path.join(newer, "audit.log"), "third client\n", 1);
    write(path.join(newer, "audit.log.1"), "second client\n", 5);
    write(path.join(older, "audit.log"), "between\n", 40);
    const { notes, problems } = rescue(log);
    assert.equal(notes.length, 2);
    assert.deepEqual(problems, []);
    const parts = Object.fromEntries(inData(data).map((n) => [n, read(path.join(data, n))]));
    assert.deepEqual(parts, {
      "audit.log": "third client\n",
      "audit.log.1": "second client\n",
      "audit.log.2": "between\n",
      "audit.log.3": "first client\n",
      "audit.log.4": "long before\n",
      "audit.log.6": "in the beginning\n",
    });
  });

  it("puts an older log behind the one in use", () => {
    const { data, newer, log, rescue } = setUp("behind");
    write(path.join(data, "audit.log"), "today\n", 0);
    write(path.join(newer, "audit.log"), "last month\n", 30);
    rescue(log);
    assert.deepEqual(inData(data).map((n) => read(path.join(data, n))), ["today\n", "last month\n"]);
  });

  it("uses the newer of two sign-on settings and keeps the other", () => {
    const { data, newer, sso, rescue } = setUp("sso-newer");
    write(path.join(data, "sso.json"), "from before the setting", 60);
    write(path.join(newer, "sso.json"), "in use until now", 1);
    assert.match(rescue(sso).notes[0], /brought the one the previous version used/);
    assert.equal(read(path.join(data, "sso.json")), "in use until now");
    assert.equal(read(path.join(data, `sso.json.before-${path.basename(newer)}`)), "from before the setting");

    const second = setUp("sso-older");
    write(path.join(second.data, "sso.json"), "put there by hand", 0);
    write(path.join(second.newer, "sso.json"), "what it was made from", 9);
    second.rescue(second.sso);
    assert.equal(read(path.join(second.data, "sso.json")), "put there by hand");
    assert.equal(read(path.join(second.data, `sso.json.from-${path.basename(second.newer)}`)), "what it was made from");
  });

  it("brings each of them once: what is deleted or changed later stays so", () => {
    const { data, newer, log, sso, rescue } = setUp("once");
    write(path.join(newer, "audit.log"), "entries\n");
    write(path.join(newer, "sso.json"), "single sign-on is enforced");
    rescue(log, sso);
    fs.rmSync(path.join(data, "sso.json"));
    write(path.join(data, "audit.log"), "entries\nand more\n");
    assert.deepEqual(rescue(log, sso), { notes: [], problems: [], keep: [] });
    assert.deepEqual(inData(data), ["audit.log"]);
    // The old version was used once more, and unpacked itself again for that.
    write(path.join(newer, MARKER), `${new Date().toISOString()}\n`);
    write(path.join(newer, "sso.json"), "single sign-on again");
    assert.equal(rescue(log, sso).notes.length, 2);
    assert.equal(read(path.join(data, "sso.json")), "single sign-on again");
  });

  it("leaves both keys, and the copy, when two different ones have one name", () => {
    const { data, newer, keys, rescue } = setUp("clash");
    write(path.join(newer, "credentials", "acme.json"), "old key");
    write(path.join(newer, "credentials", "other.json"), "other key");
    write(path.join(data, "credentials", "acme.json"), "another key");
    for (let start = 1; start <= 2; start++) {
      const { problems, keep } = rescue(keys);
      assert.equal(problems.length, 1);
      assert.match(problems[0], /another file by the name of acme\.json/);
      assert.deepEqual(keep, [path.basename(newer)]);
    }
    assert.equal(read(path.join(data, "credentials", "acme.json")), "another key");
    assert.equal(read(path.join(data, "credentials", "other.json")), "other key");
  });

  it("does not stop the start when something can't be brought, and changes nothing half-way", () => {
    const { data, newer, log, sso, rescue } = setUp("refused");
    write(path.join(data, "audit.log"), "ours\n", 60);
    write(path.join(data, "audit.log.1"), "ours, older\n", 70);
    write(path.join(newer, "audit.log"), "theirs\n", 1);
    write(path.join(newer, "sso.json"), "{}");
    // As a log viewer does on Windows: the live file can't be renamed.
    const { renameSync } = fs;
    const held = mock.method(fs, "renameSync", (from: string, to: string) => {
      if (from === path.join(data, "audit.log")) throw Object.assign(new Error("EBUSY: it is open"), { code: "EBUSY" });
      renameSync(from, to);
    });
    const report = rescue(log, sso);
    held.mock.restore();
    assert.match(report.problems[0], /could not be brought.*EBUSY.*It stays there/);
    assert.deepEqual(report.keep, [path.basename(newer)]);
    assert.equal(report.notes.length, 1, "the other setting is brought all the same");
    assert.deepEqual(inData(data), ["audit.log", "audit.log.1", "sso.json"]);
    assert.equal(read(path.join(data, "audit.log.1")), "ours, older\n");
    // Let go of by the next start.
    assert.deepEqual(rescue(log, sso).problems, []);
    assert.equal(read(path.join(data, "audit.log")), "theirs\n");
    assert.equal(read(path.join(data, "audit.log.2")), "ours, older\n");
  });

  it("takes nothing from outside a copy, and does nothing on a first run", () => {
    const { appRoot, data, setting, log, rescue } = setUp("outside");
    write(path.join(appRoot, "audit.log"), "not in a copy\n");
    assert.deepEqual(rescue(setting("AUDIT_LOG_PATH", "../audit.log")).notes, []);
    assert.deepEqual(rescueFromOldCopies(path.join(data, "absent"), [log], data).notes, []);
    assert.deepEqual(fs.readdirSync(data), []);
  });
});
