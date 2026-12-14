import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * ffmpeg/ffprobe 二进制解析（优先级从高到低）：
 * 1. 环境变量显式覆盖（FFMPEG_PATH / FFPROBE_PATH）
 * 2. 应用内置二进制（apps/desktop/vendor/bin，由 scripts/setup-ffmpeg.mjs 下载；
 *    打包后经 extraResources 放到 resourcesPath/bin）
 * 3. node_modules 里的 ffmpeg-static / ffprobe-static（可选依赖，存在即用）
 * 4. 系统 PATH 兜底（此时由 spawn 报错暴露缺失）
 */
const isWin = process.platform === 'win32';
const moduleDir = path.dirname(fileURLToPath(import.meta.url));

function bundledCandidates(name: 'ffmpeg' | 'ffprobe'): string[] {
  const file = isWin ? `${name}.exe` : name;
  const candidates = [
    // 打包后 extraResources 位置
    ...(process.resourcesPath ? [path.join(process.resourcesPath, 'bin', file)] : []),
    // 开发态：dist/../vendor/bin 与 ts 源码态 ../vendor/bin
    path.join(moduleDir, '..', 'vendor', 'bin', file),
    path.join(moduleDir, '..', '..', 'vendor', 'bin', file),
  ];
  // asar 内二进制不可执行，优先 unpacked 路径
  return candidates.flatMap((p) => [p.replace('app.asar', 'app.asar.unpacked'), p]);
}

function firstExisting(paths: Array<string | null | undefined>): string | null {
  for (const p of paths) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

const require = createRequire(import.meta.url);

function staticPkgPath(pkg: 'ffmpeg-static' | 'ffprobe-static'): string | null {
  try {
    // 可选依赖：未安装时 require 失败按不存在处理
    const mod = require(pkg);
    const p = pkg === 'ffmpeg-static' ? mod.default ?? mod : mod.path;
    return typeof p === 'string' ? p : null;
  } catch {
    return null;
  }
}

export function ffmpegBin(): string {
  return (
    process.env.FFMPEG_PATH ??
    firstExisting(bundledCandidates('ffmpeg')) ??
    firstExisting([staticPkgPath('ffmpeg-static')?.replace('app.asar', 'app.asar.unpacked'), staticPkgPath('ffmpeg-static')]) ??
    'ffmpeg'
  );
}

export function ffprobeBin(): string {
  return (
    process.env.FFPROBE_PATH ??
    firstExisting(bundledCandidates('ffprobe')) ??
    firstExisting([staticPkgPath('ffprobe-static')]) ??
    'ffprobe'
  );
}
