import type { HarnessAdapter } from "../../adapter.js";
import { adaptBetaHeader, adaptBodyForTier } from "./adaptRequest.js";
import { extractLatestUserText, isSideRequest, isToolResultContinuation, sanitizeForClassifier } from "./classifyInput.js";
import { createConversationStore, updateState } from "./conversationKey.js";
import { detectReset, ranModelCommandSince } from "./reset.js";
import { injectNoteIntoJsonResult, SseNoteInjector } from "./responseNote.js";
import { UsageAccumulator } from "./usage.js";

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

/** Claude Code, speaking Anthropic's messages API. */
export const claudeCodeAdapter: HarnessAdapter = {
  name: "claude-code",
  matches: (method, url) => method === "POST" && requestPath(url) === "/v1/messages",
  isSideCall: isSideRequest,
  latestUserText: extractLatestUserText,
  isToolContinuation: isToolResultContinuation,
  recentMessages: (messages, limit) => sanitizeForClassifier(messages.slice(-limit)),
  isReset: detectReset,
  userRanModelCommand: ranModelCommandSince,
  retarget: adaptBodyForTier,
  retargetBetaHeader: adaptBetaHeader,
  createNoteInjector: (text) => new SseNoteInjector(text),
  injectNoteIntoJson: injectNoteIntoJsonResult,
  createUsageAccumulator: () => new UsageAccumulator(),
  createConversationStore,
  updateState,
};
