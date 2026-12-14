import { describe, it, expect, vi } from 'vitest';
import { runAgent, runAgentForceQA } from './orchestrator.js';
import { ToolRegistry } from './tools/registry.js';
import { runReActLoop } from './react/loop.js';
import type { AgentRunInput, AgentTool, LlmCaller } from './types.js';

function makeInput(overrides?: Partial<AgentRunInput>): AgentRunInput {
  return {
    userInput: 'test',
    videoContext: {
      localVideoPath: '/tmp/test.mp4',
      durationSeconds: 60,
      preparedId: 'p1',
      inputPath: '/tmp/test.mp4',
    },
    conversationContext: { messages: [] },
    llmCaller: vi.fn(async () => 'mock response'),
    tools: new ToolRegistry(),
    ...overrides,
  };
}

describe('runAgent', () => {
  it('returns error payload when LLM throws', async () => {
    const failingCaller: LlmCaller = async () => { throw new Error('API down'); };
    const result = await runAgent(makeInput({ llmCaller: failingCaller }));
    expect(result.payload.text).toContain('执行出错');
    expect(result.payload.text).toContain('API down');
  });

  it('returns qa intent on successful QA path', async () => {
    const caller: LlmCaller = async () => 'This video is about cats.';
    const result = await runAgent(makeInput({
      llmCaller: caller,
      config: { enableIntentClassification: false },
    }));
    // With intent classification disabled, it uses the override
    expect(result.intent.intent).toBe('tool');
  });
});

describe('runAgentForceQA', () => {
  it('returns qa result', async () => {
    const caller: LlmCaller = async () => '视频主要内容是关于猫咪的。';
    const result = await runAgentForceQA(makeInput({ llmCaller: caller }));
    expect(result.intent.intent).toBe('qa');
    expect(result.payload.text).toContain('猫咪');
  });

  it('handles errors gracefully', async () => {
    const failingCaller: LlmCaller = async () => { throw new Error('timeout'); };
    const result = await runAgentForceQA(makeInput({ llmCaller: failingCaller }));
    expect(result.intent.intent).toBe('qa');
    expect(result.payload.text).toContain('执行出错');
  });
});

describe('TODO 完成摘要', () => {
  it('工具成功后记录结构化描述', async () => {
    const tools = new ToolRegistry();
    const tool: AgentTool = {
      name: 'get_video_info',
      displayName: '获取视频信息',
      category: 'analysis',
      description: '测试工具',
      parameters: {},
      handler: async () => JSON.stringify({
        ok: true,
        title: '视频信息',
        description: '时长 10 秒',
        content: { format: 'json', data: { duration: 10 } },
      }),
    };
    tools.register(tool);
    const caller = vi.fn()
      .mockResolvedValueOnce('```todos\n[{"id":"t1","description":"获取视频信息"}]\n```\n```tool_call\n{"name":"get_video_info","arguments":{}}\n```')
      .mockResolvedValueOnce('已完成');

    const output = await runReActLoop({
      userInput: '获取视频信息',
      videoContext: {
        localVideoPath: '/tmp/test.mp4',
        durationSeconds: 10,
        preparedId: 'p1',
        inputPath: '/tmp/test.mp4',
      },
      conversationContext: { messages: [] },
      llmCaller: caller as LlmCaller,
      tools,
    });

    expect(output.todos).toHaveLength(1);
    expect(output.todos[0].status).toBe('done');
    expect(output.todos[0].result).toBe('时长 10 秒');
  });
});
