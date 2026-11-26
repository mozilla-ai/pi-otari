import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  GatewayToolState,
  WEB_FETCH,
  WEB_SEARCH,
} from "../src/gateway-tools.js";
import type { Catalog } from "../src/staleness.js";
import { registerLifecycleUI } from "../src/status.js";
import type { OtariConfig, RuntimeState } from "../src/types.js";

const config: OtariConfig = {
  baseUrl: "https://api.otari.ai/api/v1",
  discoveryTimeoutMs: 5000,
  environmentModels: [],
  officialHosted: true,
  webSearch: true,
  webFetch: true,
};

function harness(
  state: RuntimeState,
  catalog: Catalog = new Set(),
  gatewayTools: GatewayToolState[] = [],
) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const pi = {
    on: vi.fn((name: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(name, handler),
    ),
  } as unknown as ExtensionAPI;
  const ui = registerLifecycleUI(pi, () => state, catalog, gatewayTools);
  return { handlers, ui };
}

function context(options?: {
  model?: { provider: string; id: string };
  auth?: unknown;
  authError?: Error;
}) {
  return {
    model: options?.model,
    hasUI: true,
    ui: { notify: vi.fn(), setStatus: vi.fn() },
    modelRegistry: {
      getProviderAuth: vi.fn(async () => {
        if (options?.authError) throw options.authError;
        // Default: a configured credential unless a test opts into "unconfigured".
        return "auth" in (options ?? {}) ? options?.auth : { auth: {} };
      }),
    },
  };
}

describe("lifecycle UI", () => {
  it("shows routing status only for Otari models", async () => {
    const { handlers } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context();
    await handlers.get("model_select")?.(
      { model: { provider: "otari", id: "anthropic:claude" } },
      ctx,
    );
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "pi-otari",
      "Otari → anthropic:claude",
    );
    await handlers.get("model_select")?.(
      { model: { provider: "openai", id: "gpt" } },
      ctx,
    );
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("pi-otari", undefined);
  });

  it("names web search in the status only while the deployment offers it", async () => {
    const webSearch = new GatewayToolState(WEB_SEARCH);
    webSearch.probed("available");
    const { handlers } = harness(
      { models: [], diagnostics: [], discoverySource: "none" },
      new Set(),
      [webSearch],
    );
    const ctx = context();
    const select = () =>
      handlers.get("model_select")?.(
        { model: { provider: "otari", id: "anthropic:claude" } },
        ctx,
      );
    await select();
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-otari",
      "Otari → anthropic:claude · web search",
    );
    webSearch.refuse("no backend");
    await select();
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-otari",
      "Otari → anthropic:claude",
    );
    webSearch.probed("unknown");
    await select();
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-otari",
      "Otari → anthropic:claude",
    );
  });

  it("names every offered gateway tool, in declaration order", async () => {
    const webSearch = new GatewayToolState(WEB_SEARCH);
    const webFetch = new GatewayToolState(WEB_FETCH);
    webSearch.probed("available");
    webFetch.probed("available");
    const { handlers } = harness(
      { models: [], diagnostics: [], discoverySource: "none" },
      new Set(),
      [webSearch, webFetch],
    );
    const ctx = context();
    const select = () =>
      handlers.get("model_select")?.(
        { model: { provider: "otari", id: "anthropic:claude" } },
        ctx,
      );
    await select();
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-otari",
      "Otari → anthropic:claude · web search · web fetch",
    );
    webSearch.refuse("no backend");
    await select();
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-otari",
      "Otari → anthropic:claude · web fetch",
    );
  });

  it("redraws the status when web search state changes between events", async () => {
    let refresh = () => {};
    const webSearch = new GatewayToolState(WEB_SEARCH, () => refresh());
    const { handlers, ui } = harness(
      { models: [], diagnostics: [], discoverySource: "none" },
      new Set(),
      [webSearch],
    );
    refresh = () => ui.refreshStatus();
    const ctx = context();
    await handlers.get("model_select")?.(
      { model: { provider: "otari", id: "anthropic:claude" } },
      ctx,
    );
    webSearch.probed("available");
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-otari",
      "Otari → anthropic:claude · web search",
    );
    webSearch.refuse("no backend");
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-otari",
      "Otari → anthropic:claude",
    );
  });

  it("prompts for login when no Otari credentials are configured", async () => {
    const { handlers } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context({ auth: undefined });
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    expect(ctx.modelRegistry.getProviderAuth).toHaveBeenCalledWith("otari");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("/login otari"),
      "warning",
    );
  });

  it("stays quiet when a credential is already configured", async () => {
    const { handlers } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context();
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("does not nag when the credential check fails transiently", async () => {
    const { handlers } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context({ authError: new Error("store unavailable") });
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("surfaces a configuration error and skips the login prompt", async () => {
    const { handlers } = harness({
      models: [],
      diagnostics: [
        { level: "error", code: "config-invalid", message: "bad base url" },
      ],
      discoverySource: "none",
    });
    const ctx = context({ auth: undefined });
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith("bad base url", "error");
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    expect(ctx.modelRegistry.getProviderAuth).not.toHaveBeenCalled();
  });

  it("does not show a success notification", async () => {
    const { handlers } = harness(
      {
        config,
        models: [{ id: "mzai:model", source: "standard" }],
        diagnostics: [],
        discoverySource: "standard",
      },
      new Set(["mzai:model"]),
    );
    const ctx = context({ model: { provider: "otari", id: "mzai:model" } });
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "pi-otari",
      "Otari → mzai:model",
    );
  });

  it("relays a discovery diagnostic through the UI seen at session start", async () => {
    const { handlers, ui } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context();
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    ui.reportDiagnostic({
      level: "warning",
      code: "discovery-prefix",
      message: "Set OTARI_BASE_URL=http://localhost:8000/api/v1",
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Set OTARI_BASE_URL=http://localhost:8000/api/v1",
      "warning",
    );
  });

  it("stays silent about discovery when no UI has been seen", () => {
    const { ui } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    expect(() =>
      ui.reportDiagnostic({ level: "error", code: "x", message: "m" }),
    ).not.toThrow();
  });

  it("stays silent about discovery in a session without a UI", async () => {
    const { handlers, ui } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = { ...context(), hasUI: false };
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    ui.reportDiagnostic({ level: "error", code: "x", message: "m" });
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("warns at session start when the restored Otari model is not in the discovered list", async () => {
    const { handlers } = harness(
      { config, models: [], diagnostics: [], discoverySource: "standard" },
      new Set(["nebius:openai/gpt-oss-120b"]),
    );
    const ctx = context({
      model: { provider: "otari", id: "mzai:openai/gpt-oss-120b" },
    });
    await handlers.get("session_start")?.({ reason: "resume" }, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    const [message, level] = ctx.ui.notify.mock.calls[0];
    expect(level).toBe("warning");
    expect(message).toContain('does not list "mzai:openai/gpt-oss-120b"');
    expect(message).toContain('listed as "nebius:openai/gpt-oss-120b"');
  });

  it("warns on selecting a stale Otari model and stays quiet for listed or non-Otari ones", async () => {
    const { handlers } = harness(
      { config, models: [], diagnostics: [], discoverySource: "standard" },
      new Set(["nebius:openai/gpt-oss-120b"]),
    );
    const ctx = context();
    const select = handlers.get("model_select");
    await select?.(
      { model: { provider: "otari", id: "mzai:openai/gpt-oss-120b" } },
      ctx,
    );
    await select?.(
      { model: { provider: "otari", id: "nebius:openai/gpt-oss-120b" } },
      ctx,
    );
    await select?.({ model: { provider: "openai", id: "gpt" } }, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining('"mzai:openai/gpt-oss-120b"'),
      "warning",
    );
  });

  it("exports each served-by component in its own status key", async () => {
    const { handlers, ui } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context();
    await handlers.get("model_select")?.(
      { model: { provider: "otari", id: "coding-policy" } },
      ctx,
    );
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "pi-otari-provider",
      undefined,
    );
    ui.showServedBy({
      provider: "deepinfra",
      model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      fallback: false,
      attempts: 1,
    });
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "pi-otari-provider",
      "deepinfra",
    );
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "pi-otari-model",
      "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    );
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "pi-otari-fallback",
      undefined,
    );
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "pi-otari-attempts",
      undefined,
    );
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "pi-otari-route",
      "deepinfra",
    );
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "pi-otari",
      "Otari → coding-policy",
    );
  });

  it("exports a fallback and clears every key for a non-Otari model", async () => {
    const { handlers, ui } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context();
    await handlers.get("model_select")?.(
      { model: { provider: "otari", id: "coding-policy" } },
      ctx,
    );
    ui.showServedBy({
      provider: "azure-eu",
      model: "claude-haiku-4-5",
      fallback: true,
      attempts: 3,
    });
    expect(ctx.ui.setStatus).toHaveBeenCalledWith("pi-otari-fallback", "true");
    expect(ctx.ui.setStatus).toHaveBeenCalledWith("pi-otari-attempts", "3");
    await handlers.get("model_select")?.(
      { model: { provider: "openai", id: "gpt" } },
      ctx,
    );
    for (const key of [
      "pi-otari-provider",
      "pi-otari-model",
      "pi-otari-fallback",
      "pi-otari-attempts",
      "pi-otari-route",
    ])
      expect(ctx.ui.setStatus).toHaveBeenCalledWith(key, undefined);
  });

  it("keeps the fields on a repeated turn but clears them for another Otari model", async () => {
    const { handlers, ui } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context();
    const providerCalls = () =>
      ctx.ui.setStatus.mock.calls.filter(
        ([key]) => key === "pi-otari-provider",
      );
    const select = handlers.get("model_select");
    await select?.({ model: { provider: "otari", id: "coding-policy" } }, ctx);
    ui.showServedBy({
      provider: "openai",
      model: "gpt-5-mini",
      fallback: false,
    });
    await select?.({ model: { provider: "otari", id: "coding-policy" } }, ctx);
    expect(providerCalls().at(-1)).toEqual(["pi-otari-provider", "openai"]);
    await select?.({ model: { provider: "otari", id: "other-policy" } }, ctx);
    expect(providerCalls().at(-1)).toEqual(["pi-otari-provider", undefined]);
  });

  it("keeps the route for a virtual model that dispatches to Otari", async () => {
    const { handlers, ui } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context();
    const providerCalls = () =>
      ctx.ui.setStatus.mock.calls.filter(
        ([key]) => key === "pi-otari-provider",
      );
    await handlers.get("model_select")?.(
      { model: { provider: "alias", id: "fast" } },
      ctx,
    );
    ui.showServedBy({ provider: "deepinfra", fallback: false });
    expect(providerCalls().at(-1)).toEqual(["pi-otari-provider", "deepinfra"]);
    // The finished message names the physical model that answered.
    await handlers.get("message_end")?.(
      { message: { role: "assistant", provider: "otari" } },
      ctx,
    );
    expect(providerCalls().at(-1)).toEqual(["pi-otari-provider", "deepinfra"]);
    // The selection line still describes only a physical Otari selection.
    expect(ctx.ui.setStatus).toHaveBeenCalledWith("pi-otari", undefined);
    expect(ctx.ui.setStatus).not.toHaveBeenCalledWith(
      "pi-otari",
      expect.any(String),
    );
  });

  it("drops the route when the virtual model dispatches elsewhere", async () => {
    const { handlers, ui } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context();
    await handlers.get("model_select")?.(
      { model: { provider: "alias", id: "fast" } },
      ctx,
    );
    ui.showServedBy({ provider: "deepinfra", fallback: false });
    await handlers.get("message_end")?.(
      { message: { role: "assistant", provider: "openai" } },
      ctx,
    );
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-otari-route",
      undefined,
    );
  });

  it("ignores non-assistant messages for the route", async () => {
    const { handlers, ui } = harness({
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context();
    await handlers.get("model_select")?.(
      { model: { provider: "alias", id: "fast" } },
      ctx,
    );
    ui.showServedBy({ provider: "deepinfra", fallback: false });
    ctx.ui.setStatus.mockClear();
    await handlers.get("message_end")?.({ message: { role: "user" } }, ctx);
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();
  });

  it("judges no selection before discovery has answered", async () => {
    const { handlers } = harness({
      config,
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context({
      model: { provider: "otari", id: "mzai:openai/gpt-oss-120b" },
    });
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    await handlers.get("model_select")?.({ model: ctx.model }, ctx);
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });
});
