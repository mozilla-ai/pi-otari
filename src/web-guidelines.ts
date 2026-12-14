import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { GatewayToolState } from "./gateway-tools.js";
import { isPrivateSelection } from "./private-inference.js";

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
      // Recommend only tools confirmed by GET /tools. Requests may still
      // optimistically declare unknown tools, but the prompt must not assume them.
      if (state.offered) {
        event.systemPromptOptions.promptGuidelines ??= [];
        event.systemPromptOptions.promptGuidelines.push(state.tool.guideline);
      }
    }
  });
}
