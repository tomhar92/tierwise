# Extension points: tiers as data, a classifier interface, upstream gateways

Date: 2026-12-11
Status: draft for review

## Why

tierwise is public and MIT-licensed. People who adopt it will want different
things: a different model to judge the turns, tiers that are not the four
Claude names, a different upstream. Today each of those means editing the
source. This design makes the choices that vary into data and a small interface,
and leaves the rest of the router alone.

What was checked about today's code:

- `Tier` (`haiku | sonnet | opus | fable`) is a closed union used in 12 source
  files (policy, margins, pricing, classifier, ledger, status, notes, request
  adaptation, conversation state).
- The classifier is TypeSafe's `systemOne` call in `src/classify.ts`. Its
  result (`choice`, `confidence`, per-tier `probabilities`, optional `usage`)
  is already backend-neutral; the question text is a constant tied to the four
  names.
- The upstream address is a code option (`ServerOptions.upstream`); there is no
  setting for it. Request reshaping for Haiku 4.5 is hard-coded in
  `src/adaptRequest.ts`, selected by tier and model name.
- Prices, model names and the cache-read ratio are constants in
  `src/pricing.ts`, with a date (`PRICES_CHECKED`) and a staleness warning.

## Goals

1. A user can describe their own ladder of models (names, prices, cache
   behaviour) in a file, without touching source, and the shipped Claude
   ladder is just the default file.
2. A user can swap the deciding model: TypeSafe (default), any OpenAI-style
   model that exposes token probabilities, or any local program, behind one
   interface.
3. A user can send some or all rungs to an Anthropic-compatible gateway that
   translates to other providers, so tierwise never has to.
4. Nothing changes for an existing user who sets nothing.

## Non-goals

- **Translating between provider APIs.** Anthropic Messages to OpenAI or Gemini
  (tool calls, streaming, thinking blocks) belongs in a gateway. tierwise picks
  the model name and rewrites the `model` field; it does not become a gateway.
- A plugin marketplace, remote code loading, or running arbitrary code from a
  config file. Extension is by data and by a command that the user chose.
- Changing what the policy does (margins, break-even, upgrade rules). They keep
  their meaning; they just see arbitrary rung names.

## Design

### 1. A ladder is a file

A **preset** is a JSON file listing rungs from cheapest to most capable:

```json
{
  "version": 1,
  "rungs": [
    {
      "id": "haiku",
      "description": "Mechanical or trivial: reading a file, running a known command, a simple factual question, a small well-specified edit.",
      "model": "claude-haiku-5-5",
      "rates": { "inputPerMTok": 0.1, "outputPerMTok": 0.5, "cacheWritePerMTok": 0.125, "cacheReadPerMTok": 0.01,
                 "longPrompt": { "aboveTokens": 100000, "inputPerMTok": 0.5, "outputPerMTok": 2.5, "cacheWritePerMTok": 0.625, "cacheReadPerMTok": 0.05 } },
      "requestProfile": "none"
    }
  ],
  "pricesChecked": "2026-12-11"
}
```

- `id` is any string. `TIER_ORDER` becomes the order of the file. The built-in
  names stay the defaults so ledgers, `ROUTER_MIN_TIER` and `ROUTER_MAX_TIER`
  keep working.
- `description` is what the classifier is told each rung is for. Today the
  four descriptions are constants in `classify.ts`; they move into the preset.
- `rates` are what `computeCostUsd` already reads, including the long-prompt
  tier. A provider whose cache has no write premium sets write equal to input; a
  provider with no caching sets read equal to input. The break-even maths
  (`switchTax`, `rebuildCost`) needs no change, because it only reads the rates.
- `requestProfile` names one of the built-in request reshapers
  (`"none"`, `"anthropic-haiku-4"`), replacing the check on model names in
  `adaptRequest.ts`. New profiles are code, in the open, not config.
- `upstream` (optional, per rung): see section 3.
- The shipped default is `presets/anthropic.json`, loaded when no preset is set.
  `ANTHROPIC_DEFAULT_*_MODEL` keeps overriding a rung's model when the default
  preset is in use. `ROUTER_PRESET=<path>` (also settable with `tierwise
  config`) selects another file.
- Loading validates the file: unique ids, at least two rungs, non-negative rates,
  a known `requestProfile`. A bad preset stops startup with the reason, like a
  bad config file does.

Consequence for maintenance: prices live in one data file that anyone can
correct with a one-line pull request, and the staleness warning reads
`pricesChecked` from the file.

**The type change.** `Tier` widens from a union to a string. The compiler stops
catching a misspelled tier, so loading checks every rung id used in settings
(`ROUTER_MIN_TIER`, `ROUTER_MAX_TIER`, classifier output) against the ladder.
This is the largest edit in the plan, by line count, and is done first and alone
with no behaviour change.

### 2. A classifier is an interface

```ts
interface Classifier {
  readonly name: string;
  /** True when its probabilities are meant literally (see below). */
  readonly calibrated: boolean;
  classify(input: ClassifyInput, ctx: { signal: AbortSignal; rungs: Rung[] }): Promise<ClassifyResult | null>;
}
```

`ClassifyResult` is what the router already consumes. Returning `null` means "no
answer", with the existing hold-and-warn behaviour and failure reasons
(`onFailure`). Selected with `ROUTER_CLASSIFIER` (default `typesafe`).

Built-in classifiers:

| Name | How it decides | Calibrated |
| --- | --- | --- |
| `typesafe` | Today's call, moved behind the interface | Yes |
| `command` | Runs a program the user names (an argument list, no shell). Writes the input as JSON to stdin and reads `{"probabilities": {"<rung id>": p, ...}}` from stdout. Time and size limits; stderr is ignored | Declared by the user |
| `openai-logprobs` | Asks an OpenAI-compatible endpoint for one letter naming the rung, and reads the probabilities of the letter tokens from log-probs | Yes, where the endpoint returns log-probs |
| `static` | Always one rung. For tests and as a baseline | n/a |

**Calibration is the point.** The policy treats confidence literally: a margin
of 0.1, a reset floor of 0.5, an automatic-upgrade threshold of 0.9. A model that
only says "I am 85% sure" is not saying that. So for an uncalibrated classifier:
automatic upgrades default to `suggest` mode, and the startup line says so. The
operator can still override both.

The question the classifier answers is built from the rung descriptions, so a
ladder with different rungs needs no code change.

### 3. Upstreams

Today everything goes to one Anthropic host. Add an optional `upstream` URL per
rung (default: the global upstream, itself a setting `ROUTER_UPSTREAM`). When
the router moves a request to a rung with its own upstream, it sends the
request there with the `model` field rewritten and the `anthropic-beta` header
adapted by the rung's `requestProfile`.

This supports **Anthropic-compatible gateways** (LiteLLM and similar), which
accept Anthropic Messages requests and translate to OpenAI, Gemini, a local
model and so on. Authentication is passed through, or taken from an environment
variable named in the rung (`upstreamKeyEnv`), never written in the preset.

Stated limits, so nobody is surprised:

- Cache behaviour across providers is a cold start. `switchTax` already prices
  that, given honest rates.
- Quality across providers is not comparable on one ladder; the operator orders
  the rungs.
- A request moved to another provider sends the conversation to that provider.
  The privacy page says so, and a rung with a non-default upstream is shown in the
  startup line.
- Providers whose authentication is request signing rather than a key (for
  example some cloud-hosted Claude endpoints) are out of scope for this step.

### 4. A measured way to trust a classifier

`tierwise eval <labels.jsonl>` scores a classifier against labelled turns: a
confusion table, a reliability table (stated confidence against how often it was
right), and what the router would have done and cost. This is the same procedure
the compact advisor needs for its thresholds.

The ledger holds no message text, deliberately, so the router cannot replay it.
Labelled inputs come from an explicit opt-in recording
(`ROUTER_RECORD_INPUTS=<path>`) that writes the classifier inputs of each turn to
a local file the user owns, off by default, mode `0600`, named in the startup
line. Whether to build recording at all is an open question below.

### 5. Public surface and stability

- **Documented contracts:** the preset schema (versioned), the `command`
  classifier's stdin and stdout format, and the ledger format
  (`docs/ledger.md`, versioned; unchanged unless a field is added).
- **Experimental until 1.0:** the `Classifier` interface and request profiles may
  change; the changelog says when.
- Every new setting is available through `tierwise config`, validated.

## Compatibility

A user who sets nothing gets the same ladder, names, prices, classifier and
behaviour as 0.2.7. Ledger tier values stay `haiku | sonnet | opus | fable`.
`ANTHROPIC_DEFAULT_*_MODEL`, `ROUTER_MIN_TIER`, `ROUTER_MAX_TIER` keep working.

## Plan (separate pull requests, in this order)

1. **Preset file, no behaviour change.** Move the four rungs, prices and
   descriptions into `presets/anthropic.json`; widen `Tier`; validate. Every
   existing test passes unchanged.
2. **Classifier interface.** Move `typesafe` behind it; add `static`. Selection
   setting; uncalibrated handling.
3. **`command` classifier**, with its limits and tests (timeouts, oversized output,
   bad JSON, a rung id that does not exist).
4. **`openai-logprobs` classifier.**
5. **`tierwise eval`** (and recording, if agreed).
6. **Per-rung upstreams**, with `docs/gateway.md` showing a LiteLLM setup.

## Testing

- Preset validation: every rejection case, and the shipped preset loads.
- A **classifier conformance suite** run against each built-in with a fake
  backend: a good answer, no answer, a timeout, probabilities that do not sum to
  one, an unknown rung. Each assertion mutation-checked, as elsewhere.
- Request profiles: per-rung reshaping applied only to the rung that names it.
- Upstream routing: a request moved to a rung with its own upstream reaches that
  upstream with the model rewritten, and the auth header is not logged.

## Open questions

1. **Contributions.** Will outside pull requests be welcome? It decides how much
   process (a code of conduct, review rules) to add alongside this.
2. **Widen `Tier` now, or keep four fixed names with configurable models?**
   Fixed names are far less work and cover "different models for haiku, sonnet,
   opus, fable". Arbitrary rungs cover other ladders. This design assumes the
   latter.
3. **Recording classifier inputs for `eval`.** Useful, but the first feature that
   writes conversation content to disk. Alternatively, `eval` could only run on
   files the user prepares by hand.
4. **Names.** Is "rung" the right word in settings and docs, or keep "tier"?
5. **Does the `command` classifier need Windows support** in its first version?
