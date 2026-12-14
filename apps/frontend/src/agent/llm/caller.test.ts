import { describe, it, expect, vi, afterEach } from 'vitest';
import { callLlmOnce, estimateTokens } from './caller.js';
import { deriveContextLimit } from './contextManager.js';

describe('estimateTokens', () => {
  it('estimates CJK at ~1.5 tokens/char', () => {
    const text = '你好世界'; // 4 CJK
    const tokens = estimateTokens(text);
    expect(tokens).toBeGreaterThanOrEqual(5);
    expect(tokens).toBeLessThanOrEqual(7);
  });

  it('estimates ascii at ~0.25 tokens/char', () => {
    const text = 'abcdefgh'; // 8 ascii
    const tokens = estimateTokens(text);
    expect(tokens).toBe(2);
  });

  it('returns 0 for empty', () => {
    expect(estimateTokens('')).toBe(0);
  });
});

describe('deriveContextLimit', () => {
  it('derives from contextWindow', () => {
    const endpoint = { apiBase: '', apiKey: '', modelName: '', supportsThinking: false, contextWindow: 128000 };
    const limit = deriveContextLimit(endpoint, undefined, 8000);
    expect(limit).toBe(128000 - 8000 - 8192);
  });

  it('falls back to default 200000 when contextWindow missing', () => {
    const endpoint = { apiBase: '', apiKey: '', modelName: '', supportsThinking: false };
    const limit = deriveContextLimit(endpoint, undefined, 8000);
    expect(limit).toBe(200000 - 8000 - 8192);
  });

  it('uses explicit maxContextTokens when provided', () => {
    const endpoint = { apiBase: '', apiKey: '', modelName: '', supportsThinking: false, contextWindow: 128000 };
    const limit = deriveContextLimit(endpoint, 50000, 8000);
    expect(limit).toBe(50000);
  });
});

const ANTHROPIC_ENDPOINT = {
  provider: 'anthropic' as const,
  apiBase: 'https://api.anthropic.com/v1',
  apiKey: 'test-key',
  modelName: 'claude-test',
  supportsThinking: true,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Anthropic 原生消息协议', () => {
  it('转换 system/messages、鉴权头和非流式文本与 usage', async () => {
    let requestUrl = '';
    let requestInit: RequestInit | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requestUrl = String(url);
      requestInit = init;
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: '你好' }, { type: 'text', text: '，世界' }],
        usage: { input_tokens: 12, output_tokens: 4 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const onUsage = vi.fn();

    const text = await callLlmOnce(ANTHROPIC_ENDPOINT, [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '你好' },
    ], { onUsage });

    expect(text).toBe('你好，世界');
    expect(requestUrl).toBe('https://api.anthropic.com/v1/messages');
    const headers = requestInit?.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('test-key');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    const body = JSON.parse(String(requestInit?.body));
    expect(body.system).toBe('你是助手');
    expect(body.messages).toEqual([{ role: 'user', content: '你好' }]);
    expect(body.max_tokens).toBe(8000);
    expect(body.stream).toBe(true);
    expect(onUsage).toHaveBeenCalledWith({ promptTokens: 12, completionTokens: 4, totalTokens: 16 });
  });

  it('解析 text_delta 流和 input/output token usage', async () => {
    const stream = [
      'event: message_start',
      'data: {"type":"message_start","message":{"usage":{"input_tokens":20,"output_tokens":1}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"，世界"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","usage":{"output_tokens":8}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const onDelta = vi.fn();
    const onUsage = vi.fn();

    const text = await callLlmOnce(ANTHROPIC_ENDPOINT, [{ role: 'user', content: '你好' }], { onDelta, onUsage });

    expect(text).toBe('你好，世界');
    expect(onDelta).toHaveBeenLastCalledWith('你好，世界');
    expect(onUsage).toHaveBeenLastCalledWith({ promptTokens: 20, completionTokens: 8, totalTokens: 28 });
  });
});
