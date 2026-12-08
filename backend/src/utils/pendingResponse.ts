interface PendingResponse {
  userId: string;
  resolve: (response: string) => void;
  timeout: ReturnType<typeof setTimeout>;
}

export type ResolveResult = "resolved" | "not_found" | "forbidden";

const DEFAULT_TIMEOUT_MS = 30 * 1000;

const FALLBACK_RESPONSE =
  "The user did not respond within the time limit. Proceed using reasonable defaults and clearly state the assumptions you made.";

const pending = new Map<string, PendingResponse>();

export const waitForResponse = (
  correlationId: string,
  userId: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<string> => {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      // Auto-resume: unblock the agent with a sensible default instead of
      // leaving the turn (and its SSE stream) hanging forever.
      pending.delete(correlationId);
      resolve(FALLBACK_RESPONSE);
    }, timeoutMs);

    pending.set(correlationId, { userId, resolve, timeout });
  });
};

// Only the user who owns the agent run may answer its question.
export const resolveResponse = (
  correlationId: string,
  response: string,
  userId: string
): ResolveResult => {
  const pendingResponse = pending.get(correlationId);
  if (!pendingResponse) return "not_found";
  if (pendingResponse.userId !== userId) return "forbidden";

  clearTimeout(pendingResponse.timeout);
  pending.delete(correlationId);
  pendingResponse.resolve(response);
  return "resolved";
};
