import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import type { Json } from './client.ts';

export interface Received { method: string; url: string; headers: IncomingHttpHeaders; body: string; json: Json }
type Answer = { status?: number; headers?: Record<string, string>; body: string | object };

/** A local HTTP server that stands in for an outside service and remembers what it was sent. */
export class Stub {
  readonly received: Received[] = [];
  private server: Server;
  constructor(private readonly answer: (r: Received) => Answer = () => ({ body: { ok: true } })) {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        let json: Json;
        try { json = JSON.parse(body); } catch { json = undefined; }
        const r = { method: req.method!, url: req.url!, headers: req.headers, body, json };
        this.received.push(r);
        const a = this.answer(r);
        const text = typeof a.body === 'string';
        res.writeHead(a.status ?? 200, { 'content-type': text ? 'text/plain' : 'application/json', ...a.headers }).end(text ? (a.body as string) : JSON.stringify(a.body));
      });
    });
  }
  async start(): Promise<this> { await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r)); return this; }
  get url(): string { return `http://localhost:${(this.server.address() as AddressInfo).port}`; }
  stop(): void { this.server.closeAllConnections(); this.server.close(); }
}

/** The events that the Anthropic API streams for one message. */
export function anthropicStream(content: Json[], stopReason: string, usage = { input_tokens: 100, output_tokens: 20 }): Answer {
  const ev = (type: string, data: Json) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  let body = ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 } } });
  content.forEach((b, index) => {
    if (b.type === 'text') body += ev('content_block_start', { index, content_block: { type: 'text', text: '' } }) + ev('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } });
    if (b.type === 'thinking') body += ev('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } }) + ev('content_block_delta', { index, delta: { type: 'signature_delta', signature: b.signature } });
    if (b.type === 'tool_use') body += ev('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }) + ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    body += ev('content_block_stop', { index });
  });
  body += ev('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }) + ev('message_stop', {});
  return { headers: { 'content-type': 'text/event-stream' }, body };
}

export async function startMail(): Promise<{ port: number; messages: string[]; stop(): void }> {
  const messages: string[] = [];
  const server = new SMTPServer({
    authOptional: true, disabledCommands: ['STARTTLS'],
    onData(stream, _session, done) {
      let text = '';
      stream.on('data', (c: Buffer) => { text += c.toString(); });
      stream.on('end', () => { messages.push(text); done(); });
    },
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  return { port: (server.server.address() as AddressInfo).port, messages, stop: () => server.close() };
}
