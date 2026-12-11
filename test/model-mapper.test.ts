import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  parseStandardModelList,
  THINKING_LEVEL_MAP,
  thinkingLevelMapFor,
  toProviderModel,
} from "../src/model-mapper.js";

describe("model mapping", () => {
  it("parses OpenAI-compatible models and metadata", () => {
    const models = parseStandardModelList({
      object: "list",
      data: [
        {
          id: "anthropic:claude",
          name: "Claude",
          context_window: 200000,
          max_output_tokens: 32000,
          reasoning: true,
          input_modalities: ["text", "image", "audio"],
          pricing: { input_price_per_million: 3, output_price_per_million: 15 },
        },
      ],
    });
    expect(models[0]).toMatchObject({
      id: "anthropic:claude",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 200000,
      maxTokens: 32000,
      source: "standard",
      cost: { input: 3, output: 15, cacheRead: 3, cacheWrite: 3 },
    });
  });

  it("maps hosted capability metadata to Pi booleans", () => {
    const models = parseStandardModelList({
      data: [
        { id: "mzai:vision-reasoner", modality: "Vision", reasoning: true },
        { id: "mzai:text-model", modality: "Text-to-text", reasoning: false },
      ],
    });

    expect(models).toEqual([
      expect.objectContaining({
        id: "mzai:vision-reasoner",
        reasoning: true,
        input: ["text", "image"],
      }),
      expect.objectContaining({
        id: "mzai:text-model",
        reasoning: false,
        input: undefined,
      }),
    ]);
  });

  it("reads input modalities from the architecture object", () => {
    const models = parseStandardModelList({
      data: [
        {
          id: "deepseek/deepseek-v4.1-flash-1017",
          object: "model",
          type: "chat",
          architecture: {
            input_modalities: ["text", "image"],
            output_modalities: ["text"],
          },
        },
        {
          id: "example/text-only",
          architecture: { input_modalities: ["text"] },
        },
      ],
    });
    expect(models.map((model) => model.input)).toEqual([
      ["text", "image"],
      ["text"],
    ]);
    expect(toProviderModel(models[0]).input).toEqual(["text", "image"]);
    expect(toProviderModel(models[1]).input).toEqual(["text"]);
  });

  it("prefers top-level input_modalities over architecture", () => {
    const [model] = parseStandardModelList({
      data: [
        {
          id: "example/model",
          input_modalities: ["text"],
          architecture: { input_modalities: ["text", "image"] },
        },
      ],
    });
    expect(model.input).toEqual(["text"]);
  });

  it("stays text-only when no modality info is declared", () => {
    const [model] = parseStandardModelList({
      data: [{ id: "example/model", architecture: { output_modalities: [] } }],
    });
    expect(model.input).toBeUndefined();
    expect(toProviderModel(model).input).toEqual(["text"]);
  });

  it.each(["image", null, ["text", "image"]])(
    "ignores a malformed architecture value: %j",
    (architecture) => {
      const [model] = parseStandardModelList({
        data: [{ id: "example/model", architecture }],
      });
      expect(model.input).toBeUndefined();
      expect(toProviderModel(model).input).toEqual(["text"]);
    },
  );

  it("reads reasoning from Otari's supported_parameters", () => {
    const models = parseStandardModelList({
      data: [
        {
          id: "deepseek/deepseek-v4-flash",
          supported_parameters: ["tools", "tool_choice", "reasoning"],
        },
        { id: "openai/gpt-4o", supported_parameters: ["tools"] },
        {
          id: "x/flagged",
          reasoning: false,
          supported_parameters: ["reasoning"],
        },
        { id: "x/unknown" },
      ],
    });

    expect(models.map((model) => model.reasoning)).toEqual([
      true,
      false,
      false,
      undefined,
    ]);
    expect(toProviderModel(models[0]).reasoning).toBe(true);
  });

  it("prices cache reads and writes, at the input rate when unset", () => {
    const models = parseStandardModelList({
      data: [
        {
          id: "deepseek/deepseek-v4-flash",
          pricing: {
            input_price_per_million: 0.28,
            output_price_per_million: 0.42,
            cache_read_price_per_million: 0.028,
            cache_write_price_per_million: 0,
          },
        },
        {
          id: "x/no-cache-rates",
          pricing: {
            input_price_per_million: 1,
            output_price_per_million: 2,
            cache_read_price_per_million: null,
          },
        },
      ],
    });

    expect(models.map((model) => model.cost)).toEqual([
      { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
      { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 },
    ]);
  });

  it("accepts a valid empty list and rejects malformed model lists", () => {
    expect(parseStandardModelList({ data: [] })).toEqual([]);
    expect(() => parseStandardModelList({ models: [] })).toThrow("data array");
    expect(() =>
      parseStandardModelList({ data: [{ object: "model" }] }),
    ).toThrow("valid model");
  });

  it("leaves out model kinds no chat completion can serve", () => {
    const models = parseStandardModelList({
      data: [
        { id: "embed", type: "embedding" },
        { id: "rerank", type: "rerank" },
        { id: "transcribe", type: "transcription" },
        { id: "other", type: "other" },
        {
          id: "private-embed",
          type: " Embedding ",
          private_inference: [
            {
              selector: "tinfoil:embed",
              protocol: "ehbp",
              relay: "/api/v1/tinfoil/",
              model: "embed",
            },
          ],
        },
        { id: "image", type: "image" },
        { id: "speech", type: "speech" },
        { id: "decision", type: "decision" },
        { id: "realtime", type: "realtime" },
        { id: "chat", type: "chat" },
        { id: "untyped" },
      ],
    });

    expect(models.map((model) => model.id)).toEqual([
      "image",
      "speech",
      "decision",
      "realtime",
      "chat",
      "untyped",
    ]);
  });

  it("accepts a list of valid models that serve no chat request", () => {
    expect(
      parseStandardModelList({ data: [{ id: "embed", type: "embedding" }] }),
    ).toEqual([]);
  });

  it("uses conservative Pi defaults", () => {
    expect(
      toProviderModel({ id: "x:model", source: "environment" }),
    ).toMatchObject({
      id: "x:model",
      name: "x:model",
      reasoning: false,
      input: ["text"],
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MAX_TOKENS,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  });
});

describe("thinking levels a model accepts", () => {
  it("are read from Otari's supported efforts", () => {
    const [model] = parseStandardModelList({
      data: [
        {
          id: "deepseek/deepseek-v4.1-flash",
          supported_parameters: ["reasoning"],
          reasoning: {
            supported_efforts: ["none", "low", "high", "xhigh", "max"],
          },
        },
      ],
    });

    expect(model.reasoningEfforts).toEqual([
      "none",
      "low",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("map declared Pi levels to themselves and hide unsupported levels", () => {
    expect(
      thinkingLevelMapFor(["none", "low", "high", "xhigh", "max"]),
    ).toEqual({
      off: "none",
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });
    expect(thinkingLevelMapFor(["low", "medium", "high"])).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    });
  });

  it.each(["minimal", "low", "medium", "high", "xhigh", "max"])(
    "exposes only %s for a single-level model",
    (effort) => {
      const map = thinkingLevelMapFor([effort]);
      expect(map.off).toBeNull();
      for (const level of Object.keys(THINKING_LEVEL_MAP)) {
        expect(map[level as keyof typeof THINKING_LEVEL_MAP]).toBe(
          level === effort ? effort : null,
        );
      }
    },
  );

  it("send each level unchanged where Otari lists none Pi knows", () => {
    expect(thinkingLevelMapFor(undefined)).toEqual(THINKING_LEVEL_MAP);
    expect(thinkingLevelMapFor(["thorough"])).toEqual(THINKING_LEVEL_MAP);
  });

  it("send off as none wherever Otari lists none, so off is never dropped", () => {
    expect(thinkingLevelMapFor(["none"])).toEqual({
      off: "none",
      ...THINKING_LEVEL_MAP,
    });
    // A list naming none of Pi's levels still has an off switch to send.
    expect(thinkingLevelMapFor(["none", "thorough"])).toEqual({
      off: "none",
      ...THINKING_LEVEL_MAP,
    });
    // Off is either sent or hidden: no listed model leaves it out.
    for (const efforts of [
      ["none"],
      ["none", "low", "high"],
      ["low", "medium", "high"],
    ]) {
      expect(thinkingLevelMapFor(efforts)).toHaveProperty("off");
    }
  });
});
