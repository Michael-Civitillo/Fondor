/**
 * The in-process rate limiter.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { clearRateLimit, clientKey, rateLimit, reserveAttempt, resetRateLimits } from "./rate-limit";

const MINUTE = 60_000;

beforeEach(() => {
  resetRateLimits();
  mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
});
afterEach(() => mock.timers.reset());

describe("rateLimit", () => {
  it("allows up to the limit in a window, then refuses with a wait", () => {
    for (let i = 0; i < 5; i++) assert.equal(rateLimit("k", 5, 15 * MINUTE).allowed, true);
    const refused = rateLimit("k", 5, 15 * MINUTE);
    assert.equal(refused.allowed, false);
    assert.equal(refused.retryAfter, 15 * 60);
  });

  it("allows again once the window has passed", () => {
    for (let i = 0; i < 5; i++) rateLimit("k", 5, 15 * MINUTE);
    mock.timers.tick(15 * MINUTE + 1);
    assert.equal(rateLimit("k", 5, 15 * MINUTE).allowed, true);
  });

  it("ages each key by its own window, so a short-window caller can't reset a long one", () => {
    for (let i = 0; i < 5; i++) rateLimit("login:anon", 5, 15 * MINUTE);
    mock.timers.tick(MINUTE + 1);
    // An unrelated check with a one-minute window sweeps the table.
    rateLimit("sso-discover:anon", 10, MINUTE);
    assert.equal(rateLimit("login:anon", 5, 15 * MINUTE).allowed, false);
  });

  it("forgets a key when cleared", () => {
    for (let i = 0; i < 5; i++) rateLimit("k", 5, MINUTE);
    clearRateLimit("k");
    assert.equal(rateLimit("k", 5, MINUTE).allowed, true);
  });
});

describe("reserveAttempt", () => {
  it("counts the attempt at once, so a burst can't all pass before any is counted", () => {
    const results = Array.from({ length: 100 }, () => reserveAttempt("login:anon", 5, 15 * MINUTE));
    assert.equal(results.filter((r) => r.allowed).length, 5);
  });
});

describe("clientKey", () => {
  const key = (headers: Record<string, string>) => clientKey(new Request("http://localhost/", { headers }));

  it("believes no header unless the operator says a proxy sets them", () => {
    assert.equal(key({ "x-forwarded-for": "192.0.2.1", "cf-connecting-ip": "192.0.2.2" }), "anon");
  });

  it("takes the address the proxy added, whatever the caller claims to be", () => {
    process.env.TRUSTED_PROXY = "true";
    try {
      const seen = new Set<string>();
      for (let i = 0; i < 50; i++) {
        seen.add(
          key({ "cf-connecting-ip": `198.51.100.${i}`, "x-forwarded-for": `203.0.113.${i}, 192.0.2.7`, "x-real-ip": `198.51.100.${i}` })
        );
      }
      assert.deepEqual([...seen], ["192.0.2.7"]);
      assert.equal(key({ "x-forwarded-for": "192.0.2.7:51234" }), "192.0.2.7");
      assert.equal(key({ "x-real-ip": "192.0.2.9" }), "192.0.2.9");
      assert.equal(key({}), "anon");
    } finally {
      delete process.env.TRUSTED_PROXY;
    }
  });

  it("counts everybody on one IPv6 line together", () => {
    process.env.TRUSTED_PROXY = "true";
    try {
      const of = (address: string) => key({ "x-forwarded-for": address });
      assert.equal(of("2001:db8:1:2::1"), of("2001:DB8:1:2:ffff:abcd:0:9"));
      assert.equal(of("[2001:db8:1:2::1]:443"), of("2001:db8:1:2::1"));
      assert.notEqual(of("2001:db8:1:2::1"), of("2001:db8:1:3::1"));
      assert.equal(of("2001:db8::1"), "2001:db8:0:0::/64");
      assert.equal(of("::ffff:192.0.2.7"), "192.0.2.7");
      assert.equal(of("::1"), "0:0:0:0::/64");
    } finally {
      delete process.env.TRUSTED_PROXY;
    }
  });
});
