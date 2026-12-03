import {
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import {
  parseStandardModelList,
  toProviderModel,
} from "../src/model-mapper.js";
import {
  type AttestedClient,
  createPrivateFetch,
  isPrivateModel,
  isPrivateSelection,
  privateModelName,
  relayBaseUrl,
  rememberPrivateRoutes,
} from "../src/private-inference.js";
import { createStreamOtari } from "../src/stream-otari.js";

interface Sent {
  url: string;
  headers: Headers;
  body: string;
}

function fakeClient(
  answer: () => Promise<Response> | Response = () => new Response("{}"),
) {
  const sent: Sent[] = [];
  const relays: string[] = [];
  let resets = 0;
  const factory = (relay: string): AttestedClient => {
    relays.push(relay);
    return {
      reset: () => {
        resets += 1;
      },
      fetch: (async (input, init) => {
        sent.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: String(init?.body),
        });
        return answer();
      }) as typeof fetch,
    };
  };
  return { factory, sent, relays, resets: () => resets };
}

const BASE = "https://otari.example.com/api/v1";
const RELAY = `${BASE}/tinfoil`;

function post(body: unknown) {
  return {
    method: "POST",
    headers: { Authorization: "Bearer otari-key" },
    body: JSON.stringify(body),
  };
}

describe("private model ids", () => {
  it("are the tinfoil instance's models", () => {
    expect(isPrivateModel("tinfoil:gpt-oss-120b")).toBe(true);
    expect(isPrivateModel("tinfoil:")).toBe(false);
    expect(isPrivateModel("openai:gpt-5")).toBe(false);
    expect(isPrivateModel("my-tinfoil:gpt-oss-120b")).toBe(false);
    expect(privateModelName("tinfoil:gpt-oss-120b")).toBe("gpt-oss-120b");
  });

  it("are sent to the relay under the API root", () => {
    expect(relayBaseUrl(BASE)).toBe(`${BASE}/tinfoil`);
    expect(relayBaseUrl(`${BASE}/`)).toBe(`${BASE}/tinfoil`);
  });

  it("are marked TEE in the model picker", () => {
    expect(
      toProviderModel({
        id: "tinfoil:gpt-oss-120b",
        name: "GPT OSS 120B",
        source: "standard",
      }).name,
    ).toBe("GPT OSS 120B · TEE");
    expect(
      toProviderModel({ id: "openai:gpt-5", name: "GPT-5", source: "standard" })
        .name,
    ).toBe("GPT-5");
  });
});

describe("createPrivateFetch", () => {
  it("labels the request with its model and smallest output limit, and sends the body as it was", async () => {
    const client = fakeClient();
    const privateFetch = createPrivateFetch(RELAY, client.factory);
    const body = {
      model: "gpt-oss-120b",
      max_tokens: 4096,
      max_completion_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
    };

    await privateFetch(`${BASE}/tinfoil/chat/completions`, post(body));

    expect(client.relays).toEqual([RELAY]);
    const [sent] = client.sent;
    expect(sent.url).toBe(`${BASE}/tinfoil/chat/completions`);
    expect(sent.headers.get("X-Tinfoil-Model")).toBe("gpt-oss-120b");
    expect(sent.headers.get("X-Tinfoil-Max-Output-Tokens")).toBe("1024");
    expect(sent.headers.get("Authorization")).toBe("Bearer otari-key");
    expect(JSON.parse(sent.body)).toEqual(body);
  });

  it("sends no output limit header when the body sets none", async () => {
    const client = fakeClient();
    const privateFetch = createPrivateFetch(RELAY, client.factory);

    await privateFetch(
      `${BASE}/tinfoil/chat/completions`,
      post({ model: "gpt-oss-120b", max_tokens: 0, messages: [] }),
    );

    expect(client.sent[0].headers.has("X-Tinfoil-Max-Output-Tokens")).toBe(
      false,
    );
  });

  it("verifies the enclave again after a request fails, but not after a cancelled one", async () => {
    let failure: Error = new TypeError("fetch failed");
    const client = fakeClient(() => {
      throw failure;
    });
    const privateFetch = createPrivateFetch(RELAY, client.factory);
    const send = () =>
      privateFetch(
        `${BASE}/tinfoil/chat/completions`,
        post({ model: "gpt-oss-120b", messages: [] }),
      );

    await expect(send()).rejects.toThrow("fetch failed");
    expect(client.resets()).toBe(1);

    failure = new DOMException("The operation was aborted.", "AbortError");
    await expect(send()).rejects.toThrow("aborted");
    expect(client.resets()).toBe(1);
  });
});

const model = {
  id: "tinfoil:gpt-oss-120b",
  baseUrl: BASE,
  api: "openai-completions",
} as Model<"openai-completions">;

function capture() {
  const calls: {
    model: Model<"openai-completions">;
    options?: SimpleStreamOptions;
  }[] = [];
  const delegate = (
    sentModel: Model<"openai-completions">,
    _context: unknown,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    calls.push({ model: sentModel, options });
    const stream = createAssistantMessageEventStream();
    stream.end();
    return stream;
  };
  return { calls, delegate };
}

describe("createStreamOtari for a private model", () => {
  it("sends the bare model to the relay through the private fetch, without gateway tools", async () => {
    const { calls, delegate } = capture();
    let privateCalls = 0;
    const privateFetch = (async () => {
      privateCalls += 1;
      return new Response("{}");
    }) as typeof fetch;
    let wrapped = 0;
    const stream = createStreamOtari(
      new Set(),
      delegate,
      (inner) => {
        wrapped += 1;
        return inner;
      },
      (relayUrl) => {
        expect(relayUrl).toBe(RELAY);
        return privateFetch;
      },
    )(model, { messages: [] } as never, { sessionId: "session-1" });
    for await (const _ of stream) {
      // drain
    }

    expect(calls).toHaveLength(1);
    expect(calls[0].model.id).toBe("gpt-oss-120b");
    expect(calls[0].model.baseUrl).toBe(`${BASE}/tinfoil`);
    await calls[0].options?.fetch?.(`${RELAY}/chat/completions`, {
      method: "POST",
    });
    expect(privateCalls).toBe(1);
    expect(wrapped).toBe(0);
  });

  it("leaves other models on Otari's own route", async () => {
    const { calls, delegate } = capture();
    const stream = createStreamOtari(new Set(), delegate, undefined, () => {
      throw new Error("a standard model must not use the private fetch");
    })({ ...model, id: "openai:gpt-5" }, { messages: [] } as never);
    for await (const _ of stream) {
      // drain
    }

    expect(calls[0].model.id).toBe("openai:gpt-5");
    expect(calls[0].model.baseUrl).toBe(BASE);
  });
});

describe("private offerings Otari lists", () => {
  const listing = {
    data: [
      {
        id: "openai/gpt-oss-120b",
        name: "GPT OSS 120B",
        context_window: 131072,
        pricing: { input_price_per_million: 0.5, output_price_per_million: 1 },
        private_inference: [
          {
            selector: "tinfoil:gpt-oss-120b",
            provider: "tinfoil",
            protocol: "ehbp",
            relay: "/api/v1/tinfoil/",
            model: "gpt-oss-120b",
            pricing: {
              input_price_per_million: 0.1,
              output_price_per_million: 0.2,
            },
          },
          {
            selector: "elsewhere:gpt-oss-120b",
            provider: "elsewhere",
            protocol: "not-yet-spoken",
            relay: "/api/v1/elsewhere/",
            model: "gpt-oss-120b",
          },
        ],
      },
      {
        id: "meta/llama3-3-70b",
        name: "Llama 3.3 70B",
        private_only: true,
        private_inference: [
          {
            selector: "tinfoil:llama3-3-70b",
            provider: "tinfoil",
            protocol: "ehbp",
            relay: "/api/v1/tinfoil/",
            model: "llama3-3-70b",
          },
        ],
      },
    ],
  };

  it("become models of their own, priced as offered, beside the plain one", () => {
    const models = parseStandardModelList(listing);

    expect(models.map((model) => model.id)).toEqual([
      "openai/gpt-oss-120b",
      "tinfoil:gpt-oss-120b",
      "tinfoil:llama3-3-70b",
    ]);
    const [, tee, privateOnly] = models;
    expect(tee.cost?.input).toBe(0.1);
    expect(tee.contextWindow).toBe(131072);
    expect(tee.private).toEqual({
      protocol: "ehbp",
      relay: "/api/v1/tinfoil/",
      model: "gpt-oss-120b",
    });
    expect(toProviderModel(tee).name).toBe("GPT OSS 120B · TEE");
    expect(privateOnly.private?.model).toBe("llama3-3-70b");
  });

  it("are sent to the relay Otari named, with the provider's own model name", async () => {
    rememberPrivateRoutes([
      {
        id: "private-a:model-x",
        source: "standard",
        private: {
          protocol: "ehbp",
          relay: "/api/v1/private-a/",
          model: "model-x",
        },
      },
    ]);
    const { calls, delegate } = capture();
    let relay: string | undefined;
    const stream = createStreamOtari(
      new Set(),
      delegate,
      undefined,
      (relayUrl) => {
        relay = relayUrl;
        return (async () => new Response("{}")) as typeof fetch;
      },
    )({ ...model, id: "private-a:model-x" }, { messages: [] } as never);
    for await (const _ of stream) {
      // drain
    }

    expect(relay).toBe("https://otari.example.com/api/v1/private-a");
    expect(calls[0].model.id).toBe("model-x");
    expect(calls[0].model.baseUrl).toBe(
      "https://otari.example.com/api/v1/private-a",
    );
    expect(isPrivateSelection("private-a:model-x")).toBe(true);
    rememberPrivateRoutes([]);
    expect(isPrivateSelection("private-a:model-x")).toBe(false);
  });
});
