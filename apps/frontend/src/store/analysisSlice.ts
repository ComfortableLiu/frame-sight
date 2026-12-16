import { createSlice, createSelector, type PayloadAction } from '@reduxjs/toolkit';
import type { ReportProgress, ReportSegmentFailure } from '../agent/report.js';

export type VideoAnalysisStatus = 'idle' | 'queued' | 'generating' | 'ready' | 'partial' | 'error';

export interface VideoAnalysisRecord {
  id: string;
  filePath: string;
  fileName: string;
  fileSize: number;
  durationSeconds: number | null;
  status: VideoAnalysisStatus;
  progress: ReportProgress | null;
  estimate?: string;
  tokenUsage?: { promptTokens: number; completionTokens: number; cachedPromptTokens?: number } | null;
  error: string | null;
  failures?: ReportSegmentFailure[];
  createdAt: number;
  updatedAt: number;
}

export interface AnalysisState {
  records: Record<string, VideoAnalysisRecord>;
}

const initialState: AnalysisState = { records: {} };

export function videoAnalysisId(filePath: string, fileSize: number): string {
  return `${filePath}|${fileSize}`;
}

export function isAnalysisUsable(status: VideoAnalysisStatus): status is 'ready' | 'partial' {
  return status === 'ready' || status === 'partial';
}

export function createAnalysisRecord(input: {
  filePath: string;
  fileSize: number;
  durationSeconds: number | null;
}): VideoAnalysisRecord {
  const now = Date.now();
  return {
    id: videoAnalysisId(input.filePath, input.fileSize),
    filePath: input.filePath,
    fileName: input.filePath.split(/[/\\]/).pop() || input.filePath,
    fileSize: input.fileSize,
    durationSeconds: input.durationSeconds,
    status: 'idle',
    progress: null,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
}

const analysisSlice = createSlice({
  name: 'analysis',
  initialState,
  reducers: {
    upsertAnalysisRecord(state, action: PayloadAction<VideoAnalysisRecord>) {
      const incoming = action.payload;
      const existing = state.records[incoming.id];
      state.records[incoming.id] = existing
        ? {
            ...existing,
            ...incoming,
            status: isAnalysisUsable(existing.status) ? existing.status : incoming.status,
            failures: existing.failures ?? incoming.failures,
          }
        : incoming;
    },
    patchAnalysisRecord(state, action: PayloadAction<{ id: string; changes: Partial<VideoAnalysisRecord> }>) {
      const existing = state.records[action.payload.id];
      if (!existing) return;
      state.records[action.payload.id] = { ...existing, ...action.payload.changes };
    },
    removeAnalysisRecord(state, action: PayloadAction<string>) {
      delete state.records[action.payload];
    },
    restoreAnalysisState(state, action: PayloadAction<AnalysisState>) {
      const incoming = action.payload?.records && typeof action.payload.records === 'object'
        ? action.payload.records
        : {};
      state.records = Object.fromEntries(
        Object.entries(incoming).map(([id, record]) => [
          id,
          record.status === 'generating' ? { ...record, status: 'queued', progress: null } : record,
        ]),
      );
    },
  },
});

export const {
  upsertAnalysisRecord,
  patchAnalysisRecord,
  removeAnalysisRecord,
  restoreAnalysisState,
} = analysisSlice.actions;

export default analysisSlice.reducer;

export const selectAnalysisRecords = createSelector(
  (state: { analysis: AnalysisState }) => state.analysis.records,
  (records): VideoAnalysisRecord[] => Object.values(records).sort((a, b) => b.updatedAt - a.updatedAt),
);

export const selectUsableAnalysisRecords = createSelector(
  selectAnalysisRecords,
  (records) => {
    const paths = new Set<string>();
    return records.filter((record) => {
      if (!isAnalysisUsable(record.status) || paths.has(record.filePath)) return false;
      paths.add(record.filePath);
      return true;
    });
  },
);

export const selectAnalysisRecordById = createSelector(
  (state: { analysis: AnalysisState }) => state.analysis.records,
  (_state: { analysis: AnalysisState }, id: string) => id,
  (records, id): VideoAnalysisRecord | undefined => records[id],
);

export const selectAnalysisRecordByPath = createSelector(
  (state: { analysis: AnalysisState }) => state.analysis.records,
  (_state: { analysis: AnalysisState }, filePath: string) => filePath,
  (records, filePath): VideoAnalysisRecord | undefined =>
    Object.values(records)
      .filter((record) => record.filePath === filePath)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0],
);
