# Extension points: models as data, a classifier interface, upstream gateways

Date: 2026-12-11 (revised after review)
Status: draft for review

## Why

tierwise is public and MIT-licensed, and outside contributions are welcome. People
who adopt it will want different things: a different model to judge the turns,
different models behind the difficulty levels, a different upstream. Today each
of those means editing the source. This design makes the choices that vary into
data and a small interface, and leaves the rest of the router alone. It also
sets the CI bar that goes with accepting outside changes.

What was checked about today's code:

- `Tier` (`haiku | sonnet | opus | fable`) is a closed union used in 12 source
  files. In practice it is the router's **difficulty scale**: the classifier is
  asked how demanding a turn is, in four ordered steps, and each step is served
  by a model.
- The classifier is TypeSafe's `systemOne` call in `src/classify.ts`. Its result
  (`choice`, `confidence`, per-tier `probabilities`, optional `usage`) is already
  backend-neutral. The question text, with a description of each level, is a
  constant.
- The upstream address is a code option (`ServerOptions.upstream`), not a setting.
  Request reshaping for Haiku 4.5 is hard-coded in `src/adaptRequest.ts`.
- Prices, model names and the cache-read ratio are constants in `src/pricing.ts`,
  with a check date (`PRICES_CHECKED`) and a staleness warning.
- CI runs the tests on Node 20 and 22 and builds. `master` has no branch
  protection, there is no dependency or code scanning besides secret scanning, and
  no release automation.

## Goals

1. A user can say which model serves each difficulty level, with its prices and
   cache behaviour, in a file, without touching source. The shipped Claude set is
   the default file.
2. A user can swap the deciding model: TypeSafe (default), an OpenAI-style model
   that exposes token probabilities, a service with its own decision format (for
   example OpenRouter's decisions endpoint), or any local program, behind one
   interface.
3. A user can send some or all levels to an Anthropic-compatible gateway that
   translates to other providers, so tierwise never has to.
4. Nothing changes for an existing user who sets nothing.
5. A pull request from a stranger is checked as strictly as one from the
   maintainer, and cannot reach any secret.

## Non-goals

- **Translating between provider APIs.** Anthropic Messages to OpenAI or Gemini
  (tool calls, streaming, thinking blocks) belongs in a gateway. tierwise picks
  the model name and rewrites the `model` field.
- **Letting users invent their own difficulty scale.** The scale stays fixed, so
  the classifier means the same thing on every setup; see section 1.
- A plugin marketplace, remote code loading, or running arbitrary code from a
  config file.
- Changing what the policy does (margins, break-even, upgrade rules).
- Scoring classifiers against labelled data (`tierwise eval`) and recording
  conversation inputs for it. Out of scope for now.

## Design

### 1. The difficulty scale is fixed; the model behind each level is data

The four levels keep their ids (`haiku`, `sonnet`, `opus`, `fable`) so ledgers
and existing settings keep working, and they keep their meaning: what the
classifier decides is *how much reasoning the turn needs*, not which brand
serves it.

| Level | Meaning (the text the classifier is given) |
| --- | --- |
| `haiku` | Mechanical or trivial: reading a file, running a known command, a simple factual question, a small well-specified edit |
| `sonnet` | Typical software engineering: multi-file changes, moderate reasoning, normal debugging |
| `opus` | Hard reasoning: ambiguous requirements, tricky debugging, architectural decisions, multi-step planning |
| `fable` | Exceptionally demanding: the task explicitly calls for the deepest available reasoning or highest-stakes correctness |

A **preset** is a JSON file mapping each level to a model:

```json
{
  "version": 1,
  "pricesChecked": "2026-12-11",
  "levels": {
    "haiku": {
      "model": "claude-haiku-5-5",
      "rates": { "inputPerMTok": 0.1, "outputPerMTok": 0.5, "cacheWritePerMTok": 0.125, "cacheReadPerMTok": 0.01,
                 "longPrompt": { "aboveTokens": 100000, "inputPerMTok": 0.5, "outputPerMTok": 2.5, "cacheWritePerMTok": 0.625, "cacheReadPerMTok": 0.05 } },
      "requestProfile": "none"
    }
  }
}
```

- All four levels are required. To run fewer models, point neighbouring levels at
  the same model. Moving between two levels that share a model changes only the
  label and costs nothing, so the policy must treat it as a no-op rather than a
  cache rebuild (a small rule to add and test).
- The level descriptions stay in code, one source of truth, so the classifier's
  question is identical for every provider. Changing what "hard" means is a
  change to the project, discussed in the open.
- `rates` are what `computeCostUsd` already reads, including the long-prompt tier.
  `switchTax` and `rebuildCost` read only these rates, so they need no change.
- `requestProfile` names a built-in request reshaper (`"none"`,
  `"anthropic-haiku-4"`), replacing the model-name check in `adaptRequest.ts`.
  New profiles are code, in the open.
- `upstream` and `upstreamKeyEnv` (optional, per level): section 3.
- The shipped default is `presets/anthropic.json`, loaded when nothing is set.
  `ANTHROPIC_DEFAULT_*_MODEL` still overrides a level's model when the default
  preset is in use. `ROUTER_PRESET=<path>` (also settable with `tierwise config`)
  selects another file.
- Loading validates the file: all four levels, non-negative rates, a known
  `requestProfile`. A bad preset stops startup with the reason, like a bad config
  file does.

Prices become data that anyone can correct with a one-line pull request, and the
staleness warning reads `pricesChecked` from the file.

**What this avoids.** Keeping `Tier` a closed union means no change to the 12
files that use it, and the compiler keeps catching a misspelled level. The work is
in the preset loader and in moving constants, not in the policy.

### 2. Cache behaviour is not the same for every provider

The break-even maths has one shape: the one-time cost of a switch is the new
model's price to write the history minus the old model's price to read it, and a
switch pays back when the per-turn saving covers that. That shape holds
everywhere, but its **inputs differ by provider**, and the design must not assume
Anthropic's:

| | Anthropic | OpenAI | Gemini |
| --- | --- | --- | --- |
| How a cache is created | Marked by the client (Claude Code does it) | Automatic on a repeated prefix | Implicit (automatic) or explicit (created on request) |
| Write cost | 1.25x input (5-minute) | None; billed as normal input | None for implicit; storage billed per hour for explicit |
| Read price | 0.05x to 0.1x input, by model | A discount that varies by model | A discount that varies by model |
| Smallest cacheable prefix | 512 to 4,096 tokens, by model | About 1,024 tokens | Model-dependent |
| Lifetime | 5 minutes (1 hour optional), refreshed on use | Minutes of inactivity | Implicit: minutes; explicit: as set |

This table is from general knowledge and **has not been checked against current
documentation**: each provider's row must be verified against its docs before a
preset for it is shipped, and `pricesChecked` covers it.

Consequences for the design:

- A provider with no write premium sets `cacheWritePerMTok` equal to
  `inputPerMTok`; the existing formula then prices a switch correctly.
- A provider with hourly storage (explicit Gemini caches) cannot be expressed
  with per-token rates alone. It is out of scope; the preset loader rejects it
  rather than mispricing it.
- Cross-provider, a switch always starts from an empty cache, which the formula
  already assumes.
- **A simplification that exists today, even for Anthropic:** the policy assumes
  the cache you stay on is warm. After a pause longer than the cache lifetime it
  is cold, and staying is not cheaper than switching. The router records actual
  cache tokens each turn but does not model expiry. Worth a separate, small
  change; noted here so it is not assumed away.

### 3. The classifier is an interface

```ts
interface Classifier {
  readonly name: string;
  /** True when its probabilities are meant literally (see below). */
  readonly calibrated: boolean;
  classify(input: ClassifyInput, ctx: { signal: AbortSignal }): Promise<ClassifyResult | null>;
}
```

`ClassifyResult` is what the router already consumes. Returning `null` means "no
answer", with the existing hold-and-warn behaviour and failure reasons
(`onFailure`). Selected with `ROUTER_CLASSIFIER` (default `typesafe`).

Built-in classifiers:

| Name | How it decides | Calibrated |
| --- | --- | --- |
| `typesafe` | Today's call, moved behind the interface | Yes |
| `openai-logprobs` | Asks an OpenAI-compatible endpoint for one letter naming the level, and reads the probabilities of the letter tokens from log-probs | Yes, where the endpoint returns log-probs |
| `openrouter-decisions` | The decisions endpoint named in the README as unsupported today (to be confirmed, see open questions) | To be determined |
| `command` | Runs a program the user names (an argument list, no shell). Writes the input as JSON to stdin, reads `{"probabilities": {"haiku": p, ...}}` from stdout. Time and size limits; stderr ignored | Declared by the user |
| `static` | Always one level. For tests and as a baseline | n/a |

**Calibration is the point.** The policy treats confidence literally: a margin of
0.1, a reset floor of 0.5, an automatic-upgrade threshold of 0.9. A model that
only says "I am 85% sure" is not saying that. For an uncalibrated classifier,
automatic upgrades default to `suggest` mode, and the startup line says so; the
operator can override both. Without an evaluation tool, this conservative default
and the ledger (which shows every choice and its probabilities) are how a user
decides whether to trust a classifier.

### 4. Upstreams

Today everything goes to one Anthropic host. Add an optional `upstream` URL per
level (default: the global `ROUTER_UPSTREAM`, a new setting). When the router
moves a request to a level with its own upstream, it sends the request there with
the `model` field rewritten and the `anthropic-beta` header adapted by the level's
`requestProfile`.

This supports **Anthropic-compatible gateways** (LiteLLM and similar), which
accept Anthropic Messages requests and translate to OpenAI, Gemini, a local model
and so on. Authentication is passed through, or read from the environment
variable named in `upstreamKeyEnv`, never written in the preset.

Stated limits:

- Cache behaviour across providers starts cold (section 2).
- Quality across providers is not comparable on one scale; the operator decides
  which model serves "hard".
- A request moved to another provider sends the conversation to that provider.
  `docs/privacy.md` says so, and a level with a non-default upstream is shown in
  the startup line.
- Providers whose authentication is request signing rather than a key (for
  example some cloud-hosted Claude endpoints) are out of scope for this step.

### 5. CI that holds for outside contributions

Done first, because it protects everything after it.

- **Branch protection on `master`:** both CI jobs required, branches up to date,
  no direct pushes, no force pushes.
- **No secrets in pull-request runs.** The suite already uses fake backends, so
  it needs none; a test that needs a key is a bug. Workflows keep read-only token
  permissions (already the case) and never use `pull_request_target`.
- **A run cannot hang or run forever:** a job timeout and `--test-timeout` on the
  tests, because a leaked server has hung the suite before.
- **Platforms:** add macOS and Windows to the matrix. The tool uses file modes,
  temp directories and a spawned `claude`; "works on my machine" is not enough
  once strangers run it.
- **Static checks:** the package builds, `npm pack --dry-run` lists only intended
  files, `npm audit --omit=dev`, a formatter and linter (with a baseline commit so
  the diff is only the formatting).
- **Code and dependency scanning:** CodeQL and Dependabot (security and version
  updates, grouped). Secret scanning and push protection are already on.
- **Releases from CI, not a laptop:** a workflow that runs on a version tag,
  repeats the tests, publishes to npm with provenance, and creates the GitHub
  release from the changelog. That removes the single-maintainer login from the
  critical path and lets a reader verify the package was built from the tag.
- **Review:** a code owner for `src/server.ts`, `src/config.ts` and
  `docs/privacy.md`, the files where a mistake leaks data or money.

### 6. Public surface and stability

- **Documented contracts:** the preset schema (versioned), the `command`
  classifier's stdin and stdout format, and the ledger format (`docs/ledger.md`,
  versioned; unchanged unless a field is added).
- **Experimental until 1.0:** the `Classifier` interface and request profiles may
  change; the changelog says when.
- Every new setting is available through `tierwise config`, validated.
- Terminology in documentation and settings: **tier** (the difficulty level, as
  today) and **model** (what serves it). No new word.

## Compatibility

A user who sets nothing gets the same levels, names, prices, classifier and
behaviour as 0.2.7. Ledger tier values stay `haiku | sonnet | opus | fable`.
`ANTHROPIC_DEFAULT_*_MODEL`, `ROUTER_MIN_TIER`, `ROUTER_MAX_TIER` keep working.

## Plan (separate pull requests, in this order)

1. **CI hardening** (section 5), apart from release automation.
2. **Preset file, no behaviour change:** move the four levels' models, prices and
   request profiles into `presets/anthropic.json`; validate; the same-model
   no-op rule.
3. **Classifier interface:** `typesafe` behind it, plus `static`; selection
   setting; uncalibrated handling.
4. **`command` classifier**, with its limits and tests (timeouts, oversized
   output, bad JSON, an unknown level).
5. **OpenAI log-probability classifier**, and the OpenRouter decisions adapter if
   its format is confirmed.
6. **Per-level upstreams**, with `docs/gateway.md` showing a LiteLLM setup.
7. **Release from CI** (section 5).

## Testing

- Preset validation: every rejection case, and the shipped preset loads.
- A **classifier conformance suite** run against each built-in with a fake
  backend: a good answer, no answer, a timeout, probabilities that do not sum to
  one, an unknown level. Each assertion mutation-checked, as elsewhere.
- Request profiles: reshaping applied only to the level that names it.
- Upstream routing: a request moved to a level with its own upstream reaches it
  with the model rewritten, and the auth header is never logged.

## Open questions

1. **Which "decisions model" is meant?** The README names OpenRouter's
   `/api/alpha/decisions` as an unsupported format. If that is the one, it fits as
   an adapter; if it is an OpenAI service, its documentation is needed to
   specify the adapter and decide whether it is calibrated.
2. **Is a fixed four-level scale enough?** Some users may want two levels or
   six. Two is covered (map levels to the same model). More than four would need
   the difficulty scale itself to change, which this design avoids on purpose.
3. **Windows support for the `command` classifier** in its first version, given
   that the CI matrix will now include it.
4. **Code of conduct.** Welcoming outside contributors usually means having one;
   the standard text needs a contact address for reports.
