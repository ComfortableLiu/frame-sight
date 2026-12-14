import { createHash } from 'node:crypto';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { protocol, net } from 'electron';
import { pathToFileURL } from 'node:url';

export type LocalMediaPrefix =
  | 'voice'
  | 'clips'
  | 'merged'
  | 'final'
  | 'subtitled'
  | 'step6'
  | 'step7'
  | 'advideo'
  | 'prepared'
  | 'bgm'
  | 'image'
  | 'cover';

const tokenToPath = new Map<string, string>();
// 映射上限：超出时淘汰最早注册项，防止长时间运行无限增长
const MAX_ENTRIES = 5000;

// ── 外部文件注册表持久化 ──
// advideo/bgm/image 等前缀指向用户任意磁盘路径，磁盘扫描无法覆盖，
// 需持久化到 userData/local-media-registry.json，重启后回放恢复
interface PersistedEntry {
  prefix: string;
  absPath: string;
}

let persistMediaRoot: string | null = null;
let persistFile: string | null = null;
const persistedByToken = new Map<string, PersistedEntry>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;

/** 判断 p 是否位于 root 目录内（含 root 本身） */
function isUnderRoot(root: string, p: string): boolean {
  const rootResolved = path.resolve(root);
  const abs = path.resolve(p);
  return abs === rootResolved || abs.startsWith(rootResolved + path.sep);
}

/** 防抖 300ms 写盘，失败仅告警不影响注册 */
function schedulePersist(): void {
  if (!persistFile || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (!persistFile) return;
    try {
      fs.writeFileSync(
        persistFile,
        JSON.stringify(Array.from(persistedByToken.values()), null, 2),
        'utf8',
      );
    } catch (err) {
      console.warn('local-media 注册表写盘失败:', err);
    }
  }, 300);
}

export function localMediaToken(prefix: LocalMediaPrefix | string, absPath: string): string {
  return createHash('sha1').update(`${prefix}:${absPath}`).digest('hex');
}

export function registerLocalMedia(prefix: LocalMediaPrefix | string, absPath: string): string {
  const token = localMediaToken(prefix, absPath);
  if (!tokenToPath.has(token) && tokenToPath.size >= MAX_ENTRIES) {
    const oldest = tokenToPath.keys().next().value;
    if (oldest !== undefined) {
      tokenToPath.delete(oldest);
      // 淘汰项同步移出持久化列表，避免注册表无限增长
      if (persistedByToken.delete(oldest)) schedulePersist();
    }
  }
  const resolved = path.resolve(absPath);
  tokenToPath.set(token, resolved);
  // 仅持久化 mediaRoot 之外的注册项；mediaRoot 内由启动扫描重建，不重复记录
  if (persistMediaRoot && !isUnderRoot(persistMediaRoot, resolved) && !persistedByToken.has(token)) {
    persistedByToken.set(token, { prefix: String(prefix), absPath: resolved });
    schedulePersist();
  }
  return token;
}

export function localMediaUrl(prefix: LocalMediaPrefix | string, absPath: string): string {
  return `local-media://${registerLocalMedia(prefix, absPath)}`;
}

export function resolveLocalMediaToken(token: string): string | undefined {
  return tokenToPath.get(token);
}

export function listLocalMediaEntries(): Array<{ token: string; absPath: string }> {
  return Array.from(tokenToPath.entries()).map(([token, absPath]) => ({ token, absPath }));
}

// mediaRoot 子目录 → 注册前缀（merged 目录同时承载 merged/subtitled 产物）
const REBUILD_PREFIXES: Record<string, string[]> = {
  voices: ['voice'],
  clips: ['clips'],
  merged: ['merged', 'subtitled'],
  final: ['final'],
  step6: ['step6'],
  step7: ['step7'],
  prepared: ['prepared'],
};

const REBUILD_EXTS = new Set([
  '.mp4', '.mov', '.mkv', '.webm',
  '.wav', '.mp3', '.m4a', '.aac', '.flac', '.pcm',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
]);

/**
 * 启动时扫描 mediaRoot 已知目录重建 token 映射。
 * token 是 prefix+absPath 的确定性 sha1，重建后持久化 URL 自然恢复。
 */
export function rebuildLocalMediaFromDisk(mediaRoot: string): number {
  let count = 0;
  const walk = (dir: string, prefixes: string[], depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p, prefixes, depth + 1);
      } else if (e.isFile() && REBUILD_EXTS.has(path.extname(e.name).toLowerCase())) {
        for (const prefix of prefixes) {
          registerLocalMedia(prefix, p);
          count++;
        }
      }
    }
  };
  for (const [sub, prefixes] of Object.entries(REBUILD_PREFIXES)) {
    walk(path.join(mediaRoot, sub), prefixes, 0);
  }
  return count;
}

/**
 * 启动时加载外部文件注册表并回放注册。
 * 同时设定持久化上下文（mediaRoot + 注册表路径），之后的 registerLocalMedia
 * 对 mediaRoot 外的新注册会自动追加写盘。
 * 文件缺失的条目剔除并回写；json 损坏备份为 .bak 后视为空。
 */
export function loadLocalMediaRegistry(mediaRoot: string, registryFile: string): number {
  persistMediaRoot = path.resolve(mediaRoot);
  persistFile = registryFile;
  persistedByToken.clear();

  let raw: unknown = [];
  let dirty = false;
  if (fs.existsSync(registryFile)) {
    try {
      raw = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    } catch {
      // json 损坏：备份原文件再视为空，避免静默覆盖
      try {
        fs.copyFileSync(registryFile, `${registryFile}.bak`);
      } catch {
        /* ignore */
      }
      raw = [];
      dirty = true;
    }
  }

  let count = 0;
  if (Array.isArray(raw)) {
    for (const item of raw as Array<Partial<PersistedEntry>>) {
      const prefix = typeof item?.prefix === 'string' ? item.prefix : '';
      const absPath = typeof item?.absPath === 'string' ? item.absPath : '';
      const resolved = absPath ? path.resolve(absPath) : '';
      // 剔除无效项、mediaRoot 内项（由磁盘扫描重建）和文件已不存在的项
      if (!prefix || !resolved || isUnderRoot(persistMediaRoot, resolved) || !fs.existsSync(resolved)) {
        dirty = true;
        continue;
      }
      const token = localMediaToken(prefix, resolved);
      if (!tokenToPath.has(token) && tokenToPath.size >= MAX_ENTRIES) continue;
      tokenToPath.set(token, resolved);
      persistedByToken.set(token, { prefix, absPath: resolved });
      count++;
    }
  }
  if (dirty) schedulePersist();
  return count;
}

/** 应用启动时调用，注册 local-media: 特权协议。 */
export function registerLocalMediaProtocol(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'local-media',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
  ]);
}

export function handleLocalMediaProtocol(): void {
  protocol.handle('local-media', (request) => {
    try {
      const url = new URL(request.url);
      // local-media://<token> 或 local-media://<token>/x
      const token = url.hostname || url.pathname.replace(/^\/+/, '').split('/')[0];
      const absPath = tokenToPath.get(token);
      if (!absPath || !fs.existsSync(absPath)) {
        return new Response('Not Found', { status: 404 });
      }
      return net.fetch(pathToFileURL(absPath).toString());
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
  });
}
