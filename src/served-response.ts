import type { Fetcher } from "./http.js";
import { record } from "./model-mapper.js";

/**
 * Otari's settled cost, `usage.cost_usd`: a six-decimal USD string, present
 * only when the request was priced.
 */
export function parseCostUsd(usage: unknown): number | undefined {
  const value = record(usage)?.cost_usd;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const cost = Number(value);
  return Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

export interface ServedResponseObserver {
  /** The response carried Otari's settled cost; the last one seen wins. */
  onCost?: (costUsd: number) => void;
}

function isChatCompletion(input: RequestInfo | URL, init?: RequestInit) {
  const method =
    init?.method ?? (input instanceof Request ? input.method : "GET");
  if (method.toUpperCase() !== "POST") return false;
  try {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.pathname.replace(/\/+$/, "").endsWith("/chat/completions");
  } catch {
    return false;
  }
}

function costOfChunk(payload: string): number | undefined {
  // Every chunk passes through here; only the usage chunk names the field.
  if (!payload.includes("cost_usd")) return undefined;
  try {
    return parseCostUsd(record(JSON.parse(payload))?.usage);
  } catch {
    return undefined;
  }
}

/**
 * Pass the body through unchanged while reading Otari's cost from it. The
 * client reads the same bytes after this stream has seen them, so the cost is
 * known before the client can finish the message. SSE is detected from the
 * first bytes rather than the content type, since a gateway may omit it.
 */
function observeCost(
  body: ReadableStream<Uint8Array>,
  onCost: (costUsd: number) => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  let kind: "unknown" | "sse" | "json" = "unknown";
  const report = (cost: number | undefined) => {
    if (cost === undefined) return;
    try {
      onCost(cost);
    } catch {
      // A failed cost callback must not fail the completion.
    }
  };
  const readLines = (final: boolean) => {
    const lines = pending.split("\n");
    pending = final ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      const match = /^data:\s?(.*)$/.exec(line.trimEnd());
      if (match && match[1] !== "[DONE]") report(costOfChunk(match[1]));
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        if (kind === "unknown") {
          const start = pending.trimStart();
          // A first chunk can hold only part of "data:", so wait for a whole
          // line before deciding. An undecided body is parsed as SSE at flush.
          if (start.startsWith("data:") || /^data:/m.test(pending))
            kind = "sse";
          else if (start.startsWith("{")) kind = "json";
        }
        if (kind === "sse") readLines(false);
        controller.enqueue(chunk);
      },
      flush() {
        pending += decoder.decode();
        if (kind === "json") report(costOfChunk(pending));
        else readLines(true);
      },
    }),
  );
}

/**
 * Wrap the fetch one Otari completion uses, so the extension sees what pi-ai
 * drops: `usage.cost_usd`. Other requests, failed responses and bodiless
 * ones pass through untouched.
 */
export function observeServedResponses(
  inner: Fetcher,
  { onCost }: ServedResponseObserver,
): Fetcher {
  return async (input, init) => {
    const response = await inner(input, init);
    if (!response.ok || !isChatCompletion(input, init)) return response;
    if (!onCost || !response.body) return response;
    // fetch already decoded the body. Copying these two headers onto a new
    // Response would describe bytes the client no longer receives.
    const headers = new Headers(response.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(observeCost(response.body, onCost), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}
