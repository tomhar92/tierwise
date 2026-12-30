import { anthropicErrorBody, describeNetworkError, OutageLog } from "./networkError.js";
import { invalidUpgradeSettings } from "./config.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { detectReset, ranModelCommandSince } from "./adapters/claude-code/reset.js";
import { createConversationStore, updateState } from "./adapters/claude-code/conversationKey.js";
import type { ConversationStore } from "./adapters/claude-code/conversationKey.js";
import { decide, DEFAULT_LIMITS, type PolicyLimits } from "./policy.js";
import { computeMargins } from "./margins.js";
import { classifyTurn, type ClassifyInput, type ClassifyOptions } from "./classify.js";
import { DEFAULT_PRICING, tierForModel, computeCostUsd, unfamiliarModelNote, warnIfPricesStale } from "./pricing.js";
import { adaptBetaHeader, adaptBodyForTier } from "./adapters/claude-code/adaptRequest.js";
import { appendLedgerLine, type LedgerLine } from "./ledger.js";
import { classifierCostUsd, classifierRates as envClassifierRates, type ClassifierRates } from "./classifierCost.js";
import {
  extractLatestUserText,
  isSideRequest,
  isToolResultContinuation,
  sanitizeForClassifier,
} from "./adapters/claude-code/classifyInput.js";
import { buildAutoUpgradeNoticeText, buildResetUpgradeNoticeText, buildUpgradeNoticeText } from "./upgradeNote.js";
import { SseNoteInjector, injectNoteIntoJsonResult } from "./adapters/claude-code/responseNote.js";
import { UsageAccumulator, type UsageTotals } from "./adapters/claude-code/usage.js";
import { isMainModule } from "./isMainModule.js";
import type { PricingConfig, Tier, ClassifyResult, ConversationState, IdentityNote } from "./types.js";

export interface ServerOptions {
  upstream?: string;
  ledgerPath?: string;
  /** Called with every turn's ledger line after it is recorded, whether or
   * not the ledger write succeeded. The status line is fed from here. */
  onTurn?: (line: LedgerLine) => void;
  /** Classifier prices for the ledger's cost field. Defaults to the
   * environment (see classifierCost.ts). */
  classifierRates?: ClassifierRates;
  pricing?: PricingConfig;
  classify?: (input: ClassifyInput, options?: ClassifyOptions) => Promise<ClassifyResult | null>;
  /** Hard cap on a buffered request body. Default 64 MiB, or
   * ROUTER_MAX_BODY_BYTES. */
  maxBodyBytes?: number;
  /** Policy limits for this server. Defaults to the environment-derived
   * DEFAULT_LIMITS read at startup. */
  limits?: PolicyLimits;
}

export class BodyTooLargeError extends Error {
  constructor() {
    super("request body exceeds the configured limit");
    this.name = "BodyTooLargeError";
  }
}

// Headers that describe the *transport* framing of the upstream response
// rather than its content. Forwarding them verbatim is wrong here: fetch
// (undici) auto-decompresses gzip/deflate/br bodies but leaves the
// original `content-encoding`/`content-length` in `response.headers`, so
// blindly copying them makes our response claim to be compressed (or a
// stale byte length) when the bytes we actually wrote are plain and a
// different length. `transfer-encoding`/`connection` are similarly
// per-hop, not per-resource, and Node's http server manages them itself.
const HOP_BY_HOP_RESPONSE_HEADERS = [
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
];

// Per-hop request headers. Node's fetch rejects some of them outright
// (`invalid keep-alive header`, `invalid transfer-encoding header`), which
// turned an ordinary chunked upload or a client that sends Keep-Alive into
// a 502. They describe the client-to-proxy connection, not the request, so
// the upstream connection must not inherit them. Headers the client names
// in `Connection` are per-hop too (RFC 9110 section 7.6.1).
const HOP_BY_HOP_REQUEST_HEADERS = [
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
];

function upstreamRequestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(", "));
  }
  const named = (headers.get("connection") ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of [...HOP_BY_HOP_REQUEST_HEADERS, ...named, "host", "content-length"]) {
    headers.delete(name);
  }
  return headers;
}

// res.write() returns false once its buffer is full; ignoring that let a
// slow client make the proxy hold the whole response in memory. A client
// that goes away never drains, so "close" also releases the wait.
function writeWithBackpressure(res: ServerResponse, chunk: string | Uint8Array): Promise<void> {
  if (res.write(chunk)) return Promise.resolve();
  return new Promise((resolve) => {
    const release = () => {
      res.off("drain", release);
      res.off("close", release);
      resolve();
    };
    res.once("drain", release);
    res.once("close", release);
  });
}

// The ledger is bookkeeping; the turn it describes has already been
// delivered by the time it is written. A full disk or a bad path must not
// surface as a router error on a finished response.
function recordLedger(path: string, line: LedgerLine): void {
  try {
    appendLedgerLine(path, line);
  } catch (err) {
    console.warn(
      `tierwise: could not write ledger ${path}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** The identity note belongs on the first ledger line of a state, once. */
function takeIdentityNote(state: ConversationState): { identity?: IdentityNote } {
  const identity = state.identityNote;
  delete state.identityNote;
  return identity ? { identity } : {};
}

function requestPath(url: string | undefined): string {
  // Matching `req.url === "/v1/messages"` failed on any query string, so
  // a client appending `?beta=true` got a 404 from a proxy whose whole
  // job is to be transparent. Parse against a dummy origin so only the
  // pathname decides routing.
  try {
    return new URL(url ?? "/", "http://router.invalid").pathname;
  } catch {
    return "/";
  }
}

const DEFAULT_MAX_BODY_BYTES = 67108864;

function resolveMaxBodyBytes(options: ServerOptions): number {
  if (options.maxBodyBytes !== undefined) {
    return Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
      ? options.maxBodyBytes
      : DEFAULT_MAX_BODY_BYTES;
  }
  const envLimit = Number(process.env.ROUTER_MAX_BODY_BYTES);
  // Number("") is 0, not NaN, so an env var set to an empty string (a blank
  // .env line, or a shell export of an unset variable) must not pass this
  // check - otherwise every request with a body gets capped at 0 bytes.
  return Number.isFinite(envLimit) && envLimit > 0 ? envLimit : DEFAULT_MAX_BODY_BYTES;
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > limit) {
        // Reject without destroying req: req and res share a socket, so
        // destroying it here fires res's own "close" handler before this
        // rejection reaches run.catch, which marks the request as aborted
        // and skips the BodyTooLargeError branch entirely - the client got
        // a connection reset instead of the 413 below. Dropping (not
        // buffering) the remaining chunks still bounds memory; run.catch
        // closes the connection once the 413 response has been sent.
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function describeRejection(status: number, body: string): string {
  try {
    const { error } = JSON.parse(body) as { error?: { type?: unknown; message?: unknown } };
    const type = typeof error?.type === "string" ? error.type : "error";
    const message = typeof error?.message === "string" ? `: ${error.message.slice(0, 200)}` : "";
    return `HTTP ${status} ${type}${message}`;
  } catch {
    return `HTTP ${status}`;
  }
}

// Both the routed path and the unknown-model bail-out path need to forward
// the request and stream the response back untouched - factored out so
// neither can drift from the other's header-stripping/decompression
// handling.
async function forwardAndStream(
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  upstream: string,
  signal: AbortSignal,
  rewrittenToTier?: Tier,
  notice?: string
): Promise<{ response: Response; usage: UsageTotals; noticeShown: boolean; rejection?: string }> {
  const upstreamHeaders = upstreamRequestHeaders(req);
  const betas = upstreamHeaders.get("anthropic-beta");
  if (rewrittenToTier && betas) {
    const adapted = adaptBetaHeader(betas, rewrittenToTier, (body as { model?: unknown } | null)?.model);
    if (adapted === null) upstreamHeaders.delete("anthropic-beta");
    else upstreamHeaders.set("anthropic-beta", adapted);
  }

  const response = await fetch(`${upstream}/v1/messages`, {
    method: "POST",
    headers: upstreamHeaders,
    body: JSON.stringify(body),
    signal,
  });

  const responseHeaders = Object.fromEntries(response.headers.entries());
  for (const header of HOP_BY_HOP_RESPONSE_HEADERS) delete responseHeaders[header];
  res.writeHead(response.status, responseHeaders);

  const accumulator = new UsageAccumulator();
  const contentType = response.headers.get("content-type") ?? "";
  const addNotice = notice !== undefined && response.ok && response.body !== null;
  let noticeShown = false;
  let errorText = "";
  if (addNotice && contentType.includes("text/event-stream")) {
    const injector = new SseNoteInjector(notice);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      accumulator.push(text);
      await writeWithBackpressure(res, injector.push(text));
    }
    await writeWithBackpressure(res, injector.flush());
    noticeShown = injector.wasInjected;
  } else if (addNotice && contentType.includes("json")) {
    const text = await response.text();
    accumulator.push(text);
    const result = injectNoteIntoJsonResult(text, notice);
    noticeShown = result.injected;
    await writeWithBackpressure(res, result.body);
  } else if (response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writeWithBackpressure(res, value);
      const text = decoder.decode(value, { stream: true });
      accumulator.push(text);
      if (!response.ok && errorText.length < 4000) errorText += text;
    }
  }
  res.end();
  // A request the router moved to another model and that was refused is the
  // router's to report: the client only sees the upstream's own error.
  const rejection = !response.ok && rewrittenToTier ? describeRejection(response.status, errorText) : undefined;
  return { response, usage: accumulator.finalize(), noticeShown, rejection };
}

// Anything this proxy does not reason about must reach Anthropic
// unchanged. 404ing it made the router opaque for every endpoint except
// the one it rewrites - notably /v1/messages/count_tokens, which the
// client needs for context accounting.
export async function passThroughRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions,
  signal: AbortSignal
): Promise<void> {
  const upstream = resolveUpstream(options);
  const maxBodyBytes = resolveMaxBodyBytes(options);
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  const bodyBuffer = hasBody ? await readBody(req, maxBodyBytes) : undefined;
  const body = bodyBuffer ? new Uint8Array(bodyBuffer) : undefined;

  const upstreamHeaders = upstreamRequestHeaders(req);

  const response = await fetch(`${upstream}${req.url ?? "/"}`, {
    method,
    headers: upstreamHeaders,
    body,
    signal,
  });

  const responseHeaders = Object.fromEntries(response.headers.entries());
  for (const header of HOP_BY_HOP_RESPONSE_HEADERS) delete responseHeaders[header];
  res.writeHead(response.status, responseHeaders);

  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writeWithBackpressure(res, value);
    }
  }
  res.end();
}

export async function handleMessages(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions = {},
  signal: AbortSignal = new AbortController().signal,
  conversations: ConversationStore = createConversationStore(),
  classifierOutage: OutageLog = new OutageLog(),
  noticedModels: Set<string> = new Set()
): Promise<void> {
  const upstream = resolveUpstream(options);
  const ledgerPath =
    options.ledgerPath ?? process.env.ROUTER_LEDGER_PATH ?? "./router-ledger.jsonl";
  const record = (line: LedgerLine): void => {
    recordLedger(ledgerPath, line);
    options.onTurn?.(line);
  };
  const pricing = options.pricing ?? DEFAULT_PRICING;
  const classifierRates = options.classifierRates ?? envClassifierRates(process.env);
  const classify = options.classify ?? classifyTurn;
  const maxBodyBytes = resolveMaxBodyBytes(options);
  const limits = options.limits ?? DEFAULT_LIMITS;

  const bodyBuf = await readBody(req, maxBodyBytes);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(bodyBuf.toString("utf8"));
  } catch {
    refuse(res, 400, "invalid_request_error", INVALID_BODY_MESSAGE);
    return;
  }
  // JSON.parse accepts plenty of syntactically-valid bodies that aren't a
  // Messages API request object - `null`, `"foo"`, `42`, `[]`. Those all
  // slip past the try/catch above and then throw on `body.model` below
  // (or silently proceed with nonsense), so reject them here with the same
  // clean 400 rather than letting them fall through to the 502 catch-all.
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    refuse(res, 400, "invalid_request_error", INVALID_BODY_MESSAGE);
    return;
  }

  const requestedModel: unknown = body.model;
  const requestedTier = tierForModel(pricing, requestedModel);
  if (requestedTier && typeof requestedModel === "string" && !noticedModels.has(requestedModel)) {
    noticedModels.add(requestedModel);
    const note = unfamiliarModelNote(pricing, requestedModel, requestedTier);
    if (note) console.warn(`tierwise: ${note}`);
  }

  // Claude Code's own side calls (quota ping, prompt summaries, web-page
  // summarizers) carry no tools and share sockets with the main thread.
  // Forward them untouched and leave the conversation state alone: counting
  // one as a turn would bill a classifier call for it and make the next
  // real turn look like a reset. They still cost money, so they are logged.
  if (isSideRequest(body)) {
    const { response, usage } = await forwardAndStream(req, res, body, upstream, signal);
    if (response.ok) {
      const cost =
        requestedTier === null
          ? null
          : computeCostUsd(
              pricing,
              requestedTier,
              usage.inputTokens,
              usage.outputTokens,
              usage.cacheCreationTokens,
              usage.cacheReadTokens
            );
      record({
        v: 2,
        ts: new Date().toISOString(),
        conversationKey: "side-request",
        probabilities: {} as Record<Tier, number>,
        confidence: null,
        downgradeMargin: 0,
        upgradeMargin: 0,
        decision: "side-request",
        resetDetected: false,
        suggestedUpgradeTo: null,
        suggestedUpgradeCostUsd: null,
        actualModel: String(requestedModel ?? ""),
        actualTier: requestedTier,
        turnsOnCurrentTier: 0,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        cacheReadTokens: usage.cacheReadTokens,
        actualCostUsd: cost,
        counterfactualNoRoutingCostUsd: cost,
      });
    }
    return;
  }

  // An unrecognized model is not a routing decision we are able to make:
  // we cannot price it, cannot compare tiers against it, and must not
  // guess - the previous `?? "sonnet"` default is what made every dated
  // model ID silently route as Sonnet. Forward it untouched, skip the
  // (billed) classifier call entirely, and still record the turn so the
  // report can surface how often this happens. A run full of
  // `unknown-model` lines means the alias table needs a new entry.
  const messages: unknown[] = Array.isArray(body.messages) ? body.messages : [];

  if (requestedTier === null) {
    const state = conversations.getOrInitState(req.socket, "sonnet", messages);
    const { response, usage } = await forwardAndStream(req, res, body, upstream, signal);
    if (response.ok) {
      // The turn still happened and still grew the conversation, even
      // though we couldn't price or route it - lastMark must move
      // forward so the *next* turn's detectReset() compares against this
      // turn's messages instead of the socket's initial `[]`. Leaving it
      // stale made any turn right after an unknown-model turn look like a
      // reset, which bypasses decide()'s margin/sticky/break-even
      // safeguards. decisionTier is state.currentTier (unchanged) because
      // this turn made no tier decision to record.
      updateState(
        state,
        state.currentTier,
        {
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          cache_creation_input_tokens: usage.cacheCreationTokens,
          cache_read_input_tokens: usage.cacheReadTokens,
        },
        messages
      );

      record({
        v: 2,
        ts: new Date().toISOString(),
        conversationKey: state.connectionId,
        probabilities: {} as Record<Tier, number>,
        confidence: null,
        downgradeMargin: 0,
        upgradeMargin: 0,
        decision: "unknown-model",
        resetDetected: false,
        ...takeIdentityNote(state),
        suggestedUpgradeTo: null,
        suggestedUpgradeCostUsd: null,
        actualModel: String(requestedModel ?? ""),
        actualTier: null,
        turnsOnCurrentTier: 0,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        cacheReadTokens: usage.cacheReadTokens,
        actualCostUsd: null,
        counterfactualNoRoutingCostUsd: null,
      });
    }
    return;
  }

  // tierForModel only returns non-null for a non-empty string model, so
  // everything past this guard can treat the request's model as a plain
  // string rather than the `unknown` it started as.
  const requestedModelString = requestedModel as string;
  const state = conversations.getOrInitState(req.socket, requestedTier, messages);

  // Claude Code re-sends whatever tier it thinks the session is on. If that
  // no longer matches what we tracked last turn, the user changed it
  // out-of-band (e.g. `/model opus`) - honor that immediately instead of
  // silently sticking to the router's last pick below. The cache is being
  // rebuilt by the model change regardless, so there's no switch-tax reason
  // to fight it.
  //
  // The mutation below is provisional, for this turn's decide()/margin
  // computation only - it's restored right after targetTier is settled
  // (see below). The *permanent* currentTier transition, and the
  // turnsOnCurrentTier reset/accumulate bookkeeping that goes with it, must
  // go through updateState()'s own comparison against the real pre-turn
  // tier, and only once we know the turn actually succeeded (the
  // upstreamResponse.ok guard further down). Mutating state.currentTier
  // here and leaving it mutated would both double up that bookkeeping and,
  // on a failed upstream call, permanently poison routing state for a turn
  // that never happened.
  //
  // Likewise, state.lastRequestedTier is only committed once we know the
  // turn succeeded (alongside currentTier, further down). If a manual
  // switch's first attempt gets rate-limited or otherwise fails, Claude
  // Code will resend the same requested model on retry - committing
  // lastRequestedTier here unconditionally would mark that switch as
  // "already seen" after the failed attempt, so the retry would silently
  // stop being recognized as a manual change and fall back to pure
  // policy-driven routing instead of honoring it.
  const previousTier = state.currentTier;
  // Re-selecting the model Claude Code already asks for changes nothing in the
  // request except the command it leaves in the history, and it is how the user
  // takes back a conversation the router moved.
  const userChangedModel =
    requestedTier !== state.lastRequestedTier || ranModelCommandSince(state.lastMark, messages);
  if (userChangedModel) {
    state.currentTier = requestedTier;
  }

  const latestUserMessage = extractLatestUserText(messages);

  // The turn the user changes the model is the user's call: no classifier
  // opinion (and no billed call) on it, and the choice is pinned below.
  const manualSwitch = userChangedModel;

  // A tool-result continuation is the next step of a turn whose tier was
  // already settled; asking the classifier again costs a call per step and
  // could only trigger a mid-loop switch. Hold, and log it as its own
  // decision so it is not mistaken for a classifier failure.
  const skipped = isToolResultContinuation(messages);

  // Passing the request signal means a client disconnect cancels the
  // classification too, instead of leaving a billed request in flight.
  let classifierFailure: string | undefined;
  const classification = skipped || manualSwitch
    ? null
    : await classify(
        {
          recentMessages: sanitizeForClassifier(messages.slice(-6)),
          latestUserMessage,
        },
        { signal, onFailure: (reason) => (classifierFailure = reason) }
      );
  if (!classification && !skipped && !manualSwitch) {
    if (classifierOutage.failed()) {
      console.warn(
        `tierwise: the classifier did not answer (${classifierFailure ?? "no reason given"}). The model will not be switched until it does; the current one stays.`
      );
    }
  } else if (classification && classifierOutage.succeeded()) {
    console.warn("tierwise: the classifier is answering again; routing has resumed");
  }

  const marginInfo = classification
    ? computeMargins(classification.probabilities, state.currentTier, {
        min: limits.minTier,
        max: limits.maxTier,
      })
    : null;

  const decision = classification
    ? decide(classification, state, detectReset(state.lastMark, messages), pricing, limits)
    : ({ kind: "held" } as const);

  const isSwitch =
    decision.kind === "downgraded" ||
    decision.kind === "downgraded-on-reset" ||
    decision.kind === "upgraded-on-reset" ||
    decision.kind === "upgraded";

  // A "held" (or upgrade-suggested, which leaves the switch to the user) decision
  // means: stay on the tier the router already put this conversation on,
  // not "revert to whatever Claude Code's own request happens to say" -
  // Claude Code keeps resending its own default every turn, so falling
  // back to `requestedModel` here undid every downgrade after exactly one
  // turn and paid the cache-rebuild tax again going back.
  const targetTier: Tier = isSwitch ? decision.to : state.currentTier;

  // Undo the provisional mutation above now that this turn's decision is
  // locked in. state.currentTier goes back to reflecting reality (the tier
  // the last *successful* turn actually ended on) until updateState()
  // applies the real transition below.
  state.currentTier = previousTier;

  let outgoingModel = requestedModelString;
  // Only touch the model when routing actually decided to move tiers. A
  // `held` decision means "leave this turn alone"; rewriting anyway
  // clobbers an exact pin (claude-opus-5-20260101) with the bare tier
  // alias, silently changing which snapshot serves the turn while the
  // ledger records it as a no-op.
  if (targetTier !== requestedTier) {
    outgoingModel = pricing.modelAlias[targetTier];
    body.model = outgoingModel;
    adaptBodyForTier(body, targetTier);
  }

  // Router notes are shown to the user under the model's reply, not
  // injected into what the model sees: the request goes upstream unchanged,
  // so the cache is untouched and the message does not depend on the model
  // choosing to repeat it. A note is decided here, on the classified
  // request, but kept on the conversation until a reply ends normally:
  // that reply is often several tool-result requests later, and those are
  // never classified. A newly classified turn replaces a waiting suggestion.
  // A note about a switch the router already made waits until it is shown, or
  // until the conversation moves again or the user picks a model.
  const waiting = state.pendingNotice;
  let notice = waiting;
  let applied = state.pendingNoticeApplied === true;
  if (manualSwitch) {
    notice = undefined;
    applied = false;
  } else if (classification) {
    const appliedNotice =
      decision.kind === "upgraded-on-reset" && decision.to !== requestedTier
        ? buildResetUpgradeNoticeText(decision.to, requestedTier)
        : decision.kind === "upgraded"
          ? buildAutoUpgradeNoticeText(decision.to, previousTier, decision.estimatedCostUsd)
          : undefined;
    if (appliedNotice) {
      notice = appliedNotice;
      applied = true;
    } else if (!applied || isSwitch) {
      // In auto mode the router has already acted on every upgrade worth its cost,
      // so a suggestion is a verdict it reached, not news, and by the time it is
      // shown the turn it was about is over. The status line and the ledger still
      // carry it. Someone who chose `suggest` asked to be told.
      notice =
        decision.kind === "upgrade-suggested" && limits.upgradeMode === "suggest"
          ? buildUpgradeNoticeText(decision.to, decision.estimatedCostUsd)
          : undefined;
      applied = false;
    }
  }

  const { response: upstreamResponse, usage, noticeShown, rejection } = await forwardAndStream(
    req, res, body, upstream, signal, targetTier !== requestedTier ? targetTier : undefined, notice
  );
  if (rejection) {
    console.warn(`tierwise: ${outgoingModel} rejected the request the router moved to it (${rejection})`);
  }
  // Only a turn that happened changes what is waiting: a note about a switch
  // whose request failed would describe something that never took place. A
  // request that ran meanwhile and left a newer note keeps it.
  if (upstreamResponse.ok && state.pendingNotice === waiting) {
    state.pendingNotice = noticeShown ? undefined : notice;
    state.pendingNoticeApplied = !noticeShown && applied;
  }

  const actualModel = outgoingModel;
  const actualTier = tierForModel(pricing, actualModel) ?? targetTier;

  // A non-2xx upstream response (rate limit, auth failure, malformed
  // request, ...) didn't deliver a real turn - the conversation didn't
  // advance and there's no trustworthy usage to log. Recording it as if it
  // had would poison both the sticky-tier state and the cost report.
  if (upstreamResponse.ok) {
    state.lastRequestedTier = requestedTier;
    if (manualSwitch) state.pinnedByUser = true;
    updateState(
      state,
      actualTier,
      {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cache_creation_input_tokens: usage.cacheCreationTokens,
        cache_read_input_tokens: usage.cacheReadTokens,
      },
      messages
    );

    const actualCostUsd = computeCostUsd(
      pricing,
      actualTier,
      usage.inputTokens,
      usage.outputTokens,
      usage.cacheCreationTokens,
      usage.cacheReadTokens
    );

    // The counterfactual answers "what would this turn have cost with no
    // router at all", i.e. staying on `requestedTier` forever. A mid-session
    // switch ("downgraded" or "upgraded") is where *this turn's* cache-write
    // tokens exist only because the router itself just switched models - in
    // the no-router world the session never left `requestedTier`, so that
    // prefix would still have been warm (a cache *read*, at requestedTier's
    // much cheaper rate) rather than rebuilt. Reset-triggered switches don't
    // get this treatment: the reset (session start, `/clear`, `/compact`)
    // invalidates the cache regardless of the router, so the no-router world
    // pays that same rebuild too.
    const routerCausedRebuild = decision.kind === "downgraded" || decision.kind === "upgraded";
    const counterfactualCacheReadTokens = routerCausedRebuild
      ? usage.cacheReadTokens + usage.cacheCreationTokens
      : usage.cacheReadTokens;
    const counterfactualCacheCreationTokens = routerCausedRebuild ? 0 : usage.cacheCreationTokens;
    const counterfactualNoRoutingCostUsd = computeCostUsd(
      pricing,
      requestedTier,
      usage.inputTokens,
      usage.outputTokens,
      counterfactualCacheCreationTokens,
      counterfactualCacheReadTokens
    );

    record({
      v: 2,
      ts: new Date().toISOString(),
      conversationKey: state.connectionId,
      probabilities: classification?.probabilities ?? ({} as Record<Tier, number>),
      confidence: classification?.confidence ?? null,
      downgradeMargin: marginInfo?.downgradeMargin ?? 0,
      upgradeMargin: marginInfo?.upgradeMargin ?? 0,
      decision: classification
        ? decision.kind
        : manualSwitch
          ? "manual-switch"
          : skipped
            ? "skipped-tool-result"
            : "classifier-unavailable",
      resetDetected:
        decision.kind === "downgraded-on-reset" || decision.kind === "upgraded-on-reset",
      ...takeIdentityNote(state),
      ...(notice !== undefined && { note: noticeShown ? ("shown" as const) : ("held" as const) }),
      suggestedUpgradeTo: decision.kind === "upgrade-suggested" ? decision.to : null,
      suggestedUpgradeCostUsd:
        decision.kind === "upgrade-suggested" ? decision.estimatedCostUsd : null,
      actualModel,
      actualTier,
      turnsOnCurrentTier: state.turnsOnCurrentTier,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      cacheReadTokens: usage.cacheReadTokens,
      actualCostUsd,
      counterfactualNoRoutingCostUsd,
      ...(classification?.usage && {
        classifierInputTokens: classification.usage.inputTokens,
        classifierOutputTokens: classification.usage.outputTokens,
        classifierCostUsd: classifierCostUsd(classification.usage, classifierRates),
      }),
    });
  }
}

/** Refuses a request in the shape Anthropic uses for errors, so Claude Code
 * shows the message instead of an unfamiliar body. The message says what was
 * wrong and what to do about it. */
const INVALID_BODY_MESSAGE =
  "the request body is not a JSON object, so it cannot be a Messages API request. Send an object with at least model and messages.";

function refuse(res: ServerResponse, status: number, type: string, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ type: "error", error: { type, message: `tierwise: ${message}` } }));
}

// This proxy has no auth of its own, so the risk here is not stolen
// Anthropic credentials - it is that any local process, including a page
// in a browser the user already has open, can drive billed TypeSafe
// classifier calls and grow the ledger through this machine. A simple
// cross-origin POST needs no preflight, so the cheap defence is to
// require JSON and refuse anything carrying browser provenance. No CLI
// client sends either header.
function rejectsAsBrowserRequest(req: IncomingMessage, res: ServerResponse): boolean {
  const site = req.headers["sec-fetch-site"];
  const looksLikeBrowser =
    req.headers.origin !== undefined || (typeof site === "string" && site !== "none");
  if (!looksLikeBrowser) return false;
  refuse(
    res,
    403,
    "permission_error",
    "refused a request that came from a web page (it carried an Origin or Sec-Fetch-Site header). tierwise only serves programs on this machine, such as Claude Code, so a website cannot spend your key through it."
  );
  return true;
}

export function createProxyServer(options: ServerOptions = {}) {
  const conversations = createConversationStore();
  const classifierOutage = new OutageLog();
  const noticedModels = new Set<string>();
  return createServer((req, res) => {
    if (rejectsAsBrowserRequest(req, res)) return;
    // A client that hangs up mid-turn should not leave us paying for a
    // generation nobody will read. `writableFinished` distinguishes a
    // normal end-of-response close from a real disconnect.
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort(new Error("client_disconnected"));
    });

    const routed = req.method === "POST" && requestPath(req.url) === "/v1/messages";
    if (routed) {
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (!contentType.includes("application/json")) {
        refuse(res, 415, "invalid_request_error", "requests to /v1/messages must have the content type application/json.");
        return;
      }
    }

    const run = routed
      ? handleMessages(req, res, options, abort.signal, conversations, classifierOutage, noticedModels)
      : passThroughRequest(req, res, options, abort.signal);

    run.catch((err) => {
      // The client going away is not a proxy error - there is nobody left
      // to tell, and the socket is already gone.
      if (abort.signal.aborted) return;
      // Expected oversized-body rejections don't log as errors.
      if (err instanceof BodyTooLargeError) {
        if (!res.headersSent) {
          // The client may still be mid-upload - readBody stopped
          // buffering but left the socket open, so refuse to keep it alive
          // (the unread remainder would otherwise corrupt the next
          // pipelined request) and drop it once the response is flushed.
          refuse(
            res,
            413,
            "request_too_large",
            `the request is larger than the ${resolveMaxBodyBytes(options)}-byte limit. To raise it, set ROUTER_MAX_BODY_BYTES (in bytes) in the environment tierwise runs in`,
            { connection: "close" }
          );
          res.on("finish", () => req.destroy());
        }
        return;
      }
      const network = describeNetworkError(err);
      if (network) console.warn(`tierwise: ${network}`);
      else console.error("router error", err);
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(anthropicErrorBody(
          network ?? "hit an unexpected error handling this request. The details are in the terminal where tierwise is running; if it keeps happening, please report it at https://github.com/tomhar92/tierwise/issues"
        ));
        return;
      }
      res.destroy(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

const HOSTED_BACKEND_HOST = "api.typesafe.ai";
const ANTHROPIC_UPSTREAM = "https://api.anthropic.com";

/** Where requests are sent: the option, then ROUTER_UPSTREAM, then Anthropic. */
export function resolveUpstream(options: { upstream?: string }, env: NodeJS.ProcessEnv = process.env): string {
  const configured = options.upstream ?? env.ROUTER_UPSTREAM?.trim();
  return (configured || ANTHROPIC_UPSTREAM).replace(/\/+$/, "");
}

function parseUpstream(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Said at startup whenever requests are not going to Anthropic. The upstream
 * receives the client's own credentials along with every conversation, so an
 * address that is not this machine gets a plain warning. Only the origin is
 * ever printed: never a path, a query or a user name. */
export function upstreamNotice(env: NodeJS.ProcessEnv): string | null {
  const configured = env.ROUTER_UPSTREAM?.trim();
  if (!configured) return null;
  const url = parseUpstream(configured);
  if (!url || url.origin === ANTHROPIC_UPSTREAM) return null;
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  return loopback
    ? `tierwise: sending requests to ${url.origin} (ROUTER_UPSTREAM), not api.anthropic.com`
    : `tierwise: warning: ROUTER_UPSTREAM sends your Anthropic credentials and conversations to ${url.origin}, not api.anthropic.com. Only use an address you trust.`;
}

/**
 * Configuration problems worth telling the operator about before the
 * first turn rather than one warning line per turn forever. A missing
 * TYPESAFE_API_KEY currently surfaces only as the TypeSafeClient
 * constructor throwing inside classifyTurn's catch, which degrades into
 * `classifier-unavailable` on every turn and looks like a flaky API.
 */
export function validateStartupConfig(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  const baseURL = env.TYPESAFE_BASE_URL?.trim();
  let keyRequired = true;
  if (baseURL) {
    try {
      // Only TypeSafe's hosted API is known to need a key. A self-hosted
      // /v1/systemone server (OpenJev, Ollaya, ...) frequently has none,
      // and insisting on a dummy value would just be friction.
      keyRequired = new URL(baseURL).hostname === HOSTED_BACKEND_HOST;
    } catch {
      problems.push(`TYPESAFE_BASE_URL is not a valid URL: ${baseURL}`);
    }
  }
  if (keyRequired && !env.TYPESAFE_API_KEY?.trim()) {
    problems.push(
      "TYPESAFE_API_KEY is not set, so tierwise cannot choose a model for any turn. " +
        "Get a key at https://typesafe.ai, then run: tierwise config set TYPESAFE_API_KEY <your key>"
    );
  }
  const upstream = env.ROUTER_UPSTREAM?.trim();
  if (upstream && !parseUpstream(upstream)) {
    problems.push(`ROUTER_UPSTREAM is not a valid http(s) URL: ${upstream.replace(/\/\/[^/@]*@/, "//")}`);
  }
  if (!env.ROUTER_MAX_TIER?.trim()) {
    problems.push(
      "No ROUTER_MAX_TIER: nothing caps autonomous spend. Set ROUTER_MAX_TIER=opus unless you mean to allow fable."
    );
  }
  for (const problem of invalidUpgradeSettings(env)) {
    problems.push(`${problem}; automatic upgrades are off until it is fixed`);
  }
  return problems;
}

/** Where the classifier is sent, mirroring the SDK's own defaults, so the
 * operator can see at startup whether turns are going to a hosted API or a
 * local model. */
/** The port actually bound, which differs from the one asked for when that was 0. */
export function boundPort(server: { address(): unknown }, asked: number): number {
  const address = server.address();
  return typeof address === "object" && address !== null && "port" in address ? Number((address as { port: number }).port) : asked;
}

export function describeBackend(env: NodeJS.ProcessEnv): string {
  const baseURL = (env.TYPESAFE_BASE_URL?.trim() || `https://${HOSTED_BACKEND_HOST}`).replace(/\/+$/, "");
  return `${baseURL} (model ${env.TYPESAFE_DEFAULT_MODEL?.trim() || "jev-latest"})`;
}

/** Prints every startup problem and returns whether startup must abort.
 * A missing key or an unparseable base URL is fatal: a router that can
 * never classify is useless, whereas a missing spend ceiling is the
 * operator's call. */
export function reportStartupProblems(env: NodeJS.ProcessEnv): boolean {
  const problems = validateStartupConfig(env);
  for (const problem of problems) console.warn(`warning: ${problem}`);
  const notice = upstreamNotice(env);
  if (notice) console.warn(notice);
  return problems.some(
    (p) => p.startsWith("TYPESAFE_API_KEY") || p.startsWith("TYPESAFE_BASE_URL") || p.startsWith("ROUTER_UPSTREAM")
  );
}

if (isMainModule(import.meta.url)) {
  if (reportStartupProblems(process.env)) process.exit(1);
  warnIfPricesStale();
  const port = Number(process.env.PORT ?? 8787);
  // Default to loopback-only: this proxy holds no auth of its own (it
  // relies on whatever ANTHROPIC_API_KEY the client already sends
  // through), so binding to all interfaces would let anyone else on the
  // network trigger paid TypeSafe classifier calls and grow the ledger
  // file through this machine. Set HOST to opt into listening more
  // broadly (e.g. inside a container).
  const host = process.env.HOST ?? "127.0.0.1";
  const server = createProxyServer();
  server.listen(port, host, () => {
    console.log(`tierwise listening on http://${host}:${boundPort(server, port)}`);
    console.log(`classifier: ${describeBackend(process.env)}`);
  });
}
