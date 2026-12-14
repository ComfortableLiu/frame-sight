import { describe, expect, it } from 'vitest';
import { buildModelListRequest, getModelProvider } from './modelProviders.js';

describe('模型平台协议', () => {
  it('旧配置默认 OpenAI，官方 Anthropic 地址自动识别', () => {
    expect(getModelProvider({ apiBase: 'https://api.openai.com/v1' })).toBe('openai');
    expect(getModelProvider({ apiBase: 'https://api.anthropic.com/v1' })).toBe('anthropic');
    expect(getModelProvider({ apiBase: 'https://api.anthropic.com/v1', provider: 'openai' })).toBe('openai');
  });

  it('Anthropic 模型同步使用原生鉴权头', () => {
    const request = buildModelListRequest({
      apiBase: 'https://api.anthropic.com/v1',
      apiKey: 'test-key',
      provider: 'anthropic',
    });
    expect(request.url).toBe('https://api.anthropic.com/v1/models');
    expect(request.headers).toMatchObject({
      'x-api-key': 'test-key',
      'anthropic-version': '2023-06-01',
    });
  });
});
