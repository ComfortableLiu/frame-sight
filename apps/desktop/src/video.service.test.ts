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

  it('预处理透传原始文件、只读时长，并把 runId 传给时长读取', async () => {
    const service = new VideoService();
    const duration = vi.spyOn(service, 'getMediaDuration').mockResolvedValue(12);

    const result = await service.prepareSource({ filePath: '/tmp/source.mp4', runId: 'run-stop' });

    expect(duration).toHaveBeenCalledWith('/tmp/source.mp4', 'run-stop');
    expect(result.inputPath).toBe('/tmp/source.mp4');
    expect(result.durationSeconds).toBe(12);
    expect(result.preparedId).toBeTruthy();
  });

  it('裁剪用输入端 -ss 快速定位，避免从头解码到切点', async () => {
    const service = new VideoService();
    const execute = vi.spyOn(service, 'executeFfmpeg').mockResolvedValue({
      success: true,
      stdout: '',
      stderr: '',
      exitCode: 0,
    });

    await service.clipSegment({
      inputPath: '/tmp/source.mp4',
      startMs: 90_000,
      endMs: 95_000,
      outputPath: '/tmp/out.mp4',
    });

    const args = execute.mock.calls[0][0].args;
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    // 输入端 -ss 后用 -t 时长而不是 -to 绝对时间
    expect(args[args.indexOf('-ss') + 1]).toBe('90');
    expect(args[args.indexOf('-i') + 2]).toBe('-t');
    expect(args[args.indexOf('-t') + 1]).toBe('5');
    // 默认音量不带 -af 滤镜
    expect(args).not.toContain('-af');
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
