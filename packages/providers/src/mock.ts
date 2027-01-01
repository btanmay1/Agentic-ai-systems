import { setTimeout as sleep } from 'node:timers/promises';
import { ProviderError, type Completion, type CompletionRequest, type ModelProvider } from './types.ts';

/**
 * A local stand-in for a language model, for development and tests. It has no
 * intelligence: it follows script lines in the task, or calls each tool that
 * needs no input. Every answer starts with "[Mock model]".
 *
 *   call: <tool> <json>   call a tool, one per turn
 *   say: <text>           the final answer
 *   wait: <seconds>       take this long for each answer
 *   loop:                 repeat the first call for ever
 *   fail:                 fail permanently
 *   fail-once:            fail on the first step of the first attempt, then recover
 */
export class MockProvider implements ModelProvider {
  readonly name = 'mock';
  private static readonly failedOnce = new Set<string>();

  async complete(req: CompletionRequest): Promise<Completion> {
    // The task is the last user message: earlier ones are conversation history.
    const at = req.messages.findLastIndex((m) => m.role === 'user');
    const user = req.messages[at];
    // Memories are added below the task and must not be taken for script lines.
    const task = user?.role === 'user' ? user.text.split('\n\n<memory note=')[0]! : '';
    const turns = req.messages.slice(at + 1);
    const done = turns.filter((m) => m.role === 'assistant').length;
    const lines = task.split('\n').map((l) => l.trim());
    const directive = (name: string) => lines.find((l) => l.startsWith(`${name}:`))?.slice(name.length + 1).trim();

    const wait = Number(directive('wait') ?? 0.2);
    await sleep(wait * 1000, undefined, { signal: req.signal }).catch(() => {
      throw new ProviderError('The model call was stopped', false);
    });
    if (directive('fail') !== undefined) throw new ProviderError('The mock model was told to fail', false);
    if (directive('fail-once') !== undefined && !MockProvider.failedOnce.has(task)) {
      MockProvider.failedOnce.add(task);
      throw new ProviderError('The mock model was told to fail once', true);
    }

    let calls: { name: string; input: Record<string, unknown> }[] = lines
      .filter((l) => l.startsWith('call:'))
      .map((l) => /^call:\s*(\S+)\s*(.*)$/.exec(l)!)
      .map((m) => ({ name: m[1]!, input: JSON.parse(m[2] || '{}') as Record<string, unknown> }));
    if (!calls.length && directive('say') === undefined) {
      calls = req.tools.filter((t) => !((t.inputSchema.required as string[] | undefined) ?? []).length).map((t) => ({ name: t.name, input: {} }));
    }
    const usage = [{
      model: req.model, inputTokens: Math.ceil(JSON.stringify([req.system, req.messages.map((m) => ({ ...m, raw: undefined }))]).length / 4),
      outputTokens: 30, cachedTokens: 0, cacheWriteTokens: 0,
    }];
    const next = directive('loop') !== undefined ? calls[0] : calls[done];
    if (next) {
      return { text: `[Mock model] Calling ${next.name}.`, toolCalls: [{ id: `call_${done + 1}`, ...next }], stop: 'tool_use', usage };
    }
    const results = turns.flatMap((m) => (m.role === 'tool' ? m.results.map((r) => `${r.name}: ${r.output.slice(0, 300)}`) : []));
    const text = directive('say') ?? [`Received: ${task.slice(0, 300)}`, ...results].join('\n');
    return { text: `[Mock model] ${text}`, toolCalls: [], stop: 'end', usage };
  }

  embed(): Promise<null> {
    return Promise.resolve(null);
  }
}
