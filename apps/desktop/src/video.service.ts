import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { summarizeFfmpegError } from './commentary-video.service.js';
import { ffmpegBin, ffprobeBin } from './ffmpeg-bin.js';

export interface FfmpegExecuteArgs {
  args: string[];
  /** 默认使用 ffmpeg；读取媒体元数据时可指定 ffprobe。 */
  executable?: string;
  cwd?: string;
  /** 超时毫秒，默认 10 分钟 */
  timeoutMs?: number;
  /** stderr/stdout 最大累积字符，防止 OOM */
  maxBufferChars?: number;
  /** Agent 会话执行 ID，用于取消该次任务启动的进程 */
  runId?: string;
}

export interface FfmpegExecuteResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  outputPath?: string;
  timedOut?: boolean;
  cancelled?: boolean;
}

export interface VideoInfo {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  frameRate: number | null;
  codec: string | null;
  container: string | null;
  fileSizeBytes: number | null;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_BUFFER_CHARS = 2 * 1024 * 1024; // 2MB 文本

export class VideoService {
  private activeFfmpeg = new Map<string, Set<{ child: ChildProcess; cancel: () => void }>>();
  private cancelledFfmpegRuns = new Set<string>();

  cancelFfmpeg(runId: string): boolean {
    this.cancelledFfmpegRuns.add(runId);
    const active = this.activeFfmpeg.get(runId);
    if (!active?.size) return false;
    for (const execution of active) execution.cancel();
    return true;
  }

  async executeFfmpeg(args: FfmpegExecuteArgs): Promise<FfmpegExecuteResult> {
    if (args.runId && this.cancelledFfmpegRuns.has(args.runId)) {
      return { success: false, stdout: '', stderr: '[cancelled]', exitCode: null, cancelled: true };
    }
    const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBuf = args.maxBufferChars ?? MAX_BUFFER_CHARS;

    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(args.executable ?? ffmpegBin(), args.args, { cwd: args.cwd });
      } catch (err) {
        resolve({
          success: false,
          stdout: '',
          stderr: `ffmpeg 启动失败: ${err instanceof Error ? err.message : String(err)}`,
          exitCode: null,
        });
        return;
      }

      let stdout = '';
      let stderr = '';
      let resolved = false;
      let timedOut = false;
      let cancelled = false;
      const execution = {
        child,
        cancel: () => {
          cancelled = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        },
      };
      if (args.runId) {
        const active = this.activeFfmpeg.get(args.runId) ?? new Set<typeof execution>();
        active.add(execution);
        this.activeFfmpeg.set(args.runId, active);
      }

      const finish = (result: Omit<FfmpegExecuteResult, 'outputPath'>) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        if (args.runId) {
          const active = this.activeFfmpeg.get(args.runId);
          active?.delete(execution);
          if (!active?.size) this.activeFfmpeg.delete(args.runId);
        }
        const output = findOutput(args.args);
        resolve({
          ...result,
          success: result.success && !cancelled,
          stderr: cancelled ? `${result.stderr}\n[cancelled]` : result.stderr,
          cancelled,
          outputPath: output,
        });
      };

      const onStderr = (d: Buffer) => {
        if (stderr.length < maxBuf) stderr += d.toString();
      };
      const onStdout = (d: Buffer) => {
        if (stdout.length < maxBuf) stdout += d.toString();
      };

      child.stdout?.on('data', onStdout);
      child.stderr?.on('data', onStderr);
      // 管道错误（背压/fd 不足）
      child.stdout?.on('error', () => {});
      child.stderr?.on('error', () => {});

      child.on('close', (code) => {
        finish({ success: code === 0 && !timedOut, stdout, stderr, exitCode: code, timedOut });
      });
      child.on('error', (err) => {
        finish({ success: false, stdout, stderr: err.message, exitCode: null, timedOut });
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish({ success: false, stdout, stderr: stderr + '\n[ffmpeg 超时被终止]', exitCode: null, timedOut: true });
      }, timeoutMs);
      timer.unref?.();
    });
  }

  async getMediaDuration(filePath: string, runId?: string): Promise<number | null> {
    const res = await this.executeFfmpeg({
      executable: ffprobeBin(),
      args: [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      timeoutMs: 15_000,
      ...(runId ? { runId } : {}),
    });
    if (!res.success) return null;
    const duration = Number(res.stdout.trim());
    return Number.isFinite(duration) && duration >= 0 ? duration : null;
  }

  async probeVideoQuality(filePath: string): Promise<VideoInfo> {
    const res = await this.executeFfmpeg({ args: ['-i', filePath, '-f', 'null', '-'] });
    const stderr = res.stderr;
    const duration = stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
    const size = stderr.match(/Stream.*Video.*,?\s(\d+)x(\d+)/);
    const fps = stderr.match(/(\d+\.?\d*)\s*fps/);
    const codec = stderr.match(/Stream.*Video:\s*(\w+)/);
    const container = path.extname(filePath).slice(1) || null;
    let fileSizeBytes: number | null = null;
    try {
      fileSizeBytes = fs.statSync(filePath).size;
    } catch {
      // ignore
    }
    return {
      durationSeconds: duration
        ? parseInt(duration[1]) * 3600 + parseInt(duration[2]) * 60 + parseFloat(duration[3])
        : null,
      width: size ? parseInt(size[1]) : null,
      height: size ? parseInt(size[2]) : null,
      frameRate: fps ? parseFloat(fps[1]) : null,
      codec: codec ? codec[1] : null,
      container,
      fileSizeBytes,
    };
  }

  async statFile(filePath: string): Promise<{ size: number | null; exists: boolean }> {
    try {
      const stat = fs.statSync(filePath);
      return { size: stat.size, exists: true };
    } catch {
      return { size: null, exists: false };
    }
  }

  async extractAudioFromVideo(inputPath: string): Promise<{ success: boolean; outputPath?: string; error?: string }> {
    const outDir = path.dirname(inputPath);
    const outputPath = path.join(outDir, `audio_${Date.now()}.mp3`);
    const res = await this.executeFfmpeg({
      args: ['-i', inputPath, '-vn', '-acodec', 'libmp3lame', outputPath],
    });
    return { success: res.success, outputPath: res.success ? outputPath : undefined, error: res.success ? undefined : summarizeFfmpegError(res.stderr) };
  }

  /**
   * 编码级可播性判定（对齐 view-point shouldGeneratePreviewProxy）：
   * 容器白名单（mp4/webm/m4v/mov）+ 视频编码（h264/vp8/vp9/av1）+
   * 音频编码（aac/mp3/opus/vorbis/flac/pcm_s16le，无音轨视为可播）；
   * 探测失败保守返回需要转码
   */
  async shouldGeneratePreviewProxy(filePath: string, runId?: string): Promise<boolean> {
    const ext = path.extname(filePath).toLowerCase();
    if (!new Set(['.mp4', '.webm', '.m4v', '.mov']).has(ext)) return true;
    try {
      // 仅解 1s 用于读取流信息，避免整片解码
      const res = await this.executeFfmpeg({
        args: ['-hide_banner', '-i', filePath, '-t', '1', '-f', 'null', '-'],
        timeoutMs: 30000,
        ...(runId ? { runId } : {}),
      });
      const text = String(res.stderr || '').toLowerCase();
      const videoCodec = (text.match(/video:\s*([a-z0-9_]+)/i)?.[1] || '').toLowerCase();
      const audioCodec = (text.match(/audio:\s*([a-z0-9_]+)/i)?.[1] || '').toLowerCase();
      const videoOk = new Set(['h264', 'vp8', 'vp9', 'av1']).has(videoCodec);
      const audioOk =
        !audioCodec ||
        new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le']).has(audioCodec);
      return !(videoOk && audioOk);
    } catch {
      return true;
    }
  }

  async prepareSource(source: { filePath: string; runId?: string }): Promise<{
    preparedId: string;
    inputPath: string;
    durationSeconds: number | null;
  }> {
    // 转码为可预览 mp4（编码级判定可直播则直接用，不再只看扩展名）
    const preparedId = `prep_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const needsTranscode = await this.shouldGeneratePreviewProxy(source.filePath, source.runId);
    if (!needsTranscode) {
      const duration = await this.getMediaDuration(source.filePath, source.runId);
      return { preparedId, inputPath: source.filePath, durationSeconds: duration };
    }
    const outputPath = path.join(path.dirname(source.filePath), `${preparedId}.mp4`);
    const res = await this.executeFfmpeg({
      args: ['-i', source.filePath, '-c:v', 'libx264', '-preset', 'fast', '-c:a', 'aac', outputPath],
      ...(source.runId ? { runId: source.runId } : {}),
    });
    if (!res.success) {
      throw new Error(`转码失败: ${summarizeFfmpegError(res.stderr)}`);
    }
    const duration = await this.getMediaDuration(outputPath, source.runId);
    return { preparedId, inputPath: outputPath, durationSeconds: duration };
  }

  async clipSegment(args: {
    inputPath: string;
    startMs: number;
    endMs: number;
    outputPath: string;
    originalClipVolume?: number;
    runId?: string;
  }): Promise<{ success: boolean; outputPath?: string; error?: string }> {
    // 输入校验
    if (!args.inputPath || !args.outputPath) {
      return { success: false, error: 'inputPath/outputPath 不能为空' };
    }
    if (typeof args.startMs !== 'number' || typeof args.endMs !== 'number') {
      return { success: false, error: 'startMs/endMs 必须为数字' };
    }
    if (args.startMs < 0 || args.endMs <= args.startMs) {
      return { success: false, error: `时间区间无效: startMs=${args.startMs}, endMs=${args.endMs}` };
    }
    const volume = args.originalClipVolume ?? 1;
    const res = await this.executeFfmpeg({
      args: [
        '-i', args.inputPath,
        '-ss', (args.startMs / 1000).toString(),
        '-to', (args.endMs / 1000).toString(),
        '-c:v', 'libx264', '-preset', 'fast',
        '-c:a', 'aac',
        '-af', `volume=${volume}`,
        args.outputPath,
      ],
      ...(args.runId ? { runId: args.runId } : {}),
    });
    return {
      success: res.success,
      outputPath: res.success ? args.outputPath : undefined,
      error: res.success ? undefined : summarizeFfmpegError(res.stderr),
    };
  }

  async composePartVideo(args: {
    segments: Array<{ clipPath: string; startMs: number; endMs: number }>;
    outputPath: string;
    runId?: string;
  }): Promise<{ success: boolean; outputPath?: string; error?: string }> {
    if (!args.segments || args.segments.length === 0) {
      return { success: false, error: 'segments 为空' };
    }
    if (!args.outputPath) {
      return { success: false, error: 'outputPath 不能为空' };
    }
    // concat demuxer
    const listPath = path.join(path.dirname(args.outputPath), `concat_${Date.now()}.txt`);
    const list = args.segments.map((s) => `file '${s.clipPath.replace(/'/g, "'\\''")}'`).join('\n');
    let res: FfmpegExecuteResult;
    try {
      fs.writeFileSync(listPath, list, 'utf8');
      res = await this.executeFfmpeg({
        args: ['-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', args.outputPath],
        ...(args.runId ? { runId: args.runId } : {}),
      });
    } finally {
      try {
        fs.unlinkSync(listPath);
      } catch {
        // ignore
      }
    }
    return {
      success: res.success,
      outputPath: res.success ? args.outputPath : undefined,
      error: res.success ? undefined : summarizeFfmpegError(res.stderr),
    };
  }
}

function findOutput(args: string[]): string | undefined {
  for (let i = args.length - 1; i >= 0; i--) {
    const a = args[i];
    if (a.startsWith('-')) continue;
    if (i > 0 && args[i - 1] === '-i') continue;
    return a;
  }
  return undefined;
}
