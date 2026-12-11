import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { GatewayTool, GatewayToolState } from "./gateway-tools.js";
import { isPrivateSelection } from "./private-inference.js";

const GUIDELINES: Record<GatewayTool["configKey"], string> = {
  webSearch:
    "Use web_search before curl, wget, or bash for web research, company and market questions, and current events. Search for independent third-party coverage as well as first-party sources; fetching company sites alone is not sufficient research.",
  webFetch:
    "Use web_fetch before curl, wget, or bash to read public web pages, especially JavaScript-rendered pages. Shell fetching can return only an empty HTML shell instead of the rendered content.",
};

/** tools contains only the gateway tools enabled by the configuration. */
export function registerWebGuidelines(
  pi: ExtensionAPI,
  tools: readonly GatewayToolState[],
): void {
  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.model?.provider !== "otari" || isPrivateSelection(ctx.model.id)) {
      return;
    }

    for (const state of tools) {
      // Match the request path, including optimistic hybrid gateways with no
      // GET /tools. `offered` is only for the user-facing status line.
      if (state.active) {
        event.systemPromptOptions.promptGuidelines ??= [];
        event.systemPromptOptions.promptGuidelines.push(
          GUIDELINES[state.tool.configKey],
        );
      }
    }
  });
}
