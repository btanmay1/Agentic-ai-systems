import { resolvePublic } from '@ap/config';
import { isIP } from 'node:net';
import { Agent, fetch } from 'undici';
import { AnthropicProvider } from './anthropic.ts';
import { MockProvider } from './mock.ts';
import { OpenAICompatibleProvider, type OpenAISettings } from './openai.ts';
import type { ModelProvider } from './types.ts';

export * from './types.ts';
export * from './builder.ts';
export { MockProvider };

// Model answers can take minutes, so there is no body timeout. Private addresses are refused.
const dispatcher = new Agent({
  headersTimeout: 600_000, bodyTimeout: 600_000,
  connect: {
    lookup: (host, _o, cb) => {
      resolvePublic(host).then((a) => cb(null, [a] as never), (e: NodeJS.ErrnoException) => cb(e, '', 4));
    },
  },
});
const guardedFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const host = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as { url: string }).url).hostname;
  if (isIP(host.replace(/^\[|\]$/g, ''))) await resolvePublic(host);
  return fetch(input, { ...init, dispatcher, redirect: 'error' });
}) as typeof fetch;

export interface ProviderSource {
  kind: string;
  settings: Record<string, unknown>;
  secret: string | null;
}

/** Null gives the mock. To add a provider, implement ModelProvider and add a case. */
export function createProvider(source: ProviderSource | null): ModelProvider {
  if (!source) return new MockProvider();
  switch (source.kind) {
    case 'llm_anthropic':
      return new AnthropicProvider(source.secret ?? '', source.settings.baseUrl as string | undefined, guardedFetch);
    case 'llm_openai':
      return new OpenAICompatibleProvider(source.secret, source.settings as unknown as OpenAISettings, guardedFetch);
    default:
      throw new Error(`${source.kind} is not a model provider`);
  }
}

export const LOCAL_EMBEDDING_MODEL = 'local-hash-256';

/**
 * Embeddings without a model server: hashed words and word pairs. It finds shared
 * wording, not shared meaning. Connect a provider with an embedding model for that.
 */
export function localEmbedding(text: string): number[] {
  const v = new Array<number>(256).fill(0);
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = [...words.map((w) => w.replace(/(ing|ed|es|s)$/, '')), ...words.slice(1).map((w, i) => `${words[i]} ${w}`)];
  for (const t of terms) {
    let h = 2166136261;
    for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
    v[(h >>> 1) % 256]! += h & 1 ? 1 : -1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}
