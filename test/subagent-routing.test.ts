import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEADLINE_MS,
  OUTCOME_DEADLINE_MS,
  registerSubagentRouting,
  type UsualModel,
} from "../src/subagent-routing.js";
import type { OtariConfig } from "../src/types.js";

const config: OtariConfig = {
  baseUrl: "https://otari.test/api/v1",
  token: "tk_env",
  discoveryTimeoutMs: 5000,
  environmentModels: [],
  officialHosted: false,
  webSearch: true,
  webFetch: true,
  webSearchPiiFilter: true,
};

const KNOWN = [
  "otari/openai:gpt-5-mini",
  "otari/anthropic:claude-sonnet-5-5",
  "otari/anthropic:claude-opus-5-5",
];

const answer = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

interface Options {
  settings?: unknown;
  getSettings?: () => unknown;
  fetch?: typeof fetch;
  known?: string[];
  notReasoning?: string[];
  storedKey?: string;
  providerAuth?: () => Promise<unknown>;
  token?: string;
  hasUI?: boolean;
  signal?: AbortSignal;
  activeTools?: string[];
  usualModel?: UsualModel;
}

function harness(options: Options = {}) {
  const handlers = new Map<
    string,
    (event: unknown, ctx: unknown) => Promise<unknown>
  >();
  const bus = new Map<string, (data: unknown) => void>();
  const pi = {
    on: vi.fn((name: string, handler: never) => handlers.set(name, handler)),
    events: {
      on: (channel: string, handler: (data: unknown) => void) => {
        bus.set(channel, handler);
      },
    },
    getActiveTools: () => options.activeTools ?? ["read", "subagent"],
    getSettings: vi.fn(
      options.getSettings ??
        (() =>
          options.settings ?? {
            otari: { subagentRouting: { enabled: true } },
          }),
    ),
  } as unknown as ExtensionAPI;
  const fetcher = vi.fn(
    options.fetch ??
      (async () =>
        answer({
          model: "openai:gpt-5-mini",
          reason: "jev-1.13.0 chose openai:gpt-5-mini with 74%",
        })),
  );
  registerSubagentRouting(
    pi,
    "token" in options ? { ...config, token: options.token } : config,
    { fetch: fetcher, usualModel: options.usualModel },
  );
  const known = new Set(options.known ?? KNOWN);
  const notReasoning = new Set(options.notReasoning ?? []);
  const notify = vi.fn();
  const ctx = {
    hasUI: options.hasUI ?? true,
    signal: options.signal,
    model: { provider: "otari", id: "anthropic:claude-opus-5-5" },
    sessionManager: { getSessionId: () => "session-1" },
    modelRegistry: {
      find: (provider: string, id: string) =>
        known.has(`${provider}/${id}`)
          ? { provider, id, reasoning: !notReasoning.has(id) }
          : undefined,
      hasConfiguredAuth: () => true,
      getProviderAuth:
        options.providerAuth ??
        (async () =>
          options.storedKey
            ? { auth: { apiKey: options.storedKey } }
            : undefined),
    },
    ui: { notify },
  };
  const spawn = async (
    input: Record<string, unknown>,
    toolName = "subagent",
    toolCallId = "call-1",
  ) => {
    const event = { type: "tool_call", toolCallId, toolName, input };
    const result = await handlers.get("tool_call")?.(event, ctx);
    return { input: event.input, result };
  };
  // The parent model's message, with these launches in it, ends.
  const endMessage = (
    launches:
      | Record<string, Record<string, unknown>>
      | Array<[string, Record<string, unknown>]>,
  ) =>
    handlers.get("message_end")?.(
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: (Array.isArray(launches)
            ? launches
            : Object.entries(launches)
          ).map(([id, args]) => ({
            type: "toolCall",
            id,
            name: "subagent",
            arguments: args,
          })),
        },
      },
      ctx,
    );
  const endTurn = () => handlers.get("turn_end")?.({ type: "turn_end" }, ctx);
  // The subagent tool returns, with what pi-subagents says of its children.
  const finish = (
    details: unknown,
    toolName = "subagent",
    toolCallId = "call-1",
  ) =>
    handlers.get("tool_result")?.(
      { type: "tool_result", toolCallId, toolName, details, isError: false },
      ctx,
    );
  // pi-subagents says that a background run ended.
  const complete = async (data: unknown) => {
    bus.get("subagent:async-complete")?.(data);
    await new Promise((resolve) => setTimeout(resolve));
  };
  return { spawn, endMessage, endTurn, finish, complete, ctx, fetcher, notify };
}

const sentBody = (fetcher: ReturnType<typeof vi.fn>) =>
  JSON.parse(String((fetcher.mock.calls[0][1] as RequestInit).body));

describe("subagent routing", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts the subagent on Otari's choice", async () => {
    const { spawn, fetcher, notify } = harness({ storedKey: "tk_stored" });

    const { input, result } = await spawn({ agent: "scout", task: "Find X" });

    expect(result).toBeUndefined();
    expect(input.model).toBe("otari/openai:gpt-5-mini");
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://otari.test/api/v1/routing/recommend");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer tk_stored",
    );
    expect(sentBody(fetcher)).toEqual({
      harness: "pi",
      session_id: "session-1",
      tool_use_id: "call-1",
      agent_type: "scout",
      prompt: "Find X",
      parent_model: "otari/anthropic:claude-opus-5-5",
      requested_model: null,
    });
    expect(notify).toHaveBeenCalledWith(
      "scout starts on otari/openai:gpt-5-mini, Otari's choice (jev-1.13.0 chose openai:gpt-5-mini with 74%)",
      "info",
    );
  });

  it("falls back to the configured key when none is stored", async () => {
    const { spawn, fetcher } = harness();

    await spawn({ agent: "scout", task: "Find X" });

    const init = fetcher.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer tk_env",
    );
  });

  it("sends the caller's model as a fact and keeps its thinking level", async () => {
    const { spawn, fetcher } = harness();

    const { input } = await spawn({
      agent: "scout",
      task: "Find X",
      model: "otari/anthropic:claude-opus-5-5:high",
    });

    expect(sentBody(fetcher).requested_model).toBe(
      "otari/anthropic:claude-opus-5-5:high",
    );
    expect(input.model).toBe("otari/openai:gpt-5-mini:high");
  });

  it("sends the user's candidates that pi can run", async () => {
    const candidates = {
      "openai:gpt-5-mini": "Simple work.",
      "anthropic:claude-opus-5-5": null,
      "mistral:devstral-medium": "Not served to this user.",
    };
    const { spawn, fetcher } = harness({
      settings: { otari: { subagentRouting: { enabled: true, candidates } } },
    });

    await spawn({ agent: "scout", task: "Find X" });

    expect(sentBody(fetcher).candidates).toEqual({
      "openai:gpt-5-mini": "Simple work.",
      "anthropic:claude-opus-5-5": null,
    });
  });

  it("does not ask when fewer than two candidates are available", async () => {
    const candidates = {
      "openai:gpt-5-mini": null,
      "mistral:devstral-medium": null,
    };
    const { spawn, fetcher, notify } = harness({
      settings: { otari: { subagentRouting: { enabled: true, candidates } } },
    });

    const { input } = await spawn({ agent: "scout", task: "Find X" });

    expect(fetcher).not.toHaveBeenCalled();
    expect(input.model).toBeUndefined();
    expect(notify).toHaveBeenCalledWith(
      "Otari did not decide (fewer than two of your candidates are available in pi); scout starts on its usual model",
      "warning",
    );
  });

  it.each([
    ["an HTTP error", async () => answer({ detail: "nope" }, 503), "HTTP 503"],
    [
      "an answer that is not JSON",
      async () => new Response("<html>"),
      "unreadable answer",
    ],
    [
      "an answer with no model",
      async () => answer({}),
      "the answer names no model",
    ],
    [
      "a model pi cannot run",
      async () => answer({ model: "mistral:devstral-medium" }),
      "pi cannot run otari/mistral:devstral-medium",
    ],
    [
      "a network failure",
      async () => {
        throw new TypeError("fetch failed");
      },
      "fetch failed",
    ],
  ])("keeps the usual model on %s", async (_name, fetch, why) => {
    const { spawn, notify } = harness({
      fetch: fetch as typeof globalThis.fetch,
    });

    const { input, result } = await spawn({
      agent: "scout",
      task: "Find X",
      model: "otari/anthropic:claude-sonnet-5-5",
    });

    expect(result).toBeUndefined();
    expect(input.model).toBe("otari/anthropic:claude-sonnet-5-5");
    expect(notify).toHaveBeenCalledWith(
      `Otari did not decide (${why}); scout starts on its usual model`,
      "warning",
    );
  });

  it("keeps the usual model when Otari picks outside the sent list", async () => {
    const candidates = {
      "openai:gpt-5-mini": null,
      "anthropic:claude-sonnet-5-5": null,
    };
    const { spawn } = harness({
      settings: { otari: { subagentRouting: { enabled: true, candidates } } },
      fetch: async () => answer({ model: "anthropic:claude-opus-5-5" }),
    });

    const { input } = await spawn({ agent: "scout", task: "Find X" });

    expect(input.model).toBeUndefined();
  });

  it.each([
    ["another tool", { agent: "scout", task: "x" }, "read"],
    ["a control action", { action: "status", id: "r1" }, "subagent"],
    ["a workflow", { workflow: true, task: "x" }, "subagent"],
    ["parallel tasks", { tasks: [{ agent: "a", task: "x" }] }, "subagent"],
    ["a chain", { chain: [{ agent: "a", task: "x" }] }, "subagent"],
    ["a launch with no task", { agent: "scout" }, "subagent"],
  ])("leaves %s alone", async (_name, input, toolName) => {
    const { spawn, fetcher } = harness();

    await spawn(input, toolName);

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("says that a launch with no task was not routed", async () => {
    const { spawn, notify } = harness();

    await spawn({ agent: "scout" });

    expect(notify).toHaveBeenCalledWith(
      "Otari was not asked (the launch names no task); scout starts on its usual model",
      "warning",
    );
  });

  it.each([
    ["routing is off", { agent: "scout" }, {}],
    [
      "the call starts no single agent",
      { tasks: [{ agent: "a", task: "x" }] },
      undefined,
    ],
  ])(
    "says nothing of a launch with no task when %s",
    async (_name, input, settings) => {
      const { spawn, notify } = harness(settings ? { settings } : {});

      await spawn(input);

      expect(notify).not.toHaveBeenCalled();
    },
  );

  it("does nothing when routing is off", async () => {
    const { spawn, fetcher } = harness({ settings: {} });

    await spawn({ agent: "scout", task: "Find X" });

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports bad settings once and does not ask", async () => {
    const { spawn, fetcher, notify } = harness({
      settings: { otari: { subagentRouting: { enabled: "yes" } } },
    });

    await spawn({ agent: "scout", task: "Find X" });
    await spawn({ agent: "scout", task: "Find Y" });

    expect(fetcher).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      "Subagent routing is off: otari.subagentRouting.enabled must be true or false.",
      "warning",
    );
  });
  it("drops the thinking level when Otari picks a model without reasoning", async () => {
    const { spawn } = harness({ notReasoning: ["openai:gpt-5-mini"] });

    const { input } = await spawn({
      agent: "scout",
      task: "Find X",
      model: "otari/anthropic:claude-opus-5-5:high",
    });

    expect(input.model).toBe("otari/openai:gpt-5-mini");
  });

  it("refuses an id that pi-subagents would read as ending in a level", async () => {
    const { spawn, notify } = harness({
      known: [...KNOWN, "otari/ollama:qwen3:max"],
      fetch: async () => answer({ model: "ollama:qwen3:max" }),
    });

    const { input } = await spawn({ agent: "scout", task: "Find X" });

    expect(input.model).toBeUndefined();
    expect(notify).toHaveBeenCalledWith(
      "Otari did not decide (ollama:qwen3:max ends in what pi-subagents reads as a level); scout starts on its usual model",
      "warning",
    );
  });

  it("keeps such an id when the launch's level follows it", async () => {
    const { spawn } = harness({
      known: [...KNOWN, "otari/ollama:qwen3:max"],
      fetch: async () => answer({ model: "ollama:qwen3:max" }),
    });

    const { input } = await spawn({
      agent: "scout",
      task: "Find X",
      model: "otari/anthropic:claude-opus-5-5:high",
    });

    expect(input.model).toBe("otari/ollama:qwen3:max:high");
  });

  it("does not take an inherited property for a candidate", async () => {
    const candidates = {
      "openai:gpt-5-mini": null,
      "anthropic:claude-sonnet-5-5": null,
    };
    const { spawn, notify } = harness({
      settings: { otari: { subagentRouting: { enabled: true, candidates } } },
      fetch: async () => answer({ model: "constructor" }),
    });

    await spawn({ agent: "scout", task: "Find X" });

    expect(notify).toHaveBeenCalledWith(
      "Otari did not decide (constructor is not one of your candidates); scout starts on its usual model",
      "warning",
    );
  });

  it("keeps the agent name and the task within Otari's limits", async () => {
    const { spawn, fetcher } = harness();
    // An emoji is two UTF-16 units; the limit falls between them.
    const task = `${"a".repeat(65_535)}😀`;

    await spawn({ agent: "a".repeat(200), task });

    const sent = sentBody(fetcher);
    expect(sent.agent_type).toBe("a".repeat(128));
    expect(sent.prompt).toBe("a".repeat(65_535));
  });

  it("gives up when the answer's body stalls past the deadline", async () => {
    vi.useFakeTimers();
    const { spawn, notify } = harness({
      fetch: async () =>
        new Response(new ReadableStream({ start() {} }), { status: 200 }),
    });

    const launched = spawn({ agent: "scout", task: "Find X" });
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    const { input } = await launched;

    expect(input.model).toBeUndefined();
    expect(notify).toHaveBeenCalledWith(
      "Otari did not decide (no answer within 3 seconds); scout starts on its usual model",
      "warning",
    );
  });

  it("gives up when finding the key takes past the deadline", async () => {
    vi.useFakeTimers();
    const { spawn, fetcher } = harness({
      providerAuth: () => new Promise(() => {}),
    });

    const launched = spawn({ agent: "scout", task: "Find X" });
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    const { input } = await launched;

    expect(fetcher).not.toHaveBeenCalled();
    expect(input.model).toBeUndefined();
  });

  it("stops asking, and says nothing, when the turn is cancelled", async () => {
    const turn = new AbortController();
    let seen: AbortSignal | undefined;
    const { spawn, notify } = harness({
      signal: turn.signal,
      fetch: (_url, init) => {
        seen = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
    });

    const launched = spawn({ agent: "scout", task: "Find X" });
    await vi.waitFor(() => expect(seen).toBeDefined());
    turn.abort();
    const { input } = await launched;

    expect(seen?.aborted).toBe(true);
    expect(input.model).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not ask without an API key, and says so once", async () => {
    const { spawn, fetcher, notify } = harness({ token: undefined });

    await spawn({ agent: "scout", task: "Find X" });
    await spawn({ agent: "scout", task: "Find Y" });

    expect(fetcher).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      "Subagent routing is off: there is no Otari API key. Run `/login otari` or set OTARI_API_KEY.",
      "warning",
    );
  });

  it("starts the subagent as usual when pi's settings cannot be read", async () => {
    const { spawn, fetcher, notify } = harness({
      getSettings: () => {
        throw new Error("settings.json is being written");
      },
    });

    const { input, result } = await spawn({ agent: "scout", task: "Find X" });

    expect(result).toBeUndefined();
    expect(input.model).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      "Subagent routing is off: pi's settings could not be read.",
      "warning",
    );
  });

  it("reports bad settings later when there was no UI to report them", async () => {
    const settings = { otari: { subagentRouting: { enabled: "yes" } } };
    const { spawn, ctx, notify } = harness({ settings, hasUI: false });

    await spawn({ agent: "scout", task: "Find X" });
    expect(notify).not.toHaveBeenCalled();
    ctx.hasUI = true;
    await spawn({ agent: "scout", task: "Find Y" });

    expect(notify).toHaveBeenCalledWith(
      "Subagent routing is off: otari.subagentRouting.enabled must be true or false.",
      "warning",
    );
  });

  it("asks about every launch in a message at once", async () => {
    const pending: Array<(response: Response) => void> = [];
    const { spawn, endMessage, fetcher } = harness({
      fetch: () =>
        new Promise<Response>((resolve) => {
          pending.push(resolve);
        }),
    });
    const scout = { agent: "scout", task: "Find X" };
    const worker = { agent: "worker", task: "Fix Y" };

    await endMessage({ "call-1": scout, "call-2": worker });

    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    for (const resolve of pending) {
      resolve(answer({ model: "openai:gpt-5-mini" }));
    }
    const first = await spawn({ ...scout }, "subagent", "call-1");
    const second = await spawn({ ...worker }, "subagent", "call-2");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(first.input.model).toBe("otari/openai:gpt-5-mini");
    expect(second.input.model).toBe("otari/openai:gpt-5-mini");
  });

  it("forgets answers for launches that never ran when the turn ends", async () => {
    const { spawn, endMessage, endTurn, fetcher } = harness();

    await endMessage({ "call-1": { agent: "scout", task: "Find X" } });
    await endTurn();
    await spawn({ agent: "scout", task: "Find X" });

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("asks Otari once for a launch sent with null optional fields", async () => {
    const { spawn, endMessage, fetcher } = harness();

    await endMessage({
      "call-1": {
        agent: "scout",
        task: "Find X",
        tasks: null,
        chain: null,
        action: null,
      },
    });
    // Pi drops the nulls before the tool call.
    const { input } = await spawn({ agent: "scout", task: "Find X" });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(input.model).toBe("otari/openai:gpt-5-mini");
  });

  it("asks again when the launch changed after its message ended", async () => {
    const { spawn, endMessage, fetcher } = harness();

    await endMessage({ "call-1": { agent: "scout", task: "Find X" } });
    const { input } = await spawn({
      agent: "scout",
      task: "Find X",
      model: "otari/anthropic:claude-opus-5-5:high",
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(input.model).toBe("otari/openai:gpt-5-mini:high");
  });

  it("does not ask ahead when pi has no subagent tool", async () => {
    const { endMessage, fetcher } = harness({ activeTools: ["read"] });

    await endMessage({ "call-1": { agent: "scout", task: "Find X" } });

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not ask ahead for launches that share an id", async () => {
    const { endMessage, fetcher } = harness();

    await endMessage([
      ["call-0", { agent: "scout", task: "Find X" }],
      ["call-0", { agent: "worker", task: "Fix Y" }],
      ["", { agent: "worker", task: "Fix Z" }],
    ]);

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reads the settings and the key once for all launches in a message", async () => {
    const providerAuth = vi.fn(async () => undefined);
    const { endMessage, fetcher } = harness({ providerAuth });

    await endMessage({
      "call-1": { agent: "scout", task: "Find X" },
      "call-2": { agent: "worker", task: "Fix Y" },
    });

    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(providerAuth).toHaveBeenCalledTimes(1);
  });

  it("says there is no key, not that candidates are missing", async () => {
    const candidates = {
      "openai:gpt-5-mini": null,
      "anthropic:claude-opus-5-5": null,
    };
    const { spawn, fetcher, notify } = harness({
      token: undefined,
      settings: { otari: { subagentRouting: { enabled: true, candidates } } },
    });

    await spawn({ agent: "scout", task: "Find X" });

    expect(fetcher).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      "Subagent routing is off: there is no Otari API key. Run `/login otari` or set OTARI_API_KEY.",
      "warning",
    );
  });

  it("settles quietly when the session ends while it asks", async () => {
    let found: (auth: unknown) => void = () => {};
    const { endMessage, ctx } = harness({
      settings: {
        otari: {
          subagentRouting: {
            enabled: true,
            candidates: {
              "openai:gpt-5-mini": null,
              "anthropic:claude-opus-5-5": null,
            },
          },
        },
      },
      providerAuth: () =>
        new Promise((resolve) => {
          found = resolve;
        }),
    });

    await endMessage({ "call-1": { agent: "scout", task: "Find X" } });
    // Like pi's context after /new, every getter now throws.
    for (const name of ["signal", "modelRegistry"]) {
      Object.defineProperty(ctx, name, {
        get: () => {
          throw new Error("stale context");
        },
      });
    }
    found(undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("shows Otari's reason as one short, plain line", async () => {
    const { spawn, notify } = harness({
      fetch: async () =>
        answer({
          model: "openai:gpt-5-mini",
          reason: `\u001b[31mred\u001b[0m\n${"x".repeat(500)}`,
        }),
    });

    await spawn({ agent: "scout", task: "Find X" });

    const [message] = notify.mock.calls[0] as [string];
    const reason = message.slice(message.indexOf("(") + 1, -1);
    expect(reason).toBe(`[31mred [0m ${"x".repeat(188)}`);
  });

  describe("the model a launch would have started on", () => {
    it("sends the agent's configured model when the launch names none", async () => {
      const usualModel = vi.fn(async () => "otari/openai:gpt-5-mini:low");
      const { spawn, fetcher, ctx } = harness({ usualModel });

      const { input } = await spawn({ agent: "scout", task: "Find X" });

      expect(usualModel).toHaveBeenCalledWith(expect.anything(), ctx, "scout");
      expect(sentBody(fetcher).requested_model).toBe(
        "otari/openai:gpt-5-mini:low",
      );
      // The level is the agent's own, which pi-subagents still applies.
      expect(input.model).toBe("otari/openai:gpt-5-mini");
    });

    it("does not look the agent up when the launch names a model", async () => {
      const usualModel = vi.fn(async () => "otari/openai:gpt-5-mini");
      const { spawn, fetcher } = harness({ usualModel });

      await spawn({
        agent: "scout",
        task: "Find X",
        model: "otari/anthropic:claude-opus-5-5",
      });

      expect(usualModel).not.toHaveBeenCalled();
      expect(sentBody(fetcher).requested_model).toBe(
        "otari/anthropic:claude-opus-5-5",
      );
    });

    it.each([
      ["cannot say", async () => undefined],
      [
        "fails",
        async () => {
          throw new Error("no pi-subagents");
        },
      ],
      ["names a model too long for Otari", async () => "x".repeat(257)],
    ])("still routes when the lookup %s", async (_name, usualModel) => {
      const { spawn, fetcher } = harness({ usualModel });

      const { input } = await spawn({ agent: "scout", task: "Find X" });

      expect(sentBody(fetcher).requested_model).toBeNull();
      expect(input.model).toBe("otari/openai:gpt-5-mini");
    });
  });

  describe("reporting what a routed subagent consumed", () => {
    const DECISION = "0b0e8a52-6d0e-4c0f-9a57-0c7f6a4f3a11";
    const decided = (body: Record<string, unknown> = {}) =>
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
        init?.method === "PUT"
          ? new Response(null, { status: 204 })
          : answer({
              model: "openai:gpt-5-mini",
              decision_id: DECISION,
              ...body,
            }),
      );
    const child = (overrides: Record<string, unknown> = {}) => ({
      mode: "single",
      results: [
        {
          agent: "scout",
          model: "openai:gpt-5-mini",
          usage: {
            input: 1200,
            output: 340,
            cacheRead: 42000,
            cacheWrite: 9000,
            cost: 0.01,
            turns: 3,
          },
          ...overrides,
        },
      ],
    });

    it("sends the child's token counts and model to the decision", async () => {
      const fetch = decided();
      const { spawn, finish, fetcher } = harness({
        fetch,
        storedKey: "tk_stored",
      });
      await spawn({ agent: "scout", task: "Find X" });

      const result = await finish(child());

      expect(result).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(2);
      const [url, init] = fetcher.mock.calls[1] as [string, RequestInit];
      expect(url).toBe(
        `https://otari.test/api/v1/routing/decisions/${DECISION}/outcome`,
      );
      expect(init.method).toBe("PUT");
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer tk_stored",
      );
      expect(JSON.parse(String(init.body))).toEqual({
        usage: [
          {
            model: "openai:gpt-5-mini",
            input_tokens: 1200,
            output_tokens: 340,
            cache_read_tokens: 42000,
            cache_write_tokens: 9000,
          },
        ],
      });
    });

    it("names the model the launch started on when the child names none", async () => {
      const { spawn, finish, fetcher } = harness({ fetch: decided() });
      await spawn({ agent: "scout", task: "Find X" });

      await finish(child({ model: undefined }));

      const init = fetcher.mock.calls[1][1] as RequestInit;
      expect(JSON.parse(String(init.body)).usage[0].model).toBe(
        "otari/openai:gpt-5-mini",
      );
    });

    it("reports once", async () => {
      const { spawn, finish, fetcher } = harness({ fetch: decided() });
      await spawn({ agent: "scout", task: "Find X" });

      await finish(child());
      await finish(child());

      expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["Otari named no decision", { decision_id: undefined }, child()],
      [
        "the launch went to the background",
        {},
        child({
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }),
      ],
      ["the result has no children", {}, { mode: "single", results: [] }],
      ["the result has no details", {}, undefined],
    ])("sends nothing when %s", async (_name, body, details) => {
      const { spawn, finish, fetcher } = harness({ fetch: decided(body) });
      await spawn({ agent: "scout", task: "Find X" });

      await finish(details);

      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("reports a background launch when its run ends, also after the turn", async () => {
      const { spawn, finish, endTurn, complete, fetcher } = harness({
        fetch: decided(),
      });
      await spawn({ agent: "scout", task: "Find X" });
      await finish({ mode: "single", results: [], asyncId: "run-1" });
      await endTurn();
      expect(fetcher).toHaveBeenCalledTimes(1);

      await complete({ runId: "run-1", ...child() });
      await complete({ runId: "run-1", ...child() });

      expect(fetcher).toHaveBeenCalledTimes(2);
      const [url, init] = fetcher.mock.calls[1] as [string, RequestInit];
      expect(url).toContain(`/routing/decisions/${DECISION}/outcome`);
      expect(JSON.parse(String(init.body)).usage[0]).toMatchObject({
        model: "openai:gpt-5-mini",
        input_tokens: 1200,
      });
    });

    it("sends nothing for a background run it did not route", async () => {
      const { complete, fetcher } = harness({ fetch: decided() });

      await complete({ runId: "run-9", ...child() });

      expect(fetcher).not.toHaveBeenCalled();
    });

    it("sends nothing for a launch Otari did not route", async () => {
      const { spawn, finish, fetcher } = harness({
        fetch: async () => answer({}, 503),
      });
      await spawn({ agent: "scout", task: "Find X" });

      await finish(child());

      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("sends nothing for another tool, or after the turn ended", async () => {
      const { spawn, finish, endTurn, fetcher } = harness({
        fetch: decided(),
      });
      await spawn({ agent: "scout", task: "Find X" });

      await finish(child(), "bash");
      await endTurn();
      await finish(child());

      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("leaves the result alone when Otari refuses the report", async () => {
      const { spawn, finish, notify } = harness({
        fetch: async (_url, init) =>
          init?.method === "PUT"
            ? answer({ detail: "No such decision." }, 404)
            : answer({ model: "openai:gpt-5-mini", decision_id: DECISION }),
      });
      await spawn({ agent: "scout", task: "Find X" });
      notify.mockClear();

      await expect(finish(child())).resolves.toBeUndefined();
      expect(notify).not.toHaveBeenCalled();
    });

    it("gives up on a report Otari does not take in time", async () => {
      vi.useFakeTimers();
      const { spawn, finish, notify } = harness({
        fetch: (_url, init) =>
          init?.method === "PUT"
            ? new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener("abort", () =>
                  reject(init.signal?.reason),
                );
              })
            : Promise.resolve(
                answer({ model: "openai:gpt-5-mini", decision_id: DECISION }),
              ),
      });
      await spawn({ agent: "scout", task: "Find X" });
      notify.mockClear();

      const finished = finish(child());
      await vi.advanceTimersByTimeAsync(OUTCOME_DEADLINE_MS);

      await expect(finished).resolves.toBeUndefined();
      expect(notify).not.toHaveBeenCalled();
    });
  });
});
