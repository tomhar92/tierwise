export interface MessageMark {
  count: number;
  digest: string;
  /** Digest of all but the last message, which a later request may replace
   * without losing anything cached before it. */
  prefixDigest?: string;
  /** How many `/model` commands the history held, so a new one can be told apart. */
  modelCommands?: number;
  /** One hash per message, so a later mismatch can say which message moved. */
  digests?: string[];
  /** One shape per message (role and block types with short content hashes). */
  shapes?: string[];
}

export const EMPTY_MARK: MessageMark = { count: 0, digest: "" };

/** The mark this adapter wrote, or the empty mark for anything else, such as a
 * state created before a mark was recorded. */
export function asMessageMark(mark: unknown): MessageMark {
  if (typeof mark !== "object" || mark === null || Array.isArray(mark)) return EMPTY_MARK;
  const { count, digest } = mark as { count?: unknown; digest?: unknown };
  return typeof count === "number" && typeof digest === "string" ? (mark as MessageMark) : EMPTY_MARK;
}
