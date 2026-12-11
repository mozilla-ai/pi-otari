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

/** Pi's thinking levels, lowest first. */
const THINKING_LEVELS = Object.keys(THINKING_LEVEL_MAP) as Array<
  keyof typeof THINKING_LEVEL_MAP
>;

function parseEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const efforts = value.filter(
    (effort): effort is string => typeof effort === "string",
  );
  return efforts.length > 0 ? efforts : undefined;
}

/**
 * Whether a model can stop reasoning: Otari lists `none` among its efforts,
 * the value it publishes for the off switch.
 */
export function acceptsNoReasoning(
  efforts: readonly string[] | undefined,
): boolean {
  return efforts?.includes("none") ?? false;
}

/**
 * Whether a model cannot stop reasoning: Otari lists efforts for it that
 * include at least one of Pi's levels but not `none`. A list naming none of
 * Pi's levels says nothing either way, so it keeps off.
 */
export function requiresReasoningEffort(
  efforts: readonly string[] | undefined,
): boolean {
  return (
    efforts !== undefined &&
    !acceptsNoReasoning(efforts) &&
    THINKING_LEVELS.some((level) => efforts.includes(level))
  );
}

/**
 * Pi's thinking levels mapped onto the efforts a model accepts: each level as
 * itself where the model takes it, else the nearest it does take, the next
 * higher first. A model that names none of Pi's levels, or whose efforts Otari
 * does not list, is sent each level unchanged.
 *
 * Off is always either sent or hidden, never silently dropped. A model that
 * can stop reasoning maps off to `none`, so Pi sends `reasoning_effort: "none"`
 * instead of omitting it, which would leave the model reasoning at its
 * default. A model that cannot stop reasoning maps off to null: Pi hides off
 * and moves a session at off to minimal, which is sent as the lowest effort
 * the model takes.
 */
export function thinkingLevelMapFor(
  efforts: readonly string[] | undefined,
): { off?: "none" | null } & Record<keyof typeof THINKING_LEVEL_MAP, string> {
  const off = acceptsNoReasoning(efforts)
    ? { off: "none" as const }
    : requiresReasoningEffort(efforts)
      ? { off: null }
      : {};
  const accepted = THINKING_LEVELS.filter((level) => efforts?.includes(level));
  if (accepted.length === 0) return { ...off, ...THINKING_LEVEL_MAP };
  const mapped = {} as Record<keyof typeof THINKING_LEVEL_MAP, string>;
  THINKING_LEVELS.forEach((level, index) => {
    const higher = accepted.find(
      (effort) => THINKING_LEVELS.indexOf(effort) >= index,
    );
    mapped[level] = higher ?? (accepted.at(-1) as string);
  });
  return { ...off, ...mapped };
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
          webSearch: isChatKind(item.type),
        },
      },
    ];
  });
}

/**
 * The model kinds Otari says no chat endpoint can serve, mirroring
 * `NOT_CHAT` in Otari's catalog. Other kinds stay: some providers serve
 * image, audio and decision models through chat completions, so their kind
 * alone does not rule a chat request out.
 */
const NOT_CHAT_TYPES = new Set([
  "embedding",
  "rerank",
  "transcription",
  "other",
]);

/** Whether a model of `kind` is a chat model, taking one of no stated kind to be. */
function isChatKind(kind: unknown): boolean {
  return typeof kind !== "string" || kind.trim().toLowerCase() === "chat";
}

/** Whether a model of `kind`, or of no stated kind, can serve a chat request. */
function servesChat(kind: unknown): boolean {
  return (
    typeof kind !== "string" || !NOT_CHAT_TYPES.has(kind.trim().toLowerCase())
  );
}

/**
 * A listed model as the models it contributes, or `undefined` when the entry
 * is malformed. An empty array is a valid entry that serves no chat request.
 */
function parseStandardEntry(value: unknown): OtariModel[] | undefined {
  const item = record(value);
  if (!item || typeof item.id !== "string" || item.id.trim() === "")
    return undefined;
  // Otari can list every kind of model it serves, while Pi knows only chat
  // models. Leave out the kinds no chat endpoint can serve rather than offer
  // them as chat models that fail when selected.
  if (!servesChat(item.type)) return [];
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
    reasoningEfforts: parseEfforts(record(item.reasoning)?.supported_efforts),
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
  const entries = root.data.map(parseStandardEntry);
  const models = entries.flatMap((entry) => entry ?? []);
  // A list of valid entries that all serve other kinds of requests is not an
  // invalid model list; it just has no chat models to offer.
  if (root.data.length > 0 && entries.every((entry) => entry === undefined)) {
    throw new Error("Model response contains no valid model entries");
  }
  return models;
}

export function selectorsToModels(selectors: string[]): OtariModel[] {
  return selectors.map((id) => ({ id, name: id, source: "environment" }));
}

/** Pi registers these as chat models, because Otari serves them through chat completions. */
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
