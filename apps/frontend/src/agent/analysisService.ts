import { store } from '../store/index.js';
import {
  createAnalysisRecord,
  isAnalysisUsable,
  patchAnalysisRecord,
  removeAnalysisRecord,
  upsertAnalysisRecord,
  type VideoAnalysisRecord,
} from '../store/analysisSlice.js';
import {
  generateStructuredReport,
  retryStructuredReportSegments,
  transcribeSrtForReport,
  type GenerateStructuredReportArgs,
  type ReportProgress,
  type ReportRunSnapshot,
  type ReportSegmentFailure,
} from './report.js';
import { createLlmCaller } from './llm/caller.js';
import { AnalysisCancelledError, AnalysisRunner } from './analysisRunner.js';
import { resolveModelChatEndpoint } from '../utils/modelChatEndpoint.js';
import { formatDuration } from './benchmark.js';
import type { ModelConfig } from '../types/modelConfig.js';

export interface AnalysisTaskResult {
  srt: string;
  report: string;
  status: 'idle' | 'ready' | 'partial';
  failures: ReportSegmentFailure[];
}

interface AnalysisStartOptions {
  agentChatModelId: string;
  modelConfig: ModelConfig;
  force?: boolean;
  mode?: 'full' | 'report' | 'srt' | 'retry';
  segmentIndexes?: number[];
}

interface AnalysisTaskInput {
  id: string;
  record: VideoAnalysisRecord;
  options: AnalysisStartOptions;
  [key: string]: unknown;
}

const snapshots = new Map<string, ReportRunSnapshot>();

function updateRecord(id: string, changes: Parameters<typeof patchAnalysisRecord>[0]['changes']): void {
  const record = store.getState().analysis.records[id];
  if (!record) return;
  store.dispatch(patchAnalysisRecord({ id, changes: { ...changes, updatedAt: Date.now() } }));
}

async function executeAnalysis({ input, signal }: { id: string; input: AnalysisTaskInput; signal: AbortSignal }): Promise<AnalysisTaskResult> {
  const { record, options } = input;
  const { agentChatModelId, modelConfig, force = false, mode = 'full', segmentIndexes = [] } = options;
  if (!agentChatModelId) throw new Error('请先在设置中配置 Agent 模型');
  const textEndpoint =
    (modelConfig.analysisModels?.text
      ? resolveModelChatEndpoint(modelConfig.analysisModels.text, modelConfig)
      : null) ?? resolveModelChatEndpoint(agentChatModelId, modelConfig);
  const videoEndpoint =
    (modelConfig.analysisModels?.video
      ? resolveModelChatEndpoint(modelConfig.analysisModels.video, modelConfig)
      : null) ?? resolveModelChatEndpoint(agentChatModelId, modelConfig);
  if (!textEndpoint || !videoEndpoint) throw new Error('模型配置无效');

  updateRecord(record.id, { status: 'generating', error: null, progress: null, estimate: '', tokenUsage: null });
  const usage = { promptTokens: 0, completionTokens: 0 };
  const trackUsage = (caller: ReturnType<typeof createLlmCaller>): ReturnType<typeof createLlmCaller> =>
    async (messages, callOptions) => caller(messages, {
      ...callOptions,
      onUsage: (next) => {
        usage.promptTokens += next.promptTokens;
        usage.completionTokens += next.completionTokens;
        updateRecord(record.id, { tokenUsage: { ...usage } });
        callOptions?.onUsage?.(next);
      },
    });
  const textCaller = trackUsage(createLlmCaller(textEndpoint));
  const videoCaller = trackUsage(createLlmCaller(videoEndpoint));
  const timing = { phase: '', startTs: 0 };
  const onProgress = (progress: ReportProgress) => {
    if (signal.aborted) return;
    let estimate = '';
    const now = Date.now();
    if (progress.total > 0 && progress.current > 0) {
      if (timing.phase !== progress.phase) {
        timing.phase = progress.phase;
        timing.startTs = now;
      } else {
        const elapsedSec = (now - timing.startTs) / 1000;
        estimate = formatDuration(Math.max(1, Math.ceil((elapsedSec / progress.current) * (progress.total - progress.current))));
      }
    }
    updateRecord(record.id, { progress, estimate });
  };
  const size = (await window.viewPoint.statFile(record.filePath))?.size ?? record.fileSize;
  if (mode === 'report') {
    await window.viewPoint.clearStructuredReportCache({ filePath: record.filePath, size });
  } else if (mode === 'srt' || (mode === 'full' && force)) {
    await window.viewPoint.clearReportCache({ filePath: record.filePath, size });
  }

  const reportArgs: GenerateStructuredReportArgs = {
    textCaller,
    textEndpoint,
    videoCaller,
    videoPath: record.filePath,
    durationSeconds: record.durationSeconds,
    signal,
    onProgress,
    uploadToObjectStorage: (filePath) => window.viewPoint.uploadToObjectStorage(filePath),
  };

  if (mode === 'srt') {
    const srt = await transcribeSrtForReport({
      textCaller,
      textEndpoint,
      videoPath: record.filePath,
      force: true,
      signal,
      onProgress,
      uploadToObjectStorage: reportArgs.uploadToObjectStorage,
    });
    snapshots.delete(record.id);
    return { srt, report: '', status: 'idle', failures: [] };
  }

  const previousSrt = mode === 'report'
    ? (await window.viewPoint.getSrtCache({ filePath: record.filePath, size })).srt ?? ''
    : '';
  if (mode === 'report' && !previousSrt) throw new Error('请先生成 SRT 字幕');
  const result = mode === 'retry'
    ? await retryStructuredReportSegments({
        ...reportArgs,
        snapshot: snapshots.get(record.id)!,
        segmentIndexes,
      })
    : await generateStructuredReport({
        ...reportArgs,
        srtText: mode === 'report' ? previousSrt : undefined,
        forceSrt: mode === 'full' && force,
      });
  snapshots.set(record.id, result.snapshot);
  await window.viewPoint.saveReportCache({
    filePath: record.filePath,
    size,
    srt: result.srt,
    report: result.report,
  }).catch(() => {});
  return {
    srt: result.srt,
    report: result.report,
    status: result.failedSegments.length ? 'partial' : 'ready',
    failures: result.failedSegments,
  };
}

const runner = new AnalysisRunner<AnalysisTaskResult>({
  concurrency: 2,
  execute: (task) => executeAnalysis({ ...task, input: task.input as AnalysisTaskInput }),
  onSuccess: (id, result) => {
    updateRecord(id, {
      status: result.status,
      progress: null,
      estimate: '',
      error: null,
      failures: result.failures,
    });
  },
  onError: (id, error) => {
    const cancelled = error instanceof AnalysisCancelledError;
    updateRecord(id, {
      status: cancelled ? 'queued' : 'error',
      progress: null,
      estimate: '',
      error: cancelled ? null : error instanceof Error ? error.message : String(error),
    });
  },
});

export async function registerVideoForAnalysis(input: {
  filePath: string;
  durationSeconds?: number | null;
  agentChatModelId: string;
  modelConfig: ModelConfig;
}): Promise<VideoAnalysisRecord> {
  const stat = await window.viewPoint.statFile(input.filePath);
  if (!stat.exists || stat.size == null) throw new Error('视频文件不存在或不可读');
  const existing = store.getState().analysis.records[`${input.filePath}|${stat.size}`];
  const record = existing ?? createAnalysisRecord({
    filePath: input.filePath,
    fileSize: stat.size,
    durationSeconds: input.durationSeconds ?? await window.viewPoint.getMediaDuration(input.filePath),
  });
  store.dispatch(upsertAnalysisRecord(record));
  if (!isAnalysisUsable(record.status)) {
    void startVideoAnalysis(record, {
      agentChatModelId: input.agentChatModelId,
      modelConfig: input.modelConfig,
    }).catch(() => {});
  }
  return store.getState().analysis.records[record.id];
}

export async function startVideoAnalysis(
  record: VideoAnalysisRecord,
  options: AnalysisStartOptions,
): Promise<AnalysisTaskResult> {
  if (isAnalysisUsable(record.status) && !options.force && (options.mode ?? 'full') === 'full') {
    const cached = await window.viewPoint.getReportCache({ filePath: record.filePath, size: record.fileSize });
    if (cached.hit && cached.srt && cached.report) {
      return {
        srt: cached.srt,
        report: cached.report,
        status: record.status,
        failures: record.failures ?? [],
      };
    }
  }
  store.dispatch(upsertAnalysisRecord({ ...record, status: 'queued', error: null, updatedAt: Date.now() }));
  return runner.start({ id: record.id, record, options } as AnalysisTaskInput);
}

export async function ensureAnalysisReady(
  record: VideoAnalysisRecord,
  options: AnalysisStartOptions,
): Promise<AnalysisTaskResult> {
  if (isAnalysisUsable(record.status)) {
    const size = (await window.viewPoint.statFile(record.filePath))?.size ?? record.fileSize;
    const cached = await window.viewPoint.getReportCache({ filePath: record.filePath, size });
    if (cached.hit && cached.srt && cached.report) {
      return {
        srt: cached.srt,
        report: cached.report,
        status: record.status,
        failures: record.failures ?? [],
      };
    }
  }
  return startVideoAnalysis(record, { ...options, force: true, mode: 'full' });
}

export function cancelVideoAnalysis(id: string): void {
  const record = store.getState().analysis.records[id];
  if (!record || (record.status !== 'generating' && record.status !== 'queued')) return;
  runner.cancel(id);
  updateRecord(id, { status: 'queued', progress: null, estimate: '' });
}

export function deleteVideoAnalysis(id: string): void {
  const record = store.getState().analysis.records[id];
  if (!record) return;
  runner.cancel(id);
  snapshots.delete(id);
  const size = record.fileSize;
  void window.viewPoint.clearReportCache({ filePath: record.filePath, size }).catch(() => {});
  store.dispatch(removeAnalysisRecord(id));
}

export function getAnalysisSnapshot(id: string): ReportRunSnapshot | undefined {
  return snapshots.get(id);
}
