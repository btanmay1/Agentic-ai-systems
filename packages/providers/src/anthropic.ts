import Anthropic from '@anthropic-ai/sdk';
import type { fetch as undiciFetch } from 'undici';
import { ProviderError, type Completion, type CompletionRequest, type Message, type ModelProvider } from './types.ts';

type Block = Anthropic.Beta.BetaContentBlockParam;

function toParams(messages: Message[]): Anthropic.Beta.BetaMessageParam[] {
  return messages.map((m): Anthropic.Beta.BetaMessageParam => {
    if (m.role === 'user') return { role: 'user', content: m.text };
    if (m.role === 'tool') {
      return { role: 'user', content: m.results.map((r) => ({ type: 'tool_result', tool_use_id: r.callId, content: r.output, is_error: r.isError })) };
    }
    // Claude's own blocks go back unchanged: thinking blocks are only valid in the conversation that made them.
    if (m.raw?.provider === 'anthropic') return { role: 'assistant', content: m.raw.blocks as Block[] };
    return {
      role: 'assistant',
      content: [...(m.text ? [{ type: 'text' as const, text: m.text }] : []), ...m.toolCalls.map((c) => ({ type: 'tool_use' as const, id: c.id, name: c.name, input: c.input }))],
    };
  });
}

export class AnthropicProvider implements ModelProvider {
  readonly name = 'anthropic';
  private readonly client: Anthropic;

  constructor(apiKey: string, baseUrl: string | undefined, fetchImpl: typeof undiciFetch) {
    this.client = new Anthropic({ apiKey, authToken: null, fetch: fetchImpl as unknown as typeof fetch, ...(baseUrl ? { baseURL: baseUrl } : {}) });
  }

  async complete(req: CompletionRequest): Promise<Completion> {
    // Temperature is left out: the API no longer accepts sampling parameters. Effort replaces it.
    const haiku = req.model.startsWith('claude-haiku');
    try {
      const msg = await this.client.beta.messages
        .stream(
          {
            model: req.model, max_tokens: req.maxOutputTokens, system: req.system, messages: toParams(req.messages),
            tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema })),
            thinking: { type: 'adaptive' }, output_config: { effort: req.effort ?? 'medium' }, cache_control: { type: 'ephemeral' },
            // If a safety classifier declines, another model answers. Haiku has no such fallback.
            ...(haiku ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }),
          },
          { signal: req.signal },
        )
        .finalMessage();
      const usageOf = (model: string, u: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }) => ({
        model, inputTokens: u.input_tokens, outputTokens: u.output_tokens, cachedTokens: u.cache_read_input_tokens ?? 0, cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      });
      const attempts = (msg.usage.iterations ?? []).flatMap((i) => ('model' in i && i.model ? [usageOf(i.model, i)] : []));
      const toolCalls = msg.content.flatMap((b) => (b.type === 'tool_use' ? [{ id: b.id, name: b.name, input: b.input as Record<string, unknown> }] : []));
      const stop = msg.stop_reason === 'tool_use' ? 'tool_use' : msg.stop_reason === 'max_tokens' ? 'max_tokens' : msg.stop_reason === 'refusal' ? 'refusal' : 'end';
      return {
        text: msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n'),
        // Calls are only complete when the model stopped in order to make them.
        toolCalls: stop === 'tool_use' ? toolCalls : [],
        stop, usage: attempts.length ? attempts : [usageOf(msg.model, msg.usage)], raw: { provider: 'anthropic', blocks: msg.content },
      };
    } catch (err) {
      if (req.signal.aborted) throw new ProviderError('The model call was stopped', false);
      if (err instanceof Anthropic.AuthenticationError) throw new ProviderError('Anthropic rejected the API key', false);
      if (err instanceof Anthropic.APIConnectionError) throw new ProviderError('Could not reach the Anthropic API', true);
      if (err instanceof Anthropic.APIError) {
        const status = err.status ?? 500;
        throw new ProviderError(`Anthropic API error ${status}: ${err.message}`.slice(0, 500), status === 408 || status === 409 || status === 429 || status >= 500);
      }
      throw new ProviderError('The model answer could not be read', true);
    }
  }

  embed(): Promise<null> {
    return Promise.resolve(null);
  }
}
