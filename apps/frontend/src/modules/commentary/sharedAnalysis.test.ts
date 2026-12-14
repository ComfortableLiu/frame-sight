import { configureStore } from '@reduxjs/toolkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import analysisReducer, { createAnalysisRecord, upsertAnalysisRecord } from '../../store/analysisSlice.js';
import commentaryReducer from '../../store/commentarySlice.js';
import { needsCommentaryReport, readSharedCommentaryAnalysis, type GenerateScriptDeps } from './commentaryUtils.js';

function createTestStore() {
  const testStore = configureStore({
    reducer: { analysis: analysisReducer, commentary: commentaryReducer },
  });
  testStore.dispatch(upsertAnalysisRecord({
    ...createAnalysisRecord({ filePath: '/tmp/source.mp4', fileSize: 100, durationSeconds: 12 }),
    status: 'ready',
  }));
  return testStore;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('影视解说共享分析', () => {
  it('直接使用当前视频已就绪的报告和字幕', async () => {
    const testStore = createTestStore();
    const getReportCache = vi.fn(async () => ({
      hit: true as const,
      report: '共享拉片报告',
      srt: '1\n00:00:00,000 --> 00:00:02,000\n共享字幕\n',
      createdAt: 1,
    }));
    vi.stubGlobal('window', { viewPoint: { getReportCache } });

    const result = await readSharedCommentaryAnalysis(testStore as unknown as GenerateScriptDeps['store'], '/tmp/source.mp4');

    expect(result).toEqual({
      sourceLink: '/tmp/source.mp4',
      report: '共享拉片报告',
      srt: '1\n00:00:00,000 --> 00:00:02,000\n共享字幕\n',
    });
    expect(getReportCache).toHaveBeenCalledWith({ filePath: '/tmp/source.mp4', size: 100 });
  });

  it('共享产物缺失时明确报错而不是重复分析', async () => {
    const testStore = createTestStore();
    vi.stubGlobal('window', { viewPoint: { getReportCache: vi.fn(async () => ({ hit: false as const })) } });

    await expect(readSharedCommentaryAnalysis(
      testStore as unknown as GenerateScriptDeps['store'],
      '/tmp/source.mp4',
    )).rejects.toThrow('共享分析内容缺失');
  });

  it('预处理路径变化时不重新生成同源视频的报告', () => {
    const state = commentaryReducer(undefined, { type: 'test/init' });

    expect(needsCommentaryReport({
      ...state,
      localVideoPath: '/tmp/source.mp4',
      inputPath: '/tmp/prepared.mov',
      structuredReport: '共享拉片报告',
      structuredReportSourceVideoLink: '/tmp/source.mp4',
    })).toBe(false);
  });
});
