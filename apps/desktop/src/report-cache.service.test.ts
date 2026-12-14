import { describe, expect, it, vi } from 'vitest';
import { ReportCacheService, type ReportCacheEntry } from './report-cache.service.js';

const persisted = vi.hoisted(() => ({ entries: {} as Record<string, ReportCacheEntry> }));

vi.mock('electron-store', () => ({
  default: class StoreMock {
    public store = persisted.entries;
  },
}));

describe('ReportCacheService 视频级共享', () => {
  it('同一视频在不同会话中共享报告和字幕', () => {
    persisted.entries = {};
    const service = new ReportCacheService();
    service.save('/tmp/video.mp4', 100, '共享字幕', '共享报告', 'session-a');
    service.saveSrt('/tmp/video.mp4', 100, '共享字幕', 'session-a');

    expect(service.get('/tmp/video.mp4', 100, 'session-b')).toMatchObject({
      hit: true,
      srt: '共享字幕',
      report: '共享报告',
    });
    expect(service.getSrt('/tmp/video.mp4', 100, 'session-b')).toEqual({
      hit: true,
      srt: '共享字幕',
    });
  });
});
