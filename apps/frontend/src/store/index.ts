import { configureStore } from '@reduxjs/toolkit';
import flowReducer, {
  type FlowState,
  selectAgentSessionsSorted,
} from './flowSlice.js';
import modelConfigReducer from './modelConfigSlice.js';
import commentaryReducer, { type CommentaryState } from './commentarySlice.js';
import analysisReducer, { type AnalysisState } from './analysisSlice.js';

const CACHE_KEY = 'frame-sight:flow-cache';
const COMMENTARY_CACHE_KEY = 'frame-sight:commentary-cache';
const ANALYSIS_CACHE_KEY = 'frame-sight:analysis-cache';
/** commentary 缓存结构版本，结构不兼容时递增，旧缓存直接丢弃 */
const COMMENTARY_CACHE_VERSION = 2;
const SAVE_DEBOUNCE_MS = 500;

export interface RootState {
  flow: FlowState;
  modelConfig: ReturnType<typeof modelConfigReducer>;
  commentary: CommentaryState;
  analysis: AnalysisState;
}

export const store = configureStore({
  reducer: {
    flow: flowReducer,
    modelConfig: modelConfigReducer,
    commentary: commentaryReducer,
    analysis: analysisReducer,
  },
});

let flowSaveTimer: ReturnType<typeof setTimeout> | null = null;
let commentarySaveTimer: ReturnType<typeof setTimeout> | null = null;
let analysisSaveTimer: ReturnType<typeof setTimeout> | null = null;
/** 超配额等写入失败只告警一次的 key 集合 */
const writeWarnedKeys = new Set<string>();

function writeCache(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch (err) {
    if (!writeWarnedKeys.has(key)) {
      writeWarnedKeys.add(key);
      console.warn(`[store] 本地缓存写入失败（可能超出配额）：${key}`, err);
    }
  }
}

function saveFlowCache(): void {
  writeCache(CACHE_KEY, JSON.stringify({ flow: store.getState().flow }));
}

function saveCommentaryCache(): void {
  writeCache(
    COMMENTARY_CACHE_KEY,
    JSON.stringify({ version: COMMENTARY_CACHE_VERSION, commentary: store.getState().commentary }),
  );
}

function saveAnalysisCache(): void {
  writeCache(ANALYSIS_CACHE_KEY, JSON.stringify({ analysis: store.getState().analysis }));
}

/** 防抖写入本地缓存；卸载前由 cacheFlush 兜底。 */
export function cacheSave(): void {
  if (flowSaveTimer) clearTimeout(flowSaveTimer);
  flowSaveTimer = setTimeout(() => {
    flowSaveTimer = null;
    saveFlowCache();
  }, SAVE_DEBOUNCE_MS);
  if (commentarySaveTimer) clearTimeout(commentarySaveTimer);
  commentarySaveTimer = setTimeout(() => {
    commentarySaveTimer = null;
    saveCommentaryCache();
  }, SAVE_DEBOUNCE_MS);
  if (analysisSaveTimer) clearTimeout(analysisSaveTimer);
  analysisSaveTimer = setTimeout(() => {
    analysisSaveTimer = null;
    saveAnalysisCache();
  }, SAVE_DEBOUNCE_MS);
}

/** 立即落盘所有待写入的缓存。 */
export function cacheFlush(): void {
  if (flowSaveTimer) {
    clearTimeout(flowSaveTimer);
    flowSaveTimer = null;
  }
  if (commentarySaveTimer) {
    clearTimeout(commentarySaveTimer);
    commentarySaveTimer = null;
  }
  if (analysisSaveTimer) {
    clearTimeout(analysisSaveTimer);
    analysisSaveTimer = null;
  }
  saveFlowCache();
  saveCommentaryCache();
  saveAnalysisCache();
}

export function cacheLoad(): void {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      if (data?.flow) {
        store.dispatch({ type: 'flow/restoreState', payload: data.flow });
      }
    }
  } catch {
    // ignore
  }
  try {
    const raw = localStorage.getItem(COMMENTARY_CACHE_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      // 版本不符的旧缓存直接丢弃
      if (data?.version === COMMENTARY_CACHE_VERSION && data?.commentary) {
        store.dispatch({ type: 'commentary/restoreCommentaryState', payload: data.commentary });
      }
    }
  } catch {
    // ignore
  }
  try {
    const raw = localStorage.getItem(ANALYSIS_CACHE_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      if (data?.analysis) {
        store.dispatch({ type: 'analysis/restoreAnalysisState', payload: data.analysis });
      }
    }
  } catch {
    // ignore
  }
}

// 自动订阅保存
store.subscribe(() => {
  cacheSave();
});

// 卸载前同步兜底落盘
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', cacheFlush);
  window.addEventListener('pagehide', cacheFlush);
}

export type AppDispatch = typeof store.dispatch;
export { selectAgentSessionsSorted };
