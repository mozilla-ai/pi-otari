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
import {
  registerWebGuidelines,
  WEB_GUIDELINES_SECTION,
} from "../src/web-guidelines.js";

const OTARI = { provider: "otari", id: "test-model" };

/**
 * Both tools enabled and, unless discovered is false, confirmed available.
 * With discovered false they stay as created, before any probe.
 */
function setup({
  discovered = true,
  config = { webSearch: true, webFetch: true },
}: {
  discovered?: boolean;
  config?: { webSearch: boolean; webFetch: boolean };
} = {}) {
  const search = new GatewayToolState(WEB_SEARCH);
  const fetch = new GatewayToolState(WEB_FETCH);
  if (discovered) {
    search.probed("available");
    fetch.probed("available");
  }
  const on = vi.fn();
  registerWebGuidelines(
    { on } as unknown as ExtensionAPI,
    [search, fetch],
    config,
  );
  expect(on).toHaveBeenCalledWith("before_agent_start", expect.any(Function));
  const handler = on.mock.calls[0][1] as (
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ) => void;
  /** Runs the hook and returns every section it leaves behind. */
  const sections = (
    model: { provider: string; id: string } | null = OTARI,
    existing?: Record<string, string>,
  ) => {
    const event = {
      systemPromptOptions: { sections: existing && { ...existing } },
    } as BeforeAgentStartEvent;
    const result = handler(event, { model } as ExtensionContext);
    expect(result).toBeUndefined();
    return event.systemPromptOptions.sections ?? {};
  };
  /** The guidelines the hook adds, one per entry. */
  const run = (model: { provider: string; id: string } = OTARI) =>
    (sections(model)[WEB_GUIDELINES_SECTION] ?? "").split("\n").filter(Boolean);
  return { search, fetch, run, sections };
}

describe("web tool prompt guidelines", () => {
  it("adds no guidance before discovery", () => {
    const { search, fetch, sections } = setup({ discovered: false });
    expect(search.active).toBe(true);
    expect(fetch.active).toBe(true);
    expect(sections(OTARI, { other: "Existing" })).toEqual({
      other: "Existing",
    });
  });

  it("adds no guidance when the tools catalog is unknown, even once accepted", () => {
    const { search, fetch, run } = setup();
    search.probed("unknown");
    fetch.probed("unknown");
    expect(run()).toEqual([]);

    search.accept();
    fetch.accept();
    expect(run()).toEqual([]);
  });

  it.each([
    [{ webSearch: false, webFetch: true }, "web_search", 1],
    [{ webSearch: true, webFetch: false }, "web_fetch", 1],
    [{ webSearch: false, webFetch: false }, "web_", 0],
  ])(
    "never recommends a tool the configuration turned off: %j",
    (config, omitted, count) => {
      // The catalog confirms both, so only the configuration filters.
      const { search, fetch, run } = setup({ config });
      expect([search.offered, fetch.offered]).toEqual([true, true]);
      expect(run()).toHaveLength(count);
      expect(run().join("\n")).not.toContain(omitted);
    },
  );

  it("prefers only tools confirmed available by the gateway catalog", () => {
    const { run } = setup();
    const rules = run();
    expect(rules).toHaveLength(2);
    expect(rules[0]).toBe(`- ${WEB_SEARCH.guideline}`);
    expect(rules[0]).toContain("web_search before curl, wget, or bash");
    expect(rules[0]).toContain("company and market questions");
    expect(rules[0]).toContain("current events");
    expect(rules[0]).toContain("independent third-party coverage");
    expect(rules[1]).toBe(`- ${WEB_FETCH.guideline}`);
    expect(rules[1]).toContain("web_fetch before curl, wget, or bash");
    expect(rules[1]).toContain("JavaScript-rendered pages");
  });

  it("keeps other sections and sets the same rules on each run", () => {
    const { run, sections } = setup();
    expect(sections(OTARI, { other: "Existing" })).toEqual({
      other: "Existing",
      [WEB_GUIDELINES_SECTION]: run().join("\n"),
    });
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

  it("adds no section when both tools are unavailable", () => {
    const { search, fetch, sections } = setup();
    search.probed("unavailable");
    fetch.probed("unavailable");
    expect(sections(OTARI, { other: "Existing" })).toEqual({
      other: "Existing",
    });
    expect(sections()).toEqual({});
  });

  it.each([
    { provider: "openai", id: "test-model" },
    { provider: "otari", id: "tinfoil:test-model" },
  ])("does not guide models without gateway tools: $provider/$id", (model) => {
    expect(setup().sections(model, { other: "Existing" })).toEqual({
      other: "Existing",
    });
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
    expect(setup().sections(null, { other: "Existing" })).toEqual({
      other: "Existing",
    });
    expect(setup().sections(null)).toEqual({});
  });
});
