import { describe, expect, it } from 'vitest';
import { runReActLoop } from './loop.js';
import { ToolRegistry } from '../tools/registry.js';
import type { LlmCaller } from '../types.js';

describe('ReAct 停止', () => {
  it('工具忽略 AbortSignal 时仍能立即中止循环', async () => {
    const tools = new ToolRegistry();
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    tools.register({
      name: 'hanging_tool',
      displayName: '挂起工具',
      category: 'analysis',
      description: '忽略取消信号的工具',
      parameters: {},
      handler: () => {
        notifyStarted();
        return new Promise<string>(() => {});
      },
    });
    const llmCaller: LlmCaller = async () => '```todos\n[{"id":"t1","description":"执行挂起工具"}]\n```\n```tool_call\n{"name":"hanging_tool","arguments":{}}\n```';
    const controller = new AbortController();
    const execution = runReActLoop({
      userInput: '执行工具',
      videoContext: { localVideoPath: '/tmp/video.mp4', durationSeconds: 12, preparedId: 'p1', inputPath: '/tmp/video.mp4' },
      conversationContext: { messages: [] },
      llmCaller,
      tools,
      signal: controller.signal,
    });
    const outcome = execution.then(
      () => 'completed',
      (error: unknown) => error instanceof Error ? error.name : String(error),
    );
    await started;
    controller.abort();

    const result = await Promise.race([
      outcome,
      new Promise<string>((resolve) => { setTimeout(() => resolve('still-running'), 50); }),
    ]);

    expect(result).toBe('AbortError');
  });
});
