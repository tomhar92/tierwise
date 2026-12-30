# Adapter Boundary Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move everything Claude Code-specific behind a `claude-code` adapter, with no change in behaviour, and a test that keeps the core from importing it.

**Architecture:** A core interface `HarnessAdapter` (`src/adapter.ts`) names the seams `server.ts` already uses. The Claude-specific modules move into `src/adapters/claude-code/`, which exports one `claudeCodeAdapter`. `server.ts` is the single wiring point that imports it; every other core module imports nothing from `src/adapters/`. A boundary test enforces that with a list of known violations that can only shrink.

**Tech Stack:** TypeScript on Node 24, `node:test`, the existing `npm test`, `npm run coverage` and `npm run check:pack`.

**Spec:** `docs/superpowers/specs/2026-12-11-extensibility-design.md`, section 1 and plan step 2.

## Global Constraints

- "no change in behaviour": every existing test passes with its assertions unchanged. The only edits allowed in existing tests are import paths, and in `test/unit/policy.test.ts` the one argument described in Task 2.
- `package.json` `engines.node` stays `>=24.0.0`; no new dependency.
- The core is `src/` outside `src/adapters/`, plus `bin/`. `src/server.ts` is the one core file allowed to import `src/adapters/claude-code/index.js`.
- Ledger lines, status line, notes, prices and settings are byte-for-byte the same as before.
- Coverage floors in `scripts/coverage-thresholds.json` must still pass without being lowered.
- Commits end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. The untracked `docs/superpowers/plans/2026-09-22-router-hardening.md` is never committed.

## Decisions this plan makes (the spec is silent or looser)

1. **`decide` takes `isReset: boolean`, not the message list.** `policy.ts` (core) imported `detectReset` from `reset.ts` (Claude-specific). The server now computes it through the adapter. This is why `policy.test.ts` changes one argument.
2. **`ConversationState.lastMark` becomes the opaque `ConversationMark` (`unknown`).** The adapter owns `MessageMark` and narrows it in one place.
3. **The adapter exposes today's seams one for one**, not the spec's single `parse()` returning `ParsedTurn`. Folding them into `parse()` waits for step 3 (neutral levels), which changes the `Tier` and model types that `ParsedTurn` carries; doing both now would mix a move with a redesign.
4. **`server.ts` imports the Claude adapter directly**, so the 100+ existing tests that call `createProxyServer({...})` stay as they are. Injecting the adapter through `createProxyServer` options is deferred to the step that adds a second adapter.

## Review Focus

- `POST /v1/messages?beta=true` (a query string) is still routed; `/v1/messages/count_tokens` is still forwarded untouched. Pinned in Task 4.
- A Claude Code side call (no `tools`) on a shared socket leaves the conversation state alone and is still logged. Pinned in Task 4.
- The first request on a fresh connection counts as a reset exactly as before (empty mark, any history). Pinned in Task 2.
- The boundary test must catch type-only imports, `export … from`, and dynamic `import()`, not just plain imports, or the boundary rots silently. Pinned in Task 1.
- The built package still runs from `dist/` with the new directory (an installed copy, not the source tree). Pinned in Task 3 by `npm run check:pack`.

---

### Task 1: The boundary test, with a shrinking list of violations

**Files:**
- Create: `test/unit/adapterBoundary.test.ts`

**Interfaces:**
- Produces: `KNOWN_VIOLATIONS: readonly string[]` inside the test file, each entry `"<core file> -> <module specifier>"`. Later tasks delete entries; the test fails if an entry no longer applies.

- [ ] **Step 1: Write the test.** Name: `the core imports nothing from an adapter`.
  - Walk `src/` and `bin/` recursively with `readdirSync`, skipping `src/adapters/`. For each `.ts` file, find every module specifier in `import … from "x"`, `import "x"`, `export … from "x"`, `import type … from "x"` and `import("x")`. Keep those whose resolved path contains `/adapters/`.
  - Assert the sorted list of `"<file> -> <specifier>"` equals `KNOWN_VIOLATIONS` (sorted), and when they differ, the failure message names which entries are missing from the list and which are now fixed.
  - Seed `KNOWN_VIOLATIONS` as `[]` for now.
- [ ] **Step 2: Add a second test, `the boundary check sees every kind of import`.** It runs the same specifier-finder on an inline string holding one of each form above (including a multi-line `import { a,\n b } from "./adapters/x.js"`) and asserts all five are found.
- [ ] **Step 3: Run `node scripts/test.mjs unit` (or `node --import tsx --test test/unit/adapterBoundary.test.ts`).** Expected: both pass (nothing imports `adapters/` yet, since it does not exist). Mutation check: temporarily add `import "./adapters/x.js";` to `src/margins.ts`; the first test must fail naming that file. Revert.
- [ ] **Step 4: Commit** `test: a boundary test for the adapter seam`.

---

### Task 2: `decide` stops reading message history

**Files:**
- Modify: `src/policy.ts:118` and its import on line 2; `src/server.ts:552`
- Modify (argument only): `test/unit/policy.test.ts` (every `decide(` call: the third argument)
- Test: `test/unit/policy.test.ts`

**Interfaces:**
- Produces: `decide(classification: ClassifyResult, state: ConversationState, isReset: boolean, pricing: PricingConfig, limits?: PolicyLimits): Decision`.
- Consumes: `detectReset(last: MessageMark | undefined, currentMessages: unknown[]): boolean` from `src/reset.ts` (unchanged until Task 3).

- [ ] **Step 1: Change the tests first.** In `policy.test.ts`, replace each third argument `currentMessages` with `detectReset(<that call's state>.lastMark, currentMessages)` (import `detectReset` from `../../src/reset.js`). For calls that build the state inline, bind the state to a local first. No assertion changes. Add the test `a request on a fresh connection is a reset, as before`: state with `lastMark: markMessages([])` and a non-empty history gives `isReset === true` through `detectReset`, and `decide` returns `upgraded-on-reset` for a confident opus answer from a sonnet state (the same shape as the existing reset tests).
- [ ] **Step 2: Run `node --import tsx --test test/unit/policy.test.ts`.** Expected: type errors or failures (the third parameter is still messages).
- [ ] **Step 3: Implement the new signature in `src/policy.ts`**; delete the `detectReset` import and use the parameter. In `src/server.ts` pass `detectReset(state.lastMark, messages)` (import it from `./reset.js` where `ranModelCommandSince` already comes from).
- [ ] **Step 4: Run `npm test`.** Expected: all pass, same count plus the one new test.
- [ ] **Step 5: Commit** `refactor: decide takes whether this is a reset, not the history`.

---

### Task 3: Move the Claude modules and make the mark opaque

**Files:**
- Move with `git mv` into `src/adapters/claude-code/`: `adaptRequest.ts`, `responseNote.ts`, `classifyInput.ts`, `usage.ts`, `reset.ts`, `conversationKey.ts`.
- Modify: `src/types.ts` (`MessageMark` moves out; add `ConversationMark`), `src/server.ts`, `src/upgradeNote.ts` if its imports change, and the import paths in these tests: `adaptRequest`, `classifyInput`, `conversationKey`, `identityNote`, `policy`, `reset`, `responseNote`, `usage` (all under `test/unit/`), plus any integration test or fixture that imports a moved file (find them with `grep -rln "src/\(adaptRequest\|responseNote\|classifyInput\|usage\|reset\|conversationKey\)\.js" test`).
- Create: `src/adapters/claude-code/messageMark.ts` holding `MessageMark` and `asMessageMark(mark: ConversationMark): MessageMark`.

**Interfaces:**
- Produces: in `src/types.ts`, `export type ConversationMark = unknown;` with a comment that only the adapter that wrote it may read it, and `ConversationState.lastMark: ConversationMark`. In `messageMark.ts`, `asMessageMark` returns `EMPTY_MARK`'s shape for a value that is not a mark object, so a state made before a mark existed still works.
- `IdentityNote` stays in `src/types.ts` (the ledger records it).

- [ ] **Step 1: Run `npm test` for a baseline** and record the test count.
- [ ] **Step 2: Move the six files with `git mv`; fix the relative imports inside them** (`../../types.js`, `../../upgradeNote.js`, and between the moved files). Update `server.ts` and the listed tests' import paths. Do not edit any assertion.
- [ ] **Step 3: Make the mark opaque.** Move `MessageMark` to `messageMark.ts`, add `ConversationMark`, and have `reset.ts`/`conversationKey.ts`/`ranModelCommandSince` callers go through `asMessageMark(state.lastMark)`. `src/server.ts` and `src/policy.ts` must not name `MessageMark`.
- [ ] **Step 4: Run the boundary test.** It now fails, because `src/server.ts` imports the moved modules directly. Confirm with `grep -rn "adapters/" src bin --include=*.ts | grep -v "^src/adapters/"` that `src/server.ts` is the only core file doing so (`policy.ts` was fixed in Task 2). Add one `"src/server.ts -> ./adapters/claude-code/<module>.js"` entry per import to `KNOWN_VIOLATIONS`; Task 4 replaces them all with the single wiring entry.
- [ ] **Step 5: Verify the build and the package.** `npm run typecheck`, `npm test` (same count as Step 1 plus Task 2's), `npm run build`, `npm run check:pack`. Expected: all pass, and `check:pack` still prints `package contents ok` and runs the installed copy (this covers the Review Focus line on the built package).
- [ ] **Step 6: Commit** `refactor: move the Claude Code modules under src/adapters/claude-code`.

---

### Task 4: `HarnessAdapter` and the `claude-code` adapter

**Files:**
- Create: `src/adapter.ts` (the interface), `src/adapters/claude-code/index.ts` (the implementation)
- Modify: `src/server.ts` (every call site named below), `src/types.ts` only if a type moves
- Test: `test/unit/claudeCodeAdapter.test.ts`, and the unchanged integration suite

**Interfaces:**
- Produces, in `src/adapter.ts`:
  ```ts
  export interface HarnessAdapter {
    readonly name: string;
    /** Is this the route whose requests the router decides on? Ignores a query string. */
    matches(method: string | undefined, url: string | undefined): boolean;
    /** Side calls carry no tools and must leave conversation state alone. */
    isSideCall(body: { tools?: unknown }): boolean;
    latestUserText(messages: unknown[]): string;
    /** The next step of a turn whose model was already settled. */
    isToolContinuation(messages: unknown[]): boolean;
    /** The last `limit` messages, sanitised for the classifier. */
    recentMessages(messages: unknown[], limit: number): JsonValue[];
    isReset(mark: ConversationMark, messages: unknown[]): boolean;
    userRanModelCommand(mark: ConversationMark, messages: unknown[]): boolean;
    /** Same request on another tier; mutates `body`. */
    retarget(body: Record<string, unknown>, tier: Tier): void;
    retargetBetaHeader(value: string, tier: Tier, model?: unknown): string | null;
    createNoteInjector(text: string): NoteInjector;
    injectNoteIntoJson(body: string, text: string): { body: string; injected: boolean };
    createUsageAccumulator(): UsageReader;
    createConversationStore(): ConversationStore;
    updateState: typeof updateState;
  }
  ```
  `NoteInjector`, `UsageReader` and `ConversationStore` are interfaces in `src/adapter.ts` listing exactly the public methods `server.ts` calls on `SseNoteInjector`, `UsageAccumulator` and the store today (read them in the moved files; add nothing).
- Produces, in `src/adapters/claude-code/index.ts`: `export const claudeCodeAdapter: HarnessAdapter`, each member a thin delegate to the moved function (`matches` implements `req.method === "POST" && requestPath(url) === "/v1/messages"` using the same query-stripping `requestPath` as `server.ts:780`, which moves with it).

- [ ] **Step 1: Write `test/unit/claudeCodeAdapter.test.ts`.** Tests, each with real values:
  - `matches ignores a query string`: `POST /v1/messages?beta=true` is true; `POST /v1/messages/count_tokens` and `GET /v1/messages` are false.
  - `a request with no tools is a side call, and one with tools is not`.
  - `retarget shapes a Haiku request the way adaptBodyForTier does`: for a body with a `thinking` block moved to `haiku`, `retarget` leaves `body` deep-equal to calling `adaptBodyForTier` on a copy.
  - `the adapter holds the whole Claude Code surface`: `Object.keys(claudeCodeAdapter)` includes every member of the interface (guards a member being dropped).
- [ ] **Step 2: Run them.** Expected: fail (module missing).
- [ ] **Step 3: Implement `src/adapter.ts` and `src/adapters/claude-code/index.ts`** as above, delegating only.
- [ ] **Step 4: Switch `server.ts` to the adapter.** One `import { claudeCodeAdapter } from "./adapters/claude-code/index.js";` and `const adapter = claudeCodeAdapter;`; replace each direct call (`isSideRequest`, `extractLatestUserText`, `isToolResultContinuation`, `sanitizeForClassifier(messages.slice(-6))` → `adapter.recentMessages(messages, 6)`, `detectReset`, `ranModelCommandSince`, `adaptBodyForTier`, `adaptBetaHeader`, `new SseNoteInjector`, `injectNoteIntoJsonResult`, `new UsageAccumulator`, `createConversationStore`, `updateState`, and the `/v1/messages` route test). Remove the now-unused direct imports of moved modules.
- [ ] **Step 5: Set `KNOWN_VIOLATIONS` to the single allowed wiring entry** `"src/server.ts -> ./adapters/claude-code/index.js"`, and give the boundary test a one-line comment saying why that entry exists and that the step adding a second adapter removes it. Rule in the test: any entry other than that one fails.
- [ ] **Step 6: Pin the Review Focus behaviours** with `test/integration/server.test.ts`-style cases only if not already covered; check first with `grep -n "beta=true\|count_tokens\|side" test/integration/*.test.ts`. If they exist and pass unchanged, add nothing. Otherwise add the missing one: a `POST /v1/messages?beta=true` reaches the fake upstream and is answered; a no-tools request on a socket that already has a conversation leaves the next real turn's ledger line unchanged from before (no extra turn counted).
- [ ] **Step 7: Run `npm test`, `npm run coverage`, `npm run coverage:integration`, `npm run build`, `npm run check:pack`.** Expected: all pass, floors unchanged. Mutation check: delete one delegate (for example make `isSideCall` return `false`); the adapter test and at least one integration test must fail. Restore.
- [ ] **Step 8: Commit** `refactor: put the Claude Code seams behind a HarnessAdapter`.

---

### Task 5: Say where things live

**Files:**
- Modify: `CONTRIBUTING.md` (a short "Where code goes" section), `README.md` only if it names a moved path (check with `grep -n "src/\(adaptRequest\|reset\|usage\|responseNote\|classifyInput\|conversationKey\)" README.md CONTRIBUTING.md`)

- [ ] **Step 1: Add the section.** Three or four sentences: the core is `src/` outside `src/adapters/`; `src/adapters/claude-code/` is everything specific to Claude Code and its wire format; `test/unit/adapterBoundary.test.ts` fails when the core imports from an adapter; `server.ts` is the one wiring point for now.
- [ ] **Step 2: Fix any moved path found by the grep.** If none, say so in the commit message.
- [ ] **Step 3: No changelog entry** (no user-visible change); the PR description says so.
- [ ] **Step 4: Run `npm test`; commit** `docs: say where adapter code lives`.
- [ ] **Step 5: Open the PR** titled `refactor: put the Claude Code surface behind an adapter (roadmap step 2)`, listing the four decisions above, the test counts before and after, and the mutation checks. Merge when `ci` is green and the user says so.

---

## Self-review

- **Spec coverage:** "Everything in the Claude-specific table moves behind a `claude-code` adapter" (Task 3 and 4: `adaptRequest`, `responseNote`, `reset`, `conversationKey`, `classifyInput`, `usage`, the route). `bin/router.ts` launching and the status line stay with the harness, as the spec says; they are not moved in this step. "The core imports nothing from the adapter" (Task 1, 4). "Existing tests pass unchanged" (Global Constraints; the one exception is named). "Adapter output for recorded request shapes is the same" (Task 4, `retarget` against `adaptBodyForTier`, plus the unchanged adaptRequest tests). `parse()`/`ParsedTurn`, `injectNote` on a stream and `readUsage` as single methods are deliberately left for later (Decision 3).
- **Types:** `ConversationMark` (Task 3) is what `isReset` and `userRanModelCommand` take (Task 4) and what `decide`'s caller passes through `detectReset` (Task 2). `decide`'s third parameter is `isReset: boolean` in Tasks 2 and 4.
- **Order:** every task leaves `npm test` green; the boundary test is added first and tightens as the work lands.
- **Proportion:** five tasks, no function bodies; the work is mostly moves and delegates.
