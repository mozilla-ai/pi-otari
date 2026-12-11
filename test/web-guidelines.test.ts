import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  GatewayToolState,
  WEB_FETCH,
  WEB_SEARCH,
} from "../src/gateway-tools.js";
import {
  isPrivateSelection,
  rememberPrivateRoutes,
} from "../src/private-inference.js";
import { registerWebGuidelines } from "../src/web-guidelines.js";

function setup() {
  const search = new GatewayToolState(WEB_SEARCH);
  const fetch = new GatewayToolState(WEB_FETCH);
  search.probed("available");
  fetch.probed("available");
  const on = vi.fn();
  registerWebGuidelines({ on } as unknown as ExtensionAPI, [search, fetch]);
  expect(on).toHaveBeenCalledWith("before_agent_start", expect.any(Function));
  const handler = on.mock.calls[0][1] as (
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ) => void;
  const run = (
    model: { provider: string; id: string } | undefined = {
      provider: "otari",
      id: "test-model",
    },
    promptGuidelines?: string[],
  ) => {
    const event = {
      systemPromptOptions: { promptGuidelines },
    } as BeforeAgentStartEvent;
    const result = handler(event, { model } as ExtensionContext);
    expect(result).toBeUndefined();
    return event.systemPromptOptions.promptGuidelines ?? [];
  };
  return { search, fetch, run };
}

describe("web tool prompt guidelines", () => {
  it("adds no guidance before discovery or when the tools catalog is unknown", () => {
    const { search, fetch, run } = setup();
    search.probed("unknown");
    fetch.probed("unknown");
    expect(search.active).toBe(true);
    expect(fetch.active).toBe(true);
    expect(run(undefined, ["Existing rule"])).toEqual(["Existing rule"]);

    search.accept();
    fetch.accept();
    expect(run()).toEqual([]);
  });

  it("prefers only tools confirmed available by the gateway catalog", () => {
    const { run } = setup();
    const rules = run();
    expect(rules).toHaveLength(2);
    expect(rules[0]).toContain("web_search before curl, wget, or bash");
    expect(rules[0]).toContain("company and market questions");
    expect(rules[0]).toContain("current events");
    expect(rules[0]).toContain("independent third-party coverage");
    expect(rules[1]).toContain("web_fetch before curl, wget, or bash");
    expect(rules[1]).toContain("JavaScript-rendered pages");
  });

  it("preserves existing guidelines and adds rules on each run", () => {
    const { search, fetch, run } = setup();
    search.probed("available");
    fetch.probed("available");
    expect(run(undefined, ["Existing rule"])).toEqual([
      "Existing rule",
      ...run(),
    ]);
    expect(run()).toHaveLength(2);
  });

  it.each(["search", "fetch"] as const)(
    "omits unavailable or refused %s guidance and restores it after refresh",
    (name) => {
      const state = setup();
      const tool = state[name];
      const omitted = name === "search" ? "web_search" : "web_fetch";
      tool.probed("unavailable");
      expect(state.run()).toHaveLength(1);
      expect(state.run().join("\n")).not.toContain(omitted);
      tool.probed("available");
      expect(state.run()).toHaveLength(2);
      tool.refuse("not enabled");
      expect(state.run()).toHaveLength(1);
      expect(state.run().join("\n")).not.toContain(omitted);
      tool.probed("unknown");
      expect(state.run()).toHaveLength(1);
      expect(state.run().join("\n")).not.toContain(omitted);
      tool.probed("available");
      expect(state.run()).toHaveLength(2);
    },
  );

  it("leaves guidelines unchanged when both tools are unavailable", () => {
    const { search, fetch, run } = setup();
    search.probed("unavailable");
    fetch.probed("unavailable");
    expect(run(undefined, ["Existing rule"])).toEqual(["Existing rule"]);
  });

  it.each([
    { provider: "openai", id: "test-model" },
    { provider: "otari", id: "tinfoil:test-model" },
  ])("does not guide models without gateway tools: $provider/$id", (model) => {
    expect(setup().run(model, ["Existing rule"])).toEqual(["Existing rule"]);
  });

  it("skips private models identified by discovery rather than their name", () => {
    rememberPrivateRoutes([
      {
        id: "private-alias",
        private: { relay: "/tinfoil", model: "test-model" },
      } as Parameters<typeof rememberPrivateRoutes>[0][number],
    ]);
    try {
      expect(isPrivateSelection("private-alias")).toBe(true);
      expect(setup().run({ provider: "otari", id: "private-alias" })).toEqual(
        [],
      );
    } finally {
      rememberPrivateRoutes([]);
    }
  });

  it("does not guide a session without a selected model", () => {
    const on = vi.fn();
    registerWebGuidelines({ on } as unknown as ExtensionAPI, []);
    const event = { systemPromptOptions: {} };
    on.mock.calls[0][1](event, {});
    expect(event.systemPromptOptions).toEqual({});
  });
});
