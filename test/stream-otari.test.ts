import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import {
  createStreamOtari,
  declaredReasoning,
  explainGatewayError,
  type OtariDelegateStream,
  withConversationId,
  withSettledCost,
} from "../src/stream-otari.js";

describe("explainGatewayError", () => {
  it("describes a selector missing from the discovered list and keeps the gateway text", () => {
    const explanation = explainGatewayError(
      "mzai:openai/gpt-oss-120b",
      "400 status code (no body)",
      new Set(["nebius:openai/gpt-oss-120b"]),
    );
    expect(explanation).toContain('does not list "mzai:openai/gpt-oss-120b"');
    expect(explanation).toContain('listed as "nebius:openai/gpt-oss-120b"');
    expect(explanation?.endsWith("\n\n400 status code (no body)")).toBe(true);
  });

  it("names no URL, so Pi's retry check sees only the gateway's own status", () => {
    const explanation = explainGatewayError(
      "mzai:openai/gpt-oss-120b",
      "400 status code (no body)",
      new Set(["nebius:openai/gpt-oss-120b"]),
    );
    expect(explanation?.startsWith("Otari does not list")).toBe(true);
    expect(explanation).not.toMatch(/https?:/);
  });

  it("leaves errors for listed selectors, and any error before discovery, alone", () => {
    const catalog = new Set(["nebius:openai/gpt-oss-120b"]);
    expect(
      explainGatewayError(
        "nebius:openai/gpt-oss-120b",
        "429 rate limited",
        catalog,
      ),
    ).toBeUndefined();
    expect(
      explainGatewayError(
        "mzai:openai/gpt-oss-120b",
        "400 status code (no body)",
        new Set(),
      ),
    ).toBeUndefined();
  });
});

describe("withConversationId", () => {
  it("sends Pi's session id as Otari-Conversation-Id", () => {
    const options = withConversationId({
      sessionId: "s-1",
      headers: { a: "b" },
    });
    expect(options?.headers).toEqual({
      "Otari-Conversation-Id": "s-1",
      a: "b",
    });
  });

  it("lets a header the caller set win", () => {
    const options = withConversationId({
      sessionId: "s-1",
      headers: { "Otari-Conversation-Id": "mine" },
    });
    expect(options?.headers?.["Otari-Conversation-Id"]).toBe("mine");
  });

  it("does not add a second header when the caller's differs in case", () => {
    const options = {
      sessionId: "s-1",
      headers: { "otari-conversation-id": "mine" },
    };
    expect(withConversationId(options)).toBe(options);
  });

  it("leaves options without a session id untouched", () => {
    const options = { headers: { a: "b" } };
    expect(withConversationId(options)).toBe(options);
    expect(withConversationId(undefined)).toBeUndefined();
  });
});

describe("a rejected reasoning level", () => {
  const model = {
    id: "x/model",
    name: "x/model",
    api: "openai-completions",
    provider: "otari",
    baseUrl: "https://otari.test/api/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
  } as Model<"openai-completions">;

  async function rejectionFor(
    levelMap: Model<"openai-completions">["thinkingLevelMap"],
  ): Promise<string | undefined> {
    const delegate = () => {
      const stream = createAssistantMessageEventStream();
      stream.push({
        type: "error",
        reason: "error",
        error: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "400 reasoning_effort 'high' is not supported",
        },
      } as never);
      stream.end();
      return stream;
    };
    const stream = createStreamOtari(new Set(), delegate as never)(
      { ...model, thinkingLevelMap: levelMap },
      { messages: [] } as never,
      { reasoning: "medium" },
    );
    let message: string | undefined;
    for await (const event of stream)
      if (event.type === "error") message = event.error.errorMessage;
    return message;
  }

  it("names the effort that was sent when the map changed it", async () => {
    expect(await rejectionFor({ medium: "high" })).toContain(
      'rejected reasoning level "medium", sent as reasoning_effort "high".',
    );
  });

  it("names only the level when it was sent unchanged", async () => {
    const message = await rejectionFor(undefined);
    expect(message).toContain('rejected reasoning level "medium".');
    expect(message).not.toContain("sent as");
  });
});

describe("a level the model does not declare", () => {
  const model = {
    id: "x/model",
    name: "x/model",
    api: "openai-completions",
    provider: "otari",
    baseUrl: "https://otari.test/api/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    },
  } as Model<"openai-completions">;

  it("moves to the next declared level up, else down, like Pi's picker", () => {
    expect(declaredReasoning(model, "minimal")).toBe("low");
    expect(declaredReasoning(model, "medium")).toBe("high");
    expect(declaredReasoning(model, "max")).toBe("high");
    expect(declaredReasoning(model, "low")).toBe("low");
    expect(declaredReasoning(model, undefined)).toBeUndefined();
  });

  it("leaves a level alone where the map hides nothing", () => {
    const open = { ...model, thinkingLevelMap: undefined };
    expect(declaredReasoning(open, "medium")).toBe("medium");
  });

  it("sends the declared level when one bypasses Pi's session clamp", async () => {
    let sent: unknown;
    const delegate = (_model: unknown, _context: unknown, options: never) => {
      sent = (options as { reasoning?: string }).reasoning;
      const stream = createAssistantMessageEventStream();
      stream.end();
      return stream;
    };
    const stream = createStreamOtari(new Set(), delegate as never)(
      model,
      { messages: [] } as never,
      { reasoning: "medium" },
    );
    for await (const _ of stream);
    expect(sent).toBe("high");
  });
});

const ESTIMATE = 0.018;
const CHAT_URL = "https://api.otari.ai/api/v1/chat/completions";

function assistantMessage(): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: "openai-completions",
    provider: "otari",
    model: "test-model",
    usage: {
      input: 1000,
      output: 1000,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2000,
      cost: {
        input: 0.003,
        output: 0.015,
        cacheRead: 0,
        cacheWrite: 0,
        total: ESTIMATE,
      },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

/** A delegate that performs the request, then answers with a catalog estimate. */
function delegateThatFetches(
  finish: (
    stream: ReturnType<typeof createAssistantMessageEventStream>,
  ) => void = (stream) =>
    stream.push({
      type: "done",
      reason: "stop",
      message: assistantMessage(),
    }),
): OtariDelegateStream {
  return (_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      try {
        const response = await (options?.fetch ?? fetch)(CHAT_URL, {
          method: "POST",
        });
        await response.text();
        finish(stream);
      } catch (error) {
        stream.push({
          type: "error",
          reason: "error",
          error: {
            ...assistantMessage(),
            stopReason: "error",
            errorMessage: `fetch failed: ${error}`,
          },
        });
      }
      stream.end();
    })();
    return stream;
  };
}

function newStreamOtari(
  delegate: OtariDelegateStream = delegateThatFetches(),
  wrapFetch?: (inner: typeof fetch) => typeof fetch,
) {
  return createStreamOtari(new Set(["test-model"]), delegate, wrapFetch);
}

async function runStream(
  streamOtari: ReturnType<typeof createStreamOtari>,
  fetcher: typeof fetch,
) {
  const events = [];
  const stream = streamOtari(
    // SAFETY: the delegate ignores the transcript and reads only the model's
    // id and base URL, which the routing check needs.
    {
      id: "test-model",
      baseUrl: "https://otari.test/api/v1",
    } as Model<"openai-completions">,
    {} as TranscriptContext,
    { fetch: fetcher },
  );
  for await (const event of stream) events.push(event);
  return events;
}

function otariResponse(body: string): typeof fetch {
  return vi.fn(
    async () =>
      new Response(body, {
        headers: {
          "content-type": "text/event-stream",
        },
      }),
  );
}

describe("withSettledCost", () => {
  it("replaces only the total and marks it as provider-reported", () => {
    const input = assistantMessage();
    const result = withSettledCost(input, 0.123456);
    expect(result.usage.cost).toEqual({
      input: 0.003,
      output: 0.015,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.123456,
      totalFromProvider: true,
    });
    expect(result.usage.input).toBe(1000);
    expect(input.usage.cost.total).toBe(ESTIMATE);
    expect(input.usage.cost.totalFromProvider).toBeUndefined();
  });
});

describe("createStreamOtari settled cost", () => {
  const sse = (usage: string) =>
    `data: {"choices":[{"index":0,"delta":{"content":"done"}}]}\n\n` +
    `data: {"choices":[],"usage":${usage}}\n\n` +
    "data: [DONE]\n\n";

  it("applies Otari's cost to the done message", async () => {
    const fetcher = otariResponse(
      sse(
        '{"prompt_tokens":1000,"completion_tokens":1000,"cost_usd":"0.123456"}',
      ),
    );
    const events = await runStream(newStreamOtari(), fetcher);
    const done = events.at(-1);
    expect(done?.type).toBe("done");
    if (done?.type !== "done") throw new Error("Expected a done event");
    expect(done.message.usage.cost.total).toBe(0.123456);
    expect(done.message.usage.cost.totalFromProvider).toBe(true);
  });

  it("keeps Pi's estimate when Otari reports no cost", async () => {
    const fetcher = otariResponse(
      sse('{"prompt_tokens":1000,"completion_tokens":1000}'),
    );
    const events = await runStream(newStreamOtari(), fetcher);
    const done = events.at(-1);
    if (done?.type !== "done") throw new Error("Expected a done event");
    expect(done.message.usage.cost.total).toBe(ESTIMATE);
    expect(done.message.usage.cost.totalFromProvider).toBeUndefined();
  });

  it("keeps each request's cost apart on one instance", async () => {
    const streamOtari = newStreamOtari();
    const priced = await runStream(
      streamOtari,
      otariResponse(sse('{"cost_usd":"0.123456"}')),
    );
    const unpriced = await runStream(
      streamOtari,
      otariResponse(sse('{"prompt_tokens":1000}')),
    );
    const first = priced.at(-1);
    const second = unpriced.at(-1);
    if (first?.type !== "done" || second?.type !== "done")
      throw new Error("Expected done events");
    expect(first.message.usage.cost.total).toBe(0.123456);
    expect(second.message.usage.cost.total).toBe(ESTIMATE);
    expect(second.message.usage.cost.totalFromProvider).toBeUndefined();
  });

  it("applies the cost when wrapFetch decorates the fetch", async () => {
    const wrapFetch = vi.fn((inner: typeof fetch) => inner);
    const events = await runStream(
      newStreamOtari(undefined, wrapFetch),
      otariResponse(sse('{"cost_usd":"0.123456"}')),
    );
    const done = events.at(-1);
    if (done?.type !== "done") throw new Error("Expected a done event");
    expect(wrapFetch).toHaveBeenCalledOnce();
    expect(done.message.usage.cost.total).toBe(0.123456);
    expect(done.message.usage.cost.totalFromProvider).toBe(true);
  });

  it("passes an error through without a settled cost", async () => {
    const delegate = delegateThatFetches((stream) =>
      stream.push({
        type: "error",
        reason: "error",
        error: {
          ...assistantMessage(),
          stopReason: "error",
          errorMessage: "upstream failed",
        },
      }),
    );
    const events = await runStream(
      newStreamOtari(delegate),
      otariResponse(sse('{"cost_usd":"0.123456"}')),
    );
    const last = events.at(-1);
    if (last?.type !== "error") throw new Error("Expected an error event");
    expect(last.error.errorMessage).toBe("upstream failed");
    expect(last.error.usage.cost.total).toBe(ESTIMATE);
    expect(last.error.usage.cost.totalFromProvider).toBeUndefined();
    expect(events.some((event) => event.type === "done")).toBe(false);
  });
});
