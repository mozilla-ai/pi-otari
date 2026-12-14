import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { GatewayToolState } from "./gateway-tools.js";
import { isPrivateSelection } from "./private-inference.js";

/**
 * The system-prompt section that carries the guidelines. Pi renders custom
 * sections whatever the preamble, while its `promptGuidelines` only reach the
 * default prompt's rules and are dropped under a custom SYSTEM.md or
 * --system-prompt.
 */
export const WEB_GUIDELINES_SECTION = "otari_web_tools";

/** tools contains only the gateway tools enabled by the configuration. */
export function registerWebGuidelines(
  pi: ExtensionAPI,
  tools: readonly GatewayToolState[],
): void {
  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.model?.provider !== "otari" || isPrivateSelection(ctx.model.id)) {
      return;
    }

    // Recommend only tools confirmed by GET /tools. Requests may still
    // optimistically declare unknown tools, but the prompt must not assume them.
    const rules = tools
      .filter((state) => state.offered)
      .map((state) => `- ${state.tool.guideline}`);
    if (rules.length === 0) return;
    event.systemPromptOptions.sections ??= {};
    event.systemPromptOptions.sections[WEB_GUIDELINES_SECTION] =
      rules.join("\n");
  });
}
