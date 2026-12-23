import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  apiLibraryLink,
  delegationLink,
  enableApisLink,
  googleLink,
  serviceAccountsLink,
} from "./google-links";

describe("googleLink", () => {
  it("keeps Drive and Docs addresses", () => {
    for (const url of [
      "https://drive.google.com/file/d/abc/view?usp=drivesdk",
      "https://docs.google.com/document/d/abc/edit",
      "https://google.com/x",
    ]) {
      assert.equal(googleLink(url), url);
    }
  });

  it("drops anything that isn't Google over HTTPS", () => {
    for (const url of [
      null,
      undefined,
      "",
      "javascript:alert(1)",
      "http://docs.google.com/document/d/abc",
      "https://docs.google.com.evil.example/x",
      "https://evilgoogle.com/x",
      "https://google.com@evil.example/x",
      "not a url",
    ]) {
      assert.equal(googleLink(url), null, String(url));
    }
  });
});

describe("delegationLink", () => {
  const scopes = [
    "https://www.googleapis.com/auth/admin.directory.user",
    "https://www.googleapis.com/auth/calendar",
  ];

  it("opens the Admin console's form with the client ID and scopes filled in", () => {
    assert.equal(
      delegationLink("100200300400500600700", scopes),
      "https://admin.google.com/ac/owl/domainwidedelegation" +
        "?clientScopeToAdd=https://www.googleapis.com/auth/admin.directory.user,https://www.googleapis.com/auth/calendar" +
        "&clientIdToAdd=100200300400500600700&overwriteClientId=true"
    );
  });

  it("falls back to the plain page without a usable client ID or any scopes", () => {
    const plain = "https://admin.google.com/ac/owl/domainwidedelegation";
    for (const id of [null, undefined, "", "abc", "1&clientIdToAdd=2", "12 34"]) {
      assert.equal(delegationLink(id, scopes), plain, String(id));
    }
    assert.equal(delegationLink("100200300400500600700", []), plain);
  });

  it("leaves out anything that is not a plain scope address", () => {
    const link = delegationLink("100200300400500600700", [
      scopes[0],
      "https://x.example/a&overwriteClientId=false",
      "javascript:alert(1)",
    ]);
    assert.ok(link.includes(`clientScopeToAdd=${scopes[0]}&clientIdToAdd=`), link);
  });
});

describe("the Cloud console links", () => {
  it("enables several APIs at once, in the key's project", () => {
    assert.equal(
      enableApisLink(["admin.googleapis.com", "gmail.googleapis.com"], "acme-admin-1234"),
      "https://console.cloud.google.com/flows/enableapi?apiid=admin.googleapis.com,gmail.googleapis.com&project=acme-admin-1234"
    );
  });

  it("leaves the project for the console to ask about when it isn't known", () => {
    assert.equal(
      enableApisLink(["admin.googleapis.com"], null),
      "https://console.cloud.google.com/flows/enableapi?apiid=admin.googleapis.com"
    );
    assert.equal(
      apiLibraryLink("drive.googleapis.com", undefined),
      "https://console.cloud.google.com/apis/library/drive.googleapis.com"
    );
    assert.equal(serviceAccountsLink(), "https://console.cloud.google.com/iam-admin/serviceaccounts");
  });

  it("never carries a project name that could change the address", () => {
    for (const project of ["a&b=c", "x y", "../../evil", "A".repeat(80), "?x"]) {
      assert.ok(!enableApisLink(["admin.googleapis.com"], project).includes("project="), project);
      assert.ok(!apiLibraryLink("admin.googleapis.com", project).includes("project="), project);
      assert.ok(!serviceAccountsLink(project).includes("project="), project);
    }
    assert.ok(serviceAccountsLink("acme-admin-1234").endsWith("?project=acme-admin-1234"));
  });

  it("drops an API id that isn't one", () => {
    assert.equal(
      enableApisLink(["admin.googleapis.com", "x&project=other"], "acme-admin-1234"),
      "https://console.cloud.google.com/flows/enableapi?apiid=admin.googleapis.com&project=acme-admin-1234"
    );
  });
});
