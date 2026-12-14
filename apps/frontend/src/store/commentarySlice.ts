import { createSlice, createSelector, type PayloadAction } from '@reduxjs/toolkit';
import type { ScriptPart } from '../types/script.js';
import {
  getPartSegmentEntries,
  normalizeSegmentComposeKind,
  segmentKey,
  voiceKey,
} from '../types/script.js';

export type FlowMode = 'normal' | 'agent';

export type SegmentStatus = 'idle' | 'clipping' | 'done' | 'error';
export type VoiceStatus = 'idle' | 'generating' | 'done' | 'error';
export type MergedStatus = 'idle' | 'merging' | 'burning' | 'done' | 'error';

export interface CommentarySegmentState {
  partNumber: number;
  segmentIndex: number;
  startMs: number;
  endMs: number;
  status: SegmentStatus;
  outputPath?: string;
  segmentUrl?: string;
  error?: string;
  removeBackgroundAudio?: boolean;
  mergedOutputPath?: string;
  mergedUrl?: string;
  mergedBaseOutputPath?: string;
  mergedBaseUrl?: string;
  mergedStatus?: MergedStatus;
  mergedError?: string;
  sourceStartMs?: number;
  sourceEndMs?: number;
}

export interface CommentaryVoiceState {
  partNumber: number;
  segmentIndex: number;
  text: string;
  voiceId: string;
  speed: number;
  status: VoiceStatus;
  outputPath?: string;
  audioUrl?: string;
  version?: number;
  error?: string;
  /** 合成成功时的台词快照，用于检测「台词改了但没重新合成」 */
  generatedText?: string;
}

export interface VoiceSettings {
  voiceId: string;
  speed: number;
}

export interface SubtitleSettings {
  marginV: number;
  fontSize: number;
  fontColor: string;
  bold: boolean;
  outlineEnabled: boolean;
  outlineSize: number;
  outlineColor: string;
}

export interface ComposeAudioSettings {
  backgroundMusicPath: string;
  backgroundMusicUrl: string;
  backgroundMusicVolume: number;
  originalClipVolume: number;
  keepVocals: boolean;
  vocalIsolationMix: number;
  vocalIsolationBackend: 'ffmpeg' | 'demucs';
  watermarkEnabled: boolean;
  watermarkText: string;
  watermarkOpacity: number;
  watermarkFontSize: number;
  forcedAspectRatio: 'source' | '16:9' | '4:3' | '9:16' | '3:4';
  finalVideoBitrateKbps: number;
}

export interface Step6TextItem {
  id: string;
  text: string;
  fontSize: number;
  color: string;
  outlineColor: string;
  outlineWidth: number;
  bold: boolean;
  xPercent: number;
  yPercent: number;
  fontFamily: string;
}

export interface Step6ComposeConfig {
  coverImagePath: string;
  coverImageUrl: string;
  forcePortrait: boolean;
  texts: Step6TextItem[];
}

export interface Step6Preset {
  id: string;
  alias: string;
  config: Step6ComposeConfig;
}

export interface Step7AdConfig {
  insertionTimeSec: number;
  direction: string;
  bridgeText: string;
  adText: string;
  ttsSpeed: number;
  voiceId: string;
  adVoicePath?: string;
  adVoiceUrl?: string;
  adVoiceDurationSec?: number;
  llmTargetBusiness?: string;
  llmTriggerSentence?: string;
  llmRationale?: string;
  llmSourceVideoHttpUrl?: string;
}

export interface AdVideoItem {
  id: string;
  name: string;
  description: string;
  filePath: string;
  previewUrl: string;
}

export interface OutputPart {
  outputPath: string;
  finalUrl: string;
}

export interface CommentaryLlmModels {
  step1SrtModel: string;
  step1StructuredReportModel: string;
  step1PlotBreakdownModel: string;
  step1MainScriptModel: string;
  step1GoldenHookModel: string;
  step7AdModel: string;
}

export interface ComposeProgressState {
  active: boolean;
  status: 'idle' | 'running' | 'cancelled' | 'done' | 'error';
  step?: string;
  processed?: number;
  total?: number;
  partNumber?: number;
  detail?: string;
  ratio?: number;
}

export interface CommentaryState {
  flowMode: FlowMode;
  localVideoPath: string;
  preparedId: string;
  inputPath: string;
  sourceUrl: string;
  localVideoDurationSeconds: number | null;
  structuredReport: string;
  structuredReportSourceVideoLink: string;
  step1SrtText: string;
  script: ScriptPart[] | string;
  streamingScriptText: string;
  segments: Record<string, CommentarySegmentState>;
  voices: Record<string, CommentaryVoiceState>;
  voiceSettings: VoiceSettings;
  subtitleSettings: SubtitleSettings;
  composeAudioSettings: ComposeAudioSettings;
  commentaryRatioCommentary: number;
  commentaryRatioOriginal: number;
  commentaryMaxSeconds: number;
  mediaContentScope: string;
  finalParts: Record<string, OutputPart>;
  step6Configs: Record<string, Step6ComposeConfig>;
  step6Outputs: Record<string, OutputPart>;
  step6PresetHistory: Step6Preset[];
  step6SelectedPresetId: string;
  step7Configs: Record<string, Step7AdConfig>;
  step7Outputs: Record<string, OutputPart>;
  adVideos: AdVideoItem[];
  llmModels: CommentaryLlmModels;
  currentStep: number;
  watermarkHistory: Array<{ text: string; opacity: number; fontSize: number }>;
  compressForUploadEnabled: boolean;
  compressResolutionKey: '1080p' | '720p' | '540p' | '360p';
  compressFps: number;
  compressBitrateKbps: number;
  isGeneratingScript: boolean;
  scriptGenerateProgress: string;
  quickGenerateRunning: boolean;
  quickGenerateProgress: number;
}

export const DEFAULT_SUBTITLE_SETTINGS: SubtitleSettings = {
  marginV: 30,
  fontSize: 28,
  fontColor: '#FFFFFF',
  bold: false,
  outlineEnabled: true,
  outlineSize: 2,
  outlineColor: '#000000',
};

export const DEFAULT_COMPOSE_AUDIO: ComposeAudioSettings = {
  backgroundMusicPath: '',
  backgroundMusicUrl: '',
  backgroundMusicVolume: 0.6,
  originalClipVolume: 0.5,
  keepVocals: false,
  vocalIsolationMix: 0.35,
  vocalIsolationBackend: 'ffmpeg',
  watermarkEnabled: false,
  watermarkText: '',
  watermarkOpacity: 0.2,
  watermarkFontSize: 26,
  forcedAspectRatio: 'source',
  finalVideoBitrateKbps: 3000,
};

const initialState: CommentaryState = {
  flowMode: 'agent',
  localVideoPath: '',
  preparedId: '',
  inputPath: '',
  sourceUrl: '',
  localVideoDurationSeconds: null,
  structuredReport: '',
  structuredReportSourceVideoLink: '',
  step1SrtText: '',
  script: [],
  streamingScriptText: '',
  segments: {},
  voices: {},
  voiceSettings: { voiceId: '', speed: 1 },
  subtitleSettings: { ...DEFAULT_SUBTITLE_SETTINGS },
  composeAudioSettings: { ...DEFAULT_COMPOSE_AUDIO },
  commentaryRatioCommentary: 1,
  commentaryRatioOriginal: 2,
  commentaryMaxSeconds: 7,
  mediaContentScope: '',
  finalParts: {},
  step6Configs: {},
  step6Outputs: {},
  step6PresetHistory: [],
  step6SelectedPresetId: '',
  step7Configs: {},
  step7Outputs: {},
  adVideos: [],
  llmModels: {
    step1SrtModel: '',
    step1StructuredReportModel: '',
    step1PlotBreakdownModel: '',
    step1MainScriptModel: '',
    step1GoldenHookModel: '',
    step7AdModel: '',
  },
  currentStep: 1,
  watermarkHistory: [],
  compressForUploadEnabled: true,
  compressResolutionKey: '360p',
  compressFps: 30,
  compressBitrateKbps: 900,
  isGeneratingScript: false,
  scriptGenerateProgress: '',
  quickGenerateRunning: false,
  quickGenerateProgress: 0,
};

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

/** 清空某段的 Step4 合并产物。 */
function clearMergedFields(seg: CommentarySegmentState): void {
  delete seg.mergedOutputPath;
  delete seg.mergedUrl;
  delete seg.mergedBaseOutputPath;
  delete seg.mergedBaseUrl;
  seg.mergedStatus = 'idle';
  delete seg.mergedError;
}

/** 只清字幕烧录产物，保留无字幕底版（mergedBase*）：字幕样式变化后可「仅重烧字幕」。 */
function clearBurnedFields(seg: CommentarySegmentState): void {
  delete seg.mergedOutputPath;
  delete seg.mergedUrl;
  seg.mergedStatus = 'idle';
  delete seg.mergedError;
}

/** 清空某个 part 的 Step5-7 产物。 */
function clearPartOutputs(state: CommentaryState, partNumber: number | string): void {
  const pn = String(partNumber);
  delete state.finalParts[pn];
  delete state.step6Outputs[pn];
  delete state.step7Outputs[pn];
}

/** 清空全部 part 的 Step5-7 产物。 */
function clearAllPartOutputs(state: CommentaryState): void {
  state.finalParts = {};
  state.step6Outputs = {};
  state.step7Outputs = {};
}

/** patch 是否真正改动了已有值（避免无谓的级联清空）。 */
function patchChanged<T extends object>(prev: T, patch: Partial<T>): boolean {
  return Object.entries(patch).some(
    ([k, v]) => JSON.stringify(v) !== JSON.stringify((prev as Record<string, unknown>)[k]),
  );
}

export function computeMaxAllowedStep(s: CommentaryState): number {
  const hasVideo = Boolean(s.preparedId || s.localVideoPath);
  if (!hasVideo) return 1;
  const parts = Array.isArray(s.script) ? s.script : [];
  const hasScript =
    parts.length > 0 ||
    (typeof s.script === 'string' && s.script.trim().length > 0);
  if (!hasScript) return 1;
  const segs = Object.values(s.segments);
  const hasClip = segs.some((x) => x.status === 'done' && x.outputPath);
  if (!hasClip) return 2;
  // 脚本全是原片片段时 Step3 无可配音段，视为配音条件已满足
  const hasCommentarySeg = parts.some((p) =>
    getPartSegmentEntries(p).some((seg) => normalizeSegmentComposeKind(seg.type, seg) === 'commentary'),
  );
  const voices = Object.values(s.voices);
  const hasVoice = !hasCommentarySeg || voices.some((x) => x.status === 'done' && x.outputPath);
  if (!hasVoice) return 3;
  const hasMerged = segs.some((x) => x.mergedOutputPath);
  if (!hasMerged) return 4;
  const hasFinal = Object.values(s.finalParts).some((x) => x.outputPath);
  if (!hasFinal) return 5;
  const hasStep6 = Object.values(s.step6Outputs).some((x) => x.outputPath);
  if (!hasStep6) return 6;
  return 7;
}

const commentarySlice = createSlice({
  name: 'commentary',
  initialState,
  reducers: {
    setFlowMode(state, action: PayloadAction<FlowMode>) {
      state.flowMode = action.payload;
    },
    setLocalVideo(
      state,
      action: PayloadAction<{
        localVideoPath: string;
        preparedId?: string;
        inputPath?: string;
        sourceUrl?: string;
        durationSeconds?: number | null;
      }>,
    ) {
      const p = action.payload;
      const identityChanged = state.localVideoPath && state.localVideoPath !== p.localVideoPath;
      state.localVideoPath = p.localVideoPath;
      if (identityChanged) {
        // 换视频：源标识与整条流水线产物全部作废
        state.preparedId = '';
        state.inputPath = '';
        state.sourceUrl = '';
        state.localVideoDurationSeconds = null;
        state.structuredReport = '';
        state.structuredReportSourceVideoLink = '';
        state.step1SrtText = '';
        state.script = [];
        state.streamingScriptText = '';
        state.segments = {};
        state.voices = {};
        state.finalParts = {};
        state.step6Outputs = {};
        state.step7Outputs = {};
        state.currentStep = 1;
      }
      if (p.preparedId != null) state.preparedId = p.preparedId;
      if (p.inputPath != null) state.inputPath = p.inputPath;
      if (p.sourceUrl != null) state.sourceUrl = p.sourceUrl;
      if (p.durationSeconds !== undefined) state.localVideoDurationSeconds = p.durationSeconds;
    },
    setPreparedSource(
      state,
      action: PayloadAction<{
        preparedId: string;
        inputPath: string;
        sourceUrl: string;
        durationSeconds?: number | null;
      }>,
    ) {
      state.preparedId = action.payload.preparedId;
      state.inputPath = action.payload.inputPath;
      state.sourceUrl = action.payload.sourceUrl;
      if (action.payload.durationSeconds != null) {
        state.localVideoDurationSeconds = action.payload.durationSeconds;
      }
    },
    setStructuredReport(state, action: PayloadAction<{ report: string; sourceLink: string }>) {
      state.structuredReport = action.payload.report;
      state.structuredReportSourceVideoLink = action.payload.sourceLink;
    },
    setStep1Srt(state, action: PayloadAction<string>) {
      state.step1SrtText = action.payload;
    },
    setScript(state, action: PayloadAction<ScriptPart[]>) {
      const changed = JSON.stringify(state.script) !== JSON.stringify(action.payload);
      state.script = action.payload;
      if (!changed) return;
      // 新脚本：下游产物全部作废
      state.streamingScriptText = '';
      state.segments = {};
      state.voices = {};
      state.finalParts = {};
      state.step6Outputs = {};
      state.step7Configs = {};
      state.step7Outputs = {};
    },
    setStreamingScriptText(state, action: PayloadAction<string>) {
      state.streamingScriptText = action.payload;
    },
    setScriptGenerating(state, action: PayloadAction<{ running: boolean; progress?: string }>) {
      state.isGeneratingScript = action.payload.running;
      if (action.payload.progress != null) state.scriptGenerateProgress = action.payload.progress;
    },
    upsertSegment(
      state,
      action: PayloadAction<{ key: string; value: Partial<CommentarySegmentState> & { partNumber: number; segmentIndex: number } }>,
    ) {
      const { key, value } = action.payload;
      const prev = state.segments[key];
      state.segments[key] = Object.assign(
        { startMs: 0, endMs: 0, status: 'idle' as SegmentStatus, mergedStatus: 'idle' as MergedStatus },
        prev,
        value,
      );
    },
    patchSegment(
      state,
      action: PayloadAction<{
        key: string;
        patch: Partial<CommentarySegmentState>;
        invalidateDownstream?: boolean;
      }>,
    ) {
      const { key, patch, invalidateDownstream = true } = action.payload;
      const seg = state.segments[key];
      if (!seg) return;
      Object.assign(seg, patch);
      if (invalidateDownstream && (patch.startMs != null || patch.endMs != null)) {
        // 时间变更时清空裁剪与合并产物，并级联作废该 part 的 Step5-7 产物
        if (patch.outputPath === undefined) {
          delete seg.outputPath;
          delete seg.segmentUrl;
        }
        clearMergedFields(seg);
        if (seg.status === 'done') seg.status = 'idle';
        clearPartOutputs(state, seg.partNumber);
      }
    },
    upsertVoice(
      state,
      action: PayloadAction<{
        key: string;
        value: Partial<CommentaryVoiceState> & { partNumber: number; segmentIndex: number };
      }>,
    ) {
      const { key, value } = action.payload;
      const prev = state.voices[key];
      state.voices[key] = Object.assign(
        {
          text: '',
          voiceId: state.voiceSettings.voiceId,
          speed: state.voiceSettings.speed,
          status: 'idle' as VoiceStatus,
        },
        prev,
        value,
      );
    },
    patchVoice(state, action: PayloadAction<{ key: string; patch: Partial<CommentaryVoiceState> }>) {
      const { key, patch } = action.payload;
      const v = state.voices[key];
      if (!v) return;
      Object.assign(v, patch);
    },
    setVoiceSettings(state, action: PayloadAction<Partial<VoiceSettings>>) {
      const changed = patchChanged(state.voiceSettings, action.payload);
      Object.assign(state.voiceSettings, action.payload);
      if (!changed) return;
      // 默认音色/语速变化：合并及之后产物作废（voice 记录含各自快照，由页面层判定是否重合成）
      for (const seg of Object.values(state.segments)) clearMergedFields(seg);
      clearAllPartOutputs(state);
    },
    setSubtitleSettings(state, action: PayloadAction<Partial<SubtitleSettings>>) {
      const changed = patchChanged(state.subtitleSettings, action.payload);
      Object.assign(state.subtitleSettings, action.payload);
      if (!changed) return;
      // 字幕样式只影响烧录环节：清烧录产物但保留无字幕底版，Step4 可仅重烧字幕
      for (const seg of Object.values(state.segments)) clearBurnedFields(seg);
      clearAllPartOutputs(state);
    },
    setComposeAudioSettings(state, action: PayloadAction<Partial<ComposeAudioSettings>>) {
      const changed = patchChanged(state.composeAudioSettings, action.payload);
      Object.assign(state.composeAudioSettings, action.payload);
      if (!state.composeAudioSettings.backgroundMusicPath) {
        state.composeAudioSettings.keepVocals = false;
      }
      if (!changed) return;
      // 合成参数只影响 Step5 成片：作废 Step5-7 产物
      clearAllPartOutputs(state);
    },
    addWatermarkHistory(state, action: PayloadAction<{ text: string; opacity: number; fontSize: number }>) {
      const item = action.payload;
      const key = `${item.text}__${item.opacity}__${item.fontSize}`;
      state.watermarkHistory = [
        item,
        ...state.watermarkHistory.filter(
          (h) => `${h.text}__${h.opacity}__${h.fontSize}` !== key,
        ),
      ].slice(0, 20);
    },
    removeWatermarkHistory(state, action: PayloadAction<number>) {
      state.watermarkHistory.splice(action.payload, 1);
    },
    setFinalPart(state, action: PayloadAction<{ partNumber: number | string; outputPath: string; finalUrl: string }>) {
      const { partNumber, outputPath, finalUrl } = action.payload;
      const pn = String(partNumber);
      state.finalParts[pn] = { outputPath, finalUrl };
      // 成片更新：该 part 的 Step6/7 产物作废
      delete state.step6Outputs[pn];
      delete state.step7Outputs[pn];
    },
    setStep6Config(state, action: PayloadAction<{ partNumber: number | string; patch: Partial<Step6ComposeConfig> }>) {
      const pn = String(action.payload.partNumber);
      const prev =
        state.step6Configs[pn] ??
        ({ coverImagePath: '', coverImageUrl: '', forcePortrait: true, texts: [] } satisfies Step6ComposeConfig);
      const changed = patchChanged(prev, action.payload.patch);
      state.step6Configs[pn] = { ...prev, ...action.payload.patch };
      if (!changed) return;
      // 封面/文字配置变化：该 part 的 Step6/7 产物作废
      delete state.step6Outputs[pn];
      delete state.step7Outputs[pn];
    },
    setStep6Output(state, action: PayloadAction<{ partNumber: number | string; outputPath: string; finalUrl: string }>) {
      const { partNumber, outputPath, finalUrl } = action.payload;
      state.step6Outputs[String(partNumber)] = { outputPath, finalUrl };
    },
    upsertStep6Preset(state, action: PayloadAction<{ id?: string; alias: string; config: Step6ComposeConfig }>) {
      const { id, alias, config } = action.payload;
      if (id) {
        const idx = state.step6PresetHistory.findIndex((p) => p.id === id);
        if (idx >= 0) {
          state.step6PresetHistory[idx] = { id, alias, config };
          return;
        }
      }
      const newId = id || `p_${Date.now()}`;
      state.step6PresetHistory.unshift({ id: newId, alias, config });
    },
    removeStep6Preset(state, action: PayloadAction<string>) {
      state.step6PresetHistory = state.step6PresetHistory.filter((p) => p.id !== action.payload);
      if (state.step6SelectedPresetId === action.payload) state.step6SelectedPresetId = '';
    },
    setStep6SelectedPresetId(state, action: PayloadAction<string>) {
      state.step6SelectedPresetId = action.payload;
    },
    setStep7Config(state, action: PayloadAction<{ partNumber: number | string; patch: Partial<Step7AdConfig> }>) {
      const pn = String(action.payload.partNumber);
      const prev =
        state.step7Configs[pn] ??
        ({
          insertionTimeSec: 0,
          direction: '',
          bridgeText: '',
          adText: '',
          ttsSpeed: 1,
          voiceId: '',
        } satisfies Step7AdConfig);
      const changed = patchChanged(prev, action.payload.patch);
      state.step7Configs[pn] = { ...prev, ...action.payload.patch };
      if (!changed) return;
      // 广告配置变化：该 part 的 Step7 产物作废
      delete state.step7Outputs[pn];
    },
    setStep7Output(state, action: PayloadAction<{ partNumber: number | string; outputPath: string; finalUrl: string }>) {
      const { partNumber, outputPath, finalUrl } = action.payload;
      state.step7Outputs[String(partNumber)] = { outputPath, finalUrl };
    },
    setAdVideos(state, action: PayloadAction<AdVideoItem[]>) {
      state.adVideos = action.payload;
    },
    setLlmModel(state, action: PayloadAction<{ key: keyof CommentaryLlmModels; value: string }>) {
      state.llmModels[action.payload.key] = action.payload.value;
    },
    setCurrentStep(state, action: PayloadAction<number>) {
      const max = computeMaxAllowedStep(state);
      state.currentStep = clamp(action.payload, 1, Math.max(1, max));
    },
    setCommentaryParams(
      state,
      action: PayloadAction<{
        commentaryRatioCommentary?: number;
        commentaryRatioOriginal?: number;
        commentaryMaxSeconds?: number;
        mediaContentScope?: string;
      }>,
    ) {
      const p = action.payload;
      if (p.commentaryRatioCommentary != null) state.commentaryRatioCommentary = p.commentaryRatioCommentary;
      if (p.commentaryRatioOriginal != null) state.commentaryRatioOriginal = p.commentaryRatioOriginal;
      if (p.commentaryMaxSeconds != null) state.commentaryMaxSeconds = p.commentaryMaxSeconds;
      if (p.mediaContentScope != null) state.mediaContentScope = p.mediaContentScope;
    },
    setCompressSettings(
      state,
      action: PayloadAction<{
        compressForUploadEnabled?: boolean;
        compressResolutionKey?: CommentaryState['compressResolutionKey'];
        compressFps?: number;
        compressBitrateKbps?: number;
      }>,
    ) {
      Object.assign(state, action.payload);
    },
    setQuickGenerate(state, action: PayloadAction<{ running: boolean; progress?: number }>) {
      state.quickGenerateRunning = action.payload.running;
      if (action.payload.progress != null) state.quickGenerateProgress = action.payload.progress;
    },
    restoreCommentaryState(state, action: PayloadAction<Partial<CommentaryState>>) {
      const incoming = action.payload || {};
      const merged: CommentaryState = { ...initialState, ...incoming };
      if (!merged.segments || typeof merged.segments !== 'object') merged.segments = {};
      if (!merged.voices || typeof merged.voices !== 'object') merged.voices = {};
      // 清洗中间态
      for (const seg of Object.values(merged.segments)) {
        if (seg.status === 'clipping') seg.status = 'idle';
        if (seg.mergedStatus === 'merging' || seg.mergedStatus === 'burning') seg.mergedStatus = 'idle';
      }
      for (const v of Object.values(merged.voices)) {
        if (v.status === 'generating') v.status = 'idle';
      }
      merged.composeAudioSettings = {
        ...DEFAULT_COMPOSE_AUDIO,
        ...(incoming.composeAudioSettings || {}),
      };
      if (!merged.composeAudioSettings.backgroundMusicPath) {
        merged.composeAudioSettings.keepVocals = false;
      }
      merged.subtitleSettings = {
        ...DEFAULT_SUBTITLE_SETTINGS,
        ...(incoming.subtitleSettings || {}),
      };
      // 嵌套对象与初始值合并，避免旧缓存缺 key 得到 undefined
      merged.voiceSettings = { ...initialState.voiceSettings, ...(incoming.voiceSettings || {}) };
      merged.llmModels = { ...initialState.llmModels, ...(incoming.llmModels || {}) };
      // 流式中间文本不跨会话恢复
      merged.streamingScriptText = '';
      Object.assign(state, merged);
      state.isGeneratingScript = false;
      state.quickGenerateRunning = false;
    },
    resetCommentary(state) {
      // 预设历史与广告库是用户资产，不随流程重置清空
      return {
        ...initialState,
        step6PresetHistory: state.step6PresetHistory,
        step6SelectedPresetId: state.step6SelectedPresetId,
        adVideos: state.adVideos,
      };
    },
  },
});

export const {
  setFlowMode,
  setLocalVideo,
  setPreparedSource,
  setStructuredReport,
  setStep1Srt,
  setScript,
  setStreamingScriptText,
  setScriptGenerating,
  upsertSegment,
  patchSegment,
  upsertVoice,
  patchVoice,
  setVoiceSettings,
  setSubtitleSettings,
  setComposeAudioSettings,
  addWatermarkHistory,
  removeWatermarkHistory,
  setFinalPart,
  setStep6Config,
  setStep6Output,
  upsertStep6Preset,
  removeStep6Preset,
  setStep6SelectedPresetId,
  setStep7Config,
  setStep7Output,
  setAdVideos,
  setLlmModel,
  setCurrentStep,
  setCommentaryParams,
  setCompressSettings,
  setQuickGenerate,
  restoreCommentaryState,
  resetCommentary,
} = commentarySlice.actions;

export default commentarySlice.reducer;

export const selectCommentary = (s: { commentary: CommentaryState }) => s.commentary;
export const selectFlowMode = createSelector(selectCommentary, (c) => c.flowMode);
export const selectCurrentStep = createSelector(selectCommentary, (c) => c.currentStep);
export const selectMaxAllowedStep = createSelector(selectCommentary, (c) =>
  Math.max(computeMaxAllowedStep(c), 1),
);
export const selectScriptParts = createSelector(selectCommentary, (c): ScriptPart[] => {
  if (Array.isArray(c.script)) return c.script;
  return [];
});
export const selectSegments = createSelector(selectCommentary, (c) => c.segments);
export const selectVoices = createSelector(selectCommentary, (c) => c.voices);
export const selectAdVideos = createSelector(selectCommentary, (c) => c.adVideos);
export const selectPreparedId = createSelector(selectCommentary, (c) => c.preparedId);
export const selectInputPath = createSelector(selectCommentary, (c) => c.inputPath || c.localVideoPath);

export { segmentKey, voiceKey };
