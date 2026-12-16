import type { LlmCaller, LlmCallOptions, LlmMessage, LlmUsage } from './types.js';

export interface TokenRunStats {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  /** 是否有调用上报过缓存字段（未上报时命中率无意义） */
  cacheReported: boolean;
  calls: number;
  /** 输出 token / LLM 调用累计耗时（秒） */
  outputTokensPerSec: number;
  /** 缓存命中率 0~1；无缓存信息时为 null */
  cacheHitRate: number | null;
}

/** 大数字缩写：1234 → 1.2k */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

interface Totals {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  cacheReported: boolean;
  calls: number;
  llmElapsedMs: number;
}

/**
 * 运行期 token 用量计量。
 *
 * onUsage 在一次调用中可能触发多次（流式的 message_start / message_delta 都是
 * 该调用的累计值），因此按「每次调用取最后一次上报」入账，不能逐帧累加。
 */
export function createTokenUsageTracker(onUpdate?: (stats: TokenRunStats) => void) {
  const totals: Totals = {
    promptTokens: 0,
    completionTokens: 0,
    cachedPromptTokens: 0,
    cacheReported: false,
    calls: 0,
    llmElapsedMs: 0,
  };

  const buildStats = (pending: LlmUsage | null, elapsedMs: number): TokenRunStats => {
    const promptTokens = totals.promptTokens + (pending?.promptTokens ?? 0);
    const completionTokens = totals.completionTokens + (pending?.completionTokens ?? 0);
    const cached = totals.cachedPromptTokens + (pending?.cachedPromptTokens ?? 0);
    const cacheReported = totals.cacheReported || pending?.cachedPromptTokens != null;
    return {
      promptTokens,
      completionTokens,
      cachedPromptTokens: cached,
      cacheReported,
      calls: totals.calls,
      outputTokensPerSec: elapsedMs > 0 ? (completionTokens / elapsedMs) * 1000 : 0,
      cacheHitRate: cacheReported && promptTokens > 0 ? cached / promptTokens : null,
    };
  };

  const wrap = (caller: LlmCaller): LlmCaller =>
    async (messages: LlmMessage[], options?: LlmCallOptions) => {
      const started = performance.now();
      // 用对象持有：TS 对闭包内赋值的局部变量会按初始化值收窄
      const seen: { usage: LlmUsage | null } = { usage: null };
      const merged: LlmCallOptions = {
        ...options,
        onUsage: (usage) => {
          seen.usage = usage;
          options?.onUsage?.(usage);
          onUpdate?.(buildStats(seen.usage, totals.llmElapsedMs + (performance.now() - started)));
        },
      };
      try {
        return await caller(messages, merged);
      } finally {
        totals.llmElapsedMs += performance.now() - started;
        totals.calls += 1;
        const latest = seen.usage;
        if (latest) {
          totals.promptTokens += latest.promptTokens;
          totals.completionTokens += latest.completionTokens;
          if (latest.cachedPromptTokens != null) {
            totals.cachedPromptTokens += latest.cachedPromptTokens;
            totals.cacheReported = true;
          }
        }
        onUpdate?.(buildStats(null, totals.llmElapsedMs));
      }
    };

  return {
    wrap,
    getStats: (): TokenRunStats => buildStats(null, totals.llmElapsedMs),
  };
}
