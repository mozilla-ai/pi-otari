/**
 * Private inference through Otari's Tinfoil relay.
 *
 * A `tinfoil:<model>` request is not sent to Otari's chat completions route,
 * which refuses it. It goes to `{base}/tinfoil`, with its body encrypted in
 * this process for a Tinfoil enclave the SDK has attested, so Otari meters
 * and forwards it without being able to read it. Otari reads the model and
 * the output limit from plaintext headers, which this module adds before the
 * body is sealed.
 */

import type { VerificationDocument } from "tinfoil";
import { isPrivateModel, privateModelName } from "./model-mapper.js";
import type { OtariModel, PrivateRoute } from "./types.js";

export { isPrivateModel, privateModelName };

/** The private offerings the last discovery listed, by model id. */
const discoveredRoutes = new Map<string, PrivateRoute>();

/** Remember the routes of the private offerings among `models`, replacing what an earlier discovery listed. */
export function rememberPrivateRoutes(models: readonly OtariModel[]): void {
  discoveredRoutes.clear();
  for (const model of models) {
    if (model.private) discoveredRoutes.set(model.id, model.private);
  }
}

/** Where a request for `id` goes privately, and the model it names there; undefined for a plain model. */
export function privateRouteFor(
  id: string,
  baseUrl: string,
): { relayUrl: string; model: string; webSearch: boolean } | undefined {
  const discovered = discoveredRoutes.get(id);
  if (discovered) {
    return {
      relayUrl: new URL(discovered.relay, baseUrl)
        .toString()
        .replace(/\/+$/, ""),
      model: discovered.model,
      webSearch: discovered.webSearch !== false,
    };
  }
  // A selector set in OTARI_MODELS, before or without discovery: Tinfoil's relay by its name.
  return isPrivateModel(id)
    ? {
        relayUrl: relayBaseUrl(baseUrl),
        model: privateModelName(id),
        webSearch: true,
      }
    : undefined;
}

/** Whether `id` is sent privately to a model the provider's own web search can serve. */
export function searchesPrivately(id: string): boolean {
  const discovered = discoveredRoutes.get(id);
  return discovered ? discovered.webSearch !== false : isPrivateModel(id);
}

/** Whether `id` is sent privately. */
export function isPrivateSelection(id: string): boolean {
  return discoveredRoutes.has(id) || isPrivateModel(id);
}

/** Where Tinfoil publishes the attestation bundle the SDK verifies. */
export const TINFOIL_ATTESTATION_URL = "https://atc.tinfoil.sh";

const MODEL_HEADER = "X-Tinfoil-Model";
const MAX_OUTPUT_TOKENS_HEADER = "X-Tinfoil-Max-Output-Tokens";
const OUTPUT_LIMIT_FIELDS = [
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
] as const;

/** The relay's base URL under an Otari API root such as `.../api/v1`. */
export function relayBaseUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/tinfoil`;
}

/** The part of Tinfoil's SecureClient this module uses. */
export interface AttestedClient {
  reset(): void;
  readonly fetch: typeof fetch;
  /** Verify the enclave and establish the transport; Tinfoil's SDK does this lazily before fetch. */
  ready?(): Promise<void>;
  /** The last verification, including a failed one, once the SDK has attempted it. */
  getVerificationDocument?():
    | VerificationDocument
    | undefined
    | Promise<VerificationDocument | undefined>;
}

export type AttestedClientFactory = (relayBaseUrl: string) => AttestedClient;

/** Tinfoil's SDK, loaded only when a private model is first used. */
export const tinfoilClient: AttestedClientFactory = (() => {
  let sdk: Promise<typeof import("tinfoil")> | undefined;
  return (baseURL: string): AttestedClient => {
    let client: Promise<AttestedClient> | undefined;
    const load = () => {
      sdk ??= import("tinfoil");
      client ??= sdk.then(
        ({ SecureClient }) =>
          new SecureClient({
            baseURL: `${baseURL}/`,
            attestationBundleURL: TINFOIL_ATTESTATION_URL,
          }),
      );
      return client;
    };
    return {
      reset: () => {
        client?.then((loaded) => loaded.reset()).catch(() => {});
      },
      fetch: (async (input, init) =>
        (await load()).fetch(input, init)) as typeof fetch,
      ready: async () => {
        await (await load()).ready?.();
      },
      getVerificationDocument: async () => {
        // Do not load the SDK just to read a document it has not produced.
        if (!client) return undefined;
        return (await client).getVerificationDocument?.();
      },
    };
  };
})();

/** The smallest positive output limit in an OpenAI request body, if it has one. */
function outputLimit(body: Record<string, unknown>): number | undefined {
  const limits = OUTPUT_LIMIT_FIELDS.map((field) => body[field]).filter(
    (value): value is number =>
      typeof value === "number" && Number.isInteger(value) && value > 0,
  );
  return limits.length > 0 ? Math.min(...limits) : undefined;
}

/** How a private model's own web search is turned on. */
export interface PrivateWebSearch {
  /** Mask personal data in the queries before they leave the enclave. */
  piiFilter: boolean;
}

/**
 * Turn on Tinfoil's web search for each chat completion `inner` sends, before
 * the body is sealed. Search runs inside the enclave, so Otari never sees a
 * query; Tinfoil reports the searches in its usage, which Otari bills. A
 * request that already says how to search is left as it is.
 */
export function withPrivateWebSearch(
  inner: typeof fetch,
  search: PrivateWebSearch,
): typeof fetch {
  return (async (input, init) => {
    const request = new Request(input, init);
    if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
      return inner(input, init);
    }
    let text = await request.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const fields = body as Record<string, unknown>;
      fields.web_search_options ??= {};
      if (search.piiFilter) fields.pii_check_options ??= {};
      text = JSON.stringify(fields);
    }
    return inner(request.url, {
      method: request.method,
      headers: request.headers,
      body: text,
      signal: init?.signal ?? request.signal,
    });
  }) as typeof fetch;
}

/** A relay's attested client, and the verification behind it. */
export interface PrivateChannel {
  readonly fetch: typeof fetch;
  /**
   * Verify the enclave, or return the verification already done, and return
   * its document. A failed verification returns the document when the SDK
   * captured one, so the caller can show which step failed.
   */
  attest(): Promise<VerificationDocument | undefined>;
  reset(): void;
}

/**
 * One relay's request path and its attestation, sharing a single attested
 * client so `/attest` verifies exactly the client the next request uses.
 */
export function createPrivateChannel(
  relayUrl: string,
  createClient: AttestedClientFactory = tinfoilClient,
): PrivateChannel {
  const client = createClient(relayUrl);
  const requestFetch = (async (input, init) => {
    const request = new Request(input, init);
    const text = await request.text();
    const headers = new Headers(request.headers);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const fields = body as Record<string, unknown>;
      if (typeof fields.model === "string") {
        headers.set(MODEL_HEADER, fields.model);
      }
      const limit = outputLimit(fields);
      if (limit !== undefined) {
        headers.set(MAX_OUTPUT_TOKENS_HEADER, String(limit));
      }
    }
    try {
      const response = await client.fetch(request.url, {
        method: request.method,
        headers,
        body: text,
        signal: init?.signal ?? request.signal,
      });
      if (attestationListener && !announced.has(relayUrl)) {
        try {
          announce(relayUrl, await client.getVerificationDocument?.());
        } catch {
          // A notice must never fail the request it follows.
        }
      }
      return response;
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) {
        client.reset();
      }
      throw error;
    }
  }) as typeof fetch;

  return {
    fetch: requestFetch,
    async attest() {
      await client.ready?.();
      const document = await client.getVerificationDocument?.();
      if (document?.securityVerified) announced.add(relayUrl);
      return document;
    },
    reset() {
      client.reset();
    },
  };
}

/** One channel per relay, so its enclave is verified once rather than per request. */
const sharedChannels = new Map<string, PrivateChannel>();

export type AttestationListener = (
  document: VerificationDocument,
  relayUrl: string,
) => void;

let attestationListener: AttestationListener | undefined;
const announced = new Set<string>();

/** Hear about a relay's first successful verification, for a one-time notice. */
export function onPrivateAttestation(
  listener: AttestationListener | undefined,
): void {
  attestationListener = listener;
}

/** Forget which relays were announced, so a new session gets its own notice. */
export function resetAttestationAnnouncements(): void {
  announced.clear();
}

function announce(
  relayUrl: string,
  document: VerificationDocument | undefined,
): void {
  if (!attestationListener || !document?.securityVerified) return;
  if (announced.has(relayUrl)) return;
  announced.add(relayUrl);
  attestationListener(document, relayUrl);
}

export function sharedPrivateChannel(relayUrl: string): PrivateChannel {
  let channel = sharedChannels.get(relayUrl);
  if (!channel) {
    channel = createPrivateChannel(relayUrl);
    sharedChannels.set(relayUrl, channel);
  }
  return channel;
}

/**
 * A fetch for one Otari deployment's relay: it labels each request with the
 * headers Otari needs, then sends it through the attested client, which
 * encrypts the body for the enclave and decrypts the answer.
 *
 * One attested client serves every request to the same relay, so the
 * enclave is verified once rather than per request. A request that fails
 * before an answer arrives, other than one the user cancelled, drops the
 * verification, so the next request verifies again.
 */
export function createPrivateFetch(
  relayUrl: string,
  createClient: AttestedClientFactory = tinfoilClient,
): typeof fetch {
  return createPrivateChannel(relayUrl, createClient).fetch;
}
