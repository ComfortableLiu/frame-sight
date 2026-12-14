import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  generateStructuredReport,
  retryStructuredReportSegments,
  transcribeSrtForReport,
} from './report.js';
import type { LlmCaller, LlmMessage } from './types.js';

const SAMPLE_SRT = [
  '1',
  '00:00:00,000 --> 00:00:05,000',
  '你好',
  '',
  '2',
  '00:00:05,000 --> 00:00:10,000',
  '世界',
  '',
].join('\n');

const ENDPOINT = { apiBase: 'https://api.test/v1', apiKey: 'k', modelName: 'm', supportsThinking: true };

interface RecordedCall {
  messages: LlmMessage[];
}

function installViewPointMock() {
  const viewPoint = {
    getVoiceConfig: vi.fn(async () => null),
    extractAudioFromVideo: vi.fn(async () => ({ success: true, outputPath: '/tmp/audio_x.mp3' })),
    readFileAsBase64: vi.fn(async () => ({ success: true, base64: 'QUJD', size: 3 })),
    getMediaDuration: vi.fn(async () => 10),
    ffmpegExecute: vi.fn(async () => ({ success: true, stdout: '', stderr: '', exitCode: 0 })),
    deleteFile: vi.fn(async () => ({ success: true })),
    statFile: vi.fn(async () => ({ exists: true, size: 1 })),
    getSrtCache: vi.fn(async (): Promise<{ hit: boolean; srt?: string }> => ({ hit: false })),
    saveSrtCache: vi.fn(async () => ({ success: true })),
  };
  (globalThis as Record<string, unknown>).window = { viewPoint };
  return viewPoint;
}

function mergeEcho(messages: LlmMessage[]): string {
  return String(messages[1].content);
}

function messageText(message: LlmMessage): string {
  if (typeof message.content === 'string') return message.content;
  return (message.content as unknown as Array<{ text?: string }>).map((part) => part.text ?? '').join('\n');
}

beforeEach(() => {
  installViewPointMock();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('generateStructuredReport 视频分析链路', () => {
  it('SRT 完成后应切割视频、上传 S3，并把 video_url 发给视频模型', async () => {
    const textCalls: RecordedCall[] = [];
    const videoCalls: RecordedCall[] = [];
    let textCallCount = 0;
    const textCaller: LlmCaller = async (messages) => {
      textCallCount += 1;
      textCalls.push({ messages });
      return textCallCount === 1 ? SAMPLE_SRT : '# 合并报告';
    };
    const videoCaller: LlmCaller = async (messages) => {
      videoCalls.push({ messages });
      return '该段视频分析';
    };

    const uploaded: string[] = [];
    const { report } = await generateStructuredReport({
      textCaller,
      textEndpoint: ENDPOINT,
      videoCaller,
      videoPath: '/tmp/video.mp4',
      durationSeconds: 10,
      uploadToObjectStorage: async (fp: string) => {
        uploaded.push(fp);
        return { objectUrl: 'https://s3.test/seg.mp4' };
      },
    });

    expect(videoCalls.length).toBeGreaterThan(0);
    const content = videoCalls[0].messages[1].content;
    expect(Array.isArray(content)).toBe(true);
    const parts = content as unknown as Array<{ type: string; video_url?: { url: string } }>;
    const videoPart = parts.find((p) => p.type === 'video_url');
    expect(videoPart?.video_url?.url).toBe('https://s3.test/seg.mp4');
    expect(uploaded.some((p) => p.includes('segment_'))).toBe(true);
    expect(report).toContain('合并报告');
  });

  it('传入现成 SRT 时不重复转写', async () => {
    const viewPoint = installViewPointMock();
    const textCaller: LlmCaller = async (messages) => mergeEcho(messages);

    const result = await generateStructuredReport({
      textCaller,
      textEndpoint: ENDPOINT,
      videoCaller: async () => '画面分析',
      videoPath: '/tmp/video.mp4',
      durationSeconds: 10,
      srtText: SAMPLE_SRT,
      uploadToObjectStorage: async () => ({ objectUrl: 'https://s3.test/seg.mp4' }),
    });

    expect(result.srt).toBe(SAMPLE_SRT);
    expect(viewPoint.extractAudioFromVideo).not.toHaveBeenCalled();
    expect(result.failedSegments).toEqual([]);
  });

  it('预先取消时不进入分析或合并', async () => {
    const controller = new AbortController();
    controller.abort();
    const textCaller = vi.fn(async () => '不应调用');

    await expect(generateStructuredReport({
      textCaller,
      textEndpoint: ENDPOINT,
      videoCaller: async () => '不应调用',
      videoPath: '/tmp/video.mp4',
      durationSeconds: 10,
      srtText: SAMPLE_SRT,
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(textCaller).not.toHaveBeenCalled();
  });
});

describe('结构化报告独立转写', () => {
  it('force 绕过旧 SRT 缓存并写入新结果', async () => {
    const viewPoint = installViewPointMock();
    viewPoint.getSrtCache.mockResolvedValue({ hit: true, srt: '旧字幕' });
    const textCaller: LlmCaller = async () => SAMPLE_SRT;

    await expect(transcribeSrtForReport({
      textCaller,
      textEndpoint: ENDPOINT,
      videoPath: '/tmp/video.mp4',
      force: true,
      sessionId: 'session-a',
    })).resolves.toBe(SAMPLE_SRT);
    expect(viewPoint.saveSrtCache).toHaveBeenCalledWith({
      filePath: '/tmp/video.mp4',
      size: 1,
      srt: SAMPLE_SRT,
      sessionId: 'session-a',
    });
  });
});

describe('失败分段精确重试', () => {
  it('仅重试失败段、重新切割上传并无重复合并', async () => {
    let secondSegmentUploads = 0;
    const uploaded: string[] = [];
    const uploadToObjectStorage = async (fp: string) => {
      uploaded.push(fp);
      if (fp.includes('segment_2_')) {
        secondSegmentUploads += 1;
        if (secondSegmentUploads === 1) throw new Error('模拟上传失败');
      }
      return { objectUrl: `https://s3.test/${fp.split('/').pop()}` };
    };
    const initialTextCaller: LlmCaller = async (messages) => {
      if (String(messages[0].content).includes('报告编辑')) return mergeEcho(messages);
      if (String(messages[1].content).includes('段落 2/2')) throw new Error('模拟文本分析失败');
      return '第一段文本分析';
    };
    const initialVideoCaller: LlmCaller = async () => '第一段画面分析';

    const initial = await generateStructuredReport({
      textCaller: initialTextCaller,
      textEndpoint: ENDPOINT,
      videoCaller: initialVideoCaller,
      videoPath: '/tmp/video.mp4',
      durationSeconds: 1300,
      srtText: SAMPLE_SRT,
      uploadToObjectStorage,
    });

    expect(initial.failedSegments).toHaveLength(1);
    expect(initial.failedSegments[0].index).toBe(1);
    expect(initial.snapshot.segmentVideos[0].url).toContain('segment_1_');
    expect(initial.snapshot.segmentVideos[1].url).toBeNull();

    const retryVideoCalls: string[] = [];
    const retryMergeCalls: string[] = [];
    const retryTextCaller: LlmCaller = async (messages) => {
      if (!String(messages[0].content).includes('报告编辑')) {
        throw new Error('成功段不应重新进行文本分析');
      }
      retryMergeCalls.push(String(messages[1].content));
      return mergeEcho(messages);
    };
    const retryVideoCaller: LlmCaller = async (messages) => {
      retryVideoCalls.push(messageText(messages[1]));
      return '第二段重试成功';
    };

    const retried = await retryStructuredReportSegments({
      textCaller: retryTextCaller,
      textEndpoint: ENDPOINT,
      videoCaller: retryVideoCaller,
      videoPath: '/tmp/video.mp4',
      durationSeconds: 1300,
      snapshot: initial.snapshot,
      segmentIndexes: [1],
      uploadToObjectStorage,
    });

    expect(retried.failedSegments).toEqual([]);
    expect(retryVideoCalls).toHaveLength(1);
    expect(retryVideoCalls[0]).toContain('段落 2/2');
    expect(secondSegmentUploads).toBe(2);
    expect(uploaded.filter((fp) => fp.includes('segment_1_'))).toHaveLength(1);
    expect(retryMergeCalls).toHaveLength(1);
    expect(retried.report.match(/第一段画面分析/g)).toHaveLength(1);
    expect(retried.report.match(/第二段重试成功/g)).toHaveLength(1);
  });
});
