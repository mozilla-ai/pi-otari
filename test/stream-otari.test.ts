import {
  createAssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import {
  createStreamOtari,
  declaredReasoning,
  explainGatewayError,
  withConversationId,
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
