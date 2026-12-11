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
  webSearchPiiFilter: true,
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
    registerEntryRenderer: vi.fn(),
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

  it("marks a private model TEE and names no gateway tool for it", async () => {
    const webSearch = new GatewayToolState(WEB_SEARCH);
    webSearch.probed("available");
    const { handlers } = harness(
      { models: [], diagnostics: [], discoverySource: "none" },
      new Set(),
      [webSearch],
    );
    const ctx = context();
    await handlers.get("model_select")?.(
      { model: { provider: "otari", id: "tinfoil:gpt-oss-120b" } },
      ctx,
    );
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-otari",
      "Otari → tinfoil:gpt-oss-120b · TEE",
    );
  });

  it("names the enclave's web search for a private model that searches", async () => {
    const { handlers } = harness({
      config,
      models: [],
      diagnostics: [],
      discoverySource: "none",
    });
    const ctx = context();
    await handlers.get("model_select")?.(
      { model: { provider: "otari", id: "tinfoil:gpt-oss-120b" } },
      ctx,
    );
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "pi-otari",
      "Otari → tinfoil:gpt-oss-120b · TEE · web search",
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
