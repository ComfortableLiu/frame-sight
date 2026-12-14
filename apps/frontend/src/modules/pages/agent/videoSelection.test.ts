import { describe, expect, it } from 'vitest';
import { openVideoWithDuration } from './videoSelection.js';

describe('选择视频后的展示顺序', () => {
  it('先展示视频，再异步回填时长', async () => {
    const events: string[] = [];
    let resolveDuration: ((value: number) => void) | undefined;
    const duration = new Promise<number>((resolve) => { resolveDuration = resolve; });

    const opening = openVideoWithDuration({
      path: '/tmp/video.mp4',
      getDuration: () => duration,
      onOpen: (path) => { events.push(`open:${path}`); },
      onDuration: (value) => { events.push(`duration:${value}`); },
    });

    expect(events).toEqual(['open:/tmp/video.mp4']);
    resolveDuration?.(12);
    await opening;
    expect(events).toEqual(['open:/tmp/video.mp4', 'duration:12']);
  });

  it('探测失败时保留已展示视频并回填空时长', async () => {
    const events: Array<string | number | null> = [];
    await openVideoWithDuration({
      path: '/tmp/video.mp4',
      getDuration: () => Promise.reject(new Error('probe failed')),
      onOpen: (path) => { events.push(path); },
      onDuration: (value) => { events.push(value); },
    });
    expect(events).toEqual(['/tmp/video.mp4', null]);
  });
});
