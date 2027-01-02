/** The ways an engine's own account can be reached besides its own sign-in: a
 * long-lived token, a provider's key, or a company's cloud. Each way is a
 * fixed set of the variables that engine itself reads, so the browser sends
 * answers by field name and never names a variable or a command. */
export type ProviderAccessField = {
  id: "token" | "key" | "project" | "location" | "resource" | "profile" | "region" | "credentialsFile" | "model" | "url";
  env: string;
  /** Write-only: never sent back to the browser. */
  secret?: boolean;
  optional?: boolean;
  /** What an empty field stands for, shown in it. */
  fallback?: string;
};
export interface ProviderAccessRoute {
  id: "token" | "key" | "bedrock" | "vertex" | "foundry";
  fields: readonly ProviderAccessField[];
  /** Variables this way always sets. */
  fixed?: Readonly<Record<string, string>>;
}

export const PROVIDER_ACCESS: Readonly<Record<string, readonly ProviderAccessRoute[]>> = {
  claudeAgent: [
    { id: "token", fields: [{ id: "token", env: "CLAUDE_CODE_OAUTH_TOKEN", secret: true }] },
    { id: "bedrock", fixed: { CLAUDE_CODE_USE_BEDROCK: "1" }, fields: [
      { id: "region", env: "AWS_REGION" },
      { id: "profile", env: "AWS_PROFILE", optional: true },
      { id: "key", env: "AWS_BEARER_TOKEN_BEDROCK", secret: true, optional: true },
    ] },
    { id: "vertex", fixed: { CLAUDE_CODE_USE_VERTEX: "1" }, fields: [
      { id: "project", env: "ANTHROPIC_VERTEX_PROJECT_ID" },
      { id: "location", env: "CLOUD_ML_REGION" },
      { id: "credentialsFile", env: "GOOGLE_APPLICATION_CREDENTIALS", optional: true },
    ] },
    { id: "foundry", fixed: { CLAUDE_CODE_USE_FOUNDRY: "1" }, fields: [
      { id: "resource", env: "ANTHROPIC_FOUNDRY_RESOURCE" },
      { id: "key", env: "ANTHROPIC_FOUNDRY_API_KEY", secret: true, optional: true },
    ] },
  ],
  geminiAgent: [
    { id: "key", fields: [{ id: "key", env: "GEMINI_API_KEY", secret: true }] },
    { id: "vertex", fixed: { GOOGLE_GENAI_USE_VERTEXAI: "true" }, fields: [
      { id: "project", env: "GOOGLE_CLOUD_PROJECT" },
      { id: "location", env: "GOOGLE_CLOUD_LOCATION" },
      { id: "credentialsFile", env: "GOOGLE_APPLICATION_CREDENTIALS", optional: true },
    ] },
  ],
  kimiAgent: [
    { id: "key", fixed: { KIMI_MODEL_PROVIDER_TYPE: "kimi" }, fields: [
      { id: "key", env: "KIMI_MODEL_API_KEY", secret: true },
      { id: "model", env: "KIMI_MODEL_NAME" },
      { id: "url", env: "KIMI_MODEL_BASE_URL", optional: true, fallback: "https://api.moonshot.ai/v1" },
    ] },
  ],
};

/** The way that is set up, with its answers that are not secret. */
export interface ProviderAccessState {
  route: ProviderAccessRoute["id"] | null;
  values: Partial<Record<ProviderAccessField["id"], string>>;
}

const filled = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** The way an engine's own environment sets up, or null for its sign-in. */
export function providerAccessRoute(driverKind: string, environment: Readonly<Record<string, string | undefined>> | undefined): ProviderAccessRoute | null {
  return PROVIDER_ACCESS[driverKind]?.find((route) => Object.keys(route.fixed ?? {}).every((name) => filled(environment?.[name]))
    && route.fields.every((field) => field.optional || filled(environment?.[field.env]))) ?? null;
}
