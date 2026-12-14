import { describe, expect, it, vi } from 'vitest';
import { createAnalysisTools } from './analysis.js';
import { transcribeViaRecognitionConfig } from '../asr.js';
import type { ToolRuntimeDeps } from '../types.js';

vi.mock('../asr.js', () => ({
  transcribeViaRecognitionConfig: vi.fn(async () => '重新转写的字幕'),
}));

describe('transcribe_audio 共享字幕', () => {
  it('已有共享字幕时不重新调用 ASR 或生成转写', async () => {
    const srt = '1\n00:00:00,000 --> 00:00:02,000\n共享字幕\n';
    const generateSrt = vi.fn(async () => '重新生成的字幕');
    const deps: ToolRuntimeDeps = {
      videoPath: '/tmp/source.mp4',
      preparedId: 'prepared-1',
      inputPath: '/tmp/source.mp4',
      outputBaseDir: '/tmp/output',
      durationSeconds: 2,
      srtText: srt,
      uploadToObjectStorage: vi.fn(async () => ({ objectUrl: 'https://s3.test/source.mp4' })),
      generateSrt,
    };
    const tool = createAnalysisTools(deps).find((item) => item.name === 'transcribe_audio')!;

    const result = JSON.parse(await tool.handler({}));

    expect(result.srt).toBe(srt);
    expect(result.message).toBe('已生成 1 段字幕');
    expect(transcribeViaRecognitionConfig).not.toHaveBeenCalled();
    expect(generateSrt).not.toHaveBeenCalled();
  });
});
