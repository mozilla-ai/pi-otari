import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

// pi-subagents' own account of how a launch would resolve, without starting
// anything. Not a dependency: it is whichever copy the user has installed.
const PREFLIGHT = "pi-subagents/preflight";

interface Preflight {
  resolveSubagentLaunchContract(input: {
    agent: string;
    cwd: string;
    parentModel?: { provider: string; id: string };
    availableModels?: { provider: string; id: string }[];
  }): Promise<{ ok: boolean; contract?: { model?: unknown } }>;
}

let loaded: Promise<Preflight> | undefined;

/**
 * Next to this package where pi installed both, else from where the
 * `subagent` tool itself was loaded, where the package can name itself.
 */
async function load(pi: ExtensionAPI): Promise<Preflight> {
  try {
    return (await import(PREFLIGHT)) as Preflight;
  } catch {
    const source = pi.getAllTools().find((tool) => tool.name === "subagent")
      ?.sourceInfo.path;
    if (!source || !isAbsolute(source)) throw new Error("no pi-subagents");
    const file = createRequire(source).resolve(PREFLIGHT);
    return (await import(pathToFileURL(file).href)) as Preflight;
  }
}

/**
 * The model pi-subagents would start `agent` on when the launch names none:
 * its settings' override for the agent, the agent's own `model:`, its default
 * for every subagent, then the parent's. Undefined where it cannot say.
 */
export async function usualModel(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  agent: string,
): Promise<string | undefined> {
  loaded ??= load(pi);
  let preflight: Preflight;
  try {
    preflight = await loaded;
  } catch (error) {
    // pi-subagents may be installed, or updated, later in the session.
    loaded = undefined;
    throw error;
  }
  const result = await preflight.resolveSubagentLaunchContract({
    agent,
    cwd: ctx.cwd,
    parentModel: ctx.model
      ? { provider: ctx.model.provider, id: ctx.model.id }
      : undefined,
    availableModels: ctx.modelRegistry
      .getAvailable()
      .map(({ provider, id }) => ({ provider, id })),
  });
  const model = result.ok ? result.contract?.model : undefined;
  return typeof model === "string" ? model : undefined;
}
