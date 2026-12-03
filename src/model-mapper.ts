import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ModelCost, OtariModel } from "./types.js";

/** The instance Otari's Tinfoil relay serves: it reads every request as `tinfoil:<model>`. */
const PRIVATE_PREFIX = "tinfoil:";

/** Whether `id` is served privately, through Otari's Tinfoil relay. */
export function isPrivateModel(id: string): boolean {
  return id.startsWith(PRIVATE_PREFIX) && id.length > PRIVATE_PREFIX.length;
}

/** The model name the enclave and the relay expect: the id without its prefix. */
export function privateModelName(id: string): string {
  return id.slice(PRIVATE_PREFIX.length);
}

/** Conservative fallbacks for models whose metadata omits these limits. */
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 16_384;

/** Pi's thinking levels pass through to Otari by name, xhigh and max included. */
export const THINKING_LEVEL_MAP = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
} as const;

type ThinkingLevel = keyof typeof THINKING_LEVEL_MAP;

const THINKING_LEVELS = Object.keys(THINKING_LEVEL_MAP) as ThinkingLevel[];

/**
 * The levels above off that a reasoning model offers: those Otari lists for
 * it, or every level when Otari lists none that Pi has.
 */
export function offeredThinkingLevels(model: OtariModel): ThinkingLevel[] {
  const listed = THINKING_LEVELS.filter((level) =>
    model.reasoningEfforts?.includes(level),
  );
  return listed.length > 0 ? listed : THINKING_LEVELS;
}

/**
 * Pi's thinking-level map for a reasoning model. A level the model does not
 * offer maps to null, which Pi hides, and so does off when Otari lists the
 * model's levels without `none`, because the model cannot stop reasoning.
 */
export function thinkingLevelMap(
  model: OtariModel,
): Partial<Record<"off" | ThinkingLevel, string | null>> {
  const offered = offeredThinkingLevels(model);
  const map: Partial<Record<"off" | ThinkingLevel, string | null>> =
    model.reasoningEfforts && !model.reasoningEfforts.includes("none")
      ? { off: null }
      : {};
  for (const level of THINKING_LEVELS) {
    map[level] = offered.includes(level) ? THINKING_LEVEL_MAP[level] : null;
  }
  return map;
}

/**
 * OpenAI wire settings for every Otari model: Otari routes to backends that
 * take max_tokens and do not accept the developer role.
 */
export const OTARI_COMPAT = {
  maxTokensField: "max_tokens",
  supportsDeveloperRole: false,
} as const;

const ZERO_COST: ModelCost = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

/** The value as a plain object, or undefined when it is not one. */
export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0
    ? number
    : undefined;
}

function price(value: unknown): number {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number >= 0
    ? number
    : 0;
}

/** A cache rate, or the input rate when unset, which is how Otari bills it. */
function cachePrice(value: unknown, input: number): number {
  return value === null || value === undefined ? input : price(value);
}

/**
 * Whether the entry marks the model as reasoning-capable: an explicit
 * `reasoning` flag, else `reasoning` in Otari's `supported_parameters`.
 */
function parseReasoning(item: Record<string, unknown>): boolean | undefined {
  if (typeof item.reasoning === "boolean") return item.reasoning;
  if (!Array.isArray(item.supported_parameters)) return undefined;
  return item.supported_parameters.includes("reasoning");
}

/** The `reasoning_effort` values in Otari's `reasoning.supported_efforts`. */
function parseReasoningEfforts(
  item: Record<string, unknown>,
): string[] | undefined {
  const efforts = record(item.reasoning)?.supported_efforts;
  if (!Array.isArray(efforts)) return undefined;
  const names = efforts.filter(
    (effort): effort is string => typeof effort === "string",
  );
  return names.length > 0 ? [...new Set(names)] : undefined;
}

function parseCost(
  pricing: Record<string, unknown> | undefined,
): ModelCost | undefined {
  if (!pricing) return undefined;
  const input = price(pricing.input_price_per_million);
  return {
    input,
    output: price(pricing.output_price_per_million),
    cacheRead: cachePrice(pricing.cache_read_price_per_million, input),
    cacheWrite: cachePrice(pricing.cache_write_price_per_million, input),
  };
}

function parseInput(value: unknown): Array<"text" | "image"> | undefined {
  if (!Array.isArray(value)) return undefined;
  const supported = value.filter(
    (item): item is "text" | "image" => item === "text" || item === "image",
  );
  return supported.length > 0 ? [...new Set(supported)] : undefined;
}

function parseModality(value: unknown): Array<"text" | "image"> | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim().toLowerCase() === "vision"
    ? ["text", "image"]
    : undefined;
}

/** The private protocols this extension speaks: Tinfoil's, through its SDK. */
const SUPPORTED_PRIVATE_PROTOCOLS = new Set(["ehbp"]);

/**
 * The private offerings Otari lists for a model, each as a model of its own
 * under its selector, priced as the offering is. A protocol the extension
 * cannot speak is left out.
 */
function parsePrivateOfferings(
  item: Record<string, unknown>,
  base: OtariModel,
): OtariModel[] {
  if (!Array.isArray(item.private_inference)) return [];
  return item.private_inference.flatMap((value) => {
    const offering = record(value);
    if (
      !offering ||
      typeof offering.selector !== "string" ||
      typeof offering.protocol !== "string" ||
      typeof offering.relay !== "string" ||
      typeof offering.model !== "string" ||
      !SUPPORTED_PRIVATE_PROTOCOLS.has(offering.protocol) ||
      !offering.relay.startsWith("/")
    )
      return [];
    return [
      {
        ...base,
        id: offering.selector.trim(),
        cost: parseCost(record(offering.pricing)) ?? base.cost,
        private: {
          protocol: offering.protocol,
          relay: offering.relay,
          model: offering.model,
        },
      },
    ];
  });
}

function parseStandardEntry(value: unknown): OtariModel[] {
  const item = record(value);
  if (!item || typeof item.id !== "string" || item.id.trim() === "") return [];
  const model = parseStandardModel(item);
  const privateModels = parsePrivateOfferings(item, model);
  // A model only private offerings serve fails as a plain request, so only its private ones are offered.
  return item.private_only === true ? privateModels : [model, ...privateModels];
}

function parseStandardModel(item: Record<string, unknown>): OtariModel {
  return {
    id: (item.id as string).trim(),
    name:
      typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : undefined,
    reasoning: parseReasoning(item),
    reasoningEfforts: parseReasoningEfforts(item),
    input:
      parseInput(item.input_modalities) ??
      parseInput(record(item.architecture)?.input_modalities) ??
      parseModality(item.modality),
    contextWindow: positiveNumber(item.context_window),
    maxTokens: positiveNumber(item.max_output_tokens),
    cost: parseCost(record(item.pricing)),
    source: "standard",
  };
}

export function parseStandardModelList(value: unknown): OtariModel[] {
  const root = record(value);
  if (!root || !Array.isArray(root.data))
    throw new Error("Model response must contain a data array");
  const models = root.data.flatMap(parseStandardEntry);
  if (root.data.length > 0 && models.length === 0) {
    throw new Error("Model response contains no valid model entries");
  }
  return models;
}

export function selectorsToModels(selectors: string[]): OtariModel[] {
  return selectors.map((id) => ({ id, name: id, source: "environment" }));
}

/** Otari serves chat models only. */
type ProviderChatModelConfig = Extract<
  ProviderModelConfig,
  { reasoning: boolean }
>;

export function toProviderModel(model: OtariModel): ProviderChatModelConfig {
  const name = model.name ?? model.id;
  return {
    id: model.id,
    // The same mark Otari's dashboard puts on these requests.
    name: model.private || isPrivateModel(model.id) ? `${name} · TEE` : name,
    reasoning: model.reasoning ?? false,
    input: model.input ?? ["text"],
    cost: model.cost ?? ZERO_COST,
    contextWindow: model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: model.maxTokens ?? DEFAULT_MAX_TOKENS,
  };
}
