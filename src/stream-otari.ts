import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import {
  type PrivateWebSearch,
  privateRouteFor,
  sharedPrivateChannel,
  withPrivateWebSearch,
} from "./private-inference.js";
import { observeServedResponses } from "./served-response.js";
import {
  type Catalog,
  describeStale,
  isStale,
  replacementsFor,
} from "./staleness.js";

function errorMessage(
  model: Model<"openai-completions">,
  error: unknown,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
}

function describeReasoningRejection(
  model: Model<"openai-completions">,
  level: NonNullable<SimpleStreamOptions["reasoning"]>,
  message: string,
): string {
  // The model's map can send a level as a different effort; name what Otari
  // actually received, so the reader is not sent looking for Pi's level name.
  const sent = model.thinkingLevelMap?.[level] ?? level;
  const rejected =
    sent === level
      ? `reasoning level "${level}"`
      : `reasoning level "${level}", sent as reasoning_effort "${sent}"`;
  return [
    `Otari model "${model.id}" rejected ${rejected}.`,
    "Otari did not list this level among the model's, or the model refused it anyway. Try another level, or turn reasoning off where the model offers it.",
    message,
  ].join("\n\n");
}

const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Move a level the model's map hides (null) to the one Pi's picker would
 * choose: the next declared level up, else the next one down. Pi's session
 * clamps what the user picks, but a level can reach the stream without it,
 * such as a subagent's `:level` suffix, and a null map entry is otherwise
 * sent as the raw level, which the model rejects.
 */
export function declaredReasoning(
  model: Model<"openai-completions">,
  level: SimpleStreamOptions["reasoning"],
): SimpleStreamOptions["reasoning"] {
  const map = model.thinkingLevelMap;
  if (!level || map?.[level] !== null) return level;
  const index = LEVELS.indexOf(level as (typeof LEVELS)[number]);
  const declared = (candidate: (typeof LEVELS)[number]) =>
    map[candidate] !== null;
  return (
    LEVELS.slice(index + 1).find(declared) ??
    LEVELS.slice(0, index).reverse().find(declared) ??
    level
  );
}

/**
 * Explain a gateway error for a selector missing from the last discovered
 * list. Otari's own rejections carry their reason in a `detail` field, which
 * the OpenAI client reduces to "<status> status code (no body)", so the
 * discovered list is what tells the user what to do. The gateway's text
 * follows the explanation.
 */
export function explainGatewayError(
  id: string,
  message: string,
  catalog: Catalog,
): string | undefined {
  if (!isStale(catalog, id)) return undefined;
  // This text becomes the assistant error, which Pi checks for transient-
  // looking statuses (429, 5xx) before retrying the turn. Leave the URL out
  // so the check sees only the gateway's own status.
  return [
    describeStale(id, undefined, replacementsFor(id, catalog)),
    message,
  ].join("\n\n");
}

const CONVERSATION_ID_HEADER = "Otari-Conversation-Id";

/**
 * Pi's session id, sent as `Otari-Conversation-Id` so the gateway groups a
 * session's requests into one trace instead of one trace per request. A
 * header the caller set explicitly wins, in any letter case.
 */
export function withConversationId(
  options?: SimpleStreamOptions,
): SimpleStreamOptions | undefined {
  if (!options?.sessionId) return options;
  const name = CONVERSATION_ID_HEADER.toLowerCase();
  if (
    Object.keys(options.headers ?? {}).some((key) => key.toLowerCase() === name)
  )
    return options;
  return {
    ...options,
    headers: {
      ...options.headers,
      [CONVERSATION_ID_HEADER]: options.sessionId,
    },
  };
}

/** One private channel per Otari deployment, so its enclave is verified once. */
function sharedPrivateFetch(relayUrl: string): typeof fetch {
  return sharedPrivateChannel(relayUrl).fetch;
}

/**
 * Replace the catalog estimate with the cost Otari settled the request at.
 * Otari reports one figure, gateway tool charges included, so it becomes the
 * total; the per-kind fields stay the catalog estimate Pi documents them as.
 */
export function withSettledCost(
  message: AssistantMessage,
  costUsd: number,
): AssistantMessage {
  return {
    ...message,
    usage: {
      ...message.usage,
      cost: { ...message.usage.cost, total: costUsd, totalFromProvider: true },
    },
  };
}

/** The host's OpenAI-compatible stream that Otari requests are sent through. */
export type OtariDelegateStream = (
  model: Model<"openai-completions">,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

/**
 * `delegate` performs the request; each host passes its own OpenAI-compatible
 * transport, so this wrapper stays host-independent.
 *
 * `wrapFetch`, when given, decorates the fetch the delegate uses for each
 * request; the provider uses it to declare Otari's gateway-run tools.
 *
 * A `tinfoil:` model is sent to Otari's Tinfoil relay instead, with the
 * bare model name and through `privateFetch`, which encrypts the body for an
 * attested enclave. Gateway tools are not declared on it: Otari cannot run a
 * tool for a request it cannot read. `privateWebSearch`, when given, turns on
 * the enclave's own web search instead, for a model it serves.
 *
 * Every request's response is also read for what the host's client drops:
 * Otari's settled cost, which replaces the catalog estimate on the finished
 * message.
 */
export function createStreamOtari(
  catalog: Catalog,
  delegate: OtariDelegateStream,
  wrapFetch?: (inner: typeof fetch) => typeof fetch,
  privateFetch: (relayUrl: string) => typeof fetch = sharedPrivateFetch,
  privateWebSearch?: PrivateWebSearch,
) {
  return function streamOtari(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ) {
    const stream = createAssistantMessageEventStream();
    const openAIModel = model as Model<"openai-completions">;
    const route = privateRouteFor(openAIModel.id, openAIModel.baseUrl);
    const requestModel: Model<"openai-completions"> = route
      ? { ...openAIModel, id: route.model, baseUrl: route.relayUrl }
      : openAIModel;
    const reasoning = declaredReasoning(openAIModel, options?.reasoning);
    const clamped: SimpleStreamOptions | undefined =
      reasoning === options?.reasoning ? options : { ...options, reasoning };
    // Per request, so a cost is only ever applied to its own message. The
    // private relay is left as is: its enclave encrypts the body, so there is
    // no cost to read.
    let settledCost: number | undefined;
    const streamOptions: SimpleStreamOptions | undefined = route
      ? {
          ...clamped,
          fetch:
            privateWebSearch && route.webSearch
              ? withPrivateWebSearch(
                  privateFetch(route.relayUrl),
                  privateWebSearch,
                )
              : privateFetch(route.relayUrl),
        }
      : {
          ...clamped,
          fetch: observeServedResponses(
            wrapFetch
              ? wrapFetch(clamped?.fetch ?? fetch)
              : (clamped?.fetch ?? fetch),
            {
              onCost: (costUsd) => {
                settledCost = costUsd;
              },
            },
          ),
        };

    (async () => {
      try {
        const attempt = delegate(
          requestModel,
          context,
          withConversationId(streamOptions),
        );
        for await (const event of attempt) {
          if (event.type === "done" && settledCost !== undefined) {
            stream.push({
              ...event,
              message: withSettledCost(event.message, settledCost),
            });
            continue;
          }
          if (event.type !== "error") {
            stream.push(event);
            continue;
          }
          const message = event.error.errorMessage ?? "Unknown Otari error";
          const explanation = explainGatewayError(
            openAIModel.id,
            message,
            catalog,
          );
          if (explanation) {
            stream.push({
              ...event,
              error: { ...event.error, errorMessage: explanation },
            });
          } else if (
            reasoning &&
            /reasoning[_\s-]?effort|reasoning level|thinking level/i.test(
              message,
            )
          ) {
            stream.push({
              ...event,
              error: {
                ...event.error,
                errorMessage: describeReasoningRejection(
                  openAIModel,
                  reasoning,
                  message,
                ),
              },
            });
          } else {
            stream.push(event);
          }
        }
        stream.end();
      } catch (error) {
        stream.push({
          type: "error",
          reason: "error",
          error: errorMessage(openAIModel, error),
        });
        stream.end();
      }
    })();

    return stream;
  };
}
