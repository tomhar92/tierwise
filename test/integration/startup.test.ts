import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../../bin/router.js";

test("run points the child at a live proxy and returns its exit code", async () => {
  // The probe sends a request the router rejects by itself (malformed JSON),
  // so nothing is forwarded to the real API, and only a router answers with
  // this exact error: something else listening on the port would not.
  const probe = `
    const url = process.env.ANTHROPIC_BASE_URL;
    if (!/^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(url)) process.exit(2);
    fetch(url + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" })
      .then(async (r) => process.exit(r.status === 400 && (await r.json()).error === "invalid_request_body" ? 0 : 4),
            () => process.exit(3));
  `;
  assert.equal(await run([process.execPath, "-e", probe]), 0);
});

