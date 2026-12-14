import { getFeedback } from './feedback.js';
import {
  getPartSegmentEntries,
  normalizeSegmentComposeKind,
  getSegmentTimeRange,
  segmentKey,
  voiceKey,
  tryParseScriptParts,
  tryNormalizeScriptJsonTimestamps,
  extractJsonFromLlmText,
  parseTimeToMs,
  msToHmsMs,
  type ScriptPart,
  type ScriptSegment,
  type ScriptTimestamp,
} from '../../types/script.js';
import {
  buildStructuredReportPromptText,
  buildPlotBreakdownPrompt,
  buildGoldenHookPromptText,
  buildSegmentPartPrompt,
  buildScriptPromptText,
  computeSegmentBudgetSeconds,
  SCRIPT_CONTINUATION_USER_TEXT,
  SCRIPT_CONTINUATION_USER_TEXT_NO_THINKING,
  SRT_TRANSCRIBE_PROMPT,
  SRT_TRANSCRIBE_CONTINUATION_USER_TEXT,
  SRT_TRANSCRIBE_MAX_TOKENS,
  SRT_MAX_CONTINUATION_ROUNDS,
  STRUCTURED_REPORT_MAX_TOKENS,
  PLOT_BREAKDOWN_MAX_TOKENS,
  SCRIPT_MAX_TOKENS_PER_ROUND,
  SCRIPT_MAX_CONTINUATION_ROUNDS,
  MAX_GOLDEN_HOOK_ZERO_START_RETRY_COUNT,
  MAX_SEGMENT_TIMESTAMP_RETRY_COUNT,
  SEGMENT_PARALLEL_LIMIT,
} from './step1Prompts.js';
import { resolveModelChatEndpoint } from '../../utils/modelChatEndpoint.js';
import type { ModelConfig } from '../../types/modelConfig.js';
import {
  COMMENTARY_MODEL_SLOTS,
  modelHasCapability,
  resolveModelSlot,
  type CommentaryModelSlot,
} from './modelSlots.js';
import {
  setStructuredReport,
  setStep1Srt,
  setScript,
  setStreamingScriptText,
  setScriptGenerating,
  setCurrentStep,
  type CommentaryState,
} from '../../store/commentarySlice.js';
import { isAnalysisUsable, selectAnalysisRecordByPath } from '../../store/analysisSlice.js';
import type { store } from '../../store/index.js';

type AppStore = typeof store;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('cancelled');
}

/** fetch 的 AbortError 归一化为 'cancelled'，供上层统一识别 */
function rethrowAbortAsCancelled(e: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) throw new Error('cancelled');
  throw e;
}

export async function streamChatCompletion(opts: {
  apiBase: string;
  apiKey: string;
  model: string;
  messages: Array<Record<string, unknown>>;
  maxTokens?: number;
  enableThinking?: boolean;
  /** 额外请求体字段，如 modalities: ['text']（SRT 转写） */
  extraBody?: Record<string, unknown>;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
}): Promise<{ text: string; finishReason?: string; usageTotalTokens?: number }> {
  const url = opts.apiBase.endsWith('/')
    ? opts.apiBase + 'chat/completions'
    : opts.apiBase + '/chat/completions';
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(opts.extraBody || {}),
  };
  if (opts.maxTokens != null) body.max_tokens = opts.maxTokens;
  if (opts.enableThinking) {
    body.enable_thinking = true;
    body.thinking = { type: 'enabled' };
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (e) {
    rethrowAbortAsCancelled(e, opts.signal);
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`LLM ${res.status}: ${t.slice(0, 200)}`);
  }
  /** usage 归一化：优先 total_tokens，缺失时 prompt+completion 求和（对齐 VP usageTotalTokens） */
  const readUsageTotal = (usage: unknown): number | undefined => {
    if (!usage || typeof usage !== 'object') return undefined;
    const u = usage as { total_tokens?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown };
    const total = Number(u.total_tokens);
    const prompt = Number(u.prompt_tokens);
    const completion = Number(u.completion_tokens);
    if (Number.isFinite(total) && total >= 0) return total;
    if (Number.isFinite(prompt) && Number.isFinite(completion) && prompt >= 0 && completion >= 0) {
      return prompt + completion;
    }
    return undefined;
  };
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('event-stream') || !res.body) {
    const json = await res.json();
    const text = json?.choices?.[0]?.message?.content ?? '';
    opts.onDelta?.(text);
    return { text, finishReason: json?.choices?.[0]?.finish_reason, usageTotalTokens: readUsageTotal(json?.usage) };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let acc = '';
  let finishReason: string | undefined;
  let usageTotalTokens: number | undefined;
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (!t || t.startsWith(':') || t === 'data: [DONE]') continue;
        if (!t.startsWith('data:')) continue;
        try {
          const json = JSON.parse(t.slice(5).trim());
          const usage = readUsageTotal(json?.usage);
          if (usage != null) usageTotalTokens = usage;
          const delta =
            json?.choices?.[0]?.delta?.content ??
            json?.choices?.[0]?.message?.content ??
            '';
          if (delta) {
            acc += delta;
            opts.onDelta?.(acc);
          }
          if (json?.choices?.[0]?.finish_reason) {
            finishReason = json.choices[0].finish_reason;
          }
        } catch {
          // ignore partial json
        }
      }
    }
  } catch (e) {
    rethrowAbortAsCancelled(e, opts.signal);
  }
  return { text: acc, finishReason, usageTotalTokens };
}

/** 底层实为流式请求（兼容面更广），聚合完整文本后返回，行为等同一次性非流式调用。 */
async function callChatCompletionText(opts: {
  apiBase: string;
  apiKey: string;
  model: string;
  messages: Array<Record<string, unknown>>;
  maxTokens?: number;
  enableThinking?: boolean;
  extraBody?: Record<string, unknown>;
  signal?: AbortSignal;
  onUsage?: (totalTokens: number) => void;
}): Promise<string> {
  const { text, usageTotalTokens } = await streamChatCompletion(opts);
  if (usageTotalTokens != null) opts.onUsage?.(usageTotalTokens);
  return text.trim();
}

async function callModelTextContinuation(opts: {
  apiBase: string;
  apiKey: string;
  model: string;
  fullPromptText: string;
  enableThinking?: boolean;
  signal?: AbortSignal;
  onUsage?: (totalTokens: number) => void;
  onDelta?: (text: string) => void;
}): Promise<string> {
  const messages: Array<Record<string, unknown>> = [
    { role: 'user', content: opts.fullPromptText },
  ];
  const { message } = getFeedback();
  // 续写文案与 enableThinking 实际行为对齐：仅开启深度思考的模型提示「保持深度思考」
  const continuationText = opts.enableThinking
    ? SCRIPT_CONTINUATION_USER_TEXT
    : SCRIPT_CONTINUATION_USER_TEXT_NO_THINKING;
  let accumulated = '';
  try {
    for (let round = 0; round < SCRIPT_MAX_CONTINUATION_ROUNDS; round++) {
      throwIfAborted(opts.signal);
      const before = accumulated;
      const { text, finishReason, usageTotalTokens } = await streamChatCompletion({
        apiBase: opts.apiBase,
        apiKey: opts.apiKey,
        model: opts.model,
        messages,
        maxTokens: SCRIPT_MAX_TOKENS_PER_ROUND,
        enableThinking: opts.enableThinking,
        signal: opts.signal,
        onDelta: (roundFull) => opts.onDelta?.(before + roundFull),
      });
      if (usageTotalTokens != null) opts.onUsage?.(usageTotalTokens);
      if (finishReason === 'content_filter' || finishReason === 'safety') {
        throw new Error('模型因安全策略未输出完整内容，请调整需求后重试');
      }
      accumulated = before + text;
      const truncated =
        finishReason === 'length' ||
        finishReason === 'max_tokens' ||
        (!finishReason && text.length >= SCRIPT_MAX_TOKENS_PER_ROUND * 0.9);
      if (!truncated) {
        break;
      }
      messages.push({ role: 'assistant', content: text });
      messages.push({ role: 'user', content: continuationText });
      message.loading({ content: '脚本截断续写中…', key: 'vp-continuation', duration: 0 });
    }
    return accumulated;
  } finally {
    message.destroy('vp-continuation');
  }
}

function maxTimeText(durationSec?: number | null): string {
  return msToHmsMs(Math.max(0, Math.floor((durationSec ?? 0) * 1000)));
}

/** 与 parseTimeToMs 同口径的严格格式校验：垃圾字符串会判非法（parseTimeToMs 对其返回 0，无法区分）。 */
const TIME_TEXT_RE = /^(\d+):(\d+)(?::(\d+))?(?:\.(\d{1,3}))?$/;

function isValidTimeValue(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'string') return false;
  return TIME_TEXT_RE.test(v.trim());
}

/** 按 getSegmentTimeRange 相同的字段优先级取原始 start/end 值，用于格式校验。 */
function getSegmentRawTimeValues(seg: ScriptSegment): { start?: unknown; end?: unknown } {
  const vt = (seg.video_timestamp ?? (seg as { videoTimestamp?: ScriptTimestamp }).videoTimestamp) as
    | ScriptTimestamp
    | undefined;
  if (vt && (vt.start != null || vt.end != null)) return { start: vt.start, end: vt.end };
  const st = seg.start_time ?? (seg as { startTime?: unknown }).startTime;
  const et = seg.end_time ?? (seg as { endTime?: unknown }).endTime;
  if (st != null || et != null) return { start: st, end: et };
  if (seg.start != null || seg.end != null) return { start: seg.start, end: seg.end };
  const ts = seg.timestamp;
  if (typeof ts === 'string') {
    const m = ts.match(
      /^(\d{1,2}:\d{2}(?::\d{2})?)\s*[-~–—]\s*(\d{1,2}:\d{2}(?::\d{2})?)$/,
    );
    if (m) return { start: m[1], end: m[2] };
    return { start: ts, end: undefined };
  }
  return {};
}

function validateSegmentTimestamps(
  parts: ScriptPart[] | ScriptSegment[],
  totalDurationMs: number,
): string[] {
  const issues: string[] = [];
  const walk = (seg: ScriptSegment, path: string) => {
    const raw = getSegmentRawTimeValues(seg);
    if (!isValidTimeValue(raw.start) || !isValidTimeValue(raw.end)) {
      issues.push(`${path} 时间格式非法 start=${String(raw.start)} end=${String(raw.end)}`);
      return;
    }
    const range = getSegmentTimeRange(seg);
    if (range.endMs <= range.startMs) {
      issues.push(`${path} 时间区间非法 end<=start（${range.startMs} >= ${range.endMs}）`);
      return;
    }
    // 总时长未知时跳过范围校验（由调用方提示用户）
    if (totalDurationMs > 0) {
      if (range.startMs < 0) issues.push(`${path} before_start ${range.startMs}`);
      if (range.endMs > totalDurationMs + 50) {
        issues.push(`${path} after_end ${range.endMs} > ${totalDurationMs}`);
      }
    }
  };
  if (Array.isArray(parts) && parts.length && 'video_timestamp' in (parts[0] as ScriptSegment)) {
    (parts as ScriptSegment[]).forEach((s, i) => walk(s, `item[${i}]`));
    return issues.slice(0, 5);
  }
  (parts as ScriptPart[]).forEach((part, pi) => {
    getPartSegmentEntries(part).forEach((s, si) => walk(s, `part[${pi}].seg[${si}]`));
  });
  return issues.slice(0, 5);
}

async function callModelWithSegmentRetry(
  base: {
    apiBase: string;
    apiKey: string;
    model: string;
    fullPromptText: string;
    enableThinking?: boolean;
    signal?: AbortSignal;
    onUsage?: (totalTokens: number) => void;
    onDelta?: (t: string) => void;
  },
  segmentIndex: number,
  totalDurationMs: number,
  onRetry?: (attempt: number) => void,
): Promise<string> {
  let prompt = base.fullPromptText;
  for (let i = 0; i < MAX_SEGMENT_TIMESTAMP_RETRY_COUNT; i++) {
    throwIfAborted(base.signal);
    const raw = await callModelTextContinuation({ ...base, fullPromptText: prompt });
    const stripped = extractJsonFromLlmText(raw);
    let parsed: unknown;
    let parseError = '';
    try {
      parsed = JSON.parse(stripped);
    } catch (e) {
      parsed = null;
      parseError = e instanceof Error ? e.message : String(e);
    }
    if (parsed == null) {
      // JSON 解析失败同样走重试，把解析错误写进提示
      prompt =
        base.fullPromptText +
        `\n\n注意：上次生成的第 ${segmentIndex} 段输出不是合法 JSON（解析失败：${parseError.slice(0, 120)}）。请只输出完整合法的 JSON 数组，不要输出 Markdown 代码块或任何解释文字。`;
      onRetry?.(i + 1);
      continue;
    }
    const issues = validateSegmentTimestamps(parsed as ScriptPart[], totalDurationMs);
    if (!issues.length) return raw;
    prompt =
      base.fullPromptText +
      `\n\n注意：上次生成的第 ${segmentIndex} 段解说中存在超出原视频范围或无法解析的时间戳。原视频时间范围是 [00:00:00.000, ${maxTimeText(totalDurationMs / 1000)}]，请重新生成本段，确保所有 video_timestamp / start_time / end_time / timestamp 都在范围内。发现的问题：${issues.join('；')}。`;
    onRetry?.(i + 1);
  }
  throw new Error(`第 ${segmentIndex} 段脚本多次生成后仍无法通过 JSON 解析或时间戳校验`);
}

/** Step1 脚本生成的阶段状态 */
export type Step1StageStatus = 'running' | 'done' | 'error' | 'skipped';

/** Step1 脚本生成的阶段事件（用于生成过程透明化展示） */
export interface Step1StageEvent {
  /** 'prepare' | 'srt' | 'report' | 'plot' | 'hook' | 'segments' | 'finalize' */
  stage: string;
  status: Step1StageStatus;
  /** 进度说明，如「分段 2/5」「重试第 3 次」 */
  message?: string;
  /** 该阶段写盘的中间产物文件名 */
  artifactName?: string;
}

/** 中间产物写盘：失败仅告警，不得中断生成流程 */
async function writeStep1ArtifactSafe(
  preparedId: string | undefined,
  name: string,
  content: string,
): Promise<void> {
  if (!preparedId) {
    console.warn(`[step1] 无 preparedId，跳过产物写盘：${name}`);
    return;
  }
  try {
    await window.viewPoint.writeStep1Artifact({ preparedId, name, content });
  } catch (e) {
    console.warn(`[step1] 产物缓存写盘失败：${name}`, e);
    getFeedback().message.warning(`产物缓存写盘失败：${name}`);
  }
}

export interface GenerateScriptDeps {
  store: AppStore;
  getState: () => ReturnType<AppStore['getState']>;
  modelConfig: ModelConfig | undefined;
  signal?: AbortSignal;
  /** 阶段事件回调：生成过程透明化弹窗据此渲染 */
  onStageEvent?: (e: Step1StageEvent) => void;
  /** 各阶段 LLM token 用量累计回调（参数为累计总量） */
  onTokenUsage?: (totalTokens: number) => void;
  options?: {
    /** 一键生成时置 true：脚本完成后不自动跳到 Step2 */
    suppressAutoAdvance?: boolean;
  };
}

export function needsCommentaryReport(state: Pick<
  CommentaryState,
  'inputPath' | 'localVideoPath' | 'structuredReport' | 'structuredReportSourceVideoLink'
>): boolean {
  const identity = state.localVideoPath || state.inputPath;
  return !state.structuredReport || state.structuredReportSourceVideoLink !== identity;
}

export async function readSharedCommentaryAnalysis(
  store: AppStore,
  filePath: string,
): Promise<{ sourceLink: string; report: string; srt: string } | null> {
  const record = selectAnalysisRecordByPath(store.getState(), filePath);
  if (!record || !isAnalysisUsable(record.status)) return null;
  const cached = await window.viewPoint.getReportCache({ filePath: record.filePath, size: record.fileSize });
  if (!cached.hit || !cached.report?.trim() || !cached.srt?.trim()) {
    throw new Error('共享分析内容缺失，请先在分析列表重新分析');
  }
  return { sourceLink: record.filePath, report: cached.report, srt: cached.srt };
}

async function mapLimit<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  let failed = false;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      if (failed) return;
      const i = cursor++;
      if (i >= items.length) return;
      try {
        await worker(items[i], i);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  });
  await Promise.all(runners);
}

function resolveEndpoint(modelRef: string, config: ModelConfig | undefined) {
  const ep = resolveModelChatEndpoint(modelRef, config);
  if (!ep?.apiKey) throw new Error(`未配置模型：${modelRef || '(空)'}，请先在设置中配置`);
  return ep;
}

function resolveSlotEndpoint(
  slot: CommentaryModelSlot,
  state: { llmModels: import('../../store/commentarySlice.js').CommentaryLlmModels },
  analysisModels: ModelConfig['analysisModels'],
  config: ModelConfig | undefined,
) {
  const meta = COMMENTARY_MODEL_SLOTS.find((s) => s.key === slot);
  let ref = (state.llmModels?.[slot] || '').trim();
  if (!ref && meta?.analysisFallback) {
    const fallback = (analysisModels?.[meta.analysisFallback] || '').trim();
    if (fallback) {
      // 设置页分析模型作为 fallback 时同样要求引用有效且能力匹配
      const r = resolveModelSlot(fallback, config?.platforms);
      if (r.status === 'ok' && modelHasCapability(r.capability, meta.inputCapability)) {
        ref = fallback;
      }
    }
  }
  return resolveEndpoint(ref, config);
}

/** 压缩上传分辨率档位（Step1 压缩 UI 与上传前压缩共用） */
export const COMPRESS_RESOLUTION_DIMS: Record<string, { w: number; h: number }> = {
  '1080p': { w: 1920, h: 1080 },
  '720p': { w: 1280, h: 720 },
  '540p': { w: 960, h: 540 },
  '360p': { w: 640, h: 360 },
};

// ── SRT 富信息解析与时间点吸附（移植自 view-point UploadAndScriptPanel） ──────

export interface SrtCue {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
  speaker?: string;
  soundEffect?: string;
  emotion?: string;
  weight?: number;
  sourceIndex?: number;
}

function parseSrtTimestampToMs(raw: string): number {
  const s = String(raw || '').trim();
  const m3 = s.match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})$/); // HH:MM:SS.mmm
  if (m3) {
    const hh = Number(m3[1]);
    const mm = Number(m3[2]);
    const ss = Number(m3[3]);
    const ms = Number(m3[4]);
    return Math.max(0, ((hh * 60 + mm) * 60 + ss) * 1000 + ms);
  }
  const m2 = s.match(/^(\d{1,2}):(\d{2})[,.](\d{3})$/); // MM:SS.mmm
  if (m2) {
    const mm = Number(m2[1]);
    const ss = Number(m2[2]);
    const ms = Number(m2[3]);
    return Math.max(0, (mm * 60 + ss) * 1000 + ms);
  }
  return 0;
}

/** 解析 SRT 富信息：优先 JSON（i,p,t,y,q,w,s），兜底 JSON-like 文本与标准 SRT 字幕块。 */
export function parseSrtCues(text: string): SrtCue[] {
  let normalizedText = String(text || '').replace(/\r/g, '').trim();
  // 兼容“被转义的整段字符串”返回：例如包含 \\n、\\\" 的 JSON 字符串
  if (normalizedText && (normalizedText.includes('\\n') || normalizedText.includes('\\"'))) {
    try {
      let decoded = '';
      if (normalizedText.startsWith('"') && normalizedText.endsWith('"')) {
        const parsed = JSON.parse(normalizedText);
        decoded = typeof parsed === 'string' ? parsed : '';
      } else {
        decoded = normalizedText
          .replace(/\\n/g, '\n')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
      const next = String(decoded || '').replace(/\r/g, '').trim();
      if (next) normalizedText = next;
    } catch {
      // 解码失败则继续用原文
    }
  }
  const blocks = normalizedText.split(/\n\s*\n/);
  const cues: SrtCue[] = [];
  const pushCue = (
    startMs: number,
    endMs: number,
    content: string,
    meta?: { speaker?: string; soundEffect?: string; emotion?: string; weight?: number; sourceIndex?: number },
  ) => {
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return;
    const textLine = String(content || '').trim();
    if (!textLine) return;
    cues.push({
      index: cues.length + 1,
      startMs,
      endMs,
      text: textLine,
      speaker: meta?.speaker,
      soundEffect: meta?.soundEffect,
      emotion: meta?.emotion,
      weight: meta?.weight,
      sourceIndex: meta?.sourceIndex,
    });
  };

  // 优先：严格 JSON 结构（数组或单对象）
  const tryParseJson = (raw: string): unknown => {
    const t = raw.trim();
    if (!t) return null;
    const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const payload = fenced ? fenced[1].trim() : t;
    try {
      return JSON.parse(payload);
    } catch {
      return null;
    }
  };
  const jsonParsed = tryParseJson(normalizedText);
  const jsonItems = Array.isArray(jsonParsed) ? jsonParsed : (jsonParsed && typeof jsonParsed === 'object' ? [jsonParsed] : []);
  if (jsonItems.length) {
    for (const item of jsonItems) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const timeRaw = String(row.s ?? '').trim();
      const m = timeRaw.match(/(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})/);
      if (!m) continue;
      const content = String(row.t ?? row.p ?? '').trim();
      const weightRaw = Number(row.w);
      pushCue(
        parseSrtTimestampToMs(m[1]),
        parseSrtTimestampToMs(m[2]),
        content,
        {
          speaker: String(row.p ?? '').trim() || undefined,
          soundEffect: String(row.y ?? '').trim() || undefined,
          emotion: String(row.q ?? '').trim() || undefined,
          weight: Number.isFinite(weightRaw) ? Math.max(1, Math.min(10, Math.round(weightRaw))) : undefined,
          sourceIndex: Number.isFinite(Number(row.i)) ? Number(row.i) : undefined,
        },
      );
    }
    if (cues.length) return cues;
  }

  // JSON-like 文本兜底：从任意位置提取 "s" 与最近的 "t"
  const looseTimeMatches = Array.from(
    normalizedText.matchAll(/["']?s["']?\s*[:：]\s*["']?(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})["']?/g),
  );
  if (looseTimeMatches.length) {
    for (const m of looseTimeMatches) {
      const idx = m.index ?? 0;
      const scope = normalizedText.slice(Math.max(0, idx - 400), idx + 40);
      const tMatches = Array.from(scope.matchAll(/["']?t["']?\s*[:：]\s*["']?([^"\n\r,}]+)["']?/g));
      const content = (tMatches[tMatches.length - 1]?.[1] || '').trim() || '无台词';
      cues.push({
        index: cues.length + 1,
        startMs: parseSrtTimestampToMs(m[1]),
        endMs: parseSrtTimestampToMs(m[2]),
        text: content,
      });
    }
    if (cues.length) return cues;
  }

  // 新格式（JSON对象行）：s:HH:MM:SS.mmm-->HH:MM:SS.mmm
  const richMatches = Array.from(
    normalizedText.matchAll(/^\s*(?:"?s"?)\s*[:：]\s*"?(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})"?\s*,?\s*$/gm),
  );
  if (richMatches.length) {
    for (let i = 0; i < richMatches.length; i += 1) {
      const cur = richMatches[i];
      const startIdx = cur.index ?? 0;
      const endIdx = i < richMatches.length - 1 ? (richMatches[i + 1].index ?? normalizedText.length) : normalizedText.length;
      const block = normalizedText.slice(startIdx, endIdx);
      const speechMatch = block.match(/^\s*(?:"?t"?)\s*[:：]\s*"?(.+?)"?\s*,?\s*$/m);
      const roleMatch = block.match(/^\s*(?:"?p"?)\s*[:：]\s*"?(.+?)"?\s*,?\s*$/m);
      const fallbackLine = block
        .split('\n')
        .map((it) => it.trim())
        .find((it) => it && !/^\s*[{}]\s*$/.test(it) && !/^\s*(?:"?s"?\s*[:：])/.test(it));
      const content = speechMatch?.[1]?.trim() || roleMatch?.[1]?.trim() || fallbackLine || '';
      pushCue(parseSrtTimestampToMs(cur[1]), parseSrtTimestampToMs(cur[2]), content);
    }
    if (cues.length) return cues;
  }

  // 旧格式：标准字幕块
  for (const block of blocks) {
    const lines = block.split('\n').map((it) => it.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const timeLineIdx = lines.findIndex((ln) => ln.includes('-->'));
    if (timeLineIdx === -1) continue;
    const timeLine = lines[timeLineIdx];
    const [lhs, rhs] = timeLine.split('-->').map((it) => it.trim());
    const startMs = parseSrtTimestampToMs(lhs);
    const endMs = parseSrtTimestampToMs(rhs);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    const content = lines.slice(timeLineIdx + 1).join(' ').trim();
    if (!content) continue;
    cues.push({ index: cues.length + 1, startMs, endMs, text: content });
  }
  return cues;
}

function toSrtTime(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  const h = Math.floor(safe / 3600000);
  const m = Math.floor((safe % 3600000) / 60000);
  const s = Math.floor((safe % 60000) / 1000);
  const milli = safe % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(milli).padStart(3, '0')}`;
}

function toHmsMsDot(ms: number): string {
  return toSrtTime(ms).replace(',', '.');
}

/** 由 cue 首尾节点生成相邻节点中点序列（结构化报告时间段的合法取值集合）。 */
export function buildSrtMidpoints(cues: SrtCue[]): number[] {
  const nodes = Array.from(
    new Set(
      cues
        .flatMap((cue) => [cue.startMs, cue.endMs])
        .filter((n) => Number.isFinite(n) && n >= 0),
    ),
  ).sort((a, b) => a - b);
  const mids: number[] = [];
  for (let i = 0; i < nodes.length - 1; i += 1) {
    mids.push(Math.floor((nodes[i] + nodes[i + 1]) / 2));
  }
  return Array.from(new Set(mids)).sort((a, b) => a - b);
}

/** 吸附到最近的合法时间点。 */
export function snapToNearestPoint(points: number[], targetMs: number): number {
  let best = points[0];
  let bestDiff = Math.abs(points[0] - targetMs);
  for (let i = 1; i < points.length; i += 1) {
    const d = Math.abs(points[i] - targetMs);
    if (d < bestDiff) {
      best = points[i];
      bestDiff = d;
    }
  }
  return best;
}

function parseReportLine(line: string): string[] {
  const t = String(line || '').trim();
  if (!t) return [];
  if (t.includes('|')) return t.split('|').map((it) => it.trim());
  // 兼容旧数据：仍支持逗号分隔
  return t.split(',').map((it) => it.trim());
}

function parseHmsMsToMs(raw: string): number {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})$/);
  if (!m) return NaN;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3]);
  const milli = Number(m[4]);
  if (![hh, mm, ss, milli].every(Number.isFinite)) return NaN;
  return Math.max(0, ((hh * 60 + mm) * 60 + ss) * 1000 + milli);
}

function parseReportTimeRangeMs(raw: string): { startMs: number; endMs: number } | null {
  const t = String(raw || '').trim();
  const m = t.match(/(\d{2,}:\d{2}:\d{2}[,.]\d{3})\s*-\s*(\d{2,}:\d{2}:\d{2}[,.]\d{3})/);
  if (!m) return null;
  const startMs = parseHmsMsToMs(m[1]);
  const endMs = parseHmsMsToMs(m[2]);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return { startMs, endMs };
}

/** 报告产出后校正：把每行「时间段」吸附到最近的 SRT 相邻节点中点。 */
export function normalizeReportTimeToSrtMidpoints(reportText: string, midpoints: number[]): string {
  if (!midpoints.length) throw new Error('当前分段缺少可用的 SRT 时间节点中点，无法规范时间段');
  const lines = String(reportText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const headerCols = parseReportLine(lines[0]).map((it) => it.toLowerCase());
  const expected = ['时间段', '画面元素', '情绪', '重要程度'];
  const expectedLegacy = ['start_end_sec', 'visual', 'mood', 'importance'];
  const expectedLegacy5 = ['时间段', '画面元素', '台词', '情绪', '重要程度'];
  const hasHeader = expected.every((k, idx) => headerCols[idx] === k)
    || expectedLegacy.every((k, idx) => headerCols[idx] === k)
    || expectedLegacy5.every((k, idx) => headerCols[idx] === k);
  const headerLine = hasHeader ? lines[0] : '时间段|画面元素|情绪|重要程度';
  const dataLines = hasHeader ? lines.slice(1) : lines;
  const normalizedData = dataLines.map((line, idx) => {
    const parts = parseReportLine(line);
    if (!parts.length) return '';
    const parsedRange = parseReportTimeRangeMs(parts[0]);
    const fallbackPoint = midpoints[Math.min(idx, midpoints.length - 1)];
    let startPoint = fallbackPoint;
    let endPoint = fallbackPoint;
    if (parsedRange) {
      startPoint = snapToNearestPoint(midpoints, parsedRange.startMs);
      endPoint = snapToNearestPoint(midpoints, parsedRange.endMs);
    }
    if (endPoint < startPoint) {
      const tmp = startPoint;
      startPoint = endPoint;
      endPoint = tmp;
    }
    parts[0] = `${toHmsMsDot(startPoint)}-${toHmsMsDot(endPoint)}`;
    return parts.join('|');
  }).filter(Boolean);
  return [headerLine, ...normalizedData].join('\n');
}

/** cue → 结构化字幕块文本（i/p/t/y/q/w/s 行格式），注入分段报告 prompt。 */
export function cuesToSubtitleBlocks(cues: SrtCue[]): string {
  return cues
    .map((cue, idx) => {
      const i = Number.isFinite(cue.sourceIndex as number) ? Number(cue.sourceIndex) : idx + 1;
      const p = (cue.speaker || '').trim() || '未知';
      const t = (cue.text || '').trim() || '无台词';
      const y = (cue.soundEffect || '').trim() || '无明显音效';
      const q = (cue.emotion || '').trim() || '无明显情绪';
      const w = Number.isFinite(cue.weight as number) ? Math.max(1, Math.min(10, Math.round(Number(cue.weight)))) : 5;
      const s = `${toHmsMsDot(cue.startMs)} --> ${toHmsMsDot(cue.endMs)}`;
      return [`i:${i}`, `p:${p}`, `t:${t}`, `y:${y}`, `q:${q}`, `w:${w}`, `s:${s}`].join('\n');
    })
    .join('\n\n');
}

export interface SrtRange {
  startMs: number;
  endMs: number;
  cues: SrtCue[];
}

/**
 * 按 600s 上限分段：理想均分切点吸附最近的 SRT cue 边界（相邻切点间隔 ≥ 1s），
 * 每段携带与时间段相交的 cue 列表。无可用 cue 时退回理想均分。
 */
export function buildSrtRanges(cues: SrtCue[], totalSec: number): SrtRange[] {
  const total = Math.max(1, Math.ceil(totalSec));
  const segmentCount = Math.max(1, Math.ceil(total / 600));
  if (segmentCount <= 1) {
    return [{ startMs: 0, endMs: total * 1000, cues }];
  }
  const cutPointsMs: number[] = [0];
  for (let i = 1; i < segmentCount; i += 1) {
    const ideal = Math.floor((i * total * 1000) / segmentCount);
    let best = ideal;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const cue of cues) {
      for (const candidate of [cue.startMs, cue.endMs]) {
        if (candidate <= cutPointsMs[cutPointsMs.length - 1] + 1000) continue;
        const d = Math.abs(candidate - ideal);
        if (d < bestDelta) {
          bestDelta = d;
          best = candidate;
        }
      }
    }
    cutPointsMs.push(best);
  }
  cutPointsMs.push(total * 1000);
  const ranges: SrtRange[] = [];
  for (let i = 0; i < cutPointsMs.length - 1; i += 1) {
    const startMs = cutPointsMs[i];
    const endMs = Math.max(startMs + 1000, cutPointsMs[i + 1]);
    const segCues = cues.filter((cue) => cue.endMs > startMs && cue.startMs < endMs);
    ranges.push({ startMs, endMs, cues: segCues });
  }
  return ranges;
}

/** 剧情拆解解析归一化：过滤非法项，segment_index 缺失兜底为 idx+1（移植自 VP:261-298）。 */
export function parsePlotBreakdownJson(
  raw: string,
): { contentTitle?: string; segments: Array<{ segment_index: number; title: string; summary: string; report_time_hint?: string }> } | null {
  try {
    const o = JSON.parse(extractJsonFromLlmText(raw)) as { content_title?: unknown; plot_segments?: unknown };
    if (!Array.isArray(o.plot_segments) || o.plot_segments.length === 0) return null;
    const segs = o.plot_segments
      .map((it, idx) => {
        if (!it || typeof it !== 'object') return null;
        const s = it as Record<string, unknown>;
        const title = String(s.title ?? '').trim();
        const summary = String(s.summary ?? '').trim();
        if (!title || !summary) return null;
        const si = Number(s.segment_index);
        return {
          segment_index: Number.isFinite(si) ? si : idx + 1,
          title,
          summary,
          report_time_hint: s.report_time_hint != null ? String(s.report_time_hint) : undefined,
        };
      })
      .filter(Boolean) as Array<{ segment_index: number; title: string; summary: string; report_time_hint?: string }>;
    const rawContentTitle = String(o.content_title ?? '').trim();
    const normalizedContentTitle = rawContentTitle
      .replace(/[\p{P}\p{S}]/gu, '')
      .replace(/\s+/g, '')
      .slice(0, 10);
    return segs.length
      ? {
          contentTitle: normalizedContentTitle || undefined,
          segments: segs,
        }
      : null;
  } catch {
    return null;
  }
}

/** JSON 数组转 SRT 文本 */
export function jsonTranscriptToSrt(jsonText: string): string {
  const raw = extractJsonFromLlmText(jsonText);
  let arr: Array<{ i?: number; t?: string; s?: string }>;
  try {
    arr = JSON.parse(raw);
  } catch {
    return '';
  }
  if (!Array.isArray(arr)) return '';
  return arr
    .map((item, idx) => {
      const range = String(item.s || '').replace(/\s/g, '');
      const parts = range.split('-->');
      if (parts.length !== 2) return '';
      const start = parts[0].replace(/\./g, ',');
      const end = parts[1].replace(/\./g, ',');
      return `${idx + 1}\n${start} --> ${end}\n${item.t || ''}\n`;
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * 整段 wav 转写：主进程暂无分段抽取能力，长音频输出被 max_tokens 截断时
 * 用「续写」prompt 接力补齐（时间戳天然为整段音频绝对时间，无需偏移）。
 */
async function requestSrtText(opts: {
  apiBase: string;
  apiKey: string;
  model: string;
  audioUrl: string;
  enableThinking?: boolean;
  signal?: AbortSignal;
  onUsage?: (totalTokens: number) => void;
}): Promise<string> {
  const messages: Array<Record<string, unknown>> = [
    {
      role: 'user',
      content: [
        { type: 'input_audio', input_audio: { data: opts.audioUrl, format: 'wav' } },
        { type: 'text', text: SRT_TRANSCRIBE_PROMPT },
      ],
    },
  ];
  const { message } = getFeedback();
  let accumulated = '';
  try {
    for (let round = 0; round < SRT_MAX_CONTINUATION_ROUNDS; round++) {
      throwIfAborted(opts.signal);
      const { text, usageTotalTokens } = await streamChatCompletion({
        apiBase: opts.apiBase,
        apiKey: opts.apiKey,
        model: opts.model,
        messages,
        maxTokens: SRT_TRANSCRIBE_MAX_TOKENS,
        enableThinking: opts.enableThinking,
        // 音频输入只要求文本输出，避免多模态输出通道浪费（对齐 VP:732）
        extraBody: { modalities: ['text'] },
        signal: opts.signal,
      });
      if (usageTotalTokens != null) opts.onUsage?.(usageTotalTokens);
      accumulated += text;
      let parsedOk = false;
      try {
        parsedOk = Array.isArray(JSON.parse(extractJsonFromLlmText(accumulated)));
      } catch {
        parsedOk = false;
      }
      if (parsedOk) return accumulated;
      if (round >= SRT_MAX_CONTINUATION_ROUNDS - 1) break;
      messages.push({ role: 'assistant', content: text });
      messages.push({ role: 'user', content: SRT_TRANSCRIBE_CONTINUATION_USER_TEXT });
      message.loading({ content: 'SRT 转写截断续写中…', key: 'vp-srt-continuation', duration: 0 });
    }
    throw new Error('SRT 转写结果多次续写后仍不是合法 JSON（可能音频过长或模型输出异常）');
  } finally {
    message.destroy('vp-srt-continuation');
  }
}

export async function generateCommentaryScript(deps: GenerateScriptDeps): Promise<void> {
  const { store: st, modelConfig, signal } = deps;
  const { message } = getFeedback();
  const state = st.getState().commentary;
  const inputPath = state.inputPath || state.localVideoPath;
  if (!inputPath) throw new Error('请先上传视频');
  if (!state.preparedId) throw new Error('缺少 preparedId：请先准备视频源');

  const identity = state.localVideoPath || inputPath;
  const needReport = needsCommentaryReport(state);

  const preparedId = state.preparedId;
  // 当前进行中的阶段：出错时据此定位 error 事件归属
  let currentStage = '';
  const emit = (e: Step1StageEvent) => {
    if (e.status === 'running') currentStage = e.stage;
    deps.onStageEvent?.(e);
  };
  const writeArtifact = (name: string, content: string) =>
    writeStep1ArtifactSafe(preparedId, name, content);
  // 各阶段 LLM token 用量累计，回调给页面展示
  let tokensUsed = 0;
  const addTokens = (n: number) => {
    if (!Number.isFinite(n) || n <= 0) return;
    tokensUsed += Math.max(0, Math.floor(n));
    deps.onTokenUsage?.(tokensUsed);
  };

  st.dispatch(setScriptGenerating({ running: true, progress: '准备中…' }));
  st.dispatch(setStreamingScriptText(''));
  // 原始 SRT JSON（富信息）：生成路径内在 SRT 阶段赋值；复用路径从产物缓存读回
  let srtRawForAnalysis = '';
  try {
    // 1) 结构化报告 + SRT
    throwIfAborted(signal);
    const sharedAnalysis = needReport
      ? await readSharedCommentaryAnalysis(st, state.localVideoPath || inputPath)
      : null;
    if (sharedAnalysis) {
      st.dispatch(setStructuredReport({ report: sharedAnalysis.report, sourceLink: sharedAnalysis.sourceLink }));
      st.dispatch(setStep1Srt(sharedAnalysis.srt));
    }
    if (needReport && !sharedAnalysis) {
      throwIfAborted(signal);
      st.dispatch(setScriptGenerating({ running: true, progress: '上传媒体…' }));
      emit({ stage: 'prepare', status: 'running', message: '上传媒体…' });
      let uploadPath = inputPath;
      if (state.compressForUploadEnabled) {
        const d = COMPRESS_RESOLUTION_DIMS[state.compressResolutionKey] || COMPRESS_RESOLUTION_DIMS['360p'];
        const compressed = await window.viewPoint.compressVideoForUpload({
          inputPath,
          width: d.w,
          height: d.h,
          fps: state.compressFps,
          bitrateKbps: state.compressBitrateKbps,
        });
        uploadPath = compressed.outputPath;
      }
      const up = await window.viewPoint.uploadCommentaryMedia(uploadPath);
      if (!up.url) throw new Error(up.error || '视频上传失败（请配置对象存储）');
      const videoUrl = up.url;

      st.dispatch(setScriptGenerating({ running: true, progress: '生成 SRT…' }));
      throwIfAborted(signal);
      const wav = await window.viewPoint.extractAudioToWav(inputPath);
      const audioUp = await window.viewPoint.uploadCommentaryMedia(wav.outputPath);
      if (!audioUp.url) {
        throw new Error(audioUp.error || '音频上传失败，无法生成 SRT');
      }
      await writeArtifact(
        'upload.json',
        JSON.stringify(
          {
            videoUrl,
            audioUrl: audioUp.url,
            compressed: !!state.compressForUploadEnabled,
            compressResolutionKey: state.compressForUploadEnabled ? state.compressResolutionKey : null,
            durationSeconds: state.localVideoDurationSeconds || 0,
          },
          null,
          2,
        ),
      );
      emit({ stage: 'prepare', status: 'done', artifactName: 'upload.json' });
      emit({ stage: 'srt', status: 'running' });
      const srtEp = resolveSlotEndpoint('step1SrtModel', state, modelConfig?.analysisModels, modelConfig);
      // srtRaw：模型原始 JSON（i,p,t,y,q,w,s 全字段），下游 prompt 与分段吸附均使用它；
      // srtText：纯 SRT 文本，仅用于展示与 Step7
      const srtRaw = await requestSrtText({
        apiBase: srtEp.apiBase,
        apiKey: srtEp.apiKey,
        model: srtEp.modelName,
        audioUrl: audioUp.url,
        enableThinking: srtEp.supportsThinking,
        signal,
        onUsage: addTokens,
      });
      srtRawForAnalysis = srtRaw;
      const srtText = jsonTranscriptToSrt(srtRaw);
      if (!srtText) throw new Error('SRT 为空');
      st.dispatch(setStep1Srt(srtText));
      await writeArtifact('srt.txt', srtText);
      emit({ stage: 'srt', status: 'done', artifactName: 'srt.txt' });
      // 原始 JSON 原样写盘，供下游复用与回看
      await writeArtifact('srt_raw.json', srtRaw);
      emit({ stage: 'srt', status: 'done', artifactName: 'srt_raw.json' });

      st.dispatch(setScriptGenerating({ running: true, progress: '生成结构化报告…' }));
      emit({ stage: 'report', status: 'running' });
      throwIfAborted(signal);
      const reportEp = resolveSlotEndpoint(
        'step1StructuredReportModel',
        state,
        modelConfig?.analysisModels,
        modelConfig,
      );

      const totalSec = state.localVideoDurationSeconds || 0;
      // 分段吸附所需的 SRT cue：优先用原始 JSON（含角色/音效/情绪/权重），解析失败退回纯 SRT 文本
      let srtCues: SrtCue[] = [];
      try {
        srtCues = parseSrtCues(srtRaw || st.getState().commentary.step1SrtText || '');
      } catch {
        srtCues = [];
      }
      /** 分段报告 prompt：基础模板 + 该段字幕块 + 时间段强约束（对齐 VP:2031-2040）；chunkRange 绝对时间注入保留共存 */
      const buildSegmentReportPrompt = (
        range: SrtRange,
        segIndex: number,
        segTotal: number,
        chunkRange?: { startSec: number; endSec: number },
      ): string => {
        const base = buildStructuredReportPromptText(totalSec, chunkRange);
        if (!range.cues.length) return base;
        return [
          base,
          '',
          `当前只分析第 ${segIndex}/${segTotal} 段，时间范围：${toHmsMsDot(range.startMs)} --> ${toHmsMsDot(range.endMs)}。`,
          '输出竖线分隔文本时，时间段必须使用“时:分:秒.毫秒”格式，例如 00:01:23.456-00:01:25.900。',
          '时间段限制（强约束）：只允许使用当前分段字幕块的相邻连续两端时间节点中点，不允许使用任何其他时间节点。',
          '请优先依据以下结构化字幕块与时间轴来输出结构化报告，保证时间段与字幕时间轴一致：',
          cuesToSubtitleBlocks(range.cues),
        ].join('\n');
      };
      /** 产出后把每行时间段吸附到最近的 SRT 节点中点；无可用中点时保留原文 */
      const normalizeReport = (raw: string, cues: SrtCue[]): string => {
        const midpoints = buildSrtMidpoints(cues);
        if (!midpoints.length) return raw;
        try {
          return normalizeReportTimeToSrtMidpoints(raw, midpoints);
        } catch (e) {
          console.warn('[step1] 报告时间段吸附失败，保留原始输出', e);
          return raw;
        }
      };
      const requestReportForUrl = async (promptText: string, url: string) =>
        callChatCompletionText({
          apiBase: reportEp.apiBase,
          apiKey: reportEp.apiKey,
          model: reportEp.modelName,
          maxTokens: STRUCTURED_REPORT_MAX_TOKENS,
          enableThinking: reportEp.supportsThinking,
          onUsage: addTokens,
          signal,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'video_url', video_url: { url }, fps: '2' },
                { type: 'text', text: promptText },
              ],
            },
          ],
        });

      let report = '';
      if (totalSec > 600 && state.preparedId) {
        // 超过 600s：理想均分切点吸附最近 SRT cue 边界后分段裁剪上传，并行拉片再合并
        const ranges = buildSrtRanges(srtCues, totalSec);
        const chunkUrls: Array<{ url: string; startSec: number; endSec: number } | null> =
          new Array(ranges.length).fill(null);
        const compressDims =
          COMPRESS_RESOLUTION_DIMS[state.compressResolutionKey] || COMPRESS_RESOLUTION_DIMS['360p'];
        // 分段裁剪 → 压缩（用户所选档位）→ 上传：mapLimit 并行（对齐 VP:1982-1996）
        await mapLimit(ranges, 2, async (range, i) => {
          throwIfAborted(signal);
          const clipped = await window.viewPoint.clipSegmentEx({
            preparedId: state.preparedId,
            partNumber: 0,
            segmentIndex: i,
            startMs: range.startMs,
            endMs: range.endMs,
            inputPath,
          });
          let clipUploadPath = clipped.outputPath;
          if (state.compressForUploadEnabled) {
            const compressed = await window.viewPoint.compressVideoForUpload({
              inputPath: clipped.outputPath,
              width: compressDims.w,
              height: compressDims.h,
              fps: state.compressFps,
              bitrateKbps: state.compressBitrateKbps,
            });
            clipUploadPath = compressed.outputPath;
          }
          const cu = await window.viewPoint.uploadCommentaryMedia(clipUploadPath);
          if (!cu.url) throw new Error(cu.error || `第 ${i + 1} 段上传失败`);
          chunkUrls[i] = {
            url: cu.url,
            startSec: range.startMs / 1000,
            endSec: range.endMs / 1000,
          };
        });
        const chunkReports: string[] = new Array(ranges.length);
        await mapLimit(ranges, 2, async (range, idx) => {
          throwIfAborted(signal);
          const chunk = chunkUrls[idx];
          if (!chunk) throw new Error(`第 ${idx + 1} 段缺少上传产物`);
          st.dispatch(
            setScriptGenerating({
              running: true,
              progress: `结构化报告 分段 ${idx + 1}/${ranges.length}…`,
            }),
          );
          emit({ stage: 'report', status: 'running', message: `分段 ${idx + 1}/${ranges.length}` });
          // chunkRange：传入本段在原片中的范围，让模型直接输出原片绝对时间（自有改进，保留）
          const promptText = buildSegmentReportPrompt(range, idx + 1, ranges.length, {
            startSec: chunk.startSec,
            endSec: chunk.endSec,
          });
          const raw = await requestReportForUrl(promptText, chunk.url);
          chunkReports[idx] = normalizeReport(raw, range.cues);
        });
        // 合并：保留表头一次，后续段跳过表头行
        const mergedLines: string[] = [];
        chunkReports.forEach((r, idx) => {
          const lines = r.split(/\r?\n/).filter((l) => l.trim());
          if (idx === 0) {
            mergedLines.push(...lines);
          } else {
            const body = lines.filter((l) => !/^时间段\|/.test(l.trim()));
            mergedLines.push(...body);
          }
        });
        report = mergedLines.join('\n');
      } else {
        // 单段：整片一次拉片，同样附字幕块 + 中点强约束并做产出吸附（对齐 VP 单分段路径）
        const wholeRange: SrtRange = { startMs: 0, endMs: totalSec * 1000, cues: srtCues };
        const promptText = buildSegmentReportPrompt(wholeRange, 1, 1);
        const raw = await requestReportForUrl(promptText, videoUrl);
        report = normalizeReport(raw, srtCues);
      }
      if (!report.trim()) throw new Error('结构化报告为空');
      st.dispatch(setStructuredReport({ report: report.trim(), sourceLink: identity }));
      await writeArtifact('report.md', report.trim());
      emit({ stage: 'report', status: 'done', artifactName: 'report.md' });
    } else {
      // 报告/SRT 仍在 state 中（同源视频），前三个阶段直接跳过
      const reuseMessage = sharedAnalysis ? '复用共享分析' : '复用已有产物';
      emit({ stage: 'prepare', status: 'skipped', message: reuseMessage });
      emit({ stage: 'srt', status: 'skipped', message: reuseMessage });
      emit({ stage: 'report', status: 'skipped', message: reuseMessage });
      if (sharedAnalysis) {
        await writeArtifact('srt.txt', sharedAnalysis.srt);
        await writeArtifact('report.md', sharedAnalysis.report);
      }
      // 复用路径：尝试从产物缓存读回原始 SRT JSON，供下游 prompt 使用富信息
      try {
        const cached = await window.viewPoint.readStep1Artifact({ preparedId, name: 'srt_raw.json' });
        srtRawForAnalysis = (cached.content || '').trim();
      } catch {
        // 无缓存（旧版本产物）时退回纯 SRT 文本
      }
    }

    const report = st.getState().commentary.structuredReport;
    const srtText = st.getState().commentary.step1SrtText;
    // 下游剧情拆解/抓眼钩子/分段脚本 prompt 注入的「SRT 补充上下文」：优先原始 JSON（对齐 VP:1946-1947、2354、2486、2507、2543）
    const srtForAnalysis = (srtRawForAnalysis || srtText || '').trim();
    const voiceSpeed = st.getState().commentary.voiceSettings.speed || 1;
    const totalMs = Math.max(0, Math.floor((st.getState().commentary.localVideoDurationSeconds || 0) * 1000));
    if (!totalMs) {
      message.warning('无法获取视频时长，时间戳范围校验已跳过');
    }

    // 2) 剧情拆解 + 抓眼钩子 并行
    throwIfAborted(signal);
    st.dispatch(setScriptGenerating({ running: true, progress: '剧情拆解 / 抓眼钩子…' }));
    emit({ stage: 'plot', status: 'running' });
    emit({ stage: 'hook', status: 'running' });
    const plotEp = resolveSlotEndpoint('step1PlotBreakdownModel', state, modelConfig?.analysisModels, modelConfig);
    const hookEp = resolveSlotEndpoint('step1GoldenHookModel', state, modelConfig?.analysisModels, modelConfig);

    const plotPromise = callChatCompletionText({
      apiBase: plotEp.apiBase,
      apiKey: plotEp.apiKey,
      model: plotEp.modelName,
      maxTokens: PLOT_BREAKDOWN_MAX_TOKENS,
      enableThinking: plotEp.supportsThinking,
      onUsage: addTokens,
      signal,
      messages: [{ role: 'user', content: buildPlotBreakdownPrompt(report, srtForAnalysis) }],
    });

    /** 取钩子输出首段的 video_timestamp.start；兼容 golden_hook 包裹格式（取第一个包裹的首段）。 */
    const extractFirstHookStart = (raw: string): unknown => {
      try {
        const arr = JSON.parse(extractJsonFromLlmText(raw));
        if (!Array.isArray(arr) || !arr.length) return undefined;
        const first = arr[0];
        const segs =
          first && typeof first === 'object' && 'golden_hook' in first
            ? (first as { golden_hook?: unknown[] }).golden_hook
            : arr;
        const seg = Array.isArray(segs) ? segs[0] : undefined;
        return (seg as { video_timestamp?: { start?: unknown } } | undefined)?.video_timestamp?.start;
      } catch {
        return undefined;
      }
    };

    const hookPromise = (async () => {
      const basePrompt = buildGoldenHookPromptText(report, voiceSpeed, srtForAnalysis);
      const callHook = (fullPromptText: string) =>
        callModelTextContinuation({
          apiBase: hookEp.apiBase,
          apiKey: hookEp.apiKey,
          model: hookEp.modelName,
          fullPromptText,
          enableThinking: hookEp.supportsThinking,
          onUsage: addTokens,
          signal,
        });
      // 首次 + 最多 MAX_GOLDEN_HOOK_ZERO_START_RETRY_COUNT 次重试（对齐 VP:600-611，共 6 次）
      let raw = await callHook(basePrompt);
      for (let attempt = 0; attempt < MAX_GOLDEN_HOOK_ZERO_START_RETRY_COUNT; attempt++) {
        throwIfAborted(signal);
        const start = extractFirstHookStart(raw);
        // 零起点（含解析失败/非法格式，parseTimeToMs 归一为 0）带后缀重试；次数用尽则接受当前结果
        if (parseTimeToMs(start) > 0) return raw;
        emit({
          stage: 'hook',
          status: 'running',
          message: `首段零起点，重试第 ${attempt + 1}/${MAX_GOLDEN_HOOK_ZERO_START_RETRY_COUNT} 次`,
        });
        raw = await callHook(
          basePrompt +
            '\n\n注意：上次生成的抓眼钩子第一段 video_timestamp.start 为 00:00:00.000，请确保使用原视频中真实的片段时间戳，不要从 00:00:00.000 开始。',
        );
      }
      return raw;
    })();

    const [plotRaw, hookRaw] = await Promise.all([
      plotPromise,
      hookPromise.catch((e) => {
        if (signal?.aborted) throw e;
        message.warning('抓眼钩子生成失败，已跳过');
        return '';
      }),
    ]);

    // 钩子为可选产物：失败/为空仅标记跳过，不阻断主流程
    if (hookRaw) {
      await writeArtifact('hooks.json', hookRaw);
      emit({ stage: 'hook', status: 'done', artifactName: 'hooks.json' });
    } else {
      emit({ stage: 'hook', status: 'skipped', message: '生成失败或无结果，已跳过' });
    }

    // parse plot：归一化（过滤非法项、segment_index 兜底 idx+1、content_title 去标点限长）
    const plot = parsePlotBreakdownJson(plotRaw);
    // 下游分段 prompt 使用归一化后的拆解 JSON（与解析结果严格一致）
    const plotAnalysisJson = plot
      ? JSON.stringify({ content_title: plot.contentTitle ?? '', plot_segments: plot.segments }, null, 2)
      : plotRaw;
    await writeArtifact('plot.md', plotRaw);
    emit({
      stage: 'plot',
      status: 'done',
      artifactName: 'plot.md',
      message: plot ? `拆解为 ${plot.segments.length} 段` : '解析失败，回退整段单次生成',
    });

    let parts: ScriptPart[] = [];
    if (plot) {
      st.dispatch(
        setScriptGenerating({
          running: true,
          progress: `分段生成脚本（${plot.segments.length} 段）…`,
        }),
      );
      emit({ stage: 'segments', status: 'running', message: `共 ${plot.segments.length} 段` });
      const scriptEp = resolveSlotEndpoint('step1MainScriptModel', state, modelConfig?.analysisModels, modelConfig);
      const n = plot.segments.length;
      const results: ScriptPart[] = new Array(n);
      let segDone = 0;
      await mapLimit(plot.segments, SEGMENT_PARALLEL_LIMIT, async (segment, idx) => {
        throwIfAborted(signal);
        const i = idx + 1;
        const prompt = buildSegmentPartPrompt({
          totalVideoDurationSeconds: state.localVideoDurationSeconds,
          commentaryToOriginalRatio: {
            commentary: state.commentaryRatioCommentary,
            original: state.commentaryRatioOriginal,
          },
          commentaryMaxSeconds: state.commentaryMaxSeconds,
          voiceSpeed,
          mediaContentScope: state.mediaContentScope,
          structuredReport: report,
          srtText: srtForAnalysis,
          plotAnalysisJson,
          segment,
          segmentIndex: i,
          totalSegments: n,
          segmentBudgetSeconds: computeSegmentBudgetSeconds(n, i),
          isLastSegment: i === n,
          plotContentTitle: plot!.contentTitle || '',
        });
        const raw = await callModelWithSegmentRetry(
          {
            apiBase: scriptEp.apiBase,
            apiKey: scriptEp.apiKey,
            model: scriptEp.modelName,
            fullPromptText: prompt,
            enableThinking: scriptEp.supportsThinking,
            onUsage: addTokens,
            signal,
          },
          i,
          totalMs,
          (attempt) => {
            emit({ stage: 'segments', status: 'running', message: `分段 ${i}/${n} 重试第 ${attempt} 次` });
          },
        );
        const parsed = tryParseScriptParts(extractJsonFromLlmText(raw));
        if (!parsed || parsed.length !== 1) throw new Error(`第 ${i} 段脚本解析失败`);
        results[idx] = parsed[0];
        const partArtifact = `script_part_${String(i).padStart(3, '0')}.json`;
        await writeArtifact(partArtifact, raw);
        segDone += 1;
        emit({
          stage: 'segments',
          status: 'running',
          message: `分段 ${segDone}/${n} 完成`,
          artifactName: partArtifact,
        });
      });
      parts = results.filter(Boolean);
      emit({ stage: 'segments', status: 'done', message: `${n} 段全部完成` });
    } else {
      st.dispatch(setScriptGenerating({ running: true, progress: '单次生成脚本…' }));
      emit({ stage: 'segments', status: 'running', message: '整段单次生成' });
      const scriptEp = resolveSlotEndpoint('step1MainScriptModel', state, modelConfig?.analysisModels, modelConfig);
      const prompt = buildScriptPromptText({
        totalVideoDurationSeconds: state.localVideoDurationSeconds,
        commentaryToOriginalRatio: {
          commentary: state.commentaryRatioCommentary,
          original: state.commentaryRatioOriginal,
        },
        commentaryMaxSeconds: state.commentaryMaxSeconds,
        voiceSpeed,
        mediaContentScope: state.mediaContentScope,
        structuredReport: report,
        srtText: srtForAnalysis,
      });
      const raw = await callModelTextContinuation({
        apiBase: scriptEp.apiBase,
        apiKey: scriptEp.apiKey,
        model: scriptEp.modelName,
        fullPromptText: prompt,
        enableThinking: scriptEp.supportsThinking,
        onUsage: addTokens,
        signal,
        onDelta: (t) => st.dispatch(setStreamingScriptText(t)),
      });
      const parsed = tryParseScriptParts(extractJsonFromLlmText(raw));
      if (!parsed?.length) throw new Error('脚本 JSON 解析失败');
      parts = parsed;
      await writeArtifact('script_part_001.json', raw);
      emit({ stage: 'segments', status: 'done', message: '整段生成完成', artifactName: 'script_part_001.json' });
    }

    // merge golden hook
    emit({ stage: 'finalize', status: 'running', message: '合入钩子与时间戳归一' });
    if (hookRaw) {
      try {
        let hookJson = extractJsonFromLlmText(hookRaw);
        const arr = JSON.parse(hookJson);
        if (Array.isArray(arr) && arr.length) {
          const looksWrapped = arr.every(
            (x: Record<string, unknown>) => x && typeof x === 'object' && 'golden_hook' in x,
          );
          if (looksWrapped) {
            for (const w of arr as Array<{ part_number?: number; golden_hook?: ScriptSegment[] }>) {
              const pn = Number(w.part_number || 1);
              const target = parts.find((p) => Number(p.part_number) === pn) || parts[0];
              if (target) {
                target.golden_hook = w.golden_hook || [];
              }
            }
          } else if (parts[0]) {
            parts[0].golden_hook = arr as ScriptSegment[];
          }
        }
      } catch {
        // hook merge optional
      }
    }

    parts = tryNormalizeScriptJsonTimestamps(parts);
    throwIfAborted(signal);
    await writeArtifact('script.json', JSON.stringify(parts, null, 2));
    emit({ stage: 'finalize', status: 'done', artifactName: 'script.json' });
    st.dispatch(setScript(parts));
    st.dispatch(setStreamingScriptText(''));
    if (!deps.options?.suppressAutoAdvance) {
      // 仅 normal 模式且用户仍停留在 Step1 时自动跳步
      const cur = st.getState().commentary;
      if (cur.currentStep === 1 && cur.flowMode === 'normal') st.dispatch(setCurrentStep(2));
    }
    message.success('解说脚本生成完成');
  } catch (e) {
    // 取消（abort）是用户主动行为，不作为阶段失败上报
    const aborted = signal?.aborted || /cancel|abort/i.test(e instanceof Error ? e.message : String(e));
    if (!aborted && currentStage) {
      emit({
        stage: currentStage,
        status: 'error',
        message: e instanceof Error ? e.message : String(e),
      });
    }
    throw e;
  } finally {
    st.dispatch(setScriptGenerating({ running: false }));
  }
}

/** 并发工具 */
export async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  await mapLimit(items, concurrency, async (item) => {
    await worker(item);
  });
}

export { segmentKey, voiceKey, normalizeSegmentComposeKind, getSegmentTimeRange, getPartSegmentEntries };
