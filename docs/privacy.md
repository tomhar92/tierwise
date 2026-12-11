# Privacy: what tierwise sees, sends and keeps

tierwise is a local proxy. Claude Code talks to it on your machine, and it
talks onward to Anthropic and to the classifier. This page says exactly what
passes through, what is stored, and what never leaves. If something here stops
being true, that is a bug: please report it (see `SECURITY.md`).

## What passes through the proxy

- **Every request Claude Code makes** goes to the proxy first, so it sees the
  whole conversation in transit: prompts, replies, tool calls, tool results and
  the file contents Claude Code has read into the session.
- **Anthropic.** Each request is forwarded to `https://api.anthropic.com` (or
  the host in your upstream setting) with your own credentials, which the proxy
  passes through and never stores. The router may change the `model` field, and
  for a move to Haiku 4.5 reshape a few request fields (see the README).
  Responses are relayed back; the router can add one text block (a "router
  note") to a reply that ends normally.
- **Anything that is not `/v1/messages`** (for example token counting) is
  forwarded to Anthropic unmodified and is not logged.

## What is sent to the classifier

Each time a new user message arrives, the **last six messages** of the
conversation are sent to the classifier backend, TypeSafe's hosted API by
default, or whatever `TYPESAFE_BASE_URL` points at. Before sending:

- image blocks are removed;
- each string is cut to 2,000 characters;
- the whole payload is capped at about 24,000 characters;
- router notes the proxy added earlier are removed.

Those caps reduce the exposure; they do not remove it. Tool results and file
contents inside those six messages can be sent. If that is not acceptable for a
codebase, do not route that session through tierwise, or point
`TYPESAFE_BASE_URL` at a model running on your own machine, in which case
nothing about the classification leaves it.

Tool-result continuations (the steps of one agent loop) and Claude Code's own
side calls are not classified and send nothing.

## What is written to disk

| What | Where | Contains | Does not contain |
| --- | --- | --- | --- |
| Ledger | `./router-ledger.jsonl`, or `ROUTER_LEDGER_PATH` | One JSON line per request: time, an in-process conversation counter, the classifier's probabilities, the decision, model and tier, token counts, costs, and short hashes that describe why a conversation was or was not recognised | Prompts, replies, tool results, file contents or credentials |
| Status snapshot | `tierwise-<pid>.json` in the system temp directory, removed when the session ends | Tier, turn count, costs, the pending suggestion | Any message text |
| Config | `~/.tierwise/config.json`, mode `0600` | The settings you stored with `tierwise config set`, including `TYPESAFE_API_KEY` in plain text | Anything else |

The ledger's hashes are four hexadecimal characters of a hash of a message
block, enough to tell whether it changed, not to recover it.

## What is kept in memory

Per conversation (up to the 500 most recently used) the proxy keeps counts,
hashes of messages and the current tier. It does **not** keep the messages. It is
lost when the process exits.

## What does not happen

- No telemetry, analytics or update checks. The only outbound connections are
  the forward to Anthropic and the classifier call.
- No data is sent to anyone else. If you configure a classifier or an upstream
  that is not on your machine, that party receives what is described above.
- The proxy listens on `127.0.0.1` by default and refuses requests that carry a
  browser origin, so a web page you visit cannot use it.

## Your controls

- Keep the classifier local with `TYPESAFE_BASE_URL`.
- Choose where the ledger goes with `ROUTER_LEDGER_PATH`, and clear it with
  `tierwise reset`.
- Remove the stored key with `tierwise config unset TYPESAFE_API_KEY`.
- Bypass the router for a session by running `claude` directly.
