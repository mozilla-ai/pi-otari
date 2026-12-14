import { describe, expect, it, vi } from "vitest";
import {
  observeServedResponses,
  parseCostUsd,
} from "../src/served-response.js";

const CHAT_URL = "https://api.otari.ai/api/v1/chat/completions";

function servedHeaders(
  values: Record<string, string> = {},
): Record<string, string> {
  return {
    "content-type": "text/event-stream",
    ...values,
  };
}

/** An SSE chat stream with a content chunk and Otari's terminal usage chunk. */
function sse(costUsd = "0.012400"): string {
  return [
    'data: {"id":"c","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
    `data: {"id":"c","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"cost_usd":"${costUsd}","pricing_source":"organization"}}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
}

function fetchWith(
  body: BodyInit,
  init: { status?: number; headers?: Record<string, string> } = {},
) {
  return vi.fn(
    async () =>
      new Response(body, {
        status: init.status ?? 200,
        headers: init.headers ?? servedHeaders(),
      }),
  );
}

describe("parseCostUsd", () => {
  it("reads Otari's six-decimal USD string", () => {
    expect(parseCostUsd({ cost_usd: "0.012400" })).toBe(0.0124);
    expect(parseCostUsd({ cost_usd: "0.000000" })).toBe(0);
  });

  it("rejects anything that is not a non-negative decimal string", () => {
    for (const value of [
      undefined,
      null,
      0.0124,
      "-1",
      "free",
      "",
      "  ",
      "NaN",
      "Infinity",
      NaN,
      Infinity,
    ])
      expect(parseCostUsd({ cost_usd: value })).toBeUndefined();
    expect(parseCostUsd(undefined)).toBeUndefined();
  });
});

describe("observeServedResponses", () => {
  it("reads the settled cost from the terminal SSE usage chunk and keeps every byte", async () => {
    const onCost = vi.fn();
    const body = sse();
    const response = await observeServedResponses(fetchWith(body), { onCost })(
      CHAT_URL,
      { method: "POST" },
    );
    expect(await response.text()).toBe(body);
    expect(onCost).toHaveBeenCalledTimes(1);
    expect(onCost).toHaveBeenCalledWith(0.0124);
  });

  it("takes the last reported cost when a stream carries more than one", async () => {
    const onCost = vi.fn();
    const body = `${sse("0.001000")}${sse("0.090000")}`;
    const response = await observeServedResponses(fetchWith(body), { onCost })(
      CHAT_URL,
      { method: "POST" },
    );
    await response.text();
    expect(onCost).toHaveBeenLastCalledWith(0.09);
  });

  it("reads a non-streaming JSON body", async () => {
    const onCost = vi.fn();
    const payload = JSON.stringify({
      choices: [{ message: { role: "assistant", content: "hi" } }],
      usage: { cost_usd: "1.250000", pricing_source: "defaults" },
    });
    const response = await observeServedResponses(
      fetchWith(payload, {
        headers: {
          "content-type": "application/json",
        },
      }),
      { onCost },
    )(CHAT_URL, { method: "POST" });
    expect(await response.text()).toBe(payload);
    expect(onCost).toHaveBeenCalledWith(1.25);
  });

  it("splits SSE lines across chunks the way a network read can", async () => {
    const onCost = vi.fn();
    const body = sse();
    const split = body.indexOf("cost_usd");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(body.slice(0, split)));
        controller.enqueue(encoder.encode(body.slice(split)));
        controller.close();
      },
    });
    const inner = vi.fn(
      async () => new Response(stream, { headers: servedHeaders() }),
    );
    const response = await observeServedResponses(inner, { onCost })(CHAT_URL, {
      method: "POST",
    });
    expect(await response.text()).toBe(body);
    expect(onCost).toHaveBeenCalledWith(0.0124);
  });

  it("reads the cost when the input is a Request", async () => {
    const onCost = vi.fn();
    const body = sse();
    const response = await observeServedResponses(fetchWith(body), { onCost })(
      new Request(CHAT_URL, { method: "POST", body: "{}" }),
    );
    expect(await response.text()).toBe(body);
    expect(onCost).toHaveBeenCalledWith(0.0124);
  });

  it("reads a JSON body split across two chunks", async () => {
    const onCost = vi.fn();
    const payload = JSON.stringify({
      choices: [{ message: { role: "assistant", content: "hi" } }],
      usage: { cost_usd: "1.250000" },
    });
    const split = payload.indexOf("cost_usd");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(payload.slice(0, split)));
        controller.enqueue(encoder.encode(payload.slice(split)));
        controller.close();
      },
    });
    const response = await observeServedResponses(
      vi.fn(
        async () =>
          new Response(stream, {
            headers: { "content-type": "application/json" },
          }),
      ),
      { onCost },
    )(CHAT_URL, { method: "POST" });
    expect(await response.text()).toBe(payload);
    expect(onCost).toHaveBeenCalledWith(1.25);
  });

  it("reads SSE when a multi-byte character is split across chunks", async () => {
    const onCost = vi.fn();
    const body = sse().replace('"hi"', '"5 €"');
    const bytes = new TextEncoder().encode(body);
    const split = bytes.indexOf(0xe2) + 1;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
    });
    const response = await observeServedResponses(
      vi.fn(async () => new Response(stream, { headers: servedHeaders() })),
      { onCost },
    )(CHAT_URL, { method: "POST" });
    expect(await response.text()).toBe(body);
    expect(onCost).toHaveBeenCalledWith(0.0124);
  });

  it("stays quiet for other paths, failed responses and unpriced usage", async () => {
    const onCost = vi.fn();
    const observer = { onCost };

    const models = await observeServedResponses(
      fetchWith(sse()),
      observer,
    )("https://api.otari.ai/api/v1/models");
    await models.text();
    const failed = await observeServedResponses(
      fetchWith(sse(), { status: 429 }),
      observer,
    )(CHAT_URL, { method: "POST" });
    await failed.text();
    expect(onCost).not.toHaveBeenCalled();

    const unpriced = await observeServedResponses(
      fetchWith(
        'data: {"choices":[],"usage":{"prompt_tokens":1}}\n\ndata: [DONE]\n\n',
      ),
      observer,
    )(CHAT_URL, { method: "POST" });
    await unpriced.text();
    expect(onCost).not.toHaveBeenCalled();
  });

  it("does not touch a response with no body", async () => {
    const inner = vi.fn(
      async () => new Response(null, { headers: servedHeaders() }),
    );
    const response = await observeServedResponses(inner, {
      onCost: vi.fn(),
    })(CHAT_URL, { method: "POST" });
    expect(response.body).toBeNull();
  });

  it("reads SSE without a content-type header", async () => {
    const onCost = vi.fn();
    const headers = servedHeaders();
    delete headers["content-type"];
    const body = sse();
    const response = await observeServedResponses(
      fetchWith(body, { headers }),
      { onCost },
    )(CHAT_URL, { method: "POST" });
    expect(await response.text()).toBe(body);
    expect(onCost).toHaveBeenCalledWith(0.0124);
  });

  it("reads SSE when the first chunk holds only part of the data prefix", async () => {
    const onCost = vi.fn();
    const body = sse();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode("da"));
        controller.enqueue(encoder.encode(body.slice(2)));
        controller.close();
      },
    });
    const response = await observeServedResponses(
      vi.fn(async () => new Response(stream, { headers: servedHeaders() })),
      { onCost },
    )(CHAT_URL, { method: "POST" });
    expect(await response.text()).toBe(body);
    expect(onCost).toHaveBeenCalledWith(0.0124);
  });

  it("reads the cost from a final SSE line with no trailing newline", async () => {
    const onCost = vi.fn();
    const body = `data: {"choices":[],"usage":{"cost_usd":"0.500000"}}`;
    const response = await observeServedResponses(fetchWith(body), { onCost })(
      CHAT_URL,
      { method: "POST" },
    );
    expect(await response.text()).toBe(body);
    expect(onCost).toHaveBeenCalledWith(0.5);
  });

  it("does not fail the request when a callback throws", async () => {
    const body = sse();
    const response = await observeServedResponses(fetchWith(body), {
      onCost: () => {
        throw new Error("cost callback failed");
      },
    })(CHAT_URL, { method: "POST" });
    expect(response.ok).toBe(true);
    expect(await response.text()).toBe(body);
  });

  it("drops content framing headers that describe the decoded body", async () => {
    const response = await observeServedResponses(
      fetchWith(sse(), {
        headers: {
          ...servedHeaders(),
          "content-encoding": "gzip",
          "content-length": "12",
        },
      }),
      { onCost: vi.fn() },
    )(CHAT_URL, { method: "POST" });
    await response.text();
    expect(response.headers.has("content-encoding")).toBe(false);
    expect(response.headers.has("content-length")).toBe(false);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
  });

  it("passes cancel and source errors through to the reader", async () => {
    const cancelled = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse()));
      },
      cancel: cancelled,
    });
    const response = await observeServedResponses(
      vi.fn(async () => new Response(source, { headers: servedHeaders() })),
      { onCost: vi.fn() },
    )(CHAT_URL, { method: "POST" });
    await response.body?.cancel();
    expect(cancelled).toHaveBeenCalledOnce();

    const failed = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("upstream cut"));
      },
    });
    const errored = await observeServedResponses(
      vi.fn(async () => new Response(failed, { headers: servedHeaders() })),
      { onCost: vi.fn() },
    )(CHAT_URL, { method: "POST" });
    await expect(errored.text()).rejects.toThrow("upstream cut");
  });
});
