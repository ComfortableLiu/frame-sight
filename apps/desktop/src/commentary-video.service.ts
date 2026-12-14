import { spawn } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { localMediaUrl, registerLocalMedia } from './local-media-protocol.js';
import { ffmpegBin, ffprobeBin } from './ffmpeg-bin.js';

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

// 编译产物所在目录（dist/），用于定位 apps/desktop/vendor 下的随包资源
const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export interface RunResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface ComposeProgressSnapshot {
  active: boolean;
  status: 'idle' | 'running' | 'cancelled' | 'done' | 'error';
  step?: string;
  processed?: number;
  total?: number;
  partNumber?: number;
  detail?: string;
  ratio?: number;
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

/** 用于区分同路径文件被覆盖后的新版本（mtime/size 变化） */
function fileContentSignature(absPath: string): string {
  try {
    const st = fs.statSync(absPath);
    return `${absPath}:${st.mtimeMs}:${st.size}`;
  } catch {
    return absPath;
  }
}

function even(n: number): number {
  return Math.max(2, Math.floor(n / 2) * 2);
}

/** 简单并发执行器：最多 concurrency 个 worker 消费 items（对齐 view-point 的 runWithConcurrency） */
async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const maxConcurrency = Math.max(1, Math.min(items.length, Math.floor(concurrency) || 1));
  let cursor = 0;
  const runners = Array.from({ length: maxConcurrency }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

function run(cmd: string, args: string[], opts?: { timeoutMs?: number; cwd?: string; signal?: AbortSignal }): Promise<RunResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    if (opts?.signal?.aborted) {
      resolve({ success: false, stdout: '', stderr: '[cancelled]', exitCode: null });
      return;
    }
    let child;
    try {
      child = spawn(cmd, args, { cwd: opts?.cwd });
    } catch (err) {
      resolve({
        success: false,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: null,
      });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let resolved = false;
    const finish = (r: RunResult) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    // 取消时强杀子进程，避免 ffmpeg 残留
    const onAbort = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish({ success: false, stdout, stderr: stderr + '\n[cancelled]', exitCode: null });
    };
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < 2_000_000) stdout += d.toString();
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 2_000_000) stderr += d.toString();
    });
    child.on('close', (code) =>
      finish({ success: code === 0 && !timedOut, stdout, stderr, exitCode: code }),
    );
    child.on('error', (err) =>
      finish({ success: false, stdout, stderr: err.message, exitCode: null }),
    );
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish({
        success: false,
        stdout,
        stderr: stderr + '\n[timeout]',
        exitCode: null,
      });
    }, timeoutMs);
    timer.unref?.();
  });
}

async function runFfmpeg(args: string[], signal?: AbortSignal): Promise<RunResult> {
  return run(ffmpegBin(), ['-y', ...args], { signal });
}

/**
 * ffmpeg 失败时的 stderr 摘要：真正的错误行在输出尾部，开头多为版本/编译横幅，
 * 直接 slice(0, N) 会把错误截没。优先提取含 Error/Unknown/Invalid/No such/failed 的行，
 * 没有明显错误行时取尾部 maxLen 字符。
 */
export function summarizeFfmpegError(stderr: string, maxLen = 500): string {
  const text = String(stderr || '').trim();
  if (!text) return '未知错误（无 stderr 输出）';
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errorLines = lines.filter((l) => /error|unknown|invalid|no such|failed/i.test(l));
  const summary = (errorLines.length ? errorLines.slice(-5) : lines.slice(-3)).join(' | ');
  return summary.length > maxLen ? summary.slice(-maxLen) : summary;
}

/** 滤镜能力缓存：false 确认缺失；undefined 表示探测失败（如 ffmpeg 不在 PATH），按「能力未知」处理 */
const filterCapabilityCache = new Map<string, boolean | undefined>();

/** 探测当前 ffmpeg 是否含指定滤镜（ffmpeg -hide_banner -h filter=<name>），结果按滤镜名缓存 */
async function probeFilterCapability(name: string): Promise<boolean | undefined> {
  if (filterCapabilityCache.has(name)) return filterCapabilityCache.get(name);
  const res = await run(ffmpegBin(), ['-hide_banner', '-h', `filter=${name}`], { timeoutMs: 15000 });
  // 进程未能启动（exitCode 为 null）按能力未知处理，走原路径让 ffmpeg 自己报错
  const available =
    res.exitCode == null
      ? undefined
      : res.success && !/unknown filter/i.test(res.stdout + res.stderr);
  filterCapabilityCache.set(name, available);
  return available;
}

export interface ProbeInfo {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  bitrateKbps: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
}

/** 解说模式媒体服务：标准编码 + local-media URL。 */
export class CommentaryVideoService {
  private mediaRoot: string;
  private preparedCache = new Map<string, { preparedId: string; inputPath: string; sourceUrl: string; durationSeconds: number | null }>();
  // prepareSource in-flight 去重：同 key 并发共享同一个 Promise，避免双跑转码写同一文件
  private preparedJobs = new Map<string, Promise<{ preparedId: string; inputPath: string; sourceUrl: string; durationSeconds: number | null }>>();
  private composeProgress: ComposeProgressSnapshot = { active: false, status: 'idle' };
  private composeAbort: AbortController | null = null;
  private fontDirs: string[] = [];

  constructor(mediaRoot: string) {
    this.mediaRoot = mediaRoot;
    for (const sub of ['clips', 'voices', 'merged', 'final', 'step6', 'step7', 'prepared', 'tmp']) {
      fs.mkdirSync(path.join(mediaRoot, sub), { recursive: true });
    }
    this.sweepTmpDir();
  }

  /** 启动时清理 tmp/ 下超过 24h 的残留文件/目录 */
  private sweepTmpDir(): void {
    try {
      const dir = this.abs('tmp');
      const cutoff = Date.now() - 24 * 3600 * 1000;
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        try {
          const st = fs.statSync(p);
          if (st.mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  private abs(...parts: string[]): string {
    return path.join(this.mediaRoot, ...parts);
  }

  private assertPreparedId(preparedId: string): void {
    if (!/^[a-f0-9]{16}$/.test(String(preparedId || ''))) throw new Error('非法 preparedId');
  }

  private assertNumericId(value: number | string, name: string): void {
    if (!/^\d{1,6}$/.test(String(value))) throw new Error(`非法 ${name}`);
  }

  getComposeProgress(): ComposeProgressSnapshot {
    return { ...this.composeProgress };
  }

  cancelCompose(): { ok: boolean } {
    if (this.composeAbort && !this.composeAbort.signal.aborted) {
      this.composeAbort.abort();
      this.setProgress({ status: 'cancelled', detail: '用户取消' });
      return { ok: true };
    }
    return { ok: false };
  }

  private setProgress(p: Partial<ComposeProgressSnapshot>): void {
    this.composeProgress = { ...this.composeProgress, ...p };
  }

  async probe(filePath: string): Promise<ProbeInfo> {
    const res = await run(ffprobeBin(), [
      '-v', 'error',
      '-show_entries', 'format=duration,bit_rate:stream=codec_type,width,height,avg_frame_rate',
      '-of', 'json',
      filePath,
    ]);
    if (!res.success) {
      // fallback: ffmpeg -i
      const fr = await runFfmpeg(['-i', filePath, '-f', 'null', '-']);
      const m = fr.stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
      const size = fr.stderr.match(/Stream.*Video.*,?\s(\d+)x(\d+)/);
      return {
        durationSeconds: m ? parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3]) : null,
        width: size ? parseInt(size[1]) : null,
        height: size ? parseInt(size[2]) : null,
        fps: null,
        bitrateKbps: null,
        hasVideo: /Stream.*Video/.test(fr.stderr),
        hasAudio: /Stream.*Audio/.test(fr.stderr),
      };
    }
    try {
      const json = JSON.parse(res.stdout);
      const streams = json.streams || [];
      const v = streams.find((s: { codec_type?: string }) => s.codec_type === 'video');
      const a = streams.find((s: { codec_type?: string }) => s.codec_type === 'audio');
      let fps: number | null = null;
      if (v?.avg_frame_rate && v.avg_frame_rate !== '0/0') {
        const [n, d] = String(v.avg_frame_rate).split('/').map(Number);
        if (d) fps = n / d;
      }
      const dur = json.format?.duration != null ? parseFloat(json.format.duration) : null;
      const br = json.format?.bit_rate != null ? Math.round(parseFloat(json.format.bit_rate) / 1000) : null;
      return {
        durationSeconds: Number.isFinite(dur) ? dur : null,
        width: v?.width ?? null,
        height: v?.height ?? null,
        fps,
        bitrateKbps: br,
        hasVideo: Boolean(v),
        hasAudio: Boolean(a),
      };
    } catch {
      return {
        durationSeconds: null,
        width: null,
        height: null,
        fps: null,
        bitrateKbps: null,
        hasVideo: false,
        hasAudio: false,
      };
    }
  }

  async getDuration(filePath: string): Promise<{ durationSeconds: number }> {
    const info = await this.probe(filePath);
    return { durationSeconds: info.durationSeconds ?? 0 };
  }

  /** 统一编码参数（帧率/采样率统一，保证 concat -c copy 基线一致） */
  private encodeArgs(): string[] {
    return [
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      '-r', '30',
      '-c:a', 'aac',
      '-ar', '48000',
      '-ac', '2',
      '-movflags', '+faststart',
    ];
  }

  /**
   * 编码级可播性判定（对齐 view-point shouldGeneratePreviewProxy）：
   * 容器白名单（mp4/webm/m4v/mov）+ 视频编码（h264/vp8/vp9/av1）+
   * 音频编码（aac/mp3/opus/vorbis/flac/pcm_s16le，无音轨视为可播），
   * 三者都满足才可被 Chromium 直接播放；探测失败保守返回需要转码
   */
  async shouldGeneratePreviewProxy(inputPath: string): Promise<boolean> {
    const ext = path.extname(inputPath).toLowerCase();
    const containerDirectPlayable = new Set(['.mp4', '.webm', '.m4v', '.mov']);
    if (!containerDirectPlayable.has(ext)) return true;
    try {
      const res = await run(ffprobeBin(), [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name',
        '-of', 'json',
        inputPath,
      ], { timeoutMs: 15000 });
      if (!res.success) return true;
      const json = JSON.parse(res.stdout);
      const streams: Array<{ codec_type?: string; codec_name?: string }> = json.streams || [];
      const videoCodec = (streams.find((s) => s.codec_type === 'video')?.codec_name || '').toLowerCase();
      const audioCodec = (streams.find((s) => s.codec_type === 'audio')?.codec_name || '').toLowerCase();
      const videoOk = new Set(['h264', 'vp8', 'vp9', 'av1']).has(videoCodec);
      const audioOk =
        !audioCodec || // 无音轨视频仍可被 Chromium 直接播放
        new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le']).has(audioCodec);
      return !(videoOk && audioOk);
    } catch {
      // 无法可靠探测时走保守策略：转码为代理，避免前端不可播
      return true;
    }
  }

  async prepareSource(input: { filePath: string }): Promise<{
    preparedId: string;
    inputPath: string;
    sourceUrl: string;
    durationSeconds: number | null;
  }> {
    const filePath = path.resolve(input.filePath);
    const stat = fs.statSync(filePath);
    const cacheKey = `${filePath}:${stat.size}:${stat.mtimeMs}`;
    const hit = this.preparedCache.get(cacheKey);
    if (hit) return hit;
    const ongoing = this.preparedJobs.get(cacheKey);
    if (ongoing) return ongoing;
    const job = this.doPrepareSource(cacheKey, filePath);
    this.preparedJobs.set(cacheKey, job);
    try {
      return await job;
    } finally {
      if (this.preparedJobs.get(cacheKey) === job) this.preparedJobs.delete(cacheKey);
    }
  }

  private async doPrepareSource(cacheKey: string, filePath: string): Promise<{
    preparedId: string;
    inputPath: string;
    sourceUrl: string;
    durationSeconds: number | null;
  }> {
    const preparedId = createHash('sha1').update(cacheKey).digest('hex').slice(0, 16);
    const info = await this.probe(filePath);
    // 编码级判定是否需要转码（不再只看扩展名）
    const needsTranscode = await this.shouldGeneratePreviewProxy(filePath);
    let inputPath = filePath;
    if (needsTranscode) {
      inputPath = this.abs('prepared', `${preparedId}.mp4`);
      const res = await runFfmpeg(['-i', filePath, ...this.encodeArgs(), inputPath]);
      if (!res.success) throw new Error(`转码失败: ${summarizeFfmpegError(res.stderr)}`);
    }
    const sourceUrl = localMediaUrl('prepared', inputPath);
    const result = {
      preparedId,
      inputPath,
      sourceUrl,
      durationSeconds: info.durationSeconds,
    };
    this.preparedCache.set(cacheKey, result);
    registerLocalMedia('prepared', inputPath);
    return result;
  }

  async clipSegment(args: {
    preparedId: string;
    partNumber: number | string;
    segmentIndex: number;
    startMs: number;
    endMs: number;
    inputPath?: string;
  }): Promise<{ outputPath: string; segmentUrl: string; durationSeconds: number }> {
    this.assertPreparedId(args.preparedId);
    this.assertNumericId(args.partNumber, 'partNumber');
    this.assertNumericId(args.segmentIndex, 'segmentIndex');
    const inputPath = args.inputPath || this.resolvePreparedPath(args.preparedId);
    const start = Math.max(0, Math.floor(args.startMs));
    const end = Math.max(start + 1, Math.floor(args.endMs));
    const dir = this.abs('clips', args.preparedId, `part_${String(args.partNumber).padStart(3, '0')}`);
    fs.mkdirSync(dir, { recursive: true });
    const outputPath = path.join(dir, `seg_${String(args.segmentIndex).padStart(3, '0')}.mp4`);
    const duration = (end - start) / 1000;
    const srcInfo = await this.probe(inputPath);
    const ffArgs = ['-ss', (start / 1000).toString(), '-i', inputPath];
    if (!srcInfo.hasAudio) {
      // 无音轨源片补一条静音 AAC 轨（48k stereo），避免与有音轨片段 concat 失败
      ffArgs.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    }
    ffArgs.push('-t', duration.toString());
    if (!srcInfo.hasAudio) {
      ffArgs.push('-map', '0:v:0', '-map', '1:a:0', '-shortest');
    }
    ffArgs.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', ...this.encodeArgs(), outputPath);
    const res = await runFfmpeg(ffArgs);
    if (!res.success) throw new Error(`裁剪失败: ${summarizeFfmpegError(res.stderr)}`);
    const info = await this.probe(outputPath);
    return {
      outputPath,
      // 追加内容签名做缓存穿透：同路径重裁后前端预览强制刷新
      segmentUrl: `${localMediaUrl('clips', outputPath)}?v=${encodeURIComponent(fileContentSignature(outputPath))}`,
      durationSeconds: info.durationSeconds ?? duration,
    };
  }

  private resolvePreparedPath(preparedId: string): string {
    for (const v of this.preparedCache.values()) {
      if (v.preparedId === preparedId) return v.inputPath;
    }
    const guess = this.abs('prepared', `${preparedId}.mp4`);
    if (fs.existsSync(guess)) return guess;
    throw new Error(`找不到 preparedId=${preparedId} 对应源文件`);
  }

  async extractAudioToWav(inputPath: string): Promise<{ outputPath: string }> {
    const outputPath = this.abs('tmp', `audio_${Date.now()}.wav`);
    const res = await runFfmpeg([
      '-i', inputPath,
      '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'pcm_s16le',
      outputPath,
    ]);
    if (!res.success) throw new Error(`抽音频失败: ${summarizeFfmpegError(res.stderr)}`);
    return { outputPath };
  }

  async compressVideoForUpload(args: {
    inputPath: string;
    width: number;
    height: number;
    fps: number;
    bitrateKbps: number;
  }): Promise<{ outputPath: string }> {
    if (!fs.existsSync(args.inputPath)) throw new Error(`待压缩视频不存在: ${args.inputPath}`);
    const reqW = even(args.width || 640);
    const reqH = even(args.height || 360);
    const reqF = Math.max(1, Math.floor(args.fps || 30));
    const reqB = Math.max(100, Math.floor(args.bitrateKbps || 900));
    // 参数钳制（对齐 view-point）：不超过原片分辨率/fps/码率，探测不到时用请求值兜底
    const src = await this.probe(args.inputPath);
    const W = even(Math.min(reqW, src.width && src.width > 0 ? src.width : reqW));
    const H = even(Math.min(reqH, src.height && src.height > 0 ? src.height : reqH));
    const F = Math.max(1, Math.min(reqF, src.fps && src.fps > 0 ? Math.floor(src.fps) : reqF));
    const b = Math.max(100, Math.min(reqB, src.bitrateKbps && src.bitrateKbps > 0 ? src.bitrateKbps : reqB));
    // 内容寻址缓存（对齐 view-point）：同源文件（path+mtime+size）同参数直接复用
    const st = fs.statSync(args.inputPath);
    const token = createHash('sha1')
      .update(`compress:${args.inputPath}:${st.mtimeMs}:${st.size}:${reqW}x${reqH}:${reqF}:${reqB}`)
      .digest('hex');
    const dir = this.abs('upload-compressed');
    fs.mkdirSync(dir, { recursive: true });
    const outputPath = path.join(dir, `${token}.mp4`);
    if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 1024) {
      return { outputPath };
    }
    const vf = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${F}`;
    const res = await runFfmpeg([
      '-i', args.inputPath,
      '-vf', vf,
      '-c:v', 'libx264', '-preset', 'veryfast',
      '-b:v', `${b}k`, '-maxrate', `${Math.round(b * 1.2)}k`, '-bufsize', `${b * 2}k`,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart',
      outputPath,
    ]);
    if (!res.success) throw new Error(`压缩失败: ${summarizeFfmpegError(res.stderr)}`);
    return { outputPath };
  }

  async changeAudioSpeed(inputPath: string, speed: number, outputPath: string): Promise<void> {
    const s = clamp(speed, 0.5, 2.0);
    if (Math.abs(s - 1) < 0.01) {
      fs.copyFileSync(inputPath, outputPath);
      return;
    }
    const res = await runFfmpeg(['-i', inputPath, '-filter:a', `atempo=${s}`, outputPath]);
    if (!res.success) throw new Error(`变速失败: ${summarizeFfmpegError(res.stderr)}`);
  }

  async mergeSegmentWithVoice(args: {
    preparedId: string;
    partNumber: number | string;
    segmentIndex: number;
    segmentPath: string;
    voicePath: string;
    inputPath: string;
    startMs: number;
  }): Promise<{ outputPath: string; outputUrl: string }> {
    this.assertPreparedId(args.preparedId);
    this.assertNumericId(args.partNumber, 'partNumber');
    this.assertNumericId(args.segmentIndex, 'segmentIndex');
    // 输入文件存在性预检（对齐 view-point）
    if (!fs.existsSync(args.inputPath)) throw new Error(`原始视频不存在: ${args.inputPath}`);
    if (!fs.existsSync(args.voicePath)) throw new Error(`解说音频不存在: ${args.voicePath}`);
    const voiceDur = (await this.getDuration(args.voicePath)).durationSeconds;
    const sourceStartMs = Math.max(0, Math.floor(args.startMs));
    const sourceEndMs = sourceStartMs + Math.floor(voiceDur * 1000) + 80;
    const dir = this.abs('merged', args.preparedId, `part_${String(args.partNumber).padStart(3, '0')}`);
    fs.mkdirSync(dir, { recursive: true });
    const baseName = `seg_${String(args.segmentIndex).padStart(3, '0')}`;
    const clipPath = path.join(dir, `${baseName}_src.mp4`);
    const outputPath = path.join(dir, `${baseName}.mp4`);

    const clipRes = await runFfmpeg([
      '-ss', (sourceStartMs / 1000).toString(),
      '-i', args.inputPath,
      '-t', ((sourceEndMs - sourceStartMs) / 1000).toString(),
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      ...this.encodeArgs(),
      clipPath,
    ]);
    if (!clipRes.success) throw new Error(`重裁失败: ${summarizeFfmpegError(clipRes.stderr)}`);

    const mergeRes = await runFfmpeg([
      '-i', clipPath,
      '-i', args.voicePath,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2',
      '-shortest',
      '-movflags', '+faststart',
      outputPath,
    ]);
    if (!mergeRes.success) throw new Error(`合并失败: ${summarizeFfmpegError(mergeRes.stderr)}`);
    return { outputPath, outputUrl: localMediaUrl('merged', outputPath) };
  }

  /**
   * 字幕切分（对齐 view-point）：
   * 1) 引号归一 + 空白折叠；2) 引号感知的标点断句（引号内不断），段尾标点剔除；
   * 3) 超长句按字数均分多条；含引号的超长句不拆条目，改用 \n 换行展示
   */
  private splitTextToSubtitlePieces(text: string, maxCharsPerPiece = 15): string[] {
    const t = String(text ?? '')
      .replace(/[‘’]/g, '"')
      .replace(/'/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
    if (!t) return [];

    const punctSet = new Set(['，', '。', '！', '？', '；', '、', ',', '.', '!', '?', ';', ':', '：']);
    const pieces: string[] = [];
    let buf = '';
    let inQuote = false;
    for (const ch of t) {
      if (ch === '"') {
        inQuote = !inQuote;
        buf += ch;
        continue;
      }
      buf += ch;
      if (!inQuote && punctSet.has(ch)) {
        const cleaned = buf.trim().replace(/[，。！？；、,.!?;:：]+$/g, '').trim();
        if (cleaned) pieces.push(cleaned);
        buf = '';
      }
    }
    if (buf.trim()) pieces.push(buf.trim());

    // 含成对引号的超长句：不拆成多条，引号内按字数换行
    const wrapLongQuotedPiece = (piece: string): string => {
      const first = piece.indexOf('"');
      if (first === -1) return piece;
      const second = piece.indexOf('"', first + 1);
      if (second === -1) return piece;
      const before = piece.slice(0, first + 1);
      const inside = piece.slice(first + 1, second);
      const after = piece.slice(second);
      const innerChars = Array.from(inside).filter((c) => c.trim() !== '');
      if (innerChars.length <= maxCharsPerPiece) return piece;
      const insideAllChars = Array.from(inside);
      const cutAt = Math.min(maxCharsPerPiece, insideAllChars.length);
      return `${before}${insideAllChars.slice(0, cutAt).join('')}\n${insideAllChars.slice(cutAt).join('')}${after}`;
    };

    const expanded: string[] = [];
    for (const raw of pieces) {
      const chars = Array.from(raw);
      const nonSpaceLen = chars.filter((c) => c.trim() !== '').length;
      const hasQuoted = raw.split('"').length - 1 >= 2;
      if (hasQuoted) {
        expanded.push(wrapLongQuotedPiece(raw));
        continue;
      }
      if (nonSpaceLen <= maxCharsPerPiece) {
        expanded.push(raw);
        continue;
      }
      // 超长无引号句：按字数均分为 k 条
      const k = Math.ceil(nonSpaceLen / maxCharsPerPiece);
      const chunkSize = Math.ceil(chars.length / k);
      for (let i = 0; i < chars.length; i += chunkSize) {
        const part = chars.slice(i, i + chunkSize).join('').trim();
        if (part) expanded.push(part);
      }
    }
    return expanded.filter((x) => x.trim().length > 0);
  }

  private hexToAssBgr(hex: string): string {
    const h = hex.replace('#', '');
    if (h.length !== 6) return '&H00FFFFFF&';
    const r = h.slice(0, 2);
    const g = h.slice(2, 4);
    const b = h.slice(4, 6);
    return `&H00${b}${g}${r}&`.toUpperCase();
  }

  /** 字幕字体族名：复用中文字体探测结果映射为 ASS FontName，避免中文变方块 */
  private resolveSubtitleFontName(): string {
    const p = this.resolveWatermarkFontPath();
    if (!p) return 'Arial';
    const base = path.basename(p).toLowerCase();
    if (base.includes('pingfang')) return 'PingFang SC';
    if (base.includes('stheiti')) return 'STHeiti';
    if (base.includes('arial unicode')) return 'Arial Unicode MS';
    if (base.includes('msyh')) return 'Microsoft YaHei';
    if (base.includes('simhei')) return 'SimHei';
    if (base.includes('noto')) return 'Noto Sans CJK SC';
    if (base.includes('wqy')) return 'WenQuanYi Micro Hei';
    return 'Arial';
  }

  async burnSubtitles(args: {
    preparedId: string;
    partNumber: number | string;
    segmentIndex: number;
    mergedVideoPath: string;
    voiceAudioPath: string;
    text: string;
    marginV?: number;
    fontSize?: number;
    fontColor?: string;
    bold?: boolean;
    outlineEnabled?: boolean;
    outlineSize?: number;
    outlineColor?: string;
  }): Promise<{ outputPath: string; url: string; srtPath: string }> {
    this.assertPreparedId(args.preparedId);
    this.assertNumericId(args.partNumber, 'partNumber');
    this.assertNumericId(args.segmentIndex, 'segmentIndex');
    // 烧录依赖 libass 的 subtitles 滤镜，缺失时快速失败并给出修复指引
    if ((await probeFilterCapability('subtitles')) === false) {
      throw new Error('当前生效的 ffmpeg 缺少 subtitles 滤镜（libass），无法烧录字幕。应用已内置完整版 ffmpeg，若看到此提示说明 FFMPEG_PATH 或系统 PATH 指向了精简版，请移除该覆盖后重启应用。');
    }
    const settings = {
      marginV: clamp(args.marginV ?? 30, 0, 300),
      fontSize: clamp(args.fontSize ?? 28, 8, 200),
      fontColor: this.normalizeHexColor(args.fontColor ?? '#FFFFFF', '#FFFFFF'),
      bold: args.bold ?? false,
      outlineEnabled: args.outlineEnabled ?? true,
      outlineSize: clamp(args.outlineSize ?? 2, 0, 12),
      outlineColor: this.normalizeHexColor(args.outlineColor ?? '#000000', '#000000'),
    };
    const totalSeconds = (await this.getDuration(args.voiceAudioPath)).durationSeconds;
    if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
      throw new Error('无法获取解说音频时长，生成字幕时间轴失败');
    }
    const pieces = this.splitTextToSubtitlePieces(args.text, 15);
    if (!pieces.length) throw new Error('无法生成字幕：台词 text 为空');
    // 时长分配（对齐 view-point）：按非空白字符占比，单条下限 minSeconds=0.5s，最后一条强制对齐总时长
    const minSeconds = 0.5;
    const piecesLens = pieces.map((p) => Array.from(p).filter((ch) => ch.trim() !== '').length);
    const totalChars = piecesLens.reduce((a, b) => a + b, 0) || 1;
    const durationsSec = pieces.map((_, i) =>
      Math.max(0.05, Math.max(minSeconds, totalSeconds * (piecesLens[i] / totalChars))),
    );
    const totalMs = totalSeconds * 1000;
    let cursorMs = 0;
    const cues: Array<{ start: number; end: number; text: string }> = [];
    for (let i = 0; i < pieces.length; i++) {
      const startMs = cursorMs;
      let endMs = cursorMs + durationsSec[i] * 1000;
      if (i === pieces.length - 1) endMs = totalMs;
      if (endMs <= startMs) endMs = startMs + 100;
      cursorMs = endMs;
      cues.push({ start: startMs, end: endMs, text: pieces[i] });
    }
    const toSrtTime = (ms: number) => {
      // 时长是浮点秒换算来的，必须先取整，否则会输出 900.4531875 这种非法毫秒
      const safe = Math.max(0, Math.floor(ms));
      const h = Math.floor(safe / 3600000);
      const m = Math.floor((safe % 3600000) / 60000);
      const s = Math.floor((safe % 60000) / 1000);
      const f = safe % 1000;
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(f).padStart(3, '0')}`;
    };
    // ffmpeg subtitles 滤镜用 \N 表示字幕内换行（引号超长句的换行展示）
    const srt = cues
      .map((c, i) => `${i + 1}\n${toSrtTime(c.start)} --> ${toSrtTime(c.end)}\n${c.text.replace(/\n/g, '\\N')}\n`)
      .join('\n');

    // 哈希纳入文件内容签名（path:mtime:size）：同路径重合成后不会误命中旧字幕缓存（对齐 view-point）
    const mergedVideoSig = fileContentSignature(args.mergedVideoPath);
    const voiceAudioSig = fileContentSignature(args.voiceAudioPath);
    const hash = createHash('sha1')
      .update(
        [
          `mv:${mergedVideoSig}`,
          `va:${voiceAudioSig}`,
          `srt:${srt}`,
          `min:${minSeconds}`,
          `${settings.marginV},${settings.fontSize},${settings.fontColor},${settings.bold},${settings.outlineEnabled},${settings.outlineSize},${settings.outlineColor}`,
        ].join('::'),
      )
      .digest('hex')
      .slice(0, 8);

    const dir = this.abs('merged', args.preparedId, `part_${String(args.partNumber).padStart(3, '0')}`);
    fs.mkdirSync(dir, { recursive: true });
    const srtPath = path.join(dir, `seg_${String(args.segmentIndex).padStart(3, '0')}_subtitled_${hash}.srt`);
    const outputPath = path.join(dir, `seg_${String(args.segmentIndex).padStart(3, '0')}_subtitled_${hash}.mp4`);
    if (fs.existsSync(outputPath)) {
      return { outputPath, url: localMediaUrl('subtitled', outputPath), srtPath };
    }
    fs.writeFileSync(srtPath, srt, 'utf8');

    const probe = await this.probe(args.mergedVideoPath);
    const playResX = probe.width || 1080;
    const playResY = probe.height || 1920;
    const forceStyle = [
      `PlayResX=${playResX}`,
      `PlayResY=${playResY}`,
      `FontName=${this.resolveSubtitleFontName()}`,
      `FontSize=${Math.round(settings.fontSize * 1.5)}`,
      `PrimaryColour=${this.hexToAssBgr(settings.fontColor)}`,
      `OutlineColour=${this.hexToAssBgr(settings.outlineColor)}`,
      `Outline=${settings.outlineEnabled ? settings.outlineSize : 0}`,
      `Bold=${settings.bold ? 1 : 0}`,
      `BorderStyle=1`,
      `Shadow=0`,
      `Alignment=2`,
      `MarginV=${settings.marginV}`,
    ].join(',');

    const escapedSrt = srtPath.replace(/\\/g, '/').replace(/:/g, '\\:');
    const escapedStyle = forceStyle.replace(/'/g, "\\'");
    const res = await runFfmpeg([
      '-i', args.mergedVideoPath,
      '-vf', `subtitles='${escapedSrt}':force_style='${escapedStyle}'`,
      '-c:a', 'copy',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-movflags', '+faststart',
      outputPath,
    ]);
    if (!res.success) throw new Error(`烧录字幕失败: ${summarizeFfmpegError(res.stderr)}`);
    return { outputPath, url: localMediaUrl('subtitled', outputPath), srtPath };
  }

  async concatVideos(paths: string[], outputPath: string, signal?: AbortSignal): Promise<void> {
    if (!paths.length) throw new Error('没有可拼接的片段');
    const listPath = path.join(path.dirname(outputPath), `concat_${Date.now()}.txt`);
    const list = paths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
    fs.writeFileSync(listPath, list, 'utf8');
    try {
      const res = await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', outputPath], signal);
      if (res.success) return;
      if (signal?.aborted) throw new Error('cancelled');
      // 流拷贝失败（片段参数不一致等）时回退到滤镜重编码拼接
      const inputs = paths.flatMap((p) => ['-i', p]);
      const filter =
        paths.map((_, i) => `[${i}:v:0][${i}:a:0]`).join('') +
        `concat=n=${paths.length}:v=1:a=1[v][a]`;
      const re = await runFfmpeg(
        [...inputs, '-filter_complex', filter, '-map', '[v]', '-map', '[a]', ...this.encodeArgs(), outputPath],
        signal,
      );
      if (!re.success) throw new Error(`拼接失败: ${summarizeFfmpegError(re.stderr)}`);
    } finally {
      try {
        fs.unlinkSync(listPath);
      } catch {
        /* ignore */
      }
    }
  }

  async cropToAspectRatio(inputPath: string, outputPath: string, ratio: string, signal?: AbortSignal): Promise<void> {
    const map: Record<string, [number, number]> = {
      '16:9': [1920, 1080],
      '4:3': [1440, 1080],
      '9:16': [1080, 1920],
      '3:4': [1080, 1440],
    };
    const target = map[ratio];
    if (!target) {
      fs.copyFileSync(inputPath, outputPath);
      return;
    }
    const [tw, th] = target;
    const dstRatio = tw / th;
    const info = await this.probe(inputPath);
    if (!info.width || !info.height) {
      fs.copyFileSync(inputPath, outputPath);
      return;
    }
    const srcRatio = info.width / info.height;
    let outW = even(info.width);
    let outH = even(info.height);
    let x = 0;
    let y = 0;
    if (srcRatio > dstRatio) {
      outH = even(info.height);
      outW = even(Math.min(info.width, Math.floor(outH * dstRatio)));
      x = even(Math.floor((info.width - outW) / 2));
    } else if (srcRatio < dstRatio) {
      outW = even(info.width);
      outH = even(Math.min(info.height, Math.floor(outW / dstRatio)));
      y = even(Math.floor((info.height - outH) / 2));
    } else {
      fs.copyFileSync(inputPath, outputPath);
      return;
    }
    const res = await runFfmpeg([
      '-i', inputPath,
      '-vf', `crop=${outW}:${outH}:${x}:${y}`,
      '-c:a', 'copy',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      outputPath,
    ], signal);
    if (!res.success) throw new Error(`画幅裁切失败: ${summarizeFfmpegError(res.stderr)}`);
  }

  async adjustVolume(inputPath: string, outputPath: string, volume: number, signal?: AbortSignal): Promise<void> {
    const v = clamp(volume, 0, 2);
    const res = await runFfmpeg([
      '-i', inputPath,
      '-c:v', 'copy',
      '-filter:a', `volume=${v}`,
      '-c:a', 'aac', '-ar', '48000', '-ac', '2',
      outputPath,
    ], signal);
    if (!res.success) throw new Error(`音量调节失败: ${summarizeFfmpegError(res.stderr)}`);
  }

  async mixBackgroundMusic(args: {
    videoPath: string;
    bgmPath: string;
    bgmVolume: number;
    outputPath: string;
  }, signal?: AbortSignal): Promise<void> {
    const vol = clamp(args.bgmVolume, 0, 1);
    const [mainInfo, bgmInfo] = await Promise.all([this.probe(args.videoPath), this.probe(args.bgmPath)]);
    const mainDur = mainInfo.durationSeconds;
    // 与主视频时长对齐，避免 apad 多出静音尾
    const T = Math.max(0.1, mainDur ?? 0);
    const fade = 1.2;
    // 循环渐强周期取 BGM 真实时长（对齐 view-point）：每轮循环开头 fade 秒线性渐强；
    // 短于 fade 的 BGM 兜底抬到 fade+0.1，探测失败退回固定 8s
    const bgmDur = bgmInfo.durationSeconds;
    const cycle = bgmDur != null && Number.isFinite(bgmDur) && bgmDur > 0 ? Math.max(fade + 0.1, bgmDur) : 8;
    const expr = `${vol.toFixed(3)}*if(lt(mod(t,${cycle.toFixed(2)}),${fade.toFixed(2)}),mod(t,${cycle.toFixed(2)})/${fade.toFixed(2)},1)`.replace(
      /,/g,
      '\\,',
    );
    const mainHasAudio = mainInfo.hasAudio;
    // 主片无音轨时仅以 BGM 链作为输出音频（输出 -t 已截到主片时长），避免硬引用 [0:a] 报错
    const filter = mainHasAudio
      ? `[1:a]asetpts=N/SR/TB,volume='${expr}'[bgm];` +
        `[0:a][bgm]amix=inputs=2:duration=first:dropout_transition=0,apad=whole_dur=${T.toFixed(3)}[aout]`
      : `[1:a]asetpts=N/SR/TB,volume='${expr}',atrim=duration=${T.toFixed(3)}[aout]`;
    const res = await runFfmpeg([
      '-i', args.videoPath,
      '-stream_loop', '-1',
      '-i', args.bgmPath,
      '-filter_complex', filter,
      '-map', '0:v:0', '-map', '[aout]',
      '-c:v', 'copy',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2',
      '-t', T.toFixed(3),
      args.outputPath,
    ], signal);
    if (!res.success) throw new Error(`BGM 混音失败: ${summarizeFfmpegError(res.stderr)}`);
  }

  resolveWatermarkFontPath(): string | null {
    const candidates: string[] = [];
    if (process.platform === 'darwin') {
      candidates.push(
        '/System/Library/Fonts/PingFang.ttc',
        '/System/Library/Fonts/STHeiti Light.ttc',
        '/Library/Fonts/Arial Unicode.ttf',
      );
    } else if (process.platform === 'win32') {
      candidates.push('C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf');
    } else {
      candidates.push(
        '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
      );
    }
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  async applyMovingWatermark(args: {
    inputPath: string;
    outputPath: string;
    text: string;
    opacity: number;
    fontSize: number;
  }, signal?: AbortSignal): Promise<void> {
    const opa = clamp(args.opacity, 0.06, 0.55);
    const fontSize = clamp(args.fontSize, 12, 96);
    const font = this.resolveWatermarkFontPath();
    if (!font) {
      fs.copyFileSync(args.inputPath, args.outputPath);
      return;
    }
    // 水印文字依赖 libfreetype 的 drawtext 滤镜，缺失时快速失败并给出修复指引
    if ((await probeFilterCapability('drawtext')) === false) {
      throw new Error('当前生效的 ffmpeg 缺少 drawtext 滤镜（libfreetype），无法添加水印文字。应用已内置完整版 ffmpeg，若看到此提示说明 FFMPEG_PATH 或系统 PATH 指向了精简版，请移除该覆盖后重启应用。');
    }
    const tmpDir = this.abs('tmp');
    const txtPath = path.join(tmpDir, `wm_${Date.now()}.txt`);
    // textfile 写入前清洗控制字符并截断，避免 drawtext 解析异常（对齐 view-point）
    const sanitized = String(args.text).replace(/[\u0000-\u001F]/g, '').slice(0, 200);
    fs.writeFileSync(txtPath, sanitized, 'utf8');
    // 16s 四边轮换：上下边水平游走，左右边垂直游走；停靠轴叠加 sin 抖动、游走轴用 mod+sin/cos 保持持续位移（表达式逐字对齐 view-point）
    const xRaw =
      'if(lt(mod(t,16),4),0.04*w+mod(t*100,w*0.92-tw)+sin(t*4.2)*w*0.02,' +
      'if(lt(mod(t,16),8),0.04*w+mod(t*100,w*0.92-tw)+sin(t*4.2)*w*0.02,' +
      'if(lt(mod(t,16),12),0.04*w+sin(t*2.7)*w*0.02,w-tw-w*0.04+sin(t*2.7)*w*0.02)))';
    const yRaw =
      'if(lt(mod(t,16),4),0.05*h+sin(t*3.1)*h*0.022,' +
      'if(lt(mod(t,16),8),h-th-0.05*h+sin(t*3.1)*h*0.022,' +
      'if(lt(mod(t,16),12),0.05*h+mod(t*90,h*0.9-th)+cos(t*2.7)*h*0.015,0.05*h+mod(t*90,h*0.9-th)+cos(t*2.7)*h*0.015)))';
    const xExpr = xRaw.replace(/,/g, '\\,');
    const yExpr = yRaw.replace(/,/g, '\\,');
    const fontEsc = font.replace(/\\/g, '/').replace(/:/g, '\\:');
    const txtEsc = txtPath.replace(/\\/g, '/').replace(/:/g, '\\:');
    const vf = `drawtext=fontfile='${fontEsc}':textfile='${txtEsc}':fontsize=${fontSize}:fontcolor=white@${opa.toFixed(2)}:x='${xExpr}':y='${yExpr}':shadowcolor=black@0.42:shadowx=1:shadowy=1`;
    const res = await runFfmpeg([
      '-i', args.inputPath,
      '-vf', vf,
      '-c:a', 'copy',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      args.outputPath,
    ], signal);
    try {
      fs.unlinkSync(txtPath);
    } catch {
      /* ignore */
    }
    if (!res.success) throw new Error(`水印失败: ${summarizeFfmpegError(res.stderr)}`);
  }

  async transcodeBitrate(inputPath: string, outputPath: string, bitrateKbps: number, signal?: AbortSignal): Promise<void> {
    const b = clamp(Math.floor(bitrateKbps), 100, 100000) || 3000;
    const res = await runFfmpeg([
      '-i', inputPath,
      '-c:v', 'libx264', '-preset', 'veryfast',
      '-b:v', `${b}k`, '-maxrate', `${Math.round(b * 1.2)}k`, '-bufsize', `${b * 2}k`,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart',
      outputPath,
    ], signal);
    if (!res.success) throw new Error(`码率转码失败: ${summarizeFfmpegError(res.stderr)}`);
  }

  /** arnndn 人声分离模型路径：打包 resources → 编译产物旁 vendor → cwd 兜底（对齐 view-point） */
  private resolveArnndnModelPath(): string | null {
    const candidates = [
      ...(process.resourcesPath ? [path.join(process.resourcesPath, 'rnnoise-models', 'bd.rnnn')] : []),
      // 开发态：dist/../vendor/rnnoise-models（即 apps/desktop/vendor/rnnoise-models）
      path.join(moduleDir, '..', 'vendor', 'rnnoise-models', 'bd.rnnn'),
      // 兜底：运行目录就是 apps/desktop 时允许从 cwd/vendor 读取
      path.join(process.cwd(), 'vendor', 'rnnoise-models', 'bd.rnnn'),
    ];
    for (const p of candidates) {
      if (p && fs.existsSync(p)) return p;
    }
    return null;
  }

  /** 校验 arnndn 模型文件：体积下限 + 内容头检查，防止把 404 HTML 当模型（移植自 view-point） */
  private validateArnndnModelFile(modelPath: string): { ok: true } | { ok: false; reason: string } {
    try {
      if (!fs.existsSync(modelPath)) return { ok: false, reason: `未找到 arnndn 模型文件：${modelPath}` };
      const stat = fs.statSync(modelPath);
      if (!stat || stat.size < 1024) {
        return { ok: false, reason: `arnndn 模型文件异常（体积过小，当前 ${stat?.size ?? 0} bytes）：${modelPath}` };
      }
      const fd = fs.openSync(modelPath, 'r');
      const buf = Buffer.alloc(32);
      fs.readSync(fd, buf, 0, 32, 0);
      fs.closeSync(fd);
      const head = buf.toString('utf8').trim().toLowerCase();
      if (head.includes('404: not found') || head.startsWith('<!doctype html') || head.startsWith('<html')) {
        return { ok: false, reason: `arnndn 模型文件内容无效（疑似下载到了错误页面）：${modelPath}` };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: String(e instanceof Error ? e.message : e) };
    }
  }

  /** FFmpeg arnndn 人声分离；模型缺失/校验失败/执行失败均抛出明确错误，不静默降级 */
  async extractVocalsFfmpeg(
    inputPath: string,
    mix: number,
    signal?: AbortSignal,
  ): Promise<{ outputPath: string; usedModel: boolean }> {
    const tmp = this.abs('tmp', `vocals_${Date.now()}.wav`);
    const extract = await runFfmpeg([
      '-i', inputPath,
      '-vn', '-ac', '2', '-ar', '44100',
      '-c:a', 'pcm_s16le',
      tmp,
    ], signal);
    if (!extract.success) throw new Error(`抽取人声轨失败: ${summarizeFfmpegError(extract.stderr)}`);
    const model = this.resolveArnndnModelPath();
    if (!model) {
      throw new Error('未找到 arnndn 人声分离模型（rnnoise-models/bd.rnnn），无法进行人声分离。请将模型文件放入应用 resources/rnnoise-models 或 apps/desktop/vendor/rnnoise-models 目录后重试。');
    }
    const check = this.validateArnndnModelFile(model);
    if (!check.ok) throw new Error(check.reason);
    const out = this.abs('tmp', `vocals_m_${Date.now()}.wav`);
    const m = clamp(mix, 0, 1).toFixed(2);
    const modelEsc = model.replace(/\\/g, '/').replace(/'/g, "\\'");
    const res = await runFfmpeg([
      '-i', tmp,
      '-af', `arnndn=m='${modelEsc}':mix=${m}`,
      '-ac', '2', '-ar', '44100',
      '-c:a', 'pcm_s16le',
      out,
    ], signal);
    if (!res.success || !fs.existsSync(out) || fs.statSync(out).size < 2048) {
      throw new Error(`人声分离失败（arnndn）: ${summarizeFfmpegError(res.stderr)}`);
    }
    return { outputPath: out, usedModel: true };
  }

  async previewVocalIsolation(args: {
    inputVideoPath: string;
    vocalIsolationMix: number;
  }): Promise<{ previewUrl: string }> {
    const { outputPath } = await this.extractVocalsFfmpeg(args.inputVideoPath, args.vocalIsolationMix);
    return { previewUrl: localMediaUrl('voice', outputPath) };
  }

  async composePartVideo(args: {
    preparedId: string;
    partNumber: number | string;
    segments: Array<{ videoPath: string; type: 'commentary' | 'original_clip'; removeBackgroundAudio?: boolean }>;
    backgroundMusicPath?: string;
    backgroundMusicVolume?: number;
    originalClipVolume?: number;
    vocalIsolationMix?: number;
    watermarkText?: string;
    watermarkOpacity?: number;
    watermarkFontSize?: number;
    forcedAspectRatio?: string;
    videoBitrateKbps?: number;
  }): Promise<{ outputPath: string; finalUrl: string }> {
    this.assertPreparedId(args.preparedId);
    this.assertNumericId(args.partNumber, 'partNumber');
    // 输入片段存在性预检（对齐 view-point）：列出缺失序号，避免跑到一半才失败
    const missingIdx: number[] = [];
    for (let i = 0; i < args.segments.length; i++) {
      const p = String(args.segments[i]?.videoPath ?? '').trim();
      if (!p || !fs.existsSync(p)) missingIdx.push(i + 1);
    }
    if (missingIdx.length > 0) {
      throw new Error(
        `成片合成失败：第 ${missingIdx.join('、')} 个片段对应的视频文件不存在（可能已被移动或删除）。请回到前面步骤重新生成该片段后再合成。`,
      );
    }
    // 单例任务：并发触发直接拒绝，避免进度/取消状态互相践踏
    if (this.composeAbort) throw new Error('已有成片合成任务进行中，请先取消或等待完成');
    const controller = new AbortController();
    this.composeAbort = controller;
    const signal = controller.signal;
    this.setProgress({
      active: true,
      status: 'running',
      step: '预处理',
      processed: 0,
      total: args.segments.length,
      partNumber: Number(args.partNumber) || 1,
      ratio: 0.05,
    });

    const tmpRoot = this.abs('tmp', `compose_${Date.now()}`);
    fs.mkdirSync(tmpRoot, { recursive: true });
    const throwIfAborted = () => {
      if (signal.aborted) throw new Error('cancelled');
    };
    try {
      // 预处理并发化（对齐 view-point，并发 ≤4，带 abort 检查）
      const prepared: string[] = new Array(args.segments.length);
      let preprocessDone = 0;
      await runWithConcurrency(args.segments, 4, async (seg, i) => {
        throwIfAborted();
        let p = seg.videoPath;
        if (
          args.backgroundMusicPath &&
          seg.type === 'original_clip' &&
          seg.removeBackgroundAudio
        ) {
          const { outputPath: vocals } = await this.extractVocalsFfmpeg(
            p,
            args.vocalIsolationMix ?? 0.35,
            signal,
          );
          const replaced = path.join(tmpRoot, `iso_${i}.mp4`);
          const merge = await runFfmpeg([
            '-i', p, '-i', vocals,
            '-map', '0:v:0', '-map', '1:a:0',
            '-c:v', 'copy', '-c:a', 'aac', '-ar', '48000', '-ac', '2',
            '-shortest', replaced,
          ], signal);
          // 人声回写合并失败直接中止，不再静默用原片
          if (!merge.success) {
            throw new Error(`人声回写合并失败（第 ${i + 1} 个片段）: ${summarizeFfmpegError(merge.stderr)}`);
          }
          p = replaced;
          try {
            fs.unlinkSync(vocals);
          } catch {
            /* ignore */
          }
        }
        if (seg.type === 'original_clip' && args.originalClipVolume != null && Math.abs(args.originalClipVolume - 1) > 0.01) {
          const volPath = path.join(tmpRoot, `vol_${i}.mp4`);
          await this.adjustVolume(p, volPath, args.originalClipVolume, signal);
          if (fs.existsSync(volPath)) p = volPath;
        }
        prepared[i] = p;
        preprocessDone += 1;
        this.setProgress({
          step: '预处理片段',
          processed: preprocessDone,
          ratio: 0.05 + (preprocessDone / args.segments.length) * 0.35,
        });
      });

      // 强制画幅（并发化，对齐 view-point）
      let ratioApplied = prepared;
      if (args.forcedAspectRatio && args.forcedAspectRatio !== 'source') {
        throwIfAborted();
        this.setProgress({ step: '强制画幅', ratio: 0.5 });
        const cropped: string[] = new Array(prepared.length);
        const forcedAspectRatio = args.forcedAspectRatio;
        await runWithConcurrency(prepared, 4, async (src, i) => {
          throwIfAborted();
          const out = path.join(tmpRoot, `ratio_${i}.mp4`);
          await this.cropToAspectRatio(src, out, forcedAspectRatio, signal);
          cropped[i] = fs.existsSync(out) ? out : src;
        });
        ratioApplied = cropped;
      }

      throwIfAborted();
      this.setProgress({ step: '拼接', ratio: 0.65 });
      const concatPath = path.join(tmpRoot, 'concat.mp4');
      await this.concatVideos(ratioApplied, concatPath, signal);

      let current = concatPath;
      if (args.backgroundMusicPath) {
        throwIfAborted();
        this.setProgress({ step: '混入背景音乐', ratio: 0.75 });
        const bgmOut = path.join(tmpRoot, 'bgm.mp4');
        await this.mixBackgroundMusic({
          videoPath: current,
          bgmPath: args.backgroundMusicPath,
          bgmVolume: args.backgroundMusicVolume ?? 0.6,
          outputPath: bgmOut,
        }, signal);
        current = bgmOut;
      }
      if (args.watermarkText && args.watermarkText.trim()) {
        throwIfAborted();
        this.setProgress({ step: '水印', ratio: 0.85 });
        const wmOut = path.join(tmpRoot, 'wm.mp4');
        await this.applyMovingWatermark({
          inputPath: current,
          outputPath: wmOut,
          text: args.watermarkText.trim(),
          opacity: args.watermarkOpacity ?? 0.2,
          fontSize: args.watermarkFontSize ?? 26,
        }, signal);
        current = wmOut;
      }

      throwIfAborted();
      this.setProgress({ step: '码率转码', ratio: 0.92 });
      const dir = this.abs('final', args.preparedId);
      fs.mkdirSync(dir, { recursive: true });
      const outputPath = path.join(dir, `part_${String(args.partNumber).padStart(3, '0')}.mp4`);
      await this.transcodeBitrate(current, outputPath, args.videoBitrateKbps ?? 3000, signal);
      throwIfAborted();

      this.setProgress({ active: false, status: 'done', ratio: 1, step: '完成' });
      return { outputPath, finalUrl: localMediaUrl('final', outputPath) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setProgress({
        active: false,
        status: signal.aborted || msg.includes('cancel') ? 'cancelled' : 'error',
        detail: msg,
      });
      throw err;
    } finally {
      if (this.composeAbort === controller) this.composeAbort = null;
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private normalizeHexColor(c: string, fallback: string): string {
    const h = String(c || '').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(h)) return h.toUpperCase();
    if (/^#[0-9a-fA-F]{3}$/.test(h)) {
      return `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`.toUpperCase();
    }
    return fallback;
  }

  /** 允许的自定义字体目录（由 IPC 层注入），fontFamily 仅接受目录内字体文件 */
  setFontDirs(dirs: string[]): void {
    this.fontDirs = dirs.map((d) => path.resolve(d));
  }

  private isAllowedFontPath(p: string): boolean {
    if (!p || typeof p !== 'string') return false;
    const abs = path.resolve(p);
    if (!/\.(ttf|otf|ttc)$/i.test(abs)) return false;
    if (!fs.existsSync(abs)) return false;
    return this.fontDirs.some((d) => abs === d || abs.startsWith(d + path.sep));
  }

  private singleLine(text: string): string {
    return String(text || '')
      .replace(/\s+/g, ' ')
      // 剥除控制字符，避免注入 drawtext/ASS 导致解析异常（对齐 view-point）
      .replace(/[\u0000-\u001F]/g, '')
      .trim()
      .slice(0, 200);
  }

  async composeCoverVideo(args: {
    inputPath: string;
    coverImagePath?: string;
    coverDurationSec?: number;
    forcePortrait?: boolean;
    videoBitrateKbps?: number;
    texts: Array<{
      text: string;
      fontSize?: number;
      color?: string;
      outlineColor?: string;
      outlineWidth?: number;
      bold?: boolean;
      xPercent?: number;
      yPercent?: number;
      fontFamily?: string;
    }>;
  }): Promise<{ outputPath: string; finalUrl: string }> {
    const forcePortrait = args.forcePortrait !== false;
    const bitrate = clamp(Math.floor(args.videoBitrateKbps || 3000), 100, 100000);
    // 输入文件存在性预检（对齐 view-point）
    if (!args.inputPath || !fs.existsSync(args.inputPath)) throw new Error('输入视频不存在');
    if (args.coverImagePath && !fs.existsSync(args.coverImagePath)) throw new Error('封面图片不存在');
    const hasCover = Boolean(args.coverImagePath);
    const outputPath = this.abs('step6', `${createHash('sha1').update(args.inputPath + Date.now()).digest('hex').slice(0, 12)}.mp4`);
    const font = this.resolveWatermarkFontPath();
    if (!font) throw new Error('未找到可用中文字体');
    // 封面文字依赖 libfreetype 的 drawtext 滤镜，仅在确实配置了文字时要求该能力
    const hasCoverText = args.texts.some((t) => this.singleLine(t.text).length > 0);
    if (hasCoverText && (await probeFilterCapability('drawtext')) === false) {
      throw new Error('当前生效的 ffmpeg 缺少 drawtext 滤镜（libfreetype），无法合成封面文字。应用已内置完整版 ffmpeg，若看到此提示说明 FFMPEG_PATH 或系统 PATH 指向了精简版，请移除该覆盖后重启应用。');
    }

    const info = await this.probe(args.inputPath);
    const inputs: string[] = ['-i', args.inputPath];
    let canvasChain = forcePortrait
      ? `[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setpts=PTS-STARTPTS[v0]`
      : `[0:v]scale=trunc(iw/2)*2:trunc(ih/2)*2,setpts=PTS-STARTPTS[v0]`;

    let last = 'v0';
    let inputIdx = 1;
    if (hasCover) {
      inputs.push('-loop', '1', '-i', args.coverImagePath as string);
      const dur = clamp(args.coverDurationSec ?? 0, 0, 10);
      const enable = dur > 0 ? `between(t,0,${dur})` : `eq(n,0)`;
      const cw = forcePortrait ? 1080 : info.width || 1080;
      const ch = forcePortrait ? 1920 : info.height || 1920;
      canvasChain += `;[${inputIdx}:v]scale=${cw}:${ch}:force_original_aspect_ratio=increase,crop=${cw}:${ch}[cover];[${last}][cover]overlay=0:0:enable='${enable}'[vcover]`;
      last = 'vcover';
      inputIdx += 1;
    }

    let chain = canvasChain;
    let n = 0;
    for (const t of args.texts) {
      const text = this.singleLine(t.text);
      if (!text) continue;
      const fontSize = clamp(t.fontSize ?? 42, 12, 180);
      const outlineWidth = clamp(t.outlineWidth ?? 0, 0, 12);
      const color = this.normalizeHexColor(t.color || '#FFFFFF', '#FFFFFF');
      const outlineColor = this.normalizeHexColor(t.outlineColor || '#000000', '#000000');
      const xp = clamp(t.xPercent ?? 50, 0, 100) / 100;
      const yp = clamp(t.yPercent ?? 50, 0, 100) / 100;
      const escaped = text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:');
      const fontFile =
        t.fontFamily && this.isAllowedFontPath(t.fontFamily) ? path.resolve(t.fontFamily) : font;
      const fontEsc = fontFile.replace(/\\/g, '/').replace(/:/g, '\\:');
      const xExpr = `((w-text_w-${outlineWidth * 2})*${xp.toFixed(4)}+${outlineWidth})`;
      const yExpr = `((h-text_h-${outlineWidth * 2})*${yp.toFixed(4)}+${outlineWidth})`;
      const shadow = t.bold ? ':shadowcolor=black@0.6:shadowx=1:shadowy=1' : '';
      // enable='gte(n,1)' 仅在存在封面图时添加：第 0 帧只叠封面；无封面时第 0 帧就要有文字（对齐 view-point）
      const enablePart = hasCover ? `:enable='gte(n\\,1)'` : '';
      const dt = `drawtext=fontfile='${fontEsc}':text='${escaped}':fontsize=${fontSize}:fontcolor=${color}:x=${xExpr}:y=${yExpr}:borderw=${outlineWidth}:bordercolor=${outlineColor}${shadow}${enablePart}`;
      chain += `;[${last}]${dt}[t${n}]`;
      last = `t${n}`;
      // 仿真加粗（对齐 view-point）：无独立 Bold 字体文件时以 x+1 偏移再画一遍（不再叠加 shadow）
      if (t.bold) {
        const dtBold = `drawtext=fontfile='${fontEsc}':text='${escaped}':fontsize=${fontSize}:fontcolor=${color}:x=(${xExpr})+1:y=${yExpr}:borderw=${outlineWidth}:bordercolor=${outlineColor}${enablePart}`;
        chain += `;[${last}]${dtBold}[t${n}_b]`;
        last = `t${n}_b`;
      }
      n += 1;
    }

    const ffArgs = [...inputs];
    if (hasCover) {
      // cover loop may extend duration; use -shortest with main audio
      ffArgs.push(
        '-filter_complex', chain,
        '-map', `[${last}]`, '-map', '0:a?',
        '-c:v', 'libx264', '-preset', 'veryfast',
        '-b:v', `${bitrate}k`, '-maxrate', `${Math.round(bitrate * 1.2)}k`, '-bufsize', `${bitrate * 2}k`,
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ar', '48000', '-ac', '2',
        '-shortest',
        '-movflags', '+faststart',
        outputPath,
      );
    } else {
      ffArgs.push(
        '-filter_complex', chain,
        '-map', `[${last}]`, '-map', '0:a?',
        '-c:v', 'libx264', '-preset', 'veryfast',
        '-b:v', `${bitrate}k`, '-maxrate', `${Math.round(bitrate * 1.2)}k`, '-bufsize', `${bitrate * 2}k`,
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ar', '48000', '-ac', '2',
        '-movflags', '+faststart',
        outputPath,
      );
    }
    const res = await runFfmpeg(ffArgs);
    if (!res.success) throw new Error(`封面合成失败: ${summarizeFfmpegError(res.stderr)}`);
    return { outputPath, finalUrl: localMediaUrl('step6', outputPath) };
  }

  async composeAdVideo(args: {
    inputPath: string;
    adVideoPath: string;
    adAudioPath: string;
    insertionTimeSec: number;
    videoBitrateKbps?: number;
  }): Promise<{ outputPath: string; finalUrl: string }> {
    // 输入文件存在性预检（对齐 view-point）
    if (!args.inputPath || !fs.existsSync(args.inputPath)) throw new Error('输入视频不存在');
    if (!args.adVideoPath || !fs.existsSync(args.adVideoPath)) throw new Error('广告视频不存在，请先准备对应素材');
    if (!args.adAudioPath || !fs.existsSync(args.adAudioPath)) throw new Error('广告朗读音频不存在，请先合成广告音频');
    const mainDur = (await this.getDuration(args.inputPath)).durationSeconds;
    const adAudioDur = Math.max(0.1, (await this.getDuration(args.adAudioPath)).durationSeconds);
    const insertion = clamp(args.insertionTimeSec, 0, Math.max(0, mainDur - 0.05));
    const bitrate = clamp(Math.floor(args.videoBitrateKbps || 3000), 100, 100000);
    const mainHasAudio = (await this.probe(args.inputPath)).hasAudio;

    const dir = this.abs('step7');
    fs.mkdirSync(dir, { recursive: true });
    const outputPath = path.join(dir, `${createHash('sha1').update(args.inputPath + Date.now()).digest('hex').slice(0, 12)}.mp4`);

    const videoChains = [
      `[0:v]trim=0:${insertion.toFixed(3)},setpts=PTS-STARTPTS[v_pre]`,
      `[0:v]trim=start=${insertion.toFixed(3)},setpts=PTS-STARTPTS[v_post]`,
      `[0:v]trim=start=${insertion.toFixed(3)}:end=${(insertion + 0.04).toFixed(3)},setpts=PTS-STARTPTS[v_freeze_src]`,
      `[v_freeze_src]tpad=stop_mode=clone:stop_duration=${adAudioDur.toFixed(3)}[v_bg]`,
      `[1:v]setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${adAudioDur.toFixed(3)},trim=duration=${adAudioDur.toFixed(3)}[v_ad]`,
      `[v_bg][v_ad]overlay=(W-w)/2:(H-h)/2:shortest=1[v_mid]`,
      `[v_pre][v_mid][v_post]concat=n=3:v=1:a=0[v_out]`,
    ];
    // 主片无音轨时仅以广告音频作为输出音频，避免硬引用 [0:a] 报错
    const audioChains = mainHasAudio
      ? [
          `[0:a]atrim=0:${insertion.toFixed(3)},asetpts=PTS-STARTPTS[a_pre]`,
          `[0:a]atrim=start=${insertion.toFixed(3)},asetpts=PTS-STARTPTS[a_post]`,
          `[2:a]atrim=duration=${adAudioDur.toFixed(3)},asetpts=PTS-STARTPTS[a_ad]`,
          `[a_pre][a_ad][a_post]concat=n=3:v=0:a=1[a_out]`,
        ]
      : [`[2:a]atrim=duration=${adAudioDur.toFixed(3)},asetpts=PTS-STARTPTS[a_out]`];
    const filter = [...videoChains, ...audioChains].join(';');

    // 一次编码直接按目标码率输出，避免先整片编码再二次转码
    const res = await runFfmpeg([
      '-i', args.inputPath,
      '-i', args.adVideoPath,
      '-i', args.adAudioPath,
      '-filter_complex', filter,
      '-map', '[v_out]', '-map', '[a_out]',
      '-c:v', 'libx264', '-preset', 'veryfast',
      '-b:v', `${bitrate}k`, '-maxrate', `${Math.round(bitrate * 1.2)}k`, '-bufsize', `${bitrate * 2}k`,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart',
      outputPath,
    ]);
    if (!res.success) {
      try {
        fs.unlinkSync(outputPath);
      } catch {
        /* ignore */
      }
      throw new Error(`广告合成失败: ${summarizeFfmpegError(res.stderr)}`);
    }
    return { outputPath, finalUrl: localMediaUrl('step7', outputPath) };
  }

  /** Step1 中间产物文件名：仅字母数字下划线点横线，禁止路径分隔符与 .. */
  private assertStep1ArtifactName(name: string): void {
    const n = String(name || '');
    if (!/^[\w.-]{1,64}$/.test(n) || n === '.' || n === '..' || n.includes('/') || n.includes('\\')) {
      throw new Error('非法产物文件名');
    }
  }

  private step1ArtifactDir(preparedId: string): string {
    this.assertPreparedId(preparedId);
    return this.abs('cache', preparedId, 'step1');
  }

  /** 写入 Step1 中间产物（UTF-8 文本），父目录递归创建 */
  writeStep1Artifact(args: { preparedId: string; name: string; content: string }): { path: string } {
    const dir = this.step1ArtifactDir(args.preparedId);
    this.assertStep1ArtifactName(args.name);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, args.name);
    fs.writeFileSync(filePath, String(args.content ?? ''), 'utf8');
    return { path: filePath };
  }

  /** 列出 Step1 中间产物，按 mtime 升序；目录不存在返回空数组 */
  listStep1Artifacts(args: { preparedId: string }): {
    items: Array<{ name: string; path: string; size: number; mtimeMs: number }>;
  } {
    const dir = this.step1ArtifactDir(args.preparedId);
    if (!fs.existsSync(dir)) return { items: [] };
    const items: Array<{ name: string; path: string; size: number; mtimeMs: number }> = [];
    for (const name of fs.readdirSync(dir)) {
      const filePath = path.join(dir, name);
      try {
        const st = fs.statSync(filePath);
        if (!st.isFile()) continue;
        items.push({ name, path: filePath, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        /* ignore */
      }
    }
    items.sort((a, b) => a.mtimeMs - b.mtimeMs);
    return { items };
  }

  /** 读取 Step1 中间产物（UTF-8 文本）；文件不存在抛错 */
  readStep1Artifact(args: { preparedId: string; name: string }): { content: string } {
    const dir = this.step1ArtifactDir(args.preparedId);
    this.assertStep1ArtifactName(args.name);
    const filePath = path.join(dir, args.name);
    if (!fs.existsSync(filePath)) throw new Error(`产物不存在: ${args.name}`);
    return { content: fs.readFileSync(filePath, 'utf8') };
  }

  async exportCopy(sourcePath: string, destPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(sourcePath, destPath);
  }
}
