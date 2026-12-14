import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(globalThis, {
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { addEventListener: () => {} },
  });
});

import { cacheFlush, store } from '../store/index.js';
import { createAnalysisRecord, removeAnalysisRecord, upsertAnalysisRecord } from '../store/analysisSlice.js';
import { cancelVideoAnalysis } from './analysisService.js';

const record = {
  ...createAnalysisRecord({ filePath: '/tmp/stop-ready.mp4', fileSize: 100, durationSeconds: 12 }),
  status: 'ready' as const,
};

afterEach(() => {
  store.dispatch(removeAnalysisRecord(record.id));
  cacheFlush();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('停止 Agent 会话', () => {
  it('不把已完成的共享分析退回排队状态', () => {
    store.dispatch(upsertAnalysisRecord(record));

    cancelVideoAnalysis(record.id);

    expect(store.getState().analysis.records[record.id]?.status).toBe('ready');
  });
});
