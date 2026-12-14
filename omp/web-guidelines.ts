import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { GatewayToolState } from "../src/gateway-tools.js";
import type { OtariConfig } from "../src/types.js";
import {
  WEB_GUIDELINES_SECTION,
  webGuidelines,
} from "../src/web-guidelines.js";

/**
 * omp's before_agent_start hands each handler the run's system prompt as
 * parts rebuilt from the base every run, and takes a replacement back, so the
 * section is appended rather than set: it never accumulates across runs.
 */
export function registerWebGuidelines(
  pi: ExtensionAPI,
  tools: readonly GatewayToolState[],
  config: Pick<OtariConfig, "webSearch" | "webFetch">,
): void {
  pi.on("before_agent_start", (event, ctx) => {
    const rules = webGuidelines(tools, config, ctx.model);
    if (!rules) return;
    return {
      systemPrompt: [
        ...event.systemPrompt,
        `<${WEB_GUIDELINES_SECTION}>\n${rules}\n</${WEB_GUIDELINES_SECTION}>`,
      ],
    };
  });
}
