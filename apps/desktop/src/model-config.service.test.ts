import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelConfigService, type ModelConfig } from './model-config.service.js';

const persisted = vi.hoisted(() => ({ config: {} as ModelConfig }));

vi.mock('electron-store', () => ({
  default: class StoreMock {
    get(_key: string, fallback?: ModelConfig) {
      return persisted.config.platforms ? persisted.config : fallback;
    }

    set(_key: string, value: ModelConfig) {
      persisted.config = value;
    }
  },
}));

describe('ModelConfigService.syncModels', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('同步后清除已下线模型的勾选、设置和分析引用', async () => {
    persisted.config = {
      platforms: [{
        id: 'p1',
        name: 'Test',
        apiBase: 'https://api.test/v1',
        apiKey: 'key',
        models: ['online', 'offline'],
        selectedModels: ['online', 'offline'],
        contextWindows: { online: 1000, offline: 2000 },
        modelSettings: {
          online: { contextWindow: 1000 },
          offline: { contextWindow: 2000 },
        },
      }],
      analysisModels: { speech: 'Test::offline', text: 'Test::online' },
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'online' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    const service = new ModelConfigService();
    await service.syncModels('p1');

    const platform = service.getConfig().platforms[0];
    expect(platform.models).toEqual(['online']);
    expect(platform.selectedModels).toEqual(['online']);
    expect(platform.contextWindows).toEqual({ online: 1000 });
    expect(platform.modelSettings).toEqual({ online: { contextWindow: 1000 } });
    expect(service.getConfig().analysisModels).toEqual({ text: 'Test::online' });
  });
});

describe('Anthropic 模型同步', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('使用 x-api-key 和 anthropic-version 请求模型列表', async () => {
    persisted.config = {
      platforms: [{
        id: 'p1',
        name: 'Claude',
        provider: 'anthropic',
        apiBase: 'https://api.anthropic.com/v1',
        apiKey: 'test-key',
        models: [],
        selectedModels: [],
        contextWindows: {},
      }],
    };
    let headers: Record<string, string> | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      headers = init?.headers as Record<string, string>;
      return new Response(JSON.stringify({ data: [{ id: 'claude-test' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    await new ModelConfigService().syncModels('p1');

    expect(headers?.['x-api-key']).toBe('test-key');
    expect(headers?.['anthropic-version']).toBe('2023-06-01');
    expect(persisted.config.platforms[0].models).toEqual(['claude-test']);
  });
});
