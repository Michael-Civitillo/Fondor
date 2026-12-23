import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { validateCredentialsFilePath, ValidationError } from "./validate";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "validate-test-"));
after(() => {
  delete process.env.GWS_CREDENTIALS_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("validateCredentialsFilePath", () => {
  it("says what is wrong in words, not in field names", () => {
    const message = (value: unknown) => {
      try {
        validateCredentialsFilePath(value);
        return "";
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    delete process.env.GWS_CREDENTIALS_DIR;
    assert.match(message(""), /key file is required/);
    assert.match(message(undefined), /key file is required/);
    assert.match(message("keys/key.json"), /full path on the server/);
    assert.match(message("/srv/keys/../key.json"), /must not contain/);
    assert.match(message("/srv/keys/key.pem"), /\.json/);
    for (const text of [message(""), message("keys/key.json"), message("/srv/keys/key.pem")]) {
      assert.doesNotMatch(text, /credentialsFile/);
    }
  });

  it("reads a leading ~ as the home folder of the account the server runs as", () => {
    delete process.env.GWS_CREDENTIALS_DIR;
    assert.equal(
      validateCredentialsFilePath("~/keys/open-admin.json"),
      path.join(os.homedir(), "keys", "open-admin.json")
    );
    // Only a leading "~/" means home: "~other" and a tilde elsewhere do not.
    assert.throws(() => validateCredentialsFilePath("~other/key.json"), ValidationError);
    assert.equal(validateCredentialsFilePath("/srv/~keys/key.json"), "/srv/~keys/key.json");
    // Nor can it be a way out of the home folder: the dots are looked for
    // before the ~ is worked out, which would have made them disappear.
    for (const out of ["~/../../etc/x.json", "~/keys/../../other/key.json", "~\\..\\key.json"]) {
      assert.throws(() => validateCredentialsFilePath(out), /must not contain/, out);
    }
  });

  it("names the allowed folder when a key is outside it", () => {
    const allowed = path.join(dir, "only-here");
    fs.mkdirSync(allowed);
    process.env.GWS_CREDENTIALS_DIR = allowed;
    try {
      assert.throws(
        () => validateCredentialsFilePath(path.join(dir, "outside.json")),
        (e: unknown) => e instanceof ValidationError && e.message.includes(allowed)
      );
    } finally {
      delete process.env.GWS_CREDENTIALS_DIR;
    }
  });

  it("refuses a network path", () => {
    for (const p of ["//server/share/key.json", "\\\\server\\share\\key.json", "\\\\?\\C:\\keys\\key.json"]) {
      assert.throws(() => validateCredentialsFilePath(p), ValidationError, p);
    }
  });

  it("keeps a key inside the allowed folder, existing or not yet written", () => {
    const allowed = path.join(dir, "keys");
    fs.mkdirSync(allowed);
    process.env.GWS_CREDENTIALS_DIR = allowed;
    fs.writeFileSync(path.join(allowed, "a.json"), "{}");
    assert.equal(validateCredentialsFilePath(path.join(allowed, "a.json")), path.join(allowed, "a.json"));
    assert.equal(validateCredentialsFilePath(path.join(allowed, "new.json")), path.join(allowed, "new.json"));
  });

  it("refuses a link inside the allowed folder that points outside it", () => {
    const allowed = path.join(dir, "keys");
    process.env.GWS_CREDENTIALS_DIR = allowed;
    const secret = path.join(dir, "elsewhere.json");
    fs.writeFileSync(secret, "{}");
    const link = path.join(allowed, "link.json");
    fs.symlinkSync(secret, link);
    assert.throws(() => validateCredentialsFilePath(link), /link to somewhere else/);
    // And a folder link the same way.
    const outsideDir = path.join(dir, "outside");
    fs.mkdirSync(outsideDir);
    fs.symlinkSync(outsideDir, path.join(allowed, "sub"));
    assert.throws(() => validateCredentialsFilePath(path.join(allowed, "sub", "x.json")), /link to somewhere else/);
  });
});
