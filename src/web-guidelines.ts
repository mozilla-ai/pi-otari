import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { GatewayToolState } from "./gateway-tools.js";
import { isPrivateSelection, searchesPrivately } from "./private-inference.js";
import type { OtariConfig } from "./types.js";

/**
 * The system-prompt section that carries the guidelines. Pi renders custom
 * sections whatever the preamble, while its `promptGuidelines` only reach the
 * default prompt's rules and are dropped under a custom SYSTEM.md or
 * --system-prompt.
 */
export const WEB_GUIDELINES_SECTION = "otari_web_tools";

/**
 * The rule for a private model, whose enclave searches the web itself. It
 * names no tool: the request declares none, so the model would otherwise try
 * to call one Pi does not have.
 */
export const PRIVATE_WEB_SEARCH_GUIDELINE =
  "Use your built-in web search before curl, wget, or bash for web research, company and market questions, and current events. Look for independent third-party coverage as well as first-party sources.";

/**
 * The guideline bullets for a run on model, one per gateway tool that the
 * configuration enables and the catalog confirmed, or the enclave's search for
 * a private chat model, or undefined when none apply. Shared by the Pi and omp entries, which differ only in where they
 * put the text.
 */
export function webGuidelines(
  tools: readonly GatewayToolState[],
  config: Pick<OtariConfig, "webSearch" | "webFetch">,
  model: { provider: string; id: string } | undefined,
): string | undefined {
  if (model?.provider !== "otari") return undefined;
  if (isPrivateSelection(model.id)) {
    return config.webSearch && searchesPrivately(model.id)
      ? `- ${PRIVATE_WEB_SEARCH_GUIDELINE}`
      : undefined;
  }
  // Recommend only tools confirmed by GET /tools. Requests may still
  // optimistically declare unknown tools, but the prompt must not assume them.
  const rules = tools
    .filter((state) => config[state.tool.configKey] && state.offered)
    .map((state) => `- ${state.tool.guideline}`);
  return rules.length > 0 ? rules.join("\n") : undefined;
}

export function registerWebGuidelines(
  pi: ExtensionAPI,
  tools: readonly GatewayToolState[],
  config: Pick<OtariConfig, "webSearch" | "webFetch">,
): void {
  pi.on("before_agent_start", (event, ctx) => {
    const rules = webGuidelines(tools, config, ctx.model);
    if (!rules) return;
    event.systemPromptOptions.sections ??= {};
    event.systemPromptOptions.sections[WEB_GUIDELINES_SECTION] = rules;
  });
}
