import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import { observeServedResponses, type ServedBy } from "./served-response.js";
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
  return [
    `Otari model "${model.id}" rejected reasoning level "${level}".`,
    "Otari does not currently expose this model's supported reasoning levels. Try another level or disable reasoning.",
    message,
  ].join("\n\n");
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
 * Every request's response is also read for what the host's client drops:
 * the served-by headers, passed to `onServedBy`, and Otari's settled cost,
 * which replaces the catalog estimate on the finished message.
 */
export function createStreamOtari(
  catalog: Catalog,
  delegate: OtariDelegateStream,
  wrapFetch?: (inner: typeof fetch) => typeof fetch,
  onServedBy?: (servedBy: ServedBy) => void,
) {
  return function streamOtari(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ) {
    const stream = createAssistantMessageEventStream();
    const openAIModel = model as Model<"openai-completions">;
    // Per request, so a cost is only ever applied to its own message.
    let settledCost: number | undefined;
    const inner = options?.fetch ?? fetch;
    const streamOptions: SimpleStreamOptions = {
      ...options,
      fetch: observeServedResponses(wrapFetch ? wrapFetch(inner) : inner, {
        onServedBy,
        onCost: (costUsd) => {
          settledCost = costUsd;
        },
      }),
    };

    (async () => {
      try {
        const attempt = delegate(
          openAIModel,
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
            options?.reasoning &&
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
                  options.reasoning,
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
