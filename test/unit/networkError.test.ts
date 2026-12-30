import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropicErrorBody, describeNetworkError } from "../../src/networkError.js";

function fetchFailed(code: string, extra: object = {}): Error {
  return Object.assign(new TypeError("fetch failed"), { cause: { code, ...extra } });
}

test("a DNS failure is described with the host and the reason", () => {
  assert.equal(
    describeNetworkError(fetchFailed("ENOTFOUND", { hostname: "api.anthropic.com" })),
    "could not reach api.anthropic.com: DNS lookup failed (ENOTFOUND); check your internet connection, and the host name if you set one"
  );
  assert.match(describeNetworkError(fetchFailed("ECONNREFUSED", { address: "127.0.0.1" }))!, /127\.0\.0\.1: connection refused/);
});

test("every kind of failure says what to check", () => {
  for (const [code, hint] of [["ECONNREFUSED", /check the address and port/], ["ECONNRESET", /temporary/], ["ETIMEDOUT", /internet connection/], ["ENETUNREACH", /internet connection/], ["EHOSTUNREACH", /internet connection/], ["EAI_AGAIN", /internet connection/]] as const) {
    assert.match(describeNetworkError(fetchFailed(code, { hostname: "h.example" }))!, hint, code);
  }
});

test("the reason is found however deep an SDK wraps it", () => {
  const system = Object.assign(new Error("x"), { code: "ENOTFOUND", hostname: "api.typesafe.ai" });
  const twoDeep = { cause: { cause: system } };
  assert.match(describeNetworkError(twoDeep)!, /could not reach api\.typesafe\.ai/);
  const tooDeep = { cause: { cause: { cause: { cause: { cause: system } } } } };
  assert.equal(describeNetworkError(tooDeep), undefined, "a chain this long is not chased forever");
});

test("a port that fetch refuses is explained as an address problem", () => {
  const message = describeNetworkError({ cause: new Error("bad port") })!;
  assert.match(message, /port that Node refuses/);
  assert.match(message, /ROUTER_UPSTREAM/);
});

test("anything that is not a network failure keeps its stack trace", () => {
  assert.equal(describeNetworkError(new Error("boom")), undefined);
  assert.equal(describeNetworkError(fetchFailed("ERR_SOMETHING_ELSE")), undefined);
  assert.equal(describeNetworkError(null), undefined);
});

test("the client error has Anthropic's shape", () => {
  const body = JSON.parse(anthropicErrorBody("could not reach x"));
  assert.deepEqual(body, { type: "error", error: { type: "api_error", message: "tierwise: could not reach x" } });
});

