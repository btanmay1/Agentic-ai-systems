export type JsonSchema = Record<string, unknown>;

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  category: string;
  /**
   * safe: reads only, repeatable after a crash, runs without approval.
   * sensitive: reaches outside the platform. Asks a person unless the builder turns that off.
   * dangerous: changes the outside world. Asks a person unless an admin turns that off.
   */
  risk: 'safe' | 'sensitive' | 'dangerous';
  /** runtime: inside the agent's container. gateway: in the worker, which holds the credentials. */
  location: 'runtime' | 'gateway';
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  timeoutSeconds: number;
  maxRetries: number;
  integrationKind: string | null;
}

export interface ToolContext {
  signal: AbortSignal;
  allowedDomains: string[];
  integration: { settings: Record<string, unknown>; secret: string | null } | null;
  /** Method and URL of a custom API tool. */
  config: Record<string, unknown>;
  /** Replaces {{secret:NAME}}. Used for request headers only. */
  fillSecrets(text: string): string;
  memory: {
    search(query: string, limit: number): Promise<{ content: string; score: number | null; shared: string | null }[]>;
    save(content: string, metadata: Record<string, unknown>, space: string | null): Promise<void>;
  } | null;
}

export interface ToolAdapter {
  definition: ToolDefinition;
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

/** A failure that the model is told about. `retryable` ones are tried again first. */
export class ToolError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message);
  }
}
