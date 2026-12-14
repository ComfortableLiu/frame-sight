import type { ModelConfig, ModelCapabilities, ModelPlatform } from '../../types/modelConfig.js';
import type { CommentaryLlmModels } from '../../store/commentarySlice.js';

export type CommentaryModelSlot = keyof CommentaryLlmModels;

export type ModelInputCapability = keyof ModelCapabilities;

export interface CommentaryModelSlotMeta {
  key: CommentaryModelSlot;
  label: string;
  /** 该步骤主要输入类型，用于筛选模型能力 */
  inputCapability: ModelInputCapability;
  /** 未单独指定时回退到设置页分析模型字段 */
  analysisFallback: 'speech' | 'video' | 'text' | null;
  hint: string;
}

export const COMMENTARY_MODEL_SLOTS: CommentaryModelSlotMeta[] = [
  {
    key: 'step1SrtModel',
    label: 'SRT 转写',
    inputCapability: 'audio',
    analysisFallback: 'speech',
    hint: '输入为抽取音频（wav）',
  },
  {
    key: 'step1StructuredReportModel',
    label: '结构化报告',
    inputCapability: 'video',
    analysisFallback: 'video',
    hint: '输入为视频 URL',
  },
  {
    key: 'step1PlotBreakdownModel',
    label: '剧情拆解',
    inputCapability: 'text',
    analysisFallback: 'text',
    hint: '输入为报告纯文本',
  },
  {
    key: 'step1MainScriptModel',
    label: '解说脚本',
    inputCapability: 'text',
    analysisFallback: 'text',
    hint: '输入为报告 + SRT 文本',
  },
  {
    key: 'step1GoldenHookModel',
    label: '抓眼钩子',
    inputCapability: 'text',
    analysisFallback: 'text',
    hint: '输入为报告文本',
  },
  {
    key: 'step7AdModel',
    label: '第七步广告',
    inputCapability: 'video',
    analysisFallback: 'video',
    hint: '输入为成片视频 + 字幕文本',
  },
];

/** 某平台模型的能力（未配置时视为未知，不过滤）。 */
export function getModelCapabilities(
  config: ModelConfig | undefined,
  platformName: string,
  modelName: string,
): ModelCapabilities | undefined {
  const p = config?.platforms?.find((x) => x.name === platformName);
  return p?.modelSettings?.[modelName]?.capabilities;
}

export interface ModelOption {
  label: string;
  value: string;
  capability?: ModelCapabilities;
  missingCapability?: boolean;
  /** 当前值已失效/能力不匹配时的占位项 */
  invalid?: boolean;
}

/** 未标注能力的模型统一按仅文本处理（下拉筛选与 fallback 判定共用口径）。 */
export function getEffectiveCapabilities(caps: ModelCapabilities | undefined): ModelCapabilities {
  return caps ?? { audio: false, video: false, image: false, text: true };
}

/** 能力判定：caps 为 undefined 时按仅文本处理。 */
export function modelHasCapability(
  caps: ModelCapabilities | undefined,
  cap: ModelInputCapability,
): boolean {
  return getEffectiveCapabilities(caps)[cap];
}

export interface ModelSlotResolution {
  status: 'ok' | 'missing' | 'empty';
  platform?: string;
  model?: string;
  capability?: ModelCapabilities;
}

/** 校验 `平台::模型` 引用是否仍有效（平台存在且模型仍在勾选列表中）。 */
export function resolveModelSlot(
  ref: string,
  platforms: ModelPlatform[] | undefined,
): ModelSlotResolution {
  const trimmed = (ref || '').trim();
  if (!trimmed) return { status: 'empty' };
  const sep = trimmed.indexOf('::');
  const platform = sep >= 0 ? trimmed.slice(0, sep) : '';
  const model = sep >= 0 ? trimmed.slice(sep + 2) : trimmed;
  const p = platforms?.find((x) => x.name === platform);
  if (!p || !model || !(p.selectedModels || []).includes(model)) {
    return { status: 'missing', platform, model };
  }
  return { status: 'ok', platform, model, capability: p.modelSettings?.[model]?.capabilities };
}

/** 只列出设置中勾选启用的模型，并按输入能力筛选。 */
export function buildCapabilityFilteredOptions(
  config: ModelConfig | undefined,
  inputCapability: ModelInputCapability,
  currentValue?: string,
): ModelOption[] {
  const out: ModelOption[] = [];
  for (const p of config?.platforms || []) {
    // 与设置 → 分析模型一致：仅 selectedModels
    const models = p.selectedModels || [];
    for (const m of models) {
      const caps = p.modelSettings?.[m]?.capabilities;
      // 未标注能力时：默认仅文本；音频/视频步骤不展示
      if (!modelHasCapability(caps, inputCapability)) continue;
      const capTag =
        inputCapability === 'audio' ? '音频' : inputCapability === 'video' ? '视频' : '文本';
      out.push({
        label: `${p.name} · ${m}（${capTag}）`,
        value: `${p.name}::${m}`,
        capability: getEffectiveCapabilities(caps),
        missingCapability: !caps,
      });
    }
  }
  // 当前引用不在可选项中（平台删除/模型取消勾选/能力不符）时补占位项，避免下拉裸显原始字符串
  const cur = (currentValue || '').trim();
  if (cur && !out.some((o) => o.value === cur)) {
    const r = resolveModelSlot(cur, config?.platforms);
    out.unshift({
      label:
        r.status === 'missing'
          ? `已失效：${cur}（请重新选择）`
          : `能力不匹配：${cur}（请重新选择）`,
      value: cur,
      invalid: true,
    });
  }
  return out;
}

/** 解说页槽位有效模型：优先解说覆盖，否则回退设置页分析模型。 */
export function resolveEffectiveCommentaryModel(
  slot: CommentaryModelSlot,
  commentaryModels: Partial<CommentaryLlmModels>,
  analysisModels: ModelConfig['analysisModels'],
): string {
  const override = commentaryModels?.[slot];
  if (override && override.trim()) return override.trim();
  const meta = COMMENTARY_MODEL_SLOTS.find((s) => s.key === slot);
  if (!meta?.analysisFallback) return '';
  return (analysisModels?.[meta.analysisFallback] || '').trim();
}

export function describeModelSource(
  slot: CommentaryModelSlot,
  commentaryModels: Partial<CommentaryLlmModels>,
  analysisModels: ModelConfig['analysisModels'],
): string {
  const override = commentaryModels?.[slot];
  if (override && override.trim()) return '解说页指定';
  const meta = COMMENTARY_MODEL_SLOTS.find((s) => s.key === slot);
  const fallback = meta?.analysisFallback ? analysisModels?.[meta.analysisFallback] : '';
  if (fallback) return `跟随设置 · ${meta?.analysisFallback}`;
  return '未配置';
}
