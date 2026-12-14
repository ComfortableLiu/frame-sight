#!/usr/bin/env node
/**
 * 下载内置 ffmpeg/ffprobe 二进制到 apps/desktop/vendor/bin/
 * 源：npmmirror 的 ffmpeg-static b6.0 镜像（国内可达），失败回退 GitHub Releases
 * 已存在且可执行时跳过；`node scripts/setup-ffmpeg.mjs --force` 强制重下
 */
import { createWriteStream, existsSync, mkdirSync, chmodSync, rmSync, statSync } from 'node:fs';
import { get as httpsGet } from 'node:https';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELEASE = 'b6.0';
const MIRRORS = [
  `https://registry.npmmirror.com/-/binary/ffmpeg-static/${RELEASE}`,
  `https://github.com/eugeneware/ffmpeg-static/releases/download/${RELEASE}`,
];

const PLATFORM_KEY = `${process.platform}-${process.arch}`;
const SUPPORTED = new Set(['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64', 'linux-arm64']);

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/desktop/vendor/bin');
const isWin = process.platform === 'win32';
const bins = [
  { name: 'ffmpeg', file: `ffmpeg-${PLATFORM_KEY}${isWin ? '.exe' : ''}` },
  { name: 'ffprobe', file: `ffprobe-${PLATFORM_KEY}${isWin ? '.exe' : ''}` },
];

function download(url) {
  return new Promise((resolve, reject) => {
    const req = httpsGet(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).href));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}: ${url}`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.setTimeout(120000, () => req.destroy(new Error(`下载超时: ${url}`)));
    req.on('error', reject);
  });
}

async function fetchBin(file) {
  // 优先 .gz（镜像带宽友好），部分镜像也提供裸二进制
  for (const base of MIRRORS) {
    for (const suffix of ['.gz', '']) {
      try {
        const buf = await download(`${base}/${file}${suffix}`);
        return suffix === '.gz' ? gunzipSync(buf) : buf;
      } catch (err) {
        console.warn(`  源失败(${err.message})，尝试下一个…`);
      }
    }
  }
  throw new Error(`所有镜像均无法下载 ${file}`);
}

async function main() {
  if (!SUPPORTED.has(PLATFORM_KEY)) {
    console.warn(`[setup-ffmpeg] 暂不支持的平台 ${PLATFORM_KEY}，跳过内置 ffmpeg（将回退到 FFMPEG_PATH / 系统 PATH）`);
    return;
  }
  const force = process.argv.includes('--force');
  mkdirSync(outDir, { recursive: true });
  for (const bin of bins) {
    const out = path.join(outDir, isWin ? `${bin.name}.exe` : bin.name);
    if (!force && existsSync(out) && statSync(out).size > 1024 * 1024) {
      console.log(`[setup-ffmpeg] ${bin.name} 已存在，跳过`);
      continue;
    }
    console.log(`[setup-ffmpeg] 下载 ${bin.file} …`);
    const buf = await fetchBin(bin.file);
    const tmp = `${out}.tmp`;
    const ws = createWriteStream(tmp);
    await new Promise((resolve, reject) => {
      ws.on('finish', resolve);
      ws.on('error', reject);
      ws.end(buf);
    });
    chmodSync(tmp, 0o755);
    rmSync(out, { force: true });
    mkdirSync(path.dirname(out), { recursive: true });
    const { renameSync } = await import('node:fs');
    renameSync(tmp, out);
    console.log(`[setup-ffmpeg] ${bin.name} -> ${out} (${(buf.length / 1048576).toFixed(1)}MB)`);
  }
}

main().catch((err) => {
  // 安装失败不阻断 yarn install（运行时仍可走 FFMPEG_PATH / 系统 PATH），但给出醒目提示
  console.warn(`[setup-ffmpeg] 内置 ffmpeg 下载失败：${err.message}`);
  console.warn('[setup-ffmpeg] 可稍后手动重试：node scripts/setup-ffmpeg.mjs');
});
