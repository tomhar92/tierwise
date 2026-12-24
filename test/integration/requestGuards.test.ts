import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxyServer } from "../../src/server.js";

// What the router refuses, and exactly where the line is drawn. Each case is a
// request over real HTTP, so the headers and the way the body arrives are
// exactly what the test says. "Allowed" means the request reached the upstream.

interface Seen {
  method: string;
  url: string;
  body: string;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

async function fixture(options: { maxBodyBytes?: number } = {}) {
  const seen: Seen[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "message", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const upstreamPort = await listen(upstream);
  const ledgerPath = join(mkdtempSync(join(tmpdir(), "guards-")), "ledger.jsonl");
  // No classifier: a request that is let through is forwarded as it came.
  const router = createProxyServer({ upstream: `http://127.0.0.1:${upstreamPort}`, ledgerPath, classify: async () => null, ...options });
  const port = await listen(router);
  return { port, seen, close: () => { router.close(); upstream.close(); } };
}

interface Reply {
  status: number;
  text: string;
  connection: string | undefined;
}

/** One request with exactly these headers, sending the body in the given pieces. */
function send(port: number, spec: { method?: string; path?: string; headers?: Record<string, string>; pieces?: string[] }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = httpRequest({ host: "127.0.0.1", port, method: spec.method ?? "POST", path: spec.path ?? "/v1/messages", headers: spec.headers ?? {} }, (res) => {
      answered = true;
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8"), connection: res.headers.connection }));
      res.on("error", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8"), connection: res.headers.connection }));
    });
    // The router may answer and drop the connection while a long body is still going out.
    req.on("error", (err) => (answered ? undefined : reject(err)));
    for (const piece of spec.pieces ?? []) req.write(piece);
    req.end();
  });
}

const JSON_HEADERS = { "content-type": "application/json" };
const validBody = (extra: Record<string, unknown> = {}) => JSON.stringify({ model: "claude-sonnet-5-5", tools: [{ name: "Read" }], messages: [{ role: "user", content: "hi" }], ...extra });

/** A valid request body of exactly `bytes` bytes. */
function bodyOfSize(bytes: number): string {
  const base = validBody({ pad: "" });
  const padding = bytes - Buffer.byteLength(base);
  assert.ok(padding >= 0, `${bytes} is too small for a valid body (${Buffer.byteLength(base)})`);
  const body = validBody({ pad: "x".repeat(padding) });
  assert.equal(Buffer.byteLength(body), bytes);
  return body;
}

async function withEnv<T>(name: string, value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

test("a request with browser provenance is refused before anything is forwarded, whichever header shows it", async () => {
  const f = await fixture();
  try {
    const refused: Record<string, string>[] = [
      { origin: "https://evil.example" },
      { origin: "null" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "same-origin" },
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    ];
    for (const extra of refused) {
      for (const [method, path, pieces] of [["POST", "/v1/messages", [validBody()]], ["GET", "/v1/models", []]] as const) {
        const reply = await send(f.port, { method, path, headers: { ...JSON_HEADERS, ...extra }, pieces: [...pieces] });
        const label = `${method} ${path} with ${JSON.stringify(extra)}`;
        assert.equal(reply.status, 403, label);
        const refusal = JSON.parse(reply.text).error;
        assert.equal(refusal.type, "permission_error", label);
        assert.match(refusal.message, /^tierwise: refused a request that came from a web page/, label);
      }
    }
    assert.deepEqual(f.seen, [], "nothing was forwarded");
  } finally {
    f.close();
  }
});

test("a request with no browser provenance is let through, including a Sec-Fetch-Site of none", async () => {
  const f = await fixture();
  try {
    for (const extra of [{}, { "sec-fetch-site": "none" }] as Record<string, string>[]) {
      const before = f.seen.length;
      const reply = await send(f.port, { headers: { ...JSON_HEADERS, ...extra }, pieces: [validBody()] });
      assert.equal(reply.status, 200, JSON.stringify(extra));
      assert.equal(f.seen.length, before + 1, JSON.stringify(extra));
    }
  } finally {
    f.close();
  }
});

test("only a POST to /v1/messages is routed: the JSON requirement applies there and nowhere else", async () => {
  const f = await fixture();
  try {
    const notJson = { "content-type": "text/plain" };
    // Routed, with or without a query string: refused when the type is wrong.
    for (const path of ["/v1/messages", "/v1/messages?beta=true"]) {
      const reply = await send(f.port, { path, headers: notJson, pieces: [validBody()] });
      assert.equal(reply.status, 415, path);
      assert.equal(JSON.parse(reply.text).error.type, "invalid_request_error", path);
      assert.match(JSON.parse(reply.text).error.message, /content type application\/json/, path);
    }
    // Not routed: passed straight through, whatever it is.
    for (const [method, path] of [["GET", "/v1/messages"], ["POST", "/v1/messages/count_tokens"], ["POST", "/v1/other"], ["PUT", "/v1/messages"]] as const) {
      const before = f.seen.length;
      const reply = await send(f.port, { method, path, headers: notJson, pieces: method === "GET" ? [] : [validBody()] });
      assert.equal(reply.status, 200, `${method} ${path}`);
      assert.equal(f.seen.length, before + 1, `${method} ${path} reached the upstream`);
      assert.equal(f.seen.at(-1)!.url, path);
    }
  } finally {
    f.close();
  }
});

test("the routed endpoint accepts any spelling of application/json and refuses everything else, including no type at all", async () => {
  const f = await fixture();
  try {
    for (const type of ["application/json", "Application/JSON", "application/json; charset=utf-8"]) {
      const before = f.seen.length;
      const reply = await send(f.port, { headers: { "content-type": type }, pieces: [validBody()] });
      assert.equal(reply.status, 200, type);
      assert.equal(f.seen.length, before + 1, type);
    }
    const refusedHeaders: Record<string, string>[] = [{}, { "content-type": "text/plain" }, { "content-type": "application/x-www-form-urlencoded" }, { "content-type": "multipart/form-data; boundary=x" }];
    for (const headers of refusedHeaders) {
      const reply = await send(f.port, { headers, pieces: [validBody()] });
      assert.equal(reply.status, 415, JSON.stringify(headers));
    }
  } finally {
    f.close();
  }
});

test("a body is refused one byte past the cap and accepted at exactly the cap", async () => {
  const cap = 2048;
  const f = await fixture({ maxBodyBytes: cap });
  try {
    const exactly = await send(f.port, { headers: JSON_HEADERS, pieces: [bodyOfSize(cap)] });
    assert.equal(exactly.status, 200, "exactly at the cap");
    assert.equal(f.seen.length, 1);

    const over = await send(f.port, { headers: JSON_HEADERS, pieces: [bodyOfSize(cap + 1)] });
    assert.equal(over.status, 413, "one byte over");
    assert.equal(JSON.parse(over.text).error.type, "request_too_large");
    assert.match(JSON.parse(over.text).error.message, new RegExp(`larger than the ${cap}-byte limit.*ROUTER_MAX_BODY_BYTES`));
    assert.equal(over.connection, "close", "the connection is not kept after refusing");
    assert.equal(f.seen.length, 1, "the oversized body was not forwarded");
  } finally {
    f.close();
  }
});

test("the cap counts the whole body, however many pieces it arrives in", async () => {
  const cap = 1000;
  const f = await fixture({ maxBodyBytes: cap });
  try {
    const body = bodyOfSize(cap + 200);
    const pieces = body.match(/[\s\S]{1,100}/g) ?? [];
    assert.ok(pieces.length >= 10 && pieces.every((p) => p.length <= 100), "the body is sent in many small pieces");
    const reply = await send(f.port, { headers: JSON_HEADERS, pieces });
    assert.equal(reply.status, 413);
    assert.equal(f.seen.length, 0);
    const underPieces = bodyOfSize(cap).match(/[\s\S]{1,100}/g) ?? [];
    assert.equal((await send(f.port, { headers: JSON_HEADERS, pieces: underPieces })).status, 200, "the same pieces within the cap are fine");
  } finally {
    f.close();
  }
});

test("a cap that is not a positive finite number falls back to the large default, never to a cap of nothing", async () => {
  const body = bodyOfSize(4096);
  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const f = await fixture({ maxBodyBytes: bad });
    try {
      assert.equal((await send(f.port, { headers: JSON_HEADERS, pieces: [body] })).status, 200, `option ${bad}`);
    } finally {
      f.close();
    }
  }
  for (const bad of ["", " ", "abc", "-1", "0", "Infinity", "NaN"]) {
    await withEnv("ROUTER_MAX_BODY_BYTES", bad, async () => {
      const f = await fixture();
      try {
        assert.equal((await send(f.port, { headers: JSON_HEADERS, pieces: [body] })).status, 200, `env ${JSON.stringify(bad)}`);
      } finally {
        f.close();
      }
    });
  }
});

test("the smallest cap, one byte, is a real cap, from the option or from the environment", async () => {
  const body = validBody();
  const option = await fixture({ maxBodyBytes: 1 });
  try {
    assert.equal((await send(option.port, { headers: JSON_HEADERS, pieces: [body] })).status, 413);
  } finally {
    option.close();
  }
  await withEnv("ROUTER_MAX_BODY_BYTES", "1", async () => {
    const f = await fixture();
    try {
      assert.equal((await send(f.port, { headers: JSON_HEADERS, pieces: [body] })).status, 413);
    } finally {
      f.close();
    }
  });
});

test("a cap from the environment applies, and an explicit option wins over it", async () => {
  const body = bodyOfSize(3000);
  await withEnv("ROUTER_MAX_BODY_BYTES", "2999", async () => {
    const fromEnv = await fixture();
    try {
      assert.equal((await send(fromEnv.port, { headers: JSON_HEADERS, pieces: [body] })).status, 413, "env cap of 2999 refuses 3000");
    } finally {
      fromEnv.close();
    }
    const option = await fixture({ maxBodyBytes: 3000 });
    try {
      assert.equal((await send(option.port, { headers: JSON_HEADERS, pieces: [body] })).status, 200, "the option's 3000 allows it");
    } finally {
      option.close();
    }
  });
  await withEnv("ROUTER_MAX_BODY_BYTES", "3000", async () => {
    const f = await fixture();
    try {
      assert.equal((await send(f.port, { headers: JSON_HEADERS, pieces: [body] })).status, 200, "env cap of exactly 3000 allows 3000");
    } finally {
      f.close();
    }
  });
});

test("a body that is not a JSON object is refused with a clean 400 and never forwarded", async () => {
  const f = await fixture();
  try {
    for (const body of ["", "{not json", "null", "true", "42", '"foo"', "[]", "[1,2]", '[{"model":"x"}]']) {
      const reply = await send(f.port, { headers: JSON_HEADERS, pieces: [body] });
      assert.equal(reply.status, 400, JSON.stringify(body));
      assert.equal(JSON.parse(reply.text).error.type, "invalid_request_error", JSON.stringify(body));
      assert.match(JSON.parse(reply.text).error.message, /^tierwise: the request body is not a JSON object/, JSON.stringify(body));
    }
    assert.equal(f.seen.length, 0, "nothing was forwarded");
    // An object, even an empty one, is a request body: it is the upstream's to judge.
    const empty = await send(f.port, { headers: JSON_HEADERS, pieces: ["{}"] });
    assert.notEqual(empty.status, 400);
    assert.equal(f.seen.length, 1);
    assert.equal(f.seen[0].body, "{}");
  } finally {
    f.close();
  }
});
