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

/** The instance Otari's relay serves: it reads every request as `tinfoil:<model>`. */
const PRIVATE_PREFIX = "tinfoil:";

/** Where Tinfoil publishes the attestation bundle the SDK verifies. */
export const TINFOIL_ATTESTATION_URL = "https://atc.tinfoil.sh";

const MODEL_HEADER = "X-Tinfoil-Model";
const MAX_OUTPUT_TOKENS_HEADER = "X-Tinfoil-Max-Output-Tokens";
const OUTPUT_LIMIT_FIELDS = [
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
] as const;

/** Whether `id` is served privately, through Otari's Tinfoil relay. */
export function isPrivateModel(id: string): boolean {
  return id.startsWith(PRIVATE_PREFIX) && id.length > PRIVATE_PREFIX.length;
}

/** The model name the enclave and the relay expect: the id without its prefix. */
export function privateModelName(id: string): string {
  return id.slice(PRIVATE_PREFIX.length);
}

/** The relay's base URL under an Otari API root such as `.../api/v1`. */
export function relayBaseUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/tinfoil`;
}

/** The part of Tinfoil's SecureClient this module uses. */
export interface AttestedClient {
  reset(): void;
  readonly fetch: typeof fetch;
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
  baseUrl: string,
  createClient: AttestedClientFactory = tinfoilClient,
): typeof fetch {
  const client = createClient(relayBaseUrl(baseUrl));
  return (async (input, init) => {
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
      return await client.fetch(request.url, {
        method: request.method,
        headers,
        body: text,
        signal: init?.signal ?? request.signal,
      });
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) {
        client.reset();
      }
      throw error;
    }
  }) as typeof fetch;
}
