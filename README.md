# tierwise

A local proxy that routes Claude Code turns across model tiers
(`haiku` / `sonnet` / `opus` / `fable`) — but only when the math says it's
actually worth it. The classifier that judges each turn is a pluggable
backend; today that is TypeSafe's Jev `Choice` primitive.

Status: version 0.x. Behaviour and settings can change between releases; the
[changelog](CHANGELOG.md) says when a change spends more or sends more. To see
exactly what the proxy sees, sends and stores, read the
[privacy page](docs/privacy.md). Contributions are welcome
([CONTRIBUTING.md](CONTRIBUTING.md)); security reports go through
[SECURITY.md](SECURITY.md).

## Why this exists, and the catch

Anthropic's prompt cache is scoped per model. Claude Code resends the
full session context every turn; a cache hit bills that context at ~10%
of the input rate. Switching models discards the cache, so the very next
request on the new model reprocesses everything at the cache-*write*
rate. Naive per-message routing usually **loses** money, not saves it,
because that one-time tax outweighs a cheaper tier's per-token discount
unless you stay on it for several turns afterward.

This router is built around that constraint:
- **Downgrades** (to a cheaper tier) only happen automatically when the
  projected savings clear the one-time switch tax within a conservative
  number of turns.
- **Upgrades** (to a pricier tier) are applied at those same reset
  moments, when the classifier is confident enough. Mid-session an upgrade
  runs on the turn that needs it when it is worth the money: the chance the
  current tier is too low, times what a miss costs you beyond its tokens
  (`ROUTER_UPGRADE_MISS_COST_USD`, $0.25), has to outweigh the cost of
  rebuilding the cache and paying the higher tier for a turn that did not need
  it. A big conversation has a dear rebuild, so it needs a surer classifier than
  a small one. It also needs the rebuild to cost no more than
  `ROUTER_UPGRADE_MAX_COST_USD` ($1) and you not to have picked the model
  yourself. Otherwise the turn stays where it is. The status line shows
  `↑ opus suggested` and the ledger records it, and you can run `/model` if you
  agree. Set `ROUTER_UPGRADE_MODE=suggest` to have every mid-session upgrade left
  to you: then the router also appends a note under the model's reply with the
  estimated cost and the `/model` command.
- Both are free to apply immediately at the moments the cache was going
  to be rebuilt anyway (session start, `/clear`, `/compact`).
- Every turn's *real* token usage and cost gets logged, so you can
  measure whether routing actually helped a given session instead of
  trusting a theoretical estimate.

Full design rationale: `docs/superpowers/specs/2026-09-19-typesafe-router-design.md`.

## What leaves your machine

Every turn, the last 6 messages of the conversation (including tool
results and file contents read into the session) are sent to the
classifier backend (TypeSafe's hosted API by default; see "Classifier
backends" below), in addition to the normal Anthropic API traffic.
The payload is bounded: image blocks are omitted, each string is truncated
at 2,000 characters, and the whole payload is capped at roughly 24,000
characters. The caps reduce the exposure, they do not eliminate it - if
that's not acceptable for a given session or codebase, don't point
`ANTHROPIC_BASE_URL` at this proxy for it. The
[privacy page](docs/privacy.md) lists everything the proxy sends, writes and
keeps.

All non-`/v1/messages` traffic (such as `/v1/messages/count_tokens` for
context accounting) is forwarded unmodified and unlogged to Anthropic.

## Classifier backends

The classifier talks to TypeSafe's `/v1/systemone` API through the
official SDK, which reads two environment variables, so any server that
implements the same wire format works without code changes:

```bash
TYPESAFE_BASE_URL=http://localhost:8000 \
TYPESAFE_DEFAULT_MODEL=<model name the server expects> \
tierwise
```

`TYPESAFE_API_KEY` is only required for TypeSafe's hosted API; the router
checks this at startup and prints which endpoint and model it is using.
Open and third-party decision models that advertise a TypeSafe-compatible
`/v1/systemone` endpoint (for example OpenJev, or models served by Ollaya)
are candidates, but **this repo has not tested any of them**.

Things to check before trusting a different backend:

- **Calibration.** The margin thresholds were chosen for Jev's probability
  distributions. A smaller model may be overconfident or flat. Run it
  with a tight `ROUTER_MIN_TIER`/`ROUTER_MAX_TIER` first and read the report.
- **All four tiers come back.** An answer missing any tier's probability
  is treated as no answer (logged as `classifier-unavailable`).
- **Where the payload goes.** The "What leaves your machine" caveats apply
  to hosted backends; a model on `localhost` keeps the payload on your
  machine.

Hosted services that use a different request format (for example
OpenRouter's `/api/alpha/decisions`) are not supported yet and would need
an adapter.

## Setup

Requires Node 24 or newer, the oldest version it is tested on (the proxy itself uses the global `fetch`/`Headers` APIs).

**Supported platforms: macOS and Linux.** Linux is tested on every change, and macOS after every merge to `master`. Windows is not supported:
the launcher starts `claude` with a plain spawn, which finds `claude.exe` but not
the `claude.cmd` that an npm install of Claude Code creates, the status-line
command is quoted for a POSIX shell, and Windows has no `0600` file mode for the
config file. Windows users can run Claude Code and tierwise inside WSL, where the
Linux support applies. Patches that make Windows work, with a way to test them,
are welcome.

```bash
export TYPESAFE_API_KEY=...      # from typesafe.ai
npx tierwise       # runs claude through the router
```

That is the whole setup. Arguments go to claude, so
`npx tierwise --model haiku` works. The launcher starts the
proxy on an ephemeral loopback port, runs `claude` with `ANTHROPIC_BASE_URL`
pointed at it, and shuts the proxy down when claude exits. Your normal
Anthropic auth is passed through untouched. The router refuses to start
without `TYPESAFE_API_KEY` rather than quietly logging
`classifier-unavailable` on every turn.

The launcher caps autonomous spend at opus unless you set `ROUTER_MAX_TIER`
yourself (`ROUTER_MAX_TIER=fable` allows fable). To run something other
than claude, or to keep the plain defaults, use
`tierwise run -- <command>`.

From a clone instead of npm: `npm install && npm run build && npm link`
puts the same `tierwise` command on your PATH.

### Keeping the proxy running

If you want one long-lived proxy for several sessions, use two terminals:

```bash
tierwise serve     # 127.0.0.1:8787 (PORT/HOST to change)
```

```bash
export ANTHROPIC_BASE_URL=http://localhost:8787
claude
```

From a clone without `npm link`, `npm start` is the same as `serve`.

### Reading the results

The router switches models for real: a switch decision rewrites the
`model` field of the request. Every turn is also logged, so watch
`./router-ledger.jsonl` fill in during a session, then run:

```bash
tierwise report            # or: report path/to/ledger.jsonl
```

The path defaults to `ROUTER_LEDGER_PATH`, then `./router-ledger.jsonl`.
(From a clone: `npm run report`.)

### Status line

Inside the launcher, Claude Code's status line shows the router at a glance:

```
tierwise · sonnet · 12 turns · saved $0.31 (14%) · ↑ opus suggested
```

Tier of the latest turn, turns routed this run, savings against the
no-routing baseline, and the pending upgrade suggestion if there is one.
Savings are net of the classifier's own cost, which is shown beside them
(`classifier $0.0004`; just tokens when the backend is unpriced). The cost
comes from the token usage TypeSafe reports on each call times the prices
in the configuration table. A call that times out reports no usage, so it
counts as zero here even if TypeSafe bills it.
The launcher passes this to claude with `--settings`, so none of your
settings files are edited, and it steps aside if you already configure a
`statusLine` (in `~/.claude/settings.json` or the project's `.claude/`).
`TIERWISE_STATUSLINE=0` turns it off. The numbers come from a tiny file the
proxy rewrites each turn, not from the ledger, so a large ledger never slows
the status line.

### Keeping the ledger manageable

```bash
tierwise report --today          # or --since 12h / 1d / 2w / 2026-10-01
tierwise reset                   # archive the ledger as ledger-<timestamp>.jsonl and start fresh
tierwise reset --delete          # delete it instead (asks first; --yes skips the prompt)
```

A turn adds about 500 bytes, so size is rarely the problem; one total
across weeks of sessions is. `--since` scopes the report, and `reset` keeps
the old file as an archive rather than throwing your cost history away.

### Before you rely on it

Routing is live from the first turn, so set a spend ceiling and check, from
a few real sessions, that:

- the report shows no (or very few) `classifier-unavailable` turns;
- there are no `unknown-model` turns, or you have added those models to
  `modelAlias` in `src/pricing.ts`;
- the answers from downgraded turns are as good as you need.

A cautious first run limits how far the router can move:

```bash
ROUTER_MIN_TIER=sonnet ROUTER_MAX_TIER=opus tierwise run -- claude
```

The router warns at startup if there is no `ROUTER_MAX_TIER`.

## Configuration

Settings can live in environment variables or in a config file that works in
every shell. `tierwise config set TYPESAFE_API_KEY <key>` stores a value in
`~/.tierwise/config.json` (owner-only permissions, plaintext like `~/.npmrc`),
`get`, `unset` and `list` read and remove them, and `list` shows whether each
value comes from the environment, the file or the default. An environment
variable always overrides the file. `TIERWISE_CONFIG` moves the file. If you start
tierwise with `npx`, put it in front of every command above:
`npx tierwise@latest config list`. Run `tierwise config` with nothing else to see every
setting and what it does.

**Claude knows how to do this for you.** When you start Claude Code with `tierwise`,
the launcher loads a small plugin for that session only (nothing is installed in your
own Claude setup). It teaches Claude how to read and change tierwise's settings, read
the report, and answer "why is everything on haiku?", and it hands Claude the exact
command to run tierwise, so it works under `npx` too. It costs about 130 tokens a
session, plus about 1,500 when Claude actually uses it. `TIERWISE_SKILL=0` starts
Claude without it.

The file accepts `TYPESAFE_API_KEY`, `TYPESAFE_BASE_URL`,
`TYPESAFE_DEFAULT_MODEL`, `ROUTER_MARGIN_THRESHOLD`,
`ROUTER_STICKY_ASSUMPTION`, `ROUTER_RESET_CONFIDENCE_FLOOR`,
`ROUTER_MIN_TIER`, `ROUTER_MAX_TIER`, `ROUTER_UPGRADE_MODE`, `ROUTER_UPGRADE_MISS_COST_USD`, `ROUTER_UPGRADE_CONFIDENCE`,
`ROUTER_UPGRADE_MAX_COST_USD`, `ROUTER_UPSTREAM` and `ROUTER_LEDGER_PATH`.

| Env var | Purpose | Default |
| --- | --- | --- |
| `TYPESAFE_API_KEY` | TypeSafe auth (required for the hosted API, optional for a self-hosted `TYPESAFE_BASE_URL`) | — |
| `TYPESAFE_BASE_URL` | Classifier API root; any `/v1/systemone`-compatible server | `https://api.typesafe.ai` |
| `ROUTER_UPSTREAM` | Where requests are sent instead of `https://api.anthropic.com` (an `http(s)` URL). **Requests carry your Anthropic credentials and your conversations**, so only point it at an address you trust; startup says plainly where requests are going, and warns when it is not this machine. Useful for a gateway, or for tests against a fake. | `https://api.anthropic.com` |
| `TYPESAFE_DEFAULT_MODEL` | Classifier model name sent to that server | `jev-latest` |
| `TYPESAFE_PRICE_IN_PER_MTOK` / `TYPESAFE_PRICE_OUT_PER_MTOK` | USD per million classifier input / output tokens, used to price the classifier's own cost | `0.042` / `0` on the hosted API (typesafe.ai lists $42 per billion input tokens, no output price); `0` on a self-hosted `TYPESAFE_BASE_URL` |
| `ROUTER_UPGRADE_MODE` | `auto` runs a mid-session upgrade on the turn that needs it when it is worth the cost; `suggest` only offers it after the reply | `auto` |
| `ROUTER_UPGRADE_MISS_COST_USD` | What a turn on the wrong tier costs you beyond its tokens (your time, a retry, a worse answer), in dollars. Higher upgrades more readily; 0 asks the tokens alone to pay for it. The margin rule (`ROUTER_MARGIN_THRESHOLD`) still has to be met first | `0.25` |
| `ROUTER_UPGRADE_CONFIDENCE` | A fixed classifier confidence (0-1) an automatic upgrade needs. When set it replaces the cost rule | unset |
| `ROUTER_UPGRADE_MAX_COST_USD` | An upgrade whose one-time cache rebuild costs more than this stays a suggestion. An invalid value in any upgrade setting turns automatic upgrades off | `1` |
| `ROUTER_LEDGER_PATH` | Where turn-by-turn cost data is logged | `./router-ledger.jsonl` |
| `PORT` | Local proxy port | `8787` |
| `HOST` | Interface the proxy binds to | `127.0.0.1` |
| `ROUTER_MARGIN_THRESHOLD` | Minimum probability margin before a downgrade/upgrade is even considered | `0.1` |
| `ROUTER_STICKY_ASSUMPTION` | Max break-even turns for an automatic downgrade to be worth it | `3` |
| `ROUTER_MIN_TIER` | Cheapest tier the router can switch to | `haiku` |
| `ROUTER_MAX_TIER` | Most expensive tier the router can switch to | `fable` |
| `ROUTER_RESET_CONFIDENCE_FLOOR` | Minimum classifier confidence needed to switch on a reset | `0.5` |
| `ROUTER_MAX_BODY_BYTES` | Hard cap on a buffered request body | `67108864` |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` / `_SONNET_` / `_OPUS_` / `_FABLE_MODEL` | Which real model each tier maps to | `claude-haiku-5-5`, `claude-sonnet-5-6`, `claude-opus-5-6`, `claude-fable-5-2` |

When first trying the router, set `ROUTER_MAX_TIER=opus` to limit routing to the cheaper tiers while you verify the router is working as expected.

`HOST` defaults to loopback-only: the proxy has no auth of its own (it
relies on whatever `ANTHROPIC_API_KEY` the client sends through), so
binding to all interfaces would let anyone on the network trigger paid
TypeSafe calls through your machine. Only widen it (e.g. `HOST=0.0.0.0`
in a container) if you understand that tradeoff. Additionally, requests
carrying `Origin` or a cross-site `Sec-Fetch-Site` are refused, because a
page in an already-open browser can otherwise reach loopback.

Pricing (`src/pricing.ts`) is the current generation's published list price
as of 2026-12-11: Haiku 5.5 (with its higher rate for prompts over 100k
tokens), Sonnet 5.5, Opus 5.5 and Fable 5.2. Anthropic offers no pricing API,
so the table is updated by hand and **will drift**; check current Claude API
pricing before trusting real spend numbers from the report. If your Claude Code
runs an older model, set `ANTHROPIC_DEFAULT_*_MODEL`; the rates stay those of
the current generation. The table records the date it was last checked
(`PRICES_CHECKED`); the router warns at startup, and `tierwise report` notes,
when that is more than 90 days ago, and it prints one line the first time it
sees a model other than the version the prices are for.

## Known limitations (v1)

- Conversation identity is the conversation's first message, not the TCP
  connection (Anthropic's API sends no session ID, and Claude Code opens
  new connections mid-conversation and shares one between the main thread
  and subagents). `/clear`, `/compact` and each subagent start with a
  different first message, so they count as new conversations. Sessions
  that open with an identical first message are told apart by which
  recorded history the request continues, so they stop sharing state as
  soon as they diverge (two that start simultaneously and are still
  identical share state until they do). A rewind or edit of an earlier
  message does not continue the recorded history, so it starts fresh
  state; the cache is rebuilt then anyway. Per conversation only a message
  count and a digest are kept, not the messages. State is held in memory
  (the 500 most recently used conversations) and is lost on restart.
- Claude Code builds each request for the model it is using. Haiku 5.5 takes
  the same request shape as the tiers above it, so a request moved there is
  left as it is. A request moved to Haiku 4.5 (set it with
  `ANTHROPIC_DEFAULT_HAIKU_MODEL`) is reshaped to match what Claude Code sent
  for it (`src/adapters/claude-code/adaptRequest.ts`: output cap, thinking mode, effort,
  `system`-role messages, beta flags), modelled on one captured pair that will
  drift. If the upstream refuses a request the router moved, the router prints
  one line naming the model and the reason (`tierwise: claude-haiku-5-5 rejected
  the request the router moved to it (HTTP 400 ...)`); if routed Haiku turns
  keep failing, set `ROUTER_MIN_TIER=sonnet`.
- Router notes are added to the reply as an extra text block, and only on
  a reply that ends normally, never on one that stops to call a tool. There
  are two kinds: an upgrade *suggestion* (you decide; only with
  `ROUTER_UPGRADE_MODE=suggest`) and a notice that the router *applied* an
  upgrade, at a reset or mid-session (with the `/model` command to go back).
  The decision is made when your message arrives, but that reply is usually
  a tool call, so the note is held on the conversation and shown on the
  reply that finishes the turn, once. A newer decision replaces a waiting
  suggestion, while a notice of an applied upgrade waits until it is shown or
  the model changes again. Changing the model yourself cancels either. Claude Code keeps it in
  the conversation history like any other assistant text. The request itself
  is never modified for it, so it does not touch the cache. Notes are left
  out of what is sent to the classifier.
- When you change the model yourself (`/model ...`, even to the model Claude
  Code already asks for, which is how you take back a conversation the router
  moved), that turn is honored
  as-is and not classified (ledger decision `manual-switch`), and the
  conversation is pinned to your choice: the router will not automatically
  move it to a cheaper tier afterwards, though it may still suggest an
  upgrade. A new conversation (`/clear`, `/compact`, a rewind) or another
  `/model` starts fresh.
- If TypeSafe errors or times out on a turn, the router holds the current
  tier and logs `decision: "classifier-unavailable"` (distinct from a
  genuine policy-driven `held`) so a broken API key doesn't quietly look
  like normal routing in the report.
- Non-2xx upstream responses (rate limits, auth failures, ...) are still
  forwarded to the client, but are not logged to the ledger or folded into
  routing state, since no real turn completed.
- No multi-provider routing (see `claude-code-router` for that), no
  Bedrock/Vertex/Azure gateway support, no UI beyond the CLI report.

## Development

```bash
npm test                  # the whole suite (no network calls, no API keys needed)
npm run test:unit         # quick, in-process logic only (test/unit)
npm run test:integration  # starts a server or the program itself (test/integration)
npm run coverage          # the suite with coverage; fails below the floors in scripts/coverage-thresholds.json
npm run repeat -- 10      # the suite ten times in a row, to catch a flaky test
npm run build   # compile to dist/
```

Tests may only connect to this machine: the runner refuses any other address, so
a test can never depend on, or spend money at, a real service. Every test file
lives in `test/unit` (quick, in-process) or `test/integration` (starts a server or
the program itself); a test in `test/unit` that starts either fails the build.
CI holds coverage at its floor (everything, and the integration tests on their
own), runs the suite ten times on every change, and runs it forty times four at
once every Monday.

## License

MIT
