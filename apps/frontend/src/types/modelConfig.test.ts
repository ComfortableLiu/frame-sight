import { describe, expect, it } from 'vitest';
import {
  isModelRefAvailable,
  reconcileModelConfig,
  type ModelConfig,
} from './modelConfig.js';

function configFixture(): ModelConfig {
  return {
    platforms: [
      {
        id: 'p1',
        name: 'Test',
        apiBase: 'https://api.test/v1',
        apiKey: 'key',
        models: ['online', 'offline'],
        selectedModels: ['online', 'offline'],
        contextWindows: { online: 1000, offline: 2000 },
        modelSettings: {
          online: { contextWindow: 1000, capabilities: { audio: false, video: false, image: false, text: true } },
          offline: { contextWindow: 2000, capabilities: { audio: true, video: true, image: true, text: true } },
        },
      },
      {
        id: 'p2',
        name: 'Other',
        apiBase: 'https://other.test/v1',
        apiKey: 'key2',
        models: ['keep'],
        selectedModels: ['keep'],
        contextWindows: { keep: 3000 },
      },
    ],
    analysisModels: {
      speech: 'Test::offline',
      text: 'Other::keep',
    },
  };
}

describe('模型同步后的配置一致性', () => {
  it('移除下线模型的勾选和独立设置，保留其他平台引用', () => {
    const next = reconcileModelConfig(configFixture(), 'p1', ['online']);
    const platform = next.platforms[0];

    expect(platform.models).toEqual(['online']);
    expect(platform.selectedModels).toEqual(['online']);
    expect(platform.contextWindows).toEqual({ online: 1000 });
    expect(platform.modelSettings).toEqual({
      online: { contextWindow: 1000, capabilities: { audio: false, video: false, image: false, text: true } },
    });
    expect(next.platforms[1]).toEqual(configFixture().platforms[1]);
    expect(next.analysisModels).toEqual({ text: 'Other::keep' });
  });

  it('只有仍存在于平台模型列表中的引用才可用', () => {
    const config = configFixture();
    expect(isModelRefAvailable('Test::online', config)).toBe(true);
    expect(isModelRefAvailable('Test::offline', config)).toBe(true);
    expect(isModelRefAvailable('Test::missing', config)).toBe(false);
    expect(isModelRefAvailable('invalid', config)).toBe(false);
  });
});
