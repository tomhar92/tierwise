import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// End to end: the program is compiled and started as a separate process, exactly
// as `npx tierwise` would, then spoken to over real HTTP. Both the classifier (the
// TypeSafe client's own wire format) and Anthropic are fakes on 127.0.0.1, so
// nothing leaves the machine and no key is needed. This is the only place the
// command dispatch, the config file, the compiled output and the real classifier
// client are exercised together.

const repo = fileURLToPath(new URL("../..", import.meta.url));
let cli = "";

before(
  () => {
    mkdirSync(join(repo, "node_modules", ".cache"), { recursive: true });
    const outDir = mkdtempSync(join(repo, "node_modules", ".cache", "tierwise-e2e-"));
    execFileSync(process.execPath, [join(repo, "node_modules", "typescript", "bin", "tsc"), "-p", join(repo, "tsconfig.json"), "--outDir", outDir], {
      cwd: repo,
      stdio: "pipe",
    });
    cli = join(outDir, "bin", "router.js");
  },
  { timeout: 120_000 }
);

after(() => {
  if (cli) rmSync(join(cli, "..", ".."), { recursive: true, force: true });
});

function listen(server: Server): Promise<string> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`))
  );
}

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

interface Fakes {
  upstreamUrl: string;
  classifierUrl: string;
  upstreamSeen: { path: string; body: any }[];
  classifierSeen: { path: string; auth: string | undefined; body: any }[];
  answer: { tier: "haiku" | "sonnet" | "opus" | "fable"; confidence: number };
  close: () => void;
}

// What Anthropic would send back, with usage so the router has a prefix to price.
const UPSTREAM_REPLY = {
  type: "message",
  content: [{ type: "text", text: "done" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 50, output_tokens: 20, cache_creation_input_tokens: 4000, cache_read_input_tokens: 0 },
};

async function startFakes(): Promise<Fakes> {
  const upstreamSeen: Fakes["upstreamSeen"] = [];
  const classifierSeen: Fakes["classifierSeen"] = [];
  const state = { answer: { tier: "haiku" as const, confidence: 0.97 } } as Pick<Fakes, "answer">;
  const upstream = createServer(async (req, res) => {
    const raw = await readBody(req);
    upstreamSeen.push({ path: req.url ?? "", body: raw ? JSON.parse(raw) : null });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(UPSTREAM_REPLY));
  });
  const classifier = createServer(async (req, res) => {
    const raw = await readBody(req);
    classifierSeen.push({ path: req.url ?? "", auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
    const { tier, confidence } = state.answer;
    const rest = (1 - confidence) / 3;
    const probabilities = Object.fromEntries(["haiku", "sonnet", "opus", "fable"].map((t) => [t, t === tier ? confidence : rest]));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "fake-jev", answers: { tier: { type: "choice", choice: tier, confidence, probabilities } }, usage: { input_tokens: 120, output_tokens: 6 } }));
  });
  const [upstreamUrl, classifierUrl] = [await listen(upstream), await listen(classifier)];
  return {
    upstreamUrl,
    classifierUrl,
    upstreamSeen,
    classifierSeen,
    get answer() {
      return state.answer;
    },
    set answer(value) {
      state.answer = value;
    },
    close: () => {
      upstream.close();
      classifier.close();
    },
  } as Fakes;
}

function scratch(): { dir: string; ledger: string; config: string } {
  const dir = mkdtempSync(join(tmpdir(), "tierwise-e2e-"));
  return { dir, ledger: join(dir, "ledger.jsonl"), config: join(dir, "config.json") };
}

/** A clean environment: nothing from the developer's shell or home can leak in. */
function cleanEnv(extra: Record<string, string>, dir: string): NodeJS.ProcessEnv {
  // NODE_OPTIONS carries the runner's guard against real network connections into the program.
  const guard = process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {};
  return { PATH: process.env.PATH ?? "", HOME: dir, TIERWISE_CONFIG: join(dir, "config.json"), ...guard, ...extra };
}

function run(args: string[], env: NodeJS.ProcessEnv) {
  const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 30_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

interface Serving {
  port: number;
  output: () => string;
  stop: () => Promise<void>;
}

/** Starts `tierwise serve` and waits until it says where it is listening. */
function serve(env: NodeJS.ProcessEnv): Promise<Serving> {
  const child: ChildProcess = spawn(process.execPath, [cli, "serve"], { env: { ...env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  return new Promise<Serving>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve never said it was listening:\n${output}`)), 20_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve({
          port: Number(match[1]),
          output: () => output,
          stop: async () => {
            child.kill("SIGTERM");
            await exited;
          },
        });
      }
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`serve exited early (${code}):\n${output}`));
    });
  });
}

async function post(port: number, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "client-key" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

/**
 * The router writes a turn's ledger line just after it has finished sending the
 * reply, and it runs in another process, so a client can have the whole reply
 * before the line exists. Wait for the line; never read the file straight away
 * and never sleep a fixed time.
 */
async function ledgerLines(path: string, count: number): Promise<any[]> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)) : [];
    if (lines.length >= count || Date.now() > deadline) return lines;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const tools = [{ name: "Read", description: "read a file", input_schema: { type: "object", properties: {} } }];
const firstTurn = [{ role: "user", content: [{ type: "text", text: "rename the variable tmp to buffer in parse.py" }] }];

test("a request goes through the real program: classifier over HTTP, model moved, reply relayed, ledger written", async () => {
  const fakes = await startFakes();
  const s = scratch();
  const server = await serve(
    cleanEnv(
      {
        TYPESAFE_API_KEY: "test-key",
        TYPESAFE_BASE_URL: fakes.classifierUrl,
        ROUTER_UPSTREAM: fakes.upstreamUrl,
        ROUTER_LEDGER_PATH: s.ledger,
        ROUTER_MAX_TIER: "opus",
      },
      s.dir
    )
  );
  try {
    // Turn one: the classifier says "trivial", and a new conversation may switch freely.
    const first = await post(server.port, { model: "claude-sonnet-5-5", max_tokens: 1000, tools, messages: firstTurn });
    assert.equal(first.status, 200);
    assert.equal(first.json.content[0].text, "done");
    assert.equal(fakes.upstreamSeen.length, 1);
    assert.equal(fakes.upstreamSeen[0].path, "/v1/messages");
    assert.equal(fakes.upstreamSeen[0].body.model, "claude-haiku-5-5", "the request was moved down to the cheap model");

    // The classifier received what the real client sends: a bearer key, and the user's words.
    assert.equal(fakes.classifierSeen.length, 1);
    assert.equal(fakes.classifierSeen[0].path, "/v1/systemone");
    assert.equal(fakes.classifierSeen[0].auth, "Bearer test-key");
    assert.equal(fakes.classifierSeen[0].body.state.latestUserMessage, "rename the variable tmp to buffer in parse.py");
    assert.ok(fakes.classifierSeen[0].body.questions.tier, "it asks the tier question");

    // Turn two continues the conversation with something hard, and the classifier is sure.
    fakes.answer = { tier: "opus", confidence: 0.96 };
    const history = [
      ...firstTurn,
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "user", content: [{ type: "text", text: "design a way to migrate the whole ledger format with no downtime" }] },
    ];
    const second = await post(server.port, { model: "claude-sonnet-5-5", max_tokens: 1000, tools, messages: history });
    assert.equal(second.status, 200);
    assert.equal(fakes.upstreamSeen[1].body.model, "claude-opus-5-5", "a very sure upgrade runs on this turn");
    assert.equal(second.json.content.length, 2, "the reply carries a router note");
    assert.match(second.json.content[1].text, /moved this conversation to opus from haiku/);

    // The ledger holds one line per turn, with the real decisions.
    const lines = await ledgerLines(s.ledger, 2);
    assert.deepEqual(lines.map((l) => l.decision), ["downgraded-on-reset", "upgraded"]);
    assert.deepEqual(lines.map((l) => l.actualModel), ["claude-haiku-5-5", "claude-opus-5-5"]);
    assert.equal(lines[1].note, "shown");

    // And the report command reads that same file.
    const report = run(["report", s.ledger], cleanEnv({}, s.dir));
    assert.equal(report.status, 0);
    assert.match(report.stdout, /Turns: 2/);
    assert.match(report.stdout, /downgraded: 1/);
    assert.match(report.stdout, /upgraded: 1/);

    // Starting fresh archives the ledger instead of deleting it.
    const reset = run(["reset", s.ledger], cleanEnv({}, s.dir));
    assert.equal(reset.status, 0);
    assert.equal(existsSync(s.ledger), false);
    assert.ok(readdirSync(s.dir).some((f) => /^ledger-.+\.jsonl$/.test(f)), "an archive was written next to it");
  } finally {
    await server.stop();
    fakes.close();
  }
});

test("serve says where requests are going when that is not Anthropic, and warns about credentials for a stranger", async () => {
  const s = scratch();
  const base = { TYPESAFE_API_KEY: "test-key", ROUTER_MAX_TIER: "opus", ROUTER_LEDGER_PATH: s.ledger };

  const local = await serve(cleanEnv({ ...base, ROUTER_UPSTREAM: "http://127.0.0.1:9" }, s.dir));
  try {
    assert.match(local.output(), /sending requests to http:\/\/127\.0\.0\.1:9 .*not api\.anthropic\.com/);
    assert.doesNotMatch(local.output(), /credentials/);
  } finally {
    await local.stop();
  }

  const remote = await serve(cleanEnv({ ...base, ROUTER_UPSTREAM: "https://gateway.example.com/some/path?token=secret" }, s.dir));
  try {
    assert.match(remote.output(), /your Anthropic credentials and conversations to https:\/\/gateway\.example\.com/);
    assert.doesNotMatch(remote.output(), /secret|some\/path/, "only the origin is shown, never a path or query");
  } finally {
    await remote.stop();
  }
});

test("the program itself is kept off the real network: a request to a host that is not this machine is refused", async () => {
  // The guard is loaded through NODE_OPTIONS by the test runner. A program started
  // with an environment that dropped it would be free to reach a real service.
  assert.match(process.env.NODE_OPTIONS ?? "", /no-network\.mjs/, "run the tests with `npm test`, which turns the guard on");
  const fakes = await startFakes();
  const s = scratch();
  const server = await serve(
    cleanEnv(
      { TYPESAFE_API_KEY: "test-key", TYPESAFE_BASE_URL: fakes.classifierUrl, ROUTER_UPSTREAM: "http://upstream.invalid:8080", ROUTER_LEDGER_PATH: s.ledger, ROUTER_MAX_TIER: "opus" },
      s.dir
    )
  );
  try {
    const reply = await post(server.port, { model: "claude-sonnet-5-5", max_tokens: 1000, tools, messages: firstTurn });
    assert.notEqual(reply.status, 200);
    assert.match(JSON.stringify(reply.json) + server.output(), /tests may only connect to this machine/);
  } finally {
    await server.stop();
    fakes.close();
  }
});

test("a malformed upstream or a missing key stops serve with a reason", () => {
  const s = scratch();
  for (const bad of ["not a url", "ftp://files.example.com", "gateway.example.com"]) {
    const result = run(["serve"], cleanEnv({ TYPESAFE_API_KEY: "k", ROUTER_MAX_TIER: "opus", ROUTER_UPSTREAM: bad }, s.dir));
    assert.equal(result.status, 1, bad);
    assert.match(result.stderr, /ROUTER_UPSTREAM is not a valid http\(s\) URL/, bad);
  }
  const noKey = run(["serve"], cleanEnv({ ROUTER_MAX_TIER: "opus" }, s.dir));
  assert.equal(noKey.status, 1);
  assert.match(noKey.stderr, /tierwise config set TYPESAFE_API_KEY/);
});

test("the config command round-trips through the real program and a stored key is used", async () => {
  const fakes = await startFakes();
  const s = scratch();
  try {
    const env = cleanEnv({}, s.dir);
    assert.equal(run(["config", "path"], env).stdout.trim(), s.config);
    assert.equal(run(["config", "set", "TYPESAFE_API_KEY", "stored-secret-1234"], env).status, 0);
    assert.equal(run(["config", "set", "TYPESAFE_BASE_URL", fakes.classifierUrl], env).status, 0);
    assert.equal(run(["config", "set", "ROUTER_UPSTREAM", fakes.upstreamUrl], env).status, 0);
    const listing = run(["config", "list"], env).stdout;
    assert.match(listing, /TYPESAFE_API_KEY\s+sto…1234\s+file/, "the key is masked");
    assert.doesNotMatch(listing, /stored-secret/);
    assert.equal(run(["config", "set", "ROUTER_MAX_TIER", "gpt"], env).status, 1, "a bad value is refused");

    // Nothing is exported: serve gets its settings only from the file.
    const server = await serve({ ...env, ROUTER_LEDGER_PATH: s.ledger, ROUTER_MAX_TIER: "opus" });
    try {
      const reply = await post(server.port, { model: "claude-sonnet-5-5", max_tokens: 100, tools, messages: firstTurn });
      assert.equal(reply.status, 200);
      assert.equal(fakes.classifierSeen[0].auth, "Bearer stored-secret-1234", "the stored key reached the classifier");
      assert.equal(fakes.upstreamSeen.length, 1, "and the stored upstream received the request");
    } finally {
      await server.stop();
    }

    assert.equal(run(["config", "unset", "TYPESAFE_API_KEY"], env).status, 0);
    assert.doesNotMatch(run(["config", "list"], env).stdout, /sto…1234/);
  } finally {
    fakes.close();
  }
});

test("the command dispatch: help, unknown commands, status, and run passing the child's exit code through", () => {
  const s = scratch();
  const env = cleanEnv({ TYPESAFE_API_KEY: "k", ROUTER_MAX_TIER: "opus" }, s.dir);

  const help = run(["--help"], env);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /tierwise - cache-aware model tier router/);
  assert.match(help.stdout, /tierwise config set\|get\|unset\|list\|path/);

  const unknown = run(["frobnicate"], env);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /tierwise - cache-aware model tier router/);

  assert.match(run(["status"], env).stdout, /waiting for the first turn/);

  const child = run(["run", "--", process.execPath, "-e", "process.exit(5)"], env);
  assert.equal(child.status, 5);

  const reportHelp = run(["report", "--help"], env);
  assert.equal(reportHelp.status, 0);
  assert.match(reportHelp.stdout, /Usage: tierwise-report/);
});
