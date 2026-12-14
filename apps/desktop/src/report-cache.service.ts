import Store from 'electron-store';
import { createHash } from 'node:crypto';

export interface ReportCacheEntry {
  srt: string;
  report: string;
  createdAt: number;
}

export interface ReportCacheHit extends ReportCacheEntry {
  hit: true;
}

/**
 * 视频内容分析结果（SRT + 结构化报告）的本地缓存。
 * 所有会话和工作流按 filePath + fileSize 共享；sessionId 仅为旧调用兼容而忽略。
 */
export class ReportCacheService {
  private store: Store<Record<string, ReportCacheEntry>>;

  constructor() {
    this.store = new Store<Record<string, ReportCacheEntry>>({
      name: 'report-cache',
      defaults: {},
    });
  }

  private key(filePath: string, size: number, _sessionId?: string): string {
    return createHash('sha1').update(`${filePath}|${size}`).digest('hex');
  }

  get(filePath: string, size: number, sessionId?: string): ReportCacheHit | { hit: false } {
    const entry = this.store.store[this.key(filePath, size, sessionId)];
    return entry ? { hit: true, ...entry } : { hit: false };
  }

  save(filePath: string, size: number, srt: string, report: string, sessionId?: string): void {
    this.store.store = {
      ...this.store.store,
      [this.key(filePath, size, sessionId)]: { srt, report, createdAt: Date.now() },
    };
  }

  /** SRT 独立缓存：重新生成报告时可直接复用同一视频的转写结果。 */
  getSrt(filePath: string, size: number, sessionId?: string): { hit: true; srt: string } | { hit: false } {
    const entry = this.store.store[`${this.key(filePath, size, sessionId)}|srt`];
    return entry ? { hit: true, srt: entry.srt } : { hit: false };
  }

  saveSrt(filePath: string, size: number, srt: string, sessionId?: string): void {
    this.store.store = {
      ...this.store.store,
      [`${this.key(filePath, size, sessionId)}|srt`]: { srt, report: '', createdAt: Date.now() },
    };
  }

  /** 仅删除当前视频的结构化报告，保留其 SRT 供仅重建报告时复用。 */
  removeReport(filePath: string, size: number, sessionId?: string): void {
    const next = { ...this.store.store };
    delete next[this.key(filePath, size, sessionId)];
    this.store.store = next;
  }

  /** 删除当前视频的报告和 SRT；sessionId 参数仅为旧调用兼容而忽略。 */
  remove(filePath: string, size: number, sessionId?: string): void {
    const next = { ...this.store.store };
    delete next[this.key(filePath, size, sessionId)];
    delete next[`${this.key(filePath, size, sessionId)}|srt`];
    this.store.store = next;
  }
}
