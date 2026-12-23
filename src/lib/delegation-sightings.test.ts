/**
 * The first-seen record for mailbox delegations: what it remembers, and that
 * keeping the parsed file in memory between calls never serves stale data.
 */
import "./test-support/isolated-env";
import assert from "node:assert/strict";
import fs from "node:fs";
import { beforeEach, describe, it } from "node:test";
import {
  forgetSightingsCache,
  getDelegationSightings,
  recordDelegationSightings,
  SIGHTINGS_PATH,
} from "./delegation-sightings";

const HOUR = 60 * 60 * 1000;
const T0 = new Date("2026-03-01T09:00:00.000Z");
const later = (ms: number) => new Date(T0.getTime() + ms);

const onDisk = () =>
  JSON.parse(fs.readFileSync(SIGHTINGS_PATH, "utf-8")) as {
    entries: Record<string, { firstSeen: string; lastSeen: string }>;
  };

beforeEach(() => {
  fs.rmSync(SIGHTINGS_PATH, { force: true });
  forgetSightingsCache();
});

describe("delegation sightings", () => {
  it("remember when a delegation was first and last seen", async () => {
    await recordDelegationSightings("t1", [{ owner: "Shared@Example.com", delegate: "bob@example.com" }], T0);
    await recordDelegationSightings("t1", [{ owner: "shared@example.com", delegate: "BOB@example.com" }], later(2 * HOUR));
    const seen = getDelegationSightings("t1", "bob@example.com", ["shared@example.com", "other@example.com"]);
    assert.deepEqual([...seen.keys()], ["shared@example.com"]);
    assert.equal(seen.get("shared@example.com")?.firstSeen, T0.toISOString());
    assert.equal(seen.get("shared@example.com")?.lastSeen, later(2 * HOUR).toISOString());
  });

  it("keep tenants apart", async () => {
    await recordDelegationSightings("t1", [{ owner: "a@example.com", delegate: "bob@example.com" }], T0);
    assert.equal(getDelegationSightings("t2", "bob@example.com", ["a@example.com"]).size, 0);
    assert.equal(getDelegationSightings("t1", "bob@example.com", ["a@example.com"]).size, 1);
  });

  it("do not rewrite the file for a pair seen again within the hour", async () => {
    const pair = [{ owner: "a@example.com", delegate: "bob@example.com" }];
    await recordDelegationSightings("t1", pair, T0);
    const written = fs.statSync(SIGHTINGS_PATH).mtimeMs;
    await recordDelegationSightings("t1", pair, later(10 * 60 * 1000));
    assert.equal(fs.statSync(SIGHTINGS_PATH).mtimeMs, written);
    assert.equal(onDisk().entries["t1|a@example.com|bob@example.com"].lastSeen, T0.toISOString());
  });

  it("write every new pair to the file, across calls that reuse the copy in memory", async () => {
    for (let i = 0; i < 5; i++) {
      await recordDelegationSightings("t1", [{ owner: `box${i}@example.com`, delegate: "bob@example.com" }], later(i));
    }
    assert.equal(Object.keys(onDisk().entries).length, 5);
    const seen = getDelegationSightings(
      "t1",
      "bob@example.com",
      [0, 1, 2, 3, 4].map((i) => `box${i}@example.com`)
    );
    assert.equal(seen.size, 5);
  });

  it("notice a file that changed underneath them", async () => {
    await recordDelegationSightings("t1", [{ owner: "a@example.com", delegate: "bob@example.com" }], T0);
    assert.equal(getDelegationSightings("t1", "bob@example.com", ["a@example.com"]).size, 1);
    // Replaced from outside (a restored backup, say) with other contents.
    const replaced = {
      version: 1,
      entries: {
        "t1|restored@example.com|bob@example.com": {
          firstSeen: "2025-01-01T00:00:00.000Z",
          lastSeen: "2025-06-01T00:00:00.000Z",
        },
      },
    };
    fs.writeFileSync(SIGHTINGS_PATH, JSON.stringify(replaced));
    const seen = getDelegationSightings("t1", "bob@example.com", ["a@example.com", "restored@example.com"]);
    assert.deepEqual([...seen.keys()], ["restored@example.com"]);
    // And a write after that builds on the file, not on what was in memory.
    await recordDelegationSightings("t1", [{ owner: "new@example.com", delegate: "bob@example.com" }], later(HOUR));
    assert.deepEqual(Object.keys(onDisk().entries).sort(), [
      "t1|new@example.com|bob@example.com",
      "t1|restored@example.com|bob@example.com",
    ]);
  });

  it("start again from nothing when the file is deleted", async () => {
    await recordDelegationSightings("t1", [{ owner: "a@example.com", delegate: "bob@example.com" }], T0);
    fs.rmSync(SIGHTINGS_PATH);
    assert.equal(getDelegationSightings("t1", "bob@example.com", ["a@example.com"]).size, 0);
  });
});
