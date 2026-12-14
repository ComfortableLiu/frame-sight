import { useCallback, useEffect, useRef, useState } from 'react';
import { useSelector } from 'react-redux';
import {
  cancelVideoAnalysis,
  ensureAnalysisReady,
  getAnalysisSnapshot,
  startVideoAnalysis,
  type AnalysisTaskResult,
} from '../../../agent/analysisService.js';
import { selectAnalysisRecordByPath } from '../../../store/analysisSlice.js';
import type { ReportProgress, ReportSegmentFailure } from '../../../agent/report.js';
import type { ModelConfig } from '../../../types/modelConfig.js';

export type AgentAnalysisStatus = 'idle' | 'queued' | 'generating' | 'ready' | 'partial' | 'error';

interface UseAgentAnalysisArgs {
  sessionId: string | null;
  videoPath: string;
  durationSeconds: number | null;
  agentChatModelId: string;
  modelConfig: ModelConfig;
}

export interface AgentAnalysisController {
  contextKey: string;
  restoredKey: string;
  srtText: string;
  structuredReport: string;
  status: AgentAnalysisStatus;
  progress: ReportProgress | null;
  estimate: string;
  error: string | null;
  failedSegments: ReportSegmentFailure[];
  tokenUsage: { promptTokens: number; completionTokens: number } | null;
  snapshotAvailable: boolean;
  ensureReady: () => Promise<{ srt: string; report: string }>;
  runFull: (force?: boolean) => Promise<void>;
  regenerateReport: () => Promise<void>;
  regenerateSrt: () => Promise<void>;
  retrySegments: (indexes?: number[]) => Promise<void>;
  cancel: () => void;
}

export function useAgentAnalysis({
  sessionId,
  videoPath,
  agentChatModelId,
  modelConfig,
}: UseAgentAnalysisArgs): AgentAnalysisController {
  const record = useSelector((state: Parameters<typeof selectAnalysisRecordByPath>[0]) =>
    selectAnalysisRecordByPath(state, videoPath),
  );
  const contextKey = `${sessionId ?? 'draft'}::${videoPath}`;
  const [restoredKey, setRestoredKey] = useState('');
  const [srtText, setSrtText] = useState('');
  const [structuredReport, setStructuredReport] = useState('');
  const loadSequenceRef = useRef(0);

  useEffect(() => {
    const sequence = ++loadSequenceRef.current;
    setSrtText('');
    setStructuredReport('');
    setRestoredKey(record ? contextKey : '');
    if (!record || (record.status !== 'ready' && record.status !== 'partial') || !agentChatModelId) return;
    const fileSize = record.fileSize;
    window.viewPoint.getReportCache({ filePath: record.filePath, size: fileSize }).then((cached) => {
      if (loadSequenceRef.current !== sequence || !cached.hit) return;
      setSrtText(cached.srt ?? '');
      setStructuredReport(cached.report ?? '');
    }).catch(() => {});
  }, [contextKey, record?.id, record?.status, agentChatModelId]);

  const applyResult = useCallback((result: AnalysisTaskResult) => {
    setSrtText(result.srt);
    setStructuredReport(result.report);
    setRestoredKey(contextKey);
  }, [contextKey]);

  const ensureReady = useCallback(async (): Promise<{ srt: string; report: string }> => {
    if (!record) throw new Error('请先选择视频');
    const result = await ensureAnalysisReady(record, { agentChatModelId, modelConfig });
    applyResult(result);
    return { srt: result.srt, report: result.report };
  }, [record, agentChatModelId, modelConfig, applyResult]);

  const runWithOptions = useCallback(async (options: {
    force?: boolean;
    mode: 'full' | 'report' | 'srt' | 'retry';
    segmentIndexes?: number[];
  }) => {
    if (!record) throw new Error('请先选择视频');
    const result = await startVideoAnalysis(record, { agentChatModelId, modelConfig, ...options });
    applyResult(result);
  }, [record, agentChatModelId, modelConfig, applyResult]);

  const runFull = useCallback((force = false) => runWithOptions({ mode: 'full', force }), [runWithOptions]);
  const regenerateReport = useCallback(() => runWithOptions({ mode: 'report' }), [runWithOptions]);
  const regenerateSrt = useCallback(() => runWithOptions({ mode: 'srt', force: true }), [runWithOptions]);
  const retrySegments = useCallback((indexes?: number[]) => runWithOptions({
    mode: 'retry',
    segmentIndexes: indexes ?? record?.failures?.map((failure) => failure.index) ?? [],
  }), [record?.failures, runWithOptions]);
  const cancel = useCallback(() => {
    if (record) cancelVideoAnalysis(record.id);
  }, [record]);

  return {
    contextKey,
    restoredKey,
    srtText,
    structuredReport,
    status: record?.status ?? 'idle',
    progress: record?.progress ?? null,
    estimate: record?.estimate ?? '',
    error: record?.error ?? null,
    failedSegments: record?.failures ?? [],
    tokenUsage: record?.tokenUsage ?? null,
    snapshotAvailable: record ? Boolean(getAnalysisSnapshot(record.id)) : false,
    ensureReady,
    runFull,
    regenerateReport,
    regenerateSrt,
    retrySegments,
    cancel,
  };
}
