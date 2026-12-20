import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropicErrorBody, describeNetworkError } from "../../src/networkError.js";

function fetchFailed(code: string, extra: object = {}): Error {
  return Object.assign(new TypeError("fetch failed"), { cause: { code, ...extra } });
}

test("a DNS failure is described with the host and the reason", () => {
  assert.equal(
    describeNetworkError(fetchFailed("ENOTFOUND", { hostname: "api.anthropic.com" })),
    "could not reach api.anthropic.com: DNS lookup failed (ENOTFOUND)"
  );
  assert.match(describeNetworkError(fetchFailed("ECONNREFUSED", { address: "127.0.0.1" }))!, /127\.0\.0\.1: connection refused/);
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

