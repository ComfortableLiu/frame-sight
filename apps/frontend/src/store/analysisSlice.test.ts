import { describe, expect, it } from 'vitest';
import reducer, {
  restoreAnalysisState,
  selectUsableAnalysisRecords,
  upsertAnalysisRecord,
  videoAnalysisId,
  type VideoAnalysisRecord,
} from './analysisSlice.js';

function record(patch?: Partial<VideoAnalysisRecord>): VideoAnalysisRecord {
  return {
    id: videoAnalysisId('/tmp/video.mp4', 100),
    filePath: '/tmp/video.mp4',
    fileName: 'video.mp4',
    fileSize: 100,
    durationSeconds: 12,
    status: 'idle',
    progress: null,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

describe('视频分析记录', () => {
  it('按路径和大小判重，重复添加不降级已完成状态', () => {
    const ready = record({ status: 'ready' });
    const withReady = reducer(undefined, upsertAnalysisRecord(ready));
    const next = reducer(withReady, upsertAnalysisRecord(record({ status: 'idle', updatedAt: 2 })));
    expect(Object.keys(next.records)).toHaveLength(1);
    expect(next.records[ready.id].status).toBe('ready');
    expect(next.records[ready.id].updatedAt).toBe(2);
  });

  it('恢复时把分析中重置为排队并清除进度', () => {
    const generating = record({ status: 'generating', progress: { phase: '视频分析', current: 1, total: 2 } });
    const next = reducer(undefined, restoreAnalysisState({ records: { [generating.id]: generating } }));
    expect(next.records[generating.id].status).toBe('queued');
    expect(next.records[generating.id].progress).toBeNull();
  });

  it('不同文件大小视为不同视频', () => {
    expect(videoAnalysisId('/tmp/video.mp4', 100)).not.toBe(videoAnalysisId('/tmp/video.mp4', 101));
  });

  it('来源列表仅保留同一路径最新的 ready/partial 记录', () => {
    const oldReady = record({ status: 'ready', updatedAt: 10 });
    const latestPartial = record({
      id: videoAnalysisId('/tmp/video.mp4', 101),
      fileSize: 101,
      status: 'partial',
      updatedAt: 30,
    });
    const otherReady = record({
      id: videoAnalysisId('/tmp/other.mp4', 100),
      filePath: '/tmp/other.mp4',
      fileName: 'other.mp4',
      status: 'ready',
      updatedAt: 20,
    });
    const generating = record({
      id: videoAnalysisId('/tmp/generating.mp4', 100),
      filePath: '/tmp/generating.mp4',
      status: 'generating',
      updatedAt: 40,
    });
    const failed = record({
      id: videoAnalysisId('/tmp/failed.mp4', 100),
      filePath: '/tmp/failed.mp4',
      status: 'error',
      updatedAt: 50,
    });
    const records = Object.fromEntries(
      [oldReady, latestPartial, otherReady, generating, failed].map((item) => [item.id, item]),
    );

    expect(selectUsableAnalysisRecords({ analysis: { records } })).toEqual([latestPartial, otherReady]);
  });
});
