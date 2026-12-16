import { describe, expect, it } from 'vitest';
import { createTokenUsageTracker, formatTokens } from './tokenUsage.js';
import type { LlmCaller, LlmUsage } from './types.js';

describe('formatTokens', () => {
  it('按 k/M 缩写', () => {
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1234)).toBe('1.2k');
    expect(formatTokens(1_234_000)).toBe('1.2M');
  });
});

describe('createTokenUsageTracker', () => {
  it('一次调用内多帧 usage 只按最终值入账', async () => {
    const tracker = createTokenUsageTracker();
    const caller: LlmCaller = async (_messages, options) => {
      // 模拟流式：message_start 与 message_delta 都上报该调用的累计值
      options?.onUsage?.({ promptTokens: 100, completionTokens: 5, totalTokens: 105, cachedPromptTokens: 60 });
      options?.onUsage?.({ promptTokens: 100, completionTokens: 40, totalTokens: 140, cachedPromptTokens: 60 });
      return 'ok';
    };
    await tracker.wrap(caller)([], {});
    const stats = tracker.getStats();
    expect(stats.calls).toBe(1);
    expect(stats.promptTokens).toBe(100);
    expect(stats.completionTokens).toBe(40);
    expect(stats.cachedPromptTokens).toBe(60);
    expect(stats.cacheHitRate).toBeCloseTo(0.6);
  });

  it('跨调用累计，未上报缓存字段时命中率为 null', async () => {
    const tracker = createTokenUsageTracker();
    let usageSeq: LlmUsage[] = [
      { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
      { promptTokens: 30, completionTokens: 20, totalTokens: 50, cachedPromptTokens: 10 },
    ];
    const caller: LlmCaller = async (_messages, options) => {
      options?.onUsage?.(usageSeq.shift()!);
      return 'ok';
    };
    const wrapped = tracker.wrap(caller);
    await wrapped([], {});
    expect(tracker.getStats().cacheHitRate).toBeNull();
    await wrapped([], {});
    const stats = tracker.getStats();
    expect(stats.promptTokens).toBe(80);
    expect(stats.completionTokens).toBe(30);
    // 第二调用上报过缓存后才给出命中率
    expect(stats.cacheHitRate).toBeCloseTo(10 / 80);
    expect(stats.outputTokensPerSec).toBeGreaterThan(0);
  });
});
