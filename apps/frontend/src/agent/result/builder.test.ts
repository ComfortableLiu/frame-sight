import { describe, expect, it } from 'vitest';
import { extractMediaFromToolResults } from './builder.js';
import type { ToolCallResult } from '../types.js';

function toolResult(output: Partial<Record<string, unknown>>): ToolCallResult {
  return {
    toolName: 'clip_and_concat',
    success: true,
    output: JSON.stringify({ ok: true, message: '完成', ...output }),
  };
}

describe('extractMediaFromToolResults', () => {
  it('提取对象存储 URL 为媒体项', () => {
    const items = extractMediaFromToolResults([toolResult({ wosUrl: 'https://cdn.example.com/a.mp4' })]);
    expect(items).toHaveLength(1);
    expect(items[0].url).toBe('https://cdn.example.com/a.mp4');
    expect(items[0].type).toBe('video');
  });

  it('上传不可用时提取 localUrl 本地产物', () => {
    const items = extractMediaFromToolResults([
      toolResult({ localUrl: 'local-media://token123', outputPath: '/tmp/out/a.gif' }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].url).toBe('local-media://token123');
    // token 无扩展名，类型按 outputPath 推断
    expect(items[0].type).toBe('gif');
  });

  it('wosUrl 为空字符串时回退 localUrl，而不是丢产物', () => {
    const items = extractMediaFromToolResults([
      toolResult({ wosUrl: '', localUrl: 'local-media://tok', outputPath: '/tmp/out/a.mp4' }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].url).toBe('local-media://tok');
  });
});
