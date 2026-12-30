import OpenAI from 'openai';
import type { fetch as undiciFetch } from 'undici';
import { ProviderError, type Completion, type CompletionRequest, type Message, type ModelProvider } from './types.ts';

function toParams(system: string, messages: Message[]): OpenAI.ChatCompletionMessageParam[] {
  const out: OpenAI.ChatCompletionMessageParam[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'tool') for (const r of m.results) out.push({ role: 'tool', tool_call_id: r.callId, content: r.isError ? `Error: ${r.output}` : r.output });
    else {
      out.push({
        role: 'assistant', content: m.text || null,
        ...(m.toolCalls.length ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}),
      });
    }
  }
  return out;
}

export interface OpenAISettings {
  baseUrl: string;
  embeddingModel?: string | undefined;
  tokenParameter: 'max_completion_tokens' | 'max_tokens';
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly name = 'openai-compatible';
  private readonly client: OpenAI;

  constructor(apiKey: string | null, private readonly settings: OpenAISettings, fetchImpl: typeof undiciFetch) {
    this.client = new OpenAI({ apiKey: apiKey ?? 'none', baseURL: settings.baseUrl, fetch: fetchImpl as unknown as typeof fetch });
  }

  async complete(req: CompletionRequest): Promise<Completion> {
    const res = await this.guard(req.signal, () =>
      this.client.chat.completions.create(
        {
          model: req.model, messages: toParams(req.system, req.messages), [this.settings.tokenParameter]: req.maxOutputTokens,
          ...(req.temperature === null ? {} : { temperature: req.temperature }),
          ...(req.effort === null ? {} : { reasoning_effort: req.effort as OpenAI.ReasoningEffort }),
          ...(req.tools.length ? { tools: req.tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.inputSchema } })) } : {}),
        },
        { signal: req.signal },
      ),
    );
    const choice = res.choices[0];
    if (!choice) throw new ProviderError('The model returned no answer', true);
    const cached = res.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const usage = [{ model: req.model, inputTokens: (res.usage?.prompt_tokens ?? 0) - cached, outputTokens: res.usage?.completion_tokens ?? 0, cachedTokens: cached, cacheWriteTokens: 0 }];
    if (choice.finish_reason === 'length') return { text: choice.message.content ?? '', toolCalls: [], stop: 'max_tokens', usage };
    if (choice.finish_reason === 'content_filter' || choice.message.refusal) return { text: choice.message.refusal ?? '', toolCalls: [], stop: 'refusal', usage };
    const toolCalls = (choice.message.tool_calls ?? []).flatMap((c) => {
      if (c.type !== 'function') return [];
      try {
        return [{ id: c.id, name: c.function.name, input: JSON.parse(c.function.arguments || '{}') as Record<string, unknown> }];
      } catch {
        throw new ProviderError('The model wrote a tool call that is not valid JSON', true);
      }
    });
    return { text: choice.message.content ?? '', toolCalls, stop: toolCalls.length ? 'tool_use' : 'end', usage };
  }

  async embed(texts: string[], signal: AbortSignal) {
    const model = this.settings.embeddingModel;
    if (!model) return null;
    const res = await this.guard(signal, () => this.client.embeddings.create({ model, input: texts }, { signal }));
    return { model, vectors: res.data.map((d) => d.embedding) };
  }

  private async guard<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (signal.aborted) throw new ProviderError('The model call was stopped', false);
      if (err instanceof OpenAI.AuthenticationError) throw new ProviderError('The model server rejected the API key', false);
      if (err instanceof OpenAI.APIConnectionError) throw new ProviderError('Could not reach the model server', true);
      if (err instanceof OpenAI.APIError) {
        const status = err.status ?? 500;
        throw new ProviderError(`Model server error ${status}: ${err.message}`.slice(0, 500), status === 408 || status === 409 || status === 429 || status >= 500);
      }
      throw err;
    }
  }
}
