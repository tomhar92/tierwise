# Generalizing tierwise: harness adapters, neutral levels, models as data, a classifier interface

Date: 2026-12-13 (second revision)
Status: draft for review

## Why

tierwise is public and MIT-licensed, and outside contributions are welcome. Today
it is a proxy for one client (Claude Code) in front of one provider format
(Anthropic's Messages API), with one decision model (TypeSafe), and its difficulty
levels carry Claude's model names. People who adopt it will want other agents,
other models and other deciders. This design says how to get there in steps that
each leave the product working, and is explicit about what is still tied to Claude
after each one.

## Where the router is tied to Claude today

Checked in the code. Roughly 3,300 lines in total; the Claude-specific parts are
spread across several files, not confined to one.

| Concern | Where | What makes it Claude-specific |
| --- | --- | --- |
| Request shape, reshaping for Haiku 4.5 | `adaptRequest.ts` | Thinking modes, effort, `system`-role messages, beta flags |
| Notes in replies | `responseNote.ts` | Injects a block into Anthropic's streaming format |
| Which conversation a request belongs to | `reset.ts`, `conversationKey.ts` | Claude Code resends the full history; cache markers; thinking blocks removed on a model change; the `/model` command's text; `/clear` and `/compact` |
| What counts as a turn | `classifyInput.ts` | Tool-result continuations and tool-less side calls |
| Token usage | `usage.ts` | Anthropic's usage fields |
| Launching, status line | `bin/router.ts` | Spawns `claude`, uses its settings |
| The route | `server.ts` | `/v1/messages` |

What does not mention Claude except by level name: `policy.ts`, `breakEven.ts`,
`margins.ts`, the price formulas, the ledger, the config and the classifier
interface. That is the heart of the project, and the part worth keeping general.

## Goals

1. A clear boundary between the **core** (policy, economics, ledger, config) and a
   **harness adapter** (everything that understands one client), so a contributor
   can add a client without touching the policy.
2. A **neutral difficulty scale** in the core, so the classifier means the same
   thing on every setup.
3. **Which model serves each level** as data, not constants.
4. A **classifier interface**, so the deciding model can be swapped.
5. A way to reach other providers **through a translating gateway**, without
   tierwise implementing translation.
6. Nothing changes for an existing user who sets nothing.
7. A pull request from a stranger is checked as strictly as one from the
   maintainer, and cannot reach any secret.

## Non-goals

- Translating between provider APIs inside tierwise (a gateway does that).
- A second harness in this work. The design makes one possible; section 6 says
  what it would need. It waits for a concrete target.
- Letting users invent their own difficulty scale.
- A plugin marketplace, remote code loading, or running code named in a config file.
- Changing what the policy does (margins, break-even, upgrade rules).
- Scoring classifiers against labelled data, or recording conversation inputs.

## Design

### 1. Core and harness adapter

The server keeps the generic work: choosing a level (policy), pricing, the
ledger, config, the classifier call. A harness adapter does what is specific to
one client:

```ts
interface HarnessAdapter {
  readonly name: string;
  /** Does this request belong to this harness? (route, headers) */
  matches(req: IncomingRequest): boolean;
  /** Turn a request into what the core needs. */
  parse(body: unknown, previous: ConversationMark | undefined): ParsedTurn;
  /** Same request, a different model. */
  retarget(body: unknown, model: ModelRef): unknown;
  /** Append a note to a reply, if this client can show one. */
  injectNote(stream: ResponseStream, text: string): ResponseStream;
  /** Token counts from a response. */
  readUsage(response: ResponseLike): Usage;
}

interface ParsedTurn {
  requestedModel: string;
  kind: "user-turn" | "loop-step" | "side-call";
  latestUserText: string;
  recentMessages: ClassifierMessage[];   // bounded and sanitised for the classifier
  conversationKey: string | null;
  continuesPrevious: boolean;            // false = the cache behind `previous` is gone
  userChoseModel: boolean;
  mark: ConversationMark;                // opaque to the core
}
```

The core stores the `mark` and passes it back; it never looks inside. The
launcher and status line stay with the harness (`tierwise` launches `claude`; a
future harness has its own launcher, or none).

**The first step is a move, not a feature.** Everything in the Claude-specific
table moves behind a `claude-code` adapter with no change in behaviour, and the
existing 275 tests are the safety net: they must pass unchanged. New tests check
the boundary (the core imports nothing from the adapter) and that the adapter's
output for recorded request shapes is the same as before.

### 2. A neutral difficulty scale

The scale stays fixed at four ordered levels, because what the classifier decides
is *how much reasoning the turn needs*, not which brand serves it:

| Level | Meaning (the text the classifier is given) |
| --- | --- |
| `light` | Mechanical or trivial: reading a file, running a known command, a simple factual question, a small well-specified edit |
| `standard` | Typical work: multi-file changes, moderate reasoning, normal debugging |
| `hard` | Hard reasoning: ambiguous requirements, tricky debugging, architectural decisions, multi-step planning |
| `extreme` | Exceptionally demanding: the task explicitly calls for the deepest available reasoning or highest-stakes correctness |

The Anthropic preset labels them `haiku`, `sonnet`, `opus`, `fable`. Descriptions
today are about software work; they belong with the preset so another kind of
agent can describe difficulty in its own terms.

Compatibility: `ROUTER_MIN_TIER` and `ROUTER_MAX_TIER` accept either spelling.
The ledger gains `level` and `model` fields and keeps writing `actualTier` with
the preset's label, so existing reports and scripts keep working through 0.x.

### 3. Models as data

A **preset** is a JSON file mapping each level to a model:

```json
{
  "version": 1,
  "pricesChecked": "2026-12-11",
  "levels": {
    "light": {
      "label": "haiku",
      "description": "Mechanical or trivial: ...",
      "model": "claude-haiku-5-5",
      "rates": { "inputPerMTok": 0.1, "outputPerMTok": 0.5, "cacheWritePerMTok": 0.125, "cacheReadPerMTok": 0.01,
                 "longPrompt": { "aboveTokens": 100000, "inputPerMTok": 0.5, "outputPerMTok": 2.5, "cacheWritePerMTok": 0.625, "cacheReadPerMTok": 0.05 } },
      "requestProfile": "none"
    }
  }
}
```

- All four levels are required. To run fewer models, point neighbouring levels at
  the same one. Moving between two levels that share a model changes only the
  label and costs nothing, so the policy treats it as a no-op rather than a cache
  rebuild (a small rule to add and test).
- `rates` are what `computeCostUsd` already reads, including the long-prompt tier;
  `switchTax` and `rebuildCost` read only these.
- `requestProfile` names a built-in reshaper of the harness adapter (`"none"`,
  `"anthropic-haiku-4"`), replacing the model-name check in `adaptRequest.ts`.
- `upstream` and `upstreamKeyEnv` (optional, per level): section 5.
- The shipped default is `presets/anthropic.json`. `ANTHROPIC_DEFAULT_*_MODEL`
  still overrides a model when it is used. `ROUTER_PRESET=<path>` (also settable
  with `tierwise config`) selects another file. A bad preset stops startup with the
  reason, like a bad config file does.

Prices become data anyone can correct with a one-line pull request; the staleness
warning reads `pricesChecked` from the file.

**Cache behaviour differs by provider.** The break-even maths keeps one shape (the
new model's price to write the history minus the old model's price to read it),
but its inputs are not Anthropic's everywhere:

| | Anthropic | OpenAI | Gemini |
| --- | --- | --- | --- |
| How a cache is created | Marked by the client (Claude Code does it) | Automatic on a repeated prefix | Implicit (automatic) or explicit (on request) |
| Write cost | 1.25x input (5-minute) | None | None for implicit; storage billed hourly for explicit |
| Read price | 0.05x to 0.1x input, by model | A discount that varies by model | A discount that varies by model |
| Smallest cacheable prefix | 512 to 4,096 tokens, by model | About 1,024 tokens | Model-dependent |
| Lifetime | 5 minutes (1 hour optional), refreshed on use | Minutes of inactivity | Implicit: minutes; explicit: as set |

This table is from general knowledge and **has not been checked against current
documentation**; each provider's row must be verified before a preset for it is
shipped. A provider with no write premium sets `cacheWritePerMTok` equal to input.
Hourly storage cannot be expressed in per-token rates, so the loader rejects it
rather than mispricing it. Across providers a switch always starts from an empty
cache, which the formula already assumes.

Two simplifications exist today, even for Anthropic, and are not fixed here: the
policy assumes the cache you stay on is warm (it is cold after a long pause), and
it assumes the whole history is resent every turn (a client that keeps history on
the server would not fit).

### 4. The classifier is an interface

```ts
interface Classifier {
  readonly name: string;
  /** True when its probabilities are meant literally. */
  readonly calibrated: boolean;
  classify(input: ClassifyInput, ctx: { signal: AbortSignal }): Promise<ClassifyResult | null>;
}
```

`ClassifyResult` is what the router already consumes; `null` keeps the existing
hold-and-warn behaviour and failure reasons. Selected with `ROUTER_CLASSIFIER`
(default `typesafe`). The question is built from the level descriptions in the
preset.

| Name | How it decides | Calibrated |
| --- | --- | --- |
| `typesafe` | Today's call, behind the interface | Yes |
| `openai-logprobs` | One letter naming the level from an OpenAI-compatible endpoint; the probabilities come from the letter tokens' log-probs | Yes, where log-probs are returned |
| `openrouter-decisions` | The decisions endpoint the README lists as unsupported (to be confirmed) | To be determined |
| `command` | Runs a program the user names (an argument list, no shell); input as JSON on stdin, `{"probabilities": {"light": p, ...}}` on stdout; time and size limits; stderr ignored | Declared by the user |
| `static` | Always one level; for tests and as a baseline | n/a |

**Calibration is the point.** The policy treats confidence literally: a margin of
0.1, a reset floor of 0.5, an automatic-upgrade threshold of 0.9. A model that only
says "I am 85% sure" is not saying that. For an uncalibrated classifier automatic
upgrades default to `suggest`, and the startup line says so; the operator can
override both. The ledger, which records every choice and its probabilities, is how
a user judges a classifier.

### 5. Other providers, through a gateway

Add an optional `upstream` URL per level (default: a new `ROUTER_UPSTREAM`). When
the router moves a request to a level with its own upstream, it sends the request
there with the model rewritten by `retarget`. This supports **Anthropic-compatible
gateways** (LiteLLM and similar), which translate to OpenAI, Gemini, a local model
and so on. Authentication is passed through or read from the variable named in
`upstreamKeyEnv`, never written in the preset.

Limits, stated so nobody is surprised:

- Cache behaviour across providers starts cold (section 3).
- Quality across providers is not comparable on one scale; the operator decides
  which model serves "hard".
- A request moved to another provider sends the conversation to that provider.
  `docs/privacy.md` says so, and a level with a non-default upstream is shown in
  the startup line.
- Providers whose authentication is request signing rather than a key are out of
  scope here.

### 6. A second harness (not scheduled)

Once the boundary exists, a new client is an adapter plus a launcher. What a
contributor has to settle for it, before writing code:

- **Wire format and route** (for example OpenAI Chat Completions or Responses,
  Gemini): how a turn, a tool step and a side call are told apart.
- **History:** does the client resend the full conversation each turn? If it keeps
  history on the server (the Responses API can), conversation identity and the
  cache model do not apply as written, and the adapter must say how it will
  supply `continuesPrevious`.
- **Where a note can appear**, if anywhere. A client with no place to show one
  gets the router working silently.
- **Difficulty descriptions** that fit what the agent does.
- **Recorded request shapes** (with no real content) as test fixtures.

Each harness is its own project: Claude Code's quirks took about seven releases to
get right.

### 7. CI that holds for outside contributions

Done first, because it protects everything after it.

- **Branch protection on `master`:** both CI jobs required, branches up to date, no
  direct or force pushes. (A repository setting; it is applied by the owner, not by
  a commit.)
- **No secrets in pull-request runs.** The suite uses fake backends, so a test that
  needs a key is a bug. Workflows keep read-only token permissions (already so) and
  never use `pull_request_target`.
- **A run cannot hang:** a job timeout and `--test-timeout`, because a leaked server
  has hung the suite before.
- **Platforms:** Linux runs every change on Node 24 and 26. macOS (Node 24) runs
  after each merge to `master`, not on pull requests, because its runner pool
  sometimes leaves a job waiting until the timeout. Windows is not in the matrix
  yet (see the decision on the `command` classifier below). The tool uses file
  modes, temp directories and a spawned `claude`.
- **Static checks:** build, `npm pack --dry-run` lists only intended files,
  `npm audit --omit=dev`, a formatter and linter (with a baseline commit so the diff
  is only formatting).
- **Scanning:** CodeQL and Dependabot (security and version updates, grouped).
  Secret scanning and push protection are already on.
- **Releases from CI, not a laptop:** a workflow on a version tag that repeats the
  tests, publishes to npm with provenance and creates the GitHub release from the
  changelog.
- **Review:** a code owner for `src/server.ts`, `src/config.ts` and
  `docs/privacy.md`, where a mistake leaks data or money.

### 8. Public surface and stability

- **Documented contracts:** the preset schema (versioned), the `command`
  classifier's input and output, the ledger (`docs/ledger.md`, versioned).
- **Experimental until 1.0:** the adapter and classifier interfaces and request
  profiles may change; the changelog says when.
- Every new setting is available through `tierwise config`, validated.

## What is and is not general at each step

| After | A user can | Still tied to Claude |
| --- | --- | --- |
| CI hardening | Nothing new; contributions are checked properly | All of it |
| Adapter boundary | Nothing new; a contributor can see where a client plugs in | The only adapter, the Anthropic wire format outbound, the level names |
| Neutral levels | Nothing new; settings accept both spellings | The only adapter and provider format |
| Model presets | Choose the model behind each level, and its prices | The only adapter; other providers need a gateway |
| Classifier interface and `command` | Choose who decides | The only adapter |
| Gateway upstreams | Send levels to other providers through a gateway | The only adapter (Claude Code) |
| A second adapter (later) | Use another agent | Whatever that agent's quirks demand |

Even at the end of the list, the cache maths is validated only for providers whose
documentation has been checked, and the user experience (launcher, status line,
notes) belongs to each harness.

## Compatibility

A user who sets nothing gets the same behaviour, prices and ledger values as 0.2.7.
`ANTHROPIC_DEFAULT_*_MODEL`, `ROUTER_MIN_TIER` and `ROUTER_MAX_TIER` keep working,
with the Claude names accepted as labels.

## Plan (separate pull requests, in this order)

1. **CI hardening** (section 7), apart from release automation.
2. **Adapter boundary:** move the Claude-specific code behind a `claude-code`
   adapter; no behaviour change; all existing tests unchanged.
3. **Neutral levels:** the core uses `light | standard | hard | extreme`; Claude
   names are labels; ledger gains `level` and `model`.
4. **Model presets:** `presets/anthropic.json`, loader and validation, the
   same-model no-op rule.
5. **Classifier interface:** `typesafe` behind it, plus `static`; selection setting;
   uncalibrated handling.
6. **`command` classifier** with its limits and tests.
7. **OpenAI log-probability classifier**, and the OpenRouter decisions adapter if
   its format is confirmed.
8. **Per-level upstreams**, with `docs/gateway.md` showing a LiteLLM setup.
9. **Release from CI** (section 7).

## Testing

- The adapter boundary: the whole existing suite passes unchanged; the core imports
  nothing from an adapter; the adapter's parse of recorded request shapes matches
  today's behaviour.
- Preset validation: every rejection case, and the shipped preset loads.
- A **classifier conformance suite** against each built-in with a fake backend: a
  good answer, no answer, a timeout, probabilities that do not sum to one, an
  unknown level. Each assertion mutation-checked, as elsewhere.
- Request profiles apply only to the level that names them.
- Upstream routing: a request moved to a level with its own upstream reaches it with
  the model rewritten, and the auth header is never logged.

## Decisions on the open questions (2026-12-30)

1. **Neutral level names:** `light | standard | hard | extreme`, as proposed. Needed
   by step 3.
2. **Ledger compatibility:** `actualTier` stays through 0.x, carrying the preset's
   label; `level` and `model` are added beside it. Needed by step 3.
3. **The "decisions model":** assumed to be OpenRouter's `/api/alpha/decisions`, which
   the README lists as unsupported. This is still to be confirmed before step 7; if
   it is an OpenAI service, its documentation is needed first.
4. **Scale:** four fixed levels. Two levels map to the same model; more than four
   would change the scale itself, which this design avoids on purpose.
5. **Windows and the `command` classifier:** not in the first version. It is
   documented as POSIX-first, and Windows is added when someone needs it. Needed by
   step 6.
6. **Code of conduct:** adopt the Contributor Covenant. The contact address for
   reports is still to be chosen.
