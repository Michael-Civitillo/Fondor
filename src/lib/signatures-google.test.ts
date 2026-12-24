/**
 * Reading profiles and setting signatures, against the stand-in for Google.
 */
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { applySignature, getSignatureProfile, previewSignature } from "./admin-sdk";
import { DEFAULT_SIGNATURE_TEMPLATE } from "./signatures";
import { ValidationError } from "./validate";
import type { Tenant } from "./tenant-types";
import {
  ADMIN,
  googleError,
  installFakeGoogle,
  json,
  networkError,
  type Call,
  quickWaits,
} from "./test-support/fake-google";

quickWaits();
const fake = installFakeGoogle();
const google = fake.google;
let tenant: Tenant;
before(() => {
  tenant = fake.tenant();
});

const BASIC = "https://www.googleapis.com/auth/gmail.settings.basic";
const SEND_AS = "/gmail/v1/users/me/settings/sendAs";
const JANE = "jane@example.com";

const DIRECTORY: Record<string, object> = {
  [JANE]: {
    primaryEmail: "Jane@Example.com",
    name: { fullName: "Jane Doe", givenName: "Jane", familyName: "Doe" },
    organizations: [
      { title: "Old job", department: "Elsewhere" },
      { title: "Head of Sales", department: "Sales", primary: true },
    ],
    phones: [
      { type: "mobile", value: "07700 900000", primary: true },
      { type: "work", value: "020 7946 0000" },
    ],
  },
  "bare@example.com": {
    primaryEmail: "bare@example.com",
    name: { fullName: "", givenName: "", familyName: "" },
  },
  "gone@example.com": {
    primaryEmail: "gone@example.com",
    name: { fullName: "Gone Person" },
    suspended: true,
  },
  "nomail@example.com": {
    primaryEmail: "nomail@example.com",
    name: { fullName: "No Mail" },
    isMailboxSetup: false,
  },
};

const JANE_HTML =
  '<div dir="ltr"><b>Jane Doe</b><br>Head of Sales<br>Sales<br>020 7946 0000<br>' +
  '<a href="mailto:jane@example.com">jane@example.com</a></div>';

/** Mailboxes: each one's send-as addresses. */
let sendAs: Record<string, Array<{ sendAsEmail: string; isPrimary?: boolean; isDefault?: boolean; signature?: string }>>;

const handler = (call: Call) => {
  const path = decodeURIComponent(call.url.pathname);
  if (path.startsWith("/admin/directory/v1/users/")) {
    const found = DIRECTORY[path.slice("/admin/directory/v1/users/".length).toLowerCase()];
    return found ? json(found) : googleError(404, "Resource Not Found: userKey", "notFound");
  }
  const box = sendAs[call.subject ?? ""];
  if (path === SEND_AS && call.method === "GET") {
    return box ? json({ sendAs: box }) : googleError(400, "Mail service not enabled", "failedPrecondition");
  }
  if (path.startsWith(`${SEND_AS}/`) && call.method === "PATCH") {
    const entry = box?.find((s) => s.sendAsEmail === path.slice(SEND_AS.length + 1));
    if (!entry) return googleError(404, "Not Found", "notFound");
    Object.assign(entry, call.body);
    return json(entry);
  }
  return undefined;
};

const gmailCalls = () => google.calls.filter((c) => c.url.pathname.startsWith("/gmail/"));
const writes = () => google.calls.filter((c) => c.method !== "GET");

beforeEach(() => {
  sendAs = {
    [JANE]: [
      { sendAsEmail: "sales@example.com", signature: "<div>Sales team</div>" },
      { sendAsEmail: JANE, isPrimary: true, signature: "<div>Sent from my phone</div>" },
    ],
    "bare@example.com": [{ sendAsEmail: "bare@example.com", isPrimary: true, signature: "<div>Mine</div>" }],
  };
  google.reset(handler);
});

describe("getSignatureProfile", () => {
  it("reads the person's name, primary job and work phone, as the admin", async () => {
    const { profile, suspended, mailboxSetup } = await getSignatureProfile(tenant, JANE);
    assert.deepEqual(profile, {
      name: "Jane Doe",
      firstName: "Jane",
      lastName: "Doe",
      email: JANE,
      title: "Head of Sales",
      department: "Sales",
      phone: "020 7946 0000",
    });
    assert.deepEqual([suspended, mailboxSetup], [false, true]);
    assert.equal(google.calls.length, 1);
    assert.equal(google.calls[0].subject, ADMIN);
  });

  it("never takes a number that may be private", async () => {
    const before = DIRECTORY[JANE];
    const phoneFor = async (...phones: object[]) => {
      DIRECTORY[JANE] = { ...before, phones };
      return (await getSignatureProfile(tenant, JANE)).profile.phone;
    };
    const home = { type: "home", value: "020 1111 1111", primary: true };
    const mobile = { type: "mobile", value: "07700 900000" };
    assert.equal(await phoneFor(home, mobile), "");
    assert.equal(await phoneFor(home, { type: "work_mobile", value: "07700 900111" }), "07700 900111");
    assert.equal(await phoneFor(home, { type: "company_main", value: "020 2222 2222" }), "020 2222 2222");
    DIRECTORY[JANE] = before;
  });

  it("gives empty fields, not errors, for a profile that has nothing", async () => {
    const { profile } = await getSignatureProfile(tenant, "bare@example.com");
    assert.deepEqual(
      [profile.name, profile.title, profile.department, profile.phone],
      ["", "", "", ""]
    );
  });
});

describe("previewSignature", () => {
  it("shows what the template gives next to what the mailbox has, and writes nothing", async () => {
    const preview = await previewSignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE);
    assert.equal(preview.rendered.html, JANE_HTML);
    assert.equal(preview.current, "<div>Sent from my phone</div>");
    assert.equal(writes().length, 0);
  });

  it("opens the mailbox as its owner, with only the basic settings permission", async () => {
    await previewSignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE);
    assert.ok(gmailCalls().length > 0);
    assert.ok(gmailCalls().every((c) => c.subject === JANE));
    assert.ok(gmailCalls().every((c) => c.scopes.length === 1 && c.scopes[0] === BASIC));
  });

  it("refuses a bad template before asking Google anything", async () => {
    await assert.rejects(
      previewSignature(tenant, JANE, "{{nmae}}"),
      (e) => e instanceof ValidationError && /isn't a field/.test(e.message)
    );
    assert.equal(google.calls.length, 0);
  });
});

describe("applySignature", () => {
  it("sets the signature on the address the person sends from, and nowhere else", async () => {
    const result = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE);
    const [patch] = writes();
    assert.equal(writes().length, 1);
    assert.equal(patch.method, "PATCH");
    assert.equal(decodeURIComponent(patch.url.pathname), `${SEND_AS}/${JANE}`);
    assert.deepEqual(patch.body, { signature: JANE_HTML });
    assert.equal(patch.subject, JANE);
    assert.deepEqual(patch.scopes, [BASIC]);
    assert.deepEqual(result, {
      user: JANE,
      address: JANE,
      changed: true,
      previous: "<div>Sent from my phone</div>",
      html: JANE_HTML,
    });
    assert.equal(sendAs[JANE][0].signature, "<div>Sales team</div>");
  });

  it("goes by the address they send from by default, when that is not their own", async () => {
    sendAs[JANE][0].isDefault = true;
    const preview = await previewSignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE);
    assert.deepEqual([preview.address, preview.current], ["sales@example.com", "<div>Sales team</div>"]);
    const result = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE);
    assert.deepEqual([result.address, result.previous], ["sales@example.com", "<div>Sales team</div>"]);
    assert.equal(sendAs[JANE][0].signature, JANE_HTML);
    assert.equal(sendAs[JANE][1].signature, "<div>Sent from my phone</div>");
  });

  it("still has the replaced signature when the same request is sent again", async () => {
    const first = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-1");
    // Its answer never arrived, so the page asks again.
    const again = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-1");
    assert.deepEqual(again, first);
    assert.equal(again.previous, "<div>Sent from my phone</div>");
    assert.equal(writes().length, 1);
    // Another run, or somebody else's: it had this signature already.
    for (const run of ["run-2", undefined]) {
      const later = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, run);
      assert.deepEqual([later.changed, later.previous], [false, JANE_HTML]);
    }
  });

  it("has it too when the change went through and Google's answer got lost", async () => {
    google.reset((call) => {
      const done = handler(call);
      return call.method === "PATCH" ? networkError("ECONNRESET") : done;
    });
    await assert.rejects(applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-3"));
    google.reset(handler);
    const again = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-3");
    assert.deepEqual([again.changed, again.previous], [true, "<div>Sent from my phone</div>"]);
    assert.equal(writes().length, 0);
  });

  it("tells what a later run replaced from what an earlier one, never answered, had found", async () => {
    // The first run's answer never came. The owner then wrote a signature of
    // their own, and a second run, with another template, replaces that.
    await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-6");
    sendAs[JANE][1].signature = "<i>My own words</i>";
    const second = await applySignature(tenant, JANE, "{{name}}", "run-7", ["run-6"]);
    assert.deepEqual(
      [second.changed, second.previous, second.original],
      [true, "<i>My own words</i>", "<div>Sent from my phone</div>"]
    );
    // Sent again, its answer is the same.
    assert.deepEqual(await applySignature(tenant, JANE, "{{name}}", "run-7", ["run-6"]), second);
    // With the template the first run had, nothing is changed, and the original is still told.
    sendAs[JANE][1].signature = JANE_HTML;
    const same = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-8", ["run-6"]);
    assert.deepEqual([same.changed, same.previous, same.original], [false, JANE_HTML, "<div>Sent from my phone</div>"]);
    // A run that names none, or one nobody remembers, is told none.
    const alone = await applySignature(tenant, JANE, "{{name}} ", "run-9");
    const unknown = await applySignature(tenant, JANE, "{{name}}  ", "run-10", ["never-ran"]);
    assert.deepEqual(["original" in alone, "original" in unknown], [false, false]);
  });

  it("goes by the first of several unanswered runs that changed anything", async () => {
    // Two runs in a row with no answer. The first never reached Gmail at all.
    await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-12");
    const third = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-13", ["run-11", "run-12"]);
    assert.deepEqual([third.changed, third.original], [false, "<div>Sent from my phone</div>"]);
    // Both changed it: the older one saw what was there to begin with.
    const { html } = await applySignature(tenant, JANE, "{{name}}", "run-14");
    const fourth = await applySignature(tenant, JANE, "{{email}}", "run-15", ["run-12", "run-14"]);
    assert.deepEqual([fourth.changed, fourth.previous, fourth.original], [true, html, "<div>Sent from my phone</div>"]);
  });

  it("has it when Gmail keeps the new signature in words of its own", async () => {
    sendAs[JANE] = [{ sendAsEmail: JANE, isPrimary: true, signature: "<b>The original</b>" }];
    google.reset((call) => {
      const res = handler(call);
      // Google says it sanitizes the HTML before it saves it.
      const own = sendAs[JANE][0];
      if (call.method === "PATCH") own.signature = own.signature!.replace("<a ", '<a target="_blank" ');
      return res;
    });
    const first = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-4");
    const again = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-4");
    assert.deepEqual([first.previous, again.previous], ["<b>The original</b>", "<b>The original</b>"]);
    // Another run starts from what is there now.
    const later = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE, "run-5");
    assert.match(later.previous, /target="_blank"/);
  });

  it("leaves a mailbox that already has exactly this signature untouched", async () => {
    sendAs[JANE][1].signature = JANE_HTML;
    const result = await applySignature(tenant, JANE, DEFAULT_SIGNATURE_TEMPLATE);
    assert.equal(result.changed, false);
    assert.equal(writes().length, 0);
  });

  it("refuses to wipe a signature when nothing in the template applies to the person", async () => {
    await assert.rejects(
      applySignature(tenant, "bare@example.com", "{{name}}\n{{title}}\n{{phone}}"),
      (e) => e instanceof ValidationError && /left as it is/.test(e.message)
    );
    assert.equal(gmailCalls().length, 0);
    assert.equal(sendAs["bare@example.com"][0].signature, "<div>Mine</div>");
  });

  it("refuses a suspended account and one with no mailbox, without opening any mailbox", async () => {
    await assert.rejects(
      applySignature(tenant, "gone@example.com", DEFAULT_SIGNATURE_TEMPLATE),
      (e) => e instanceof ValidationError && /suspended/.test(e.message)
    );
    await assert.rejects(
      applySignature(tenant, "nomail@example.com", DEFAULT_SIGNATURE_TEMPLATE),
      (e) => e instanceof ValidationError && /no Gmail mailbox/.test(e.message)
    );
    assert.equal(gmailCalls().length, 0);
  });

  it("refuses a bad template before asking Google anything", async () => {
    await assert.rejects(
      applySignature(tenant, JANE, "{{name}} {{oops}}"),
      (e) => e instanceof ValidationError
    );
    await assert.rejects(applySignature(tenant, JANE, ""), (e) => e instanceof ValidationError);
    assert.equal(google.calls.length, 0);
  });

  it("changes nothing for an address that reaches no account", async () => {
    await assert.rejects(
      applySignature(tenant, "nobody@example.com", DEFAULT_SIGNATURE_TEMPLATE),
      (e) =>
        e instanceof Error &&
        e.message === "There is no account with the address nobody@example.com."
    );
    assert.equal(writes().length, 0);
  });

  it("writes only what the rules produce, whatever the directory holds", async () => {
    DIRECTORY["sly@example.com"] = {
      primaryEmail: "sly@example.com",
      name: { fullName: '<img src=x onerror=alert(1)>' },
      organizations: [{ title: '"><script>x</script>', primary: true }],
    };
    sendAs["sly@example.com"] = [{ sendAsEmail: "sly@example.com", isPrimary: true }];
    const { html } = await applySignature(tenant, "sly@example.com", "{{name}}\n{{title}}");
    assert.equal(
      html,
      '<div dir="ltr">&lt;img src=x onerror=alert(1)&gt;<br>&quot;&gt;&lt;script&gt;x&lt;/script&gt;</div>'
    );
    assert.deepEqual(writes()[0].body, { signature: html });
  });
});
