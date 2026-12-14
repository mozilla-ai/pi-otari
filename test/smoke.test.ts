import type { Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOtariExtension } from "../src/index.js";
import type { RuntimeState } from "../src/types.js";
import { WEB_GUIDELINES_SECTION } from "../src/web-guidelines.js";

function extensionApi(
  overrides: Partial<Record<keyof ExtensionAPI, unknown>> = {},
): ExtensionAPI {
  return {
    on: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerProvider: vi.fn(),
    registerCommand: vi.fn(),
    appendEntry: vi.fn(),
    ...overrides,
  } as unknown as ExtensionAPI;
}

describe("package scaffold", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("supports an empty initial runtime state", () => {
    const state: RuntimeState = {
      models: [],
      diagnostics: [],
      discoverySource: "none",
    };
    expect(state.models).toEqual([]);
  });

  it("registers the provider without doing credential-dependent startup discovery", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [{ id: "mzai:test-model" }] })),
    );
    vi.stubGlobal("fetch", fetcher);
    const registerProvider = vi.fn();
    const pi = extensionApi({ registerProvider });

    await createOtariExtension({
      env: { OTARI_API_KEY: "tk_env" },
      fetch: fetcher as typeof fetch,
    })(pi);

    expect(fetcher).not.toHaveBeenCalled();
    expect(registerProvider).toHaveBeenCalledWith(
      expect.objectContaining({ id: "otari" }),
    );
  });

  it("registers native provider auth on Pi 0.81.0", async () => {
    const registerProvider = vi.fn();
    const pi = extensionApi({ registerProvider });

    await createOtariExtension({ env: {}, piVersion: "0.81.0" })(pi);

    expect(registerProvider).toHaveBeenCalledWith(
      expect.objectContaining({ id: "otari" }),
    );
    // Subagent routing needs Pi 0.99.0.
    expect(pi.on).not.toHaveBeenCalledWith("tool_call", expect.anything());
  });

  it.each([
    [{}, ["web_search", "web_fetch"]],
    [{ OTARI_WEB_SEARCH: "off" }, ["web_fetch"]],
    [{ OTARI_WEB_FETCH: "off" }, ["web_search"]],
    [{ OTARI_WEB_SEARCH: "off", OTARI_WEB_FETCH: "off" }, []],
  ] as const)(
    "adds web guidelines only for configured tools: %j",
    async (env, names) => {
      const on = vi.fn();
      const registerProvider = vi.fn();
      const fetcher = vi.fn(
        async (url: string | URL | Request) =>
          new Response(
            JSON.stringify({
              data: String(url).endsWith("/tools")
                ? [
                    { id: "otari_web_search", available: true },
                    { id: "otari_web_fetch", available: true },
                  ]
                : [{ id: "test-model" }],
            }),
          ),
      );
      await createOtariExtension({ env, piVersion: "0.81.0", fetch: fetcher })(
        extensionApi({ on, registerProvider }),
      );
      const provider = registerProvider.mock.calls[0][0] as Provider;
      await provider.refreshModels?.({
        allowNetwork: true,
        credential: { type: "api_key", key: "tk_test" },
        signal: new AbortController().signal,
        publish: async (publication) => {
          publication.update?.();
          return true;
        },
      });
      const handler = on.mock.calls.find(
        ([name]) => name === "before_agent_start",
      )?.[1];
      expect(handler).toBeTypeOf("function");
      const event: {
        systemPromptOptions: { sections?: Record<string, string> };
      } = { systemPromptOptions: {} };
      handler(event, { model: { provider: "otari", id: "test-model" } });
      const rules = (
        event.systemPromptOptions.sections?.[WEB_GUIDELINES_SECTION] ?? ""
      )
        .split("\n")
        .filter(Boolean);
      expect(rules).toHaveLength(names.length);
      for (const name of names) {
        expect(rules.join("\n")).toContain(name);
      }
    },
  );

  it("routes subagents on Pi 0.99.0", async () => {
    const pi = extensionApi();

    await createOtariExtension({ env: {}, piVersion: "0.99.0" })(pi);

    expect(pi.on).toHaveBeenCalledWith("tool_call", expect.any(Function));
  });

  it("reports a clear upgrade message on unsupported Pi versions", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const registerProvider = vi.fn();
    const pi = extensionApi({
      on: vi.fn((name: string, handler: (...args: unknown[]) => unknown) =>
        handlers.set(name, handler),
      ),
      registerProvider,
    });

    await createOtariExtension({ env: {}, piVersion: "0.80.10" })(pi);
    const notify = vi.fn();
    await handlers.get("session_start")?.(
      { reason: "startup" },
      {
        hasUI: true,
        model: undefined,
        ui: { notify, setStatus: vi.fn() },
      },
    );

    expect(registerProvider).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      "pi-otari requires Pi 0.81.0 or newer. Run `pi update`.",
      "error",
    );
  });

  it("registers Otari without an environment key so /login can find it", async () => {
    const registerProvider = vi.fn();
    const pi = extensionApi({ registerProvider });

    await createOtariExtension({ env: {} })(pi);

    expect(registerProvider).toHaveBeenCalledWith(
      expect.objectContaining({ id: "otari" }),
    );
    expect(pi.registerCommand).toHaveBeenCalledWith(
      "attest",
      expect.objectContaining({ handler: expect.any(Function) }),
    );
  });
});
