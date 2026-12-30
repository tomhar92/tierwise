import type { JsonValue } from "@typesafe-ai/sdk";
import type { ConversationMark, ConversationState, Tier, UsageTotals } from "./types.js";

/** Writes a note into a reply as it streams past. */
export interface NoteInjector {
  push(chunk: string): string;
  flush(): string;
  readonly wasInjected: boolean;
}

/** Reads token counts out of a reply as it streams past. */
export interface UsageReader {
  push(chunk: string): void;
  finalize(): UsageTotals;
}

/** Remembers which conversation a request belongs to. */
export interface ConversationStore {
  getOrInitState(socket: object, initialTier: Tier, messages?: unknown[]): ConversationState;
}

/** The token fields a client's reply reports, as the router reads them. */
export interface ReportedUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

/**
 * Everything the router needs from one client (Claude Code today) that is
 * specific to it: how its requests look, which conversation one belongs to,
 * how a request is reshaped for another model, and how a note and the token
 * counts ride on its replies. The core decides what to do; an adapter knows
 * how this client says it. Nothing under src/ outside src/adapters/ may import
 * an adapter (test/unit/adapterBoundary.test.ts).
 */
export interface HarnessAdapter {
  readonly name: string;
  /** Is this the route whose requests the router decides on? A query string does not count. */
  matches(method: string | undefined, url: string | undefined): boolean;
  /** A call that carries no tools (a quota ping, a summary). It must leave the conversation alone. */
  isSideCall(body: { tools?: unknown }): boolean;
  latestUserText(messages: unknown[]): string;
  /** The next step of a turn whose model was already settled. */
  isToolContinuation(messages: unknown[]): boolean;
  /** The last `limit` messages, cleaned for the classifier. */
  recentMessages(messages: unknown[], limit: number): JsonValue[];
  /** True when the cache behind this conversation is gone. */
  isReset(mark: ConversationMark, messages: unknown[]): boolean;
  /** True when the user ran a model command since `mark` was recorded. */
  userRanModelCommand(mark: ConversationMark, messages: unknown[]): boolean;
  /** The same request on another tier; changes `body` in place. */
  retarget(body: Record<string, unknown>, tier: Tier): void;
  retargetBetaHeader(value: string, tier: Tier, model?: unknown): string | null;
  createNoteInjector(text: string): NoteInjector;
  injectNoteIntoJson(body: string, text: string): { body: string; injected: boolean };
  createUsageAccumulator(): UsageReader;
  createConversationStore(): ConversationStore;
  /** Record a turn that went through: its tier, its token counts and its history. */
  updateState(state: ConversationState, decisionTier: Tier, usage: ReportedUsage, messages: unknown[]): void;
}
