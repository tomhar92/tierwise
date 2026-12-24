// A failed fetch carries the reason in `cause`, and the router used to print the
// whole stack for it. A dropped connection is common and the operator's fix is
// to check the network, so the log gets one line and the client gets an error
// in the shape it already knows how to show.

const CHECK_NETWORK = "check your internet connection";
const REASONS: Record<string, { reason: string; next: string }> = {
  ENOTFOUND: { reason: "DNS lookup failed", next: `${CHECK_NETWORK}, and the host name if you set one` },
  EAI_AGAIN: { reason: "DNS lookup failed", next: CHECK_NETWORK },
  ECONNREFUSED: { reason: "connection refused", next: "nothing is listening at that address, so check the address and port" },
  ECONNRESET: { reason: "connection reset", next: "the server closed the connection, which is usually temporary" },
  ETIMEDOUT: { reason: "connection timed out", next: CHECK_NETWORK },
  UND_ERR_CONNECT_TIMEOUT: { reason: "connection timed out", next: CHECK_NETWORK },
  ENETUNREACH: { reason: "network unreachable", next: CHECK_NETWORK },
  EHOSTUNREACH: { reason: "host unreachable", next: CHECK_NETWORK },
};

interface Cause {
  code?: unknown;
  hostname?: unknown;
  address?: unknown;
  message?: unknown;
  cause?: Cause;
}

/** The first error in the chain (an SDK wraps the fetch error, which wraps the
 * system error) that says why the connection failed. */
function findReason(err: unknown): Cause | undefined {
  let current = (err as { cause?: Cause } | null)?.cause;
  for (let depth = 0; current && depth < 4; depth++, current = current.cause) {
    if (typeof current.code === "string" && current.code in REASONS) return current;
    if (current.message === "bad port") return current;
  }
  return undefined;
}

/** A readable description when `err` is a failure to reach the upstream,
 * otherwise undefined (a real router bug should keep its stack trace). Says what
 * failed and what to check. */
export function describeNetworkError(err: unknown): string | undefined {
  const cause = findReason(err);
  if (!cause) return undefined;
  if (cause.message === "bad port") {
    return "the address uses a port that Node refuses to connect to (such as 1, 7, 9, 25 or 6000); use a different port in ROUTER_UPSTREAM";
  }
  const code = cause.code as string;
  const target = typeof cause.hostname === "string" ? cause.hostname : typeof cause.address === "string" ? cause.address : "the upstream";
  const { reason, next } = REASONS[code];
  return `could not reach ${target}: ${reason} (${code}); ${next}`;
}

/** The body Anthropic itself returns for a server-side failure, so Claude Code
 * shows the message and retries instead of choking on an unfamiliar shape. */
export function anthropicErrorBody(message: string): string {
  return JSON.stringify({ type: "error", error: { type: "api_error", message: `tierwise: ${message}` } });
}

/** Logs a repeating failure once, then once more when it clears. */
export class OutageLog {
  private failing = false;

  /** True for the first failure of a streak, which is the one worth logging. */
  failed(): boolean {
    const first = !this.failing;
    this.failing = true;
    return first;
  }

  /** True when this success ends a streak that was logged. */
  succeeded(): boolean {
    const recovered = this.failing;
    this.failing = false;
    return recovered;
  }
}
