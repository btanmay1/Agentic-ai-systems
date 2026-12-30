import { BlockedAddressError, resolvePublic } from '@ap/config';
import { isIP } from 'node:net';
import { Agent, fetch, type RequestInit } from 'undici';
import { ToolError } from './types.ts';

export const MAX_OUTPUT_CHARS = 50_000;
const MAX_BYTES = 1_000_000;

/** Connects only to checked addresses. The lookup result is what gets connected to. */
export const guardedAgent = new Agent({
  connect: {
    timeout: 10_000,
    lookup: (host, _options, callback) => {
      resolvePublic(host).then(
        (a) => callback(null, [a] as never),
        (err: NodeJS.ErrnoException) => callback(err, '', 4),
      );
    },
  },
});

export const domainAllowed = (host: string, allowed: readonly string[]): boolean =>
  allowed.some((d) => d === '*' || host === d || host.endsWith(`.${d}`));

export interface GuardedRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  /** Leave out when the URL comes from configuration, not from a model. */
  allowedDomains?: readonly string[];
}

export interface GuardedResponse {
  status: number;
  contentType: string;
  text: string;
}

/** One HTTP request with address checks, a domain allowlist and a size limit. */
export async function guardedRequest(req: GuardedRequest): Promise<GuardedResponse> {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    throw new ToolError('That is not a valid URL');
  }
  for (let hop = 0; hop < 5; hop++) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username) throw new ToolError('Only plain http and https URLs are allowed');
    const host = url.hostname.toLowerCase();
    if (req.allowedDomains && !domainAllowed(host, req.allowedDomains)) {
      throw new ToolError(`${host} is not in this agent's allowed domains`);
    }
    const init: RequestInit = {
      method: req.method, signal: req.signal, redirect: 'manual', dispatcher: guardedAgent,
      headers: { 'user-agent': 'agent-platform/1.0', ...(hop === 0 ? req.headers : {}) },
      ...(req.body !== undefined ? { body: req.body } : {}),
    };
    let res;
    try {
      // Literal addresses skip the lookup above, so they are checked here.
      if (isIP(host.replace(/^\[|\]$/g, ''))) await resolvePublic(host);
      res = await fetch(url, init);
    } catch (err) {
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      if (cause instanceof BlockedAddressError) throw new ToolError(cause.message);
      if (req.signal.aborted) throw new ToolError('The request timed out', true);
      throw new ToolError(`The request to ${host} failed`, true);
    }
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location && req.method === 'GET') {
      await res.body?.cancel();
      // Headers may carry credentials, so they are dropped after a redirect.
      url = new URL(location, url);
      continue;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      chunks.push(chunk as Uint8Array);
      if ((size += (chunk as Uint8Array).length) > MAX_BYTES) break;
    }
    return { status: res.status, contentType: res.headers.get('content-type') ?? '', text: Buffer.concat(chunks).toString('utf8') };
  }
  throw new ToolError('Too many redirects');
}

/** Turns error statuses into tool errors. Only reads are retried after a server error. */
export function bodyOrThrow(res: GuardedResponse, retry: boolean): string {
  if (res.status >= 400) throw new ToolError(`HTTP ${res.status}: ${res.text.slice(0, 1000)}`, retry && (res.status >= 500 || res.status === 429));
  return res.text;
}
