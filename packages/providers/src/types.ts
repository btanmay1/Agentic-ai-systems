export interface ToolCallRequest {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** One saved turn, in a form that every provider can be given. `raw` holds the provider's own blocks. */
export type Message =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCallRequest[]; raw?: { provider: string; blocks: unknown } }
  | { role: 'tool'; results: { callId: string; name: string; output: string; isError: boolean }[] };

export interface CompletionRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: { name: string; description: string; inputSchema: Record<string, unknown> }[];
  maxOutputTokens: number;
  temperature: number | null;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  signal: AbortSignal;
}

export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
}

export interface Completion {
  text: string;
  toolCalls: ToolCallRequest[];
  stop: 'end' | 'tool_use' | 'max_tokens' | 'refusal';
  /** One entry per model that was billed. */
  usage: ModelUsage[];
  raw?: { provider: string; blocks: unknown };
}

export interface ModelProvider {
  readonly name: string;
  complete(request: CompletionRequest): Promise<Completion>;
  /** Null when this provider has no embeddings. */
  embed(texts: string[], signal: AbortSignal): Promise<{ model: string; vectors: number[][] } | null>;
}

export class ProviderError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}
