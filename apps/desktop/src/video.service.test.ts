import { describe, expect, it, vi } from 'vitest';
import { VideoService } from './video.service.js';
import { ffprobeBin } from './ffmpeg-bin.js';

describe('VideoService.getMediaDuration', () => {
  it('使用 ffprobe 元数据而不是完整解码视频', async () => {
    const service = new VideoService();
    const execute = vi.spyOn(service, 'executeFfmpeg').mockResolvedValue({
      success: true,
      stdout: '12.5\n',
      stderr: '',
      exitCode: 0,
    });

    await expect(service.getMediaDuration('/tmp/video.mp4')).resolves.toBe(12.5);
    expect(execute).toHaveBeenCalledWith({
      executable: ffprobeBin(),
      args: [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        '/tmp/video.mp4',
      ],
      timeoutMs: 15_000,
    });
  });
});

describe('VideoService 停止', () => {
  it('按 runId 终止正在执行的子进程', async () => {
    const service = new VideoService();
    const execution = service.executeFfmpeg({
      executable: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
      runId: 'run-stop',
      timeoutMs: 200,
    });

    expect(service.cancelFfmpeg('run-stop')).toBe(true);

    await expect(execution).resolves.toMatchObject({
      success: false,
      cancelled: true,
      exitCode: null,
    });
  });

  it('取消后不再启动同一个 run 的后续进程', async () => {
    const service = new VideoService();
    const first = service.executeFfmpeg({
      executable: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
      runId: 'run-stop',
      timeoutMs: 200,
    });
    service.cancelFfmpeg('run-stop');
    await first;

    const next = await service.executeFfmpeg({
      executable: process.execPath,
      args: ['-e', 'process.exit(0)'],
      runId: 'run-stop',
    });

    expect(next).toMatchObject({ success: false, cancelled: true, exitCode: null });
  });

  it('预处理把 runId 传给探测与时长读取', async () => {
    const service = new VideoService();
    const probe = vi.spyOn(service, 'shouldGeneratePreviewProxy').mockResolvedValue(false);
    const duration = vi.spyOn(service, 'getMediaDuration').mockResolvedValue(12);

    await service.prepareSource({ filePath: '/tmp/source.mp4', runId: 'run-stop' });

    expect(probe).toHaveBeenCalledWith('/tmp/source.mp4', 'run-stop');
    expect(duration).toHaveBeenCalledWith('/tmp/source.mp4', 'run-stop');
  });

  it('裁剪和拼接把 runId 传给进程执行层', async () => {
    const service = new VideoService();
    const execute = vi.spyOn(service, 'executeFfmpeg').mockResolvedValue({
      success: true,
      stdout: '',
      stderr: '',
      exitCode: 0,
    });

    await service.clipSegment({
      inputPath: '/tmp/source.mp4',
      startMs: 0,
      endMs: 1000,
      outputPath: `${process.cwd()}/clip-test-output.mp4`,
      runId: 'run-stop',
    });
    await service.composePartVideo({
      segments: [{ clipPath: '/tmp/clip.mp4', startMs: 0, endMs: 1000 }],
      outputPath: `${process.cwd()}/compose-test-output.mp4`,
      runId: 'run-stop',
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenNthCalledWith(1, expect.objectContaining({ runId: 'run-stop' }));
    expect(execute).toHaveBeenNthCalledWith(2, expect.objectContaining({ runId: 'run-stop' }));
  });
});
