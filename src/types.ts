export type ModelSource = "standard" | "environment";
export type DiagnosticLevel = "warning" | "error";

export interface Diagnostic {
  level: DiagnosticLevel;
  code: string;
  message: string;
}

export interface ModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface OtariModel {
  id: string;
  name?: string;
  reasoning?: boolean;
  /** The `reasoning_effort` values Otari lists for the model, `none` where reasoning can be off. */
  reasoningEfforts?: string[];
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  cost?: ModelCost;
  source: ModelSource;
}

export interface OtariConfig {
  baseUrl: string;
  token?: string;
  discoveryTimeoutMs: number;
  environmentModels: string[];
  officialHosted: boolean;
  /** Whether requests may declare Otari's gateway-run web search tool. */
  webSearch: boolean;
  /** Whether requests may declare Otari's gateway-run web fetch tool. */
  webFetch: boolean;
}

export interface DiscoveryResult {
  models: OtariModel[];
  source: ModelSource | "none";
  diagnostics: Diagnostic[];
}

export interface RuntimeState {
  config?: OtariConfig;
  models: OtariModel[];
  diagnostics: Diagnostic[];
  discoverySource: DiscoveryResult["source"];
}
