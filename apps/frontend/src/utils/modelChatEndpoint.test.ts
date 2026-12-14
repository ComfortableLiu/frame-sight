import { describe, expect, it } from 'vitest';
import { resolveModelChatEndpoint } from './modelChatEndpoint.js';

describe('模型端点协议透传', () => {
  it('把 Anthropic provider 传给 LLM caller', () => {
    const endpoint = resolveModelChatEndpoint('claude::claude-test', {
      platforms: [{
        id: 'p1',
        name: 'claude',
        apiBase: 'https://api.anthropic.com/v1',
        apiKey: 'key',
        provider: 'anthropic',
        models: ['claude-test'],
        selectedModels: ['claude-test'],
        contextWindows: {},
      }],
    });
    expect(endpoint).toMatchObject({ provider: 'anthropic', modelName: 'claude-test' });
  });

  it('旧 OpenAI 配置默认使用 openai 协议', () => {
    const endpoint = resolveModelChatEndpoint('openai::gpt-test', {
      platforms: [{
        id: 'p1',
        name: 'openai',
        apiBase: 'https://api.openai.com/v1',
        apiKey: 'key',
        models: ['gpt-test'],
        selectedModels: ['gpt-test'],
        contextWindows: {},
      }],
    });
    expect(endpoint).toMatchObject({ provider: 'openai', modelName: 'gpt-test' });
  });
});
