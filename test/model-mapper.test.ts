import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  parseStandardModelList,
  THINKING_LEVEL_MAP,
  thinkingLevelMap,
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

  it("reads the reasoning levels Otari lists in reasoning.supported_efforts", () => {
    const models = parseStandardModelList({
      data: [
        {
          id: "amazon/ergo-1.0",
          supported_parameters: ["tools", "tool_choice", "reasoning"],
          reasoning: {
            supported_efforts: ["low", "medium", "high", "xhigh", "max"],
            default_effort: "medium",
            default_enabled: true,
          },
        },
        {
          id: "x/mixed",
          reasoning: { supported_efforts: ["none", "low", 3, "low", null] },
        },
        { id: "x/empty", reasoning: { supported_efforts: [] } },
        { id: "x/malformed", reasoning: { supported_efforts: "low" } },
        { id: "x/unlisted", supported_parameters: ["reasoning"] },
      ],
    });

    expect(models.map((model) => model.reasoningEfforts)).toEqual([
      ["low", "medium", "high", "xhigh", "max"],
      ["none", "low"],
      undefined,
      undefined,
      undefined,
    ]);
    // The reasoning object is not the boolean flag, so the flag still comes
    // from supported_parameters.
    expect(models[0].reasoning).toBe(true);
  });

  it("offers only the listed levels, and off only where none is listed", () => {
    const always = thinkingLevelMap({
      id: "amazon/ergo-1.0",
      reasoning: true,
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      source: "standard",
    });
    expect(always).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });

    const switchable = thinkingLevelMap({
      id: "x/switchable",
      reasoning: true,
      reasoningEfforts: ["none", "low", "medium", "high"],
      source: "standard",
    });
    expect(switchable).toEqual({
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    });
  });

  it("offers every level for a reasoning model with no level Pi has listed", () => {
    expect(
      thinkingLevelMap({
        id: "x/unlisted",
        reasoning: true,
        source: "standard",
      }),
    ).toEqual(THINKING_LEVEL_MAP);
    expect(
      thinkingLevelMap({
        id: "x/switch-only",
        reasoning: true,
        reasoningEfforts: ["none"],
        source: "standard",
      }),
    ).toEqual(THINKING_LEVEL_MAP);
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
