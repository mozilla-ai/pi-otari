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

/** How a client reaches a private offering, as Otari lists it. */
export interface PrivateRoute {
  /** How the client encrypts for the enclave: `ehbp` for Tinfoil. */
  protocol: string;
  /** Otari's relay for it, as an absolute path such as `/api/v1/tinfoil/`. */
  relay: string;
  /** The model as the provider names it. */
  model: string;
  /** Whether the provider's own web search can serve it, as Tinfoil's serves its chat models. */
  webSearch?: boolean;
}

export interface OtariModel {
  id: string;
  name?: string;
  reasoning?: boolean;
  /** The reasoning efforts the model accepts, as Otari lists them; unset where Otari does not know. */
  reasoningEfforts?: string[];
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  cost?: ModelCost;
  source: ModelSource;
  /** Set for a private offering: requests go to its relay, encrypted for an attested enclave. */
  private?: PrivateRoute;
}

export interface OtariConfig {
  baseUrl: string;
  token?: string;
  discoveryTimeoutMs: number;
  environmentModels: string[];
  onlyEnvironmentModels?: boolean;
  officialHosted: boolean;
  /** Whether requests may declare Otari's gateway-run web search tool. */
  webSearch: boolean;
  /** Whether requests may declare Otari's gateway-run web fetch tool. */
  webFetch: boolean;
  /** Whether a private model's own web search masks personal data in its queries. */
  webSearchPiiFilter: boolean;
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
