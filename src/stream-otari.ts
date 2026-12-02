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
  createPrivateFetch,
  isPrivateModel,
  privateModelName,
  relayBaseUrl,
} from "./private-inference.js";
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

const privateFetches = new Map<string, typeof fetch>();

/** One private fetch per Otari deployment, so its enclave is verified once. */
function sharedPrivateFetch(baseUrl: string): typeof fetch {
  let found = privateFetches.get(baseUrl);
  if (!found) {
    found = createPrivateFetch(baseUrl);
    privateFetches.set(baseUrl, found);
  }
  return found;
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
 * tool for a request it cannot read.
 */
export function createStreamOtari(
  catalog: Catalog,
  delegate: OtariDelegateStream,
  wrapFetch?: (inner: typeof fetch) => typeof fetch,
  privateFetch: (baseUrl: string) => typeof fetch = sharedPrivateFetch,
) {
  return function streamOtari(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ) {
    const stream = createAssistantMessageEventStream();
    const openAIModel = model as Model<"openai-completions">;
    const isPrivate = isPrivateModel(openAIModel.id);
    const requestModel: Model<"openai-completions"> = isPrivate
      ? {
          ...openAIModel,
          id: privateModelName(openAIModel.id),
          baseUrl: relayBaseUrl(openAIModel.baseUrl),
        }
      : openAIModel;
    const streamOptions: SimpleStreamOptions | undefined = isPrivate
      ? { ...options, fetch: privateFetch(openAIModel.baseUrl) }
      : wrapFetch
        ? { ...options, fetch: wrapFetch(options?.fetch ?? fetch) }
        : options;

    (async () => {
      try {
        const attempt = delegate(
          requestModel,
          context,
          withConversationId(streamOptions),
        );
        for await (const event of attempt) {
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
