/**
 * The AI features, with a stand-in for Gemini: what it is asked, and what is
 * made of an answer that is late, partial, or not there.
 */
import "./test-support/isolated-env";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { POST as audit } from "@/app/api/ai/audit/route";
import { POST as parseCommand } from "@/app/api/ai/parse-command/route";
import { POST as digest } from "@/app/api/ai/security-digest/route";
import { createSessionToken, SESSION_COOKIE_NAME } from "./auth";
import { replaceTenantStore } from "./tenants-server";
import { installFakeGoogle, json, type Call } from "./test-support/fake-google";

const BASE = "http://localhost:3000";
const fake = installFakeGoogle();
const google = fake.google;
let cookie: string;

/** What the stand-in for Gemini was asked, and what it answers. */
let asked: Array<{ model: string; prompt: string; config: Record<string, unknown> }> = [];
let answer: () => Response;
const says = (text: string, finishReason = "STOP") => () =>
  json({ candidates: [{ content: { role: "model", parts: text ? [{ text }] : [] }, finishReason }] });
const refuses = (status: number, message: string) => () =>
  json({ error: { code: status, message, status: "X" } }, status);

const realFetch = globalThis.fetch;
before(async () => {
  cookie = `${SESSION_COOKIE_NAME}=${await createSessionToken()}`;
  await replaceTenantStore([{ ...fake.tenant(), geminiApiKey: "key" }], fake.tenant().id);
  globalThis.fetch = async (url, init) => {
    const target = String(url instanceof Request ? url.url : url);
    assert.match(target, /^https:\/\/generativelanguage\.googleapis\.com\//);
    const body = JSON.parse(String(init?.body));
    asked.push({
      model: target.match(/models\/([^:]+):/)?.[1] ?? "",
      prompt: body.contents[0].parts[0].text,
      config: body.generationConfig ?? {},
    });
    return answer();
  };
});
after(() => {
  globalThis.fetch = realFetch;
});

const ann = "ann@example.com";
const many = <T,>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
const workspace = (over: Record<string, unknown> = {}) => (call: Call) => {
  const path = decodeURIComponent(call.url.pathname);
  for (const [end, value] of Object.entries(over)) if (path.endsWith(end)) return json(value);
  if (path.endsWith("/domains")) return json({ domains: [{ domainName: "example.com", isPrimary: true, verified: true }] });
  return json({});
};
beforeEach(() => {
  asked = [];
  google.reset(workspace());
});

const send = async (route: (r: NextRequest) => Promise<Response>, body: object) => {
  const res = await route(
    new NextRequest(`${BASE}/api/x`, {
      method: "POST",
      headers: { origin: BASE, cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, body: await res.json() };
};
const parse = async (reply: object | string) => {
  answer = says(typeof reply === "string" ? reply : JSON.stringify(reply));
  return send(parseCommand, { command: "whatever" });
};

describe("the command box", () => {
  it("tells the model what to answer, since nothing else does", async () => {
    await parse({ action: "email_delegation_list", params: { user: ann }, confidence: 0.9, explanation: "x" });
    const [{ prompt, config, model }] = asked;
    assert.equal(config.responseSchema, undefined);
    for (const field of ["action", "params", "confidence", "explanation"]) assert.ok(prompt.includes(`"${field}":`), field);
    assert.match(prompt, /one JSON object/);
    assert.equal(model, "gemini-3.6-flash");
  });

  it("fills in what the model left out with the cautious reading", async () => {
    const { body } = await parse({ action: "email_delegation_list", params: { user: ann, note: null, tags: ["a"] } });
    assert.equal(body.success, true, body.error);
    assert.deepEqual(body.data.params, { user: ann });
    assert.deepEqual([body.data.confidence, body.data.explanation, body.data.validParams], [0, "", true]);
    const odd = await parse({ action: "email_delegation_list", params: "ann", confidence: "very", explanation: 7 });
    assert.deepEqual([odd.body.data.confidence, odd.body.data.validParams], [0, false]);
  });

  it("says who is outside the organisation, and only about who gets access", async () => {
    const add = (member: string) =>
      parse({ action: "group_member_add", params: { group: "team@example.com", member }, confidence: 1, explanation: "" });
    assert.equal((await add("partner@other.example")).body.data.external, "partner@other.example");
    assert.equal((await add(ann)).body.data.external, null);
    const list = await parse({ action: "group_members_list", params: { group: "team@other.example" }, confidence: 1 });
    assert.equal(list.body.data.external, null);
  });

  it("puts a failure in words the operator can act on", async () => {
    assert.match((await parse("I can't do that")).body.error, /could not be understood/);
    for (const [status, message, said] of [
      [404, "models/gemini-3.6-flash is not found for API version v1beta", /no longer offers the Gemini model "gemini-3\.6-flash"\. Set GEMINI_MODEL/],
      [400, "API key not valid. Please pass a valid API key.", /did not accept the Gemini API key.*Tenants page/],
    ] as const) {
      answer = refuses(status, message);
      const res = await send(parseCommand, { command: "x" });
      assert.match(res.body.error, said);
      assert.equal(res.status, 502);
    }
  });
});

describe("the two reports", () => {
  it("are an error when there is nothing in them", async () => {
    answer = says("", "SAFETY");
    for (const [route, body] of [[audit, { user: ann }], [digest, {}]] as const) {
      const res = await send(route, body);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /content filter/);
    }
  });

  it("say when they stop part-way", async () => {
    for (const [reason, cut] of [["STOP", false], ["MAX_TOKENS", true]] as const) {
      answer = says("## Findings", reason);
      assert.equal((await send(audit, { user: ann })).body.data.cutShort, cut);
      assert.equal((await send(digest, {})).body.data.cutShort, cut);
    }
  });

  it("say which lists were cut for the model", async () => {
    answer = says("fine");
    google.reset(
      workspace({ "/labels": { labels: many(250, (i) => ({ id: `L${i}`, name: `Label ${i}` })) } })
    );
    const { body } = await send(audit, { user: ann });
    assert.deepEqual(body.data.truncated, ["Mailbox labels"]);
    assert.ok(asked[0].prompt.includes("Label 199") && !asked[0].prompt.includes("Label 200"));
    google.reset(workspace({ "/labels": { labels: many(200, (i) => ({ id: `L${i}`, name: `Label ${i}` })) } }));
    assert.deepEqual((await send(audit, { user: ann })).body.data.truncated, []);
  });
});
